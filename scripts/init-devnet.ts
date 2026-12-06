/**
 * Devnet initialisation, step by step and idempotent. Every step reads the chain first and skips what is done.
 *
 *   pnpm init:devnet [flags]              # dry run (default): plan, instruction summaries, simulation of the next step
 *   pnpm init:devnet --send --yes [flags] # execute (devnet only)
 *
 * Order: key files (faucet, test USDC mint, keeper, risk authority, demo: created when missing, never printed),
 * test USDC mint, init_config (test mint), init_vault, init_mark_mirror (relayer = keeper), the first post_marks from
 * the live Phoenix MAINNET PerpAssetMap entries, mint + seed deposit (100,000 test USDC), add_market x10 (cap
 * $50,000 each), create_series (first daily + weekly per market, each preceded by a fresh post_marks when its mark
 * would be stale), address lookup table, demo wallet (1,000 test USDC + devnet SOL).
 *
 * Safety: the devnet rpc must be devnet (genesis hash), the Phoenix source rpc must be mainnet and is only ever read
 * (getAccountInfo, getSlot), nothing is sent anywhere but devnet. A send needs the devnet build's executable hash
 * recorded in deployments/devnet.json and equal to the deployed program's.
 *
 * Flags (env in brackets):
 *   --rpc [DEVNET_RPC_URL]               --mainnet-rpc [MAINNET_READ_RPC_URL]   read-only Phoenix source
 *   --deployer-keypair [DEPLOYER_KEYPAIR_PATH]   --keeper-keypair [KEEPER_KEYPAIR_PATH]
 *   --risk-authority-keypair [RISK_AUTHORITY_KEYPAIR_PATH]   --faucet-keypair [FAUCET_KEYPAIR_PATH]
 *   --mint-keypair [TEST_MINT_KEYPAIR_PATH]   --demo-keypair [DEMO_KEYPAIR_PATH]
 *   --seed-usdc 100000  --demo-usdc 1000  --demo-sol 0.1      (test USDC / devnet SOL)
 *   --lookup-table [LOOKUP_TABLE_ADDRESS]  --saved-markets <file>  --only <step id prefix>  --out-dir <dir>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Address,
  type Instruction,
  type TransactionSigner,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  getAddressEncoder,
} from "@solana/kit";
import { devnetIdl } from "@unwicked/sdk";
import {
  type Protocol,
  DEVNET_MARK_ACCOUNTS,
  MARK_MIRROR_ADDRESS,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
  associatedTokenPda,
  buildLookupTableIxs,
  cacheInfoOf,
  configPda,
  createAtaIdempotentIx,
  depositTx,
  devnetPhoenixContext,
  estimateTxSize,
  initMarkMirrorIx,
  lookupTableAddresses,
  marketPda,
  markMirrorPda,
  mirrorMarkFp,
  postMarksCu,
  postMarksIx,
  setComputeUnitLimitIx,
  setMarkRelayerIx,
  shareMintPda,
  vaultPda,
  vaultUsdcPda,
  MAX_TX_BYTES,
} from "@unwicked/sdk";
import { createSeriesIx, extendLookupTableIx } from "../services/keeper/src/ix.ts";
import { parseLookupTable } from "../services/keeper/src/alt.ts";
import { planSeries } from "../services/keeper/src/scheduler.ts";
import { fmtSol, fmtUsdc, has, parseArgs, rpcHost, solToLamports, str, usdcToMicro } from "./lib/args.ts";
import { type SolRpc, createRpc, expandHome, explorerAcct, explorerTx, getAccount, loadSigner, sendAndConfirm, simulate } from "./lib/chain.ts";
import { DEFAULT_DEPLOYER_KEYPAIR, DEFAULT_DEMO_KEYPAIR, DEPLOYER, RENT_LAMPORTS_PER_BYTE, rentExempt } from "./lib/constants.ts";
import { type DevnetDeploymentsFile, checkRecordedHash, mergeDevnetDeployments } from "./lib/deployments.ts";
import {
  DEVNET_DEMO_SOL,
  DEVNET_DEMO_USDC,
  DEVNET_MARKETS,
  DEVNET_RPC,
  DEVNET_SEED_USDC,
  FAUCET_KEYPAIR,
  KEEPER_KEYPAIR,
  MAINNET_READ_RPC,
  RISK_KEYPAIR,
  TEST_MINT_KEYPAIR,
  TEST_USDC_DECIMALS,
  clusterProblems,
  configProblems,
  isBenignSkip,
  mirrorBySymbol,
  selectPostable,
} from "./lib/devnet.ts";
import { type MarksAvailability, planDevnetSteps } from "./lib/devnet-plan.ts";
import { type DevnetState, readDevnet } from "./lib/devnet-state.ts";
import { MINT_ACCOUNT_LEN, addMarketIx, createAccountIx, initConfigIx, initVaultIx, initializeMint2Ix, mintToCheckedIx, setComputeUnitPriceIx, systemTransferIx } from "./lib/ixs.ts";
import { generateKeypairFile, validateAuthorities } from "./lib/keys.ts";
import { DEFAULTS, buildAddMarketValues, launchSymbols, parsePhoenixMarkets, stepLots, validateAddMarket, validateTable } from "./lib/markets.ts";
import { type LocatedMarks, assertMainnetReader, locateMarks, readMarks } from "./lib/mainnet-marks.ts";
import { type LookupTableStatus, type PlannedStep } from "./lib/plan.ts";
import { programName } from "./lib/phoenix.ts";

const here = dirname(fileURLToPath(import.meta.url));
const depFilePath = resolve(here, "..", "deployments", "devnet.json");
const args = parseArgs(process.argv.slice(2));
const send = has(args, "send");
const yes = has(args, "yes");
const only = str(args, "only");
const rpcUrl = str(args, "rpc", "DEVNET_RPC_URL", DEVNET_RPC)!;
const mainnetRpcUrl = str(args, "mainnet-rpc", "MAINNET_READ_RPC_URL", MAINNET_READ_RPC)!;
const deployerPath = str(args, "deployer-keypair", "DEPLOYER_KEYPAIR_PATH", DEFAULT_DEPLOYER_KEYPAIR)!;
const keeperPath = str(args, "keeper-keypair", "KEEPER_KEYPAIR_PATH", KEEPER_KEYPAIR)!;
const riskPath = str(args, "risk-authority-keypair", "RISK_AUTHORITY_KEYPAIR_PATH", RISK_KEYPAIR)!;
const faucetPath = str(args, "faucet-keypair", "FAUCET_KEYPAIR_PATH", FAUCET_KEYPAIR)!;
const mintPath = str(args, "mint-keypair", "TEST_MINT_KEYPAIR_PATH", TEST_MINT_KEYPAIR)!;
const demoPath = str(args, "demo-keypair", "DEMO_KEYPAIR_PATH", DEFAULT_DEMO_KEYPAIR)!;
const priorityFee = BigInt(str(args, "priority-fee", "PRIORITY_FEE_MICRO_LAMPORTS", "0")!);
if (priorityFee < 0n || priorityFee > 200_000n) {
  console.error("ERROR: --priority-fee must be 0..=200000 micro-lamports per compute unit");
  process.exit(1);
}
const outDir = resolve(str(args, "out-dir") ?? join(here, "out"));
const savedMarketsPath = resolve(str(args, "saved-markets") ?? join(here, "data", "phoenix-launch-markets.json"));
const seedUsdc = args.flags.has("seed-usdc") ? usdcToMicro(str(args, "seed-usdc")!) : DEVNET_SEED_USDC;
const demoUsdc = args.flags.has("demo-usdc") ? usdcToMicro(str(args, "demo-usdc")!) : DEVNET_DEMO_USDC;
const demoSol = args.flags.has("demo-sol") ? solToLamports(str(args, "demo-sol")!) : DEVNET_DEMO_SOL;

const out = (s = "") => console.log(s);
const ix8 = Object.fromEntries((devnetIdl.instructions as { name: string; discriminator: number[] }[]).map((i) => [Buffer.from(i.discriminator).toString("hex"), i.name]));
const addrEnc = getAddressEncoder();

interface BuiltTx {
  label: string;
  ixs: Instruction[];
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

/** A key file's public half and, in a send, its signer. The secret half is never printed or returned. */
interface Key {
  name: string;
  path: string;
  existed: boolean;
  address: Address;
  signer: TransactionSigner;
}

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

