/**
 * Mainnet initialisation, step by step and idempotent. Every step reads the chain first and skips what is done.
 *
 *   pnpm init:mainnet [flags]              # dry run (default): plan, instruction summaries, simulation of the next step
 *   pnpm init:mainnet --send --yes [flags] # execute
 *
 * Order: init_config, init_vault, init_hedger, seed deposit, move_collateral (cross), add_market x10,
 * move_collateral (isolated subaccounts), first set_risk_params per market, first daily + weekly series per market,
 * address lookup table, demo wallet. The seed deposit goes before add_market: with no market registered the deposit's
 * refresh_nav has nothing to price. (refresh_nav counts a not-yet-created isolated subaccount trader as 0, so the order
 * is harmless either way; this one just keeps the first deposit trivial.)
 *
 * Flags (env in brackets):
 *   --rpc [RPC_URL]                      --deployer-keypair [DEPLOYER_KEYPAIR_PATH]
 *   --keeper [KEEPER_PUBKEY]             --risk-authority [RISK_AUTHORITY_PUBKEY]
 *   --keeper-keypair [KEEPER_KEYPAIR_PATH]   the lookup table's authority (the keeper extends it later)
 *   --seed-usdc 100  --collateral-usdc 60  --isolated-usdc 10   (USDC; seed >= collateral + isolated x subaccounts)
 *   --demo-sol 0.05  --demo-usdc 50  --demo-keypair [DEMO_KEYPAIR_PATH]
 *   --lookup-table [LOOKUP_TABLE_ADDRESS]  --phoenix-api [PHOENIX_API_BASE]  --saved-markets <file>
 *   --only <step id prefix>  --out-dir <dir>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  getAddressDecoder,
  getAddressEncoder,
} from "@solana/kit";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import {
  type Protocol,
  UNWICKED_PROGRAM_ID,
  associatedTokenPda,
  buildLookupTableIxs,
  configPda,
  createAtaIdempotentIx,
  depositTx,
  fetchPhoenixContext,
  hedgerPda,
  lookupTableAddresses,
  marketPda,
  moveCollateralTx,
  setComputeUnitLimitIx,
  shareMintPda,
  vaultPda,
  vaultUsdcPda,
  PHOENIX_PROD,
} from "@unwicked/sdk";
import { PacedHttp, OracleSource, decideRiskParams, realisedVolAnnualised } from "../services/keeper/src/oracle.ts";
import { planSeries } from "../services/keeper/src/scheduler.ts";
import { createSeriesIx, extendLookupTableIx, setRiskParamsIx } from "../services/keeper/src/ix.ts";
import { parseLookupTable } from "../services/keeper/src/alt.ts";
import { fmtSol, fmtUsdc, has, parseArgs, rpcHost, solToLamports, str, usdcToMicro } from "./lib/args.ts";
import {
  type SolRpc,
  type Tables,
  createRpc,
  expandHome,
  explorerAcct,
  explorerTx,
  getAccount,
  loadSigner,
  sendAndConfirm,
  simulate,
} from "./lib/chain.ts";
import {
  DEFAULT_DEMO_KEYPAIR,
  DEFAULT_DEPLOYER_KEYPAIR,
  DEFAULT_KEEPER_KEYPAIR,
  DEFAULT_RPC,
  DEPLOYER,
  PHOENIX_API,
  RENT_LAMPORTS_PER_BYTE,
  USDC_MINT,
  rentExempt,
} from "./lib/constants.ts";
import { estimateInitSol } from "./lib/funding.ts";
import { type DeploymentsFile, checkRecordedHash, mergeDeployments } from "./lib/deployments.ts";
import { validateAuthorities } from "./lib/keys.ts";
import { checkAgainstMap } from "./lib/perp-map.ts";
import { addMarketIx, initConfigIx, initHedgerIx, initVaultIx, setComputeUnitPriceIx, systemTransferIx, transferCheckedIx } from "./lib/ixs.ts";
import {
  DEFAULTS,
  LAUNCH_MARKETS,
  type PhoenixMarketInfo,
  buildAddMarketValues,
  crossCheckPhoenix,
  isolatedSubsOf,
  launchSymbols,
  parsePhoenixMarkets,
  stepLots,
  validateAddMarket,
  validateTable,
} from "./lib/markets.ts";
import { type LookupTableStatus, type PlannedStep, planSteps } from "./lib/plan.ts";
import { fetchMarkUsd, fetchPhoenixMarkets, programName } from "./lib/phoenix.ts";
import { type OnchainState, readDeployerAssets, readOnchain } from "./lib/state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const depFilePath = resolve(here, "..", "deployments", "mainnet.json");
const args = parseArgs(process.argv.slice(2));
const send = has(args, "send");
const yes = has(args, "yes");
const only = str(args, "only");
const rpcUrl = str(args, "rpc", "RPC_URL", DEFAULT_RPC)!;
const phoenixApi = (str(args, "phoenix-api", "PHOENIX_API_BASE", PHOENIX_API) ?? PHOENIX_API).replace(/\/$/, "");
const deployerPath = str(args, "deployer-keypair", "DEPLOYER_KEYPAIR_PATH", DEFAULT_DEPLOYER_KEYPAIR)!;
const keeperPath = str(args, "keeper-keypair", "KEEPER_KEYPAIR_PATH", DEFAULT_KEEPER_KEYPAIR)!;
const demoPath = str(args, "demo-keypair", "DEMO_KEYPAIR_PATH", DEFAULT_DEMO_KEYPAIR)!;
const riskPath = str(args, "risk-authority-keypair", "RISK_AUTHORITY_KEYPAIR_PATH", join(dirname(DEFAULT_KEEPER_KEYPAIR), "risk-authority.json"))!;
const priorityFee = BigInt(str(args, "priority-fee", "PRIORITY_FEE_MICRO_LAMPORTS", "5000")!);
if (priorityFee < 0n || priorityFee > 200_000n) {
  console.error("ERROR: --priority-fee must be 0..=200000 micro-lamports per compute unit");
  process.exit(1);
}
const keeperPub = str(args, "keeper", "KEEPER_PUBKEY");
const riskPub = str(args, "risk-authority", "RISK_AUTHORITY_PUBKEY");
const outDir = resolve(str(args, "out-dir") ?? join(here, "out"));
const savedMarketsPath = resolve(str(args, "saved-markets") ?? join(here, "data", "phoenix-launch-markets.json"));
const seedUsdc = usdcToMicro(str(args, "seed-usdc") ?? "0");
const collateralUsdc = usdcToMicro(str(args, "collateral-usdc") ?? "0");
const isolatedUsdc = usdcToMicro(str(args, "isolated-usdc") ?? "10");
const demoSol = solToLamports(str(args, "demo-sol") ?? "0.05");
const demoUsdc = usdcToMicro(str(args, "demo-usdc") ?? "50"); // a demo trade is $15 of margin plus its fee

const out = (s = "") => console.log(s);
const ix8 = Object.fromEntries((idl.instructions as { name: string; discriminator: number[] }[]).map((i) => [Buffer.from(i.discriminator).toString("hex"), i.name]));

interface BuiltTx {
  label: string;
  ixs: Instruction[];
  tables?: Tables;
  /** Called with the signature once the transaction confirmed. */
  after?: (sig: string) => void;
}
type Built = { txs: BuiltTx[] } | { skip: string };

