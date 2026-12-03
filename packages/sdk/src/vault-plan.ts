/**
 * Which `update_series` a deposit or withdrawal has to carry.
 *
 * The program wants `slot - vault.nav_min_cache_slot <= mark_fresh_slots` (and every series cache inside
 * `cache_fresh_slots` for refresh_nav itself) in the same transaction as `refresh_nav`. The keeper keeps
 * the caches warm, so normally only a few are close to the edge by the time a transaction lands. The
 * planner picks exactly those, prices them in compute units and gives up with `VaultBusyError` when
 * they do not fit one transaction, instead of building one the cluster would reject.
 *
 * An empty series (no open quantity in any strike slot) is never stale: the program counts it as exactly 0
 * without looking at its cache and leaves it out of `nav_min_cache_slot`, so it never needs an update here.
 */
import type { Address } from "@solana/kit";
import type { Market, Series } from "./accounts.js";
import { liveSeriesOf, seriesIsEmpty } from "./accounts.js";
import {
  ATA_CREATE_CU,
  MAX_TX_CU,
  VAULT_IX_CU,
  refreshNavCu,
  updateSeriesCu,
} from "./cu.js";
import { MAX_STRIKE_SLOTS } from "./math/quote.js";

/** What the planner needs to know about one live series cache. */
export interface SeriesCacheInfo {
  series: Address;
  cacheSlot: bigint;
  /** Used strike slots (0 is cheap to update). */
  usedSlots: number;
  /** No open quantity in any strike slot (`seriesIsEmpty`): never stale. Absent means "has positions". */
  empty?: boolean;
}

export interface VaultFreshness {
  /** The cluster slot the data was read at. */
  currentSlot: bigint;
  caches: SeriesCacheInfo[];
}

/** Cache info for every live series from decoded Series accounts (missing accounts are left out). */
export function cacheInfoOf(accounts: Map<string, Series> | Iterable<[string, Series]>): SeriesCacheInfo[] {
  const out: SeriesCacheInfo[] = [];
  for (const [address, s] of accounts instanceof Map ? accounts.entries() : accounts) {
    out.push({
      series: address as Address,
      cacheSlot: s.cacheSlot,
      usedSlots: s.slots.filter((x) => x.used).length,
      empty: seriesIsEmpty(s),
    });
  }
  return out;
}

export class VaultBusyError extends Error {
  readonly name = "VaultBusyError";
  readonly stale: number;
  constructor(stale: number, detail: string) {
    super(`VaultBusy: caches refreshing, retry in a few seconds (${detail})`);
    this.stale = stale;
  }
}

export const isVaultBusy = (e: unknown): e is VaultBusyError =>
  e instanceof VaultBusyError || (e instanceof Error && e.name === "VaultBusyError");

export interface PlanInput {
  markets: { address: Address; market: Market }[];
  freshSlots: { mark: bigint; cache: bigint };
  fresh: VaultFreshness;
  /** Slots between reading `currentSlot` and the transaction landing (signing, send, confirm). Default 15 (about 6 s). */
  landingSlots?: number;
  /** Whether the transaction also creates an account (adds ATA_CREATE_CU). Default true. */
  createsAccount?: boolean;
  maxCu?: number;
}

export interface UpdatePlan {
  /** Series whose cache needs an update in this transaction, oldest cache first. */
  updates: { market: Address; series: Address; usedSlots: number }[];
  /** Compute-unit limit for the whole transaction. */
  computeUnits: number;
}

/** Slots a cache may age before the landing slot and still pass both checks. */
export const freshWindow = (f: { mark: bigint; cache: bigint }): bigint => (f.mark < f.cache ? f.mark : f.cache);

export function planVaultRefresh(p: PlanInput): UpdatePlan {
  const landing = BigInt(p.landingSlots ?? 15);
  const window = freshWindow(p.freshSlots);
  const info = new Map(p.fresh.caches.map((c) => [c.series, c]));
  const live = p.markets.flatMap((m) => liveSeriesOf(m.market).map((s) => ({ market: m.address, series: s })));
  const updates: UpdatePlan["updates"] = [];
  const ages = new Map<string, bigint>();
  for (const l of live) {
    const c = info.get(l.series);
    // empty: the program ignores its cache, however old
    if (c?.empty) continue;
    // no cache info: assume the worst (stale, all slots used)
    const age = c ? p.fresh.currentSlot + landing - c.cacheSlot : window + 1n;
    if (age <= window) continue;
    ages.set(l.series, age);
    updates.push({ ...l, usedSlots: c ? c.usedSlots : MAX_STRIKE_SLOTS });
  }
  updates.sort((a, b) => Number(ages.get(b.series)! - ages.get(a.series)!));
  const cap = p.maxCu ?? MAX_TX_CU;
  const fixed = refreshNavCu(live.length) + VAULT_IX_CU + (p.createsAccount === false ? 0 : ATA_CREATE_CU);
  const total = fixed + updates.reduce((a, u) => a + updateSeriesCu(u.usedSlots), 0);
  if (total > cap) {
    throw new VaultBusyError(updates.length, `${updates.length} stale series need ${total} CU, limit ${cap}`);
  }
  return { updates, computeUnits: Math.min(cap, total) };
}

/** Group update_series work into transactions of at most `maxCu` and `maxPerTx` instructions, most expensive first. */
export function packUpdateBatches<T extends { usedSlots: number }>(items: T[], maxCu = 1_000_000, maxPerTx = 4): T[][] {
  const sorted = [...items].sort((a, b) => b.usedSlots - a.usedSlots);
  const batches: { cu: number; items: T[] }[] = [];
  for (const it of sorted) {
    const cu = updateSeriesCu(it.usedSlots);
    const b = batches.find((x) => x.items.length < maxPerTx && x.cu + cu <= maxCu);
    if (b) {
      b.items.push(it);
      b.cu += cu;
    } else batches.push({ cu, items: [it] });
  }
  return batches.map((b) => b.items);
}
