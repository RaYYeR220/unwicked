import type { NextConfig } from "next";

const config: NextConfig = {
  // a separate output directory lets the preview (fixture) build sit next to the real one
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ["@unwicked/sdk"],
  // keep `next dev` from writing helper files into the source tree
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
};

export default config;
