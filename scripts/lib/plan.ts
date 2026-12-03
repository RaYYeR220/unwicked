/**
 * Idempotency planner for init-mainnet: given what is on chain and what the operator asked for, decide per step
 * whether it is done, still to do, or blocked. Pure. The runner re-reads the chain before every step and asks again.
 */
import type { Address } from "@solana/kit";
import type { Series } from "@unwicked/sdk";
import { liveSeriesOf } from "@unwicked/sdk";
import type { LaunchMarket } from "./markets.ts";
import type { OnchainState } from "./state.ts";
import { hasCapabilities } from "./phoenix.ts";

export type StepStatus = "done" | "todo" | "blocked";
export interface PlannedStep {
  id: string;
  label: string;
  status: StepStatus;
  reason?: string;
}

export type LookupTableStatus = "complete" | "incomplete" | "missing" | "no-authority";

export interface PlanOptions {
  rows: readonly LaunchMarket[];
  keeper?: string;
  riskAuthority?: string;
  /** Why the keeper / risk authority keys are not acceptable for init_config (see keys.ts); empty = fine. */
  authorityProblems?: readonly string[];
  deployer: string;
  /** micro-USDC; 0 = step off. */
  seedUsdc: bigint;
  collateralUsdc: bigint;
  isolatedUsdc: bigint;
  demoSolLamports: bigint;
  demoUsdc: bigint;
  lookupTable: LookupTableStatus;
  demo: { sol: bigint; usdc: bigint };
  /** Symbols whose Phoenix identity could not be established (blocks their add_market). */
  phoenixMissing: ReadonlySet<string>;
}

export const SERIES_KINDS = ["daily", "weekly"] as const;
export type SeriesKind = (typeof SERIES_KINDS)[number];
const KIND_NUM: Record<SeriesKind, number> = { daily: 0, weekly: 1 };

/** Daily/weekly series a market is missing, judged from its open, unexpired live series. */
export function missingSeriesKinds(live: Pick<Series, "kind" | "status" | "expiryTs">[], nowSecs: number): SeriesKind[] {
  const open = live.filter((s) => s.status === 0 && Number(s.expiryTs) > nowSecs);
  return SERIES_KINDS.filter((k) => !open.some((s) => s.kind === KIND_NUM[k]));
}

/** True when the market still carries the table's starting risk params (or they are an hour old): the first push is still to do. */
export function riskPushNeeded(row: LaunchMarket, m: { vol: { sigmaAtmPpm: bigint }; fundingPpmPerHour: bigint; paramsTs: bigint }, nowSecs: number): boolean {
  const untouched = m.vol.sigmaAtmPpm === row.sigmaInitPpm && m.fundingPpmPerHour === 0n;
  const age = nowSecs - Number(m.paramsTs);
  return untouched || age > 3_600;
}

/**
 * Has the cross-account collateral moved? The trader header carries collateral for cold traders; a hot trader's
 * live balance sits in Phoenix's active-trader buffer, so the vault's own USDC is the second witness
 * (shares start 1:1 with micro-USDC, so vault USDC well under share supply means it left).
 */
export function collateralMoved(s: Pick<OnchainState, "trader" | "vaultUsdcBalance" | "shareSupply">, amount: bigint): boolean {
  if (amount === 0n) return true;
  const threshold = (amount * 9n) / 10n;
  const inHeader = s.trader.header ? s.trader.header.quoteLotCollateral : 0n;
  if (inHeader >= threshold) return true;
  return s.shareSupply > 0n && s.vaultUsdcBalance + threshold <= s.shareSupply;
}

