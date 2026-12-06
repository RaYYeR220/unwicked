/**
 * Pure evaluation of a devnet read against the devnet launch facts (deployments/devnet.json): PASS / FAIL / SKIP
 * per line, same rigor as the mainnet verifier (`verify-lines.ts`). `verify-onchain.ts --cluster devnet` does the
 * I/O; everything that decides a line is here and unit-tested.
 *
 * A missing recorded fact (hash, keeper, relayer, faucet, test mint, signatures) is a FAIL, never a skip, and
 * the expected values come from the record, not from the chain being checked.
 *
 * The launch amounts (N9: 100,000 test USDC into the vault, 1,000 to the demo wallet) are proven from the recorded
 * transactions, not from today's balances: trades, payouts and demo trades move those, and a healthy live system
 * must still pass. Today's balances are printed as INFO lines.
 */
import { MARK_MIRROR_ADDRESS, TOKEN_PROGRAM, liveSeriesOf, mirrorMarkFp, mirrorSymbol } from "@unwicked/sdk";
import { DEVNET_DEMO_USDC, DEVNET_MAX_OPEN_NOTIONAL_USD, DEVNET_SEED_USDC, clusterProblems } from "./devnet.ts";
import type { DevnetState } from "./devnet-state.ts";
import { DEFAULTS, type LaunchMarket } from "./markets.ts";
import { type Line, type TxCheck, check, fail, info, marketDiffs, pass, short, skip, txLine } from "./verify-lines.ts";

/** The mainnet build's executable hash: a devnet record must never carry it. */
export const MAINNET_EXECUTABLE_HASH = "394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** A recorded launch transfer as the chain has it: the token change of one account in that transaction. */
export interface TransferRead {
  signature: string;
  status: "ok" | "failed" | "missing";
  /** The token account whose change is checked. */
  account: string;
  mint?: string;
  /** Post minus pre balance of `account` in base units (a token account created in the transaction counts from 0). */
  delta?: bigint;
}

interface TokenBalanceLike {
  accountIndex: number;
  mint: string;
  uiTokenAmount: { amount: string };
}
/** The fields of a `getTransaction(..., { encoding: "jsonParsed" })` result that a transfer check reads. */
export interface ParsedTxLike {
  meta: { err: unknown; preTokenBalances?: TokenBalanceLike[] | null; postTokenBalances?: TokenBalanceLike[] | null } | null;
  transaction: { message: { accountKeys: ({ pubkey: string } | string)[] } };
}

/** The token change of `account` in a jsonParsed transaction (null transaction = not found on this cluster). */
export function readTransfer(signature: string, tx: ParsedTxLike | null | undefined, account: string): TransferRead {
  if (!tx) return { signature, status: "missing", account };
  if (!tx.meta || tx.meta.err) return { signature, status: "failed", account };
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const idx = keys.indexOf(account);
  const find = (xs: TokenBalanceLike[] | null | undefined) => (idx < 0 ? undefined : (xs ?? []).find((b) => b.accountIndex === idx));
  const pre = find(tx.meta.preTokenBalances);
  const post = find(tx.meta.postTokenBalances);
  const amount = (b?: TokenBalanceLike) => BigInt(b?.uiTokenAmount.amount ?? "0");
  return { signature, status: "ok", account, mint: post?.mint ?? pre?.mint, delta: amount(post) - amount(pre) };
}

/** PASS only when the recorded transaction exists, succeeded and moved exactly `want` test USDC into `dest`. */
function transferLine(what: string, field: string, t: TransferRead | undefined, dest: string, want: bigint, testMint?: string): Line {
  if (!t) return fail(`${what}: no transaction recorded (deployments/devnet.json ${field})`);
  if (t.status === "missing") return fail(`${what}: tx ${t.signature} not found on this cluster`);
  if (t.status === "failed") return fail(`${what}: tx ${t.signature} failed on chain`);
  if (testMint && t.mint !== testMint) return fail(`${what}: tx ${short(t.signature)} moved ${t.mint ?? "no token"} into ${dest}, not the test USDC mint ${testMint}`);
  return check(
    t.delta === want,
    `${what}: tx ${short(t.signature)} put ${want} micro test USDC into ${dest} (N9)`,
    `${what}: tx ${short(t.signature)} put ${t.delta ?? 0n} micro test USDC into ${dest}, expected ${want}`,
  );
}

