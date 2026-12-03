/**
 * Settlement planning (pure). After a series expires, the program cuts time into 20 s buckets and
 * accepts one sample per bucket, only in the first 5 s of it and only with a Phoenix mark slot newer
 * than the last sample's. This module answers "what should the keeper do right now" for one series
 * given chain-clock time; the job in `ops-jobs.ts` executes it.
 *
 * An empty series (no open quantity) pays nothing at any price: the program finalizes it from the expiry
 * on with zero samples, so the plan is a finalize right after the expiry (plus the clock margin) and no
 * sampling at all.
 *
 * Aim: send the sample a fraction of a second into the bucket (`aimMs`), so it lands in seconds 0-2
 * of the bucket even with a few hundred ms of clock error and transaction delay; the rest of the
 * 5 s accept window is kept for retries (e.g. the mark slot had not advanced yet).
 */
import {
  SETTLE_MIN_SAMPLES,
  SETTLE_MIN_SAMPLE_GAP_SECS,
  SETTLE_SAMPLE_ACCEPT_SECS,
  SETTLE_WINDOW_SECS,
  STATUS_SETTLED,
} from "@unwicked/sdk";

const GAP_MS = SETTLE_MIN_SAMPLE_GAP_SECS * 1000;
const ACCEPT_MS = SETTLE_SAMPLE_ACCEPT_SECS * 1000;
const WINDOW_MS = SETTLE_WINDOW_SECS * 1000;

/** The series fields the planner reads. */
export interface SettleView {
  expiryTs: number;
  status: number;
  sampleCount: number;
  lastSampleBucket: number;
  lastSampleMarkSlot: bigint;
  /** No open quantity in any strike slot: the program settles it from the expiry on without samples. */
  empty?: boolean;
}

export interface PlanOptions {
  /** How far into a bucket to send the sample. */
  aimMs?: number;
  /** Stop sending this close to the end of the accept window (the transaction would land late). */
  acceptSafetyMs?: number;
  /** Extra wait after `expiry + 300 s` before finalizing, for clock error. */
  finalizeEpsMs?: number;
}

export type SettlePlan =
  | { kind: "done" }
  /** Nothing to do before `untilMs`. */
  | { kind: "wait"; untilMs: number; why: "expiry" | "next-bucket" | "finalize" }
  /** Send a sample now; `late` means the 300 s window has closed (keeper-only recovery). */
  | { kind: "sample"; bucket: number; late: boolean; deadlineMs: number }
  | { kind: "finalize" };

export function planSettlement(s: SettleView, nowMs: number, o: PlanOptions = {}): SettlePlan {
  const aim = o.aimMs ?? 300;
  const safety = o.acceptSafetyMs ?? 500;
  const eps = o.finalizeEpsMs ?? 1_500;
  if (s.status === STATUS_SETTLED) return { kind: "done" };
  const expiryMs = s.expiryTs * 1000;
  if (s.empty) {
    // nothing to pay: finalize as soon as the chain clock passes the expiry, no sampling
    const at = expiryMs + eps;
    return nowMs >= at ? { kind: "finalize" } : { kind: "wait", untilMs: at, why: "expiry" };
  }
  if (nowMs < expiryMs) return { kind: "wait", untilMs: expiryMs + aim, why: "expiry" };

  const since = nowMs - expiryMs;
  const bucket = Math.floor(since / GAP_MS);
  const bucketStart = expiryMs + bucket * GAP_MS;
  const into = since - bucket * GAP_MS;
  const windowClosed = since >= WINDOW_MS;
  const enough = s.sampleCount >= SETTLE_MIN_SAMPLES;

  if (windowClosed && enough) {
    const at = expiryMs + WINDOW_MS + eps;
    return nowMs >= at ? { kind: "finalize" } : { kind: "wait", untilMs: at, why: "finalize" };
  }
  const sampled = s.sampleCount > 0 && s.lastSampleBucket >= bucket;
  if (!sampled) {
    if (into < aim) return { kind: "wait", untilMs: bucketStart + aim, why: "next-bucket" };
    if (into < ACCEPT_MS - safety) {
      return { kind: "sample", bucket, late: windowClosed, deadlineMs: bucketStart + ACCEPT_MS - safety };
    }
  }
  const nextStart = bucketStart + GAP_MS;
  // inside the window with enough samples, the next thing after the last bucket is the finalize
  if (!windowClosed && enough && nextStart >= expiryMs + WINDOW_MS) {
    return { kind: "wait", untilMs: expiryMs + WINDOW_MS + eps, why: "finalize" };
  }
  return { kind: "wait", untilMs: nextStart + aim, why: "next-bucket" };
}

// ---------------------------------------------------------------- mark gate

export interface MarkGateInput {
  /** Phoenix mark slot now in the PerpAssetMap. */
  markSlot: bigint;
  currentSlot: bigint;
  /** `config.markFreshSlots`. */
  markFreshSlots: bigint;
  sampleCount: number;
  lastSampleMarkSlot: bigint;
}