interface StepRecord {
  id: string;
  label: string;
  status: "done" | "sent" | "planned" | "blocked" | "skipped" | "failed";
  reason?: string;
  signatures: string[];
  links: string[];
}

// ------------------------------------------------------------------ helpers

const addrDec = getAddressDecoder();
const addrEnc = getAddressEncoder();

/** Public key of a keypair file without ever printing or returning the secret half. */
async function keypairAddress(path: string): Promise<Address | undefined> {
  try {
    const b = Uint8Array.from(JSON.parse(readFileSync(expandHome(path), "utf8")) as number[]);
    if (b.length !== 64) return undefined;
    // throws unless the secret half really derives the stored public half
    return (await createKeyPairSignerFromBytes(b)).address;
  } catch {
    return undefined;
  }
}

function describeIx(ix: Instruction): string {
  const prog = ix.programAddress === UNWICKED_PROGRAM_ID ? "unwicked" : programName(ix.programAddress);
  const name = ix.programAddress === UNWICKED_PROGRAM_ID && ix.data ? (ix8[Buffer.from(ix.data.slice(0, 8)).toString("hex")] ?? "?") : "";
  return `${prog}${name ? `.${name}` : ""}  ${ix.accounts?.length ?? 0} accounts  ${ix.data?.length ?? 0} data bytes`;
}

function protocolFrom(st: OnchainState, phoenix: Awaited<ReturnType<typeof fetchPhoenixContext>>): Protocol {
  if (!st.config || !st.vault) throw new Error("Config/Vault not on chain yet");
  const markets = st.config.markets.slice(0, st.config.marketCount).map((addr) => {
    const m = st.markets.find((x) => x.address === addr)?.market;
    if (!m) throw new Error(`market ${addr} is in Config but not one of the launch symbols`);
    return { address: addr, market: m };
  });
  return { config: st.config, vault: st.vault, markets, phoenix };
}

