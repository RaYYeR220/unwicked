/** Keeper HTTP API: response shapes (64/128-bit integers arrive as strings) and a small client. */
import { KEEPER_API } from "./config";

export type AssetClass = "crypto" | "equities" | "commodities" | "fx";

export interface KOracleRaw {
  at: number;
  result: string;
  detail: string;
  source?: string;
  pushAt?: number;
  signature?: string;
  pushSignature?: string;
}

export interface KMarket {
  symbol: string;
  address: string;
  assetClass: AssetClass | null;
  maxLev: number;
  spacingBps: number;
  vol: { sigmaAtmPpm: string; skewPutPpm: string; skewCallPpm: string };
  sigmaMinPpm: string;
  sigmaMaxPpm: string;
  spreadBps: number;
  minFeeBps: number;
  fundingPpmPerHour: string;
  paramsTs: number;
  maxOpenNotionalUsdc: string;
  openNotionalUsdc: string;
  liveSeries: string[];
  oracle: KOracleRaw | null;
}

export interface KSlot {
  idx: number;
  longQty: string;
  shortQty: string;
}

export interface KSeries {
  address: string;
  market: string;
  symbol: string;
  kind: "daily" | "weekly" | "event";
  label: string;
  expiryTs: number;
  eventTs: number;
  eventVarPpm: string;
  refPrice: string;
  saleCutoffSecs: number;
  status: "open" | "settling" | "settled";
  spacingBps: number;
  usedSlots: KSlot[];
  liabilityUsdc: string;
  stressUpUsdc: string;
  stressDownUsdc: string;
  netDeltaFp: string;
  cacheSlot: string;
}

export interface KVault {
  navUsdc: string;
  navSlot: string;
  pendingPayouts: string;
  stressLossUsdc: string;
  shareMint: string;
  usdc: string;
  paused: boolean;
  liveSeries: number;
  markets: number;
  refusals: { errorName: string; count: number }[];
}

export interface KPosition {
  series: string;
  strikeIdx: number;
  side: "long" | "short";
  qty: string;
  symbol?: string;
  expiryTs?: number;
  status?: "open" | "settling" | "settled";
  strike?: string;
}

export type ActivityType = "hedge" | "refusal" | "settle" | "trade";

export interface KActivity {
  id: number;
  type: ActivityType;
  name: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  owner?: string;
  series?: string;
  data: Record<string, unknown>;
}

export interface KOracle {
  symbol: string;
  at: number;
  result: string;
  source: string | null;
  reason: string | null;
  detail: string;
  signature: string | null;
  lastPush: {
    at: number | null;
    signature: string | null;
    sigmaAtmPpm: string;
    skewPutPpm: string;
    skewCallPpm: string;
    fundingPpmPerHour: string;
  } | null;
}

/** Devnet: one market's line in the keeper's mark relay (slot counts arrive as strings). */
export interface KRelayMarket {
  symbol: string;
  assetIndex: number;
  result: "posted" | "skipped" | "unread";
  reason?: string;
  /** Mainnet slot of Phoenix's current mark and its age in mainnet slots. */
  mainnetMarkSlot?: string;
  mainnetAgeSlots?: string;
  /** Mainnet slots by which the mirror trails Phoenix's current mark. */
  mirrorLagSlots?: string;
  /** Devnet slots since the mirror entry was written. */
  mirrorAgeDevnetSlots?: string;
}

export interface KRelay {
  at?: number;
  mainnetSlot?: string;
  devnetSlot?: string;
  markets: KRelayMarket[];
  lastPost?: { at: number; signature: string; symbols: string[] };
  posts: number;
  idleTicks: number;
  rateLimited: number;
  backoffUntil?: number;
  /** Which rpc answered the 429 behind the current backoff. */
  rateLimitedBy?: "mainnet" | "devnet";
  lastError?: string;
}

export interface KHealth {
  ok: boolean;
  network?: "devnet" | "mainnet";
  /** Devnet only; null while the relay has not run. */
  relay?: KRelay | null;
  snapshotAgeMs: number | null;
  jobs: {
    name: string;
    enabled: boolean;
    disabledReason?: string;
    intervalMs: number;
    runs: number;
    failures: number;
    lastRunAt?: number;
    lastOk?: boolean;
    lastMessage?: string;
  }[];
}

/** What one "Try it live" trade spends and its daily caps (null when the demo is off). */
export interface KDemoTrade {
  /** Micro-USDC, as a string. */
  marginUsdc: string;
  perIpPerDay: number;
  globalPerDay: number;
}