/** Existing key: its address (and signer in a send). Missing key: a throwaway address for planning (a send creates the file first). */
async function resolveKey(name: string, path: string): Promise<Key> {
  const existing = await keypairAddress(path);
  if (existing) return { name, path, existed: true, address: existing, signer: send ? await loadSigner(path) : createNoopSigner(existing) };
  if (existsSync(expandHome(path))) throw new Error(`${name} keypair file ${path} exists but is not a valid 64-byte keypair; fix or move it (not overwritten)`);
  const ephemeral = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(randomBytes(32)));
  return { name, path, existed: false, address: ephemeral.address, signer: createNoopSigner(ephemeral.address) };
}

/** A key's public half for printing; a key that does not exist yet has none worth showing (the planning address is a throwaway). */
const shown = (k: Key): string => (k.existed ? k.address : "(new key, generated on --send)");

function describeIx(ix: Instruction): string {
  const prog = ix.programAddress === UNWICKED_PROGRAM_ID ? "unwicked" : programName(ix.programAddress);
  const name = ix.programAddress === UNWICKED_PROGRAM_ID && ix.data ? (ix8[Buffer.from(ix.data.slice(0, 8)).toString("hex")] ?? "?") : "";
  return `${prog}${name ? `.${name}` : ""}  ${ix.accounts?.length ?? 0} accounts  ${ix.data?.length ?? 0} data bytes`;
}

