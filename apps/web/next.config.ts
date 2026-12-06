import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

const fixture = process.env.NEXT_PUBLIC_FIXTURE === "1";

export default function config(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD && !fixture && !process.env.NEXT_PUBLIC_KEEPER_API) {
    throw new Error("NEXT_PUBLIC_KEEPER_API must be set for a live build (or NEXT_PUBLIC_FIXTURE=1 for a preview build).");
  }
  if (phase === PHASE_PRODUCTION_BUILD && !fixture) {
    // what the site says about its network (lib/site.ts) must be the cluster it transacts on (lib/config.ts)
    const network = process.env.NEXT_PUBLIC_NETWORK ?? "devnet";
    const raw = process.env.NEXT_PUBLIC_CLUSTER;
    const cluster = raw === "devnet" || raw === "testnet" ? raw : "mainnet-beta";
    const expected = network === "mainnet" ? "mainnet-beta" : "devnet";
    if (cluster !== expected) {
      throw new Error(`NEXT_PUBLIC_NETWORK=${network} needs NEXT_PUBLIC_CLUSTER=${expected} (it is ${cluster}).`);
    }
  }
  return {
    // a separate output directory lets the preview (fixture) build sit next to the real one
    distDir: process.env.NEXT_DIST_DIR || ".next",
    reactStrictMode: true,
    poweredByHeader: false,
    transpilePackages: ["@unwicked/sdk", "@unwicked/widget"],
    // fixed at build time, so preview-only code is dropped from live bundles
    env: { NEXT_PUBLIC_FIXTURE: fixture ? "1" : "0" },
    // keep `next dev` from writing helper files into the source tree
    agentRules: false,
    experimental: {
      agentUpgrade: false,
    },
  };
}
