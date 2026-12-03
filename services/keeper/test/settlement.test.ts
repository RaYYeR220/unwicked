import { describe, expect, it } from "vitest";
import { ClockSkew, SettleTracker, markGate, markSlotSlice, parseMarkSlot, planSettlement, type SettleView } from "../src/settlement.js";

const E = 1_800_000_000; // expiry, unix seconds
const view = (over: Partial<SettleView> = {}): SettleView => ({
  expiryTs: E, status: 0, sampleCount: 0, lastSampleBucket: 0, lastSampleMarkSlot: 0n, ...over,
});
const at = (secsAfterExpiry: number) => (E + secsAfterExpiry) * 1000;

describe("settlement bucket timing planner", () => {
  it("waits for the expiry, aiming a little into the first bucket", () => {
    expect(planSettlement(view(), at(-10))).toEqual({ kind: "wait", untilMs: at(0) + 300, why: "expiry" });
  });

  it("next sample time: the start of the next bucket plus the aim, for every offset in a bucket", () => {
    // sampled in bucket 2 already (40..59 s): from any time in the bucket the next stop is bucket 3 at 60.3 s
    const v = view({ sampleCount: 1, lastSampleBucket: 2 });
    for (const s of [40, 42.5, 45, 50, 59.9]) {
      expect(planSettlement(v, at(s)), `t=${s}`).toEqual({ kind: "wait", untilMs: at(60) + 300, why: "next-bucket" });
    }
    // an unsampled bucket: wait for the aim point, then sample, then stop sampling near the end of the accept window
    expect(planSettlement(view(), at(40))).toEqual({ kind: "wait", untilMs: at(40) + 300, why: "next-bucket" });
    expect(planSettlement(view(), at(40.1))).toEqual({ kind: "wait", untilMs: at(40) + 300, why: "next-bucket" });
    expect(planSettlement(view(), at(40.3))).toMatchObject({ kind: "sample", bucket: 2, late: false });
    expect(planSettlement(view(), at(44.4))).toMatchObject({ kind: "sample", bucket: 2 });
    expect(planSettlement(view(), at(44.6))).toEqual({ kind: "wait", untilMs: at(60) + 300, why: "next-bucket" }); // too late to land inside 5 s
    expect(planSettlement(view(), at(55))).toEqual({ kind: "wait", untilMs: at(60) + 300, why: "next-bucket" });
  });

  it("an empty series is finalized right after the expiry, never sampled", () => {
    const v = view({ empty: true });
    expect(planSettlement(v, at(-10))).toEqual({ kind: "wait", untilMs: at(0) + 1_500, why: "expiry" });
    expect(planSettlement(v, at(1))).toEqual({ kind: "wait", untilMs: at(0) + 1_500, why: "expiry" });
    for (const s of [1.5, 20.6, 300, 5_000]) expect(planSettlement(v, at(s)), `t=${s}`).toEqual({ kind: "finalize" });
    // samples someone else took change nothing; settled is done
    expect(planSettlement(view({ empty: true, sampleCount: 2, lastSampleBucket: 1 }), at(41))).toEqual({ kind: "finalize" });
    expect(planSettlement(view({ empty: true, status: 2 }), at(41))).toEqual({ kind: "done" });
    // the same series with a position samples bucket 2
    expect(planSettlement(view({ empty: false }), at(40.3))).toMatchObject({ kind: "sample", bucket: 2 });
  });

  it("sample deadline is the end of the accept window minus the safety margin", () => {
    const p = planSettlement(view(), at(61));
    expect(p).toEqual({ kind: "sample", bucket: 3, late: false, deadlineMs: at(60) + 4_500 });
  });

  it("after the last in-window bucket it waits for the finalize time when it has 3 samples", () => {
    const v = view({ sampleCount: 15, lastSampleBucket: 14 });
    expect(planSettlement(v, at(290))).toEqual({ kind: "wait", untilMs: at(300) + 1_500, why: "finalize" });
    expect(planSettlement(v, at(300.5))).toEqual({ kind: "wait", untilMs: at(300) + 1_500, why: "finalize" });
    expect(planSettlement(v, at(301.5))).toEqual({ kind: "finalize" });
  });

  it("late recovery: the window closed with fewer than 3 samples keeps sampling, once per bucket", () => {
    const v = view({ status: 1, sampleCount: 2, lastSampleBucket: 13 });
    expect(planSettlement(v, at(300.1))).toEqual({ kind: "wait", untilMs: at(300) + 300, why: "next-bucket" });
    expect(planSettlement(v, at(301))).toMatchObject({ kind: "sample", bucket: 15, late: true });
    const done = { ...v, sampleCount: 3, lastSampleBucket: 15 };
    expect(planSettlement(done, at(301.2))).toEqual({ kind: "wait", untilMs: at(300) + 1_500, why: "finalize" });
    expect(planSettlement(done, at(302))).toEqual({ kind: "finalize" });
    expect(planSettlement(done, at(310))).toEqual({ kind: "finalize" });
    // bucket 15 already sampled by a previous late pass: wait for 16
    expect(planSettlement({ ...v, sampleCount: 1, lastSampleBucket: 15 }, at(303))).toEqual({ kind: "wait", untilMs: at(320) + 300, why: "next-bucket" });
  });

  it("an unsampled series is not 'bucket 0 sampled'; a settled series is done", () => {
    expect(planSettlement(view({ sampleCount: 0, lastSampleBucket: 0 }), at(1))).toMatchObject({ kind: "sample", bucket: 0 });
    expect(planSettlement(view({ status: 2 }), at(1))).toEqual({ kind: "done" });
  });
});