const record = (steps: StepRecord[], id: string) => steps.find((s) => s.id === id)!;

/** Every init transaction carries a modest priority fee (--priority-fee micro-lamports per CU, default 5000; 0 = none). */
const withPriority = (ixs: Instruction[]): Instruction[] => (priorityFee > 0n ? [setComputeUnitPriceIx(priorityFee), ...ixs] : ixs);

// --------------------------------------------------------------------- main

async function main() {
  if (send && !yes) throw new Error("--send needs --yes. Nothing was sent.");
  const startedAt = new Date().toISOString();
  const tableProblems = validateTable(LAUNCH_MARKETS);
  if (tableProblems.length) throw new Error(`launch table invalid:\n  ${tableProblems.join("\n  ")}`);

  const rpc = createRpc(rpcUrl);
  const deployer: TransactionSigner = send ? await loadSigner(deployerPath) : createNoopSigner(DEPLOYER);
  if (deployer.address !== DEPLOYER) throw new Error(`deployer keypair is ${deployer.address}, expected ${DEPLOYER}`);

  out(`mode:       ${send ? "SEND" : "DRY RUN (nothing is sent, no account is created)"}`);
  out(`rpc:        ${rpcHost(rpcUrl)}`);
  out(`program:    ${UNWICKED_PROGRAM_ID}`);
  out(`deployer:   ${DEPLOYER}`);
  out(`keeper:     ${keeperPub ?? "(unset: KEEPER_PUBKEY)"}`);
  out(`risk auth.: ${riskPub ?? "(unset: RISK_AUTHORITY_PUBKEY)"}`);

  // ---- Phoenix identity: live list, cross-checked against the committed snapshot
  let live: PhoenixMarketInfo[] | undefined;
  let phoenixNote = "";
  try {
    live = await fetchPhoenixMarkets(phoenixApi);
  } catch (e) {
    phoenixNote = (e as Error).message;
  }
  const savedRaw = JSON.parse(readFileSync(savedMarketsPath, "utf8")) as { markets?: unknown[] } | unknown[];
  const saved = parsePhoenixMarkets(Array.isArray(savedRaw) ? savedRaw : savedRaw.markets);
  const phoenixMissing = new Set<string>();
  out("");
  if (!live) {
    out(`Phoenix markets: UNAVAILABLE (${phoenixNote}); add_market is blocked.`);
    for (const r of LAUNCH_MARKETS) phoenixMissing.add(r.symbol);
  } else {
    const problems = crossCheckPhoenix(LAUNCH_MARKETS, live, saved);
    out(`Phoenix markets: ${live.length} listed; cross-check against ${savedMarketsPath}: ${problems.length ? `${problems.length} PROBLEM(S)` : "ok"}`);
    for (const p of problems) {
      out(`  ! ${p}`);
      phoenixMissing.add(p.split(":")[0]!);
    }
  }
  const liveBySym = new Map((live ?? []).map((m) => [m.symbol, m]));

  // ---- chain state
  const subs = isolatedSubsOf(LAUNCH_MARKETS).map((x) => x.sub);
  const readState = () => readOnchain(rpc, { symbols: launchSymbols, isolatedSubs: subs });
  let st = await readState();
  const assets = await readDeployerAssets(rpc, DEPLOYER, USDC_MINT);

  const demoAddr = await keypairAddress(demoPath);
  const demoBal = async () => {
    if (!demoAddr) return { sol: 0n, usdc: 0n };
    const [ata] = await associatedTokenPda(demoAddr, USDC_MINT);
    const acc = await getAccount(rpc, ata);
    const bal = await rpc.getBalance(demoAddr, { commitment: "confirmed" }).send();
    return { sol: bal.value, usdc: acc && acc.data.length >= 72 ? new DataView(acc.data.buffer, acc.data.byteOffset).getBigUint64(64, true) : 0n };
  };

  // ---- lookup table
  const keeperAddr = await keypairAddress(keeperPath);
  const authorityProblems = validateAuthorities({
    deployer: DEPLOYER,
    keeper: keeperPub,
    riskAuthority: riskPub,
    keeperFileAddress: keeperAddr,
    riskFileAddress: await keypairAddress(riskPath),
    keeperPath,
    riskPath,
  });
  let lutAddress: Address | undefined = (str(args, "lookup-table", "LOOKUP_TABLE_ADDRESS") as Address | undefined) ?? readLatest().lookupTable;
  let phoenixCtx: Awaited<ReturnType<typeof fetchPhoenixContext>> | undefined;
  let perpMap: ReturnType<typeof getAccount> | undefined;
  const getPhoenixCtx = async () => (phoenixCtx ??= await fetchPhoenixContext(rpc as any, PHOENIX_PROD));

  async function lutStatus(state: OnchainState): Promise<LookupTableStatus> {
    if (!lutAddress) return keeperAddr || !send ? "missing" : "no-authority";
    const acc = await getAccount(rpc, lutAddress);
    if (!acc) return "missing";
    if (!state.config || !state.vault) return "incomplete";
    const wanted = await lookupTableAddresses(protocolFrom(state, await getPhoenixCtx()));
    const have = new Set(parseLookupTable(acc.data).addresses);
    return wanted.every((a) => have.has(a)) ? "complete" : "incomplete";
  }
  // a missing keeper keypair cannot be the lookup table authority
  const keeperUsable = !!keeperAddr && (!keeperPub || keeperAddr === keeperPub);

  const planOpts = async (state: OnchainState) => {
    let lt = await lutStatus(state);
    if (lt === "missing" && !keeperUsable) lt = "no-authority";
    return {
      rows: LAUNCH_MARKETS,
      keeper: keeperPub,
      riskAuthority: riskPub,
      authorityProblems,
      deployer: DEPLOYER as string,
      seedUsdc,
      collateralUsdc,
      isolatedUsdc,
      demoSolLamports: demoSol,
      demoUsdc,
      lookupTable: lt,
      demo: await demoBal(),
      phoenixMissing,
    };
  };

  let plan = planSteps(st, await planOpts(st));
  printPlan(plan);

  // ---- funding
  const rentProbe = await probeRent(rpc);
  const est = estimateInitSol({
    rent: rentProbe,
    markets: LAUNCH_MARKETS.length,
    seriesPerMarket: 2,
    isolatedSubs: subs.length,
    lookupTableAddresses: 100,
    demoLamports: demoSol,
  });
  out("");
  out("Funding for this run (program deploy rent is separate, see DEPLOY.md):");
  for (const i of est.items) out(`  ${fmtSol(i.lamports).padStart(14)} SOL  ${i.label}`);
  out(`  ${fmtSol(est.total).padStart(14)} SOL  total (plus 20% buffer: ${fmtSol((est.total * 12n) / 10n)})`);
  out(`  ${fmtUsdc(seedUsdc + demoUsdc).padStart(14)} USDC  seed ${fmtUsdc(seedUsdc)} + demo ${fmtUsdc(demoUsdc)}`);
  out(`Deployer holds ${fmtSol(assets.sol)} SOL and ${fmtUsdc(assets.usdc)} USDC.`);
  const isoTotal = isolatedUsdc * BigInt(subs.length);
  const fundingProblems: string[] = [];
  if (seedUsdc > 0n && seedUsdc < collateralUsdc + isoTotal) fundingProblems.push(`seed ${fmtUsdc(seedUsdc)} < collateral ${fmtUsdc(collateralUsdc)} + isolated ${fmtUsdc(isoTotal)}`);
  const configMissing = !st.config;
  if (configMissing && assets.sol < (est.total * 12n) / 10n) fundingProblems.push(`deployer SOL ${fmtSol(assets.sol)} < estimate with buffer ${fmtSol((est.total * 12n) / 10n)}`);
  if (!st.shareSupply && assets.usdc < seedUsdc + demoUsdc) fundingProblems.push(`deployer USDC ${fmtUsdc(assets.usdc)} < seed + demo ${fmtUsdc(seedUsdc + demoUsdc)}`);
  for (const p of fundingProblems) out(`  ! ${p}`);

  const records: StepRecord[] = plan.map((p) => ({ id: p.id, label: p.label, status: p.status === "done" ? "done" : p.status === "blocked" ? "blocked" : "planned", reason: p.reason, signatures: [], links: [] }));

  // ---------------------------------------------------------------- builders
  const oracle = new OracleSource(phoenixApi, "https://www.deribit.com/api/v2", new PacedHttp(1000));
  const markCache = new Map<string, number>();
  const mark = async (symbol: string) => {
    if (!markCache.has(symbol)) markCache.set(symbol, await fetchMarkUsd(phoenixApi, symbol));
    return markCache.get(symbol)!;
  };

  async function build(id: string, state: OnchainState): Promise<Built> {
    const [kind, a, b] = id.split(":");
    switch (kind) {
      case "init_config": {
        if (!keeperPub || !riskPub) return { skip: "KEEPER_PUBKEY and RISK_AUTHORITY_PUBKEY are required" };
        if (authorityProblems.length) return { skip: `keeper / risk authority keys refused (they are permanent): ${authorityProblems.join("; ")}` };
        const ix = await initConfigIx(deployer, USDC_MINT, {
          riskAuthority: riskPub,
          keeper: keeperPub,
          markFreshSlots: DEFAULTS.markFreshSlots,
          cacheFreshSlots: DEFAULTS.cacheFreshSlots,
          navFreshSlots: DEFAULTS.navFreshSlots,
          paramsStaleSecs: DEFAULTS.paramsStaleSecs,
          stressCapBps: DEFAULTS.stressCapBps,
        });
        return { txs: [{ label: "init_config", ixs: [ix] }] };
      }
      case "init_vault":
        return { txs: [{ label: "init_vault", ixs: [setComputeUnitLimitIx(400_000), await initVaultIx(deployer, USDC_MINT)] }] };
      case "init_hedger":
        return { txs: [{ label: "init_hedger", ixs: [await initHedgerIx(deployer)] }] };
      case "seed_deposit": {
        if (!state.config || !state.vault) return { skip: "needs Config and Vault on chain" };
        const protocol = protocolFrom(state, await getPhoenixCtx());
        const ixs = await depositTx({ user: deployer, protocol, usdcAmount: seedUsdc, minShares: (seedUsdc * 99n) / 100n, fresh: { currentSlot: 0n, caches: [] } }); // no live series yet: nothing to refresh
        return { txs: [{ label: `deposit ${fmtUsdc(seedUsdc)} USDC`, ixs }] };
      }
      case "move_collateral": {
        if (!state.config || !state.vault) return { skip: "needs Config and Vault on chain" };
        const sub = Number(a);
        const protocol = protocolFrom(state, await getPhoenixCtx());
        const amount = sub === 0 ? collateralUsdc : isolatedUsdc;
        const ixs = await moveCollateralTx({ signer: deployer, protocol, amount, toPhoenix: true, sub });
        return { txs: [{ label: `move ${fmtUsdc(amount)} USDC to Phoenix sub ${sub}`, ixs }] };
      }
      case "add_market": {
        const row = LAUNCH_MARKETS.find((r) => r.symbol === a)!;
        const ph = liveBySym.get(row.symbol);
        if (!ph) return { skip: `${row.symbol}: no Phoenix identity` };
        const lots = stepLots(row.maxStepNotionalUsd, await mark(row.symbol), ph.baseLotsDecimals);
        const ctxPh = await getPhoenixCtx();
        const mapAcc = await (perpMap ??= getAccount(rpc, ctxPh.perpAssetMap));
        if (!mapAcc) return { skip: `${row.symbol}: Phoenix PerpAssetMap ${ctxPh.perpAssetMap} not found` };
        const chk = checkAgainstMap(mapAcc.data, { symbol: row.symbol, marketPubkey: ph.marketPubkey, tickSize: ph.tickSize, baseLotsDecimals: ph.baseLotsDecimals, assetId: ph.assetId });
        if (chk.problems.length || !chk.entry) return { skip: `REFUSED, market identity is immutable: ${chk.problems.join("; ")}` };
        const values = buildAddMarketValues(row, ph, lots, chk.entry.slot);
        const bad = validateAddMarket(values);
        if (bad.length) return { skip: `${row.symbol}: ${bad.join("; ")}` };
        const { ix } = await addMarketIx(deployer, values);
        return { txs: [{ label: `add_market ${row.symbol} (${values.maxLev}x, step ${lots} lots, PerpAssetMap slot ${values.assetIndex})`, ixs: [ix] }] };
      }
      case "set_risk": {
        const row = LAUNCH_MARKETS.find((r) => r.symbol === a)!;
        const ms = state.markets.find((m) => m.symbol === a);
        if (!ms?.market) return { skip: `${a}: market not on chain yet` };
        const nowMs = Date.now();
        let decision;
        try {
          const closes = await oracle.hourlyCloses(a!, nowMs);
          const iv = await oracle.atmIv(a!, nowMs).catch(() => undefined);
          const fundingPpm = await oracle.fundingPpm(a!, nowMs).catch(() => undefined);
          decision = decideRiskParams({ symbol: a!, market: ms.market, nowSecs: Math.floor(nowMs / 1000), realised: realisedVolAnnualised(closes), candles: closes.length, iv, fundingPpm, freshSecs: 0 });
        } catch (e) {
          return { skip: `${a}: oracle inputs unavailable (${(e as Error).message}); keeping the table's starting params` };
        }
        if ("skip" in decision) return { skip: `${a}: oracle skipped (${decision.skip}); keeping the table's starting params, the keeper takes over` };
        const p = decision.push;
        void row;
        const ix = await setRiskParamsIx(deployer, ms.address, {
          sigmaAtmPpm: p.sigmaAtmPpm,
          skewPutPpm: p.skewPutPpm,
          skewCallPpm: p.skewCallPpm,
          spreadBps: p.spreadBps,
          minFeeBps: p.minFeeBps,
          fundingPpmPerHour: p.fundingPpmPerHour,
        });
        return { txs: [{ label: `set_risk_params ${a} (sigma ${p.sigmaAtmPpm} ppm, funding ${p.fundingPpmPerHour})`, ixs: [ix] }] };
      }
      case "series": {
        const ms = state.markets.find((m) => m.symbol === a);
        if (!ms?.market || !state.config) return { skip: `${a}: market not on chain yet` };
        const live = state.series.filter((x) => x.series.market === ms.address).map((x) => ({ expiryTs: Number(x.series.expiryTs), kind: x.series.kind }));
        const planned = planSeries({ now: state.nowSecs, markets: [{ symbol: a!, address: ms.address, live }], events: [], earnings: [], totalLive: state.config.totalLiveSeries }).filter((p) => p.tag === b);
        const p = planned[0];
        if (!p) return { skip: `${a} ${b}: nothing to create (slots full or calendar says no)` };
        const ph = await getPhoenixCtx();
        const { ix } = await createSeriesIx(deployer, ms.address, { perpAssetMap: ph.perpAssetMap, globalConfig: ph.globalConfig }, {
          expiryTs: p.expiryTs,
          kind: p.kind,
          label: p.label,
          eventTs: p.eventTs,
          eventVarPpm: p.eventVarPpm,
          saleCutoffSecs: p.saleCutoffSecs,
        });
        return { txs: [{ label: `create_series ${a} ${p.label} (expiry ${new Date(p.expiryTs * 1000).toISOString()})`, ixs: [setComputeUnitLimitIx(300_000), ix] }] };
      }
      case "lookup_table": {
        if (!state.config || !state.vault) return { skip: "needs Config and Vault on chain" };
        const protocol = protocolFrom(state, await getPhoenixCtx());
        const wanted = await lookupTableAddresses(protocol);
        const authority: TransactionSigner = send ? await loadSigner(keeperPath) : createNoopSigner((keeperPub ?? DEPLOYER) as Address);
        if (send && keeperPub && authority.address !== keeperPub) return { skip: `keeper keypair is ${authority.address}, expected ${keeperPub}` };
        const txs: BuiltTx[] = [];
        let table = lutAddress;
        let have: Address[] = [];
        if (table) {
          const acc = await getAccount(rpc, table);
          if (acc) have = parseLookupTable(acc.data).addresses;
          else table = undefined;
        }
        if (!table) {
          const recentSlot = (await rpc.getSlot({ commitment: "finalized" }).send()) as bigint;
          const built = await buildLookupTableIxs({ authority, payer: deployer, recentSlot, addresses: [] });
          table = built.lookupTable;
          txs.push({ label: `create lookup table ${table}`, ixs: [built.create], after: () => { lutAddress = table; writeLatest({ lookupTable: table }); } });
        }
        const held = new Set(have);
        const missing = wanted.filter((x) => !held.has(x));
        for (let i = 0; i < missing.length; i += 20) {
          const chunk = missing.slice(i, i + 20);
          txs.push({ label: `extend lookup table +${chunk.length}`, ixs: [extendLookupTableIx(table, authority, deployer, chunk)] });
        }
        lutAddress = table;
        return { txs };
      }
      case "demo_wallet": {
        let demo: TransactionSigner;
        if (existsSync(expandHome(demoPath))) demo = send ? await loadSigner(demoPath) : createNoopSigner((await keypairAddress(demoPath))!);
        else if (send) demo = await generateDemoKeypair(demoPath);
        else return { skip: `would generate a new demo keypair at ${demoPath} (mode 600) and fund it` };
        const cur = await demoBal();
        const [demoAta] = await associatedTokenPda(demo.address, USDC_MINT);
        const [depAta] = await associatedTokenPda(DEPLOYER, USDC_MINT);
        const ixs: Instruction[] = [createAtaIdempotentIx(deployer, demoAta, demo.address, USDC_MINT)];
        if (cur.sol < demoSol) ixs.push(systemTransferIx(deployer, demo.address, demoSol - cur.sol));
        if (cur.usdc < demoUsdc) ixs.push(transferCheckedIx(deployer, depAta, USDC_MINT, demoAta, demoUsdc - cur.usdc, 6));
        return { txs: [{ label: `fund demo wallet ${demo.address}`, ixs }] };
      }
      default:
        return { skip: `no builder for ${id}` };
    }
  }

  // ----------------------------------------------------------------- run
  out("");
  const simulated = { done: false };
  const stepsToRun = () => plan.filter((p) => (only ? p.id.startsWith(only) : true));

  if (!send) {
    out("Planned transactions:");
    for (const p of stepsToRun()) {
      if (p.status === "done") continue;
      const rec = record(records, p.id);
      out("");
      out(`[${p.status}] ${p.label}${p.reason ? `  (${p.reason})` : ""}`);
      let built: Built;
      try {
        built = await build(p.id, st);
      } catch (e) {
        out(`  not built: ${(e as Error).message}`);
        continue;
      }
      if ("skip" in built) {
        out(`  not built: ${built.skip}`);
        continue;
      }
      for (const tx of built.txs) {
        out(`  tx: ${tx.label}`);
        for (const ix of tx.ixs) out(`      ${describeIx(ix)}`);
        if (!simulated.done && p.status === "todo") {
          simulated.done = true;
          const sim = await simulate(rpc, withPriority(tx.ixs), DEPLOYER, tx.tables);
          out(`  simulation: ${sim.ok ? `OK (${sim.unitsConsumed ?? "?"} CU)` : `FAILED ${sim.err}`}`);
          for (const l of sim.logs.slice(-6)) out(`      ${l}`);
        }
      }
      rec.status = "planned";
    }
    if (!simulated.done) out("\nNo transaction was simulated: the next step is blocked, or depends on state earlier steps create.");
    const file = writeOut(records, plan, startedAt, "dryrun", await addressesOf(st));
    out("");
    out(`Dry run complete. Record: ${file}`);
    return;
  }

  // ---- send
  const recordedFile = JSON.parse(readFileSync(depFilePath, "utf8")) as DeploymentsFile;
  const hashProblems = checkRecordedHash(recordedFile.executableHash, st.program.hash);
  out(`recorded build hash: ${recordedFile.executableHash ?? "(none)"}`);
  out(`deployed program hash: ${st.program.hash ?? "(not deployed)"}`);
  if (hashProblems.length) {
    out("Refusing to send:");
    for (const h of hashProblems) out(`  ${h}`);
    process.exitCode = 1;
    return;
  }
  const blocked = plan.filter((p) => p.status === "blocked" && (!only || p.id.startsWith(only)));
  if (blocked.length) {
    out("Refusing to send: blocked steps (fix the flags / prerequisites first):");
    for (const b of blocked) out(`  ${b.id}: ${b.reason}`);
    process.exitCode = 1;
    return;
  }
  if (fundingProblems.length) {
    out("Refusing to send: funding problems above.");
    process.exitCode = 1;
    return;
  }

  let failed = false;
  for (const p0 of stepsToRun()) {
    st = await readState();
    plan = planSteps(st, await planOpts(st));
    const p = plan.find((x) => x.id === p0.id)!;
    const rec = record(records, p.id);
    rec.reason = p.reason;
    if (p.status === "done") {
      rec.status = "done";
      out(`done     ${p.label}${p.reason ? ` (${p.reason})` : ""}`);
      continue;
    }
    if (p.status === "blocked") {
      rec.status = "blocked";
      out(`BLOCKED  ${p.label}: ${p.reason}`);
      failed = true;
      break;
    }
    let built: Built;
    try {
      built = await build(p.id, st);
    } catch (e) {
      rec.status = "failed";
      rec.reason = (e as Error).message;
      out(`FAILED   ${p.label}: ${rec.reason}`);
      failed = true;
      break;
    }
    if ("skip" in built) {
      rec.status = "skipped";
      rec.reason = built.skip;
      out(`skipped  ${p.label}: ${built.skip}`);
      continue;
    }
    try {
      for (const tx of built.txs) {
        const r = await sendAndConfirm(rpc, withPriority(tx.ixs), deployer, tx.tables);
        rec.signatures.push(r.signature);
        rec.links.push(explorerTx(r.signature));
        tx.after?.(r.signature);
        out(`sent     ${tx.label}\n         ${explorerTx(r.signature)}`);
      }
      rec.status = "sent";
    } catch (e) {
      rec.status = "failed";
      rec.reason = (e as Error).message;
      out(`FAILED   ${p.label}: ${rec.reason}`);
      out("Stopped. Fix the cause and re-run the same command: finished steps are skipped.");
      failed = true;
      break;
    }
  }

  st = await readState();
  const file = writeOut(records, plan, startedAt, "deploy", await addressesOf(st));
  const depFile = writeDeployments(st, records, lutAddress, failed);
  out("");
  out("Summary");
  for (const r of records) out(`  ${r.status.padEnd(8)} ${r.label}${r.signatures.length ? `  ${r.signatures.join(" ")}` : ""}`);
  out("");
  out(`Record: ${file}`);
  out(`Launch facts: ${depFile}  (commit this file: pnpm verify:onchain reads it)`);
  if (lutAddress) out(`Lookup table: ${lutAddress}  (keeper env LOOKUP_TABLE_ADDRESS=${lutAddress})`);
  out(failed ? "Run stopped early; see above." : "Next: start the keeper, then `pnpm verify:onchain` (it reads deployments/mainnet.json; add the deploy, register and smoke signatures there first).");
  process.exitCode = failed ? 1 : 0;

  // -------------------------------------------------------------- inner fns
  function printPlan(p: PlannedStep[]) {
    out("");
    out("Plan");
    for (const s of p) out(`  ${s.status.toUpperCase().padEnd(7)} ${s.label}${s.reason ? `  (${s.reason})` : ""}`);
    const t = { done: p.filter((x) => x.status === "done").length, todo: p.filter((x) => x.status === "todo").length, blocked: p.filter((x) => x.status === "blocked").length };
    out(`  ${t.done} done, ${t.todo} to do, ${t.blocked} blocked`);
  }
}

