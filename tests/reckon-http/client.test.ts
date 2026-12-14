import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRequestBody,
  heartbeat,
  listCompanyFiles,
  MAX_REQUEST_BYTES,
  NOT_SENT,
  pollRequest,
  ReckonApiError,
  redactRequestForLog,
  sendOnce,
  submitQbxml,
  SUBMIT_TIMEOUT_MS,
} from "@/lib/reckon/client";
import { MOCK_MESSAGES } from "@/lib/reckon/mock/server";
import type { FileCredentials, RahErrorCode, RahOutcome, ReckonConfig } from "@/lib/reckon/types";
import { COMPANY_RQ, COMPANY_RS, hangingFetch, headersOf, posts, recordingFetch, sleep, startTestMock, type TestMock } from "./helpers";

let mock: TestMock;
let cfg: ReckonConfig;
let file: FileCredentials;
let token: string;

beforeEach(async () => {
  mock = await startTestMock({ blockAfterErrors: 0 });
  cfg = mock.config;
  file = mock.file;
  token = mock.issueTokens().accessToken;
});
afterEach(async () => {
  vi.useRealTimers();
  await mock.close();
});

function expectRejected(outcome: RahOutcome, code: RahErrorCode, httpStatus: number) {
  expect(outcome).toMatchObject({ kind: "rejected", code, httpStatus });
}

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * A bare HTTP server for answers the mock has no reason to give. `answer` is called once the whole request has
 * arrived; `hits` is every request that reached it, which is how "sent exactly once" is checked.
 */
async function withServer<T>(
  answer: (req: http.IncomingMessage, res: http.ServerResponse, hit: Hit) => void,
  run: (base: string, hits: Hit[]) => Promise<T>,
): Promise<T> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const hit = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      hits.push(hit);
      answer(req, res, hit);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

/** Nothing the client hands back may carry the access token, the file password or the subscription key. */
function expectNoSecrets(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(token);
  expect(text).not.toContain(file.password);
  expect(text).not.toContain(cfg.subscriptionKey);
}