describe("mark gate", () => {
  const base = { markSlot: 1_000n, currentSlot: 1_010n, markFreshSlots: 50n, sampleCount: 0, lastSampleMarkSlot: 0n };
  it("needs a fresh mark and, after the first sample, a strictly newer slot", () => {
    expect(markGate(base)).toEqual({ ok: true });
    expect(markGate({ ...base, currentSlot: 1_051n })).toEqual({ ok: false, reason: "stale" });
    expect(markGate({ ...base, currentSlot: 1_050n })).toEqual({ ok: true });
    expect(markGate({ ...base, sampleCount: 1, lastSampleMarkSlot: 1_000n })).toEqual({ ok: false, reason: "not-advanced" });
    expect(markGate({ ...base, sampleCount: 1, lastSampleMarkSlot: 999n })).toEqual({ ok: true });
    // the first sample has no predecessor, whatever lastSampleMarkSlot holds
    expect(markGate({ ...base, sampleCount: 0, lastSampleMarkSlot: 5_000n })).toEqual({ ok: true });
  });
  it("reads the mark slot at the pinned entry offset", () => {
    expect(markSlotSlice(0)).toEqual({ offset: 48 + 32, length: 8 });
    expect(markSlotSlice(3)).toEqual({ offset: 48 + 3 * 1584 + 32, length: 8 });
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, 123_456_789n, true);
    expect(parseMarkSlot(b)).toBe(123_456_789n);
  });
});

describe("clock skew and tracker", () => {
  it("offsets local time by the last measurement", () => {
    const c = new ClockSkew();
    expect(c.stale(1_000)).toBe(true);
    c.update(10_500, 10_000);
    expect(c.now(20_000)).toBe(20_500);
    expect(c.stale(20_000)).toBe(false);
    expect(c.stale(10_000 + 130_000)).toBe(true);
  });
  it("tracker: retry cap per bucket, one housekeeping, throttled updates", () => {
    const t = new SettleTracker();
    for (let i = 0; i < 4; i++) expect(t.tryAttempt("s", 3)).toBe(true);
    expect(t.tryAttempt("s", 3)).toBe(false);
    expect(t.tryAttempt("s", 4)).toBe(true);
    expect(t.takeHousekeeping("s")).toBe(true);
    expect(t.takeHousekeeping("s")).toBe(false);
    expect(t.dueForUpdate("s", 100_000)).toBe(true);
    expect(t.dueForUpdate("s", 105_000)).toBe(false);
    expect(t.dueForUpdate("s", 116_000)).toBe(true);
  });
});

// ------------------------------------------------- settlement state machine

/** The program's settlement rules (ix/settle.rs apply_sample / quote_settlement / check_sample_window), in chain time. */
class ChainSeries {
  count = 0; bucket = 0; markSlot = 0n; status = 0; sum = 0n; rejected = 0; finalizedAt: number | undefined;
  constructor(readonly expiry: number, readonly markEveryMs: number, readonly paused = false) {}
  slotAt(chainMs: number) { return BigInt(Math.floor(chainMs / 400)); }
  /** The Phoenix print slot visible at `chainMs`: marks advance every `markEveryMs`. */
  markAt(chainMs: number) { return BigInt(Math.floor(chainMs / this.markEveryMs)) * BigInt(this.markEveryMs / 400); }
  view(): SettleView {
    return { expiryTs: this.expiry, status: this.status, sampleCount: this.count, lastSampleBucket: this.bucket, lastSampleMarkSlot: this.markSlot };
  }
  sample(chainMs: number): boolean {
    const since = Math.floor(chainMs / 1000) - this.expiry;
    const closed = since >= 300;
    const mark = this.markAt(chainMs);
    const ok =
      !this.paused && since >= 0 && this.status !== 2 &&
      since % 20 < 5 &&
      (this.count === 0 || Math.floor(since / 20) > this.bucket) &&
      (!closed || this.count < 3) &&
      (this.count === 0 || mark > this.markSlot);
    if (!ok) { this.rejected++; return false; }
    this.count++; this.bucket = Math.floor(since / 20); this.markSlot = mark; this.sum += 100n; this.status = 1;
    return true;
  }
  finalize(chainMs: number): boolean {
    if (this.status === 2 || chainMs / 1000 < this.expiry + 300 || this.count < 3) { this.rejected++; return false; }
    this.status = 2; this.finalizedAt = chainMs;
    return true;
  }
}