/**
 * Whether a sample can pass the program's mark checks now: the mark must be fresh, and each sample
 * needs a strictly newer print than the last one. When it cannot, do not send: retry within the
 * accept window.
 */
export function markGate(i: MarkGateInput): { ok: true } | { ok: false; reason: "stale" | "not-advanced" } {
  if (i.currentSlot > i.markSlot && i.currentSlot - i.markSlot > i.markFreshSlots) return { ok: false, reason: "stale" };
  if (i.sampleCount > 0 && i.markSlot <= i.lastSampleMarkSlot) return { ok: false, reason: "not-advanced" };
  return { ok: true };
}

// PerpAssetMap entry layout (programs/unwicked/src/phoenix/read.rs)
const MAP_HEADER_LEN = 48;
const MAP_ENTRY_LEN = 1584;
const ENTRY_MARK_SLOT = 32;

/** Byte range of an entry's mark slot inside the PerpAssetMap account, for a `dataSlice` read. */
export const markSlotSlice = (assetIndex: number) => ({ offset: MAP_HEADER_LEN + assetIndex * MAP_ENTRY_LEN + ENTRY_MARK_SLOT, length: 8 });

export const parseMarkSlot = (slice: Uint8Array): bigint =>
  new DataView(slice.buffer, slice.byteOffset, slice.byteLength).getBigUint64(0, true);

// ------------------------------------------------------------ clock offset

/**
 * Estimated offset between the cluster clock (the `unix_timestamp` the program compares against)
 * and the local clock. Fed from a recent block time; resolution is one second, so it is coarse by
 * design: the 5 s accept window and `aimMs` absorb the rest.
 */
export class ClockSkew {
  private offsetMs = 0;
  private at = 0;
  update(chainUnixMs: number, localMs: number): void {
    this.offsetMs = chainUnixMs - localMs;
    this.at = localMs;
  }
  stale(localMs: number, maxAgeMs = 120_000): boolean {
    return this.at === 0 || localMs - this.at > maxAgeMs;
  }
  now(localMs: number): number {
    return localMs + this.offsetMs;
  }
  get offset(): number {
    return this.offsetMs;
  }
}

// ------------------------------------------------------------ job bookkeeping

/** Per-series bookkeeping across ticks: sends per bucket (retry cap) and one-off housekeeping. */
export class SettleTracker {
  private attempts = new Map<string, number>();
  private housekept = new Set<string>();
  private lastUpdateMs = new Map<string, number>();

  /** Count a sample send for (series, bucket); false once `max` sends were made in that bucket. */
  tryAttempt(series: string, bucket: number, max = 4): boolean {
    const k = `${series}:${bucket}`;
    const n = this.attempts.get(k) ?? 0;
    if (n >= max) return false;
    this.attempts.set(k, n + 1);
    if (this.attempts.size > 500) this.attempts.delete(this.attempts.keys().next().value!);
    return true;
  }

  /** Give back an attempt (a refusal for timing, e.g. SampleTooSoon, says nothing about the bucket's retries). */
  refund(series: string, bucket: number): void {
    const k = `${series}:${bucket}`;
    const n = this.attempts.get(k);
    if (n !== undefined && n > 0) this.attempts.set(k, n - 1);
  }

  // sends run in the background (the 1 s tick must not wait for confirmation past the accept window)
  private busy = new Set<string>();
  private pending = new Set<Promise<void>>();
  isBusy(series: string): boolean {
    return this.busy.has(series);
  }
  /** Run `fn` in the background, one at a time per series; errors must be handled inside `fn`. */
  runInBackground(series: string, fn: () => Promise<void>): void {
    this.busy.add(series);
    const p: Promise<void> = fn()
      .catch(() => {})
      .finally(() => {
        this.busy.delete(series);
        this.pending.delete(p);
      });
    this.pending.add(p);
  }
  /** Wait for every background send (tests, shutdown). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  // series seen settling: when one leaves the live set or turns settled, the rebuild + hedge runs once
  private watching = new Map<string, string>();
  watch(series: string, market: string): void {
    this.watching.set(series, market);
  }
  unwatch(series: string): void {
    this.watching.delete(series);
  }
  watched(): [string, string][] {
    return [...this.watching];
  }

  /** True the first time per series: the post-finalize rebuild + hedge runs once. */
  takeHousekeeping(series: string): boolean {
    if (this.housekept.has(series)) return false;
    this.housekept.add(series);
    return true;
  }

  /** Throttle for the keep-warm update_series of an expired series. */
  dueForUpdate(series: string, nowMs: number, everyMs = 15_000): boolean {
    const last = this.lastUpdateMs.get(series) ?? 0;
    if (nowMs - last < everyMs) return false;
    this.lastUpdateMs.set(series, nowMs);
    return true;
  }
}
