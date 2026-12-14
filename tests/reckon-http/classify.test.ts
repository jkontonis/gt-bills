import { describe, expect, it } from "vitest";
import { classifyRahResponse } from "@/lib/reckon/client";
import type { RahErrorCode, RahOutcome } from "@/lib/reckon/types";

/**
 * Reckon's "Status Codes for API v4" table, row by row, with the wording copied from it (and from the error-codes
 * and troubleshooting pages). Each row says what the client must make of that answer to a POST.
 */

const body = (message: string) => JSON.stringify({ RequestId: null, Data: null, Success: false, RetryLater: false, Message: message });
const DATA = '<?xml version="1.0" ?>\n<QBXML>\n<QBXMLMsgsRs>\n<CompanyQueryRs statusCode="0" statusSeverity="Info" statusMessage="Status OK"/>\n</QBXMLMsgsRs>\n</QBXML>\n';

const E01 =
  "Error connecting to Reckon Accounts. E01: The Reckon Accounts company file User Name you have specified is already logged in to the company file. This User Name must be logged out of the company file or another User Name specified.";
const E02 = "Error connecting to Reckon Accounts. E02: Reckon Accounts is currently open in Single User mode. You must switch to Multi-User mode for Hosted API access.";
const E03 =
  "Error connecting to Reckon Accounts. E03: Failed to access the Reckon Accounts company file using the supplied credentials. Please verify the user exists and the username and password match those supplied.";
const E04 = "Error connecting to Reckon Accounts. E04: Could not start Reckon Accounts to process your request. Please verify the path to the company file included in your request.";

type Expected = { kind: "rejected"; code: RahErrorCode } | { kind: "unknown" };

const TABLE: Array<{ scenario: string; status: number; text: string; expected: Expected }> = [
  // --- 400 Bad Request
  { scenario: "QBW file path not included (v4)", status: 400, text: body("QBW Company file not specified."), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "QBW file path not included (v2 wording)", status: 400, text: body("File not specified"), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "QBXML operation not included (v4)", status: 400, text: body("QBXML operation not specified."), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "QBXML operation not included (v2 wording)", status: 400, text: body("Operation not specified"), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "request object is null (v4)", status: 400, text: body("Invalid request object. Failed to deserialize."), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "request object is null (v2 wording)", status: 400, text: body("Invalid json failed to deserialize"), expected: { kind: "rejected", code: "invalid_request" } },
  // --- 401 Unauthorized
  { scenario: "wrong user or password for the QBW file (v4)", status: 401, text: body(E03), expected: { kind: "rejected", code: "bad_file_credentials" } },
  { scenario: "wrong user or password for the QBW file (v2 used 400)", status: 400, text: body(E03), expected: { kind: "rejected", code: "bad_file_credentials" } },
  { scenario: "E03 as the error-codes page words it", status: 401, text: body("E03: Failed to access the Reckon Accounts company file using the supplied credentials."), expected: { kind: "rejected", code: "bad_file_credentials" } },
  { scenario: "older wording: Could not access Reckon Accounts", status: 400, text: body("Could not access Reckon Accounts"), expected: { kind: "rejected", code: "bad_file_credentials" } },
  { scenario: "401 Unauthorised with an empty message (the sign-in)", status: 401, text: JSON.stringify({ Message: "" }), expected: { kind: "rejected", code: "token_invalid" } },
  { scenario: "401 with no body at all", status: 401, text: "", expected: { kind: "rejected", code: "token_invalid" } },
  { scenario: "401 in ASP.NET's words", status: 401, text: JSON.stringify({ Message: "Authorization has been denied for this request." }), expected: { kind: "rejected", code: "token_invalid" } },
  {
    scenario: "missing subscription key",
    status: 401,
    text: JSON.stringify({ statusCode: 401, message: "Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API." }),
    expected: { kind: "rejected", code: "subscription_key" },
  },
  {
    scenario: "invalid subscription key",
    status: 401,
    text: JSON.stringify({ statusCode: 401, message: "Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription." }),
    expected: { kind: "rejected", code: "subscription_key" },
  },
  // --- 403 Forbidden
  { scenario: "shared file access fails for the User ID", status: 403, text: body("File access authorisation failed for RAH UserID. Access to requested file is denied."), expected: { kind: "rejected", code: "file_access_denied" } },
  { scenario: "firewall block after repeated errors", status: 403, text: body("The request was blocked due to repeated processing errors associated with this company file."), expected: { kind: "rejected", code: "blocked" } },
  { scenario: "a 403 in words Reckon does not document", status: 403, text: body("Forbidden"), expected: { kind: "rejected", code: "other" } },
  // --- 404 Not Found
  { scenario: "invalid HTTP resource", status: 404, text: JSON.stringify({ Message: "No HTTP resource was found that matches the request URI 'https://api.reckon.com/RAH/v24'." }), expected: { kind: "rejected", code: "not_found" } },
  { scenario: "a 404 with no body", status: 404, text: "", expected: { kind: "rejected", code: "not_found" } },
  // --- 408 Request Timeout: ran for an hour first, so it may be partly done
  { scenario: "hard timeout (60 mins)", status: 408, text: body("Request processing timeout. Reckon Accounts Hosted will be forced to close."), expected: { kind: "unknown" } },
  { scenario: "hard timeout with no body", status: 408, text: "", expected: { kind: "unknown" } },
  // --- 422 Unprocessable Entity
  { scenario: "user already logged in (v4)", status: 422, text: body(E01), expected: { kind: "rejected", code: "file_user_logged_in" } },
  { scenario: "user already logged in (v2 used 400)", status: 400, text: body(E01), expected: { kind: "rejected", code: "file_user_logged_in" } },
  { scenario: "file open in single-user mode (v4)", status: 422, text: body(E02), expected: { kind: "rejected", code: "single_user_mode" } },
  { scenario: "E02 as the error-codes page words it", status: 422, text: body("E02: Reckon Accounts is currently in Single User mode. You must switch to Multi User mode for Hosted API access."), expected: { kind: "rejected", code: "single_user_mode" } },
  { scenario: "file not accessible (v4)", status: 422, text: body(E04), expected: { kind: "rejected", code: "bad_file_path" } },
  { scenario: "file not accessible (v2 used 400)", status: 400, text: body(E04), expected: { kind: "rejected", code: "bad_file_path" } },
  { scenario: "shared file not found (FAQ wording)", status: 400, text: body("Please ensure the file exists and you have the correct file path set"), expected: { kind: "rejected", code: "bad_file_path" } },
  { scenario: "an E-code Reckon has not published yet", status: 422, text: body("Error connecting to Reckon Accounts. E09: Something else."), expected: { kind: "rejected", code: "other" } },
  {
    scenario: "pre-2020 combined wording (troubleshooting page)",
    status: 400,
    text: body("Error accessing your Reckon Accounts company file. The user account used to connect is either logged in to your company file already, or the username or password details are wrong. Please resolve before trying again."),
    expected: { kind: "rejected", code: "other" },
  },
  // --- 500 Internal Server Error
  { scenario: "JSON reader throws during deserialisation", status: 500, text: body("Invalid request object. Failed to deserialize."), expected: { kind: "rejected", code: "invalid_request" } },
  { scenario: "failed to insert the request for processing", status: 500, text: body("Failed to insert request for processing. Please retry"), expected: { kind: "rejected", code: "other" } },
  { scenario: "qbXML the SDK cannot parse", status: 500, text: body("Reckon Accounts found an error when parsing the provided XML text stream."), expected: { kind: "rejected", code: "invalid_qbxml" } },
  { scenario: "other unspecified fatal error", status: 500, text: body("Object reference not set to an instance of an object."), expected: { kind: "unknown" } },
  { scenario: "payload of 5 MB or more ('Server error')", status: 500, text: body("Server error"), expected: { kind: "unknown" } },
  { scenario: "a 500 with no body", status: 500, text: "", expected: { kind: "unknown" } },
];