export interface DevnetExpect {
  /** Genesis hash of the connected cluster; must be devnet's. */
  genesisHash?: string;
  deployer: string;
  /** Expected upgrade authority; "none" means immutable. Defaults to the deployer. */
  upgradeAuthority?: string;
  /** Recorded hash of the devnet build. */
  programHash?: string;
  programId: string;
  keeper?: string;
  riskAuthority?: string;
  /** The relayer allowed to post marks; must be the keeper. */
  relayer?: string;
  /** Mint authority of the test USDC mint. */
  faucet?: string;
  testUsdcMint?: string;
  /** Recorded MarkMirror address. */
  markMirror?: string;
  /** Recorded demo wallet (its test USDC balance is read into `DevnetState.demo`). */
  demoWallet?: string;
  /** The recorded launch transfers, read back from the chain (`signatures.seedDeposit`, `signatures.demoFund`). */
  launchTransfers?: { seedDeposit?: TransferRead; demoFund?: TransferRead };
  markets: readonly LaunchMarket[];
  txs?: TxCheck[];
  lookupTable?: { address?: string; exists: boolean; addressCount: number };
}

export function evaluateDevnet(s: DevnetState, e: DevnetExpect): Line[] {
  const L: Line[] = [];
  const p = s.program;

  // ---- cluster
  if (e.genesisHash) {
    const prob = clusterProblems(e.genesisHash, "devnet");
    L.push(prob.length ? fail(`not devnet: ${prob.join("; ")}`) : pass("connected cluster is devnet (genesis hash)"));
  } else L.push(fail("cluster identity not checked (no genesis hash)"));

  // ---- program
  if (!p.deployed) {
    L.push(fail(`program ${e.programId} not found or not executable on this cluster`));
    L.push(skip("program hash, config, mirror, vault, markets and series need a deployed program"));
    for (const t of e.txs ?? []) L.push(txLine(t));
    return L;
  }
  L.push(pass(`program ${e.programId} is deployed and executable`));
  L.push(p.programDataAddress ? pass(`program data account ${p.programDataAddress}`) : fail("program account does not point at a program data account"));
  const wantAuth = e.upgradeAuthority ?? e.deployer;
  if (p.upgradeAuthority === undefined) L.push(fail("program data account unreadable: cannot check the upgrade authority"));
  else if (wantAuth === "none") L.push(check(p.upgradeAuthority === null, "program is immutable (upgrade authority removed)", `upgrade authority is ${p.upgradeAuthority}, expected none`));
  else L.push(check(p.upgradeAuthority === wantAuth, `upgrade authority is ${wantAuth}`, `upgrade authority is ${p.upgradeAuthority ?? "none"}, expected ${wantAuth}`));
  if (e.programHash)
    L.push(check(p.hash === e.programHash.toLowerCase(), `executable hash ${short(p.hash ?? "")} matches the recorded devnet build`, `executable hash ${p.hash} does not match the recorded devnet build ${e.programHash}`));
  else L.push(fail(`no devnet build hash recorded (deployments/devnet.json executableHash or --program-hash); on chain: ${p.hash ?? "unreadable"}`));
  if (e.programHash) L.push(check(e.programHash.toLowerCase() !== MAINNET_EXECUTABLE_HASH, "recorded hash is not the mainnet build's", "recorded devnet hash is the MAINNET build's hash: the record is for the wrong build"));

  // ---- test USDC
  const m = s.testMint;
  if (!e.testUsdcMint) L.push(fail("no test USDC mint recorded"));
  else if (!m.exists) L.push(fail(`test USDC mint ${e.testUsdcMint} does not exist`));
  else {
    L.push(check(m.owner === TOKEN_PROGRAM, "test USDC is a classic SPL Token mint", `test USDC mint is owned by ${m.owner}, expected the classic SPL Token program`));
    L.push(check(m.decimals === 6, "test USDC has 6 decimals", `test USDC mint has ${m.decimals} decimals`));
    if (e.faucet) L.push(check(m.mintAuthority === e.faucet, `test USDC mint authority is the faucet ${short(e.faucet)}`, `test USDC mint authority is ${m.mintAuthority ?? "none"}, expected the faucet ${e.faucet}`));
    else L.push(fail(`no faucet pubkey recorded; mint authority on chain: ${m.mintAuthority ?? "none"}`));
    L.push(check(m.freezeAuthority === null, "test USDC has no freeze authority", `test USDC has a freeze authority ${m.freezeAuthority}`));
    L.push(check(m.supply > 0n, `${m.supply} micro test USDC minted`, "no test USDC minted"));
  }

  // ---- config
  const c = s.config;
  if (!c) L.push(fail("Config account missing or unreadable (init_config not run)"));
  else {
    L.push(check(c.admin === e.deployer, "config admin is the deployer", `config admin is ${c.admin}, expected ${e.deployer}`));
    if (e.keeper) L.push(check(c.keeper === e.keeper, "config keeper matches", `config keeper is ${c.keeper}, expected ${e.keeper}`));
    else L.push(fail(`no expected keeper recorded; on chain: ${c.keeper}`));
    if (e.riskAuthority) L.push(check(c.riskAuthority === e.riskAuthority, "config risk authority matches", `config risk authority is ${c.riskAuthority}, expected ${e.riskAuthority}`));
    else L.push(fail(`no expected risk authority recorded; on chain: ${c.riskAuthority}`));
    L.push(check(!c.paused, "protocol is not paused", "protocol is PAUSED"));
    if (e.testUsdcMint) L.push(check(c.usdcMint === e.testUsdcMint, "config USDC mint is the recorded test USDC mint", `config USDC mint is ${c.usdcMint}, expected the test mint ${e.testUsdcMint}`));
    L.push(
      check(
        c.markFreshSlots === DEFAULTS.markFreshSlots && c.cacheFreshSlots === DEFAULTS.cacheFreshSlots && c.navFreshSlots === DEFAULTS.navFreshSlots,
        `freshness windows are the defaults (mark ${DEFAULTS.markFreshSlots}, cache ${DEFAULTS.cacheFreshSlots}, nav ${DEFAULTS.navFreshSlots} slots)`,
        `freshness windows mark ${c.markFreshSlots} / cache ${c.cacheFreshSlots} / nav ${c.navFreshSlots} differ from the defaults`,
      ),
    );
    L.push(check(c.markFreshSlots <= 150n, `mark window ${c.markFreshSlots} is inside the mirror's 150-slot step window`, `mark window ${c.markFreshSlots} exceeds the mirror's 150-slot step window: the step bound would not hold`));
    L.push(check(c.paramsStaleSecs === DEFAULTS.paramsStaleSecs, `params stale window is ${DEFAULTS.paramsStaleSecs} s`, `params stale window is ${c.paramsStaleSecs} s`));
    L.push(check(c.stressCapBps === DEFAULTS.stressCapBps, `stress cap is ${DEFAULTS.stressCapBps} bps`, `stress cap is ${c.stressCapBps} bps, expected ${DEFAULTS.stressCapBps}`));
    L.push(check(c.marketCount === e.markets.length, `${c.marketCount} markets registered`, `${c.marketCount} markets registered, expected ${e.markets.length}`));
  }

  // ---- mark mirror
  const mir = s.mirror;
  if (e.markMirror) L.push(check(e.markMirror === MARK_MIRROR_ADDRESS, "recorded MarkMirror is the program's [marks] PDA", `recorded MarkMirror ${e.markMirror} is not the [marks] PDA ${MARK_MIRROR_ADDRESS}`));
  else L.push(fail("no MarkMirror address recorded"));
  if (!mir) L.push(fail(`MarkMirror ${MARK_MIRROR_ADDRESS} missing or unreadable (init_mark_mirror not run)`));
  else {
    L.push(check(s.mirrorOwner === e.programId, "MarkMirror is owned by the program", `MarkMirror is owned by ${s.mirrorOwner}`));
    if (e.relayer) L.push(check(mir.relayer === e.relayer, `mirror relayer is ${short(e.relayer)}`, `mirror relayer is ${mir.relayer}, expected ${e.relayer}`));
    else L.push(fail(`no relayer recorded; on chain: ${mir.relayer}`));
    if (e.relayer && e.keeper) L.push(check(e.relayer === e.keeper, "the relayer is the keeper", `the recorded relayer ${e.relayer} is not the keeper ${e.keeper}`));
    L.push(check(mir.entries.length >= e.markets.length, `${mir.entries.length} entries in the mirror`, `${mir.entries.length} mirror entries, expected at least ${e.markets.length}`));
  }

  // ---- vault
  const v = s.vault;
  if (!v) L.push(fail("Vault account missing or unreadable (init_vault not run)"));
  else {
    L.push(check(v.usdc === s.derived.vaultUsdc, "vault USDC account is the vault-usdc PDA", `vault USDC account is ${v.usdc}`));
    L.push(check(v.shareMint === s.derived.shareMint, "share mint is the share-mint PDA", `share mint is ${v.shareMint}`));
    L.push(check(s.shareMintOwner === TOKEN_2022, "share mint is owned by Token-2022", `share mint owner is ${s.shareMintOwner ?? "missing"}, expected Token-2022`));
    L.push(check(s.shareSupply > 0n, `vault is seeded (${s.shareSupply} share units minted)`, "vault is not seeded: no shares minted"));
    // N9: the seed deposit is exactly 100,000 test USDC and the first deposit mints shares 1:1, so the deployer must hold at least that many share units
    L.push(
      check(
        s.deployerShares >= DEVNET_SEED_USDC,
        `seed deposit: the deployer holds ${s.deployerShares} share units (seed ${DEVNET_SEED_USDC} micro test USDC)`,
        `seed deposit: the deployer holds ${s.deployerShares} share units, below the ${DEVNET_SEED_USDC} a 100,000 test USDC seed mints 1:1 (a short seed, or the deployer withdrew shares)`,
      ),
    );
    // N9: the seed itself, from its recorded transaction (the live balance moves with every trade and payout)
    L.push(transferLine("seed deposit", "signatures.seedDeposit", e.launchTransfers?.seedDeposit, "the vault", DEVNET_SEED_USDC, e.testUsdcMint));
    L.push(info(`vault holds ${s.vaultUsdcBalance} micro test USDC now (seed ${DEVNET_SEED_USDC}; moves with trades, payouts and deposits)`));
  }

  // ---- markets
  const seriesByAddr = new Map(s.series.map((x) => [x.address, x.series]));
  for (const row of e.markets) {
    const ms = s.markets.find((x) => x.symbol === row.symbol);
    const mk = ms?.market;
    if (!ms || !mk) {
      L.push(fail(`${row.symbol}: market account missing`));
      continue;
    }
    if (c && !c.markets.slice(0, c.marketCount).includes(ms.address)) L.push(fail(`${row.symbol}: market ${ms.address} is not registered in Config`));
    L.push(
      check(
        row.maxOpenNotionalUsd === DEVNET_MAX_OPEN_NOTIONAL_USD && mk.maxOpenNotionalUsdc === BigInt(DEVNET_MAX_OPEN_NOTIONAL_USD) * 1_000_000n,
        `${row.symbol}: max open notional is $${DEVNET_MAX_OPEN_NOTIONAL_USD} (N9)`,
        `${row.symbol}: max open notional is ${mk.maxOpenNotionalUsdc} micro-USDC, N9 says $${DEVNET_MAX_OPEN_NOTIONAL_USD}`,
      ),
    );
    const diffs = marketDiffs(mk, row);
    L.push(
      check(
        diffs.length === 0,
        `${row.symbol}: market params match the devnet table (${mk.maxLev}x, spacing ${mk.spacingBps}, gap ${mk.gapBps}, cap $${mk.maxOpenNotionalUsdc / 1_000_000n}, step ${mk.maxHedgeStepLots} lots)`,
        `${row.symbol}: market params differ from the devnet table: ${diffs.join(", ")}`,
      ),
    );
    // identity and freshness from the mirror
    const ent = mir?.entries.find((x) => x.assetIndex === mk.assetIndex);
    if (!mir) L.push(fail(`${row.symbol}: no mirror to read the mark from`));
    else if (!ent) L.push(fail(`${row.symbol}: asset index ${mk.assetIndex} has no mirror entry`));
    else {
      const id: string[] = [];
      if (ent.marketAccount !== mk.phoenixMarket) id.push(`market ${ent.marketAccount} vs ${mk.phoenixMarket}`);
      if (ent.tickSize !== mk.tickSize) id.push(`tick ${ent.tickSize} vs ${mk.tickSize}`);
      if (ent.baseLotDecimals !== mk.baseLotsDecimals) id.push(`lot decimals ${ent.baseLotDecimals} vs ${mk.baseLotsDecimals}`);
      if (mirrorSymbol(ent) !== row.symbol) id.push(`symbol ${mirrorSymbol(ent)}`);
      L.push(check(id.length === 0, `${row.symbol}: mirror entry ${mk.assetIndex} matches the market (tick ${ent.tickSize}, lots 10^-${ent.baseLotDecimals})`, `${row.symbol}: mirror entry differs from the market: ${id.join("; ")}`));
      const window = c ? c.markFreshSlots : DEFAULTS.markFreshSlots;
      const age = s.slot - ent.postedSlot;
      const usd = Number(mirrorMarkFp(ent) / 1_000_000n) / 1_000_000;
      L.push(
        check(
          age >= 0n && age <= window,
          `${row.symbol}: mirror mark ${usd} posted ${age} slots ago (window ${window})`,
          `${row.symbol}: mirror mark posted ${age} slots ago, past the ${window}-slot window (sales halt; is the keeper relaying?)`,
        ),
      );
    }
    const age = s.nowSecs - Number(mk.paramsTs);
    const stale = c ? Number(c.paramsStaleSecs) : Number(DEFAULTS.paramsStaleSecs);
    L.push(check(age >= -60 && age <= stale, `${row.symbol}: risk params are ${Math.max(age, 0)} s old (sigma ${mk.vol.sigmaAtmPpm} ppm)`, `${row.symbol}: risk params are ${age} s old, past the ${stale} s window (sales blocked)`));
    L.push(check(mk.vol.sigmaAtmPpm >= mk.sigmaMinPpm && mk.vol.sigmaAtmPpm <= mk.sigmaMaxPpm, `${row.symbol}: sigma inside its bounds`, `${row.symbol}: sigma ${mk.vol.sigmaAtmPpm} outside ${mk.sigmaMinPpm}..${mk.sigmaMaxPpm}`));
    const liveAddrs = liveSeriesOf(mk);
    const open = liveAddrs
      .map((a) => seriesByAddr.get(a))
      .filter((x): x is NonNullable<typeof x> => !!x && x.status === 0 && Number(x.expiryTs) > s.nowSecs);
    const kinds = open.map((x) => ["daily", "weekly", "event"][x.kind] ?? `kind${x.kind}`).join(", ");
    L.push(check(open.length > 0, `${row.symbol}: ${open.length} live open series (${kinds})`, `${row.symbol}: no live open series (${liveAddrs.length} slots used)`));
  }

  // ---- demo wallet (N9): recorded, and funded with 1,000 test USDC at launch (its balance then moves with every demo trade)
  if (!e.demoWallet) L.push(fail("no demo wallet recorded"));
  else {
    L.push(transferLine("demo wallet funding", "signatures.demoFund", e.launchTransfers?.demoFund, `demo wallet ${short(e.demoWallet)}`, DEVNET_DEMO_USDC, e.testUsdcMint));
    L.push(info(`demo wallet ${short(e.demoWallet)} holds ${s.demo.usdc} micro test USDC now (a demo trade spends about 15 test USDC; the keeper refills it under 200)`));
  }

  // ---- hedging is off, not misconfigured: nothing to check for Phoenix accounts on devnet (N4)

  // ---- lookup table
  if (!e.lookupTable?.address) L.push(fail("no lookup table address recorded"));
  else
    L.push(
      check(
        e.lookupTable.exists && e.lookupTable.addressCount > 0,
        `lookup table ${e.lookupTable.address} exists with ${e.lookupTable.addressCount} addresses`,
        `lookup table ${e.lookupTable.address} does not exist on this cluster`,
      ),
    );

  if (!e.txs || e.txs.length === 0) L.push(fail("no transaction signatures recorded or given (deploy / init): nothing to check"));
  for (const t of e.txs ?? []) L.push(txLine(t));
  return L;
}
