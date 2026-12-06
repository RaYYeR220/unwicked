/**
 * Devnet facts and the pure parts of the devnet relay: which Phoenix mainnet marks may be posted into the
 * program's MarkMirror, and what a devnet launch looks like (sizes, key files, cluster identity).
 * No network, no chain: `init-devnet.ts` and `verify-onchain.ts --cluster devnet` do the I/O.
 */
import { dirname, join } from "node:path";
import type { Address } from "@solana/kit";
import {
  CACHE_FRESH_SLOTS,
  GENESIS_HASH,
  MAINNET_MARK_MAX_AGE_SLOTS,
  MIRROR_MAX_STEP_BPS,
  type MarkPost,
  type MirrorEntry,
  type Network,
  networkOfGenesisHash,
  mirrorSymbol,
} from "@unwicked/sdk";
import { DEFAULT_KEEPER_KEYPAIR, KEY_DIR } from "./constants.ts";
import { DEFAULTS, LAUNCH_MARKETS, type LaunchMarket } from "./markets.ts";
import type { MapMarkEntry } from "./perp-map.ts";

export const DEVNET_RPC = "https://api.devnet.solana.com";
/** Read-only source of the marks. Nothing is ever sent to it. */
export const MAINNET_READ_RPC = "https://api.mainnet-beta.solana.com";

export const FAUCET_KEYPAIR = join(KEY_DIR, "faucet.json");
export const TEST_MINT_KEYPAIR = join(KEY_DIR, "test-usdc-mint.json");
export const KEEPER_KEYPAIR = DEFAULT_KEEPER_KEYPAIR;
export const RISK_KEYPAIR = join(dirname(DEFAULT_KEEPER_KEYPAIR), "risk-authority.json");

/** Test USDC is a classic SPL Token mint with 6 decimals (N6). */
export const TEST_USDC_DECIMALS = 6;
/** N9 sizing. */
export const DEVNET_SEED_USDC = 100_000_000_000n; // 100,000 test USDC
export const DEVNET_DEMO_USDC = 1_000_000_000n; // 1,000 test USDC
export const DEVNET_DEMO_SOL = 100_000_000n; // 0.1 devnet SOL for fees
export const DEVNET_MAX_OPEN_NOTIONAL_USD = 50_000;

/** The launch table with the devnet notional cap (market set, leverage caps, strike grid, sigma bounds unchanged). */
export const DEVNET_MARKETS: readonly LaunchMarket[] = LAUNCH_MARKETS.map((r) => ({ ...r, maxOpenNotionalUsd: DEVNET_MAX_OPEN_NOTIONAL_USD }));

/**
 * The mirror's step bound only holds while a mark old enough to be re-anchored freely is already too old
 * to sell against: `mark_fresh_slots` must not exceed the mirror's step window.
 */
export function configProblems(d: { markFreshSlots: bigint } = DEFAULTS): string[] {
  const p: string[] = [];
  if (d.markFreshSlots > BigInt(CACHE_FRESH_SLOTS)) p.push(`mark_fresh_slots ${d.markFreshSlots} exceeds the mirror's step window of ${CACHE_FRESH_SLOTS} slots`);
  return p;
}

/** Reasons the connected cluster is not the one this run targets (the url never decides: the genesis hash does). */
export function clusterProblems(genesisHash: string, want: Network): string[] {
  const got = networkOfGenesisHash(genesisHash);
  if (got === want) return [];
  return [`the rpc is ${got ?? `an unknown cluster (genesis ${genesisHash})`}, expected ${want} (genesis ${GENESIS_HASH[want]})`];
}

// ------------------------------------------------------------------ relay selection

export interface PostableInput {
  /** Launch symbols in the order they are posted. */
  symbols: readonly string[];
  /** Phoenix mainnet PerpAssetMap entries by symbol, as read now. */
  entries: ReadonlyMap<string, MapMarkEntry>;
  /** Current mainnet slot (the clock the mark's age is judged on). */
  mainnetSlot: bigint;
  /** Current devnet slot. */
  devnetSlot: bigint;
  /** The mirror's entries now (empty before the first post). */
  mirror: readonly MirrorEntry[];
  maxAgeSlots?: bigint;
}

