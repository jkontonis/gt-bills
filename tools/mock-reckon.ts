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
    "   processingMs, pendingAfterMs                                                milliseconds",
    "   dropResponse (true: the next send is processed but never answered)",
    "   forceStatus (a number: the next call gets that HTTP status)",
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
