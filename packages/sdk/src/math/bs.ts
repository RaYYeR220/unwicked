/**
 * BigInt mirror of programs/unwicked/src/math/bs.rs (exact recipe in that
 * file's module doc): zero-rate Black-Scholes on the FP = 1e12 scale.
 */
import { FP, absBig, fpDiv, i128, lnFp, normCdfFp, overflow, sqrtFp, u128 } from "./fixed.js";

export const YEAR = 31_536_000n;
const PPM_TO_FP = 1_000_000n;

export interface VolParams {
  sigmaAtmPpm: bigint;
  skewPutPpm: bigint;
  skewCallPpm: bigint;
}

/** 0 = Long (call at a floor), 1 = Short (put at a ceiling). */
export const Side = { Long: 0, Short: 1 } as const;
export type Side = (typeof Side)[keyof typeof Side];

/** ln(k/s) in FP; 0 when k == s. */
function lnKs(s: bigint, k: bigint): bigint {
  if (s === 0n || k === 0n) throw overflow();
  if (k === s) return 0n;
  return lnFp(fpDiv(k, s));
}

function sigmaFromLn(p: VolParams, lKs: bigint): bigint {
  const atm = p.sigmaAtmPpm * PPM_TO_FP;
  const skew = lKs < 0n ? p.skewPutPpm : p.skewCallPpm;
  const add = u128(skew * absBig(lKs)) / PPM_TO_FP;
  return u128(atm + add);
}

/** sigma = sigma_atm + skew * |ln(k/s)| (FP, annualised). */
export function sigmaAt(p: VolParams, s: bigint, k: bigint): bigint {
  return sigmaFromLn(p, lnKs(s, k));
}

/** w = sigma^2 * T (+ event variance when the event is still ahead). */
export function totalVariance(
  sigma: bigint,
  secsToExpiry: bigint,
  eventVarPpm: bigint,
  eventBeforeExpiry: boolean,
): bigint {
  if (secsToExpiry <= 0n) return 0n;
  const s2 = u128(sigma * sigma);
  const w = u128(s2 * secsToExpiry) / (FP * YEAR);
  return eventBeforeExpiry ? u128(w + eventVarPpm * PPM_TO_FP) : w;
}

function dFromLn(lKs: bigint, w: bigint): [bigint, bigint] {
  const sw = sqrtFp(w);
  const num = w / 2n - lKs;
  const d1 = i128(num * FP) / sw; // truncates toward zero
  return [d1, d1 - sw];
}

const intrinsicCall = (s: bigint, k: bigint) => (s > k ? s - k : 0n);
const intrinsicPut = (s: bigint, k: bigint) => (k > s ? k - s : 0n);
const sat = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
const clamp = (x: bigint, lo: bigint, hi: bigint) => (x < lo ? lo : x > hi ? hi : x);

function checkSk(s: bigint, k: bigint): void {
  if (s === 0n || k === 0n) throw overflow();
}

function callFromD(s: bigint, k: bigint, d1: bigint, d2: bigint): bigint {
  const a = u128(s * normCdfFp(d1));
  const b = u128(k * normCdfFp(d2));
  return clamp(sat(a, b) / FP, intrinsicCall(s, k), s);
}

export function callPrice(s: bigint, k: bigint, w: bigint): bigint {
  checkSk(s, k);
  if (w === 0n) return intrinsicCall(s, k);
  const [d1, d2] = dFromLn(lnKs(s, k), w);
  return callFromD(s, k, d1, d2);
}

export function putPrice(s: bigint, k: bigint, w: bigint): bigint {
  checkSk(s, k);
  if (w === 0n) return intrinsicPut(s, k);
  const [d1, d2] = dFromLn(lnKs(s, k), w);
  const a = u128(k * (FP - normCdfFp(d2)));
  const b = u128(s * (FP - normCdfFp(d1)));
  return clamp(sat(a, b) / FP, intrinsicPut(s, k), k);
}

export function callDelta(s: bigint, k: bigint, w: bigint): bigint {
  checkSk(s, k);
  if (w === 0n) return s > k ? FP : 0n;
  return normCdfFp(dFromLn(lnKs(s, k), w)[0]);
}

export function putDelta(s: bigint, k: bigint, w: bigint): bigint {
  checkSk(s, k);
  if (w === 0n) return s < k ? -FP : 0n;
  return normCdfFp(dFromLn(lnKs(s, k), w)[0]) - FP;
}

export interface PairEval {
  call: bigint;
  put: bigint;
  callDelta: bigint;
  putDelta: bigint;
}

function pairFromLn(s: bigint, k: bigint, lKs: bigint, w: bigint): PairEval {
  if (w === 0n) {
    return {
      call: intrinsicCall(s, k),
      put: intrinsicPut(s, k),
      callDelta: s > k ? FP : 0n,
      putDelta: s < k ? -FP : 0n,
    };
  }
  const [d1, d2] = dFromLn(lKs, w);
  const n1 = normCdfFp(d1);
  const n2 = normCdfFp(d2);
  const call = sat(u128(s * n1), u128(k * n2)) / FP;
  const put = sat(u128(k * (FP - n2)), u128(s * (FP - n1))) / FP;
  return {
    call: clamp(call, intrinsicCall(s, k), s),
    put: clamp(put, intrinsicPut(s, k), k),
    callDelta: n1,
    putDelta: n1 - FP,
  };
}

/** Call and put at a given total variance from one d1/d2. */
export function pairAt(s: bigint, k: bigint, w: bigint): PairEval {
  checkSk(s, k);
  if (w === 0n) return pairFromLn(s, k, 0n, 0n);
  return pairFromLn(s, k, lnKs(s, k), w);
}

/** One strike with a single ln: sigma, w from the smile at s, then call and put. */
export function strikeEval(
  p: VolParams,
  s: bigint,
  k: bigint,
  secsToExpiry: bigint,
  eventVarPpm: bigint,
  eventBeforeExpiry: boolean,
): { sigma: bigint; w: bigint; pair: PairEval } {
  const l = lnKs(s, k);
  const sigma = sigmaFromLn(p, l);
  const w = totalVariance(sigma, secsToExpiry, eventVarPpm, eventBeforeExpiry);
  return { sigma, w, pair: pairFromLn(s, k, l, w) };
}