describe("submitQbxml", () => {
  it("sends the document once and returns Reckon's qbXML answer", async () => {
    const rec = recordingFetch();
    const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ, { fetchImpl: rec.impl });
    expect(outcome).toEqual({ kind: "complete", httpStatus: 200, data: COMPANY_RS });

    expect(posts(mock)).toEqual([{ method: "POST", path: "/RAH/v4", status: 200, qbxml: COMPANY_RQ }]);
    expect(mock.processed).toEqual([COMPANY_RQ]);

    // the request, exactly as Reckon documents it
    expect(rec.seen).toHaveLength(1);
    const { url, init } = rec.seen[0];
    expect(url).toBe(`${cfg.apiBase}/v4`);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const headers = headersOf(init);
    expect(headers.authorization).toBe(`Bearer ${token}`);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["ocp-apim-subscription-key"]).toBe(cfg.subscriptionKey);
    expect(url).not.toContain(cfg.subscriptionKey);
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(Object.keys(body)).toEqual(["FileName", "UserName", "Password", "Operation"]);
    expect(body).toEqual({ FileName: file.filePath, UserName: file.username, Password: file.password, Operation: COMPANY_RQ });
    // "Note the double backslash as each slash needs to be escaped within JSON"
    expect(init.body as string).toContain('"FileName":"Q:\\\\Mock Company.QBW"');
  });

  it("uses a 280 second timeout unless told otherwise", async () => {
    expect(SUBMIT_TIMEOUT_MS).toBe(280_000);
    vi.useFakeTimers();
    let outcome: RahOutcome | null = null;
    const pending = submitQbxml(cfg, token, file, COMPANY_RQ, { fetchImpl: hangingFetch }).then((o) => {
      outcome = o;
    });
    await vi.advanceTimersByTimeAsync(279_999);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null });
    expect((outcome as unknown as { message: string }).message).toMatch(/didn't answer within 5 minutes/);
  });

  it("turns a still-running answer into pending, then polls to completion without sending again", async () => {
    mock.setBehaviour({ processingMs: 250, pendingAfterMs: 30 });
    const submitted = await submitQbxml(cfg, token, file, COMPANY_RQ);
    expect(submitted.kind).toBe("pending");
    if (submitted.kind !== "pending") return;
    expect(submitted.httpStatus).toBe(202);
    expect(submitted.requestId).toMatch(/^[0-9a-f-]{36}$/);

    // too early: still running, same reference
    expect(await pollRequest(cfg, token, submitted.requestId)).toEqual({ kind: "pending", httpStatus: 202, requestId: submitted.requestId });

    let outcome: RahOutcome = submitted;
    for (let i = 0; i < 100 && outcome.kind === "pending"; i++) {
      await sleep(25);
      outcome = await pollRequest(cfg, token, submitted.requestId);
    }
    expect(outcome).toEqual({ kind: "complete", httpStatus: 200, data: COMPANY_RS });
    // asking again later gives the same answer
    expect(await pollRequest(cfg, token, submitted.requestId)).toEqual(outcome);

    expect(posts(mock)).toHaveLength(1);
    expect(mock.processed).toHaveLength(1);
    expect(mock.calls.filter((c) => c.method === "GET" && c.path === `/RAH/v4/${submitted.requestId}`).length).toBeGreaterThanOrEqual(3);
  });

  describe("answers that mean Reckon did not process the document", () => {
    const cases: Array<{ name: string; arrange: () => { file?: FileCredentials; cfg?: ReckonConfig; qbxml?: string }; code: RahErrorCode; status: number; says: RegExp; raw?: string }> = [
      {
        name: "single-user mode (E02)",
        arrange: () => {
          mock.setBehaviour({ singleUserMode: true });
          return {};
        },
        code: "single_user_mode",
        status: 422,
        says: /single-user mode.*switch it to multi-user mode.*or close it, then try again/i,
        raw: MOCK_MESSAGES.e02,
      },
      {
        name: "the API's file user already logged in (E01)",
        arrange: () => {
          mock.setBehaviour({ fileUserLoggedIn: true });
          return {};
        },
        code: "file_user_logged_in",
        status: 422,
        says: /already logged in to the company file.*log off/i,
        raw: MOCK_MESSAGES.e01,
      },
      {
        name: "wrong company-file password (E03)",
        arrange: () => ({ file: { ...file, password: "not-the-password" } }),
        code: "bad_file_credentials",
        status: 401,
        says: /username and password.*Settings/i,
        raw: MOCK_MESSAGES.e03,
      },
      {
        name: "wrong company-file username (E03), which is case-sensitive",
        arrange: () => ({ file: { ...file, username: file.username.toUpperCase() } }),
        code: "bad_file_credentials",
        status: 401,
        says: /case-sensitive/i,
        raw: MOCK_MESSAGES.e03,
      },
      {
        name: "wrong company file path (E04)",
        arrange: () => ({ file: { ...file, filePath: "Q:\\No Such File.QBW" } }),
        code: "bad_file_path",
        status: 422,
        says: /couldn't open the company file.*Ctrl\+1/i,
        raw: MOCK_MESSAGES.e04,
      },
      {
        name: "no access to a shared file (403)",
        arrange: () => {
          mock.setBehaviour({ fileAccessDenied: true });
          return {};
        },
        code: "file_access_denied",
        status: 403,
        says: /isn't allowed to open that company file/i,
        raw: MOCK_MESSAGES.fileAccessDenied,
      },
      {
        name: "file blocked after repeated errors (403)",
        arrange: () => {
          mock.setBehaviour({ blocked: true });
          return {};
        },
        code: "blocked",
        status: 403,
        says: /temporarily blocked.*Don't keep retrying/i,
        raw: MOCK_MESSAGES.blocked,
      },
      {
        name: "expired access token (401 with nothing in it)",
        arrange: () => {
          mock.setBehaviour({ tokenExpired: true });
          return {};
        },
        code: "token_invalid",
        status: 401,
        says: /connect to Reckon again/i,
      },
      {
        name: "wrong subscription key (401 from the gateway)",
        arrange: () => ({ cfg: { ...cfg, subscriptionKey: "not-the-key" } }),
        code: "subscription_key",
        status: 401,
        says: /subscription key/i,
      },
      {
        name: "qbXML Reckon cannot read (500)",
        arrange: () => ({ qbxml: "<NotQbxml/>" }),
        code: "invalid_qbxml",
        status: 500,
        says: /couldn't read what the app sent.*nothing was created/i,
        raw: MOCK_MESSAGES.invalidQbxml,
      },
      {
        name: "wrong API address (404)",
        arrange: () => ({ cfg: { ...cfg, apiBase: `${cfg.apiBase}/nowhere` } }),
        code: "not_found",
        status: 404,
        says: /wrong address for Reckon/i,
        raw: "No HTTP resource was found that matches the request URI",
      },
    ];

    for (const c of cases) {
      it(c.name, async () => {
        const changed = c.arrange();
        const outcome = await submitQbxml(changed.cfg ?? cfg, token, changed.file ?? file, changed.qbxml ?? COMPANY_RQ);
        expectRejected(outcome, c.code, c.status);
        if (outcome.kind !== "rejected") return;
        expect(outcome.message).toMatch(c.says);
        if (c.raw) expect(outcome.raw).toContain(c.raw);
        expectNoSecrets(outcome);
        // sent exactly once, whatever came back
        expect(mock.calls.filter((call) => call.method === "POST")).toHaveLength(1);
        if (c.code !== "invalid_qbxml") expect(mock.processed).toHaveLength(0);
      });
    }

    it("the mock blocks a file by itself after three errors in a row, as Reckon's firewall does", async () => {
      mock.setBehaviour({ blockAfterErrors: 3 });
      const wrong = { ...file, password: "not-the-password" };
      for (let i = 0; i < 3; i++) expectRejected(await submitQbxml(cfg, token, wrong, COMPANY_RQ), "bad_file_credentials", 401);
      // now even the right password is turned away
      expectRejected(await submitQbxml(cfg, token, file, COMPANY_RQ), "blocked", 403);
      expect(mock.processed).toHaveLength(0);
      mock.setBehaviour({ blocked: false });
      expect((await submitQbxml(cfg, token, file, COMPANY_RQ)).kind).toBe("complete");
    });
  });

  describe("refused before anything is sent", () => {
    const refusals: Array<{ name: string; run: () => Promise<RahOutcome>; code: RahErrorCode }> = [
      { name: "no access token", run: () => submitQbxml(cfg, "", file, COMPANY_RQ), code: "token_invalid" },
      { name: "an access token with a line break in it", run: () => submitQbxml(cfg, "abc\r\nX-Injected: 1", file, COMPANY_RQ), code: "token_invalid" },
      { name: "no subscription key", run: () => submitQbxml({ ...cfg, subscriptionKey: "" }, token, file, COMPANY_RQ), code: "subscription_key" },
      { name: "no company file chosen", run: () => submitQbxml(cfg, token, { ...file, filePath: "  " }, COMPANY_RQ), code: "invalid_request" },
      { name: "no username", run: () => submitQbxml(cfg, token, { ...file, username: "" }, COMPANY_RQ), code: "bad_file_credentials" },
      // a blank password is one of the requests that gets a file blocked ("403 - Login: No Password x3-4")
      { name: "no password", run: () => submitQbxml(cfg, token, { ...file, password: "" }, COMPANY_RQ), code: "bad_file_credentials" },
      { name: "a username over 21 characters", run: () => submitQbxml(cfg, token, { ...file, username: "A".repeat(22) }, COMPANY_RQ), code: "bad_file_credentials" },
      { name: "an empty document", run: () => submitQbxml(cfg, token, file, " \n "), code: "invalid_request" },
      { name: "a document at Reckon's 5 MB limit", run: () => submitQbxml(cfg, token, file, `<QBXML>${"x".repeat(MAX_REQUEST_BYTES)}</QBXML>`), code: "payload_too_large" },
    ];
    for (const r of refusals) {
      it(r.name, async () => {
        const outcome = await r.run();
        expectRejected(outcome, r.code, NOT_SENT);
        expect(outcome).toMatchObject({ raw: null });
        expect((outcome as { message: string }).message).toMatch(/nothing was sent|nothing to send/i);
        expect(mock.calls).toHaveLength(0);
      });
    }

    it("a document just under the limit is sent", async () => {
      const qbxml = `<QBXML>${"x".repeat(MAX_REQUEST_BYTES - 20_000)}</QBXML>`;
      expect((await submitQbxml(cfg, token, file, qbxml)).kind).toBe("complete");
    });
  });

  describe("no usable answer: the outcome is unknown, never rejected", () => {
    it("our timeout passes while Reckon is still working", async () => {
      mock.setBehaviour({ processingMs: 300, pendingAfterMs: 60_000 });
      const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ, { timeoutMs: 60 });
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null, raw: null });
      expect((outcome as { message: string }).message).toMatch(/didn't answer within 1 second\. We can't tell whether Reckon received it/);
      // Reckon carried on and processed it, which is exactly why this must not be called a rejection
      await sleep(450);
      expect(mock.processed).toEqual([COMPANY_RQ]);
      expect(posts(mock)).toHaveLength(1);
    });

    it("the connection is cut after Reckon processed the request", async () => {
      mock.setBehaviour({ dropResponse: true });
      const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ);
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null, raw: null });
      expect((outcome as { message: string }).message).toMatch(/connection to Reckon failed.*needs checking against Reckon before it is sent again/);
      expect(mock.processed).toEqual([COMPANY_RQ]);
      // the client did not quietly try again when the socket died
      await sleep(100);
      expect(posts(mock)).toEqual([{ method: "POST", path: "/RAH/v4", status: null, qbxml: COMPANY_RQ }]);
      expect(mock.processed).toHaveLength(1);
    });

    it("nothing is listening at all", async () => {
      await mock.close();
      const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ);
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null });
    });

    it("the answer is cut off part-way through its body", async () => {
      await withServer(
        (_req, res) => {
          // promises 500 bytes, sends a believable start, then the line drops
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
          res.write('{"RequestId":null,"Data":"<?xml version=\\"1.0\\" ?><QBXML>', () => res.destroy());
        },
        async (base, hits) => {
          const outcome = await submitQbxml({ ...cfg, apiBase: `${base}/RAH` }, token, file, COMPANY_RQ);
          expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 200, raw: null });
          expect((outcome as { message: string }).message).toMatch(/dropped part-way through its answer.*needs checking against Reckon/);
          expect(hits).toHaveLength(1);
        },
      );
    });

    it("the answer is cut off part-way through a body of unstated length", async () => {
      await withServer(
        (_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          // on its own this much is a complete, valid envelope; only the missing end of the stream says otherwise
          res.write(JSON.stringify({ RequestId: null, Data: COMPANY_RS, Success: true, RetryLater: false, Message: "QBXML processing complete." }), () => res.destroy());
        },
        async (base, hits) => {
          const outcome = await submitQbxml({ ...cfg, apiBase: `${base}/RAH` }, token, file, COMPANY_RQ);
          expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 200 });
          expect(hits).toHaveLength(1);
        },
      );
    });

    it("the answer starts and then stalls past our timeout", async () => {
      await withServer(
        (_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.write('{"RequestId":null,');
        },
        async (base, hits) => {
          const outcome = await submitQbxml({ ...cfg, apiBase: `${base}/RAH` }, token, file, COMPANY_RQ, { timeoutMs: 80 });
          expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 200 });
          expect((outcome as { message: string }).message).toMatch(/didn't answer within 1 second/);
          expect(hits).toHaveLength(1);
        },
      );
    });

    it("a fetch handed in for a test that loses the body is handled the same way", async () => {
      const fetchImpl: typeof fetch = async () => {
        const res = new Response("irrelevant", { status: 200 });
        Object.defineProperty(res, "text", { value: () => Promise.reject(new TypeError("terminated")) });
        return res;
      };
      const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ, { fetchImpl });
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 200 });
      expect((outcome as { message: string }).message).toMatch(/dropped part-way through its answer/);
    });

    const garbage: Array<{ name: string; status: number; body: string }> = [
      { name: "a 200 with a body that is not JSON", status: 200, body: "<html><body>Bad gateway</body></html>" },
      { name: "a 200 with JSON that is not Reckon's envelope", status: 200, body: "[1,2,3]" },
      { name: "a 200 with an empty body", status: 200, body: "" },
      { name: "a 200 that claims success but carries no data", status: 200, body: JSON.stringify({ RequestId: null, Data: null, Success: true, RetryLater: false, Message: "QBXML processing complete." }) },
      { name: "a 200 that says it failed without a documented reason", status: 200, body: JSON.stringify({ RequestId: null, Data: null, Success: false, RetryLater: false, Message: "Something odd happened" }) },
      { name: "a 202 with no RequestId to poll", status: 202, body: JSON.stringify({ RequestId: null, Data: null, Success: true, RetryLater: true, Message: MOCK_MESSAGES.pending }) },
      { name: "a 202 with nothing in it", status: 202, body: "" },
      { name: "a bare 500 (unspecified fatal error)", status: 500, body: JSON.stringify({ Message: "Object reference not set to an instance of an object." }) },
      { name: "a 500 'Server error'", status: 500, body: JSON.stringify({ Message: "Server error" }) },
      { name: "a 502 from the gateway", status: 502, body: "<html>Bad Gateway</html>" },
      { name: "a 503", status: 503, body: "" },
      { name: "a 504", status: 504, body: "" },
      { name: "the 408 hard timeout", status: 408, body: JSON.stringify({ Message: "Request processing timeout. Reckon Accounts Hosted will be forced to close." }) },
      { name: "a 400 with wording Reckon does not document", status: 400, body: JSON.stringify({ Message: "Something new" }) },
      { name: "a 422 with wording Reckon does not document", status: 422, body: JSON.stringify({ Message: "Something new" }) },
      { name: "a 429", status: 429, body: JSON.stringify({ statusCode: 429, message: "Rate limit is exceeded. Try again in 30 seconds." }) },
      { name: "a redirect (which must not be followed)", status: 307, body: "" },
      // Node's own fetch answers a 421 by sending the whole request again on a new connection. Ours must not.
      { name: "a 421 (which must not make the document go out a second time)", status: 421, body: "" },
      { name: "a 421 with a body", status: 421, body: JSON.stringify({ Message: "Misdirected Request" }) },
    ];
    for (const g of garbage) {
      it(g.name, async () => {
        mock.setBehaviour({ forceStatus: g.status, forceBody: g.body });
        const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ);
        expect(outcome).toMatchObject({ kind: "unknown", httpStatus: g.status });
        expect((outcome as { message: string }).message).toMatch(/needs checking against Reckon before (it|anything) is sent again/);
        expectNoSecrets(outcome);
        expect(posts(mock)).toHaveLength(1);
      });
    }

    it("does not follow a redirect with the document (a 307 would otherwise send it a second time)", async () => {
      const elsewhere = await startTestMock();
      let hits = 0;
      const redirector = http.createServer((req, res) => {
        hits++;
        req.resume();
        res.writeHead(307, { Location: `${elsewhere.apiBase}/v4` });
        res.end();
      });
      await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", () => resolve()));
      try {
        const apiBase = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/RAH`;
        const outcome = await submitQbxml({ ...cfg, apiBase }, token, file, COMPANY_RQ);
        expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 307 });
        expect(hits).toBe(1);
        expect(elsewhere.calls).toHaveLength(0);
      } finally {
        redirector.close();
        redirector.closeAllConnections();
        await elsewhere.close();
      }
    });
  });

  it("a 200 whose body says the request failed is read by what the body says", async () => {
    mock.setBehaviour({ forceStatus: 200, forceBody: JSON.stringify({ RequestId: null, Data: null, Success: false, RetryLater: false, Message: MOCK_MESSAGES.e02 }) });
    expectRejected(await submitQbxml(cfg, token, file, COMPANY_RQ), "single_user_mode", 200);
  });

  it("the older still-running signal (200 with RetryLater true) is pending too", async () => {
    const requestId = "9999da23-b388-43d6-9832-59bcebeedda0";
    mock.setBehaviour({
      forceStatus: 200,
      forceBody: JSON.stringify({ RequestId: requestId, Data: null, Success: true, RetryLater: true, Message: "Request has not been completed yet. Please check back in couple of minutes" }),
    });
    expect(await submitQbxml(cfg, token, file, COMPANY_RQ)).toEqual({ kind: "pending", httpStatus: 200, requestId });
  });

  it("scrubs secrets out of whatever Reckon sends back", async () => {
    const echo = `Could not process ${token} for password ${file.password} key ${cfg.subscriptionKey} at ${cfg.apiBase}/v4?subscription-key=${encodeURIComponent(cfg.subscriptionKey)}`;
    mock.setBehaviour({ forceStatus: 403, forceBody: JSON.stringify({ Message: echo }) });
    const outcome = await submitQbxml(cfg, token, file, COMPANY_RQ);
    expectRejected(outcome, "other", 403);
    expectNoSecrets(outcome);
    expect((outcome as { raw: string }).raw).toContain("[redacted]");
    expect((outcome as { message: string }).message).toContain("[redacted]");
  });

  it("scrubs a password that JSON has to escape", async () => {
    const awkward = { ...file, password: 'pa"ss\\word' };
    mock.setBehaviour({ forceStatus: 500, forceBody: JSON.stringify({ Message: `Failure for ${awkward.password}` }) });
    const outcome = await submitQbxml(cfg, token, awkward, COMPANY_RQ);
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 500, raw: '{"Message":"Failure for [redacted]"}' });
    expect((outcome as { message: string }).message).toContain('Reckon said: "Failure for [redacted]"');
  });

  it("requests for one file are taken one after another, not turned away", async () => {
    mock.setBehaviour({ processingMs: 60 });
    const [a, b] = await Promise.all([submitQbxml(cfg, token, file, COMPANY_RQ), submitQbxml(cfg, token, file, COMPANY_RQ)]);
    expect(a.kind).toBe("complete");
    expect(b.kind).toBe("complete");
    expect(mock.processed).toHaveLength(2);
  });
});

describe("sendOnce (the sender every Reckon call goes through)", () => {
  it("puts the request on the wire as given, with its length, on a connection of its own", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json", "X-Trace": "abc" });
        res.end('{"ok":true}');
      },
      async (base, hits) => {
        const body = JSON.stringify({ Operation: "caf\u00e9 \u2713" });
        const res = await sendOnce(`${base}/RAH/v4?x=1`, { method: "POST", headers: { "Content-Type": "application/json", "X-Thing": "1" }, body });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-trace")).toBe("abc");
        expect(await res.text()).toBe('{"ok":true}');
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({ method: "POST", url: "/RAH/v4?x=1", body });
        expect(hits[0].headers["content-type"]).toBe("application/json");
        expect(hits[0].headers["x-thing"]).toBe("1");
        // a counted body, not a chunked one, and no connection kept for a later request to trip over
        expect(hits[0].headers["content-length"]).toBe(String(Buffer.byteLength(body, "utf8")));
        expect(hits[0].headers["transfer-encoding"]).toBeUndefined();
        expect(hits[0].headers.connection).toBe("close");
      },
    );
  });

  for (const status of [301, 302, 303, 307, 308, 401, 407, 408, 421, 425, 429, 500, 502, 503, 504]) {
    it(`sends a POST once and hands back a ${status} as it stands`, async () => {
      await withServer(
        (_req, res, hit) => {
          res.writeHead(status, { Location: `http://${hit.headers.host}/elsewhere`, "Retry-After": "0", "WWW-Authenticate": "Bearer" });
          res.end("no");
        },
        async (base, hits) => {
          const res = await sendOnce(`${base}/RAH/v4`, { method: "POST", body: "{}" });
          expect(res.status).toBe(status);
          expect(await res.text()).toBe("no");
          await sleep(50);
          expect(hits.map((h) => `${h.method} ${h.url}`)).toEqual(["POST /RAH/v4"]);
        },
      );
    });
  }

  it("does not repeat a GET either", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(421);
        res.end();
      },
      async (base, hits) => {
        expect((await sendOnce(`${base}/RAH/Heartbeat`)).status).toBe(421);
        expect(hits).toHaveLength(1);
        expect(hits[0].method).toBe("GET");
        expect(hits[0].headers["content-length"]).toBeUndefined();
      },
    );
  });

  it("copes with an answer that has no body", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(204);
        res.end();
      },
      async (base) => {
        const res = await sendOnce(`${base}/x`, { method: "POST", body: "{}" });
        expect(res.status).toBe(204);
        expect(await res.text()).toBe("");
      },
    );
  });

  it("stops when told to, and sends nothing at all if it was told before it started", async () => {
    await withServer(
      () => {
        // never answers
      },
      async (base, hits) => {
        const controller = new AbortController();
        const pending = sendOnce(`${base}/slow`, { method: "POST", body: "{}", signal: controller.signal });
        setTimeout(() => controller.abort(), 40);
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(hits).toHaveLength(1);

        const already = new AbortController();
        already.abort();
        await expect(sendOnce(`${base}/never`, { method: "POST", body: "{}", signal: already.signal })).rejects.toMatchObject({ name: "AbortError" });
        await sleep(30);
        expect(hits).toHaveLength(1);
      },
    );
  });

  it("refuses what it cannot send exactly once", async () => {
    await withServer(
      (_req, res) => res.end(),
      async (base, hits) => {
        const stream = new ReadableStream<Uint8Array>();
        await expect(sendOnce(`${base}/x`, { method: "POST", body: stream })).rejects.toThrow(/text body/);
        await expect(sendOnce(`${base}/x`, { method: "POST", body: new URLSearchParams({ a: "1" }) })).rejects.toThrow(/text body/);
        await expect(sendOnce("ftp://127.0.0.1/x")).rejects.toThrow(/http and https/);
        expect(hits).toHaveLength(0);
      },
    );
  });

  it("speaks only TLS to an https address: a listener that is not Reckon gets no request and no secrets", async () => {
    const received: Buffer[] = [];
    const listener = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        received.push(chunk);
        // answer in plain HTTP, as something that is not a TLS server would
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", () => resolve()));
    try {
      const apiBase = `https://127.0.0.1:${(listener.address() as AddressInfo).port}/RAH`;
      const outcome = await submitQbxml({ ...cfg, apiBase }, token, file, COMPANY_RQ, { timeoutMs: 5_000 });
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null });
      const seen = Buffer.concat(received).toString("latin1");
      expect(seen.length).toBeGreaterThan(0); // it did try to connect (a TLS hello), it did not just give up
      expect(seen).not.toContain("POST");
      expect(seen).not.toContain(token);
      expect(seen).not.toContain(file.password);
      expect(seen).not.toContain(cfg.subscriptionKey);
    } finally {
      listener.close();
    }
  });

  it("fails rather than hang when nothing is listening", async () => {
    await mock.close();
    await expect(sendOnce(`${cfg.apiBase}/Heartbeat`)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("pollRequest", () => {
  it("an id Reckon has no record of is unknown, not a rejection", async () => {
    const outcome = await pollRequest(cfg, token, "909aa74d-97ab-433f-0000-42010a0a3585");
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 400 });
    expect((outcome as { message: string }).message).toMatch(/no record of the request.*needs checking against Reckon/);
    expect((outcome as { raw: string }).raw).toContain(MOCK_MESSAGES.noSuchRequest);
  });

  it("an unusable id is not sent at all", async () => {
    for (const bad of ["", "null/../v2/userfiles", "has space", "x".repeat(200)]) {
      expect(await pollRequest(cfg, token, bad)).toMatchObject({ kind: "unknown", httpStatus: null });
    }
    expect(mock.calls).toHaveLength(0);
  });

  it("reports a stored failure of the original document as rejected", async () => {
    mock.setBehaviour({ processingMs: 80, pendingAfterMs: 10 });
    const submitted = await submitQbxml(cfg, token, file, "<NotQbxml/>");
    expect(submitted.kind).toBe("pending");
    if (submitted.kind !== "pending") return;
    await sleep(150);
    expectRejected(await pollRequest(cfg, token, submitted.requestId), "invalid_qbxml", 500);
    expect(posts(mock)).toHaveLength(1);
  });

  it("a poll that is itself turned away says nothing about the original, so it is unknown", async () => {
    mock.setBehaviour({ processingMs: 150, pendingAfterMs: 10 });
    const submitted = await submitQbxml(cfg, token, file, COMPANY_RQ);
    if (submitted.kind !== "pending") throw new Error("expected pending");

    mock.setBehaviour({ tokenExpired: true });
    const expired = await pollRequest(cfg, token, submitted.requestId);
    expect(expired).toMatchObject({ kind: "unknown", httpStatus: 401 });
    expect((expired as { message: string }).message).toMatch(/connect to Reckon again.*Don't send it again/);
    mock.setBehaviour({ tokenExpired: false });

    const wrongKey = await pollRequest({ ...cfg, subscriptionKey: "not-the-key" }, token, submitted.requestId);
    expect(wrongKey).toMatchObject({ kind: "unknown", httpStatus: 401 });
    expect((wrongKey as { message: string }).message).toMatch(/subscription key.*Don't send it again/);

    mock.setBehaviour({ forceStatus: 403, forceBody: JSON.stringify({ Message: MOCK_MESSAGES.blocked }) });
    expect(await pollRequest(cfg, token, submitted.requestId)).toMatchObject({ kind: "unknown", httpStatus: 403 });

    mock.setBehaviour({ forceStatus: 503 });
    expect(await pollRequest(cfg, token, submitted.requestId)).toMatchObject({ kind: "unknown", httpStatus: 503 });

    // and the original is still there to be collected
    await sleep(200);
    expect((await pollRequest(cfg, token, submitted.requestId)).kind).toBe("complete");
    expect(posts(mock)).toHaveLength(1);
  });

  it("a still-running answer that does not repeat the RequestId keeps the one we asked about", async () => {
    mock.setBehaviour({ forceStatus: 202, forceBody: "" });
    expect(await pollRequest(cfg, token, "9999da23-b388-43d6-9832-59bcebeedda0")).toEqual({ kind: "pending", httpStatus: 202, requestId: "9999da23-b388-43d6-9832-59bcebeedda0" });
  });

  it("sends a GET to v4/{RequestId} with the token and the subscription key", async () => {
    const rec = recordingFetch();
    await pollRequest(cfg, token, "9999da23-b388-43d6-9832-59bcebeedda0", { fetchImpl: rec.impl });
    expect(rec.seen).toHaveLength(1);
    expect(rec.seen[0].url).toBe(`${cfg.apiBase}/v4/9999da23-b388-43d6-9832-59bcebeedda0`);
    expect(rec.seen[0].init.method).toBe("GET");
    expect(rec.seen[0].init.body).toBeUndefined();
    const headers = headersOf(rec.seen[0].init);
    expect(headers.authorization).toBe(`Bearer ${token}`);
    expect(headers["ocp-apim-subscription-key"]).toBe(cfg.subscriptionKey);
  });

  it("tries once more after a network error, because a GET is safe to repeat", async () => {
    let attempts = 0;
    const flaky: typeof fetch = (input, init) => {
      attempts++;
      if (attempts === 1) return Promise.reject(new TypeError("fetch failed"));
      return fetch(input, init);
    };
    const outcome = await pollRequest(cfg, token, "909aa74d-97ab-433f-0000-42010a0a3585", { fetchImpl: flaky });
    expect(attempts).toBe(2);
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: 400 });
  });

  it("gives up after the second network error", async () => {
    let attempts = 0;
    const down: typeof fetch = () => {
      attempts++;
      return Promise.reject(new TypeError("fetch failed"));
    };
    const outcome = await pollRequest(cfg, token, "909aa74d-97ab-433f-0000-42010a0a3585", { fetchImpl: down });
    expect(attempts).toBe(2);
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null });
    expect((outcome as { message: string }).message).toMatch(/couldn't reach Reckon.*Don't send it again/);
  });

  it("does not repeat a poll that timed out", async () => {
    let attempts = 0;
    const slow: typeof fetch = (input, init) => {
      attempts++;
      return hangingFetch(input, init);
    };
    const outcome = await pollRequest(cfg, token, "909aa74d-97ab-433f-0000-42010a0a3585", { fetchImpl: slow, timeoutMs: 30 });
    expect(attempts).toBe(1);
    expect(outcome).toMatchObject({ kind: "unknown", httpStatus: null });
  });
});

