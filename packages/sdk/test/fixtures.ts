import type { Address } from "@solana/kit";
import { getAddressDecoder } from "@solana/kit";
import type { Market, Series, StrikeSlot, Config, Vault } from "../src/accounts.js";

const dec = getAddressDecoder();
export const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 7;
  return dec.decode(b);
};
export const ZERO = "11111111111111111111111111111111" as Address;

export const usd = (n: number | bigint) => BigInt(n) * 1_000_000n; // micro-USDC
export const px = (n: number | bigint) => BigInt(n) * 1_000_000_000_000n; // FP

export function makeMarket(over: Partial<Market> = {}): Market {
  return {
    symbol: new TextEncoder().encode("BTC-PERP").slice(0, 16),
    phoenixMarket: addr(1),
    assetIndex: 0,
    tickSize: 1n,
    baseLotsDecimals: 4,
    isolatedSub: 0,
    hedgeBandUsdc: 0n,
    maxHedgeStepLots: 0n,
    slippageBps: 50,
    hedgeBaseLots: 0n,
    hedgeSlot: 0n,
    maxLev: 20,
    spacingBps: 50,
    gapBps: 1000,
    maxOpenNotionalUsdc: usd(1_000_000),
    openNotionalUsdc: 0n,
    vol: { sigmaAtmPpm: 650_000n, skewPutPpm: 300_000n, skewCallPpm: 100_000n },
    sigmaMinPpm: 100_000n,
    sigmaMaxPpm: 3_000_000n,
    spreadBps: 2000,
    minFeeBps: 5,
    fundingPpmPerHour: 10n,
    paramsTs: 1_000_000n,
    liveSeries: [ZERO, ZERO, ZERO, ZERO],
    bump: 255,
    lastOrderSlot: 0n,
    ...over,
  };
}

export const emptySlot = (): StrikeSlot => ({ idx: 0, used: false, longQty: 0n, shortQty: 0n });

export function makeSeries(over: Partial<Series> = {}, used: { idx: number; long?: bigint; short?: bigint }[] = []): Series {
  const slots = Array.from({ length: 16 }, (_, i) => {
    const u = used[i];
    return u ? { idx: u.idx, used: true, longQty: u.long ?? 100_000_000n, shortQty: u.short ?? 0n } : emptySlot();
  });
  return {
    market: addr(2),
    expiryTs: 1_000_000n + 86_400n,
    kind: 0,
    label: new Uint8Array(24),
    eventTs: 0n,
    eventVarPpm: 0n,
    refPrice: px(100),
    saleCutoffSecs: 600n,
    status: 0,
    slots,
    netDeltaFp: 0n,
    liabilityUsdc: 0n,
    stressUpUsdc: 0n,
    stressDownUsdc: 0n,
    cacheSlot: 0n,
    samplesSum: 0n,
    sampleCount: 0,
    lastSampleTs: 0n,
    settlePrice: 0n,
    spacingBps: 50,
    bump: 254,
    lastSampleBucket: 0n,
    lastSampleMarkSlot: 0n,
    ...over,
  };
}

export const NOW = 1_000_000n + 100n;

export function makeConfig(over: Partial<Config> = {}): Config {
  return {
    admin: addr(10), riskAuthority: addr(11), keeper: addr(12), usdcMint: addr(13), paused: false,
    markFreshSlots: 50n, cacheFreshSlots: 150n, navFreshSlots: 150n, paramsStaleSecs: 10_800n, stressCapBps: 3000,
    markets: [addr(2), ...Array.from({ length: 11 }, () => ZERO)], marketCount: 1, totalLiveSeries: 1, bump: 255,
    hedgeBooks: Array.from({ length: 12 }, () => ZERO), hedgeSubs: Array.from({ length: 12 }, () => 0),
    ...over,
  };
}
export function makeVault(over: Partial<Vault> = {}): Vault {
  return {
    usdc: addr(20), shareMint: addr(21), navUsdc: 0n, navSlot: 0n, navMinCacheSlot: 0n, pendingPayouts: 0n,
    stressLossUsdc: 0n, hedgerBump: 255, bump: 255, pendingPhoenixWithdrawUsdc: 0n, ...over,
  };
}

// ---- generic IDL-driven Borsh encoder: builds account bytes independent of the SDK decoders
import idl from "../src/idl/unwicked.devnet.json" with { type: "json" };

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } } | { vec: IdlType };
const typeDefs = Object.fromEntries((idl.types as any[]).map((t) => [t.name, t]));

function enc(t: IdlType, v: any, out: number[]): void {
  if (typeof t === "string") {
    const sz: Record<string, number> = { u8: 1, i8: 1, bool: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16, pubkey: 32 };
    if (t === "pubkey") { out.push(...new Uint8Array(v)); return; }
    if (t === "bool") { out.push(v ? 1 : 0); return; }
    const n = sz[t]!;
    let x = BigInt(v);
    if (x < 0n) x += 1n << BigInt(8 * n);
    for (let i = 0; i < n; i++) { out.push(Number(x & 0xffn)); x >>= 8n; }
    return;
  }
  if ("array" in t) { const [et, len] = t.array; if (v.length !== len) throw new Error("array len"); for (const e of v) enc(et, e, out); return; }
  if ("vec" in t) {
    for (let i = 0; i < 4; i++) out.push((v.length >> (8 * i)) & 0xff);
    for (const e of v) enc(t.vec, e, out);
    return;
  }
  if ("defined" in t) {
    const def = typeDefs[t.defined.name];
    for (const f of def.type.fields) enc(f.type, v[f.name], out);
    return;
  }
  throw new Error("unsupported type " + JSON.stringify(t));
}

export function encodeAccount(name: string, value: Record<string, any>): Uint8Array {
  const acc = (idl.accounts as any[]).find((a) => a.name === name);
  const out: number[] = [...acc.discriminator];
  for (const f of typeDefs[name].type.fields) enc(f.type, value[f.name], out);
  return Uint8Array.from(out);
}