// ------------------------------------------------------------------ output

function readLatest(): { lookupTable?: Address } {
  try {
    return JSON.parse(readFileSync(join(outDir, "latest.json"), "utf8"));
  } catch {
    return {};
  }
}
function writeLatest(patch: Record<string, unknown>) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "latest.json"), JSON.stringify({ ...readLatest(), ...patch }, null, 2) + "\n");
}

async function addressesOf(st: OnchainState) {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [hedger] = await hedgerPda();
  const markets: Record<string, string> = {};
  for (const s of launchSymbols) markets[s] = (await marketPda(s))[0];
  return {
    config, vault, vaultUsdc, shareMint, hedger,
    hedgerTrader: st.trader.address,
    markets,
    lookupTable: readLatest().lookupTable,
    demoWallet: await keypairAddress(demoPath),
  };
}

/** Tracked launch facts (deployments/mainnet.json): what verify:onchain checks the chain against. Written on --send only. */
function writeDeployments(st: OnchainState, records: StepRecord[], lut: Address | undefined, failed: boolean): string {
  let cur: DeploymentsFile = {};
  try {
    cur = JSON.parse(readFileSync(depFilePath, "utf8"));
  } catch {
    /* first write */
  }
  const next = mergeDeployments(cur, {
    admin: st.config?.admin ?? cur.config?.admin ?? DEPLOYER,
    keeper: st.config?.keeper ?? keeperPub ?? null,
    riskAuthority: st.config?.riskAuthority ?? riskPub ?? null,
    deployer: DEPLOYER,
    programId: UNWICKED_PROGRAM_ID,
    hedger: st.hedger,
    hedgerTrader: st.trader.address,
    lookupTable: lut,
    signatures: records.flatMap((r) => r.signatures),
    failed,
    now: new Date().toISOString(),
  });
  mkdirSync(dirname(depFilePath), { recursive: true });
  writeFileSync(depFilePath, JSON.stringify(next, null, 2) + "\n");
  return depFilePath;
}

