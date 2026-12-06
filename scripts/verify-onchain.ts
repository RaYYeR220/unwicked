/**
 * Read-only launch verification. Prints PASS / FAIL / SKIP per line; exits non-zero on any FAIL.
 *
 *   pnpm verify:onchain [--cluster mainnet|devnet] --rpc <url> [--program-hash <sha256>] [--keeper <pubkey>] [--risk-authority <pubkey>]
 *                       [--upgrade-authority <pubkey|none>] [--txs <sig,sig,...>] [--deploy-file scripts/out/deploy-....json]
 *                       [--deployments deployments/mainnet.json] [--expect-undeployed] [--no-phoenix]
 *
 * Launch facts (executable hash, keeper, risk authority, lookup table, init + smoke signatures) come from the tracked
 * deployments/mainnet.json; flags and env (RPC_URL, PROGRAM_HASH, KEEPER_PUBKEY, RISK_AUTHORITY_PUBKEY, PHOENIX_API_BASE)
 * override it. A missing hash, key or signature list is a FAIL, not a skip.
 * `--expect-undeployed` is the pre-launch mode: a missing program passes, a present one fails.
 * It sends nothing. Each cluster mode refuses an rpc of the other cluster (genesis hash); devnet reads DEVNET_RPC_URL, mainnet RPC_URL.
 *
 * `--cluster devnet` verifies the devnet build against deployments/devnet.json instead (mark mirror, test USDC mint,
 * relayer, no Phoenix hedger): same rigor, same PASS / FAIL / SKIP lines. The rpc must really be devnet (genesis hash).
 * The launch amounts are proven from the recorded seed-deposit and demo-funding transactions; today's vault and demo
 * balances are printed as INFO lines, which never fail the run.
 */
