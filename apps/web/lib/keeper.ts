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

export interface KHealth {
  ok: boolean;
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
  ) {
    super(message);
    this.name = "KeeperError";
  }
}

async function parse<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; message?: string };
    throw new KeeperError(res.status, b.error ?? `http_${res.status}`, b.message ?? `The keeper API answered HTTP ${res.status}.`);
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

/** Plain words for the demo signer's refusals. */
export function demoErrorText(e: unknown): string {
  if (!(e instanceof KeeperError)) return (e as Error)?.message ?? "The demo did not run.";
  switch (e.code) {
    case "RateLimited":
      return "The demo allowance for today is used up (3 per visitor, 40 in total, per UTC day). Connect a wallet to trade.";
    case "DemoDisabled":
      return "The demo wallet is switched off right now. Connect a wallet to trade.";
    case "NeedsExistingStrike":
      return "A $2 demo can only add to an existing floor, and there is none near that leverage yet. Try another leverage.";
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