describe("listCompanyFiles", () => {
  it("returns the files the signed-in user can open, path ready to use as FileName", async () => {
    const rec = recordingFetch();
    const files = await listCompanyFiles(cfg, token, { fetchImpl: rec.impl });
    expect(files).toEqual([
      { name: "Mock Company.QBW", path: "Q:\\Mock Company.QBW" },
      { name: "Shared File.QBW", path: "\\\\RAH-HG-FSS-90\\063659-1573258-SharedFile\\Shared File.QBW" },
    ]);
    // v2, not v4: "GET List of Company Files https://api.reckon.com/RAH/V2"
    expect(rec.seen[0].url).toBe(`${cfg.apiBase}/v2/userfiles`);
    expect(rec.seen[0].init.method).toBe("GET");
    const headers = headersOf(rec.seen[0].init);
    expect(headers.authorization).toBe(`Bearer ${token}`);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["ocp-apim-subscription-key"]).toBe(cfg.subscriptionKey);
    expect(mock.calls).toEqual([{ method: "GET", path: "/RAH/v2/userfiles", status: 200 }]);
  });

  it("says so in plain words when the sign-in or the key is refused", async () => {
    mock.setBehaviour({ tokenExpired: true });
    const expired = await listCompanyFiles(cfg, token).catch((e: unknown) => e);
    expect(expired).toBeInstanceOf(ReckonApiError);
    expect(expired).toMatchObject({ code: "token_invalid", httpStatus: 401 });
    expect((expired as Error).message).toMatch(/connect to Reckon again/);
    mock.setBehaviour({ tokenExpired: false });

    const wrongKey = await listCompanyFiles({ ...cfg, subscriptionKey: "not-the-key" }, token).catch((e: unknown) => e);
    expect(wrongKey).toMatchObject({ name: "ReckonApiError", code: "subscription_key", httpStatus: 401 });

    await expect(listCompanyFiles(cfg, "")).rejects.toMatchObject({ code: "token_invalid", httpStatus: null });
  });

  it("throws rather than guess when the list cannot be read or fetched", async () => {
    mock.setBehaviour({ forceStatus: 200, forceBody: '{"numberOfFiles":"lots"}' });
    await expect(listCompanyFiles(cfg, token)).rejects.toMatchObject({ code: "other", httpStatus: 200 });
    mock.setBehaviour({ forceStatus: 500 });
    await expect(listCompanyFiles(cfg, token)).rejects.toMatchObject({ code: "other", httpStatus: 500 });
    await expect(listCompanyFiles({ ...cfg, apiBase: `${cfg.apiBase}/nowhere` }, token)).rejects.toMatchObject({ code: "not_found", httpStatus: 404 });
    await mock.close();
    const down = await listCompanyFiles(cfg, token).catch((e: unknown) => e);
    expect(down).toMatchObject({ code: "other", httpStatus: null });
    expect((down as Error).message).not.toContain(token);
  });

  it("leaves out entries that have no path and copes with a missing name", async () => {
    mock.setBehaviour({
      forceStatus: 200,
      forceBody: JSON.stringify({ numberOfFiles: 3, availableFiles: [{ fileName: "No Path.QBW" }, { filePath: "Q:\\Upload\\Only Path.QBW" }, null] }),
    });
    expect(await listCompanyFiles(cfg, token)).toEqual([{ name: "Only Path.QBW", path: "Q:\\Upload\\Only Path.QBW" }]);
  });
});

