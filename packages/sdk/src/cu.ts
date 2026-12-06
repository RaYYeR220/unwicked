/**
 * Compute-unit numbers for the program built with opt-level "z", and the limits the transaction
 * builders and the keeper request. `MEASURED_CU` are observed values (the worst case seen); every
 * budget below keeps at least 30% headroom over them.
 *
 * The same limits serve devnet. Its build (SBPF v3, no Phoenix) measures 3% to 10% below the same
 * source built as v0, and every devnet transaction stays well under these limits (the table in
 * `compute_units_by_instruction`, programs/unwicked/tests/devnet.rs).
 */
import { MAX_STRIKE_SLOTS } from "./math/quote.js";

export const MAX_TX_CU = 1_400_000;

export const MEASURED_CU = {
  buy: 134_000,
  close: 110_000,
  /** hedge with 4 live series */
  hedge: 137_000,
  /** update_series with 16 used strike slots (666k to 711k, about 40k to 44k per used slot) */
  updateSeries16: 711_000,
  updateSeriesPerSlot: 44_000,
  /** update_series with 1 used strike slot, devnet build (SBPF v3) */
  updateSeries1: 56_680,
  /** refresh_nav at the launch layout (10 markets, 3 trader accounts) with no live series */
  refreshNav0: 131_000,
  /** refresh_nav at 24 live series, each holding a position in its last strike slot (the emptiness check reads all 16) */
  refreshNav24: 189_000,
  /** finalize_settlement with 16 samples */
  finalize16: 67_000,
} as const;

/** Headroom factor every budget must clear. */
export const CU_HEADROOM = 1.3;

/**
 * update_series: a fixed part plus 58k per used strike slot (44k measured x 1.3), capped at the tx maximum.
 * The fixed part is 30k: a series with one used slot measured 56,680 on the devnet build (SBPF v3), which
 * left 78,000 only 27% over; 88,000 leaves 55%.
 */
export const UPDATE_SERIES_BASE_CU = 30_000;
export const UPDATE_SERIES_PER_SLOT_CU = 58_000;

/** Limit to request for one update_series whose series has `usedSlots` used strike slots. */
export function updateSeriesCu(usedSlots: number): number {
  const n = Math.max(0, Math.min(MAX_STRIKE_SLOTS, Math.floor(usedSlots)));
  return Math.min(MAX_TX_CU, UPDATE_SERIES_BASE_CU + UPDATE_SERIES_PER_SLOT_CU * n);
}

/** refresh_nav over `liveSeries` live series: 175k with none (131k measured x 1.3 = 170k), 259k at 24 (189k x 1.3 = 246k). */
export function refreshNavCu(liveSeries: number): number {
  return 175_000 + 3_500 * Math.max(0, liveSeries);
}

/** deposit / withdraw instruction proper (token CPIs, share mint) and an idempotent ATA create. */
export const VAULT_IX_CU = 120_000;
export const ATA_CREATE_CU = 40_000;

/** Fixed per-instruction limits the builders default to. Each is at least 1.3x its measured value. */
export const BUDGET_CU = {
  trade: 400_000,
  hedge: 1_000_000,
  syncHedge: 1_000_000,
  collateral: 1_400_000,
  record: 400_000,
  finalize: 400_000,
  refreshNav: MAX_TX_CU,
} as const;