const record = (steps: StepRecord[], id: string) => steps.find((s) => s.id === id)!;
const withPriority = (ixs: Instruction[]): Instruction[] => (priorityFee > 0n ? [setComputeUnitPriceIx(priorityFee), ...ixs] : ixs);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------------- main

async function main() {
  if (send && !yes) throw new Error("--send needs --yes. Nothing was sent.");
  const startedAt = new Date().toISOString();
  const tableProblems = validateTable(DEVNET_MARKETS);
  if (tableProblems.length) throw new Error(`launch table invalid:\n  ${tableProblems.join("\n  ")}`);
  const cfgProblems = configProblems(DEFAULTS);

  // ---- cluster identity first: a wrong rpc stops everything, dry run included
  const rpc = createRpc(rpcUrl);
  const bad = clusterProblems(await rpc.getGenesisHash().send(), "devnet");
  if (bad.length) throw new Error(`refusing to run: ${bad.join("; ")}`);
  const mainnetRpc = createRpc(mainnetRpcUrl);

  const deployerAddr = await keypairAddress(deployerPath);
  if (send && !deployerAddr) throw new Error(`cannot read the deployer keypair ${deployerPath}`);
  const deployer: TransactionSigner = send ? await loadSigner(deployerPath) : createNoopSigner(DEPLOYER);
  if (deployer.address !== DEPLOYER) throw new Error(`deployer keypair is ${deployer.address}, expected ${DEPLOYER}`);

  const keys = {
    faucet: await resolveKey("faucet", faucetPath),
    mint: await resolveKey("test USDC mint", mintPath),
    keeper: await resolveKey("keeper", keeperPath),
    risk: await resolveKey("risk authority", riskPath),
    demo: await resolveKey("demo wallet", demoPath),
  };
  const missingKeys = () => Object.values(keys).filter((k) => !k.existed);

  out(`mode:       ${send ? "SEND (devnet)" : "DRY RUN (nothing is sent, no account or key file is created)"}`);
  out(`rpc:        ${rpcHost(rpcUrl)}  (devnet, genesis checked)`);
  out(`marks from: ${rpcHost(mainnetRpcUrl)}  (Phoenix mainnet, read-only)`);
  out(`program:    ${UNWICKED_PROGRAM_ID}`);
  out(`deployer:   ${DEPLOYER}`);
  out(`keeper / relayer:  ${shown(keys.keeper)}`);
  out(`risk authority:    ${shown(keys.risk)}`);
  out(`faucet (mint authority): ${shown(keys.faucet)}`);
  out(`test USDC mint:    ${shown(keys.mint)}`);
  out(`demo wallet:       ${shown(keys.demo)}`);
  for (const p of cfgProblems) out(`  ! ${p}`);

  // ---- Phoenix mainnet identity of the launch markets (read-only)
  const savedRaw = JSON.parse(readFileSync(savedMarketsPath, "utf8")) as { markets?: unknown[] } | unknown[];
  const saved = parsePhoenixMarkets(Array.isArray(savedRaw) ? savedRaw : savedRaw.markets);
  let located: LocatedMarks | undefined;
  let locateError: string | undefined;
  try {
    await assertMainnetReader(mainnetRpc);
    located = await locateMarks(mainnetRpc, DEVNET_MARKETS, saved);
  } catch (e) {
    locateError = (e as Error).message;
  }
  out("");
  if (!located) out(`Phoenix mainnet marks: UNAVAILABLE (${locateError}); post_marks and add_market are blocked.`);
  else {
    out(`Phoenix PerpAssetMap ${located.mapAddress}: ${located.slots.size} of ${DEVNET_MARKETS.length} launch markets found${located.problems.length ? `, ${located.problems.length} PROBLEM(S)` : ", identities match the saved snapshot"}`);
    for (const p of located.problems) out(`  ! ${p}`);
  }

  // ---- chain state
  const readState = () => readDevnet(rpc, { symbols: launchSymbols, testMint: keys.mint.address, deployer: DEPLOYER, demo: keys.demo.address });
  let st = await readState();
  const deployerSol = (await rpc.getBalance(DEPLOYER, { commitment: "confirmed" }).send()).value;

  // ---- relay source: fresh marks, cached for a few seconds so a re-plan does not hammer the public rpc
  let markCache: { at: number; entries: Awaited<ReturnType<typeof readMarks>> } | undefined;
  async function mainnetMarks(maxAgeMs = 4_000) {
    if (!located) throw new Error(locateError ?? "Phoenix mainnet marks unavailable");
    if (!markCache || Date.now() - markCache.at > maxAgeMs) markCache = { at: Date.now(), entries: await readMarks(mainnetRpc, located.mapAddress, located.slots) };
    return markCache.entries;
  }
  async function postable(state: DevnetState, maxAgeMs?: number) {
    const m = await mainnetMarks(maxAgeMs);
    const sel = selectPostable({ symbols: launchSymbols, entries: m.entries, mainnetSlot: m.mainnetSlot, devnetSlot: state.slot, mirror: state.mirror?.entries ?? [] });
    for (const p of m.problems) sel.skipped.push({ symbol: p.split(":")[0]!, reason: p });
    return { sel, m };
  }
  async function marksFor(state: DevnetState): Promise<MarksAvailability> {
    if (!located) return { postable: [], skipped: [], unavailable: locateError };
    const problem = new Set(located.problems.map((p) => p.split(":")[0]!));
    // once every market is mirrored the first-post step is done: no need to read mainnet again
    if (launchSymbols.every((s) => mirrorBySymbol(state.mirror?.entries ?? [], s))) return { postable: [], skipped: [] };
    try {
      const { sel } = await postable(state);
      return {
        postable: sel.posts.map((p) => p.symbol).filter((s) => !problem.has(s)),
        skipped: [...sel.skipped, ...located.problems.map((p) => ({ symbol: p.split(":")[0]!, reason: p }))],
      };
    } catch (e) {
      return { postable: [], skipped: [], unavailable: (e as Error).message };
    }
  }

  // the key files are ours (created above or read from disk), so the public halves always agree with them; what is left to check is distinctness and curve membership
  const authorityProblems = () =>
    validateAuthorities({
      deployer: DEPLOYER,
      keeper: keys.keeper.address,
      riskAuthority: keys.risk.address,
      keeperFileAddress: keys.keeper.address,
      riskFileAddress: keys.risk.address,
      keeperPath,
      riskPath,
    });
  let lutAddress: Address | undefined = (str(args, "lookup-table", "LOOKUP_TABLE_ADDRESS") as Address | undefined) ?? readLatest().lookupTable;

  function protocolFrom(state: DevnetState): Protocol {
    if (!state.config || !state.vault) throw new Error("Config/Vault not on chain yet");
    const markets = state.config.markets.slice(0, state.config.marketCount).map((a) => {
      const m = state.markets.find((x) => x.address === a)?.market;
      if (!m) throw new Error(`market ${a} is in Config but not one of the launch symbols`);
      return { address: a, market: m };
    });
    return { config: state.config, vault: state.vault, markets, phoenix: devnetPhoenixContext(state.config.usdcMint), network: "devnet" };
  }

  async function lutStatus(state: DevnetState): Promise<LookupTableStatus> {
    if (!lutAddress) return "missing";
    const acc = await getAccount(rpc, lutAddress);
    if (!acc) return "missing";
    if (!state.config || !state.vault) return "incomplete";
    const wanted = await lookupTableAddresses(protocolFrom(state));
    const have = new Set(parseLookupTable(acc.data).addresses);
    return wanted.every((a) => have.has(a)) ? "complete" : "incomplete";
  }

  const planOpts = async (state: DevnetState) => ({
    rows: DEVNET_MARKETS,
    keeper: keys.keeper.address as string,
    riskAuthority: keys.risk.address as string,
    authorityProblems: authorityProblems(),
    deployer: DEPLOYER as string,
    missingKeyFiles: missingKeys().map((k) => k.path.split(/[\\/]/).pop()!),
    faucet: keys.faucet.address as string,
    testMint: keys.mint.address as string,
    seedUsdc,
    demoSolLamports: demoSol,
    demoUsdc,
    lookupTable: await lutStatus(state),
    marks: await marksFor(state),
    configProblems: cfgProblems,
  });

  let plan = planDevnetSteps(st, await planOpts(st));
  printPlan(plan);

  // ---- marks the first post would carry
  if (located) {
    try {
      const { sel, m } = await postable(st, 0);
      out("");
      out(`Phoenix mainnet marks at mainnet slot ${m.mainnetSlot} (a post_marks carries the postable ones in one transaction):`);
      for (const p of sel.posts) {
        const e = m.entries.get(p.symbol)!;
        const usd = Number(mirrorMarkFp({ markTicks: e.markTicks, tickSize: e.tickSize, baseLotDecimals: e.baseLotDecimals }) / 1_000_000n) / 1_000_000;
        out(`  post  ${p.symbol.padEnd(7)} map slot ${String(e.slot).padStart(3)}  mark ${usd}  (${p.ageSlots} mainnet slots old)`);
      }
      for (const k of sel.skipped) out(`  SKIP  ${k.symbol.padEnd(7)} ${k.reason}`);
    } catch (e) {
      out(`  could not read the marks: ${(e as Error).message}`);
    }
  }

  // ---- funding
  const rentProbe = await probeRent(rpc);
  const fundingItems = devnetFunding(rentProbe, DEVNET_MARKETS.length);
  const fundingTotal = fundingItems.reduce((a, b) => a + b.lamports, 0n) + demoSol;
  out("");
  out("Funding for this run (devnet SOL, the program deploy is separate):");
  for (const i of fundingItems) out(`  ${fmtSol(i.lamports).padStart(14)} SOL  ${i.label}`);
  out(`  ${fmtSol(demoSol).padStart(14)} SOL  demo wallet SOL for fees`);
  out(`  ${fmtSol(fundingTotal).padStart(14)} SOL  total (plus 20% buffer: ${fmtSol((fundingTotal * 12n) / 10n)})`);
  out(`  ${fmtUsdc(seedUsdc + demoUsdc).padStart(14)} test USDC  minted by the faucet: seed ${fmtUsdc(seedUsdc)} + demo ${fmtUsdc(demoUsdc)}`);
  out(`Deployer holds ${fmtSol(deployerSol)} devnet SOL.`);
  const fundingProblems: string[] = [];
  if (!st.config && deployerSol < (fundingTotal * 12n) / 10n) fundingProblems.push(`deployer SOL ${fmtSol(deployerSol)} < estimate with buffer ${fmtSol((fundingTotal * 12n) / 10n)}`);
  for (const p of fundingProblems) out(`  ! ${p}`);

  const records: StepRecord[] = plan.map((p) => ({ id: p.id, label: p.label, status: p.status === "done" ? "done" : p.status === "blocked" ? "blocked" : "planned", reason: p.reason, signatures: [], links: [] }));

  // ---------------------------------------------------------------- builders
  /** post_marks with whatever is postable now, signed by the relayer (the keeper), paid by the deployer. */
  async function postTx(state: DevnetState, maxAgeMs = 0): Promise<{ tx?: BuiltTx; skipped: { symbol: string; reason: string }[] }> {
    const { sel } = await postable(state, maxAgeMs);
    if (sel.posts.length === 0) return { skipped: sel.skipped };
    const ixs = [setComputeUnitLimitIx(postMarksCu(sel.posts.length)), await postMarksIx(keys.keeper.signer, sel.posts.map((p) => p.post))];
    const size = estimateTxSize({ instructions: withPriority(ixs), feePayer: DEPLOYER });
    if (size > MAX_TX_BYTES) throw new Error(`post_marks of ${sel.posts.length} entries is ${size} bytes, over the ${MAX_TX_BYTES} limit`);
    return { tx: { label: `post_marks ${sel.posts.map((p) => p.symbol).join(" ")} (${size} bytes)`, ixs }, skipped: sel.skipped };
  }

  /** Before a mark-reading step: repost when this market's mirror mark is older than ~20 slots; wait briefly for Phoenix to print a newer one. */
  async function freshMarkTx(state: DevnetState, symbol: string): Promise<BuiltTx | undefined> {
    const e = mirrorBySymbol(state.mirror?.entries ?? [], symbol);
    if (e && state.slot - e.postedSlot <= 20n) return undefined;
    for (let i = 0; i < 8; i++) {
      const r = await postTx(state, 0);
      if (r.tx && !r.skipped.some((s) => s.symbol === symbol)) return r.tx;
      if (i < 7) await sleep(2_500);
    }
    throw new Error(`${symbol}: no fresh Phoenix mainnet mark to post (market closed or the feed is stale); try again later`);
  }

  /** Set when this run's demo_wallet step mints the demo wallet its test USDC (the launch's `demoFund`). */
  let demoMinted = false;

  async function build(id: string, state: DevnetState): Promise<Built> {
    const [kind, a, b] = id.split(":");
    switch (kind) {
      case "keys":
        return { skip: send ? "created before the first step" : `would create ${missingKeys().map((k) => k.path).join(", ")}` };
      case "test_usdc": {
        const lamports = await rentProbe(MINT_ACCOUNT_LEN);
        const ixs = [createAccountIx(deployer, keys.mint.signer, lamports, MINT_ACCOUNT_LEN, TOKEN_PROGRAM), initializeMint2Ix(keys.mint.address, TEST_USDC_DECIMALS, keys.faucet.address)];
        return { txs: [{ label: `create test USDC mint ${shown(keys.mint)} (${TEST_USDC_DECIMALS} decimals, authority = faucet)`, ixs }] };
      }
      case "init_config": {
        const ix = await initConfigIx(deployer, keys.mint.address, {
          riskAuthority: keys.risk.address,
          keeper: keys.keeper.address,
          markFreshSlots: DEFAULTS.markFreshSlots,
          cacheFreshSlots: DEFAULTS.cacheFreshSlots,
          navFreshSlots: DEFAULTS.navFreshSlots,
          paramsStaleSecs: DEFAULTS.paramsStaleSecs,
          stressCapBps: DEFAULTS.stressCapBps,
        });
        return { txs: [{ label: "init_config (test USDC mint)", ixs: [ix] }] };
      }
      case "init_vault":
        return { txs: [{ label: "init_vault", ixs: [setComputeUnitLimitIx(400_000), await initVaultIx(deployer, keys.mint.address)] }] };
      case "init_mark_mirror":
        return { txs: [{ label: `init_mark_mirror (relayer ${shown(keys.keeper)})`, ixs: [await initMarkMirrorIx(deployer, keys.keeper.address)] }] };
      case "set_mark_relayer":
        return { txs: [{ label: `set_mark_relayer ${shown(keys.keeper)}`, ixs: [await setMarkRelayerIx(deployer, keys.keeper.address)] }] };
      case "post_marks": {
        const r = await postTx(state);
        if (!r.tx) return { skip: `nothing postable: ${r.skipped.map((s) => `${s.symbol} (${s.reason})`).join("; ")}` };
        return { txs: [r.tx] };
      }
      case "mint_seed": {
        const [ata] = await associatedTokenPda(DEPLOYER, keys.mint.address);
        const need = seedUsdc - state.deployerUsdc;
        const ixs = [createAtaIdempotentIx(deployer, ata, DEPLOYER, keys.mint.address), mintToCheckedIx(keys.mint.address, ata, keys.faucet.signer, need, TEST_USDC_DECIMALS)];
        return { txs: [{ label: `mint ${fmtUsdc(need)} test USDC to the deployer`, ixs }] };
      }
      case "seed_deposit": {
        if (!state.config || !state.vault) return { skip: "needs Config and Vault on chain" };
        const protocol = protocolFrom(state);
        const fresh = { currentSlot: state.slot, caches: cacheInfoOf(new Map(state.series.map((x) => [x.address as string, x.series]))) };
        const ixs = await depositTx({ user: deployer, protocol, usdcAmount: seedUsdc, minShares: (seedUsdc * 99n) / 100n, fresh });
        return { txs: [{ label: `deposit ${fmtUsdc(seedUsdc)} test USDC`, ixs }] };
      }
      case "add_market": {
        const row = DEVNET_MARKETS.find((r) => r.symbol === a)!;
        const ent = mirrorBySymbol(state.mirror?.entries ?? [], row.symbol);
        if (!ent) return { skip: `${row.symbol}: no mirror entry yet (post_marks first)` };
        const markUsd = Number(mirrorMarkFp(ent) / 1_000_000n) / 1_000_000;
        const lots = stepLots(row.maxStepNotionalUsd, markUsd, ent.baseLotDecimals);
        const values = buildAddMarketValues(
          row,
          { symbol: row.symbol, assetId: ent.assetId, marketPubkey: ent.marketAccount, tickSize: ent.tickSize, baseLotsDecimals: ent.baseLotDecimals, isolatedOnly: row.isolatedSub > 0, marketStatus: "active", maxLeverage: row.maxLev },
          lots,
          ent.assetIndex,
        );
        const badValues = validateAddMarket(values);
        if (badValues.length) return { skip: `${row.symbol}: ${badValues.join("; ")}` };
        const { ix } = await addMarketIx(deployer, values);
        return { txs: [{ label: `add_market ${row.symbol} (${values.maxLev}x, cap $${row.maxOpenNotionalUsd}, mirror entry ${ent.assetIndex})`, ixs: [ix] }] };
      }
      case "series": {
        const ms = state.markets.find((m) => m.symbol === a);
        if (!ms?.market || !state.config) return { skip: `${a}: market not on chain yet` };
        const live = state.series.filter((x) => x.series.market === ms.address).map((x) => ({ expiryTs: Number(x.series.expiryTs), kind: x.series.kind }));
        const planned = planSeries({ now: state.nowSecs, markets: [{ symbol: a!, address: ms.address, live }], events: [], earnings: [], totalLive: state.config.totalLiveSeries }).filter((p) => p.tag === b);
        const p = planned[0];
        if (!p) return { skip: `${a} ${b}: nothing to create (slots full or calendar says no)` };
        const { ix } = await createSeriesIx(deployer, ms.address, DEVNET_MARK_ACCOUNTS, {
          expiryTs: p.expiryTs, kind: p.kind, label: p.label, eventTs: p.eventTs, eventVarPpm: p.eventVarPpm, saleCutoffSecs: p.saleCutoffSecs,
        });
        const txs: BuiltTx[] = [];
        // the mirror mark must be fresh when create_series reads it
        if (send || state.mirror) {
          try {
            const pre = await freshMarkTx(state, a!);
            if (pre) txs.push(pre);
          } catch (e) {
            if (send) throw e;
          }
        }
        txs.push({ label: `create_series ${a} ${p.label} (expiry ${new Date(p.expiryTs * 1000).toISOString()})`, ixs: [setComputeUnitLimitIx(300_000), ix] });
        return { txs };
      }
      case "lookup_table": {
        if (!state.config || !state.vault) return { skip: "needs Config and Vault on chain" };
        const wanted = await lookupTableAddresses(protocolFrom(state));
        const authority = keys.keeper.signer;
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
        const demo = keys.demo.signer;
        const [demoAta] = await associatedTokenPda(demo.address, keys.mint.address);
        const ixs: Instruction[] = [createAtaIdempotentIx(deployer, demoAta, demo.address, keys.mint.address)];
        if (state.demo.sol < demoSol) ixs.push(systemTransferIx(deployer, demo.address, demoSol - state.demo.sol));
        if (state.demo.usdc < demoUsdc) {
          if (!state.testMint.exists) return { skip: "the test USDC mint does not exist yet" };
          ixs.push(mintToCheckedIx(keys.mint.address, demoAta, keys.faucet.signer, demoUsdc - state.demo.usdc, TEST_USDC_DECIMALS));
          demoMinted = true;
        }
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
        if (!simulated.done && p.status === "todo" && st.program.deployed) {
          simulated.done = true;
          const sim = await simulate(rpc, withPriority(tx.ixs), DEPLOYER);
          out(`  simulation: ${sim.ok ? `OK (${sim.unitsConsumed ?? "?"} CU)` : `FAILED ${sim.err}`}`);
          for (const l of sim.logs.slice(-6)) out(`      ${l}`);
        }
      }
      rec.status = "planned";
    }
    if (!simulated.done) out("\nNo transaction was simulated: the next step is blocked, or depends on state earlier steps create (the program is not deployed on this cluster yet).");
    const file = writeOut(records, plan, startedAt, "dryrun", await addressesOf(st));
    out("");
    out(`Dry run complete. Record: ${file}`);
    return;
  }

  // ---- send
  const recordedFile = JSON.parse(readFileSync(depFilePath, "utf8")) as DevnetDeploymentsFile;
  const hashProblems = checkRecordedHash(recordedFile.executableHash, st.program.hash, "deployments/devnet.json");
  out(`recorded devnet build hash: ${recordedFile.executableHash ?? "(none)"}`);
  out(`deployed program hash:      ${st.program.hash ?? "(not deployed)"}`);
  if (hashProblems.length) {
    out("Refusing to send:");
    for (const h of hashProblems) out(`  ${h}`);
    process.exitCode = 1;
    return;
  }
  if (cfgProblems.length) {
    out("Refusing to send: " + cfgProblems.join("; "));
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

  // key files first: every later step needs the public halves the planner already printed
  const toCreate = missingKeys();
  if (toCreate.length) {
    const created: string[] = [];
    for (const k of toCreate) {
      const { signer } = await generateKeypairFile(expandHome(k.path));
      k.address = signer.address;
      k.signer = signer;
      k.existed = true;
      created.push(k.path);
    }
    out(`created key files (mode 600, contents never printed): ${created.join(", ")}`);
    const kr = record(records, "keys");
    kr.status = "sent";
    kr.reason = `created ${created.length} key file(s)`;
    // addresses changed from the throwaway planning ones: plan again from the real keys
    st = await readState();
    plan = planDevnetSteps(st, await planOpts(st));
  }

  let failed = false;
  for (const p0 of stepsToRun()) {
    if (p0.id === "keys") continue;
    st = await readState();
    plan = planDevnetSteps(st, await planOpts(st));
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
      rec.reason = built.skip;
      if (isBenignSkip(built.skip)) {
        rec.status = "skipped";
        out(`skipped  ${p.label}: ${built.skip}`);
        continue;
      }
      // a step that could not be built is a failed launch, not a finished one
      rec.status = "failed";
      out(`FAILED   ${p.label}: ${built.skip}`);
      failed = true;
      break;
    }
    try {
      for (const tx of built.txs) {
        const r = await sendAndConfirm(rpc, withPriority(tx.ixs), deployer);
        rec.signatures.push(r.signature);
        rec.links.push(explorerTx(r.signature, "devnet"));
        tx.after?.(r.signature);
        out(`sent     ${tx.label}\n         ${explorerTx(r.signature, "devnet")}`);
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
  const depFile = await writeDeployments(st, records, lutAddress, failed);
  out("");
  out("Summary");
  for (const r of records) out(`  ${r.status.padEnd(8)} ${r.label}${r.signatures.length ? `  ${r.signatures.join(" ")}` : ""}`);
  out("");
  out(`Record: ${file}`);
  out(`Launch facts: ${depFile}  (commit this file: pnpm verify:onchain --cluster devnet reads it)`);
  if (lutAddress) out(`Lookup table: ${lutAddress}  (keeper env LOOKUP_TABLE_ADDRESS=${lutAddress})`);
  out(failed ? "Run stopped early; see above." : "Next: start the keeper (it relays marks every 8 s and pushes risk params), then `pnpm verify:onchain --cluster devnet`.");
  process.exitCode = failed ? 1 : 0;

  // -------------------------------------------------------------- inner fns
  function printPlan(p: PlannedStep[]) {
    out("");
    out("Plan");
    for (const s of p) out(`  ${s.status.toUpperCase().padEnd(7)} ${s.label}${s.reason ? `  (${s.reason})` : ""}`);
    const t = { done: p.filter((x) => x.status === "done").length, todo: p.filter((x) => x.status === "todo").length, blocked: p.filter((x) => x.status === "blocked").length };
    out(`  ${t.done} done, ${t.todo} to do, ${t.blocked} blocked`);
  }

  /** Tracked launch facts (deployments/devnet.json). Written on --send only. */
  async function writeDeployments(state: DevnetState, recs: StepRecord[], lut: Address | undefined, didFail: boolean): Promise<string> {
    let cur: DevnetDeploymentsFile = {};
    try {
      cur = JSON.parse(readFileSync(depFilePath, "utf8"));
    } catch {
      /* first write */
    }
    const a = await addressesOf(state);
    const next = mergeDevnetDeployments(cur, {
      admin: state.config?.admin ?? cur.config?.admin ?? DEPLOYER,
      keeper: state.config?.keeper ?? keys.keeper.address,
      riskAuthority: state.config?.riskAuthority ?? keys.risk.address,
      relayer: state.mirror?.relayer ?? null,
      faucet: state.testMint.mintAuthority ?? null,
      testUsdcMint: state.config?.usdcMint ?? (state.testMint.exists ? keys.mint.address : null),
      deployer: DEPLOYER,
      programId: UNWICKED_PROGRAM_ID,
      markMirror: MARK_MIRROR_ADDRESS,
      pdas: { config: a.config, vault: a.vault, vaultUsdc: a.vaultUsdc, shareMint: a.shareMint },
      markets: a.markets,
      demoWallet: keys.demo.existed ? keys.demo.address : null,
      lookupTable: lut,
      signatures: recs.flatMap((r) => r.signatures),
      named: {
        seedDeposit: recs.find((r) => r.id === "seed_deposit")?.signatures.at(-1),
        demoFund: demoMinted ? recs.find((r) => r.id === "demo_wallet")?.signatures.at(-1) : undefined,
      },
      failed: didFail,
      now: new Date().toISOString(),
    });
    mkdirSync(dirname(depFilePath), { recursive: true });
    writeFileSync(depFilePath, JSON.stringify(next, null, 2) + "\n");
    return depFilePath;
  }
}

// ------------------------------------------------------------------ output

function readLatest(): { lookupTable?: Address } {
  try {
    return JSON.parse(readFileSync(join(outDir, "latest-devnet.json"), "utf8"));
  } catch {
    return {};
  }
}
function writeLatest(patch: Record<string, unknown>) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "latest-devnet.json"), JSON.stringify({ ...readLatest(), ...patch }, null, 2) + "\n");
}

