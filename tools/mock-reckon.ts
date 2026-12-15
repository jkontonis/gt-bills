/**
 * A pretend Reckon for trying the app out on your own machine: npm run mock:reckon
 *
 * Starts the mock identity server and Accounts Hosted API on port 4010 (PORT overrides) with a made-up company file
 * behind it, and prints what to put in .env.local and what to type into the app's Reckon settings. Nothing here
 * talks to the real Reckon, and nothing is kept once it stops.
 *
 * Optional settings (environment variables):
 *   PORT                    port to listen on (4010)
 *   RECKON_REDIRECT_URI     the app's callback address, if it is not http://localhost:3000/api/reckon/callback
 *   MOCK_PROCESSING_MS      how long the pretend Reckon takes over each request (0)
 *   MOCK_PENDING_AFTER_MS   how long before it answers "still running" with a RequestId (150000, as Reckon does)
 */
import { FakeCompanyFile } from "@/lib/reckon/mock/company";
import { startMockReckon } from "@/lib/reckon/mock/server";
import { billAddRq, parseQbxml, serializeQbxml } from "@/lib/reckon/qbxml";

const LISTS = ["vendors", "accounts", "items", "classes", "taxCodes"] as const;

/**
 * POST /__mock/company: what someone does in Reckon's own screens, behind the app's back (tools/e2e uses it).
 *   { "setActive": { "list": "vendors", "name": "Mallee Transport & Logistics", "active": false } }
 *       makes a supplier (or account, item, class, tax code) inactive or active again
 *   { "typeBill": { "vendor": "Ironbark Packaging Supplies", "refNumber": "INV-1", "txnDate": "2026-12-01",
 *                   "lines": [{ "account": "Cost of Goods Sold:Packaging", "amount": 10000, "taxCode": "NCG" }] } }
 *       a bill typed in by hand (amounts in cents, before GST; no GTB- memo): answers with Reckon's TxnID
 */
function editCompany(company: FakeCompanyFile, body: unknown): unknown {
  const asked = (body ?? {}) as Record<string, unknown>;
  if (asked.setActive && typeof asked.setActive === "object") {
    const { list, name, active } = asked.setActive as Record<string, unknown>;
    if (!LISTS.includes(list as (typeof LISTS)[number]) || typeof name !== "string" || typeof active !== "boolean") {
      throw new Error(`setActive needs list (${LISTS.join(", ")}), name and active (true or false)`);
    }
    const entry = company.setActive(list as (typeof LISTS)[number], name, active);
    console.log(`   In Reckon's own screens: ${name} is now ${active ? "active" : "inactive"}`);
    return entry;
  }
  if (asked.typeBill && typeof asked.typeBill === "object") {
    const b = asked.typeBill as { vendor?: unknown; refNumber?: unknown; txnDate?: unknown; dueDate?: unknown; memo?: unknown; lines?: unknown };
    const lines = Array.isArray(b.lines) ? (b.lines as Array<Record<string, unknown>>) : [];
    if (typeof b.vendor !== "string" || typeof b.refNumber !== "string" || typeof b.txnDate !== "string" || lines.length === 0) {
      throw new Error("typeBill needs vendor, refNumber, txnDate and at least one line { account, amount (cents), taxCode }");
    }
    const xml = serializeQbxml([
      billAddRq({
        requestId: "typed-by-hand",
        vendor: { fullName: b.vendor },
        txnDate: b.txnDate,
        ...(typeof b.dueDate === "string" ? { dueDate: b.dueDate } : {}),
        refNumber: b.refNumber,
        ...(typeof b.memo === "string" ? { memo: b.memo } : {}),
        isTaxIncluded: false,
        expenseLines: lines.map((l) => ({ account: { fullName: String(l.account) }, amount: Number(l.amount), taxCode: String(l.taxCode) })),
        itemLines: [],
      }),
    ]);
    const [rs] = parseQbxml(company.process(xml));
    if (!rs || rs.statusSeverity === "Error") throw new Error(`the pretend Reckon would not take that bill: ${rs?.statusMessage ?? "no answer"}`);
    console.log(`   Typed into Reckon by hand: a bill from ${b.vendor}, Ref No. ${b.refNumber}`);
    return { ok: true, statusMessage: rs.statusMessage, bills: company.bills.filter((x) => x.refNumber === b.refNumber).map((x) => x.txnId) };
  }
  throw new Error('POST /__mock/company takes { "setActive": {...} } or { "typeBill": {...} }');
}

