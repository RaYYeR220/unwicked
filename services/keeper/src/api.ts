/** HTTP API (Hono). `createApp` takes its dependencies as arguments so handlers are testable with a mocked store. */
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { type Address } from "@solana/kit";
import {
  Side,
  liveSeriesOf,
  marketSymbol,
  positionMintPda,
  seriesLabel,
  strikeAt,
  type Series,
} from "@unwicked/sdk";
import { DEFAULT_WEB_ORIGIN, type KeeperConfig } from "./config.js";
import type { JobStatus } from "./cranks.js";
import { DemoError, type DemoService } from "./demo.js";
import { FaucetError, type FaucetService, type WalletStatus } from "./faucet.js";
import type { RelayStatus } from "./relay.js";
import { sanitizeError } from "./sanitize.js";
import { ASSET_CLASS } from "./oracle.js";
import { MAX_LIVE_TOTAL } from "./scheduler.js";
import type { OracleStatus, Snapshot } from "./state.js";
import { ACTIVITY_TYPES, type ActivityType, type Store } from "./store.js";

export interface ApiDeps {
  cfg: Pick<KeeperConfig, "corsOrigins" | "trustProxy" | "metaImageBase"> &
    Partial<Pick<KeeperConfig, "trustedProxyHops" | "trustedIpHeader" | "webOrigin">>;
  store: Store;
  getSnapshot(): Snapshot | undefined;
  oracle: Map<string, OracleStatus>;
  jobs(): JobStatus[];
  demo?: Pick<DemoService, "try" | "tryRefused">;
  /** Devnet: which build this keeper serves ("mainnet" when absent). */
  network?: "devnet" | "mainnet";
  /** Devnet: the mark relay's status, shown by /health. */
  relay?: () => RelayStatus | undefined;
  /** Devnet: the test USDC faucet (absent = off; `faucetOff` says why). */
  faucet?: Pick<FaucetService, "claim" | "info" | "stats">;
  faucetOff?: string;
  /** Devnet: the keeper's SOL and the demo wallet's test USDC, as last read by the wallet watch. */
  wallets?: () => WalletStatus | undefined;
  /** Deployment facts the web app needs; the lookup table is read per request (the keeper may create it after start). */
  info?: {
    programId: string;
    cluster: string;
    lookupTable(): string | undefined;
    keeper: string;
    riskAuthority?: string;
    demo?: string;
    /** Devnet: the MarkMirror PDA and the account that posts to it. */
    markMirror?: string;
    relayer?: string;
    /** Devnet: the test USDC mint (what the web app shows as "test USDC"). */
    usdcMint?: string;
    /** What one demo trade spends and the daily caps (absent when the demo is off). */
    demoTrade?: { marginUsdc: bigint; perIpPerDay: number; globalPerDay: number };
  };
}

const KIND = ["daily", "weekly", "event"] as const;
const STATUS = ["open", "settling", "settled"] as const;
const FP = 1e12;

const jsonSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? undefined : v);
function respond(c: Context, body: unknown, status: 200 | 400 | 404 | 429 | 500 | 502 | 503 = 200) {
  return new Response(JSON.stringify(body, jsonSafe), { status, headers: { "content-type": "application/json" } });
}

