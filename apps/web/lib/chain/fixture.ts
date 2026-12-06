/** Chain reads answered from the preview world (fixture mode): nothing leaves the browser. */
import type { Blockhash } from "@solana/kit";
import { type Market, type Series, allLiveSeries, cacheInfoOf, lookupTableAddresses } from "@unwicked/sdk";
import { PREVIEW_OWNER, devnetSlotAt, fakeAddress, findSeries, mirrorAt, protocolOf, slotAt, world } from "../fixture/world";
import { type ChainSource, type Fill, positionKey } from "./types";

const nowSecs = () => Math.floor(Date.now() / 1000);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Preview only: a test (or a curious visitor) can stall the relay with localStorage "unwicked.fixture.relay" = "stalled". */
const stalledRelay = () => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("unwicked.fixture.relay") === "stalled";
  } catch {
    return false;
  }
};

export const fixtureChain: ChainSource = {
  preview: true,

  async buyContext() {
    const w = await world(nowSecs());
    return {
      usdcMint: w.config.usdcMint,
      phoenix: { globalConfig: w.phoenix.globalConfig, perpAssetMap: w.phoenix.perpAssetMap },
      paused: w.config.paused,
      paramsStaleSecs: w.config.paramsStaleSecs,
    };
  },

  async positionMintExists(series, strikeIdx) {
    const w = await world(nowSecs());
    const s = findSeries(w, series);
    return !!s?.series.slots.some((x) => x.used && x.idx === strikeIdx);
  },

  async seriesAccounts(addrs) {
    const w = await world(nowSecs());
    const out = new Map<string, Series>();
    for (const a of addrs) {
      const s = findSeries(w, a);
      if (s) out.set(a, s.series);
    }
    return out;
  },

  async marketAccounts(addrs) {
    const w = await world(nowSecs());
    const out = new Map<string, Market>();
    for (const m of w.markets) if (addrs.includes(m.address)) out.set(m.address, m.market);
    return out;
  },

  async positionBalances(owner) {
    const w = await world(nowSecs());
    const out = new Map<string, bigint>();
    if (owner !== PREVIEW_OWNER) return out;
    for (const p of w.positions) out.set(p.mint, p.qty);
    return out;
  },

  async fills(owner) {
    const w = await world(nowSecs());
    const out = new Map<string, Fill>();
    if (owner !== PREVIEW_OWNER) return out;
    for (const p of w.positions) {
      out.set(positionKey(p.series, p.strikeIdx, p.side), {
        costUsdc: p.fill.costUsdc,
        entryMark: p.fill.entryMark,
        openedAt: p.fill.openedAt,
        signature: p.fill.signature,
      });
    }
    return out;
  },

  async vaultHolder(_shareMint, owner) {
    const w = await world(nowSecs());
    const mine = owner === PREVIEW_OWNER;
    return { shareSupply: w.shareSupply, shareDecimals: 6, shares: mine ? w.previewShares : 0n, usdc: mine ? w.previewUsdc : 0n };
  },

  async protocol() {
    const now = nowSecs();
    return protocolOf(await world(now), now);
  },

  async markFreshSlots() {
    return (await world(nowSecs())).config.markFreshSlots;
  },

  async markMirror() {
    const now = nowSecs();
    const w = await world(now);
    return { mirror: mirrorAt(w, now, stalledRelay()), slot: BigInt(devnetSlotAt(now)), markFreshSlots: w.config.markFreshSlots };
  },

  async vaultFreshness(protocol) {
    const now = nowSecs();
    const w = await world(now);
    const accounts = new Map<string, Series>();
    for (const l of allLiveSeries(protocol.markets)) {
      const s = findSeries(w, l.series);
      if (s) accounts.set(l.series, s.series);
    }
    return { currentSlot: BigInt(slotAt(now)), caches: cacheInfoOf(accounts) };
  },

  async lookupTables() {
    const now = nowSecs();
    const p = protocolOf(await world(now), now);
    return { [fakeAddress("lookup-table")]: await lookupTableAddresses(p) };
  },

  async accountExists() {
    // the preview wallet already holds vault shares and USDC
    return true;
  },

  async latestBlockhash() {
    return { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi" as Blockhash, lastValidBlockHeight: 0n };
  },

  async simulate() {
    await pause(150);
    return { err: null, logs: [] };
  },

  async confirm() {
    await pause(500);
    return { err: null };
  },
};
