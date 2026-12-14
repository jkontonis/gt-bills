/**
 * The connection to Reckon: signing in, keeping the tokens, the company file details, and the guard rails around
 * every request (the retry after a refused sign-in, the circuit breaker, the log, a document that fails its checks).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postBills } from "@/lib/bills/posting";
import { decryptSecret } from "@/lib/crypto";
import { NOT_SENT, sendOnce } from "@/lib/reckon/client";
import { refreshTokens } from "@/lib/reckon/oauth";
import { companyQueryRq } from "@/lib/reckon/qbxml";
import {
  beginConnect,
  completeConnect,
  disconnect,
  getAccessToken,
  getStatus,
  listFiles,
  pollQbxml,
  ReckonCallError,
  ReckonNotReadyError,
  resume,
  runQbxml,
  saveFileDetails,
  testConnection,
} from "@/lib/reckon/session";
import { syncReferenceData } from "@/lib/reckon/sync";
import { tick } from "@/lib/tick";
import { approvedBill, attemptsOf, closeWorlds, connect, fresh, isStaffSentence, logText, MINUTE, posts, processedWith, sleep, TEST_SECRETS_KEY, tokenCalls, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  process.env.SECRETS_KEY = TEST_SECRETS_KEY;
  await closeWorlds();
});

const HOUR = 60 * MINUTE;

async function storedTokens(w: World): Promise<{ access: string | null; refresh: string | null }> {
  const conn = await w.repo.getConnection();
  return { access: conn.access_token_enc ? decryptSecret(conn.access_token_enc) : null, refresh: conn.refresh_token_enc ? decryptSecret(conn.refresh_token_enc) : null };
}

describe("connecting", () => {
  it("signs in through Reckon, stores the tokens encrypted, and can then open the company file", async () => {
    const w = await world({ connected: false });
    expect(await getStatus(w.ctx)).toMatchObject({ connected: false, configured: true, missing_env: [], has_file_password: false });
    expect((await testConnection(w.ctx)).message).toMatch(/not connected to Reckon yet/);

    const start = beginConnect(w.ctx);
    expect(start.url.startsWith(`${w.mock.identityBase}/connect/authorize?`)).toBe(true);
    expect(start.url).toContain(`state=${start.state}`);
    expect(start.url).not.toContain(start.codeVerifier);
    // the browser goes to Reckon, the person allows access, and Reckon sends them back with a code
    const redirect = await sendOnce(start.url, { method: "GET" });
    expect(redirect.status).toBe(302);
    const backTo = new URL(redirect.headers.get("location")!);
    expect(backTo.searchParams.get("state")).toBe(start.state);

    await completeConnect(w.ctx, { code: backTo.searchParams.get("code")!, codeVerifier: start.codeVerifier, staffId: w.admin.id });

    const conn = await w.repo.getConnection();
    expect(conn.connected_by).toBe(w.admin.id);
    expect(conn.connected_at).toBe(w.ctx.now().toISOString());
    expect(conn.refresh_token_obtained_at).toBe(w.ctx.now().toISOString());
    expect(conn.access_token_enc).toMatch(/^v1\./);
    expect(conn.refresh_token_enc).toMatch(/^v1\./);
    const tokens = await storedTokens(w);
    expect(tokens.access).toMatch(/^mock-access-/);
    expect(tokens.refresh).toMatch(/^mock-refresh-/);
    expect(JSON.stringify(conn)).not.toContain(tokens.access!);
    expect(JSON.stringify(conn)).not.toContain(tokens.refresh!);
    // signed in, but no company file chosen yet
    expect((await testConnection(w.ctx)).message).toMatch(/company file details have not all been entered/);

    await saveFileDetails(w.ctx, { file_path: `  ${w.mock.file.filePath} `, file_username: ` ${w.mock.file.username} `, file_password: w.mock.file.password });
    const saved = await w.repo.getConnection();
    expect(saved.file_path).toBe(w.mock.file.filePath);
    expect(saved.file_username).toBe(w.mock.file.username);
    expect(saved.file_password_enc).toMatch(/^v1\./);
    expect(saved.file_password_enc).not.toContain(w.mock.file.password);

    const test = await testConnection(w.ctx);
    expect(test).toMatchObject({ ok: true, company_name: "Demo Poultry Processors" });
    expect(isStaffSentence(test.message)).toBe(true);
    const status = await getStatus(w.ctx);
    expect(status).toMatchObject({ connected: true, has_file_password: true, company_name: "Demo Poultry Processors", file_path: w.mock.file.filePath, paused_until: null, last_error: null, sync_in_progress: false });
    // what the browser is shown never holds a secret
    const shown = JSON.stringify(status);
    for (const secret of [tokens.access!, tokens.refresh!, w.mock.file.password, w.mock.config.clientSecret, w.mock.config.subscriptionKey, saved.file_password_enc!, saved.refresh_token_enc!]) {
      expect(shown).not.toContain(secret);
    }
  });

  it("a wrong or reused code connects nothing", async () => {
    const w = await world({ connected: false });
    const start = beginConnect(w.ctx);
    await expect(completeConnect(w.ctx, { code: "not-a-code", codeVerifier: start.codeVerifier, staffId: w.admin.id })).rejects.toBeInstanceOf(ReckonCallError);
    expect((await w.repo.getConnection()).refresh_token_enc).toBeNull();
    expect((await getStatus(w.ctx)).connected).toBe(false);
  });

  it("says which settings are missing, and refuses to start a sign-in without them", async () => {
    const w = await world({ connected: false, env: { RECKON_CLIENT_ID: "", RECKON_SUBSCRIPTION_KEY: undefined } });
    const status = await getStatus(w.ctx);
    expect(status.configured).toBe(false);
    expect(status.missing_env).toEqual(expect.arrayContaining(["RECKON_CLIENT_ID", "RECKON_SUBSCRIPTION_KEY"]));
    expect(() => beginConnect(w.ctx)).toThrowError(ReckonNotReadyError);
    await expect(runQbxml(w.ctx, "test", [companyQueryRq("a")])).rejects.toMatchObject({ code: "not_configured" });
    expect((await testConnection(w.ctx)).ok).toBe(false);

    const noKey = await world({ connected: false });
    delete process.env.SECRETS_KEY;
    const withoutKey = await getStatus(noKey.ctx);
    expect(withoutKey.configured).toBe(false);
    expect(withoutKey.missing_env).toContain("SECRETS_KEY");
    expect(() => beginConnect(noKey.ctx)).toThrowError(ReckonNotReadyError);
  });

  it("disconnect forgets the tokens and the password but keeps which file it was", async () => {
    const w = await world();
    await disconnect(w.ctx);
    const conn = await w.repo.getConnection();
    expect(conn).toMatchObject({ access_token_enc: null, refresh_token_enc: null, file_password_enc: null, connected_at: null, connected_by: null });
    expect(conn.file_path).toBe(w.mock.file.filePath);
    expect(conn.file_username).toBe(w.mock.file.username);
    expect(await getStatus(w.ctx)).toMatchObject({ connected: false, has_file_password: false });
    const bill = await approvedBill(w);
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "not_connected" });
    expect((await fresh(w, bill.id)).status).toBe("approved");
    expect(posts(w)).toHaveLength(0);
  });
});

describe("company file details", () => {
  it("refuses details Reckon could not use, with a sentence for the person typing", async () => {
    const w = await world();
    const before = await w.repo.getConnection();
    const good = { file_path: "Q:\\Company.QBW", file_username: "Bills", file_password: "secret" };
    const bad: Array<Partial<typeof good>> = [
      { file_path: "   " },
      { file_path: "Q:\\Company.TLG" },
      { file_path: "Q:\\Company\n.QBW" },
      { file_username: "" },
      { file_username: "A username over the limit" },
      { file_password: "" },
      { file_password: " padded " },
    ];
    for (const change of bad) {
      const error = await saveFileDetails(w.ctx, { ...good, ...change }).catch((e: unknown) => e);
      expect(error, JSON.stringify(change)).toBeInstanceOf(ReckonCallError);
      expect((error as ReckonCallError).code).toBe("invalid_input");
      expect(isStaffSentence((error as ReckonCallError).userMessage)).toBe(true);
    }
    expect(await w.repo.getConnection()).toEqual(before);
  });

  it("keeps the saved password when none is given, and forgets the company name when the file changes", async () => {
    const w = await world();
    await testConnection(w.ctx);
    const before = await w.repo.getConnection();
    expect(before.company_name).toBe("Demo Poultry Processors");

    await saveFileDetails(w.ctx, { file_path: w.mock.file.filePath.toLowerCase(), file_username: w.mock.file.username });
    let conn = await w.repo.getConnection();
    expect(conn.file_password_enc).toBe(before.file_password_enc);
    expect(conn.company_name).toBe("Demo Poultry Processors");

    await saveFileDetails(w.ctx, { file_path: "Q:\\Another Company.QBW", file_username: w.mock.file.username });
    conn = await w.repo.getConnection();
    expect(conn.company_name).toBeNull();
    expect(decryptSecret(conn.file_password_enc!)).toBe(w.mock.file.password);

    const fresh = await world({ connected: false });
    await expect(saveFileDetails(fresh.ctx, { file_path: "Q:\\Company.QBW", file_username: "Bills" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("lists the company files the signed-in user can open", async () => {
    const w = await world();
    const files = await listFiles(w.ctx);
    expect(files.map((f) => f.path)).toContain(w.mock.file.filePath);
    expect(files).toHaveLength(2);
    const [entry] = await w.repo.listReckonLog(1);
    expect(entry).toMatchObject({ purpose: "test", http_status: 200, error: null });
  });
});

describe("the access token", () => {
  it("is renewed when it has less than five minutes left, and the new refresh token is saved", async () => {
    const w = await world();
    const first = await storedTokens(w);
    expect(await getAccessToken(w.ctx)).toBe(first.access);
    w.advance(3 * HOUR - 5 * MINUTE - 1000);
    expect(await getAccessToken(w.ctx)).toBe(first.access);
    expect(tokenCalls(w)).toBe(0);

    w.advance(2000);
    const renewed = await getAccessToken(w.ctx);

    expect(tokenCalls(w)).toBe(1);
    expect(renewed).not.toBe(first.access);
    const second = await storedTokens(w);
    expect(second.access).toBe(renewed);
    // Reckon's refresh token works once: the one that replaced it must be the one on file
    expect(second.refresh).not.toBe(first.refresh);
    expect((await w.repo.getConnection()).refresh_token_obtained_at).toBe(w.ctx.now().toISOString());
    expect(await getAccessToken(w.ctx)).toBe(renewed);
    expect(tokenCalls(w)).toBe(1);

    // the next renewal only works if the rotated refresh token really was saved
    w.advance(3 * HOUR);
    const third = await getAccessToken(w.ctx);
    expect(tokenCalls(w)).toBe(2);
    expect(third).not.toBe(renewed);
    expect((await testConnection(w.ctx)).ok).toBe(true);
  });

  it("is renewed once when several callers find it expired at the same moment", async () => {
    const w = await world();
    w.advance(3 * HOUR);

    const tokens = await Promise.all([getAccessToken(w.ctx), getAccessToken(w.ctx), getAccessToken(w.ctx), getAccessToken(w.ctx)]);

    expect(tokenCalls(w)).toBe(1);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toBe((await storedTokens(w)).access);
    // nobody was told to reconnect, and the token on file works
    expect((await getStatus(w.ctx)).connected).toBe(true);
    expect((await testConnection(w.ctx)).ok).toBe(true);
  });

  it("reads the connection again once it has the lock, in case another instance has just renewed", async () => {
    const w = await world();
    w.advance(3 * HOUR);
    // another instance holds the token lock and is in the middle of renewing
    expect(await w.repo.acquireLock("token", "another-instance", 60)).toBe(true);
    const waiting = getAccessToken(w.ctx);
    await sleep(100);
    const theirs = await connect(w);
    await w.repo.releaseLock("token", "another-instance");

    expect(await waiting).toBe(theirs.accessToken);
    expect(tokenCalls(w)).toBe(0);
  });

  it("does not renew again when another instance renewed between the first look and getting the lock", async () => {
    const w = await world();
    w.advance(3 * HOUR);
    // Another instance renews in the gap between this one finding the token expired and this one getting the lock.
    const acquire = w.repo.acquireLock.bind(w.repo);
    let theirs: { accessToken: string; refreshToken: string } | null = null;
    w.repo.acquireLock = async (name, owner, ttl) => {
      if (name === "token" && !theirs) theirs = await connect(w);
      return acquire(name, owner, ttl);
    };

    const token = await getAccessToken(w.ctx);

    expect(theirs).not.toBeNull();
    expect(token).toBe(theirs!.accessToken);
    // a second renewal here would have thrown away the refresh token the other instance had just been given
    expect(tokenCalls(w)).toBe(0);
    expect((await storedTokens(w)).refresh).toBe(theirs!.refreshToken);
    expect(w.repo._state.locks.has("token")).toBe(false);
  });

  it("when Reckon refuses the token, renews it once and sends the same request once more (R3)", async () => {
    const w = await world();
    // the token on file looks current but Reckon no longer accepts it
    const { encryptSecret } = await import("@/lib/crypto");
    await w.repo.saveConnection({ access_token_enc: encryptSecret("mock-access-revoked") });
    const bill = await approvedBill(w);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("posted");
    expect(tokenCalls(w)).toBe(1);
    // refused at the door, renewed, sent again; after that the new token just works
    expect(posts(w).map((c) => c.status)).toEqual([401, 200, 200]);
    expect(posts(w)[0].qbxml).toBe(posts(w)[1].qbxml);
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect((await storedTokens(w)).access).not.toBe("mock-access-revoked");
    const log = await w.repo.listReckonLog(10);
    expect(log.filter((e) => e.purpose === "duplicate_check").map((e) => e.http_status).sort()).toEqual([200, 401]);
  });

  it("does not keep retrying when the renewed token is refused too, and nothing is sent twice", async () => {
    const w = await world();
    w.mock.setBehaviour({ tokenExpired: true });
    const bill = await approvedBill(w);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/connect to Reckon again/);
    expect(posts(w).map((c) => c.status)).toEqual([401, 401]);
    expect(tokenCalls(w)).toBe(1);
    const conn = await w.repo.getConnection();
    // a refused sign-in says nothing about the company file details: it is shown, not counted
    expect(conn.consecutive_errors).toBe(0);
    expect(conn.paused_until).toBeNull();
    expect(conn.last_error).toMatch(/sign-in/);
  });

  it("a dead refresh token means reconnect: it is recorded, and nothing more is tried", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    // the refresh token has been used somewhere else, so Reckon will not take it again
    await refreshTokens(w.mock.config, (await storedTokens(w)).refresh!);
    const used = tokenCalls(w);
    w.advance(3 * HOUR);

    await expect(getAccessToken(w.ctx)).rejects.toMatchObject({ code: "reconnect" });

    expect(tokenCalls(w)).toBe(used + 1);
    const status = await getStatus(w.ctx);
    expect(status.connected).toBe(false);
    expect(isStaffSentence(status.last_error)).toBe(true);
    expect(await storedTokens(w)).toEqual({ access: null, refresh: null });
    // from here on everything says "connect again" without calling Reckon
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "reconnect", userMessage: expect.stringMatching(/connect to Reckon again/) });
    expect((await testConnection(w.ctx)).message).toMatch(/connect to Reckon again/);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });
    expect(tokenCalls(w)).toBe(used + 1);
    expect(posts(w)).toHaveLength(0);
    expect((await fresh(w, bill.id)).status).toBe("approved");
  });
});

describe("the circuit breaker (R9)", () => {
  it("pauses sending after three rejections that point at our setup, and resume clears it", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const bill = await approvedBill(w);
    await saveFileDetails(w.ctx, { file_path: w.mock.file.filePath, file_username: w.mock.file.username, file_password: "not-the-password" });

    for (let i = 1; i <= 3; i++) {
      const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
      // the duplicate check was turned away, so nothing was sent and the bill is still approved
      expect(result.status).toBe("approved");
      expect(result.message).toMatch(/username and password/);
      expect(isStaffSentence(result.message)).toBe(true);
      expect((await w.repo.getConnection()).consecutive_errors).toBe(i);
    }
    const paused = await w.repo.getConnection();
    expect(paused.paused_until).toBe(new Date(w.ctx.now().getTime() + 30 * MINUTE).toISOString());
    expect(paused.last_error).toMatch(/username and password/);
    expect(posts(w)).toHaveLength(3);

    // paused: nothing more leaves, and the bill is not touched
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "paused", userMessage: expect.stringMatching(/press Resume/) });
    const test = await testConnection(w.ctx);
    expect(test.ok).toBe(false);
    expect(test.message).toMatch(/paused/);
    expect((await syncReferenceData(w.ctx)).ok).toBe(false);
    expect(posts(w)).toHaveLength(3);
    expect((await fresh(w, bill.id)).status).toBe("approved");
    expect((await getStatus(w.ctx)).paused_until).toBe(paused.paused_until);

    // the admin fixes the password and presses Resume
    await saveFileDetails(w.ctx, { file_path: w.mock.file.filePath, file_username: w.mock.file.username, file_password: w.mock.file.password });
    expect((await w.repo.getConnection()).paused_until).toBe(paused.paused_until);
    await resume(w.ctx);
    expect(await w.repo.getConnection()).toMatchObject({ paused_until: null, consecutive_errors: 0, last_error: null });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });

  it("after the pause runs out, one more bad answer pauses it again at once", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    await saveFileDetails(w.ctx, { file_path: "Q:\\Wrong Place.QBW", file_username: w.mock.file.username });
    for (let i = 0; i < 3; i++) expect((await testConnection(w.ctx)).message).toMatch(/company file location/);
    expect(posts(w)).toHaveLength(3);

    w.advance(31 * MINUTE);
    expect((await getStatus(w.ctx)).paused_until).toBeNull();
    await testConnection(w.ctx);
    expect(posts(w)).toHaveLength(4);
    const conn = await w.repo.getConnection();
    expect(conn.consecutive_errors).toBe(4);
    expect(conn.paused_until).toBe(new Date(w.ctx.now().getTime() + 30 * MINUTE).toISOString());
    await testConnection(w.ctx);
    expect(posts(w)).toHaveLength(4);
  });

  it("any complete answer from Reckon resets the count", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const wrong = { file_path: w.mock.file.filePath, file_username: w.mock.file.username, file_password: "not-the-password" };
    const right = { ...wrong, file_password: w.mock.file.password };
    // saving new details starts the count afresh, so the errors are made with the details left alone
    await saveFileDetails(w.ctx, wrong);
    await testConnection(w.ctx);
    await testConnection(w.ctx);
    expect((await w.repo.getConnection()).consecutive_errors).toBe(2);
    await w.repo.saveConnection({ file_password_enc: (await import("@/lib/crypto")).encryptSecret(right.file_password) });
    expect((await w.repo.getConnection()).consecutive_errors).toBe(2);

    expect((await testConnection(w.ctx)).ok).toBe(true);

    expect(await w.repo.getConnection()).toMatchObject({ consecutive_errors: 0, last_error: null, paused_until: null });
  });

  it("counts a document Reckon could not read, and fails its bills as definitely not created", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const bill = await approvedBill(w);
    w.whileProcessing = (xml) => {
      if (xml.includes("<BillAddRq")) throw new Error("Reckon's parser gives up");
    };

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/couldn't read what the app sent/);
    expect((await attemptsOf(w, bill.id))[0]).toMatchObject({ outcome: "failed", http_status: 500 });
    expect((await w.repo.getConnection()).consecutive_errors).toBe(1);
    expect(w.company.bills).toHaveLength(0);
  });

  it("a block from Reckon pauses for an hour straight away", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    w.mock.setBehaviour({ blocked: true });

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/temporarily blocked this company file/);
    const conn = await w.repo.getConnection();
    expect(conn.paused_until).toBe(new Date(w.ctx.now().getTime() + 60 * MINUTE).toISOString());
    expect(posts(w)).toHaveLength(1);
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "paused" });
    expect(posts(w)).toHaveLength(1);

    w.mock.setBehaviour({ blocked: false });
    w.advance(61 * MINUTE);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });

  it.each([
    ["single-user mode", { singleUserMode: true }, /single-user mode/, /Switch to Multi-user Mode/],
    ["the app's Reckon user already logged in", { fileUserLoggedIn: true }, /already logged in to the company file/, /log off/],
  ] as const)("%s is a situation, not an error: it never counts, and the message says what to do", async (_name, behaviour, says, whatToDo) => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const bill = await approvedBill(w);
    w.mock.setBehaviour(behaviour);

    for (let i = 0; i < 5; i++) {
      const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
      expect(result.status).toBe("approved");
      expect(result.message).toMatch(says);
      expect(result.message).toMatch(whatToDo);
      expect(result.message).toMatch(/nothing was sent/);
      expect(isStaffSentence(result.message)).toBe(true);
    }
    expect(posts(w)).toHaveLength(5);
    expect(await w.repo.getConnection()).toMatchObject({ consecutive_errors: 0, paused_until: null });
    expect((await getStatus(w.ctx)).paused_until).toBeNull();

    // and it does not disturb a count that was already running
    await w.repo.saveConnection({ consecutive_errors: 2 });
    await testConnection(w.ctx);
    expect(await w.repo.getConnection()).toMatchObject({ consecutive_errors: 2, paused_until: null });

    w.mock.setBehaviour({ singleUserMode: false, fileUserLoggedIn: false });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });

  it("when the company file goes into single-user mode between the check and the send, the bill fails as not created", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const bill = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ singleUserMode: true });
    };

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/single-user mode/);
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("failed");
    expect(w.company.bills).toHaveLength(0);
    w.beforeSend = null;
    w.mock.setBehaviour({ singleUserMode: false });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });
});

describe("a request document that fails its checks (R7)", () => {
  it("is never sent, comes back as rejected, and is logged", async () => {
    const w = await world();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { name: "BillAddRq", attrs: { requestID: "1" }, children: [{ name: "BillAdd", children: [{ name: "NotAnElement", text: "x" }] }] };

    const { outcome, responses } = await runQbxml(w.ctx, "post", [companyQueryRq("ok"), broken]);

    expect(responses).toBeNull();
    expect(outcome).toMatchObject({ kind: "rejected", httpStatus: NOT_SENT, code: "invalid_request" });
    expect(outcome.kind === "rejected" && outcome.message).toMatch(/Contact support/);
    expect(posts(w)).toHaveLength(0);
    expect(w.processed).toHaveLength(0);
    expect(errors).toHaveBeenCalled();
    const [entry] = await w.repo.listReckonLog(1);
    expect(entry.purpose).toBe("post");
    expect(entry.http_status).toBeNull();
    expect(entry.error).toMatch(/^Not sent: the request document failed its checks/);
    expect(entry.error).toMatch(/Request 2 \(BillAddRq\)/);
    // a fault of ours that never reached Reckon is not a strike against the connection
    expect((await w.repo.getConnection()).consecutive_errors).toBe(0);

    const none = await runQbxml(w.ctx, "test", []);
    expect(none.outcome).toMatchObject({ kind: "rejected", httpStatus: NOT_SENT });
    expect(posts(w)).toHaveLength(0);
  });
});

describe("the Reckon log (R10)", () => {
  it("records every call, and never the password, a token or a key", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const secrets: string[] = [w.mock.file.password, w.mock.config.subscriptionKey, w.mock.config.clientSecret];
    const note = async () => {
      const t = await storedTokens(w);
      if (t.access) secrets.push(t.access);
      if (t.refresh) secrets.push(t.refresh);
    };
    await note();

    // an ordinary send
    const bill = await approvedBill(w);
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    // lists, a test and the file list
    await syncReferenceData(w.ctx);
    await testConnection(w.ctx);
    await listFiles(w.ctx);
    // a renewed token, and one Reckon refuses
    w.advance(3 * HOUR);
    await testConnection(w.ctx);
    await note();
    const { encryptSecret } = await import("@/lib/crypto");
    await w.repo.saveConnection({ access_token_enc: encryptSecret("mock-access-revoked-token") });
    secrets.push("mock-access-revoked-token");
    await testConnection(w.ctx);
    await note();
    // a wrong password
    await saveFileDetails(w.ctx, { file_path: w.mock.file.filePath, file_username: w.mock.file.username, file_password: "wrong-pass-word" });
    secrets.push("wrong-pass-word");
    await testConnection(w.ctx);
    await saveFileDetails(w.ctx, { file_path: w.mock.file.filePath, file_username: w.mock.file.username, file_password: w.mock.file.password });
    // an answer from somewhere in between that repeats what it was sent
    const current = await storedTokens(w);
    w.mock.setBehaviour({ forceStatus: 502, forceBody: `Bad gateway. Authorization: Bearer ${current.access} Password=${w.mock.file.password} key ${w.mock.config.subscriptionKey}` });
    await testConnection(w.ctx);
    // an answer from the company file itself that repeats them (only the log's own scrubbing can catch this one)
    w.rewriteAnswer = (_rq, answer) => answer.replace("<CompanyName>", `<CompanyName>${w.mock.file.password} ${current.access} ${w.mock.config.subscriptionKey} `);
    expect((await testConnection(w.ctx)).ok).toBe(true);
    w.rewriteAnswer = null;
    await testConnection(w.ctx);
    // a send with no answer, the check that finds it, a pending send and its collection
    const lost = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ dropResponse: true });
    };
    await postBills(w.ctx, [lost.id], { id: w.staff.id });
    w.beforeSend = null;
    await tick(w.ctx);
    const slow = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 });
    };
    await postBills(w.ctx, [slow.id], { id: w.staff.id });
    w.beforeSend = null;
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
    await sleep(120);
    await tick(w.ctx);
    await note();

    const entries = await w.repo.listReckonLog(1000);
    const text = await logText(w);
    for (const secret of new Set(secrets)) expect(text.includes(secret), `the log holds ${secret.slice(0, 12)}...`).toBe(false);
    expect(text).toContain("[redacted]");

    // every call is there: one entry per HTTP request to the API (the token service is not the API)
    const apiCalls = w.mock.calls.filter((c) => c.path.toLowerCase().startsWith("/rah/")).length;
    expect(entries).toHaveLength(apiCalls);
    expect(new Set(entries.map((e) => e.purpose))).toEqual(new Set(["post", "duplicate_check", "reconcile", "sync", "test", "poll"]));
    for (const e of entries) {
      expect(typeof e.duration_ms).toBe("number");
      if (e.purpose === "poll") {
        expect(e.request_id).not.toBeNull();
        expect(e.request_xml).toBeNull();
      } else {
        expect(e.request_xml).not.toBeNull();
      }
      // an entry holds an answer or says what went wrong (the file list is not qbXML; its entry only notes that it was fetched)
      const fileList = e.request_xml?.startsWith("GET v2/userfiles") === true;
      expect(fileList || e.response_xml !== null || e.error !== null || e.request_id !== null, JSON.stringify(e).slice(0, 300)).toBe(true);
    }
    const sent = entries.filter((e) => e.purpose === "post");
    expect(sent.every((e) => e.request_xml!.includes("<BillAddRq") && e.batch_id !== null)).toBe(true);
    expect(sent.some((e) => e.http_status === 200 && e.response_xml!.includes("<BillAddRs"))).toBe(true);
    expect(sent.some((e) => e.http_status === 202 && e.request_id !== null)).toBe(true);
    expect(sent.some((e) => e.http_status === null && e.error !== null)).toBe(true);
    const polled = entries.find((e) => e.purpose === "poll" && e.http_status === 200);
    expect(polled?.response_xml).toContain("<BillAddRs");
    expect(polled?.batch_id).toBe(sent.find((e) => e.http_status === 202)!.batch_id);
    expect(entries.some((e) => e.error?.includes("[bad_file_credentials]"))).toBe(true);
    expect(entries.some((e) => e.error?.includes("[token_invalid]"))).toBe(true);
  });
});

describe("an answer from Reckon holding characters the database cannot store", () => {
  const NUL = "\u0000";

  it("is still written to the log, and the lists copied from it are stored clean", async () => {
    const w = await world({ lists: false });
    // NUL padding after the document (seen from Reckon), one inside a supplier's name, and half an emoji in another
    w.rewriteAnswer = (_rq, answer) => `${answer.replace("<Name>", `<Name>${NUL}`).replace("</Name>", "\ud83d</Name>")}${NUL}${NUL}${NUL}`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await syncReferenceData(w.ctx);

    expect(result).toMatchObject({ ok: true });
    const suppliers = (await w.repo.getRefData({ includeInactive: true })).suppliers;
    expect(suppliers.length).toBe(w.company.vendors.length);
    expect(suppliers.every((s) => !/[\u0000\ud800-\udfff]/.test(s.name))).toBe(true);
    expect(suppliers.map((s) => s.name).sort()).toEqual(w.company.vendors.map((v) => v.name).sort());

    const entry = (await w.repo.listReckonLog(10)).find((e) => e.purpose === "sync");
    expect(entry, "the call is in the log").toBeDefined();
    expect(entry!.response_xml).toContain("<VendorRet>");
    expect(entry!.response_xml).not.toContain(NUL);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("Reckon log"))).toEqual([]);
  });

  it("is still written to the log when the answer is a refusal, and the reason kept on the connection is clean", async () => {
    const w = await world();
    w.mock.setBehaviour({ forceStatus: 500, forceBody: `Internal${NUL} error${NUL}${NUL}` });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const { outcome } = await runQbxml(w.ctx, "test", [companyQueryRq("1")]);

    expect(outcome.kind).not.toBe("complete");
    const [entry] = await w.repo.listReckonLog(10);
    expect(entry).toMatchObject({ purpose: "test", http_status: 500 });
    expect(`${entry.response_xml ?? ""}${entry.error ?? ""}`).toContain("Internal error");
    expect(JSON.stringify(entry)).not.toContain("\\u0000");
    const conn = await w.repo.getConnection();
    expect(conn.last_error === null || !conn.last_error.includes(NUL)).toBe(true);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("Reckon log"))).toEqual([]);
  });
});

describe("pollQbxml", () => {
  it("is allowed while sending is paused and while the lock is held, and renews a refused sign-in", async () => {
    const w = await world();
    const run = await (async () => {
      w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 });
      const r = await runQbxml(w.ctx, "test", [companyQueryRq("slow")]);
      w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
      return r;
    })();
    expect(run.outcome.kind).toBe("pending");
    const requestId = run.outcome.kind === "pending" ? run.outcome.requestId : "";
    // a request that is not a send is remembered on the connection, and holds everything else back
    expect(await w.repo.getConnection()).toMatchObject({ pending_request_id: requestId, pending_request_purpose: "test" });
    await expect(runQbxml(w.ctx, "test", [companyQueryRq("next")])).rejects.toMatchObject({ code: "busy" });

    await sleep(120);
    await w.repo.saveConnection({ paused_until: new Date(w.ctx.now().getTime() + HOUR).toISOString() });
    expect(await w.repo.acquireLock("reckon", "another-instance", 330)).toBe(true);
    const { encryptSecret } = await import("@/lib/crypto");
    await w.repo.saveConnection({ access_token_enc: encryptSecret("mock-access-revoked") });

    const polled = await pollQbxml(w.ctx, "poll", requestId);

    expect(polled.outcome.kind).toBe("complete");
    expect(polled.responses?.[0].name).toBe("CompanyQueryRs");
    expect(tokenCalls(w)).toBe(1);

    // the tick clears a finished request that was not a list refresh, and sending can go on
    await w.repo.releaseLock("reckon", "another-instance");
    await resume(w.ctx);
    await tick(w.ctx);
    expect(await w.repo.getConnection()).toMatchObject({ pending_request_id: null, pending_request_purpose: null, pending_request_started_at: null });
    expect((await testConnection(w.ctx)).ok).toBe(true);
  });
});