const fmtUsd = (fp: bigint) => {
  const n = Number(fp) / FP;
  return n >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n >= 1 ? n.toFixed(2) : n.toPrecision(4);
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Strike (FP = 1e12) with exactly two decimals, rounded half-up (as the program's `format_strike`). */
export function formatStrike(fp: bigint): string {
  const CENT = 10_000_000_000n;
  const cents = fp / CENT + (fp % CENT >= CENT / 2n ? 1n : 0n);
  return `${cents / 100n}.${pad2(Number(cents % 100n))}`;
}

/** "05 Dec 21:00" (UTC), as the program's `format_expiry`. */
export function formatExpiry(ts: number): string {
  const d = new Date(ts * 1000);
  return `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** The on-chain Token-2022 name: "SOL ↑ floor 135.00 · 05 Dec 21:00 UTC" (the program's `position_name`). */
export function positionName(symbol: string, long: boolean, strikeFp: bigint, expiryTs: number): string {
  return `${symbol} ${long ? "↑ floor" : "↓ ceiling"} ${formatStrike(strikeFp)} · ${formatExpiry(expiryTs)} UTC`;
}

/** The on-chain Token-2022 symbol, same for both sides. */
export const positionSymbol = (symbol: string) => `UW-${symbol}`;

function seriesView(address: Address, s: Series, symbol: string) {
  return {
    address,
    market: s.market,
    symbol,
    kind: KIND[s.kind] ?? s.kind,
    label: seriesLabel(s),
    expiryTs: Number(s.expiryTs),
    eventTs: Number(s.eventTs),
    eventVarPpm: s.eventVarPpm,
    refPrice: s.refPrice,
    saleCutoffSecs: Number(s.saleCutoffSecs),
    status: STATUS[s.status] ?? s.status,
    spacingBps: s.spacingBps,
    usedSlots: s.slots.filter((x) => x.used).map((x) => ({ idx: x.idx, longQty: x.longQty, shortQty: x.shortQty })),
    liabilityUsdc: s.liabilityUsdc,
    stressUpUsdc: s.stressUpUsdc,
    stressDownUsdc: s.stressDownUsdc,
    netDeltaFp: s.netDeltaFp,
    cacheSlot: s.cacheSlot,
  };
}

type MintInfo = { series: Address; seriesData: Series; symbol: string; idx: number; side: 0 | 1 };
const mintIndexCache = new WeakMap<Snapshot, Promise<Map<string, MintInfo>>>();

async function mintIndex(snap: Snapshot): Promise<Map<string, MintInfo>> {
  let p = mintIndexCache.get(snap);
  if (!p) {
    p = (async () => {
      const symbolOf = new Map(snap.protocol.markets.map((m) => [m.address, marketSymbol(m.market)]));
      const out = new Map<string, MintInfo>();
      for (const { address, series } of snap.series) {
        for (const slot of series.slots) {
          if (!slot.used) continue;
          for (const side of [0, 1] as const) {
            const [mint] = await positionMintPda(address, slot.idx, side);
            out.set(mint, { series: address, seriesData: series, symbol: symbolOf.get(series.market) ?? "?", idx: slot.idx, side });
          }
        }
      }
      return out;
    })();
    mintIndexCache.set(snap, p);
  }
  return p;
}

/**
 * Bucket key for the demo cap: IPv4 as is (IPv4-mapped IPv6 unwrapped), IPv6 reduced to
 * its /64 so a visitor rotating addresses inside one prefix shares one bucket.
 */
export function normaliseIp(raw: string): string | undefined {
  let ip = raw.trim().replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) ip = mapped[1]!;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip.split(".").every((o) => Number(o) <= 255) ? ip : undefined;
  if (!ip.includes(":") || !/^[0-9a-f:]+$/.test(ip) || ip.split("::").length > 2) return undefined;
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  // "::" stands for at least one zero group: more than 7 explicit groups next to it is malformed (and would be a negative fill)
  const fill = 8 - h.length - t.length;
  if (ip.includes("::") && fill < 1) return undefined;
  const groups = ip.includes("::") ? [...h, ...Array<string>(fill).fill("0"), ...t] : h;
  if (groups.length !== 8 || groups.some((g) => g.length < 1 || g.length > 4)) return undefined;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function createApp(deps: ApiDeps): Hono {
  const app = new Hono();
  app.use("*", cors({ origin: deps.cfg.corsOrigins.includes("*") ? "*" : deps.cfg.corsOrigins, allowMethods: ["GET", "POST", "OPTIONS"] }));
  // RPC failures can carry a keyed URL or a raw simulation dump: never hand one to a client verbatim
  app.onError((e, c) => respond(c, { error: "internal", message: sanitizeError(e.message) }, 500));

  const snapshot = (c: Context) => {
    const s = deps.getSnapshot();
    if (!s) return { err: respond(c, { error: "warming_up", message: "chain state not loaded yet" }, 503) };
    return { s };
  };

  app.get("/health", (c) => {
    const s = deps.getSnapshot();
    const relay = deps.relay?.();
    return respond(c, {
      ok: true,
      network: deps.network ?? "mainnet",
      snapshotAgeMs: s ? Date.now() - s.at : null,
      jobs: deps.jobs(),
      // devnet: per-market relay lag (mainnet slots the mirror trails Phoenix by) and the mirror's age in devnet slots
      ...(deps.network === "devnet" ? { relay: relay ?? null } : {}),
      ...(deps.network === "devnet" ? { faucet: deps.faucet ? deps.faucet.stats() : { enabled: false, reason: deps.faucetOff ?? "off" } } : {}),
      // devnet: the keeper pays every relay post, so its SOL is shown next to the faucet that also spends it
      ...(deps.network === "devnet" ? { wallets: deps.wallets?.() ?? null } : {}),
    });
  });

  app.get("/config", (c) => {
    if (!deps.info) return respond(c, { error: "not_configured" }, 404);
    const i = deps.info;
    return respond(c, {
      programId: i.programId,
      cluster: i.cluster,
      lookupTable: i.lookupTable() ?? null,
      keeper: i.keeper,
      riskAuthority: i.riskAuthority ?? null,
      demo: i.demo ?? null,
      demoTrade: i.demoTrade ?? null,
      maxLiveSeries: MAX_LIVE_TOTAL,
      network: deps.network ?? "mainnet",
      ...(deps.network === "devnet"
        ? {
            markMirror: i.markMirror ?? null,
            relayer: i.relayer ?? null,
            testUsdcMint: i.usdcMint ?? null,
            faucet: deps.faucet ? deps.faucet.info() : { enabled: false, disabledReason: deps.faucetOff ?? "off" },
          }
        : {}),
    });
  });

  app.get("/markets", (c) => {
    const { s, err } = snapshot(c);
    if (!s) return err!;
    return respond(c, s.protocol.markets.map(({ address, market }) => {
      const symbol = marketSymbol(market);
      return {
        symbol, address, assetClass: ASSET_CLASS[symbol] ?? null, maxLev: market.maxLev, spacingBps: market.spacingBps,
        vol: market.vol, sigmaMinPpm: market.sigmaMinPpm, sigmaMaxPpm: market.sigmaMaxPpm, spreadBps: market.spreadBps,
        minFeeBps: market.minFeeBps, fundingPpmPerHour: market.fundingPpmPerHour, paramsTs: Number(market.paramsTs),
        maxOpenNotionalUsdc: market.maxOpenNotionalUsdc, openNotionalUsdc: market.openNotionalUsdc,
        liveSeries: liveSeriesOf(market), oracle: deps.oracle.get(symbol) ?? null,
      };
    }));
  });

  app.get("/oracle", (c) =>
    respond(c, [...deps.oracle].map(([symbol, o]) => ({
      symbol, at: o.at, result: o.result, source: o.source ?? null, reason: o.result === "pushed" ? null : o.detail,
      detail: o.detail, signature: o.signature ?? null,
      lastPush: o.push ? { at: o.pushAt ?? null, signature: o.pushSignature ?? null, sigmaAtmPpm: o.push.sigmaAtmPpm, skewPutPpm: o.push.skewPutPpm, skewCallPpm: o.push.skewCallPpm, fundingPpmPerHour: o.push.fundingPpmPerHour } : null,
    }))));

  app.get("/series", (c) => {
    const { s, err } = snapshot(c);
    if (!s) return err!;
    const symbolOf = new Map(s.protocol.markets.map((m) => [m.address, marketSymbol(m.market)]));
    return respond(c, s.series.map(({ address, series }) => seriesView(address, series, symbolOf.get(series.market) ?? "?")));
  });

  app.get("/vault", (c) => {
    const { s, err } = snapshot(c);
    if (!s) return err!;
    const v = s.protocol.vault;
    return respond(c, {
      navUsdc: v.navUsdc, navSlot: v.navSlot, pendingPayouts: v.pendingPayouts, stressLossUsdc: v.stressLossUsdc,
      shareMint: v.shareMint, usdc: v.usdc, paused: s.protocol.config.paused,
      liveSeries: s.protocol.config.totalLiveSeries, markets: s.protocol.config.marketCount,
      refusals: deps.store.refusalCounts(),
    });
  });

  app.get("/positions/:owner", (c) => {
    const owner = c.req.param("owner");
    if (!BASE58.test(owner)) return respond(c, { error: "bad_owner" }, 400);
    const snap = deps.getSnapshot();
    const series = new Map(snap?.series.map((x) => [x.address as string, x.series]));
    const symbolOf = new Map(snap?.protocol.markets.map((m) => [m.address as string, marketSymbol(m.market)]));
    return respond(c, deps.store.positions(owner).map((p) => {
      const s = series.get(p.series);
      return {
        ...p,
        side: p.side === Side.Long ? "long" : "short",
        symbol: s ? symbolOf.get(s.market) : undefined,
        expiryTs: s ? Number(s.expiryTs) : undefined,
        status: s ? STATUS[s.status] : undefined,
        strike: s ? strikeAt(s.refPrice, p.strikeIdx, s.spacingBps) : undefined,
      };
    }));
  });

  app.get("/activity", (c) => {
    const t = c.req.query("type");
    if (t !== undefined && !(ACTIVITY_TYPES as readonly string[]).includes(t)) {
      return respond(c, { error: "bad_type", allowed: ACTIVITY_TYPES }, 400);
    }
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    return respond(c, deps.store.activity(t as ActivityType | undefined, limit));
  });

  app.get("/api/meta/:mint", async (c) => {
    const mint = c.req.param("mint");
    const { s, err } = snapshot(c);
    if (!s) return err!;
    const info = (await mintIndex(s)).get(mint);
    if (!info) return respond(c, { error: "unknown_mint" }, 404);
    const strike = strikeAt(info.seriesData.refPrice, info.idx, info.seriesData.spacingBps);
    const long = info.side === Side.Long;
    const expiry = new Date(Number(info.seriesData.expiryTs) * 1000);
    const day = expiry.toISOString().slice(0, 10);
    const kind = KIND[info.seriesData.kind] ?? "daily";
    return respond(c, {
      name: positionName(info.symbol, long, strike, Number(info.seriesData.expiryTs)),
      symbol: positionSymbol(info.symbol),
      description:
        `Unwicked protected ${long ? "long" : "short"} on ${info.symbol}: ${long ? "floor" : "ceiling"} $${fmtUsd(strike)}, ` +
        `${kind} series expiring ${expiry.toISOString().slice(0, 16).replace("T", " ")} UTC. ` +
        `Pays out the move beyond the strike at settlement; the most you can lose is what you paid.`,
      image: `${deps.cfg.metaImageBase}/position-${long ? "floor" : "ceiling"}.svg`,
      external_url: `${(deps.cfg.webOrigin ?? DEFAULT_WEB_ORIGIN).replace(/\/+$/, "")}/trade`,
      attributes: [
        { trait_type: "Market", value: info.symbol },
        { trait_type: "Side", value: long ? "Long (floor)" : "Short (ceiling)" },
        { trait_type: "Strike", value: Number(strike) / FP },
        { trait_type: "Series", value: kind },
        { trait_type: "Expiry", value: day },
      ],
    });
  });

  /**
   * The visitor's bucket, or undefined when it cannot be determined (the demo then refuses).
   * Order: TRUSTED_IP_HEADER verbatim; else with TRUST_PROXY the X-Forwarded-For entry
   * TRUSTED_PROXY_HOPS from the right (proxies append, so the left is client-controlled);
   * else the socket peer.
   */
  const clientIp = (c: Context): string | undefined => {
    const hdr = deps.cfg.trustedIpHeader;
    if (hdr) {
      const v = c.req.header(hdr);
      return v ? normaliseIp(v) : undefined;
    }
    if (deps.cfg.trustProxy) {
      const parts = (c.req.header("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      const v = parts[parts.length - (deps.cfg.trustedProxyHops ?? 1)];
      return v ? normaliseIp(v) : undefined;
    }
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
    const peer = env?.incoming?.socket?.remoteAddress;
    return peer ? normaliseIp(peer) : undefined;
  };
  const noIp = (c: Context) => respond(c, { error: "ClientIpUnknown", message: "cannot determine the client address; demo refused" }, 400);

  const demoFail = (c: Context, e: unknown) => {
    if (e instanceof DemoError) return respond(c, { error: e.code, message: e.message }, e.status);
    // anything unrecognised: a short, sanitised reason, never a raw simulation dump or an RPC URL
    const why = sanitizeError(String((e as Error)?.message ?? "")).split("\n")[0]!.slice(0, 160);
    return respond(c, { error: "demo_failed", message: `the demo trade did not go through${why ? ` (${why})` : ""}; try again in a minute` }, 500);
  };

  const faucetFail = (c: Context, e: unknown) => {
    if (e instanceof FaucetError) return respond(c, { error: e.code, message: e.message, ...e.extra }, e.status);
    return respond(c, { error: "FaucetFailed", message: "the faucet failed; try again shortly" }, 502);
  };

  // GET /faucet: what a claim gives and the caps; POST /faucet {wallet}: claim.
  app.get("/faucet", (c) => respond(c, deps.faucet ? deps.faucet.info() : { enabled: false, disabledReason: deps.faucetOff ?? "off" }));

  app.post("/faucet", async (c) => {
    if (!deps.faucet) return respond(c, { error: "FaucetDisabled", message: deps.faucetOff ?? "the faucet is not enabled" }, 503);
    const body = (await c.req.json().catch(() => null)) as { wallet?: unknown } | null;
    if (!body || typeof body.wallet !== "string") return respond(c, { error: "BadRequest", message: "expected {wallet: string}" }, 400);
    const ip = clientIp(c);
    if (!ip) return respond(c, { error: "ClientIpUnknown", message: "cannot determine the client address; faucet refused" }, 400);
    try {
      return respond(c, await deps.faucet.claim({ wallet: body.wallet.trim(), ip }));
    } catch (e) {
      return faucetFail(c, e);
    }
  });

  app.post("/demo/try", async (c) => {
    if (!deps.demo) return respond(c, { error: "DemoDisabled", message: "demo is not enabled" }, 503);
    const body = (await c.req.json().catch(() => null)) as { market?: unknown; side?: unknown; leverage?: unknown } | null;
    if (!body || typeof body.market !== "string" || (body.side !== "long" && body.side !== "short") || typeof body.leverage !== "number") {
      return respond(c, { error: "BadRequest", message: "expected {market: string, side: 'long'|'short', leverage: number}" }, 400);
    }
    const ip = clientIp(c);
    if (!ip) return noIp(c);
    try {
      return respond(c, await deps.demo.try({ market: body.market.toUpperCase(), side: body.side, leverage: body.leverage, ip }));
    } catch (e) {
      return demoFail(c, e);
    }
  });

  app.post("/demo/try-refused", async (c) => {
    if (!deps.demo) return respond(c, { error: "DemoDisabled", message: "demo is not enabled" }, 503);
    const body = (await c.req.json().catch(() => null)) as { market?: unknown } | null;
    if (!body || typeof body.market !== "string") return respond(c, { error: "BadRequest", message: "expected {market: string}" }, 400);
    const ip = clientIp(c);
    if (!ip) return noIp(c);
    try {
      return respond(c, await deps.demo.tryRefused({ market: body.market.toUpperCase(), ip }));
    } catch (e) {
      return demoFail(c, e);
    }
  });

  return app;
}