export interface Skipped {
  symbol: string;
  reason: string;
}

export interface Postable {
  posts: { symbol: string; post: MarkPost; ageSlots: bigint }[];
  skipped: Skipped[];
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Entries `post_marks` would accept right now. An entry is left out, never posted stale or half-valid, when:
 * it is missing from the map; its mark is 0; its mainnet slot is older than `MAINNET_MARK_MAX_AGE_SLOTS`
 * (devnet freshness then lapses and sales halt, fail closed); the mark has not advanced past the mirror's
 * source slot; the mirror entry was already written in this devnet slot; the move from a mark posted within
 * `CACHE_FRESH_SLOTS` is over the 10% step bound; or a static field differs from the mirror's (immutable).
 * Leaving one out matters because the program reverts the WHOLE call when one entry is refused.
 */
export function selectPostable(i: PostableInput): Postable {
  const maxAge = i.maxAgeSlots ?? BigInt(MAINNET_MARK_MAX_AGE_SLOTS);
  const out: Postable = { posts: [], skipped: [] };
  const skip = (symbol: string, reason: string) => out.skipped.push({ symbol, reason });
  for (const symbol of i.symbols) {
    const e = i.entries.get(symbol);
    if (!e) {
      skip(symbol, "not in Phoenix's PerpAssetMap");
      continue;
    }
    if (e.markTicks === 0n) {
      skip(symbol, "mainnet mark is 0");
      continue;
    }
    const age = i.mainnetSlot - e.markSlot;
    if (age > maxAge) {
      skip(symbol, `mainnet mark is ${age} slots old (limit ${maxAge}); not posted, devnet sales for it halt`);
      continue;
    }
    const cur = i.mirror.find((m) => m.assetIndex === e.slot);
    if (cur) {
      if (cur.marketAccount !== e.marketAccount || cur.tickSize !== e.tickSize || cur.assetId !== e.assetId || cur.baseLotDecimals !== e.baseLotDecimals || !sameBytes(cur.symbol, e.symbolBytes)) {
        skip(symbol, "static fields differ from the mirror's (immutable there); needs a program decision");
        continue;
      }
      if (e.markSlot <= cur.sourceSlot) {
        skip(symbol, `mainnet mark slot ${e.markSlot} has not advanced past the mirror's ${cur.sourceSlot}`);
        continue;
      }
      if (cur.postedSlot >= i.devnetSlot) {
        skip(symbol, "the mirror entry was already written in this devnet slot");
        continue;
      }
      if (i.devnetSlot - cur.postedSlot <= BigInt(CACHE_FRESH_SLOTS)) {
        const diff = e.markTicks > cur.markTicks ? e.markTicks - cur.markTicks : cur.markTicks - e.markTicks;
        if (diff * 10_000n > cur.markTicks * BigInt(MIRROR_MAX_STEP_BPS)) {
          skip(symbol, `mark moved ${cur.markTicks} -> ${e.markTicks} ticks, past the ${MIRROR_MAX_STEP_BPS / 100}% step bound`);
          continue;
        }
      }
    }
    out.posts.push({
      symbol,
      ageSlots: age,
      post: { assetIndex: e.slot, symbol: e.symbolBytes, marketAccount: e.marketAccount as Address, tickSize: e.tickSize, assetId: e.assetId, baseLotDecimals: e.baseLotDecimals, markTicks: e.markTicks, sourceSlot: e.markSlot },
    });
  }
  return out;
}

/** The only builder skip that is not a failure: the calendar has no series to create right now. Anything else means the step could not be built. */
export const isBenignSkip = (reason: string): boolean => /nothing to create/.test(reason);

/** A mirror entry's symbol, or undefined. */
export const mirrorBySymbol = (mirror: readonly MirrorEntry[], symbol: string): MirrorEntry | undefined => mirror.find((e) => mirrorSymbol(e) === symbol);

