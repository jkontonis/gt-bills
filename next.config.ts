import type { NextConfig } from "next";
import { publishableKeyProblem } from "./src/lib/supabase/keys";

// The browser's Supabase key is built into every page. A secret key put there by mistake would be published to
// anyone who opens the app, so the build (and `next dev`) stops here instead, saying which setting to fix.
const keyProblem = publishableKeyProblem(
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || undefined,
);
if (keyProblem) throw new Error(keyProblem);

const nextConfig: NextConfig = {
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