function numberFromEnv(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of zero or more, not "${raw}"`);
  return value;
}

async function main() {
  const port = numberFromEnv("PORT", 4010);
  const redirectUri = (process.env.RECKON_REDIRECT_URI ?? "").trim() || "http://localhost:3000/api/reckon/callback";
  // "reject": a request that breaks the qbXML rules gets what the real API gives it, an HTTP 500, not a tidy status.
  const company = new FakeCompanyFile({}, { malformedRequests: "reject" });

  const mock = await startMockReckon({
    port,
    redirectUris: [redirectUri],
    processingMs: numberFromEnv("MOCK_PROCESSING_MS", 0),
    pendingAfterMs: numberFromEnv("MOCK_PENDING_AFTER_MS", 150_000),
    // GET /__mock/company: what the pretend company file holds now (tools/e2e checks every send against it)
    inspect: () => ({ bills: company.bills, vendorCredits: company.vendorCredits, vendors: company.vendors, accounts: company.accounts }),
    // POST /__mock/company: a change made in Reckon's own screens (see editCompany)
    edit: (body) => editCompany(company, body),
    process: (qbxml) => {
      try {
        return company.process(qbxml);
      } catch (e) {
        // Reckon itself only says "found an error when parsing"; the pretend one can say what the error was.
        console.log(`   The pretend company file could not read that request: ${(e as Error).message}`);
        throw e;
      }
    },
  });

  const lines = [
    "",
    `Pretend Reckon is running at ${mock.url} (Ctrl+C stops it)`,
    "",
    "1. Put these lines in .env.local, then restart the app (npm run dev):",
    "",
    `RECKON_API_BASE=${mock.config.apiBase}`,
    `RECKON_IDENTITY_BASE=${mock.config.identityBase}`,
    `RECKON_CLIENT_ID=${mock.config.clientId}`,
    `RECKON_CLIENT_SECRET=${mock.config.clientSecret}`,
    `RECKON_SUBSCRIPTION_KEY=${mock.config.subscriptionKey}`,
    `RECKON_REDIRECT_URI=${mock.config.redirectUri}`,
    "",
    "2. In the app, go to Settings, connect to Reckon (the mock signs you in by itself), then enter:",
    "",
    `   Company file   ${mock.file.filePath}`,
    `   Username       ${mock.file.username}`,
    `   Password       ${mock.file.password}`,
    "",
    "To rehearse a problem, change the mock while it runs. For example:",
    "",
    `   curl -X POST ${mock.url}/__mock/behaviour -d '{"singleUserMode":true}'`,
    "",
    "   singleUserMode, fileUserLoggedIn, fileAccessDenied, blocked, tokenExpired   true or false",
    "   revokeTokens (true: every sign-in handed out so far stops working, as when it is revoked in Reckon)",
    "   processingMs, pendingAfterMs                                                milliseconds",
    "   dropResponse (true: the next request is processed but never answered)",
    "   dropNextAdd (the next bill or credit sent: \"after\" created but never answered, \"before\" lost on the way,",
    "                \"late\" not answered and created lateWriteMs later)",
    "   forceStatus (a number: the next call gets that HTTP status)",
    "",
    `To see what the pretend company file holds (its bills, credits, suppliers and accounts): curl ${mock.url}/__mock/company`,
    `To change it as someone would in Reckon's own screens (make a supplier inactive, type a bill in by hand):`,
    `   curl -X POST ${mock.url}/__mock/company -d '{"setActive":{"list":"vendors","name":"Quoll Stationery","active":false}}'`,
    "   (tools/mock-reckon.ts, editCompany, lists what it takes)",
    "",
    "Requests as they arrive:",
  ];
  console.log(lines.join("\n"));

  // One line per request as it is answered. Method, path and status only: never headers or bodies.
  let shown = 0;
  const ticker = setInterval(() => {
    while (shown < mock.calls.length) {
      const call = mock.calls[shown];
      if (call.status === null && shown === mock.calls.length - 1) break; // still being answered
      console.log(`   ${call.method} ${call.path} -> ${call.status ?? "no answer (yet)"}`);
      shown++;
    }
  }, 500);

  const stop = () => {
    clearInterval(ticker);
    void mock.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
