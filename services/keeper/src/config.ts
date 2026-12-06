/** Environment configuration. Nothing secret lives in the repo: keys are file paths. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { type Network, MAINNET_MARK_MAX_AGE_SLOTS, RELAY_INTERVAL_MS, isNetwork } from "@unwicked/sdk";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

export interface FaucetConfig {
  /** Devnet only; also needs the faucet keypair (the test USDC mint authority). */
  enabled: boolean;
  keypairPath: string;
  /** Test USDC per claim, base units (6 decimals). */
  usdcAmount: bigint;
  /** Devnet SOL sent with a claim when the wallet holds less than `solBelowLamports`. */
  solTopUpLamports: bigint;
  solBelowLamports: bigint;
  /** Rolling 24 h caps. */
  perWalletPerDay: number;
  perIpPerDay: number;
  globalPerDay: number;
  /**
   * No claim is served while the keeper (which pays fees and the SOL top-up) holds less than this. The keeper
   * also pays every relay post and crank, so the faucet stops well before it could drain the relay.
   */
  minKeeperLamports: bigint;
}

export interface KeeperConfig {
  /** Which build of the program this keeper serves. Checked against the chain at start. */
  network: Network;
  /** Where transactions go: the devnet RPC on devnet, the mainnet RPC on mainnet. */
  rpcUrl: string;
  /** Devnet mode only: Phoenix mainnet, read-only, the source of the relayed marks. */
  mainnetReadRpcUrl: string;
  /** The launch record (deployments/<network>.json) the startup cross-check compares the chain with. */
  deploymentsPath: string;
  relay: { intervalMs: number; maxAgeSlots: bigint };
  faucet: FaucetConfig;
  wsUrl: string;
  keeperKeypairPath: string;
  riskAuthorityKeypairPath: string;
  demoKeypairPath: string;
  port: number;
  sqlitePath: string;
  phoenixApiBase: string;
  deribitApiBase: string;
  phoenixCluster: "prod" | "beta";
  eventsPath: string;
  corsOrigins: string[];
  /** Explorer `?cluster=` value; empty for mainnet. */
  explorerCluster: string;
  /** Trust X-Forwarded-For for the demo's per-IP cap (set only behind a proxy you control). */
  trustProxy: boolean;
  /** How many proxies append to X-Forwarded-For; the client is the entry that many from the right. */
  trustedProxyHops: number;
  /** A header your edge sets itself (Fly-Client-IP, CF-Connecting-IP, X-Real-IP): used verbatim when set. */
  trustedIpHeader?: string;
  /** Existing address lookup table, else the keeper creates one and remembers it in SQLite. */
  lookupTable?: string;
  dryRun: boolean;
  intervals: {
    oracleMs: number;
    schedulerMs: number;
    updateSeriesMs: number;
    refreshNavMs: number;
    indexerPollMs: number;
    hedgeMs: number;
    syncHedgeMs: number;
    collateralMs: number;
    sweepMs: number;
    /** Settlement tick: bucket timing needs sub-second resolution. */
    settleMs: number;
    /** Devnet: the wallet watch (keeper SOL, demo wallet test USDC and its refill). */
    walletsMs: number;
  };
  demo: {
    enabled: boolean;
    /** Margin per demo trade, micro-USDC. $15 at 2x is $30 of notional: enough to open a new strike ($25). */
    marginUsdc: bigint;
    perIpPerDay: number;
    globalPerDay: number;
    slippageBps: number;
    /** Devnet: when the demo wallet holds less test USDC than this, the keeper mints it `refillUsdc` more. */
    refillBelowUsdc: bigint;
    refillUsdc: bigint;
  };
  /** Pace between calls to the same public API. */
  httpPaceMs: number;
  /** The web app's origin: the program bakes `<origin>/api/meta/<mint>` into position mints, and /api/meta links back to it. */
  webOrigin: string;
  /** Base URL of the position images in /api/meta (default `<webOrigin>/img`: static SVGs shipped with the web app). */
  metaImageBase: string;
}

const num = (v: string | undefined, d: number) => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
};
const home = (...p: string[]) => join(homedir(), ...p);
const big = (v: string | undefined, d: bigint): bigint => {
  if (v === undefined || v === "") return d;
  if (!/^\d+$/.test(v)) throw new Error(`not a non-negative integer: ${v}`);
  return BigInt(v);
};

export const DEVNET_PUBLIC_RPC = "https://api.devnet.solana.com";
export const MAINNET_PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

/** Matches the metadata URI base compiled into the program. */
export const DEFAULT_WEB_ORIGIN = "https://unwicked.vercel.app";

