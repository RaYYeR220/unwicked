/**
 * The backtest figures on the landing, read at build time from backtest/results/*.json: the same files
 * scripts/render-numbers.ts renders the README's numbers block from (and by_market.json, which CLAIMS.md
 * cites for mean PnL), under the same rule (a missing key throws, so the build fails instead of printing a
 * stale or empty figure).
 *
 * Import it from server components only: it bundles the JSON files, and `server-only` makes a client import a build error.
 */
import "server-only";
import byMarketJson from "../../../../backtest/results/by_market.json";
import headlineJson from "../../../../backtest/results/headline.json";
import underwriterJson from "../../../../backtest/results/underwriter.json";
import { fmtPct } from "../format";

const headline: unknown = headlineJson;
const underwriter: unknown = underwriterJson;
const byMarket: unknown = byMarketJson;

function dig(obj: unknown, path: readonly string[], label: string): unknown {
  let cur = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== "object" || !(k in cur)) throw new Error(`${label}: missing key ${path.join(".")}`);
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function num(obj: unknown, path: readonly string[], label: string): number {
  const v = dig(obj, path, label);
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}: ${path.join(".")} is not a number`);
  return v;
}

function str(obj: unknown, path: readonly string[], label: string): string {
  const v = dig(obj, path, label);
  if (typeof v !== "string" || !v) throw new Error(`${label}: ${path.join(".")} is not a string`);
  return v;
}

const metrics = new Map<string, number>();
const list = dig(headline, ["metrics"], "headline.json");
if (!Array.isArray(list)) throw new Error("headline.json: metrics is not a list");
for (const m of list as { id?: unknown; value?: unknown; definition?: unknown }[]) {
  if (typeof m.id === "string" && typeof m.value === "number" && Number.isFinite(m.value) && m.definition) metrics.set(m.id, m.value);
}

/** One headline metric, pooled crypto (BTC, ETH, SOL), by its id; throws if absent. */
export interface Metric {
  id: string;
  value: number;
}
export function metric(id: string): Metric {
  const value = metrics.get(id);
  if (value === undefined) throw new Error(`headline.json: missing metric ${id}`);
  return { id, value };
}

const POOL = "crypto_pooled";
export const perpLiquidated = (lev: number) => metric(`${POOL}.L${lev}_long.perp.liq_rate_pct`);
export const closedAboveLiq = (lev: number) => metric(`${POOL}.L${lev}_long.perp.liq_then_close_beyond_liq_price_in_favour_pct`);
export const weeklyFee = (lev: number, side: "long" | "short") => metric(`${POOL}.L${lev}_${side}.unwicked.mean_fee_over_intrinsic_pct_of_margin`);

/** "55.3%" */
export const pct1 = (m: Metric) => fmtPct(m.value, 1);

/** Mean PnL over all positions, % of margin, pooled crypto weekly holds: Unwicked or the plain perp. */
export const meanPnl = (lev: number, side: "long" | "short", product: "unwicked" | "perp") =>
  num(byMarket, ["pooled_crypto", `L${lev}_${side}`, product, "mean_pnl_pct_of_margin"], "by_market.json");

const A = "headline.json assumptions";
/** Hours each backtest position is held (168: a week). */
export const HOLD_HOURS = num(headline, ["assumptions", "hold_hours"], A);
/** "2023 to Nov 2026", from the crypto range "2023-01-01..2026-11-30". */
export const RANGE = (() => {
  const raw = str(headline, ["assumptions", "crypto_range"], A);
  const m = /^(\d{4})-\d{2}-\d{2}\.\.(\d{4})-(\d{2})-\d{2}/.exec(raw);
  if (!m) throw new Error(`${A}: crypto_range "${raw}" is not YYYY-MM-DD..YYYY-MM-DD`);
  const month = new Date(Date.UTC(Number(m[2]), Number(m[3]) - 1, 1)).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${m[1]} to ${month} ${m[2]}`;
})();

/** The underwriter backtest, out of sample for the spread choice: the 2025-26 slice of pooled crypto. */
const UW_KEY = "2025_2026";
const UW = ["pooled_crypto", UW_KEY] as const;
const U = "underwriter.json pooled_crypto.2025_2026";
const usd0 = (v: number, sign: boolean) => `${v < 0 ? "−" : sign ? "+" : ""}$${Math.abs(Math.round(v)).toLocaleString("en-US")}`;
const notional = (() => {
  const book = str(underwriter, ["definition", "book"], "underwriter.json definition");
  const m = /one \$(\d+)-notional/.exec(book);
  if (!m) throw new Error("underwriter.json: definition.book does not state the per-position notional");
  return Number(m[1]);
})();

export const UNDERWRITER = {
  /** "2025–26" */
  period: UW_KEY.replace(/^(\d{4})_\d{2}(\d{2})$/, "$1–$2"),
  /** "+$193,221" */
  pnl: usd0(num(underwriter, [...UW, "total_pnl_usd"], U), true),
  /** "95%" */
  annualised: fmtPct(num(underwriter, [...UW, "annualised_return_pct_of_capital"], U), 0),
  /** "−$25,905" */
  maxDrawdown: usd0(-num(underwriter, [...UW, "max_drawdown_usd"], U), false),
  /** "71%" */
  positiveWeeks: fmtPct(num(underwriter, [...UW, "pct_positive_weeks"], U), 0),
  /** "$1,000" */
  notional: usd0(notional, false),
} as const;