/** Drive the planner like the job does: one tick a second, mark gate, tracker cap, 600 ms landing delay. */
function drive(chain: ChainSeries, o: { startSecs: number; endSecs: number; belief: number; markEveryMs?: number }) {
  const tracker = new SettleTracker();
  const sent: string[] = [];
  for (let t = (chain.expiry + o.startSecs) * 1000; t < (chain.expiry + o.endSecs) * 1000; t += 1000) {
    const believed = t + o.belief; // the keeper's estimate of chain time (its error is `belief`)
    const plan = planSettlement(chain.view(), believed);
    if (plan.kind === "sample") {
      const gate = markGate({
        markSlot: chain.markAt(t), currentSlot: chain.slotAt(t), markFreshSlots: 50n, sampleCount: chain.count, lastSampleMarkSlot: chain.markSlot,
      });
      if (!gate.ok || !tracker.tryAttempt("s", plan.bucket)) continue;
      sent.push(`sample@${((t - chain.expiry * 1000) / 1000).toFixed(0)}:${chain.sample(t + 600)}`);
    } else if (plan.kind === "finalize") {
      sent.push(`finalize@${((t - chain.expiry * 1000) / 1000).toFixed(0)}:${chain.finalize(t + 600)}`);
    }
  }
  return sent;
}

describe("settlement state machine against the program's rules", () => {
  it("clean run: one sample in every one of the 15 buckets, finalized right after +300 s", () => {
    const chain = new ChainSeries(E, 400);
    drive(chain, { startSecs: -5, endSecs: 330, belief: 0 });
    expect(chain.count).toBe(15);
    expect(chain.rejected).toBe(0);
    expect(chain.status).toBe(2);
    expect(chain.finalizedAt! / 1000 - E).toBeGreaterThanOrEqual(300);
    expect(chain.finalizedAt! / 1000 - E).toBeLessThan(304);
  });

  it("slow marks (a new print every 30 s, fresh for 20 s): skips buckets without a usable print but still reaches 3+ and finalizes", () => {
    const chain = new ChainSeries(E, 30_000);
    drive(chain, { startSecs: -5, endSecs: 340, belief: 0 });
    expect(chain.count).toBeGreaterThanOrEqual(3);
    expect(chain.count).toBeLessThan(15);
    expect(chain.status).toBe(2);
  });

  it("a clock estimate off by +-2 s still lands every sample inside the accept window", () => {
    for (const belief of [-2_000, -1_000, 1_000, 2_000]) {
      const chain = new ChainSeries(E, 400);
      drive(chain, { startSecs: -5, endSecs: 330, belief });
      expect(chain.count, `belief ${belief}`).toBeGreaterThanOrEqual(14);
      expect(chain.status, `belief ${belief}`).toBe(2);
    }
  });

  it("keeper down for the whole window: late recovery samples once per bucket until 3, then finalizes", () => {
    const chain = new ChainSeries(E, 400);
    const sent = drive(chain, { startSecs: 400, endSecs: 480, belief: 0 });
    expect(chain.count).toBe(3);
    expect(chain.status).toBe(2);
    expect(sent.filter((s) => s.startsWith("sample")).length).toBe(3);
    expect(sent.filter((s) => s.startsWith("finalize")).length).toBe(1);
    expect(chain.rejected).toBe(0);
  });

  it("keeper back up with 2 samples taken: exactly one more, never a fourth", () => {
    const chain = new ChainSeries(E, 400);
    drive(chain, { startSecs: 0, endSecs: 50, belief: 0 }); // samples in buckets 0,1,2 ...
    const have = chain.count;
    expect(have).toBeGreaterThanOrEqual(2);
    // pretend the keeper then died until the window closed with only `have` samples
    chain.count = 2;
    const sent = drive(chain, { startSecs: 300, endSecs: 360, belief: 0 });
    expect(chain.count).toBe(3);
    expect(sent.filter((s) => s.startsWith("sample")).length).toBe(1);
    expect(chain.status).toBe(2);
  });

  it("paused: nothing is accepted, nothing finalizes (the job reports 'paused' instead of hammering)", () => {
    const chain = new ChainSeries(E, 400, true);
    drive(chain, { startSecs: 0, endSecs: 60, belief: 0 });
    expect(chain.count).toBe(0);
    expect(chain.status).toBe(0);
  });
});
