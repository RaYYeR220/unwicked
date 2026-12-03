/**
 * Register the vault's hedger PDA as a Phoenix trader (cross account, 128 positions).
 *
 *   pnpm register:hedger                 # dry run (default): asks Phoenix to BUILD the instructions, creates nothing
 *   pnpm register:hedger --send --yes    # signs with the deployer, Phoenix co-signs as onboarder and submits
 *
 * Flags / env: --rpc (RPC_URL), --deployer-keypair (DEPLOYER_KEYPAIR_PATH), --phoenix-api (PHOENIX_API_BASE),
 * --max-positions (default 128).
 */
import {
  type Instruction,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { PHOENIX_PROD, associatedTokenPda, phoenixTraderPda } from "@unwicked/sdk";
import { KNOWN_ONBOARDER, checkRegisterResponse, checkSimDelta } from "./lib/register-guard.ts";
import { fmtSol, has, parseArgs, str } from "./lib/args.ts";
import { createRpc, explorerAcct, explorerTx, getAccount, getAccounts, getSolBalance, loadSigner, simulateAccounts, tokenAmount, waitForSignature } from "./lib/chain.ts";
import { DEFAULT_DEPLOYER_KEYPAIR, DEFAULT_RPC, DEPLOYER, HEDGER_PDA, PHOENIX_API, USDC_MINT, rentExempt } from "./lib/constants.ts";
import {
  type BuildRegisterResponse,
  capabilityNames,
  decodeApiInstruction,
  hasCapabilities,
  httpJson,
  isBuildRegisterResponse,
  parseTraderHeader,
  toKitInstruction,
  traderAccountSize,
} from "./lib/phoenix.ts";

const args = parseArgs(process.argv.slice(2));
const send = has(args, "send");
const yes = has(args, "yes");
const rpcUrl = str(args, "rpc", "RPC_URL", DEFAULT_RPC)!;
const phoenixApi = (str(args, "phoenix-api", "PHOENIX_API_BASE", PHOENIX_API) ?? PHOENIX_API).replace(/\/$/, "");
const maxPositions = Number(str(args, "max-positions", undefined, "128"));
if (!Number.isInteger(maxPositions) || maxPositions < 32 || maxPositions > 128) {
  console.error("ERROR: --max-positions must be an integer in 32..=128");
  process.exit(1);
}
const keypairPath = str(args, "deployer-keypair", "DEPLOYER_KEYPAIR_PATH", DEFAULT_DEPLOYER_KEYPAIR)!;

const out = (s = "") => console.log(s);

async function main() {
  if (send && !yes) throw new Error("--send needs --yes. Nothing was sent.");
  const rpc = createRpc(rpcUrl);
  const body = { traderAuthority: HEDGER_PDA, txFeePayer: DEPLOYER, maxPositions };

  out(`mode:            ${send ? "SEND" : "DRY RUN (nothing is created, nothing is sent)"}`);
  out(`phoenix api:     ${phoenixApi}`);
  out(`request:         POST ${phoenixApi}/v1/exchange/build-register-ixs`);
  out(`body:            ${JSON.stringify(body)}`);

  const res = await httpJson(`${phoenixApi}/v1/exchange/build-register-ixs`, { method: "POST", body: JSON.stringify(body) });
  out(`response status: ${res.status}`);
  if (!res.ok || !isBuildRegisterResponse(res.json)) {
    out("PHOENIX REFUSED OR RETURNED AN UNEXPECTED SHAPE. Response body verbatim:");
    out(res.text);
    out("");
    out("Fallback: the operator route (docs: DEPLOY.md, 'If Phoenix refuses to register'). Nothing was created.");
    process.exitCode = 2;
    return;
  }
  const built: BuildRegisterResponse = res.json;
  out(`traderPda:       ${built.traderPda}`);
  out(`traderOnboarder: ${built.traderOnboarder}`);
  out(`txFeePayer:      ${built.txFeePayer}`);
  out(`maxPositions:    ${built.maxPositions}`);
  out(`includeRegisterTrader: ${built.includeRegisterTrader}${built.includeRegisterTrader ? "" : "  (already registered: only capabilities would be set)"}`);
  out(`instructions:    ${built.instructions.length}`);
  const [expectedTrader] = await phoenixTraderPda(PHOENIX_PROD.program, HEDGER_PDA, 0);
  out(`derived trader PDA (seeds trader, hedger, [0,0]): ${expectedTrader}${expectedTrader === built.traderPda ? "  matches" : "  MISMATCH"}`);
  if (expectedTrader !== built.traderPda) throw new Error(`Phoenix trader PDA ${built.traderPda} is not the PDA derived from the hedger (${expectedTrader}); stop.`);
  const guardProblems = checkRegisterResponse(built, { deployer: DEPLOYER, hedger: HEDGER_PDA, expectedTrader, maxPositions, onboarder: str(args, "onboarder", undefined, KNOWN_ONBOARDER) });
  out(`allowlist:       ${guardProblems.length ? "REFUSED" : "ok (2 Phoenix instructions: register_trader, set_trader_capabilities_delegated; deployer pays, onboarder co-signs)"}`);
  for (const g of guardProblems) out(`  ! ${g}`);
  if (guardProblems.length) throw new Error("Phoenix's response is not the expected registration; nothing will be signed.");

  const decoded = built.instructions.map(decodeApiInstruction);
  let totalRent = 0n;
  const created: { account: string; space: number; rent: bigint; note: string }[] = [];
  decoded.forEach((d, n) => {
    out("");
    out(`#${n} program ${d.program} (${d.programName})  discriminator ${d.discriminatorHex}  data ${d.dataLen} bytes${d.summary ? `  ${d.summary}` : ""}`);
    d.accounts.forEach((a, k) =>
      out(`     [${k}] ${a.pubkey}  ${a.signer ? "signer" : "      "} ${a.writable ? "writable" : "readonly"}${a.pubkey === built.traderOnboarder ? "  <- Phoenix onboarder (co-signs server side)" : ""}${a.pubkey === DEPLOYER ? "  <- deployer (fee payer)" : ""}`),
    );
    for (const c of d.creates) {
      const space = c.space ?? 0;
      const rent = c.lamports ?? rentExempt(space);
      created.push({ account: c.account, space, rent, note: c.note });
      totalRent += rent;
    }
  });

  // Phoenix creates the trader account inside its register_trader instruction (a CPI), so no System
  // CreateAccount shows up at the top level: estimate it from the account layout.
  if (built.includeRegisterTrader && !created.some((c) => c.account === built.traderPda)) {
    const space = traderAccountSize(built.maxPositions);
    let rent = rentExempt(space);
    try {
      rent = await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();
    } catch {
      /* formula estimate stays */
    }
    created.push({ account: built.traderPda, space, rent, note: "Phoenix trader account, created by register_trader (CPI); size = 224 header + 16 + 40 x maxPositions" });
    totalRent += rent;
  }

  out("");
  out("Accounts this would create:");
  if (created.length === 0) out("  none");
  for (const c of created) out(`  ${c.account}  ${c.space} bytes  rent ${fmtSol(c.rent)} SOL  (${c.note})`);
  out(`Estimated rent: ${fmtSol(totalRent)} SOL, plus about 0.000005 SOL transaction fee (the onboarder pays 0 lamports).`);

  const existing = await getAccount(rpc, expectedTrader).catch(() => undefined);
  out(`Trader account on chain now: ${existing ? `exists (owner ${existing.owner}, ${existing.data.length} bytes)` : "not found"}`);
  try {
    out(`Deployer balance: ${fmtSol(await getSolBalance(rpc, DEPLOYER))} SOL`);
  } catch (e) {
    out(`Deployer balance: unavailable (${(e as Error).message})`);
  }

  if (!send) {
    out("");
    out("DRY RUN complete. Re-run with --send --yes once the deployer is funded.");
    return;
  }

  // ---------------------------------------------------------------- send
  if (!built.includeRegisterTrader) {
    out("Phoenix says the trader is already registered; verifying only.");
  } else {
    const signer = await loadSigner(keypairPath);
    if (signer.address !== DEPLOYER) throw new Error(`keypair ${keypairPath} is ${signer.address}, expected the deployer ${DEPLOYER}`);
    const bal = await getSolBalance(rpc, DEPLOYER);
    if (bal < totalRent + 50_000n) throw new Error(`deployer holds ${fmtSol(bal)} SOL, needs about ${fmtSol(totalRent + 50_000n)}. Nothing was sent.`);
    const ixs: Instruction[] = built.instructions.map(toKitInstruction);
    // simulate first: SOL out must stay within rent + fee, USDC must not move
    const [usdcAta] = await associatedTokenPda(DEPLOYER, USDC_MINT);
    const [preAcc] = await getAccounts(rpc, [usdcAta]);
    const preSol = await getSolBalance(rpc, DEPLOYER);
    const sim = await simulateAccounts(rpc, ixs, DEPLOYER, [DEPLOYER, usdcAta]);
    if (!sim.ok) throw new Error(`simulation failed: ${sim.err}. Nothing was signed.`);
    const postSol = sim.accounts[0]?.lamports ?? 0n;
    const postUsdcAcc = sim.accounts[1];
    const simProblems = checkSimDelta({
      preSol,
      postSol,
      preUsdc: preAcc ? tokenAmount(preAcc) : null,
      postUsdc: postUsdcAcc ? tokenAmount({ lamports: postUsdcAcc.lamports, owner: DEPLOYER, executable: false, data: postUsdcAcc.data }) : null,
      expectedRent: (totalRent * 11n) / 10n,
      feeAllowance: 50_000n,
    });
    out(`simulation:      ${simProblems.length ? "REFUSED" : `ok (SOL out ${fmtSol(preSol - postSol)}, USDC unchanged)`}`);
    for (const g of simProblems) out(`  ! ${g}`);
    if (simProblems.length) throw new Error("Simulation moves more than the registration should; nothing was signed.");
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const signed = await partiallySignTransactionMessageWithSigners(message);
    const wire = getBase64EncodedWireTransaction(signed);
    const sendRes = await httpJson(`${phoenixApi}/v1/exchange/send-register-ixs`, {
      method: "POST",
      body: JSON.stringify({ transaction: wire, traderAuthority: HEDGER_PDA, txFeePayer: DEPLOYER, maxPositions }),
    });
    out(`send-register-ixs status: ${sendRes.status}`);
    const sig = (sendRes.json as { signature?: string } | undefined)?.signature;
    if (!sendRes.ok || !sig) {
      out("send-register-ixs refused. Response body verbatim:");
      out(sendRes.text);
      process.exitCode = 2;
      return;
    }
    out(`signature: ${sig}`);
    out(`explorer:  ${explorerTx(sig)}`);
    await waitForSignature(rpc, sig, 90_000);
  }

  // confirm: trader account exists, owned by Phoenix, authority = hedger, trading capability set
  let acc = await getAccount(rpc, expectedTrader);
  for (let i = 0; !acc && i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    acc = await getAccount(rpc, expectedTrader);
  }
  if (!acc) throw new Error(`trader account ${built.traderPda} not found after registration`);
  const h = parseTraderHeader(acc.data);
  const checks: [string, boolean][] = [
    ["owned by the Phoenix program", acc.owner === PHOENIX_PROD.program],
    ["header parses", !!h],
    ["authority is the hedger PDA", h?.authority === HEDGER_PDA],
    ["max positions matches", h?.maxPositions === maxPositions],
    ["trading capability set (place market, deposit, withdraw)", !!h && hasCapabilities(h.flags)],
  ];
  out("");
  out(`trader account ${built.traderPda}  ${explorerAcct(built.traderPda)}`);
  if (h) out(`capability flags: 0x${h.flags.toString(16)} [${capabilityNames(h.flags).join(", ")}]`);
  let bad = 0;
  for (const [t, ok] of checks) {
    out(`${ok ? "PASS" : "FAIL"}  ${t}`);
    if (!ok) bad++;
  }
  if (bad) {
    process.exitCode = 1;
    out("Registration not confirmed. Do not run init until every line passes (check the header layout against the REST trader view if only the flags line fails).");
  } else out("Registered. Record the signature above in your ship state.");
}

main().catch((e) => {
  console.error(`ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
});
