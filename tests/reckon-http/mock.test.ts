import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MOCK_MESSAGES, startMockReckon } from "@/lib/reckon/mock/server";
import { COMPANY_RQ, COMPANY_RS, posts, sleep, startTestMock, type TestMock } from "./helpers";

/**
 * The mock talked to directly, the way Reckon's Postman collection talks to the real thing, to pin down that its
 * statuses and bodies are the documented ones (the client tests then prove the client reads them correctly).
 */

let mock: TestMock;
let token: string;

beforeEach(async () => {
  mock = await startTestMock({ blockAfterErrors: 0 });
  token = mock.issueTokens().accessToken;
});
afterEach(async () => {
  await mock.close();
});

function post(body: unknown, opts: { headers?: Record<string, string>; path?: string } = {}) {
  return fetch(`${mock.url}${opts.path ?? "/RAH/v4"}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Ocp-Apim-Subscription-Key": mock.config.subscriptionKey, ...opts.headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function goodBody(overrides: Record<string, unknown> = {}) {
  return { FileName: mock.file.filePath, UserName: mock.file.username, Password: mock.file.password, Operation: COMPANY_RQ, ...overrides };
}

const failed = (Message: string) => ({ RequestId: null, Data: null, Success: false, RetryLater: false, Message });

describe("mock Hosted API: POST v4", () => {
  it("answers a good request with the documented envelope", async () => {
    const res = await post(goodBody());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ RequestId: null, Data: COMPANY_RS, Success: true, RetryLater: false, Message: "QBXML processing complete." });
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["RequestId", "Data", "Success", "RetryLater", "Message"]);
  });

  it("takes the version in either case and the fields in either style, as Reckon's pages write them", async () => {
    expect((await post(goodBody(), { path: "/RAH/V4" })).status).toBe(200);
    expect((await post(goodBody(), { path: "/rah/v4/" })).status).toBe(200);
    const camel = { fileName: mock.file.filePath, userName: mock.file.username, password: mock.file.password, operation: COMPANY_RQ };
    expect((await post(camel)).status).toBe(200);
  });

  it("wants the subscription key first, in the header or in the address", async () => {
    const none = await post(goodBody(), { headers: { "Ocp-Apim-Subscription-Key": "" } });
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ statusCode: 401, message: "Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API." });

    const wrong = await post(goodBody(), { headers: { "Ocp-Apim-Subscription-Key": "nope" } });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { message: string }).message).toMatch(/invalid subscription key/);

    const inAddress = await post(goodBody(), { headers: { "Ocp-Apim-Subscription-Key": "" }, path: `/RAH/v4?subscription-key=${mock.config.subscriptionKey}` });
    expect(inAddress.status).toBe(200);
    expect(mock.processed).toHaveLength(1);
  });

  it("answers 401 with nothing in it for a missing, malformed, unknown or expired token", async () => {
    for (const authorization of ["", token, "Bearer made-up", `Basic ${token}`]) {
      const res = await post(goodBody(), { headers: { Authorization: authorization } });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    }
    mock.setBehaviour({ tokenExpired: true });
    expect((await post(goodBody())).status).toBe(401);
    expect(mock.processed).toHaveLength(0);
  });

  it("checks the request object the way the status table says", async () => {
    // "400 - No Response Body" in Reckon's collection: nothing in the body
    const empty = await post("");
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual(failed("Invalid request object. Failed to deserialize."));

    const nullBody = await post("null");
    expect(nullBody.status).toBe(400);

    // "Json Reader throws an exception during the deserialization of the request": 500
    const broken = await post('{"FileName": "Q:\\Unescaped.QBW"');
    expect(broken.status).toBe(500);
    expect(await broken.json()).toEqual(failed("Invalid request object. Failed to deserialize."));

    const noFile = await post(goodBody({ FileName: "" }));
    expect(noFile.status).toBe(400);
    expect(await noFile.json()).toEqual(failed("QBW Company file not specified."));

    const noOperation = await post(goodBody({ Operation: "" }));
    expect(noOperation.status).toBe(400);
    expect(await noOperation.json()).toEqual(failed("QBXML operation not specified."));

    expect(mock.processed).toHaveLength(0);
  });

  it("answers the company-file problems with the documented status and E-code", async () => {
    const e04 = await post(goodBody({ FileName: "Q:\\Hosted API 2022 R2 AU" }));
    expect(e04.status).toBe(422);
    expect(await e04.json()).toEqual(failed(MOCK_MESSAGES.e04));

    const noUser = await post(goodBody({ UserName: "" }));
    expect(noUser.status).toBe(401);
    expect(await noUser.json()).toEqual(failed(MOCK_MESSAGES.e03));
    expect((await post(goodBody({ Password: "Password" }))).status).toBe(401);
    expect((await post(goodBody({ Password: mock.file.password.toUpperCase() }))).status).toBe(401);

    mock.setBehaviour({ singleUserMode: true });
    const e02 = await post(goodBody());
    expect(e02.status).toBe(422);
    expect(await e02.json()).toEqual(failed(MOCK_MESSAGES.e02));
    mock.setBehaviour({ singleUserMode: false, fileUserLoggedIn: true });
    const e01 = await post(goodBody());
    expect(e01.status).toBe(422);
    expect(await e01.json()).toEqual(failed(MOCK_MESSAGES.e01));
    mock.setBehaviour({ fileUserLoggedIn: false, fileAccessDenied: true });
    const denied = await post(goodBody());
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual(failed("File access authorisation failed for RAH UserID. Access to requested file is denied."));

    expect(mock.processed).toHaveLength(0);
  });

  it("blocks a file after repeated errors within the window, then lets it through again", async () => {
    mock.setBehaviour({ blockAfterErrors: 3, blockWindowMs: 150 });
    for (let i = 0; i < 3; i++) expect((await post(goodBody({ UserName: "Username" }))).status).toBe(401);
    const blocked = await post(goodBody());
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual(failed("The request was blocked due to repeated processing errors associated with this company file."));
    // another file is not affected (it just does not exist here)
    expect((await post(goodBody({ FileName: "Q:\\Other.QBW" }))).status).toBe(422);
    await sleep(200);
    expect((await post(goodBody())).status).toBe(200);
  });

  it("answers a payload of 5 MB or more with a bare 500, as documented", async () => {
    const res = await post(goodBody({ Operation: `<QBXML>${"x".repeat(5_000_000)}</QBXML>` }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(failed("Server error"));
    expect(mock.processed).toHaveLength(0);
  });

  it("answers unreadable qbXML with a 500 and the SDK's parse message", async () => {
    const res = await post(goodBody({ Operation: "<SupplierQueryRq/>" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(failed("Reckon Accounts found an error when parsing the provided XML text stream."));
  });

  it("answers 202 with a RequestId once the request has run past the threshold, and keeps the result for later", async () => {
    mock.setBehaviour({ processingMs: 120, pendingAfterMs: 20 });
    const res = await post(goodBody());
    expect(res.status).toBe(202);
    const pending = (await res.json()) as { RequestId: string };
    expect(pending).toEqual({
      RequestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) as unknown,
      Data: null,
      Success: true,
      RetryLater: true,
      Message: "QBXML result not yet available. To retrieve result, try again later specifying the provided RequestId.",
    });

    const headers = { Authorization: `Bearer ${token}`, "Ocp-Apim-Subscription-Key": mock.config.subscriptionKey };
    const early = await fetch(`${mock.apiBase}/v4/${pending.RequestId}`, { headers });
    expect(early.status).toBe(202);
    expect(((await early.json()) as { RequestId: string }).RequestId).toBe(pending.RequestId);

    await sleep(200);
    const done = await fetch(`${mock.apiBase}/v4/${pending.RequestId}`, { headers });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ Data: COMPANY_RS, Success: true, RetryLater: false, Message: "QBXML processing complete." });

    // "400 - RequestID Status (Blank)" and "(Invalid)" in Reckon's collection
    for (const id of ["null", "909aa74d-97ab-433f-mock-42010a0a3585"]) {
      const missing = await fetch(`${mock.apiBase}/v4/${id}`, { headers });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual(failed("No request exists for the provided Id."));
    }
    expect((await fetch(`${mock.apiBase}/v4/${pending.RequestId}`)).status).toBe(401);
    expect(mock.processed).toHaveLength(1);
  });

  it("dropResponse and forceStatus each apply to one request only", async () => {
    mock.setBehaviour({ dropResponse: true });
    await expect(post(goodBody())).rejects.toThrow();
    expect((await post(goodBody())).status).toBe(200);
    expect(mock.processed).toHaveLength(2);

    mock.setBehaviour({ forceStatus: 503 });
    const forced = await post(goodBody());
    expect(forced.status).toBe(503);
    expect(await forced.json()).toEqual({ statusCode: 503, message: "Service Unavailable" });
    expect((await post(goodBody())).status).toBe(200);
    expect(mock.processed).toHaveLength(3);
    expect(posts(mock).map((c) => c.status)).toEqual([null, 200, 503, 200]);
  });

  it("dropNextAdd loses the next bill or credit sent, and only that: after it is made, before it is not, late it is made later", async () => {
    const BILL_RQ = COMPANY_RQ.replace("<CompanyQueryRq/>", "<BillAddRq requestID=\"1\"><BillAdd/></BillAddRq>");
    const CREDIT_RQ = COMPANY_RQ.replace("<CompanyQueryRq/>", "<VendorCreditAddRq requestID=\"1\"><VendorCreditAdd/></VendorCreditAddRq>");
    mock.setBehaviour({ dropNextAdd: "after" });
    // a query (a send's duplicate check) goes through as usual and leaves the switch set
    expect((await post(goodBody())).status).toBe(200);
    await expect(post(goodBody({ Operation: BILL_RQ }))).rejects.toThrow();
    expect(mock.processed).toEqual([COMPANY_RQ, BILL_RQ]);
    expect((await post(goodBody({ Operation: BILL_RQ }))).status).toBe(200); // one-shot

    mock.setBehaviour({ dropNextAdd: "before" });
    await expect(post(goodBody({ Operation: CREDIT_RQ }))).rejects.toThrow();
    expect(mock.processed).toEqual([COMPANY_RQ, BILL_RQ, BILL_RQ]); // never reached the company file
    expect((await post(goodBody({ Operation: CREDIT_RQ }))).status).toBe(200);

    mock.setBehaviour({ dropNextAdd: "late", lateWriteMs: 150 });
    await expect(post(goodBody({ Operation: BILL_RQ }))).rejects.toThrow();
    expect(mock.processed).toHaveLength(4); // not yet
    for (let i = 0; i < 40 && mock.processed.length < 5; i++) await sleep(25);
    expect(mock.processed).toEqual([COMPANY_RQ, BILL_RQ, BILL_RQ, CREDIT_RQ, BILL_RQ]);
    expect(posts(mock).map((c) => c.status)).toEqual([200, null, 200, null, 200, null]);

    const refused = await fetch(`${mock.url}/__mock/behaviour`, { method: "POST", body: JSON.stringify({ dropNextAdd: "sometimes" }) });
    expect(refused.status).toBe(400);
  });

  it("revokeTokens forgets every token handed out, once: the old ones are refused, new ones work", async () => {
    const old = mock.issueTokens();
    mock.setBehaviour({ revokeTokens: true });
    expect((await post(goodBody())).status).toBe(401);
    const refresh = await fetch(`${mock.url}/connect/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: old.refreshToken ?? "", client_id: mock.config.clientId, client_secret: mock.config.clientSecret }).toString(),
    });
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toEqual({ error: "invalid_grant" });
    token = mock.issueTokens().accessToken;
    expect((await post(goodBody())).status).toBe(200);
    expect(((await (await fetch(`${mock.url}/__mock/behaviour`)).json()) as { revokeTokens: boolean }).revokeTokens).toBe(false);
  });

  it("answers anything else under /RAH with the documented 404", async () => {
    const res = await post(goodBody(), { path: "/rah/v24" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ Message: `No HTTP resource was found that matches the request URI '${mock.url}/rah/v24'.` });
  });
});

