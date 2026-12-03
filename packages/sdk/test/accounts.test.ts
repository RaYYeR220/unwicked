import { describe, expect, it } from "vitest";
import { getAddressEncoder, type Address } from "@solana/kit";
import {
  CONFIG_SIZE, MARKET_SIZE, SERIES_SIZE, VAULT_SIZE, decodeConfig, decodeMarket, decodeSeries, decodeVault,
  liveSeriesOf, marketSymbol, registeredMarkets,
} from "../src/accounts.js";
import { ZERO, addr, encodeAccount } from "./fixtures.js";

const enc = getAddressEncoder();
const pk = (a: Address) => new Uint8Array(enc.encode(a));
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());

describe("decoder round-trips against IDL-layout bytes", () => {
  it("Config", () => {
    const markets = [addr(2), addr(3), ...Array.from({ length: 10 }, () => ZERO)];
    const bytes = encodeAccount("Config", {
      admin: pk(addr(10)), risk_authority: pk(addr(11)), keeper: pk(addr(12)), usdc_mint: pk(addr(13)), paused: true,
      mark_fresh_slots: 50, cache_fresh_slots: 150, nav_fresh_slots: 151, params_stale_secs: 10_800, stress_cap_bps: 3000,
      markets: markets.map(pk), market_count: 2, total_live_series: 5, bump: 253,
      hedge_books: [addr(30), addr(31), ...Array.from({ length: 10 }, () => ZERO)].map(pk),
      hedge_subs: [0, 3, ...Array.from({ length: 10 }, () => 0)].map((x, i) => (i === 11 ? 255 : x)),
    });
    expect(bytes.length).toBe(CONFIG_SIZE);
    const c = decodeConfig(bytes);
    expect(c).toMatchObject({
      admin: addr(10), riskAuthority: addr(11), keeper: addr(12), usdcMint: addr(13), paused: true, markFreshSlots: 50n,
      cacheFreshSlots: 150n, navFreshSlots: 151n, paramsStaleSecs: 10_800n, stressCapBps: 3000, marketCount: 2, totalLiveSeries: 5, bump: 253,
    });
    expect(c.hedgeBooks.slice(0, 3)).toEqual([addr(30), addr(31), ZERO]);
    expect(c.hedgeSubs).toEqual([0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255]);
    expect(c.hedgeBooks).toHaveLength(12);
    // the new tail starts right after the old layout: 396 bytes
    expect(CONFIG_SIZE - (8 + 32 * 4 + 1 + 8 * 4 + 2 + 32 * 12 + 1 + 2 + 1)).toBe(396);
    expect(registeredMarkets(c)).toEqual([addr(2), addr(3)]);
  });

  it("Vault", () => {
    const bytes = encodeAccount("Vault", {
      usdc: pk(addr(20)), share_mint: pk(addr(21)), nav_usdc: 5_000_000, nav_slot: 777, nav_min_cache_slot: 770,
      pending_payouts: 12, stress_loss_usdc: 99, hedger_bump: 254, bump: 255, pending_phoenix_withdraw_usdc: 2n ** 64n - 1n,
    });
    expect(bytes.length).toBe(VAULT_SIZE);
    expect(decodeVault(bytes)).toEqual({
      usdc: addr(20), shareMint: addr(21), navUsdc: 5_000_000n, navSlot: 777n, navMinCacheSlot: 770n, pendingPayouts: 12n,
      stressLossUsdc: 99n, hedgerBump: 254, bump: 255, pendingPhoenixWithdrawUsdc: 2n ** 64n - 1n,
    });
  });

  it("Market", () => {
    const symbol = new Uint8Array(16);
    symbol.set(new TextEncoder().encode("SOL-PERP"));
    const v = {
      symbol, phoenix_market: pk(addr(1)), asset_index: 4_000_000_001, tick_size: 2n ** 63n, base_lots_decimals: 3, isolated_sub: 2,
      hedge_band_usdc: 1000, max_hedge_step_lots: 55, slippage_bps: 60, hedge_base_lots: -123456, hedge_slot: 999, max_lev: 25,
      spacing_bps: 75, gap_bps: 1500, max_open_notional_usdc: 2n ** 64n - 1n, open_notional_usdc: 42,
      vol: { sigma_atm_ppm: 650_000, skew_put_ppm: 300_000, skew_call_ppm: 100_000 }, sigma_min_ppm: 1, sigma_max_ppm: 9,
      spread_bps: 2000, min_fee_bps: 5, funding_ppm_per_hour: 10, params_ts: -5,
      live_series: [pk(addr(5)), pk(ZERO), pk(addr(6)), pk(ZERO)], bump: 250, last_order_slot: 2n ** 64n - 2n,
    };
    const bytes = encodeAccount("Market", v);
    expect(bytes.length).toBe(MARKET_SIZE);
    const m = decodeMarket(bytes);
    expect(marketSymbol(m)).toBe("SOL-PERP");
    expect(m).toMatchObject({
      phoenixMarket: addr(1), assetIndex: 4_000_000_001, tickSize: 2n ** 63n, baseLotsDecimals: 3, isolatedSub: 2, hedgeBandUsdc: 1000n,
      maxHedgeStepLots: 55n, slippageBps: 60, hedgeBaseLots: -123456n, hedgeSlot: 999n, maxLev: 25, spacingBps: 75, gapBps: 1500,
      maxOpenNotionalUsdc: 2n ** 64n - 1n, openNotionalUsdc: 42n, sigmaMinPpm: 1n, sigmaMaxPpm: 9n, spreadBps: 2000, minFeeBps: 5,
      fundingPpmPerHour: 10n, paramsTs: -5n, bump: 250, lastOrderSlot: 2n ** 64n - 2n,
      vol: { sigmaAtmPpm: 650_000n, skewPutPpm: 300_000n, skewCallPpm: 100_000n },
    });
    expect(liveSeriesOf(m)).toEqual([addr(5), addr(6)]);
  });

  it("Series with StrikeSlots", () => {
    const slots = Array.from({ length: 16 }, (_, i) => ({ idx: i - 200, used: i % 2 === 0, long_qty: 2n ** 64n - 1n - BigInt(i), short_qty: BigInt(i) }));
    const label = new Uint8Array(24);
    label.set(new TextEncoder().encode("FOMC"));
    const v = {
      market: pk(addr(2)), expiry_ts: 1_800_000_000, kind: 2, label, event_ts: -7, event_var_ppm: 2n ** 64n - 1n, ref_price: 2n ** 128n - 1n,
      sale_cutoff_secs: 1800, status: 1, slots, net_delta_fp: -(2n ** 127n), liability_usdc: 1, stress_up_usdc: 2, stress_down_usdc: 3,
      cache_slot: 4, samples_sum: 2n ** 128n - 1n, sample_count: 255, last_sample_ts: 8, settle_price: 9, spacing_bps: 65535, bump: 1,
      last_sample_bucket: 2n ** 64n - 1n, last_sample_mark_slot: 2n ** 64n - 3n,
    };
    const bytes = encodeAccount("Series", v);
    expect(bytes.length).toBe(SERIES_SIZE);
    // offsets pinned in state/series.rs for the cache view
    const dv = new DataView(bytes.buffer);
    expect(dv.getBigUint64(434, true)).toBe(1n);
    expect(dv.getBigUint64(458, true)).toBe(4n);
    const s = decodeSeries(bytes);
    expect(s).toMatchObject({
      market: addr(2), expiryTs: 1_800_000_000n, kind: 2, eventTs: -7n, eventVarPpm: 2n ** 64n - 1n, refPrice: 2n ** 128n - 1n,
      saleCutoffSecs: 1800n, status: 1, netDeltaFp: -(2n ** 127n), liabilityUsdc: 1n, stressUpUsdc: 2n, stressDownUsdc: 3n, cacheSlot: 4n,
      samplesSum: 2n ** 128n - 1n, sampleCount: 255, lastSampleTs: 8n, settlePrice: 9n, spacingBps: 65535, bump: 1,
      lastSampleBucket: 2n ** 64n - 1n, lastSampleMarkSlot: 2n ** 64n - 3n,
    });
    expect(bytes.length).toBe(8 + 518);
    // the two new fields sit after `bump`, the cache offsets stay put
    expect(dv.getBigUint64(bytes.length - 16, true)).toBe(2n ** 64n - 1n);
    expect(s.slots).toHaveLength(16);
    expect(s.slots[15]).toEqual({ idx: -185, used: false, longQty: 2n ** 64n - 16n, shortQty: 15n });
    expect(s.slots[0]).toEqual({ idx: -200, used: true, longQty: 2n ** 64n - 1n, shortQty: 0n });
    expect(snake("stressUpUsdc")).toBe("stress_up_usdc");
  });

  it("rejects the wrong account type and short data", () => {
    const vault = encodeAccount("Vault", {
      usdc: pk(addr(20)), share_mint: pk(addr(21)), nav_usdc: 0, nav_slot: 0, nav_min_cache_slot: 0, pending_payouts: 0,
      stress_loss_usdc: 0, hedger_bump: 0, bump: 0, pending_phoenix_withdraw_usdc: 0,
    });
    expect(() => decodeConfig(vault)).toThrow(/discriminator|too short/);
    expect(() => decodeVault(vault.slice(0, 20))).toThrow(/too short/);
  });
});