describe("classifyRahResponse: answers to a POST", () => {
  for (const row of TABLE) {
    it(`${row.status} ${row.scenario}`, () => {
      const outcome = classifyRahResponse(row.status, row.text, { phase: "submit" });
      expect(outcome.kind).toBe(row.expected.kind);
      expect(outcome).toMatchObject({ httpStatus: row.status });
      if (row.expected.kind === "rejected") expect(outcome).toMatchObject({ code: row.expected.code });
      // every message is something to show staff: a full sentence, no JSON, no HTML
      const message = (outcome as { message: string }).message;
      expect(message.length).toBeGreaterThan(40);
      expect(message).not.toMatch(/[{}]|<\w|undefined|\bnull\b/);
      expect((outcome as { raw: string | null }).raw).toBe(row.text.trim() ? row.text : null);
    });
  }

  it("200 with data is complete, whichever message comes with it", () => {
    for (const message of ["QBXML processing complete.", "Your data was processed successfully"]) {
      const text = JSON.stringify({ RequestId: null, Data: DATA, Success: true, RetryLater: false, Message: message });
      expect(classifyRahResponse(200, text, { phase: "submit" })).toEqual({ kind: "complete", httpStatus: 200, data: DATA });
    }
  });

  it("202 with a RequestId is pending", () => {
    const text = JSON.stringify({
      RequestId: "9999da23-b388-43d6-9832-59bcebeedda0",
      Data: null,
      Success: true,
      RetryLater: true,
      Message: "QBXML result not yet available. To retrieve result, try again later specifying the provided RequestId.",
    });
    expect(classifyRahResponse(202, text, { phase: "submit" })).toEqual({ kind: "pending", httpStatus: 202, requestId: "9999da23-b388-43d6-9832-59bcebeedda0" });
  });

  it("reads the envelope whatever capitals the field names arrive in", () => {
    const text = JSON.stringify({ requestId: null, data: DATA, success: true, retryLater: false, message: "QBXML processing complete." });
    expect(classifyRahResponse(200, text, { phase: "submit" })).toEqual({ kind: "complete", httpStatus: 200, data: DATA });
    const pending = JSON.stringify({ requestId: "7c566c0-8760-415b-98908-4366173c2ef1", retryLater: true });
    expect(classifyRahResponse(200, pending, { phase: "submit" })).toMatchObject({ kind: "pending", requestId: "7c566c0-8760-415b-98908-4366173c2ef1" });
  });

  it("does not take a RequestId that could not be one", () => {
    for (const id of ["null", "", "../v2/userfiles", "a b", 12345]) {
      const text = JSON.stringify({ RequestId: id, Data: null, Success: true, RetryLater: true, Message: "" });
      expect(classifyRahResponse(202, text, { phase: "submit" }).kind).toBe("unknown");
    }
  });

  it("a plain-text or bare-string error is read like any other", () => {
    expect(classifyRahResponse(422, E02, { phase: "submit" })).toMatchObject({ kind: "rejected", code: "single_user_mode" });
    expect(classifyRahResponse(422, JSON.stringify(E02), { phase: "submit" })).toMatchObject({ kind: "rejected", code: "single_user_mode" });
  });

  it("an error status never becomes complete, even if the body carries data", () => {
    const text = JSON.stringify({ RequestId: null, Data: DATA, Success: true, RetryLater: false, Message: "QBXML processing complete." });
    for (const status of [201, 204, 400, 500]) expect(classifyRahResponse(status, text, { phase: "submit" }).kind).toBe("unknown");
  });

  it("cuts very long answers down for the log", () => {
    const outcome = classifyRahResponse(500, "x".repeat(10_000), { phase: "submit" });
    expect((outcome as { raw: string }).raw).toHaveLength(2000);
  });
});

