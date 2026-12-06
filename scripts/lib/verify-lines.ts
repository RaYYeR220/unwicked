/**
 * Pure evaluation of an on-chain read against the launch expectations: PASS / FAIL / SKIP per line.
 * `verify-onchain.ts` does the I/O; everything that decides a line is here and unit-tested.
 */
import { type Market, PHOENIX_PROD, liveSeriesOf, marketSymbol } from "@unwicked/sdk";
import { DEFAULTS, type LaunchMarket, type PhoenixMarketInfo } from "./markets.ts";
import { capabilityNames, hasCapabilities } from "./phoenix.ts";
import type { OnchainState } from "./state.ts";

/** INFO is a reading, not a check: printed, never counted by `summarize` and never a reason to exit non-zero. */
export type Status = "PASS" | "FAIL" | "SKIP" | "INFO";
export interface Line {
  status: Status;
  text: string;
}

export interface TxCheck {
  signature: string;
  status: "ok" | "failed" | "missing";
  detail?: string;
}

export interface Expect {
  expectUndeployed: boolean;
  deployer: string;
  keeper?: string;
  riskAuthority?: string;
  /** Expected upgrade authority; "none" means the program must be immutable. Defaults to the deployer. */
  upgradeAuthority?: string;
  programHash?: string;
  usdcMint: string;
  markets: readonly LaunchMarket[];
  /** Live Phoenix market list; undefined = could not be fetched (those lines SKIP). */
  phoenix?: PhoenixMarketInfo[];
  txs?: TxCheck[];
  programId: string;
  /** Recorded address lookup table (deployments/mainnet.json) and what the chain says about it. */
  lookupTable?: { address?: string; exists: boolean; addressCount: number };
  /** Slot of each launch market in Phoenix's on-chain PerpAssetMap: what Market.asset_index must be. */
  mapSlots?: Record<string, number>;
}

export const pass = (text: string): Line => ({ status: "PASS", text });
export const fail = (text: string): Line => ({ status: "FAIL", text });
export const skip = (text: string): Line => ({ status: "SKIP", text });
export const info = (text: string): Line => ({ status: "INFO", text });
export const check = (ok: boolean, good: string, bad: string): Line => (ok ? pass(good) : fail(bad));

export const short = (a: string) => `${a.slice(0, 4)}..${a.slice(-4)}`;
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** What differs between an on-chain market and its row of the launch table (empty = matches). */
export function marketDiffs(m: Market, row: LaunchMarket): string[] {
  const sym = marketSymbol(m);
  const diffs: string[] = [];
  if (sym !== row.symbol) diffs.push(`symbol ${sym}`);
  if (m.maxLev !== row.maxLev) diffs.push(`maxLev ${m.maxLev}!=${row.maxLev}`);
  if (m.spacingBps !== row.spacingBps) diffs.push(`spacing ${m.spacingBps}!=${row.spacingBps}`);
  if (m.gapBps !== row.gapBps) diffs.push(`gap ${m.gapBps}!=${row.gapBps}`);
  if (m.isolatedSub !== row.isolatedSub) diffs.push(`isolatedSub ${m.isolatedSub}!=${row.isolatedSub}`);
  if (m.maxOpenNotionalUsdc !== BigInt(row.maxOpenNotionalUsd) * 1_000_000n) diffs.push(`maxOpenNotional ${m.maxOpenNotionalUsdc}`);
  if (m.hedgeBandUsdc !== BigInt(row.hedgeBandUsd) * 1_000_000n) diffs.push(`hedgeBand ${m.hedgeBandUsdc}`);
  if (m.slippageBps !== DEFAULTS.slippageBps) diffs.push(`slippage ${m.slippageBps}!=${DEFAULTS.slippageBps}`);
  if (m.spreadBps !== DEFAULTS.spreadBps) diffs.push(`spread ${m.spreadBps}!=${DEFAULTS.spreadBps}`);
  if (m.minFeeBps !== DEFAULTS.minFeeBps) diffs.push(`minFee ${m.minFeeBps}!=${DEFAULTS.minFeeBps}`);
  if (m.sigmaMinPpm !== row.sigmaMinPpm || m.sigmaMaxPpm !== row.sigmaMaxPpm) diffs.push(`sigma bounds ${m.sigmaMinPpm}..${m.sigmaMaxPpm}`);
  if (m.maxHedgeStepLots <= 0n) diffs.push("maxHedgeStepLots is 0");
  return diffs;
}