export function loadConfig(env: Record<string, string | undefined> = process.env): KeeperConfig {
  const network = env.NETWORK === undefined || env.NETWORK === "" ? "mainnet" : env.NETWORK;
  if (!isNetwork(network)) throw new Error(`NETWORK must be "devnet" or "mainnet", got "${network}"`);
  // devnet writes go to DEVNET_RPC_URL, never to a generic URL that could be a mainnet one; the genesis hash is checked at start anyway
  const rpcUrl = network === "devnet" ? env.DEVNET_RPC_URL || DEVNET_PUBLIC_RPC : env.KEEPER_RPC_URL ?? MAINNET_PUBLIC_RPC;
  const webOrigin = (env.WEB_ORIGIN || DEFAULT_WEB_ORIGIN).replace(/\/+$/, "");
  return {
    network,
    rpcUrl,
    mainnetReadRpcUrl: env.MAINNET_READ_RPC_URL || MAINNET_PUBLIC_RPC,
    deploymentsPath: env.DEPLOYMENTS_PATH ?? join(root, "..", "..", "deployments", `${network}.json`),
    relay: { intervalMs: num(env.RELAY_INTERVAL_MS, RELAY_INTERVAL_MS), maxAgeSlots: BigInt(num(env.MAINNET_MARK_MAX_AGE_SLOTS, MAINNET_MARK_MAX_AGE_SLOTS)) },
    faucet: {
      enabled: network === "devnet" && env.FAUCET_ENABLED !== "0",
      keypairPath: env.FAUCET_KEYPAIR_PATH ?? home(".config", "solana", "unwicked", "faucet.json"),
      usdcAmount: big(env.FAUCET_USDC_AMOUNT, 1_000_000_000n),
      solTopUpLamports: big(env.FAUCET_SOL_LAMPORTS, 20_000_000n),
      solBelowLamports: big(env.FAUCET_SOL_BELOW_LAMPORTS, 10_000_000n),
      perWalletPerDay: num(env.FAUCET_PER_WALLET_PER_DAY, 1),
      perIpPerDay: num(env.FAUCET_PER_IP_PER_DAY, 3),
      globalPerDay: num(env.FAUCET_GLOBAL_PER_DAY, 200),
      minKeeperLamports: big(env.FAUCET_MIN_KEEPER_LAMPORTS, 1_500_000_000n),
    },
    wsUrl: (network === "devnet" ? env.DEVNET_WS_URL : env.KEEPER_WS_URL) ?? rpcUrl.replace(/^http/, "ws"),
    keeperKeypairPath: env.KEEPER_KEYPAIR_PATH ?? home(".config", "solana", "unwicked", "keeper.json"),
    riskAuthorityKeypairPath: env.RISK_AUTHORITY_KEYPAIR_PATH ?? home(".config", "solana", "unwicked", "risk-authority.json"),
    demoKeypairPath: env.DEMO_KEYPAIR_PATH ?? home(".config", "solana", "unwicked", "demo.json"),
    port: num(env.PORT ?? env.KEEPER_PORT, 8787),
    sqlitePath: env.SQLITE_PATH ?? join(root, "data", "keeper.db"),
    phoenixApiBase: (env.PHOENIX_API_BASE ?? "https://perp-api.phoenix.trade").replace(/\/$/, ""),
    deribitApiBase: (env.DERIBIT_API_BASE ?? "https://www.deribit.com/api/v2").replace(/\/$/, ""),
    phoenixCluster: env.PHOENIX_CLUSTER === "beta" ? "beta" : "prod",
    eventsPath: env.EVENTS_PATH ?? join(root, "events.json"),
    corsOrigins: (env.CORS_ORIGINS ?? "*").split(",").map((s) => s.trim()).filter(Boolean),
    explorerCluster: env.EXPLORER_CLUSTER ?? (network === "devnet" ? "devnet" : ""),
    trustProxy: env.TRUST_PROXY === "1",
    trustedProxyHops: Math.max(1, num(env.TRUSTED_PROXY_HOPS, 1)),
    trustedIpHeader: env.TRUSTED_IP_HEADER || undefined,
    lookupTable: env.LOOKUP_TABLE_ADDRESS || undefined,
    dryRun: env.DRY_RUN === "1",
    intervals: {
      oracleMs: num(env.ORACLE_INTERVAL_MS, 15 * 60_000),
      schedulerMs: num(env.SCHEDULER_INTERVAL_MS, 60_000),
      updateSeriesMs: num(env.UPDATE_SERIES_INTERVAL_MS, 10_000),
      // NAV_FRESH_SLOTS is 150 (~60 s): refreshing at exactly 60 s leaves sales stale part of the time.
      refreshNavMs: num(env.REFRESH_NAV_INTERVAL_MS, 45_000),
      indexerPollMs: num(env.INDEXER_POLL_MS, 30_000),
      // simulated every pass, sent only when the gap is past the band
      hedgeMs: num(env.HEDGE_INTERVAL_MS, 20_000),
      // markets with a recorded hedge only (a hedge records its own fill); catches liquidations
      syncHedgeMs: num(env.SYNC_HEDGE_INTERVAL_MS, 60_000),
      collateralMs: num(env.COLLATERAL_INTERVAL_MS, 60_000),
      sweepMs: num(env.SWEEP_INTERVAL_MS, 300_000),
      settleMs: num(env.SETTLE_INTERVAL_MS, 1_000),
      walletsMs: num(env.WALLETS_INTERVAL_MS, 60_000),
    },
    demo: {
      enabled: env.DEMO_ENABLED !== "0",
      marginUsdc: big(env.DEMO_MARGIN_USDC, 15_000_000n),
      perIpPerDay: num(env.DEMO_PER_IP_PER_DAY, 3),
      globalPerDay: num(env.DEMO_GLOBAL_PER_DAY, 40),
      slippageBps: num(env.DEMO_SLIPPAGE_BPS, 100),
      refillBelowUsdc: big(env.DEMO_REFILL_BELOW_USDC, 200_000_000n),
      refillUsdc: big(env.DEMO_REFILL_USDC, 1_000_000_000n),
    },
    httpPaceMs: num(env.HTTP_PACE_MS, 1000),
    webOrigin,
    metaImageBase: (env.META_IMAGE_BASE ?? `${webOrigin}/img`).replace(/\/$/, ""),
  };
}

/** Load a Solana CLI keypair file (JSON array of 64 bytes). */
export async function loadSigner(path: string): Promise<KeyPairSigner> {
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]);
  if (bytes.length !== 64) throw new Error(`${path}: expected a 64-byte keypair`);
  return createKeyPairSignerFromBytes(bytes);
}