import { readFileSync } from "node:fs";
import { UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import { has, parseArgs, rpcHost, str } from "./lib/args.ts";
import { createRpc, getAccount } from "./lib/chain.ts";
import { fetchPhoenixContext } from "@unwicked/sdk";
import { findEntryByMarket } from "./lib/perp-map.ts";
import { parseLookupTable } from "../services/keeper/src/alt.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RPC, DEPLOYER, PHOENIX_API, USDC_MINT } from "./lib/constants.ts";
import { LAUNCH_MARKETS, type PhoenixMarketInfo, isolatedSubsOf, launchSymbols } from "./lib/markets.ts";
import { fetchPhoenixMarkets } from "./lib/phoenix.ts";
import { readOnchain } from "./lib/state.ts";
import { type TxCheck, evaluate, exitCode, formatLine, summarize } from "./lib/verify-lines.ts";
import { DEVNET_MARKETS, DEVNET_RPC, clusterProblems } from "./lib/devnet.ts";
import { readDevnet } from "./lib/devnet-state.ts";
import { type ParsedTxLike, evaluateDevnet, readTransfer } from "./lib/verify-devnet-lines.ts";
import type { DevnetDeploymentsFile } from "./lib/deployments.ts";
import { MARK_MIRROR_ADDRESS, associatedTokenPda } from "@unwicked/sdk";

const args = parseArgs(process.argv.slice(2));
const here = dirname(fileURLToPath(import.meta.url));

interface Deployments {
  programId?: string;
  executableHash?: string | null;
  config?: { keeper?: string | null; riskAuthority?: string | null };
  lookupTable?: string | null;
  signatures?: { deploy?: string | null; registerHedger?: string | null; init?: string[]; smoke?: string[] };
}

/** Signatures to look up: the record's, `--txs`, and `--deploy-file`. */
async function signatureChecks(rpc: ReturnType<typeof createRpc>, recorded: string[]): Promise<TxCheck[]> {
  const sigs = new Set<string>(recorded);
  for (const t of (str(args, "txs") ?? "").split(",").map((x) => x.trim()).filter(Boolean)) sigs.add(t);
  const deployFile = str(args, "deploy-file");
  if (deployFile) {
    const j = JSON.parse(readFileSync(deployFile, "utf8")) as { steps?: { signatures?: string[] }[] };
    for (const st of j.steps ?? []) for (const s of st.signatures ?? []) if (!s.startsWith("dry-run")) sigs.add(s);
  }
  const txs: TxCheck[] = [];
  if (sigs.size) {
    const list = [...sigs];
    const res = await rpc.getSignatureStatuses(list as any, { searchTransactionHistory: true }).send();
    res.value.forEach((st, i) => {
      const signature = list[i]!;
      if (!st) txs.push({ signature, status: "missing" });
      else if (st.err) txs.push({ signature, status: "failed", detail: JSON.stringify(st.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
      else txs.push({ signature, status: "ok" });
    });
  }
  return txs;
}

async function mainDevnet() {
  const rpcUrl = str(args, "rpc", "DEVNET_RPC_URL", DEVNET_RPC)!;
  const rpc = createRpc(rpcUrl);
  const depPath = resolve(str(args, "deployments") ?? join(here, "..", "deployments", "devnet.json"));
  const dep = JSON.parse(readFileSync(depPath, "utf8")) as DevnetDeploymentsFile;
  if (dep.programId && dep.programId !== UNWICKED_PROGRAM_ID) throw new Error(`${depPath} is for program ${dep.programId}, this repo's program is ${UNWICKED_PROGRAM_ID}`);
  if (dep.cluster && dep.cluster !== "devnet") throw new Error(`${depPath} is a ${dep.cluster} record, not devnet`);
  const genesisHash = await rpc.getGenesisHash().send();
  const deployer = dep.deployer ?? DEPLOYER;
  const state = await readDevnet(rpc, { symbols: launchSymbols, testMint: (dep.testUsdcMint ?? undefined) as any, deployer: deployer as any, demo: (dep.demoWallet ?? undefined) as any });

  let lookupTable: { address?: string; exists: boolean; addressCount: number } | undefined;
  if (dep.lookupTable) {
    const acc = await getAccount(rpc, dep.lookupTable as any);
    let count = 0;
    try { if (acc) count = parseLookupTable(acc.data).addresses.length; } catch { /* not a table */ }
    lookupTable = { address: dep.lookupTable, exists: !!acc, addressCount: count };
  }
  const recorded = [...(dep.signatures?.deploy ? [dep.signatures.deploy] : []), ...(dep.signatures?.init ?? []), ...(dep.signatures?.smoke ?? [])];
  // the launch transfers, read back: the token change of the vault USDC account and of the demo wallet's test USDC account
  const transfer = async (sig: string | null | undefined, account: string | undefined) => {
    if (!sig || !account) return undefined;
    const tx = await rpc.getTransaction(sig as any, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
    return readTransfer(sig, tx as unknown as ParsedTxLike | null, account);
  };
  const demoAta = dep.demoWallet && dep.testUsdcMint ? (await associatedTokenPda(dep.demoWallet as any, dep.testUsdcMint as any))[0] : undefined;
  const launchTransfers = {
    seedDeposit: await transfer(dep.signatures?.seedDeposit, state.derived.vaultUsdc),
    demoFund: await transfer(dep.signatures?.demoFund, demoAta),
  };
  const lines = evaluateDevnet(state, {
    genesisHash,
    deployer,
    upgradeAuthority: str(args, "upgrade-authority"),
    programHash: str(args, "program-hash", "PROGRAM_HASH") ?? dep.executableHash ?? undefined,
    programId: UNWICKED_PROGRAM_ID,
    keeper: str(args, "keeper", "KEEPER_PUBKEY") ?? dep.config?.keeper ?? undefined,
    riskAuthority: str(args, "risk-authority", "RISK_AUTHORITY_PUBKEY") ?? dep.config?.riskAuthority ?? undefined,
    relayer: dep.relayer ?? undefined,
    faucet: dep.faucet ?? undefined,
    testUsdcMint: dep.testUsdcMint ?? undefined,
    markMirror: dep.markMirror,
    demoWallet: dep.demoWallet ?? undefined,
    launchTransfers,
    markets: DEVNET_MARKETS,
    txs: await signatureChecks(rpc, recorded),
    lookupTable,
  });
  console.log("cluster: devnet");
  console.log(`cluster rpc: ${rpcHost(rpcUrl)}`);
  console.log(`launch facts: ${depPath}`);
  console.log(`program:     ${UNWICKED_PROGRAM_ID}   mark mirror: ${MARK_MIRROR_ADDRESS}`);
  console.log("");
  for (const l of lines) console.log(formatLine(l));
  const t = summarize(lines);
  const infos = lines.filter((l) => l.status === "INFO").length;
  console.log("");
  console.log(`${t.pass} PASS, ${t.fail} FAIL, ${t.skip} SKIP${infos ? ` (+${infos} INFO: live balances, not checks)` : ""}`);
  process.exitCode = exitCode(lines);
}

async function main() {
  const cluster = str(args, "cluster", undefined, "mainnet");
  if (cluster === "devnet") return mainDevnet();
  if (cluster !== "mainnet") throw new Error(`--cluster must be mainnet or devnet, got "${cluster}"`);
  const rpcUrl = str(args, "rpc", "RPC_URL", DEFAULT_RPC)!;
  const rpc = createRpc(rpcUrl);
  const wrong = clusterProblems(await rpc.getGenesisHash().send(), "mainnet");
  if (wrong.length) throw new Error(`--cluster mainnet: ${wrong.join("; ")}`);
  const expectUndeployed = has(args, "expect-undeployed");
  const depPath = resolve(str(args, "deployments") ?? join(here, "..", "deployments", "mainnet.json"));
  const dep = JSON.parse(readFileSync(depPath, "utf8")) as Deployments;
  if (dep.programId && dep.programId !== UNWICKED_PROGRAM_ID) throw new Error(`${depPath} is for program ${dep.programId}, this repo's program is ${UNWICKED_PROGRAM_ID}`);

  const state = await readOnchain(rpc, { symbols: launchSymbols, isolatedSubs: isolatedSubsOf(LAUNCH_MARKETS).map((x) => x.sub) });

  let phoenix: PhoenixMarketInfo[] | undefined;
  if (!has(args, "no-phoenix")) {
    try {
      phoenix = await fetchPhoenixMarkets((str(args, "phoenix-api", "PHOENIX_API_BASE", PHOENIX_API) ?? PHOENIX_API).replace(/\/$/, ""));
    } catch {
      phoenix = undefined;
    }
  }

  const sigs = new Set<string>([...(dep.signatures?.deploy ? [dep.signatures.deploy] : []), ...(dep.signatures?.registerHedger ? [dep.signatures.registerHedger] : []), ...(dep.signatures?.init ?? []), ...(dep.signatures?.smoke ?? [])]);
  for (const t of (str(args, "txs") ?? "").split(",").map((x) => x.trim()).filter(Boolean)) sigs.add(t);
  const deployFile = str(args, "deploy-file");
  if (deployFile) {
    const j = JSON.parse(readFileSync(deployFile, "utf8")) as { steps?: { signatures?: string[] }[] };
    for (const st of j.steps ?? []) for (const s of st.signatures ?? []) if (!s.startsWith("dry-run")) sigs.add(s);
  }
  const txs: TxCheck[] = [];
  if (sigs.size) {
    const list = [...sigs];
    const res = await rpc.getSignatureStatuses(list as any, { searchTransactionHistory: true }).send();
    res.value.forEach((st, i) => {
      const signature = list[i]!;
      if (!st) txs.push({ signature, status: "missing" });
      else if (st.err) txs.push({ signature, status: "failed", detail: JSON.stringify(st.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
      else txs.push({ signature, status: "ok" });
    });
  }

  // Phoenix PerpAssetMap slot of each market on chain (what Market.asset_index must hold)
  const mapSlots: Record<string, number> = {};
  if (state.program.deployed && state.markets.some((m) => m.market)) {
    try {
      const phCtx = await fetchPhoenixContext(rpc as any);
      const mapAcc = await getAccount(rpc, phCtx.perpAssetMap);
      if (mapAcc) for (const m of state.markets) if (m.market) { const e = findEntryByMarket(mapAcc.data, m.market.phoenixMarket); if (e) mapSlots[m.symbol] = e.slot; }
    } catch {
      /* slots stay unknown: the market lines say so */
    }
  }
  let lookupTable: { address?: string; exists: boolean; addressCount: number } | undefined;
  if (dep.lookupTable) {
    const acc = await getAccount(rpc, dep.lookupTable as any);
    let count = 0;
    try { if (acc) count = parseLookupTable(acc.data).addresses.length; } catch { /* not a table */ }
    lookupTable = { address: dep.lookupTable, exists: !!acc, addressCount: count };
  }

  const lines = evaluate(state, {
    expectUndeployed,
    deployer: DEPLOYER,
    keeper: str(args, "keeper", "KEEPER_PUBKEY") ?? dep.config?.keeper ?? undefined,
    riskAuthority: str(args, "risk-authority", "RISK_AUTHORITY_PUBKEY") ?? dep.config?.riskAuthority ?? undefined,
    upgradeAuthority: str(args, "upgrade-authority"),
    programHash: str(args, "program-hash", "PROGRAM_HASH") ?? dep.executableHash ?? undefined,
    usdcMint: USDC_MINT,
    markets: LAUNCH_MARKETS,
    phoenix,
    txs,
    programId: UNWICKED_PROGRAM_ID,
    lookupTable,
    mapSlots,
  });

  console.log(`cluster rpc: ${rpcHost(rpcUrl)}`);
  console.log(`launch facts: ${depPath}`);
  console.log(`program:     ${UNWICKED_PROGRAM_ID}${expectUndeployed ? "   (expecting NOT deployed)" : ""}`);
  console.log("");
  for (const l of lines) console.log(formatLine(l));
  const t = summarize(lines);
  console.log("");
  console.log(`${t.pass} PASS, ${t.fail} FAIL, ${t.skip} SKIP`);
  process.exitCode = exitCode(lines);
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exitCode = 2;
});
