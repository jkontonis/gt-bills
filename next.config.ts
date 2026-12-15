import type { NextConfig } from "next";
import { publicSettingsProblems } from "./src/lib/supabase/keys";

// The browser's Supabase key is built into every page, and so is the old setting it falls back to, whether or not
// the fallback is used (and so is the project's address). A secret key in any of these would be published to anyone
// who opens the app, so the build (and `next dev`) stops here instead, naming each setting to fix. NEXT_PUBLIC_
// settings the code never names (Vercel adds some to every build) are not built in, and are left alone.
const keyProblems = publicSettingsProblems(process.env);
if (keyProblems.length > 0) throw new Error(keyProblems.join("\n"));

/**
 * Sent with every page and answer. The policy only names what cannot break the app: no other site may show it in a
 * frame (frame-ancestors, and X-Frame-Options for older browsers), a page cannot change where its relative links point
 * (base-uri), there are no plugins (object-src), and forms only post back to the app (form-action). There is no
 * script-src: Next's own inline scripts and the theme script in the layout would need a nonce on every page, and the
 * address checks (lib/safeNext) are what stop a link from carrying a script.
 */
const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
  serverExternalPackages: ["@anthropic-ai/sdk", "@kenjiuno/msgreader"],
  // No notes for coding agents in AGENTS.md: the repository's own docs are the notes.
  //
  // Next's security reminders (experimental.agentUpgrade, "security" unless set) are left on on purpose. When the
  // installed Next has a known security advisory (Next asks npm), `npm run dev` says so in the terminal and in its
  // DevTools, and README.md tells the owner what to do about it. When a coding agent runs `next dev` or `next build`
  // (tools/e2e/run.sh included), the first reminder stops the command with a note to report; running it again within
  // five minutes carries on. Vercel's build is never stopped. They also have `next dev` write a short AGENTS.md, which
  // .gitignore leaves out.
  agentRules: false,
  // No request body size settings. Files go from the browser straight to Supabase storage (lib/upload.ts), so the
  // app's own routes only ever take small JSON bodies. (serverActions.bodySizeLimit governs Server Actions only, and the
  // app has none: nothing says "use server".)
};

export default nextConfig;