export function evaluate(s: OnchainState, e: Expect): Line[] {
  const L: Line[] = [];
  const p = s.program;

  // ---- program
  if (!p.deployed) {
    if (e.expectUndeployed) L.push(pass(`program ${e.programId} is not deployed yet (expected before launch)`));
    else L.push(fail(`program ${e.programId} not found or not executable on this cluster`));
    L.push(skip("program hash, config, vault, markets and series need a deployed program"));
    L.push(...hedgerLines(s, true));
    for (const t of e.txs ?? []) L.push(txLine(t));
    return L;
  }
  if (e.expectUndeployed) L.push(fail(`program ${e.programId} is deployed but --expect-undeployed was given`));
  else L.push(pass(`program ${e.programId} is deployed and executable`));
  L.push(p.programDataAddress ? pass(`program data account ${p.programDataAddress}`) : fail("program account does not point at a program data account"));
  const wantAuth = e.upgradeAuthority ?? e.deployer;
  if (p.upgradeAuthority === undefined) L.push(fail("program data account unreadable: cannot check the upgrade authority"));
  else if (wantAuth === "none")
    L.push(check(p.upgradeAuthority === null, "program is immutable (upgrade authority removed)", `upgrade authority is ${p.upgradeAuthority}, expected none`));
  else
    L.push(check(p.upgradeAuthority === wantAuth, `upgrade authority is ${wantAuth}`, `upgrade authority is ${p.upgradeAuthority ?? "none"}, expected ${wantAuth}`));
  if (e.programHash) {
    L.push(
      check(
        p.hash === e.programHash.toLowerCase(),
        `executable hash ${short(p.hash ?? "")} matches the provided hash`,
        `executable hash ${p.hash} does not match the provided ${e.programHash}`,
      ),
    );
  } else L.push(fail(`no executable hash recorded (deployments/mainnet.json executableHash or --program-hash); on chain: ${p.hash ?? "unreadable"}`));

  // ---- config
  const c = s.config;
  if (!c) {
    L.push(fail("Config account missing or unreadable (init_config not run)"));
  } else {
    L.push(check(c.admin === e.deployer, "config admin is the deployer", `config admin is ${c.admin}, expected ${e.deployer}`));
    if (e.keeper) L.push(check(c.keeper === e.keeper, "config keeper matches", `config keeper is ${c.keeper}, expected ${e.keeper}`));
    else L.push(fail(`no expected keeper recorded; on chain: ${c.keeper}`));
    if (e.riskAuthority)
      L.push(check(c.riskAuthority === e.riskAuthority, "config risk authority matches", `config risk authority is ${c.riskAuthority}, expected ${e.riskAuthority}`));
    else L.push(fail(`no expected risk authority recorded; on chain: ${c.riskAuthority}`));
    L.push(check(!c.paused, "protocol is not paused", "protocol is PAUSED"));
    L.push(check(c.usdcMint === e.usdcMint, "config USDC mint is mainnet USDC", `config USDC mint is ${c.usdcMint}, expected ${e.usdcMint}`));
    L.push(
      check(
        c.markFreshSlots === DEFAULTS.markFreshSlots && c.cacheFreshSlots === DEFAULTS.cacheFreshSlots && c.navFreshSlots === DEFAULTS.navFreshSlots,
        `freshness windows are the defaults (mark ${DEFAULTS.markFreshSlots}, cache ${DEFAULTS.cacheFreshSlots}, nav ${DEFAULTS.navFreshSlots} slots)`,
        `freshness windows mark ${c.markFreshSlots} / cache ${c.cacheFreshSlots} / nav ${c.navFreshSlots} differ from the defaults`,
      ),
    );
    L.push(check(c.paramsStaleSecs === DEFAULTS.paramsStaleSecs, `params stale window is ${DEFAULTS.paramsStaleSecs} s`, `params stale window is ${c.paramsStaleSecs} s`));
    L.push(check(c.stressCapBps === DEFAULTS.stressCapBps, `stress cap is ${DEFAULTS.stressCapBps} bps`, `stress cap is ${c.stressCapBps} bps, expected ${DEFAULTS.stressCapBps}`));
    L.push(check(c.marketCount === e.markets.length, `${c.marketCount} markets registered`, `${c.marketCount} markets registered, expected ${e.markets.length}`));
  }

  // ---- vault
  const v = s.vault;
  if (!v) L.push(fail("Vault account missing or unreadable (init_vault not run)"));
  else {
    L.push(check(v.usdc === s.derived.vaultUsdc, "vault USDC account is the vault-usdc PDA", `vault USDC account is ${v.usdc}`));
    L.push(check(v.shareMint === s.derived.shareMint, "share mint is the share-mint PDA", `share mint is ${v.shareMint}`));
    L.push(check(s.shareMintOwner === TOKEN_2022, "share mint is owned by Token-2022", `share mint owner is ${s.shareMintOwner ?? "missing"}, expected Token-2022`));
    L.push(check(s.shareSupply > 0n, `vault is seeded (${s.shareSupply} share units minted)`, "vault is not seeded: no shares minted"));
  }

  // ---- hedger on Phoenix
  L.push(...hedgerLines(s, false));

  // ---- markets
  const live = e.phoenix ? new Map(e.phoenix.map((m) => [m.symbol, m])) : undefined;
  const seriesByAddr = new Map(s.series.map((x) => [x.address, x.series]));
  for (const row of e.markets) {
    const ms = s.markets.find((m) => m.symbol === row.symbol);
    const m = ms?.market;
    if (!ms || !m) {
      L.push(fail(`${row.symbol}: market account missing`));
      continue;
    }
    if (c && !c.markets.slice(0, c.marketCount).includes(ms.address)) L.push(fail(`${row.symbol}: market ${ms.address} is not registered in Config`));
    const diffs = marketDiffs(m, row);
    L.push(
      check(
        diffs.length === 0,
        `${row.symbol}: market params match the launch table (${m.maxLev}x, spacing ${m.spacingBps}, gap ${m.gapBps}, sub ${m.isolatedSub}, cap $${m.maxOpenNotionalUsdc / 1_000_000n}, step ${m.maxHedgeStepLots} lots)`,
        `${row.symbol}: market params differ from the launch table: ${diffs.join(", ")}`,
      ),
    );
    if (live) {
      const ph = live.get(row.symbol);
      if (!ph) L.push(fail(`${row.symbol}: not listed by Phoenix any more`));
      else {
        const pd: string[] = [];
        if (m.phoenixMarket !== ph.marketPubkey) pd.push(`market ${m.phoenixMarket} vs Phoenix ${ph.marketPubkey}`);
        if (m.tickSize !== ph.tickSize) pd.push(`tick ${m.tickSize} vs ${ph.tickSize}`);
        if (m.baseLotsDecimals !== ph.baseLotsDecimals) pd.push(`lot decimals ${m.baseLotsDecimals} vs ${ph.baseLotsDecimals}`);
        L.push(
          check(
            pd.length === 0,
            `${row.symbol}: Phoenix identity matches (market ${short(ph.marketPubkey)}, asset ${ph.assetId}, tick ${ph.tickSize}, lots 10^-${ph.baseLotsDecimals})`,
            `${row.symbol}: Phoenix identity differs: ${pd.join("; ")}`,
          ),
        );
      }
    } else L.push(skip(`${row.symbol}: Phoenix identity not compared (markets API unavailable)`));
    // from Phoenix's on-chain map, so it runs even when the REST API is down
    const slot = e.mapSlots?.[row.symbol];
    if (slot === undefined) L.push(fail(`${row.symbol}: Phoenix PerpAssetMap slot unknown (market not found in the map)`));
    else
      L.push(
        check(
          m.assetIndex === slot,
          `${row.symbol}: asset index ${m.assetIndex} is its PerpAssetMap slot`,
          `${row.symbol}: asset index ${m.assetIndex} is not its PerpAssetMap slot ${slot}`,
        ),
      );
    const age = s.nowSecs - Number(m.paramsTs);
    const stale = c ? Number(c.paramsStaleSecs) : Number(DEFAULTS.paramsStaleSecs);
    L.push(
      check(
        age >= -60 && age <= stale,
        `${row.symbol}: risk params are ${Math.max(age, 0)} s old (sigma ${m.vol.sigmaAtmPpm} ppm)`,
        `${row.symbol}: risk params are ${age} s old, past the ${stale} s window (sales blocked)`,
      ),
    );
    L.push(
      check(
        m.vol.sigmaAtmPpm >= m.sigmaMinPpm && m.vol.sigmaAtmPpm <= m.sigmaMaxPpm,
        `${row.symbol}: sigma inside its bounds`,
        `${row.symbol}: sigma ${m.vol.sigmaAtmPpm} outside ${m.sigmaMinPpm}..${m.sigmaMaxPpm}`,
      ),
    );

    const liveAddrs = liveSeriesOf(m);
    const open = liveAddrs
      .map((a) => seriesByAddr.get(a))
      .filter((x): x is NonNullable<typeof x> => !!x && x.status === 0 && Number(x.expiryTs) > s.nowSecs);
    const kinds = open.map((x) => ["daily", "weekly", "event"][x.kind] ?? `kind${x.kind}`).join(", ");
    L.push(
      check(
        open.length > 0,
        `${row.symbol}: ${open.length} live open series (${kinds})`,
        `${row.symbol}: no live open series (${liveAddrs.length} slots used, ${s.series.filter((x) => x.series.market === ms.address).length} readable)`,
      ),
    );
  }

  // ---- isolated subaccounts
  for (const iso of s.isolated) {
    const users = e.markets.filter((r) => r.isolatedSub === iso.sub).map((r) => r.symbol).join(", ");
    L.push(
      check(
        iso.exists,
        `isolated Phoenix subaccount ${iso.sub} exists (${users})`,
        `isolated Phoenix subaccount ${iso.sub} (${users}) does not exist: move_collateral to it was not run`,
      ),
    );
  }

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

  if (!e.txs || e.txs.length === 0) L.push(fail("no transaction signatures recorded or given (init / smoke): nothing to check"));
  for (const t of e.txs ?? []) L.push(txLine(t));
  return L;
}