function writeOut(records: StepRecord[], plan: PlannedStep[], startedAt: string, prefix: string, addresses: unknown): string {
  mkdirSync(outDir, { recursive: true });
  const stamp = startedAt.replace(/[:.]/g, "-");
  const file = join(outDir, `${prefix === "dryrun" ? "dryrun" : "deploy"}-${stamp}.json`);
  const body = {
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: send ? "send" : "dry-run",
    rpc: rpcHost(rpcUrl),
    program: UNWICKED_PROGRAM_ID,
    deployer: DEPLOYER,
    addresses,
    steps: records,
    plan,
    explorer: { program: explorerAcct(UNWICKED_PROGRAM_ID) },
  };
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
  return file;
}

async function probeRent(rpc: SolRpc): Promise<(n: number) => bigint> {
  try {
    const zero = await rpc.getMinimumBalanceForRentExemption(0n).send();
    const perByte = (await rpc.getMinimumBalanceForRentExemption(1_000_000n).send()) - zero;
    const rate = perByte / 1_000_000n;
    return (n) => zero + rate * BigInt(n);
  } catch {
    void RENT_LAMPORTS_PER_BYTE;
    return rentExempt;
  }
}

/** New demo keypair file, mode 600. The secret is written once and never printed. */
async function generateDemoKeypair(path: string): Promise<TransactionSigner> {
  const seed = new Uint8Array(randomBytes(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const file = [...seed, ...new Uint8Array(addrEnc.encode(signer.address))];
  const p = expandHome(path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(file), { mode: 0o600, flag: "wx" });
  return signer;
}

void address;
main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
});
