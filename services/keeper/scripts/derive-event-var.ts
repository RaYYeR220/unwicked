/**
 * Derives `event_var_ppm` for the FOMC series from hourly candles.
 *
 * Units (programs/unwicked/src/math/bs.rs::total_variance): the program adds
 * `event_var_ppm * 1e6` to w, where w is total variance in FP (1e12 = 1.0),
 * i.e. event_var_ppm is the event's variance (return^2, dimensionless) in
 * parts per million. A 2% move is 0.02^2 = 4e-4 = 400 ppm. It is NOT scaled by
 * time: sigma^2*T (annualised sigma, T in years) is already in the same unit.
 *
 * Method per asset: for every FOMC decision (announcement 14:00 ET), take the
 * hourly candle that starts at the announcement, r = ln(close/open). The mean
 * of r^2 over the sample is the event hour's variance; subtract the ordinary
 * hourly variance of that asset (the series' sigma^2*T already prices an
 * average hour), floor at 0, round to ppm.
 *
 *   pnpm --filter @unwicked/keeper derive-event-var <dataDir>
 *
 * Writes the `derivation` block and the FOMC `eventVarPpm` table in events.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { eventVarPpmFromMove, fomcAnnouncementUtc, hourlyLogReturns, type HourlyBar } from "../src/events.js";

const here = dirname(fileURLToPath(import.meta.url));
const eventsPath = join(here, "..", "events.json");
/** Directory holding the hourly candle CSVs named in FILES (`t,open,...,close` columns): required. */
const dataDir: string =
  process.argv[2] ??
  (() => {
    console.error("usage: pnpm --filter @unwicked/keeper derive-event-var <dataDir>   (the directory with the hourly candle CSVs below)");
    return process.exit(2);
  })();

/** FOMC statement dates (Fed calendar). */
const FOMC_DATES = [
  "2023-02-01", "2023-03-22", "2023-05-03", "2023-06-14", "2023-07-26", "2023-09-20", "2023-11-01", "2023-12-13",
  "2024-01-31", "2024-03-20", "2024-05-01", "2024-06-12", "2024-07-31", "2024-09-18", "2024-11-07", "2024-12-18",
  "2025-01-29", "2025-03-19", "2025-05-07", "2025-06-18", "2025-07-30", "2025-09-17", "2025-10-29", "2025-12-10",
  "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-16", "2026-10-28",
];

const FILES: Record<string, string> = {
  BTC: "BTCUSDT_1h.csv",
  ETH: "ETHUSDT_1h.csv",
  SOL: "SOLUSDT_1h.csv",
  NVDA: "NVDA_phoenix_1h.csv",
  TSLA: "TSLA_phoenix_1h.csv",
  SPY: "SPY_phoenix_1h.csv",
};

function load(file: string): HourlyBar[] {
  const lines = readFileSync(join(dataDir, file), "utf8").trim().split(/\r?\n/);
  const head = lines[0]!.split(",");
  const ti = head.indexOf("t"), oi = head.indexOf("open"), ci = head.indexOf("close");
  return lines.slice(1).map((l) => {
    const c = l.split(",");
    return { t: Number(c[ti]), open: Number(c[oi]), close: Number(c[ci]) };
  });
}

const out: Record<string, unknown> = {};
const varPpm: Record<string, number> = {};
for (const [sym, file] of Object.entries(FILES)) {
  const bars = load(file);
  const byT = new Map(bars.map((b) => [b.t, b]));
  const baselineHourVar = (() => {
    const r = hourlyLogReturns(bars.filter((b) => b.t >= bars[bars.length - 1]!.t - 90 * 24 * 3600_000));
    return r.reduce((a, x) => a + x * x, 0) / r.length;
  })();
  const sample: { date: string; absReturnPct: number }[] = [];
  for (const d of FOMC_DATES) {
    const bar = byT.get(fomcAnnouncementUtc(d).getTime());
    if (!bar || !(bar.open > 0)) continue;
    sample.push({ date: d, absReturnPct: +(Math.abs(Math.log(bar.close / bar.open)) * 100).toFixed(3) });
  }
  const meanSq = sample.reduce((a, s) => a + (s.absReturnPct / 100) ** 2, 0) / Math.max(1, sample.length);
  const ppm = sample.length ? eventVarPpmFromMove(Math.sqrt(Math.max(0, meanSq - baselineHourVar))) : 0;
  varPpm[sym] = ppm;
  out[sym] = {
    source: file,
    n: sample.length,
    rmsMovePct: +(Math.sqrt(meanSq) * 100).toFixed(3),
    baselineHourRmsPct: +(Math.sqrt(baselineHourVar) * 100).toFixed(3),
    eventVarPpm: ppm,
    sample,
  };
  console.log(sym.padEnd(5), "n=" + sample.length, "rms%", (Math.sqrt(meanSq) * 100).toFixed(3), "baseline%", (Math.sqrt(baselineHourVar) * 100).toFixed(3), "ppm", ppm);
}

const ev = JSON.parse(readFileSync(eventsPath, "utf8"));
ev.derivation = {
  generatedBy: "scripts/derive-event-var.ts",
  units: "event_var_ppm = (excess return^2 of the FOMC announcement hour) * 1e6; adds to sigma^2*T in total_variance",
  assets: out,
};
const fomc = ev.events.find((e: { id: string }) => e.id.startsWith("fomc-"));
fomc.eventVarPpm = { ...fomc.eventVarPpm, ...varPpm };
writeFileSync(eventsPath, JSON.stringify(ev, null, 2) + "\n");
