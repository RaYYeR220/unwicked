/**
 * Read-only launch verification. Prints PASS / FAIL / SKIP per line; exits non-zero on any FAIL.
 *
 *   pnpm verify:onchain --rpc <url> [--program-hash <sha256>] [--keeper <pubkey>] [--risk-authority <pubkey>]
 *                       [--upgrade-authority <pubkey|none>] [--txs <sig,sig,...>] [--deploy-file scripts/out/deploy-....json]
 *                       [--expect-undeployed] [--no-phoenix]
 *
 * Env fallbacks: RPC_URL, PROGRAM_HASH, KEEPER_PUBKEY, RISK_AUTHORITY_PUBKEY, PHOENIX_API_BASE.
 * `--expect-undeployed` is the pre-launch mode: a missing program passes, a present one fails.
 * It sends nothing and works against any cluster.
 */
import { readFileSync } from "node:fs";
import { UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import { has, parseArgs, str } from "./lib/args.ts";
import { createRpc } from "./lib/chain.ts";
import { DEFAULT_RPC, DEPLOYER, PHOENIX_API, USDC_MINT } from "./lib/constants.ts";
import { LAUNCH_MARKETS, type PhoenixMarketInfo, isolatedSubsOf, launchSymbols } from "./lib/markets.ts";
import { fetchPhoenixMarkets } from "./lib/phoenix.ts";
import { readOnchain } from "./lib/state.ts";
import { type TxCheck, evaluate, exitCode, formatLine, summarize } from "./lib/verify-lines.ts";

const args = parseArgs(process.argv.slice(2));

async function main() {
  const rpcUrl = str(args, "rpc", "RPC_URL", DEFAULT_RPC)!;
  const rpc = createRpc(rpcUrl);
  const expectUndeployed = has(args, "expect-undeployed");

  const state = await readOnchain(rpc, { symbols: launchSymbols, isolatedSubs: isolatedSubsOf(LAUNCH_MARKETS).map((x) => x.sub) });

  let phoenix: PhoenixMarketInfo[] | undefined;
  if (!has(args, "no-phoenix")) {
    try {
      phoenix = await fetchPhoenixMarkets((str(args, "phoenix-api", "PHOENIX_API_BASE", PHOENIX_API) ?? PHOENIX_API).replace(/\/$/, ""));
    } catch {
      phoenix = undefined;
    }
  }

  const sigs = new Set<string>((str(args, "txs") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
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

  const lines = evaluate(state, {
    expectUndeployed,
    deployer: DEPLOYER,
    keeper: str(args, "keeper", "KEEPER_PUBKEY"),
    riskAuthority: str(args, "risk-authority", "RISK_AUTHORITY_PUBKEY"),
    upgradeAuthority: str(args, "upgrade-authority"),
    programHash: str(args, "program-hash", "PROGRAM_HASH"),
    usdcMint: USDC_MINT,
    markets: LAUNCH_MARKETS,
    phoenix,
    txs,
    programId: UNWICKED_PROGRAM_ID,
  });

  console.log(`cluster rpc: ${rpcUrl.replace(/(api[-_]?key|token)=[^&]+/gi, "$1=***")}`);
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