describe("classifyRahResponse: answers to a check on an earlier request", () => {
  const poll = (status: number, text: string): RahOutcome => classifyRahResponse(status, text, { phase: "poll", requestId: "9999da23-b388-43d6-9832-59bcebeedda0" });

  it("complete and pending read the same as for a POST", () => {
    const done = JSON.stringify({ RequestId: "9999da23-b388-43d6-9832-59bcebeedda0", Data: DATA, Success: true, RetryLater: false, Message: "QBXML processing complete." });
    expect(poll(200, done)).toEqual({ kind: "complete", httpStatus: 200, data: DATA });
    expect(poll(202, body("QBXML result not yet available. To retrieve result, try again later specifying the provided RequestId."))).toEqual({
      kind: "pending",
      httpStatus: 202,
      requestId: "9999da23-b388-43d6-9832-59bcebeedda0",
    });
  });

  it("stored results that mean the document never ran are rejections", () => {
    expect(poll(422, body(E01))).toMatchObject({ kind: "rejected", code: "file_user_logged_in" });
    expect(poll(422, body(E02))).toMatchObject({ kind: "rejected", code: "single_user_mode" });
    expect(poll(401, body(E03))).toMatchObject({ kind: "rejected", code: "bad_file_credentials" });
    expect(poll(422, body(E04))).toMatchObject({ kind: "rejected", code: "bad_file_path" });
    expect(poll(500, body("Reckon Accounts found an error when parsing the provided XML text stream."))).toMatchObject({ kind: "rejected", code: "invalid_qbxml" });
  });

  it("anything that only turns the check away is unknown, so nothing gets sent twice", () => {
    const turnedAway: Array<[number, string]> = [
      [400, body("No request exists for the provided Id.")],
      [400, body("Invalid requestId supplied")],
      [401, ""],
      [401, JSON.stringify({ statusCode: 401, message: "Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API." })],
      [403, body("The request was blocked due to repeated processing errors associated with this company file.")],
      [403, body("File access authorisation failed for RAH UserID. Access to requested file is denied.")],
      [404, JSON.stringify({ Message: "No HTTP resource was found that matches the request URI 'x'." })],
      [408, body("Request processing timeout. Reckon Accounts Hosted will be forced to close.")],
      [500, body("Failed to insert request for processing. Please retry")],
      [500, body("Server error")],
      [503, ""],
    ];
    for (const [status, text] of turnedAway) {
      const outcome = poll(status, text);
      expect(outcome).toMatchObject({ kind: "unknown", httpStatus: status });
      expect((outcome as { message: string }).message).not.toMatch(/try again|nothing was sent/i);
    }
  });
});

describe("classifyRahResponse: secrets", () => {
  it("keeps them out of both the message and the raw answer", () => {
    const secrets = ["tok-123456", 'pa"ss', "key 789"];
    const text = JSON.stringify({ Message: `Forbidden for tok-123456 with pa"ss and key 789 (key%20789)` });
    const outcome = classifyRahResponse(403, text, { phase: "submit", secrets });
    const all = JSON.stringify(outcome);
    expect(all).not.toContain("tok-123456");
    expect(all).not.toContain('pa"ss');
    expect(all).not.toContain('pa\\"ss');
    expect(all).not.toContain("789");
    expect(outcome).toMatchObject({ kind: "rejected", code: "other", raw: '{"Message":"Forbidden for [redacted] with [redacted] and [redacted] ([redacted])"}' });
  });
});
