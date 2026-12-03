/** Number and time formatting. Money stays in BigInt micro-USDC until it is printed. */

export const FP = 1_000_000_000_000n;
export const MICRO = 1_000_000n;
export const QTY_UNIT = 100_000_000n;

export type Rounding = "round" | "ceil" | "floor";

/** micro-USDC to whole cents. */
export function toCents(micro: bigint, mode: Rounding = "round"): bigint {
  const neg = micro < 0n;
  const a = neg ? -micro : micro;
  let q = a / 10_000n;
  const r = a % 10_000n;
  if (r !== 0n) {
    const up = mode === "ceil" ? !neg : mode === "floor" ? neg : r >= 5_000n;
    if (up) q += 1n;
  }
  return neg ? -q : q;
}

const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Cents to "$1,234.56" (or "−$1,234.56"; "+$…" with sign). */
export function fmtCents(cents: bigint, opts: { sign?: boolean } = {}): string {
  const neg = cents < 0n;
  const a = neg ? -cents : cents;
  const body = `$${group((a / 100n).toString())}.${(a % 100n).toString().padStart(2, "0")}`;
  if (neg) return `−${body}`;
  return opts.sign && a > 0n ? `+${body}` : body;
}

export function fmtUsd(micro: bigint, opts: { mode?: Rounding; sign?: boolean } = {}): string {
  return fmtCents(toCents(micro, opts.mode), opts);
}

/** Compact dollars for large figures: $48.2k, $1.25M. */
export function fmtUsdCompact(micro: bigint): string {
  const n = Number(micro) / 1e6;
  const a = Math.abs(n);
  const s =
    a >= 1e6
      ? `${(a / 1e6).toFixed(2)}M`
      : a >= 1e4
        ? `${(a / 1e3).toFixed(1)}k`
        : a.toLocaleString("en-US", { minimumFractionDigits: a >= 1000 ? 0 : 2, maximumFractionDigits: a >= 1000 ? 0 : 2 });
  return `${n < 0 ? "−" : ""}$${s}`;
}

/** Display decimals per market (prices). */
export const PRICE_DP: Record<string, number> = {
  BTC: 1,
  ETH: 2,
  SOL: 3,
  NVDA: 2,
  TSLA: 2,
  SPY: 2,
  QQQ: 2,
  GOLD: 1,
  WTIOIL: 2,
  EURUSD: 5,
};

export const priceDp = (symbol: string, v?: number) =>
  PRICE_DP[symbol] ?? (v === undefined ? 2 : v >= 1000 ? 1 : v >= 10 ? 2 : v >= 1 ? 4 : 6);

export const fpToNumber = (fp: bigint) => Number(fp) / 1e12;

export function fmtPrice(price: bigint | number, symbol: string): string {
  const v = typeof price === "bigint" ? fpToNumber(price) : price;
  const dp = priceDp(symbol, v);
  return v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** Position size: qty in 1e-8 units of the underlying. */
export function fmtQty(qty: bigint): string {
  const whole = qty / QTY_UNIT;
  const frac = (qty % QTY_UNIT).toString().padStart(8, "0");
  if (whole >= 1000n) return `${group(whole.toString())}.${frac.slice(0, 2)}`;
  if (whole >= 1n) return `${whole}.${frac.slice(0, 4)}`;
  const trimmed = frac.replace(/0+$/, "");
  return `0.${(trimmed.length < 4 ? frac.slice(0, 4) : trimmed).slice(0, 6)}`;
}

export function fmtPct(x: number, dp = 1, sign = false): string {
  const s = Math.abs(x).toFixed(dp);
  if (x < 0 && Number(s) !== 0) return `−${s}%`;
  return `${sign && x > 0 ? "+" : ""}${s}%`;
}

export const fmtLev = (x: number) => `${x >= 10 ? x.toFixed(1) : x.toFixed(2)}×`;

/** "2h 41m 05s", "3d 04h", "45s". */
export function fmtCountdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  const ss = s % 60;
  const p = (n: number) => n.toString().padStart(2, "0");
  if (d > 0) return `${d}d ${p(h)}h ${p(m)}m`;
  if (h > 0) return `${h}h ${p(m)}m ${p(ss)}s`;
  if (m > 0) return `${m}m ${p(ss)}s`;
  return `${ss}s`;
}

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const utcDow = (ts: number) => DOW[new Date(ts * 1000).getUTCDay()]!;
export const utcHm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);
export function utcDayMonth(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
}
/** "Thu 3 Dec, 21:00 UTC" */
export const fmtUtc = (ts: number) => `${utcDow(ts)} ${utcDayMonth(ts)}, ${utcHm(ts)} UTC`;

/** "12 min ago", "3 h ago", "2 d ago". */
export function fmtAgo(ts: number, now: number): string {
  const s = Math.max(0, now - ts);
  if (s < 60) return `${Math.floor(s)} s ago`;
  if (s < 3_600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3_600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

export const shortAddr = (a: string, n = 4) => (a.length > 2 * n + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a);

/** Parse a dollar amount typed by a person into micro-USDC (two decimals at most). */
export function parseUsd(input: string): bigint | undefined {
  const s = input.replace(/[$,\s]/g, "");
  if (!/^\d{0,12}(\.\d{0,2})?$/.test(s) || s === "" || s === ".") return undefined;
  const [w, f = ""] = s.split(".");
  return BigInt(w || "0") * MICRO + BigInt((f + "00").slice(0, 2)) * 10_000n;
}

/** Parse a token amount with `dp` decimals into base units. */
export function parseUnits(input: string, dp: number): bigint | undefined {
  const s = input.replace(/[,\s]/g, "");
  const re = new RegExp(`^\\d{0,15}(\\.\\d{0,${dp}})?$`);
  if (!re.test(s) || s === "" || s === ".") return undefined;
  const [w, f = ""] = s.split(".");
  return BigInt(w || "0") * 10n ** BigInt(dp) + BigInt((f + "0".repeat(dp)).slice(0, dp) || "0");
}

export function fmtUnits(v: bigint, dp: number, shown = 2): string {
  const base = 10n ** BigInt(dp);
  const whole = v / base;
  const frac = (v % base).toString().padStart(dp, "0").slice(0, shown);
  return shown > 0 ? `${group(whole.toString())}.${frac}` : group(whole.toString());
}