describe("heartbeat", () => {
  it("is true when the API answers OK, with the subscription key but no sign-in", async () => {
    const rec = recordingFetch();
    expect(await heartbeat(cfg, { fetchImpl: rec.impl })).toBe(true);
    expect(rec.seen[0].url).toBe(`${cfg.apiBase}/Heartbeat`);
    const headers = headersOf(rec.seen[0].init);
    expect(headers["ocp-apim-subscription-key"]).toBe(cfg.subscriptionKey);
    expect(headers.authorization).toBeUndefined();
    expect(mock.calls).toEqual([{ method: "GET", path: "/RAH/Heartbeat", status: 200 }]);
  });

  it("is false, not an error, when anything is wrong", async () => {
    expect(await heartbeat({ ...cfg, subscriptionKey: "not-the-key" })).toBe(false);
    expect(await heartbeat({ ...cfg, subscriptionKey: "" })).toBe(false);
    mock.setBehaviour({ forceStatus: 503 });
    expect(await heartbeat(cfg)).toBe(false);
    expect(await heartbeat(cfg, { fetchImpl: hangingFetch, timeoutMs: 20 })).toBe(false);
    await mock.close();
    expect(await heartbeat(cfg)).toBe(false);
  });
});

describe("redactRequestForLog", () => {
  it("removes the password and keeps what makes the log useful", () => {
    const body = buildRequestBody(file, COMPANY_RQ);
    const safe = redactRequestForLog(body);
    expect(safe).toEqual({ FileName: file.filePath, UserName: file.username, Password: "[redacted]", Operation: COMPANY_RQ });
    // the original is left alone
    expect(body.Password).toBe(file.password);
  });

  it("works on the JSON text as well", () => {
    const safe = redactRequestForLog(JSON.stringify(buildRequestBody(file, COMPANY_RQ)));
    expect(safe).not.toContain(file.password);
    expect(JSON.parse(safe)).toEqual({ FileName: file.filePath, UserName: file.username, Password: "[redacted]", Operation: COMPANY_RQ });
  });

  it("catches the password however the field is written, and other secrets that stray in", () => {
    const safe = redactRequestForLog({
      fileName: "Q:\\A.QBW",
      password: "p1",
      PASSWORD: "p2",
      nested: [{ Password: "p3", Authorization: "Bearer abc", "Ocp-Apim-Subscription-Key": "k1", "subscription-key": "k2", refresh_token: "r1", client_secret: "s1" }],
    });
    const text = JSON.stringify(safe);
    for (const secret of ["p1", "p2", "p3", "Bearer abc", "k1", "k2", "r1", "s1"]) expect(text).not.toContain(`"${secret}"`);
    expect(safe.fileName).toBe("Q:\\A.QBW");
  });

  it("still hides the password in text that is not valid JSON", () => {
    const broken = '{"FileName":"Q:\\\\A.QBW","Password":"hun\\"ter2","Operation":"<QBXML>';
    const safe = redactRequestForLog(broken);
    expect(safe).not.toContain("hun");
    expect(safe).not.toContain("ter2");
    expect(safe).toContain('"Password":"[redacted]"');
    expect(safe).toContain("Q:\\\\A.QBW");
  });
});

describe("what the mock records", () => {
  it("never holds a token, key or password", async () => {
    await submitQbxml(cfg, token, file, COMPANY_RQ);
    await listCompanyFiles(cfg, token);
    await heartbeat(cfg);
    // a caller that puts the key in the address, as Reckon also allows
    const res = await fetch(`${cfg.apiBase}/Heartbeat?subscription-key=${cfg.subscriptionKey}`);
    expect(res.status).toBe(200);
    expect(mock.calls).toHaveLength(4);
    expectNoSecrets(mock.calls);
  });
});