describe("mock Hosted API: the other endpoints", () => {
  it("Heartbeat answers OK with the key and without a token", async () => {
    const ok = await fetch(`${mock.apiBase}/Heartbeat?subscription-key=${mock.config.subscriptionKey}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toBe("OK");
    expect((await fetch(`${mock.apiBase}/Heartbeat`)).status).toBe(401);
  });

  it("userfiles lists the files in Reckon's shape", async () => {
    const res = await fetch(`${mock.apiBase}/V2/userfiles`, { headers: { Authorization: `Bearer ${token}`, "Ocp-Apim-Subscription-Key": mock.config.subscriptionKey } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { numberOfFiles: number; availableFiles: Array<Record<string, string>> };
    expect(body.numberOfFiles).toBe(body.availableFiles.length);
    expect(body.availableFiles[0]).toEqual({ fileName: "Mock Company.QBW", filePath: "Q:\\Mock Company.QBW", lastWrite_datetime: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as unknown });
    expect((await fetch(`${mock.apiBase}/v2/userfiles`, { headers: { "Ocp-Apim-Subscription-Key": mock.config.subscriptionKey } })).status).toBe(401);
  });

  it("the behaviour switchboard changes settings while running and is not recorded", async () => {
    const changed = await fetch(`${mock.url}/__mock/behaviour`, { method: "POST", body: JSON.stringify({ singleUserMode: true, processingMs: 5 }) });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ singleUserMode: true, processingMs: 5 });
    expect((await post(goodBody())).status).toBe(422);

    expect((await fetch(`${mock.url}/__mock/behaviour`, { method: "POST", body: JSON.stringify({ singleUserMod: true }) })).status).toBe(400);
    expect((await fetch(`${mock.url}/__mock/behaviour`, { method: "POST", body: JSON.stringify({ processingMs: "soon" }) })).status).toBe(400);
    expect((await fetch(`${mock.url}/__mock/behaviour`, { method: "POST", body: JSON.stringify({ forceStatus: 502, forceBody: "x" }) })).status).toBe(200);
    expect(mock.calls.map((c) => c.path)).toEqual(["/RAH/v4"]);
  });

  it("shows what the company file holds at /__mock/company (GET only, not recorded), and is a 404 without inspect", async () => {
    expect((await fetch(`${mock.url}/__mock/company`)).status).toBe(404);
    const held = { bills: [{ txnId: "1-1", refNumber: "INV-1" }], vendorCredits: [], vendors: [] };
    const shown = await startTestMock({ inspect: () => held });
    try {
      const res = await fetch(`${shown.url}/__mock/company`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(held);
      expect((await fetch(`${shown.url}/__mock/company`, { method: "POST", body: "{}" })).status).toBe(405);
      expect(shown.calls).toEqual([]);
    } finally {
      await shown.close();
    }
  });

  it("takes a change made in Reckon's own screens at POST /__mock/company when it has edit, and is not recorded", async () => {
    const asked: unknown[] = [];
    const editable = await startTestMock({
      inspect: () => ({ asked }),
      edit: (body) => {
        if ((body as { bad?: boolean }).bad) throw new Error("no such supplier");
        asked.push(body);
        return { done: true };
      },
    });
    try {
      const ok = await fetch(`${editable.url}/__mock/company`, { method: "POST", body: JSON.stringify({ setActive: { list: "vendors", name: "X", active: false } }) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ done: true });
      const bad = await fetch(`${editable.url}/__mock/company`, { method: "POST", body: JSON.stringify({ bad: true }) });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: "no such supplier" });
      expect((await fetch(`${editable.url}/__mock/company`, { method: "POST", body: "not json" })).status).toBe(400);
      expect(await (await fetch(`${editable.url}/__mock/company`)).json()).toEqual({ asked: [{ setActive: { list: "vendors", name: "X", active: false } }] });
      expect(editable.calls).toEqual([]);
    } finally {
      await editable.close();
    }
  });
});

describe("mock identity server", () => {
  const authorizeUrl = (params: Record<string, string>) =>
    `${mock.identityBase}/connect/authorize?${new URLSearchParams({ client_id: mock.config.clientId, response_type: "code", scope: "openid read write offline_access", redirect_uri: mock.config.redirectUri, state: "random_state", nonce: "random_nonce", ...params })}`;

  const tokenCall = (form: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${mock.identityBase}/connect/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${mock.config.clientId}:${mock.config.clientSecret}`).toString("base64")}`,
        ...headers,
      },
      body: new URLSearchParams(form).toString(),
    });

  async function codeFor(params: Record<string, string> = {}): Promise<string> {
    const res = await fetch(authorizeUrl(params), { redirect: "manual" });
    return new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
  }

  it("the flow exactly as Reckon documents it (no PKCE) works, with the documented token answer", async () => {
    const code = await codeFor();
    const res = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: mock.config.redirectUri });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(tokens)).toEqual(["id_token", "access_token", "expires_in", "token_type", "refresh_token"]);
    expect(tokens).toMatchObject({ expires_in: 10800, token_type: "Bearer" });

    const refreshed = await tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token as string, redirect_uri: mock.config.redirectUri });
    expect(refreshed.status).toBe(200);
    expect(Object.keys((await refreshed.json()) as object)).toEqual(["access_token", "expires_in", "token_type", "refresh_token"]);
    // rotation: the first refresh token is spent
    const again = await tokenCall({ grant_type: "refresh_token", refresh_token: tokens.refresh_token as string });
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ error: "invalid_grant" });
  });

  it("holds a code to its PKCE challenge when one was sent", async () => {
    const code = await codeFor({ code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" });
    const missing = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: mock.config.redirectUri });
    expect(await missing.json()).toEqual({ error: "invalid_grant" });

    const second = await codeFor({ code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" });
    const good = await tokenCall({ grant_type: "authorization_code", code: second, redirect_uri: mock.config.redirectUri, code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" });
    expect(good.status).toBe(200);

    // only S256 is on offer
    const plain = await fetch(authorizeUrl({ code_challenge: "abc", code_challenge_method: "plain" }), { redirect: "manual" });
    expect(new URL(plain.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
  });

  it("checks who is asking: client id and secret, form encoding, grant type", async () => {
    const code = await codeFor();
    const badSecret = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: mock.config.redirectUri }, { Authorization: `Basic ${Buffer.from("mock-client-id:wrong").toString("base64")}` });
    expect(badSecret.status).toBe(400);
    expect(await badSecret.json()).toEqual({ error: "invalid_client" });
    expect((await tokenCall({ grant_type: "authorization_code", code }, { Authorization: "" })).status).toBe(400);

    const asJson = await fetch(`${mock.identityBase}/connect/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(await asJson.json()).toEqual({ error: "invalid_request" });

    const password = await tokenCall({ grant_type: "password", username: "1234567-1", password: "x" });
    expect(await password.json()).toEqual({ error: "unsupported_grant_type" });
  });

  it("gives no refresh token unless offline_access was asked for", async () => {
    const code = await codeFor({ scope: "openid read write" });
    const tokens = (await (await tokenCall({ grant_type: "authorization_code", code, redirect_uri: mock.config.redirectUri })).json()) as Record<string, unknown>;
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeUndefined();

    const unknownScope = await fetch(authorizeUrl({ scope: "openid admin" }), { redirect: "manual" });
    expect(new URL(unknownScope.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_scope");
  });

  it("never records the secrets that pass through the token endpoint", async () => {
    const code = await codeFor();
    await tokenCall({ grant_type: "authorization_code", code, redirect_uri: mock.config.redirectUri });
    const recorded = JSON.stringify(mock.calls);
    expect(recorded).not.toContain(code);
    expect(recorded).not.toContain(mock.config.clientSecret);
    expect(mock.calls.map((c) => `${c.method} ${c.path} ${c.status}`)).toEqual(["GET /connect/authorize 302", "POST /connect/token 200"]);
  });
});

describe("startMockReckon", () => {
  it("listens on the port it is given and uses the options it is given", async () => {
    const probe = await startMockReckon({ process: () => "" });
    const port = Number(new URL(probe.url).port);
    await probe.close();

    const custom = await startMockReckon({
      port,
      process: () => "<QBXML/>",
      clientId: "my-client",
      clientSecret: "my-secret",
      subscriptionKey: "my-key",
      redirectUris: ["http://localhost:3000/api/reckon/callback", "http://127.0.0.1:3000/api/reckon/callback"],
      file: { filePath: "\\\\SERVER\\share$\\G&T.QBW", username: "Bills", password: "pw" },
      accessTokenLifetimeSec: 60,
    });
    try {
      expect(custom.url).toBe(`http://127.0.0.1:${port}`);
      expect(custom.apiBase).toBe(`http://127.0.0.1:${port}/RAH`);
      expect(custom.identityBase).toBe(`http://127.0.0.1:${port}`);
      expect(custom.config).toEqual({
        apiBase: custom.apiBase,
        identityBase: custom.identityBase,
        clientId: "my-client",
        clientSecret: "my-secret",
        redirectUri: "http://localhost:3000/api/reckon/callback",
        subscriptionKey: "my-key",
        scope: "openid read write offline_access",
      });
      const tokens = custom.issueTokens();
      const life = new Date(tokens.expiresAt).getTime() - Date.now();
      expect(life).toBeGreaterThan(55_000);
      expect(life).toBeLessThanOrEqual(60_000);
      expect(tokens.refreshToken).toBeTruthy();
    } finally {
      await custom.close();
    }
  });
});