export function txLine(t: TxCheck): Line {
  if (t.status === "ok") return pass(`tx ${short(t.signature)} exists and succeeded`);
  if (t.status === "failed") return fail(`tx ${t.signature} failed on chain${t.detail ? `: ${t.detail}` : ""}`);
  return fail(`tx ${t.signature} not found on this cluster`);
}

function hedgerLines(s: OnchainState, preDeploy: boolean): Line[] {
  const t = s.trader;
  const where = `Phoenix trader ${t.address} (cross account of hedger ${s.hedger})`;
  if (!t.account) {
    return [preDeploy ? skip(`${where} not registered yet (run register:hedger)`) : fail(`${where} does not exist: hedger is not registered on Phoenix`)];
  }
  const L: Line[] = [pass(`${where} exists`)];
  L.push(check(t.account.owner === PHOENIX_PROD.program, "trader account is owned by the Phoenix program", `trader account is owned by ${t.account.owner}, not the Phoenix program`));
  const h = t.header;
  if (!h) return [...L, fail("trader account too short to parse")];
  L.push(check(h.authority === s.hedger, "trader authority is the hedger PDA", `trader authority is ${h.authority}`));
  L.push(
    check(
      hasCapabilities(h.flags),
      `trader has trading capability [${capabilityNames(h.flags).join(", ")}]`,
      `trader capability flags 0x${h.flags.toString(16)} [${capabilityNames(h.flags).join(", ")}] lack place-market, deposit or withdraw`,
    ),
  );
  return L;
}

export const exitCode = (lines: Line[]) => (lines.some((l) => l.status === "FAIL") ? 1 : 0);
export const formatLine = (l: Line) => `${l.status.padEnd(4)}  ${l.text}`;
export const summarize = (lines: Line[]) => ({
  pass: lines.filter((l) => l.status === "PASS").length,
  fail: lines.filter((l) => l.status === "FAIL").length,
  skip: lines.filter((l) => l.status === "SKIP").length,
});
