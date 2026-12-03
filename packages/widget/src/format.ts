/** Number formatting for the ticket. Money stays in BigInt micro-USDC until it is printed. */

export const MICRO = 1_000_000n;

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

/** Cents to "$1,234.56" (or "−$1,234.56"). */
export function fmtCents(cents: bigint): string {
  const neg = cents < 0n;
  const a = neg ? -cents : cents;
  const body = `$${group((a / 100n).toString())}.${(a % 100n).toString().padStart(2, "0")}`;
  return neg ? `−${body}` : body;
}

export const fmtUsd = (micro: bigint, mode: Rounding = "round") => fmtCents(toCents(micro, mode));

/** Plain decimal "1234.56" for messages (no grouping, ASCII minus). */
export function decimalCents(cents: bigint): string {
  const neg = cents < 0n;
  const a = neg ? -cents : cents;
  return `${neg ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`;
}

/** FP (1e12 = $1) to a decimal string with `dp` places, rounded half up. */
export function decimalFp(fp: bigint, dp = 6): string {
  const scale = 10n ** BigInt(12 - dp);
  const r = (fp + scale / 2n) / scale;
  const base = 10n ** BigInt(dp);
  return `${r / base}.${(r % base).toString().padStart(dp, "0")}`;
}

export const fpToNumber = (fp: bigint) => Number(fp) / 1e12;

const PRICE_DP: Record<string, number> = {
  BTC: 1, ETH: 2, SOL: 3, NVDA: 2, TSLA: 2, SPY: 2, QQQ: 2, GOLD: 1, WTIOIL: 2, EURUSD: 5,
};

export function fmtPrice(fp: bigint, symbol: string): string {
  const v = fpToNumber(fp);
  const dp = PRICE_DP[symbol] ?? (v >= 1000 ? 1 : v >= 10 ? 2 : v >= 1 ? 4 : 6);
  return v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

export function fmtPct(x: number, dp = 1): string {
  const s = Math.abs(x).toFixed(dp);
  return x < 0 && Number(s) !== 0 ? `−${s}%` : `${s}%`;
}

/** Parse a dollar amount typed by a person into micro-USDC (two decimals at most). */
export function parseUsd(input: string): bigint | undefined {
  const s = input.replace(/[$,\s]/g, "");
  if (!/^\d{0,12}(\.\d{0,2})?$/.test(s) || s === "" || s === ".") return undefined;
  const [w, f = ""] = s.split(".");
  return BigInt(w || "0") * MICRO + BigInt((f + "00").slice(0, 2)) * 10_000n;
}

/** Phoenix REST price (a decimal number) to FP, exactly as the keeper converts it. */
export const fpFromUsd = (price: number): bigint => BigInt(Math.round(price * 1e9)) * 1_000n;
