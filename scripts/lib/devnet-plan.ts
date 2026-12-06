/**
 * Idempotency planner for init-devnet: given what is on the devnet cluster and what the operator asked for,
 * decide per step whether it is done, still to do, or blocked. Pure. The runner re-reads the chain before
 * every step and asks again.
 *
 * Order (the runner follows it): keys, test_usdc, init_config, init_vault, init_mark_mirror (+ set_mark_relayer),
 * post_marks, mint_seed, seed_deposit, add_market x10, create_series x20, lookup_table, demo_wallet.
 * There is no Phoenix hedger, no collateral move and no risk push here: the devnet build does not hedge
 * (N4) and the keeper pushes risk params from its first tick.
 */
import { TOKEN_PROGRAM, UNWICKED_PROGRAM_ID, liveSeriesOf } from "@unwicked/sdk";
import type { Series } from "@unwicked/sdk";
import { mirrorBySymbol } from "./devnet.ts";
import type { DevnetState } from "./devnet-state.ts";
import type { LaunchMarket } from "./markets.ts";
import { type LookupTableStatus, type PlannedStep, type StepStatus, SERIES_KINDS, missingSeriesKinds } from "./plan.ts";

export interface MarksAvailability {
  /** Launch symbols whose mainnet mark can be posted now. */
  postable: readonly string[];
  /** Why the others cannot (per symbol). */
  skipped: readonly { symbol: string; reason: string }[];
  /** Set when the mainnet read itself failed: nothing can be posted. */
  unavailable?: string;
}

export interface DevnetPlanOptions {
  rows: readonly LaunchMarket[];
  keeper?: string;
  riskAuthority?: string;
  /** Why the keeper / risk authority keys are not acceptable for init_config (see keys.ts); empty = fine. */
  authorityProblems?: readonly string[];
  deployer: string;
  /** Key files that do not exist yet (names only); `--send` creates them. */
  missingKeyFiles: readonly string[];
  /** The test USDC mint's faucet (mint authority) public key. */
  faucet?: string;
  /** The test USDC mint address this run uses. */
  testMint?: string;
  seedUsdc: bigint;
  demoSolLamports: bigint;
  demoUsdc: bigint;
  lookupTable: LookupTableStatus;
  marks: MarksAvailability;
  /** Reasons a send must not start (cluster, mark window); the runner shows them first. */
  configProblems?: readonly string[];
}