/** GET /config (devnet fields are absent on a mainnet keeper). */
export interface KConfig {
  programId?: string;
  cluster?: string;
  lookupTable?: string | null;
  keeper?: string;
  demoTrade?: KDemoTrade | null;
  network?: "devnet" | "mainnet";
  markMirror?: string | null;
  relayer?: string | null;
  testUsdcMint?: string | null;
}

/** GET /faucet. */
export interface KFaucetInfo {
  enabled: boolean;
  disabledReason?: string;
  testUsdcMint?: string;
  /** Base units, 6 decimals (as a string). */
  usdcPerClaim?: string;
  solTopUpLamports?: string;
  solBelowLamports?: string;
  caps?: { perWalletPerDay: number; perIpPerDay: number; globalPerDay: number };
  claims24h?: number;
  remainingToday?: number;
}

/** POST /faucet 200. */
export interface KFaucetResult {
  wallet: string;
  usdc: string;
  /** Lamports; "0" when the wallet already held enough SOL. */
  sol: string;
  signature: string;
  explorer: string;
  /** ISO 8601. */
  nextClaimAt: string;
}

export interface KDemoResult {
  signatures: string[];
  explorer: string[];
  market: string;
  side: "long" | "short";
  series: string;
  strikeIdx: number;
  floorPrice: string;
  qty: string;
  costUsdc: string;
  marginUsdc: string;
  usedExistingSlot?: boolean;
}

export interface KRefusedResult {
  signature: string;
  explorer: string;
  expected: "LeverageOutOfBounds";
  errorName: string | null;
  errorCode: number | null;
  leverageTried: number;
  refusedAsExpected: boolean;
}

export class KeeperError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The rest of the error body (e.g. `limit`, `retryAfterSecs`, `signature` on faucet errors). */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "KeeperError";
  }
}

async function parse<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    const { error, message, ...extra } = (body ?? {}) as { error?: string; message?: string } & Record<string, unknown>;
    throw new KeeperError(res.status, error ?? `http_${res.status}`, message ?? `The keeper API answered HTTP ${res.status}.`, extra);
  }
  return body as T;
}

const unconfigured = () => new KeeperError(0, "unconfigured", "NEXT_PUBLIC_KEEPER_API is not set for this build.");

export async function keeperGet<T>(path: string): Promise<T> {
  if (!KEEPER_API) throw unconfigured();
  let res: Response;
  try {
    res = await fetch(`${KEEPER_API}${path}`, { headers: { accept: "application/json" } });
  } catch {
    throw new KeeperError(0, "unreachable", "The keeper API is unreachable.");
  }
  return parse<T>(res);
}

export async function keeperPost<T>(path: string, body: unknown): Promise<T> {
  if (!KEEPER_API) throw unconfigured();
  let res: Response;
  try {
    res = await fetch(`${KEEPER_API}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new KeeperError(0, "unreachable", "The keeper API is unreachable.");
  }
  return parse<T>(res);
}

/** The keeper's answer when a mark, a series cache or the NAV is between two refreshes. */
export const PRICES_REFRESHING_TEXT = "Refreshing prices — try again in a few seconds";

/** Plain words for the demo signer's refusals. `caps` are the keeper's own (GET /config `demoTrade`), when known. */
export function demoErrorText(e: unknown, caps?: Pick<KDemoTrade, "perIpPerDay" | "globalPerDay"> | null): string {
  if (!(e instanceof KeeperError)) return (e as Error)?.message ?? "The demo did not run.";
  switch (e.code) {
    case "RateLimited":
      return `The demo allowance for today is used up (${caps?.perIpPerDay ?? 3} per visitor, ${caps?.globalPerDay ?? 40} in total, per UTC day). Connect a wallet to trade.`;
    case "PricesRefreshing":
      return PRICES_REFRESHING_TEXT;
    case "DemoWalletEmpty":
      return "The demo wallet is out of funds right now. Try again in a few minutes, or connect a wallet to trade.";
    case "DemoDisabled":
      return "The demo wallet is switched off right now. Connect a wallet to trade.";
    case "NeedsExistingStrike":
      return "At that leverage the demo margin is too small to open a new floor, and there is none near it yet. Try another leverage.";
    case "NoOpenSeries":
      return "No series is open on this market right now.";
    case "ClientIpUnknown":
      return "The demo could not identify this visitor, so it did not run.";
    case "unreachable":
      return e.message;
    default:
      return e.message;
  }
}
