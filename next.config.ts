import type { NextConfig } from "next";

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
