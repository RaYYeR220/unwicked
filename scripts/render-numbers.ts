// Rewrites the numbers block in README.md from backtest/results/*.json.
// Every figure is read from the JSON; a missing key throws.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const START = "<!-- numbers:start -->";
const END = "<!-- numbers:end -->";

type Metric = { id: string; value: number; definition: string };

function load(name: string): any {
  return JSON.parse(readFileSync(resolve(root, "backtest/results", name), "utf8"));
}

const headline = load("headline.json");
const underwriter = load("underwriter.json");

const byId = new Map<string, Metric>();
for (const m of headline.metrics as Metric[]) byId.set(m.id, m);

function metric(id: string): Metric {
  const m = byId.get(id);
  if (!m || typeof m.value !== "number" || !m.definition) {
    throw new Error(`headline.json: missing metric ${id}`);
  }
  return m;
}

function dig(obj: any, path: string[], label: string): any {
  let cur = obj;
  for (const k of path) {
    if (cur == null || !(k in cur)) throw new Error(`${label}: missing key ${path.join(".")}`);
    cur = cur[k];
  }
  return cur;
}

function num(obj: any, path: string[], label: string): number {
  const v = dig(obj, path, label);
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}: ${path.join(".")} is not a number`);
  return v;
}

const pct = (v: number, d = 1) => `${v.toFixed(d)}%`;
const usd = (v: number) => `${v < 0 ? "-" : "+"}$${Math.abs(Math.round(v)).toLocaleString("en-US")}`;

const rows: string[] = [];
const notes: string[] = [];
function row(label: string, value: string, definition: string) {
  let n = notes.indexOf(definition) + 1;
  if (n === 0) n = notes.push(definition);
  rows.push(`| ${label} [${n}] | ${value} |`);
}

const P = "crypto_pooled";
for (const L of [10, 20]) {
  const liq = metric(`${P}.L${L}_long.perp.liq_rate_pct`);
  const above = metric(`${P}.L${L}_long.perp.liq_then_close_beyond_liq_price_in_favour_pct`);
  row(`${L}x weekly longs liquidated`, pct(liq.value), liq.definition);
  row(`${L}x: of those, closed the week above the liquidation price`, pct(above.value), above.definition);
}
for (const L of [5, 10, 20]) {
  const long = metric(`${P}.L${L}_long.unwicked.mean_fee_over_intrinsic_pct_of_margin`);
  const short = metric(`${P}.L${L}_short.unwicked.mean_fee_over_intrinsic_pct_of_margin`);
  row(`${L}x weekly protection fee over intrinsic, long / short (% of margin)`, `${pct(long.value)} / ${pct(short.value)}`, long.definition);
}

const label = "underwriter.json pooled_crypto.2025_2026";
const oos = ["pooled_crypto", "2025_2026"];
const pnl = num(underwriter, [...oos, "total_pnl_usd"], label);
const ann = num(underwriter, [...oos, "annualised_return_pct_of_capital"], label);
const dd = num(underwriter, [...oos, "max_drawdown_usd"], label);
const pos = num(underwriter, [...oos, "pct_positive_weeks"], label);
const uwDef = ["book", "hedge", "pnl", "capital_at_risk", "annualised", "weeks"]
  .map((k) => `${k}: ${String(dig(underwriter, ["definition", k], "underwriter.json"))}`)
  .join(" ");
row(
  "Underwriter, 2025-26, out-of-sample for the spread choice (one $1,000 protected long and short per hour per market)",
  `${usd(pnl)}; ${pct(ann, 0)} annualised on capital at risk; max drawdown ${usd(-dd)}; ${pct(pos, 0)} positive weeks`,
  uwDef,
);

const block = [
  START,
  "| Metric (BTC, ETH, SOL pooled, 2023 to Nov 2026) | Result |",
  "| --- | --- |",
  ...rows,
  "",
  "Definitions:",
  "",
  ...notes.map((d, i) => `${i + 1}. ${d}`),
  END,
].join("\n");

const readmePath = resolve(root, "README.md");
let readme = readFileSync(readmePath, "utf8");
const s = readme.indexOf(START);
const e = readme.indexOf(END);
if (s === -1 || e === -1 || e < s) throw new Error("README.md: numbers markers not found");
readme = readme.slice(0, s) + block + readme.slice(e + END.length);
writeFileSync(readmePath, readme);
console.log(block);
