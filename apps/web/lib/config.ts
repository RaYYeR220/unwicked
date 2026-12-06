/** Runtime configuration from NEXT_PUBLIC_* variables (inlined at build time). */
import { NETWORK } from "./site";

export type Cluster = "mainnet-beta" | "devnet" | "testnet";

/** Fixture mode: the app serves its own preview data and never touches the network. */
export const FIXTURE = process.env.NEXT_PUBLIC_FIXTURE === "1";

/** Unset follows the network the site is built for (lib/site.ts), so a build that says "devnet" never defaults to a mainnet RPC or explorer link. */
export const CLUSTER: Cluster = ((): Cluster => {
  const c = process.env.NEXT_PUBLIC_CLUSTER;
  if (c === "devnet" || c === "testnet" || c === "mainnet-beta") return c;
  return NETWORK === "mainnet" ? "mainnet-beta" : "devnet";
})();

export const RPC_URL =
  process.env.NEXT_PUBLIC_RPC_URL ||
  (CLUSTER === "mainnet-beta" ? "https://api.mainnet-beta.solana.com" : `https://api.${CLUSTER}.solana.com`);

const trim = (s: string) => s.replace(/\/+$/, "");

/** Required for a live build (next.config refuses to build without it); empty means "not configured". */
export const KEEPER_API = FIXTURE ? "/fixture" : trim(process.env.NEXT_PUBLIC_KEEPER_API ?? "");

export const PHOENIX_API = FIXTURE
  ? "/fixture/phoenix"
  : trim(process.env.NEXT_PUBLIC_PHOENIX_API || "https://perp-api.phoenix.trade");

/** "solscan" (default), "explorer" (explorer.solana.com) or "solanafm". */
export const EXPLORER = (process.env.NEXT_PUBLIC_EXPLORER || "solscan").toLowerCase();

/** Optional override of the address lookup table; by default it comes from the keeper's GET /config (see chain/rpc.ts). */
export const LOOKUP_TABLE = process.env.NEXT_PUBLIC_LOOKUP_TABLE || "";

/** Hash of the verified build, filled in at deploy. */
export const VERIFIED_BUILD_HASH = process.env.NEXT_PUBLIC_VERIFIED_BUILD_HASH || "";

/** Wallet Standard chain id for the configured cluster. */
export const CHAIN_ID: `solana:${string}` = CLUSTER === "mainnet-beta" ? "solana:mainnet" : `solana:${CLUSTER}`;

/** Slippage tolerances in bps. */
export const BUY_SLIPPAGE_BPS = 50;
export const CLOSE_SLIPPAGE_BPS = 100;
export const ROLL_SLIPPAGE_BPS = 100;
export const VAULT_SLIPPAGE_BPS = 50;