export function planSteps(s: OnchainState, o: PlanOptions): PlannedStep[] {
  const steps: PlannedStep[] = [];
  const add = (id: string, label: string, status: StepStatus, reason?: string) => steps.push({ id, label, status, reason });
  const deployed = s.program.deployed;
  const noProgram = "program not deployed on this cluster";
  const traderReady = !!s.trader.header && hasCapabilities(s.trader.header.flags);

  // init_config
  if (s.config) add("init_config", "init_config", "done", "Config exists");
  else if (!deployed) add("init_config", "init_config", "blocked", noProgram);
  else if (s.program.upgradeAuthority !== o.deployer) add("init_config", "init_config", "blocked", `upgrade authority is ${s.program.upgradeAuthority ?? "none"}, not the deployer`);
  else if (!o.keeper || !o.riskAuthority) add("init_config", "init_config", "blocked", "set KEEPER_PUBKEY and RISK_AUTHORITY_PUBKEY (or --keeper / --risk-authority)");
  else if (o.authorityProblems?.length) add("init_config", "init_config", "blocked", o.authorityProblems.join("; "));
  else add("init_config", "init_config", "todo");

  // init_vault
  if (s.vault) add("init_vault", "init_vault", "done", "Vault exists");
  else if (!deployed) add("init_vault", "init_vault", "blocked", noProgram);
  else add("init_vault", "init_vault", "todo");

  // init_hedger: init_vault already stores the hedger bump, so once the vault exists this is a no-op.
  if (s.vault && s.vault.hedgerBump !== 0) add("init_hedger", "init_hedger", "done", `hedger bump ${s.vault.hedgerBump} already stored by init_vault`);
  else if (!deployed) add("init_hedger", "init_hedger", "blocked", noProgram);
  else add("init_hedger", "init_hedger", "todo");

  // seed deposit
  if (s.deployerShares > 0n) add("seed_deposit", "seed deposit", "done", `deployer holds ${s.deployerShares} share units`);
  else if (o.seedUsdc === 0n) add("seed_deposit", "seed deposit", "blocked", "pass --seed-usdc <amount>");
  else if (!deployed) add("seed_deposit", "seed deposit", "blocked", noProgram);
  else if (!traderReady) add("seed_deposit", "seed deposit", "blocked", "hedger is not registered on Phoenix with trading capability (run register:hedger)");
  else add("seed_deposit", "seed deposit", "todo");

  // cross collateral
  if (o.collateralUsdc === 0n) add("move_collateral:0", "move_collateral to Phoenix (cross)", "blocked", "pass --collateral-usdc <amount>");
  else if (collateralMoved(s, o.collateralUsdc)) add("move_collateral:0", "move_collateral to Phoenix (cross)", "done", "collateral already on Phoenix");
  else if (!deployed) add("move_collateral:0", "move_collateral to Phoenix (cross)", "blocked", noProgram);
  else if (!traderReady) add("move_collateral:0", "move_collateral to Phoenix (cross)", "blocked", "hedger is not registered on Phoenix");
  else add("move_collateral:0", "move_collateral to Phoenix (cross)", "todo");

  // markets
  for (const r of o.rows) {
    const id = `add_market:${r.symbol}`;
    const m = s.markets.find((x) => x.symbol === r.symbol);
    if (m?.market) add(id, `add_market ${r.symbol}`, "done", "market exists");
    else if (!deployed) add(id, `add_market ${r.symbol}`, "blocked", noProgram);
    else if (o.phoenixMissing.has(r.symbol)) add(id, `add_market ${r.symbol}`, "blocked", "Phoenix identity unavailable or failed the cross-check");
    else add(id, `add_market ${r.symbol}`, "todo");
  }

  // isolated subaccounts
  const subs = new Map<number, string>();
  for (const r of o.rows) if (r.isolatedSub > 0 && !subs.has(r.isolatedSub)) subs.set(r.isolatedSub, r.symbol);
  for (const [sub, symbol] of [...subs].sort((a, b) => a[0] - b[0])) {
    const id = `move_collateral:${sub}`;
    const label = `move_collateral to isolated sub ${sub} (${symbol})`;
    const exists = s.isolated.find((i) => i.sub === sub)?.exists;
    if (o.isolatedUsdc === 0n) add(id, label, "blocked", "pass --isolated-usdc <amount> (> 0)");
    else if (exists) add(id, label, "done", "subaccount exists");
    else if (!deployed) add(id, label, "blocked", noProgram);
    else add(id, label, "todo");
  }

  // first risk push per market
  for (const r of o.rows) {
    const id = `set_risk:${r.symbol}`;
    const m = s.markets.find((x) => x.symbol === r.symbol)?.market;
    if (!m) add(id, `set_risk_params ${r.symbol}`, deployed ? "todo" : "blocked", deployed ? "after add_market" : noProgram);
    else if (!riskPushNeeded(r, m, s.nowSecs)) add(id, `set_risk_params ${r.symbol}`, "done", "params already pushed and fresh");
    else add(id, `set_risk_params ${r.symbol}`, "todo");
  }

  // series
  const byAddr = new Map(s.series.map((x) => [x.address, x.series]));
  for (const r of o.rows) {
    const m = s.markets.find((x) => x.symbol === r.symbol)?.market;
    const live = m ? liveSeriesOf(m).map((a) => byAddr.get(a)).filter((x): x is Series => !!x) : [];
    const missing = m ? missingSeriesKinds(live, s.nowSecs) : [...SERIES_KINDS];
    for (const k of SERIES_KINDS) {
      const id = `series:${r.symbol}:${k}`;
      const label = `create_series ${r.symbol} ${k}`;
      if (m && !missing.includes(k)) add(id, label, "done", "live series exists");
      else if (!deployed) add(id, label, "blocked", noProgram);
      else add(id, label, "todo");
    }
  }

  // lookup table
  if (o.lookupTable === "complete") add("lookup_table", "address lookup table", "done", "holds every address the protocol needs");
  else if (o.lookupTable === "no-authority") add("lookup_table", "address lookup table", "blocked", "needs the keeper keypair as table authority (--keeper-keypair); or skip: the keeper builds its own table on first start");
  else if (!deployed) add("lookup_table", "address lookup table", "blocked", noProgram);
  else add("lookup_table", "address lookup table", "todo", o.lookupTable === "incomplete" ? "extend with missing addresses" : "create and fill");

  // demo wallet
  const enoughSol = o.demoSolLamports === 0n || o.demo.sol >= (o.demoSolLamports * 9n) / 10n;
  const enoughUsdc = o.demoUsdc === 0n || o.demo.usdc >= (o.demoUsdc * 9n) / 10n;
  if (o.demoSolLamports === 0n && o.demoUsdc === 0n) add("demo_wallet", "demo wallet", "blocked", "pass --demo-sol / --demo-usdc");
  else if (enoughSol && enoughUsdc) add("demo_wallet", "demo wallet", "done", "funded");
  else add("demo_wallet", "demo wallet", "todo");

  return steps;
}

export const nextStep = (plan: PlannedStep[]): PlannedStep | undefined => plan.find((p) => p.status !== "done");
export const pending = (plan: PlannedStep[]) => plan.filter((p) => p.status !== "done");

export type { Address };
