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
  experimental: {
    serverActions: { bodySizeLimit: "30mb" },
  },
  webpack: (config) => {
    // pdf.js ships an ESM worker; let webpack treat it as an asset URL
    config.resolve.alias = { ...config.resolve.alias, canvas: false };
    return config;
  },
};

export default nextConfig;
