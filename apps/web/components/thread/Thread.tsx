"use client";
/**
 * The price thread: 48 hours of the mark, the live tip, and the floor (long) or ceiling (short)
 * drawn as one accent hairline that runs from the moment the position exists to its horizon.
 * The hatched band past the line is where the position stops losing.
 */
import { memo } from "react";
import s from "./thread.module.css";

const W = 1000;
const NOW_X = 780;

export interface ThreadProps {
  /** Hourly closes, oldest first. */
  closes: readonly number[];
  /** Live mark, drawn as the tip. */
  mark?: number;
  /** Floor (long) or ceiling (short). */
  level?: number;
  side: "long" | "short";
  height?: number;
  /** When the level starts, as hours before now (an open position's entry). Undefined = from now. */
  levelSinceHours?: number;
  levelLabel?: string;
  settleLabel?: string;
  /** Settled: the settlement price, drawn at the right edge. */
  settlePrice?: number;
  /** Draw the line in once on mount (the trade ticket only). */
  drawIn?: boolean;
  /** Left axis note, e.g. "48 h ago". */
  spanLabel?: string;
  label: string;
}

function ThreadImpl({ closes, mark, level, side, height = 112, levelSinceHours, levelLabel, settleLabel, settlePrice, drawIn, spanLabel, label }: ThreadProps) {
  const pts = mark !== undefined ? [...closes, mark] : [...closes];
  if (pts.length < 2) return <div className={s.wrap} style={{ height }} aria-label={label} role="img" />;
  const values = [...pts, ...(level !== undefined ? [level] : []), ...(settlePrice !== undefined ? [settlePrice] : [])];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const span = hi - lo || hi * 0.01 || 1;
  lo -= span * 0.1;
  hi += span * 0.1;
  const top = 10;
  const bottom = height - 16;
  const y = (v: number) => top + ((hi - v) / (hi - lo)) * (bottom - top);
  const x = (i: number) => (i / (pts.length - 1)) * NOW_X;
  const d = pts.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  const tip = pts[pts.length - 1]!;
  const tipY = y(tip);
  const hours = pts.length - 1;
  const levelX =
    levelSinceHours === undefined ? NOW_X : Math.max(0, NOW_X - (Math.min(levelSinceHours, hours) / hours) * NOW_X);
  const ly = level !== undefined ? y(level) : undefined;
  const pct = (v: number) => `${(v / W) * 100}%`;
  // keep the level label inside the plot: below a floor unless that runs into the axis, above a ceiling unless that hits the top
  const labelBelow = ly !== undefined && (side === "long" ? ly + 18 < bottom : ly - 18 < top);

  return (
    <div className={s.wrap} style={{ height }} role="img" aria-label={label}>
      <svg className={s.svg} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <line x1={NOW_X} x2={NOW_X} y1={0} y2={height} className={s.now} vectorEffect="non-scaling-stroke" />
        <line x1={W - 0.5} x2={W - 0.5} y1={0} y2={height} className={s.edge} vectorEffect="non-scaling-stroke" />
        {ly !== undefined ? (
          <>
            {levelX > 0 ? (
              <line x1={0} x2={levelX} y1={ly} y2={ly} className={s.levelGuide} vectorEffect="non-scaling-stroke" />
            ) : null}
            <line x1={levelX} x2={W} y1={ly} y2={ly} className={s.level} vectorEffect="non-scaling-stroke" />
          </>
        ) : null}
        <line x1={NOW_X} x2={W} y1={tipY} y2={tipY} className={s.expect} vectorEffect="non-scaling-stroke" />
        <path d={d} className={`${s.path} ${drawIn ? s.drawIn : ""}`} pathLength={1} vectorEffect="non-scaling-stroke" />
      </svg>
      {ly !== undefined ? (
        <div
          className={s.hatch}
          style={{
            left: pct(levelX),
            right: 0,
            top: side === "long" ? ly : 0,
            bottom: side === "long" ? 0 : height - ly,
          }}
          aria-hidden="true"
        />
      ) : null}
      <span className={s.tip} style={{ left: pct(NOW_X), top: tipY }} aria-hidden="true" />
      {settlePrice !== undefined ? <span className={s.settle} style={{ top: y(settlePrice) }} aria-hidden="true" /> : null}
      {ly !== undefined && levelLabel ? (
        <span className={`${s.levelLabel} ${labelBelow ? s.below : s.above}`} style={{ top: ly }} aria-hidden="true">
          {levelLabel}
        </span>
      ) : null}
      <span className={s.axisLeft} aria-hidden="true">
        {spanLabel ?? `${hours} h ago`}
      </span>
      <span className={s.axisNow} style={{ left: pct(NOW_X) }} aria-hidden="true">
        now
      </span>
      {settleLabel ? (
        <span className={s.axisRight} aria-hidden="true">
          {settleLabel}
        </span>
      ) : null}
    </div>
  );
}

export const Thread = memo(ThreadImpl);