async function addressesOf(_st: DevnetState) {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [mirror] = await markMirrorPda();
  const markets: Record<string, string> = {};
  for (const s of launchSymbols) markets[s] = (await marketPda(s))[0];
  return { config, vault, vaultUsdc, shareMint, mirror, markets, lookupTable: readLatest().lookupTable };
}

function writeOut(records: StepRecord[], plan: PlannedStep[], startedAt: string, prefix: string, addresses: unknown): string {
  mkdirSync(outDir, { recursive: true });
  const stamp = startedAt.replace(/[:.]/g, "-");
  const file = join(outDir, `devnet-${prefix === "dryrun" ? "dryrun" : "deploy"}-${stamp}.json`);
  const body = {
    startedAt,
    finishedAt: new Date().toISOString(),
    cluster: "devnet",
    mode: send ? "send" : "dry-run",
    rpc: rpcHost(rpcUrl),
    marksFrom: rpcHost(mainnetRpcUrl),
    program: UNWICKED_PROGRAM_ID,
    deployer: DEPLOYER,
    addresses,
    steps: records,
    plan,
    explorer: { program: explorerAcct(UNWICKED_PROGRAM_ID, "devnet") },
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

/** Rough devnet funding estimate: rent of every account the init creates, plus fees. */
function devnetFunding(rent: (n: number) => bigint, markets: number): { label: string; lamports: bigint }[] {
  return [
    { label: "Config + Vault + MarkMirror accounts", lamports: rent(8 + 32 * 4 + 1 + 8 * 4 + 2 + 32 * 12 + 1 + 2 + 1 + 32 * 12 + 12) + rent(8 + 32 * 2 + 8 * 5 + 2 + 8) + rent(1110) },
    { label: "vault-usdc token account + share mint (Token-2022, ~600 B) + test USDC mint", lamports: rent(165) + rent(600) + rent(82) },
    { label: `${markets} market accounts`, lamports: rent(8 + 16 + 32 + 4 + 8 + 1 + 1 + 8 + 8 + 2 + 8 + 8 + 1 + 2 + 2 + 8 + 8 + 24 + 8 + 8 + 2 + 2 + 8 + 8 + 32 * 4 + 1 + 8) * BigInt(markets) },
    { label: `${markets * 2} series accounts (first daily + weekly)`, lamports: rent(8 + 518) * BigInt(markets * 2) },
    { label: "address lookup table (~60 addresses)", lamports: rent(56 + 32 * 60) },
    { label: "deployer + demo token accounts (test USDC, shares)", lamports: rent(165) * 3n },
    { label: "transaction fees", lamports: 5_000n * 100n },
  ];
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
});
