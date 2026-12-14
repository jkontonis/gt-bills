import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeat, listCompanyFiles } from "@/lib/reckon/client";
import { buildAuthorizeUrl, createPkcePair, createState, exchangeCode, pkceChallenge, refreshTokens } from "@/lib/reckon/oauth";
import { ReckonAuthError, type ReckonConfig } from "@/lib/reckon/types";
import { hangingFetch, headersOf, recordingFetch, startTestMock, type TestMock } from "./helpers";

let mock: TestMock;
let cfg: ReckonConfig;

beforeEach(async () => {
  mock = await startTestMock();
  cfg = mock.config;
});
afterEach(async () => {
  vi.useRealTimers();
  await mock.close();
});

/** Plays the browser: follows the authorize address and returns what Reckon sends back to the callback. */
async function signInAtReckon(authorizeUrl: string): Promise<URL> {
  const res = await fetch(authorizeUrl, { redirect: "manual" });
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location") ?? "");
}

async function authError(run: () => Promise<unknown>): Promise<ReckonAuthError> {
  try {
    await run();
  } catch (e) {
    expect(e).toBeInstanceOf(ReckonAuthError);
    return e as ReckonAuthError;
  }
  throw new Error("expected a ReckonAuthError");
}

describe("createPkcePair", () => {
  it("makes a fresh verifier and its S256 challenge", () => {
    const a = createPkcePair();
    const b = createPkcePair();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challenge).toBe(createHash("sha256").update(a.verifier).digest("base64url"));
    expect(a.challenge).toBe(pkceChallenge(a.verifier));
    expect(a.verifier).not.toBe(b.verifier);
  });

  it("matches the worked example in RFC 7636", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("buildAuthorizeUrl", () => {
  it("builds Reckon's documented authorize call, plus the PKCE challenge", () => {
    const url = buildAuthorizeUrl(cfg, { state: "state-1", codeChallenge: "challenge-1" });
    expect(url.startsWith(`${cfg.identityBase}/connect/authorize?`)).toBe(true);
    // exactly as in Reckon's sample: scope=openid+read+write+offline_access
    expect(url).toContain("scope=openid+read+write+offline_access");
    const q = new URL(url).searchParams;
    expect(q.get("client_id")).toBe(cfg.clientId);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("openid read write offline_access");
    expect(q.get("redirect_uri")).toBe(cfg.redirectUri);
    expect(q.get("state")).toBe("state-1");
    expect(q.get("nonce")).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(q.get("code_challenge")).toBe("challenge-1");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect([...q.keys()].sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "nonce", "redirect_uri", "response_type", "scope", "state"]);
  });

  it("never carries the client secret or subscription key", () => {
    const url = buildAuthorizeUrl(cfg, { state: createState(), codeChallenge: createPkcePair().challenge });
    expect(url).not.toContain(cfg.clientSecret);
    expect(url).not.toContain(cfg.subscriptionKey);
  });

  it("refuses to build a sign-in address without a state or a challenge", () => {
    expect(() => buildAuthorizeUrl(cfg, { state: "", codeChallenge: "x" })).toThrowError(/state/);
    expect(() => buildAuthorizeUrl(cfg, { state: "x", codeChallenge: "" })).toThrowError(/challenge/);
  });
});

describe("signing in against the mock", () => {
  it("goes all the way: authorize, code exchange with PKCE, calling the API, refreshing", async () => {
    const pkce = createPkcePair();
    const state = createState();
    const back = await signInAtReckon(buildAuthorizeUrl(cfg, { state, codeChallenge: pkce.challenge }));

    // "http://127.0.0.1/?code=<>&state=random_state&session_state=..."
    expect(`${back.origin}${back.pathname}`).toBe(cfg.redirectUri);
    expect(back.searchParams.get("state")).toBe(state);
    expect(back.searchParams.get("session_state")).toBeTruthy();
    const code = back.searchParams.get("code") ?? "";
    expect(code).not.toBe("");

    const before = Date.now();
    const first = await exchangeCode(cfg, { code, codeVerifier: pkce.verifier });
    expect(first.accessToken).toBeTruthy();
    expect(first.refreshToken).toBeTruthy();
    // 10800 seconds (180 minutes) less the 120 second margin
    const life = new Date(first.expiresAt).getTime() - before;
    expect(life).toBeGreaterThanOrEqual((10_800 - 120) * 1000);
    expect(life).toBeLessThan((10_800 - 120) * 1000 + 5_000);

    // the access token works against the API
    expect((await listCompanyFiles(cfg, first.accessToken)).length).toBeGreaterThan(0);

    const second = await refreshTokens(cfg, first.refreshToken as string);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(second.refreshToken).toBeTruthy();
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect((await listCompanyFiles(cfg, second.accessToken)).length).toBeGreaterThan(0);

    // the new refresh token carries on working; each one only once
    const third = await refreshTokens(cfg, second.refreshToken as string);
    expect(third.refreshToken).not.toBe(second.refreshToken);

    expect(mock.calls.map((c) => `${c.method} ${c.path} ${c.status}`)).toEqual([
      "GET /connect/authorize 302",
      "POST /connect/token 200",
      "GET /RAH/v2/userfiles 200",
      "POST /connect/token 200",
      "GET /RAH/v2/userfiles 200",
      "POST /connect/token 200",
    ]);
  });

  it("reusing an old refresh token means a person has to connect again", async () => {
    const tokens = mock.issueTokens();
    await refreshTokens(cfg, tokens.refreshToken as string);
    const err = await authError(() => refreshTokens(cfg, tokens.refreshToken as string));
    expect(err.reconnect).toBe(true);
    expect(err.message).toMatch(/connect to Reckon again/i);
    expect(err.detail).toBe("HTTP 400 invalid_grant");
  });

  it("a refresh token Reckon has never heard of, or has let lapse, also means connecting again", async () => {
    expect((await authError(() => refreshTokens(cfg, "made-up-token"))).reconnect).toBe(true);
    expect((await authError(() => refreshTokens(cfg, ""))).reconnect).toBe(true);

    mock.setBehaviour({ refreshTokenLifetimeSec: 0 });
    const lapsed = mock.issueTokens();
    expect((await authError(() => refreshTokens(cfg, lapsed.refreshToken as string))).reconnect).toBe(true);
  });

  it("refuses a code presented with the wrong PKCE verifier, and the code is then spent", async () => {
    const pkce = createPkcePair();
    const back = await signInAtReckon(buildAuthorizeUrl(cfg, { state: "s", codeChallenge: pkce.challenge }));
    const code = back.searchParams.get("code") as string;

    const err = await authError(() => exchangeCode(cfg, { code, codeVerifier: createPkcePair().verifier }));
    expect(err.reconnect).toBe(true);
    expect(err.message).toMatch(/connect to Reckon again/i);
    // the right verifier is too late now
    await authError(() => exchangeCode(cfg, { code, codeVerifier: pkce.verifier }));
  });

  it("a code only works once", async () => {
    const pkce = createPkcePair();
    const back = await signInAtReckon(buildAuthorizeUrl(cfg, { state: "s", codeChallenge: pkce.challenge }));
    const code = back.searchParams.get("code") as string;
    await exchangeCode(cfg, { code, codeVerifier: pkce.verifier });
    expect((await authError(() => exchangeCode(cfg, { code, codeVerifier: pkce.verifier }))).reconnect).toBe(true);
  });

  it("refuses a code when the callback address differs from the one that asked for it", async () => {
    const pkce = createPkcePair();
    const back = await signInAtReckon(buildAuthorizeUrl(cfg, { state: "s", codeChallenge: pkce.challenge }));
    const code = back.searchParams.get("code") as string;
    await authError(() => exchangeCode({ ...cfg, redirectUri: `${cfg.redirectUri}/other` }, { code, codeVerifier: pkce.verifier }));
  });

  it("the mock's sign-in page turns away an unknown app or an unregistered callback without redirecting", async () => {
    const good = buildAuthorizeUrl(cfg, { state: "s", codeChallenge: createPkcePair().challenge });

    const unknownClient = await fetch(buildAuthorizeUrl({ ...cfg, clientId: "someone-else" }, { state: "s", codeChallenge: createPkcePair().challenge }), { redirect: "manual" });
    expect(unknownClient.status).toBe(400);
    expect(unknownClient.headers.get("location")).toBeNull();

    // "if you told Reckon that your callback URl was http://127.0.0.1 and you send https://127.0.0.1 it will be rejected"
    const wrongCallback = await fetch(buildAuthorizeUrl({ ...cfg, redirectUri: cfg.redirectUri.replace("http://", "https://") }, { state: "s", codeChallenge: createPkcePair().challenge }), {
      redirect: "manual",
    });
    expect(wrongCallback.status).toBe(400);
    expect(wrongCallback.headers.get("location")).toBeNull();

    // anything else wrong goes back to the callback as an OAuth error, with the state
    const implicit = await fetch(good.replace("response_type=code", "response_type=token"), { redirect: "manual" });
    const back = new URL(implicit.headers.get("location") ?? "");
    expect(back.searchParams.get("error")).toBe("unsupported_response_type");
    expect(back.searchParams.get("state")).toBe("s");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("a wrong client secret is a set-up problem, not a reason to make staff reconnect", async () => {
    const tokens = mock.issueTokens();
    const err = await authError(() => refreshTokens({ ...cfg, clientSecret: "wrong-secret" }, tokens.refreshToken as string));
    expect(err.reconnect).toBe(false);
    expect(err.detail).toBe("HTTP 400 invalid_client");
    expect(err.message).not.toContain("wrong-secret");
    // and the refresh token was not used up by the failed attempt
    await refreshTokens(cfg, tokens.refreshToken as string);
  });

  it("an access token past its lifetime is turned away by the API", async () => {
    mock.setBehaviour({ accessTokenLifetimeSec: 0 });
    const tokens = mock.issueTokens();
    await expect(listCompanyFiles(cfg, tokens.accessToken)).rejects.toMatchObject({ name: "ReckonApiError", code: "token_invalid", httpStatus: 401 });
    expect(await heartbeat(cfg)).toBe(true); // the heartbeat needs no sign-in
  });
});

describe("the token requests themselves", () => {
  it("exchangeCode posts the documented form with Basic client authentication", async () => {
    const pkce = createPkcePair();
    const back = await signInAtReckon(buildAuthorizeUrl(cfg, { state: "s", codeChallenge: pkce.challenge }));
    const code = back.searchParams.get("code") as string;
    const rec = recordingFetch();
    await exchangeCode(cfg, { code, codeVerifier: pkce.verifier }, { fetchImpl: rec.impl });

    expect(rec.seen).toHaveLength(1);
    const { url, init } = rec.seen[0];
    expect(url).toBe(`${cfg.identityBase}/connect/token`);
    expect(init.method).toBe("POST");
    const headers = headersOf(init);
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    // Authorization: Basic <<CLIENTID:CLIENTSECRET ENCODED IN BASE64>>
    expect(headers.authorization).toBe(`Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`);
    const form = new URLSearchParams(init.body as string);
    expect(Object.fromEntries(form)).toEqual({ grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, code_verifier: pkce.verifier });
    // the secret travels in the header only
    expect(init.body as string).not.toContain(cfg.clientSecret);
    expect(url).not.toContain(cfg.clientSecret);
  });

  it("refreshTokens posts the documented form with the same headers", async () => {
    const tokens = mock.issueTokens();
    const rec = recordingFetch();
    await refreshTokens(cfg, tokens.refreshToken as string, { fetchImpl: rec.impl });

    expect(rec.seen).toHaveLength(1);
    const { url, init } = rec.seen[0];
    expect(url).toBe(`${cfg.identityBase}/connect/token`);
    expect(init.method).toBe("POST");
    const headers = headersOf(init);
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(headers.authorization).toBe(`Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      redirect_uri: cfg.redirectUri,
    });
  });

  it("works out expiresAt as now + expires_in less 120 seconds", async () => {
    const now = () => new Date("2026-03-02T01:00:00.000Z");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id_token: "", access_token: "at-1", expires_in: 10800, token_type: "Bearer", refresh_token: "rt-2" }), { status: 200 });
    expect(await refreshTokens(cfg, "rt-1", { fetchImpl, now })).toEqual({ accessToken: "at-1", refreshToken: "rt-2", expiresAt: "2026-03-02T03:58:00.000Z" });
    expect(await exchangeCode(cfg, { code: "c", codeVerifier: "v" }, { fetchImpl, now })).toEqual({ accessToken: "at-1", refreshToken: "rt-2", expiresAt: "2026-03-02T03:58:00.000Z" });
  });

  it("keeps the refresh token in use when a refresh answer does not carry a new one", async () => {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ access_token: "at-1", expires_in: 600, token_type: "Bearer" }), { status: 200 });
    expect((await refreshTokens(cfg, "rt-1", { fetchImpl })).refreshToken).toBe("rt-1");
    // a first sign-in that comes back without one has none
    expect((await exchangeCode(cfg, { code: "c", codeVerifier: "v" }, { fetchImpl })).refreshToken).toBeNull();
  });

  it("treats an answer with no usable lifetime as short-lived rather than losing the tokens", async () => {
    const now = () => new Date("2026-03-02T01:00:00.000Z");
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ access_token: "at-1", refresh_token: "rt-2" }), { status: 200 });
    const tokens = await refreshTokens(cfg, "rt-1", { fetchImpl, now });
    expect(tokens.refreshToken).toBe("rt-2");
    expect(tokens.expiresAt).toBe("2026-03-02T01:03:00.000Z");
  });

  it("network trouble is not a reason to reconnect", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    const err = await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl }));
    expect(err.reconnect).toBe(false);
    expect(err.message).toMatch(/couldn't reach Reckon's sign-in service/i);
    expect(err.detail).toBe("TypeError (ECONNREFUSED)");
  });

  it("really cannot connect: nothing listening", async () => {
    const dead = { ...cfg };
    await mock.close();
    const err = await authError(() => refreshTokens(dead, "rt-1"));
    expect(err.reconnect).toBe(false);
    expect(err.message).toMatch(/couldn't reach Reckon's sign-in service/i);
    expect(err.detail).toBe("Error (ECONNREFUSED)");
  });

  // A sign-in code and a refresh token each work once. Node's own fetch would answer a 421 by sending the request
  // again, and a 307 by sending it (client secret and all) wherever the redirect points.
  for (const status of [307, 308, 421, 503]) {
    it(`sends a token request once, whatever comes back (${status})`, async () => {
      let hits = 0;
      const server = http.createServer((req, res) => {
        hits++;
        req.resume();
        res.writeHead(status, { Location: `${mock.identityBase}/connect/token` });
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      try {
        const elsewhere = { ...cfg, identityBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
        const tokens = mock.issueTokens();
        const err = await authError(() => refreshTokens(elsewhere, tokens.refreshToken as string));
        expect(err.reconnect).toBe(false);
        expect(err.detail).toBe(`HTTP ${status}`);
        await authError(() => exchangeCode(elsewhere, { code: "c", codeVerifier: "v" }));
        expect(hits).toBe(2);
        // nothing was carried on to the real token address, so the refresh token is still good
        expect(mock.calls.filter((c) => c.path === "/connect/token")).toHaveLength(0);
        expect((await refreshTokens(cfg, tokens.refreshToken as string)).accessToken).toBeTruthy();
        expect(mock.calls.filter((c) => c.path === "/connect/token")).toHaveLength(1);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    });
  }

  it("a 5xx from Reckon is not a reason to reconnect", async () => {
    for (const status of [500, 502, 503]) {
      const fetchImpl: typeof fetch = async () => new Response("<html>Service Unavailable</html>", { status });
      const err = await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl }));
      expect(err.reconnect).toBe(false);
      expect(err.message).toMatch(/try again in a few minutes/i);
      expect(err.detail).toBe(`HTTP ${status}`);
    }
  });

  it("a 200 we cannot read is not a reason to reconnect, and nothing from it is repeated", async () => {
    const fetchImpl: typeof fetch = async () => new Response('{"refresh_token":"rt-secret-2"}', { status: 200 });
    const err = await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl }));
    expect(err.reconnect).toBe(false);
    expect(`${err.message} ${err.detail}`).not.toContain("rt-secret-2");
  });

  it("only invalid_grant means reconnect; other refusals do not throw the stored token away", async () => {
    const refusal = (error: string, status = 400): typeof fetch => async () => new Response(JSON.stringify({ error }), { status });
    expect((await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl: refusal("invalid_grant") }))).reconnect).toBe(true);
    for (const error of ["invalid_client", "unauthorized_client", "invalid_request", "unsupported_grant_type", "invalid_scope"]) {
      expect((await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl: refusal(error) }))).reconnect).toBe(false);
    }
    expect((await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl: refusal("invalid_client", 401) }))).reconnect).toBe(false);
  });

  it("keeps secrets out of the error even when Reckon repeats them", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "invalid_request", error_description: `bad token rt-1 for secret ${cfg.clientSecret}` }), { status: 400 });
    const err = await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl }));
    expect(err.detail).toBe("HTTP 400 invalid_request: bad token [redacted] for secret [redacted]");
  });

  it("gives up after 30 seconds", async () => {
    vi.useFakeTimers();
    let settled: ReckonAuthError | null = null;
    const pending = refreshTokens(cfg, "rt-1", { fetchImpl: hangingFetch }).catch((e: ReckonAuthError) => {
      settled = e;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBeInstanceOf(ReckonAuthError);
    expect((settled as unknown as ReckonAuthError).reconnect).toBe(false);
    expect((settled as unknown as ReckonAuthError).message).toMatch(/took too long/i);
  });

  it("does not try a token request twice", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      throw new TypeError("fetch failed");
    };
    await authError(() => refreshTokens(cfg, "rt-1", { fetchImpl }));
    await authError(() => exchangeCode(cfg, { code: "c", codeVerifier: "v" }, { fetchImpl }));
    expect(calls).toBe(2);
  });
});
