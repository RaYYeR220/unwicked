/** Keeper JSON -> the SDK's account types, so the quote engine runs on what the keeper serves. */
import { address, type Address } from "@solana/kit";
import { MAX_LIVE_SERIES, MAX_STRIKE_SLOTS, type Market, type Series, symbolBytes } from "@unwicked/sdk";
import type { KMarket, KSeries } from "./keeper";

const ZERO = "11111111111111111111111111111111" as Address;
const KIND = { daily: 0, weekly: 1, event: 2 } as const;
const STATUS = { open: 0, settling: 1, settled: 2 } as const;

export function toMarket(k: KMarket): Market {
  const live = k.liveSeries.map((a) => address(a));
  return {
    symbol: symbolBytes(k.symbol),
    phoenixMarket: ZERO,
    assetIndex: 0,
    tickSize: 0n,
    baseLotsDecimals: 0,
    isolatedSub: 0,
    hedgeBandUsdc: 0n,
    maxHedgeStepLots: 0n,
    slippageBps: 0,
    hedgeBaseLots: 0n,
    hedgeSlot: 0n,
    maxLev: k.maxLev,
    spacingBps: k.spacingBps,
    gapBps: 0,
    maxOpenNotionalUsdc: BigInt(k.maxOpenNotionalUsdc),
    openNotionalUsdc: BigInt(k.openNotionalUsdc),
    vol: {
      sigmaAtmPpm: BigInt(k.vol.sigmaAtmPpm),
      skewPutPpm: BigInt(k.vol.skewPutPpm),
      skewCallPpm: BigInt(k.vol.skewCallPpm),
    },
    sigmaMinPpm: BigInt(k.sigmaMinPpm),
    sigmaMaxPpm: BigInt(k.sigmaMaxPpm),
    spreadBps: k.spreadBps,
    minFeeBps: k.minFeeBps,
    fundingPpmPerHour: BigInt(k.fundingPpmPerHour),
    paramsTs: BigInt(k.paramsTs),
    liveSeries: [...live, ...Array<Address>(Math.max(0, MAX_LIVE_SERIES - live.length)).fill(ZERO)],
    bump: 0,
    lastOrderSlot: 0n,
  };
}

export function toSeries(k: KSeries): Series {
  const used = k.usedSlots.map((s) => ({ idx: s.idx, used: true, longQty: BigInt(s.longQty), shortQty: BigInt(s.shortQty) }));
  const empty = Array.from({ length: Math.max(0, MAX_STRIKE_SLOTS - used.length) }, () => ({
    idx: 0,
    used: false,
    longQty: 0n,
    shortQty: 0n,
  }));
  const label = new Uint8Array(24);
  label.set(new TextEncoder().encode(k.label).slice(0, 24));
  return {
    market: address(k.market),
    expiryTs: BigInt(k.expiryTs),
    kind: KIND[k.kind] ?? 0,
    label,
    eventTs: BigInt(k.eventTs),
    eventVarPpm: BigInt(k.eventVarPpm),
    refPrice: BigInt(k.refPrice),
    saleCutoffSecs: BigInt(k.saleCutoffSecs),
    status: STATUS[k.status] ?? 0,
    slots: [...used, ...empty],
    netDeltaFp: BigInt(k.netDeltaFp),
    liabilityUsdc: BigInt(k.liabilityUsdc),
    stressUpUsdc: BigInt(k.stressUpUsdc),
    stressDownUsdc: BigInt(k.stressDownUsdc),
    cacheSlot: BigInt(k.cacheSlot),
    samplesSum: 0n,
    sampleCount: 0,
    lastSampleTs: 0n,
    settlePrice: 0n,
    spacingBps: k.spacingBps,
    bump: 0,
    lastSampleBucket: 0n,
    lastSampleMarkSlot: 0n,
  };
}

/** Phoenix REST price (a decimal number) to the program's FP (1e12), exactly as the keeper converts it. */
export const fpFromUsd = (price: number): bigint => BigInt(Math.round(price * 1e9)) * 1_000n;