export function planDevnetSteps(s: DevnetState, o: DevnetPlanOptions): PlannedStep[] {
  const steps: PlannedStep[] = [];
  const add = (id: string, label: string, status: StepStatus, reason?: string) => steps.push({ id, label, status, reason });
  const deployed = s.program.deployed;
  const noProgram = "program not deployed on this cluster";
  const mint = s.testMint;

  // keys (local files)
  if (o.missingKeyFiles.length === 0) add("keys", "key files", "done", "faucet, test USDC mint, keeper, risk authority and demo keypairs exist");
  else add("keys", "key files", "todo", `create ${o.missingKeyFiles.join(", ")} (mode 600, never printed)`);

  // test USDC mint
  if (!o.faucet) add("test_usdc", "test USDC mint", "blocked", "faucet key unavailable");
  else if (mint.exists && mint.owner === TOKEN_PROGRAM && mint.mintAuthority === o.faucet && mint.decimals === 6 && mint.freezeAuthority === null) add("test_usdc", "test USDC mint", "done", "classic Token mint, 6 decimals, authority is the faucet, no freeze authority");
  else if (mint.exists) add("test_usdc", "test USDC mint", "blocked", `mint account exists but is not a classic SPL Token mint with 6 decimals, the faucet as authority and no freeze authority (owner ${mint.owner ?? "?"}, authority ${mint.mintAuthority ?? "none"}, decimals ${mint.decimals ?? "?"}, freeze ${mint.freezeAuthority ?? "none"})`);
  else add("test_usdc", "test USDC mint", "todo");

  // config
  if (s.config) {
    if (o.testMint && s.config.usdcMint !== o.testMint) add("init_config", "init_config", "blocked", `Config already uses USDC mint ${s.config.usdcMint}, not this run's test mint ${o.testMint} (the mint is permanent in Config)`);
    else add("init_config", "init_config", "done", "Config exists");
  } else if (!deployed) add("init_config", "init_config", "blocked", noProgram);
  else if (s.program.upgradeAuthority !== o.deployer) add("init_config", "init_config", "blocked", `upgrade authority is ${s.program.upgradeAuthority ?? "none"}, not the deployer`);
  else if (o.configProblems?.length) add("init_config", "init_config", "blocked", o.configProblems.join("; "));
  else if (!o.keeper || !o.riskAuthority) add("init_config", "init_config", "blocked", "keeper / risk authority keys not known yet");
  else if (o.authorityProblems?.length) add("init_config", "init_config", "blocked", o.authorityProblems.join("; "));
  else add("init_config", "init_config", "todo", mint.exists ? undefined : "after test_usdc");

  // vault
  if (s.vault) add("init_vault", "init_vault", "done", "Vault exists");
  else if (!deployed) add("init_vault", "init_vault", "blocked", noProgram);
  else add("init_vault", "init_vault", "todo");

  // mirror
  if (s.mirror && s.mirrorOwner === UNWICKED_PROGRAM_ID) add("init_mark_mirror", "init_mark_mirror", "done", `mirror exists, relayer ${s.mirror.relayer}`);
  else if (s.mirror) add("init_mark_mirror", "init_mark_mirror", "blocked", `the mirror PDA is owned by ${s.mirrorOwner}, not the program`);
  else if (!deployed) add("init_mark_mirror", "init_mark_mirror", "blocked", noProgram);
  else if (!o.keeper) add("init_mark_mirror", "init_mark_mirror", "blocked", "the relayer (keeper) key is not known yet");
  else add("init_mark_mirror", "init_mark_mirror", "todo");
  if (s.mirror && o.keeper && s.mirror.relayer !== o.keeper) add("set_mark_relayer", "set_mark_relayer", "todo", `relayer is ${s.mirror.relayer}, expected the keeper ${o.keeper}`);

  // first post
  const mirrorHas = (sym: string) => !!mirrorBySymbol(s.mirror?.entries ?? [], sym);
  const allMirrored = o.rows.every((r) => mirrorHas(r.symbol));
  if (allMirrored) add("post_marks", "post_marks (first Phoenix mainnet marks)", "done", `${o.rows.length} markets in the mirror`);
  else if (!deployed) add("post_marks", "post_marks (first Phoenix mainnet marks)", "blocked", noProgram);
  else if (o.marks.unavailable) add("post_marks", "post_marks (first Phoenix mainnet marks)", "blocked", `mainnet marks unavailable: ${o.marks.unavailable}`);
  else if (o.marks.postable.length === 0) add("post_marks", "post_marks (first Phoenix mainnet marks)", "blocked", "no Phoenix mainnet mark is fresh enough to post");
  else add("post_marks", "post_marks (first Phoenix mainnet marks)", "todo", `${o.marks.postable.length} of ${o.rows.length} markets postable now${o.marks.skipped.length ? `; skipped: ${o.marks.skipped.map((x) => x.symbol).join(", ")}` : ""}`);

  // test USDC for the seed
  const haveSeed = s.deployerShares > 0n || s.deployerUsdc >= o.seedUsdc;
  if (haveSeed) add("mint_seed", "mint seed test USDC to the deployer", "done", s.deployerShares > 0n ? "vault already seeded" : "deployer holds the seed amount");
  else if (o.seedUsdc === 0n) add("mint_seed", "mint seed test USDC to the deployer", "blocked", "pass --seed-usdc <amount>");
  else add("mint_seed", "mint seed test USDC to the deployer", "todo", mint.exists ? undefined : "after test_usdc");

  // seed deposit
  if (s.deployerShares > 0n) add("seed_deposit", "seed deposit", "done", `deployer holds ${s.deployerShares} share units`);
  else if (o.seedUsdc === 0n) add("seed_deposit", "seed deposit", "blocked", "pass --seed-usdc <amount>");
  else if (!deployed) add("seed_deposit", "seed deposit", "blocked", noProgram);
  else add("seed_deposit", "seed deposit", "todo");

  // markets
  for (const r of o.rows) {
    const id = `add_market:${r.symbol}`;
    const label = `add_market ${r.symbol}`;
    const m = s.markets.find((x) => x.symbol === r.symbol);
    if (m?.market) add(id, label, "done", "market exists");
    else if (!deployed) add(id, label, "blocked", noProgram);
    else if (mirrorHas(r.symbol)) add(id, label, "todo");
    else if (o.marks.postable.includes(r.symbol)) add(id, label, "todo", "after post_marks");
    else add(id, label, "blocked", `no mirror entry and no postable mainnet mark: ${o.marks.skipped.find((x) => x.symbol === r.symbol)?.reason ?? "unavailable"}`);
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
  else if (o.lookupTable === "no-authority") add("lookup_table", "address lookup table", "blocked", "needs the keeper keypair as table authority (--keeper-keypair)");
  else if (!deployed) add("lookup_table", "address lookup table", "blocked", noProgram);
  else add("lookup_table", "address lookup table", "todo", o.lookupTable === "incomplete" ? "extend with missing addresses" : "create and fill");

  // demo wallet
  const enoughSol = o.demoSolLamports === 0n || s.demo.sol >= (o.demoSolLamports * 9n) / 10n;
  const enoughUsdc = o.demoUsdc === 0n || s.demo.usdc >= o.demoUsdc;
  if (o.demoSolLamports === 0n && o.demoUsdc === 0n) add("demo_wallet", "demo wallet", "blocked", "pass --demo-sol / --demo-usdc");
  else if (enoughSol && enoughUsdc) add("demo_wallet", "demo wallet", "done", "funded");
  else if (!deployed) add("demo_wallet", "demo wallet", "todo", "SOL now, test USDC once the mint exists");
  else add("demo_wallet", "demo wallet", "todo");

  return steps;
}

