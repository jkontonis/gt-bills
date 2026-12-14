import { sendOnce } from "@/lib/reckon/client";
import { startMockReckon, type MockCall, type MockReckon, type MockReckonOptions } from "@/lib/reckon/mock/server";

/** The request Reckon's own Postman collection uses to say hello. */
export const COMPANY_RQ =
  '<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="continueOnError"><CompanyQueryRq/></QBXMLMsgsRq></QBXML>';

export const COMPANY_RS =
  '<?xml version="1.0" ?>\n<QBXML>\n<QBXMLMsgsRs>\n<CompanyQueryRs statusCode="0" statusSeverity="Info" statusMessage="Status OK">\n<CompanyRet>\n<CompanyName>Mock Company</CompanyName>\n</CompanyRet>\n</CompanyQueryRs>\n</QBXMLMsgsRs>\n</QBXML>\n';

export interface TestMock extends MockReckon {
  /** Every qbXML document the pretend company file was actually given, in order. */
  processed: string[];
}

/**
 * Starts a mock with a stub in place of the company file (these tests do not depend on the fake company file
 * module): anything containing <QBXML> gets the company answer, anything else is "unreadable".
 */
export async function startTestMock(opts: Partial<MockReckonOptions> = {}): Promise<TestMock> {
  const processed: string[] = [];
  const mock = await startMockReckon({
    process: (qbxml) => {
      processed.push(qbxml);
      if (!qbxml.includes("<QBXML>")) throw new Error("not qbXML");
      return COMPANY_RS;
    },
    ...opts,
  });
  return Object.assign(mock, { processed });
}

/** The documents that actually reached the API as a POST. The whole point of the client is that this is 0 or 1. */
export function posts(mock: MockReckon): MockCall[] {
  return mock.calls.filter((c) => c.method === "POST" && c.path.toLowerCase() === "/rah/v4");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A fetch that notes every request it is asked to make before passing it on to the client's own sender. */
export function recordingFetch(next: typeof fetch = sendOnce) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const impl: typeof fetch = (input, init) => {
    seen.push({ url: String(input), init: init ?? {} });
    return next(input, init);
  };
  return { seen, impl };
}

/** A fetch that never answers; it only ends when the caller gives up (aborts). */
export const hangingFetch: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });

export function headersOf(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}
