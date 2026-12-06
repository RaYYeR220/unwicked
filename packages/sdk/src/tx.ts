/**
 * Instruction and transaction builders (hand-encoded against the IDL, no
 * codegen). Everything returns Kit `Instruction[]`; compile them with
 * `toTransactionMessage` and sign with your signer.
 *
 * Size note: `depositTx`/`withdrawTx` (and any tx carrying `refresh_nav`) list
 * every live series, the Phoenix trader tail and several fixed accounts. That
 * does not fit a legacy transaction on mainnet: send it as a v0 transaction
 * with an address lookup table. `lookupTableAddresses` lists what to put in
 * the table, `buildLookupTableIxs` creates and fills it, and
 * `withLookupTable` compresses a message against it.
 *
 * Hedge, collateral, settlement and redeem builders (part B) live in the
 * second half of this file; `hedgeIx` and `syncHedgeIx` need the Phoenix
 * trader tail from `fetchPhoenixContext`.
 */
import {
  AccountRole,
  type Address,
  type AccountMeta,
  type AccountSignerMeta,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
  type Rpc,
  type GetAccountInfoApi,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  getTransactionEncoder,
  createTransactionMessage,
  fetchEncodedAccount,
  fetchEncodedAccounts,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type GetMultipleAccountsApi,
} from "@solana/kit";
import { type Config, type Market, type MirrorEntry, type Series, type Vault, liveSeriesOf, registeredMarkets } from "./accounts.js";
import type { Network } from "./network.js";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  EMBER_PROGRAM,
  MAX_MARKETS,
  PHOENIX_PROD,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
} from "./constants.js";
import { idl } from "./idl.js";
import type { Side } from "./math/bs.js";
import { UnwickedError } from "./math/errors.js";
import { type BuyQuote, type CloseQuote, maxCostWithSlippage, minProceedsWithSlippage } from "./quote.js";
import { settlementState } from "./settle.js";
import { BUDGET_CU } from "./cu.js";
import { type VaultFreshness, planVaultRefresh } from "./vault-plan.js";
import {
  associatedTokenPda,
  configPda,
  markMirrorPda,
  emberStatePda,
  emberVaultPda,
  hedgerPda,
  phoenixArenaPda,
  phoenixSplinePda,
  phoenixTraderPda,
  positionMintPda,
  shareMintPda,
  vaultPda,
  vaultUsdcPda,
} from "./pdas.js";

// ---------------------------------------------------------------- encoding

const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const ixDisc: Record<string, Uint8Array> = Object.fromEntries(
  (idl.instructions as { name: string; discriminator: number[] }[]).map((i) => [i.name, Uint8Array.from(i.discriminator)]),
);

export type IxArg =
  | { t: "i16"; v: number }
  | { t: "u8"; v: number }
  | { t: "u64"; v: bigint | number }
  | { t: "bool"; v: boolean }
  | { t: "pubkey"; v: Address }
  /** Already Borsh-encoded bytes (a `Vec<struct>` argument, for example). */
  | { t: "raw"; v: Uint8Array };

/** Anchor instruction data: 8-byte discriminator followed by the Borsh args. */
export function encodeIx(name: string, args: IxArg[] = []): Uint8Array {
  const disc = ixDisc[name];
  if (!disc) throw new Error(`unknown instruction ${name}`);
  const sizes = args.map((a) => (a.t === "i16" ? 2 : a.t === "u64" ? 8 : a.t === "pubkey" ? 32 : a.t === "raw" ? a.v.length : 1));
  const out = new Uint8Array(8 + sizes.reduce((a, b) => a + b, 0));
  out.set(disc);
  const view = new DataView(out.buffer);
  let o = 8;
  for (const a of args) {
    if (a.t === "i16") { view.setInt16(o, a.v, true); o += 2; }
    else if (a.t === "u64") {
      const v = BigInt(a.v);
      if (v < 0n || v >= 1n << 64n) throw new Error(`u64 out of range: ${v}`);
      view.setBigUint64(o, v, true); o += 8;
    } else if (a.t === "bool") { view.setUint8(o++, a.v ? 1 : 0); }
    else if (a.t === "pubkey") { out.set(addrEnc.encode(a.v), o); o += 32; }
    else if (a.t === "raw") { out.set(a.v, o); o += a.v.length; }
    else { view.setUint8(o++, a.v); }
  }
  return out;
}

/** A wallet address, or a Kit signer when the transaction should be signed through it. */
export type Signerish = Address | TransactionSigner;
const addressOf = (s: Signerish): Address => (typeof s === "string" ? s : s.address);

type Meta = AccountMeta | AccountSignerMeta;
const ro = (address: Address): Meta => ({ address, role: AccountRole.READONLY });
const rw = (address: Address): Meta => ({ address, role: AccountRole.WRITABLE });
const signer = (s: Signerish, writable = false): Meta =>
  typeof s === "string"
    ? { address: s, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER }
    : { address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s };

export function ixOf(programAddress: Address, accounts: Meta[], data: Uint8Array): Instruction {
  return { programAddress, accounts, data };
}

// ------------------------------------------------------- generic helpers

/** ComputeBudget SetComputeUnitLimit. */
export function setComputeUnitLimitIx(units: number): Instruction {
  const d = new Uint8Array(5);
  d[0] = 2;
  new DataView(d.buffer).setUint32(1, units, true);
  return ixOf(COMPUTE_BUDGET_PROGRAM, [], d);
}

/** Associated Token Program CreateIdempotent. */
export function createAtaIdempotentIx(
  payer: Signerish,
  ata: Address,
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM,
): Instruction {
  return ixOf(
    ASSOCIATED_TOKEN_PROGRAM,
    [signer(payer, true), rw(ata), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(tokenProgram)],
    new Uint8Array([1]),
  );
}

/** System Transfer: `from` pays `lamports` to `to`. */
export function systemTransferIx(from: TransactionSigner, to: Address, lamports: bigint): Instruction {
  const d = new Uint8Array(12);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return ixOf(SYSTEM_PROGRAM, [signer(from, true), rw(to)], d);
}

/** SPL Token MintToChecked (instruction 14, classic Token program): the mint authority signs. */
export function mintToCheckedIx(mint: Address, dest: Address, authority: TransactionSigner, amount: bigint, decimals: number): Instruction {
  const d = new Uint8Array(10);
  const dv = new DataView(d.buffer);
  d[0] = 14;
  dv.setBigUint64(1, amount, true);
  d[9] = decimals;
  return ixOf(TOKEN_PROGRAM, [rw(mint), rw(dest), signer(authority)], d);
}

/** Phoenix addresses the program reads (mark, trader index) plus the fixed ones. */
export interface PhoenixAddresses {
  globalConfig: Address;
  perpAssetMap: Address;
}

/** Everything `refresh_nav` needs from Phoenix. Build with `fetchPhoenixContext`. */
export interface PhoenixContext extends PhoenixAddresses {
  program: Address;
  hawkeyeProgram: Address;
  logAuthority: Address;
  collateralMint: Address;
  /** Phoenix's global collateral vault and withdraw queue (from its global config). */
  globalVault: Address;
  withdrawQueue: Address;
  /** Global trader index group (header + overflow arenas) then active trader buffer group, in that order. */
  traderTail: Address[];
}

/** The deployed protocol's per-cluster state the builders need. */
export interface Protocol {
  config: Config;
  vault: Vault;
  /** Registered markets in Config order, with their addresses. */
  markets: { address: Address; market: Market }[];
  /** On devnet: `devnetPhoenixContext(config.usdcMint)`; only its mark accounts (the mirror) are read by the program. */
  phoenix: PhoenixContext;
  /** Which build of the program this snapshot is for. Absent means `mainnet`. */
  network?: Network;
}

// ------------------------------------------------------- Phoenix lookups

const GC_COLLATERAL_MINT = 296;
const GC_GLOBAL_VAULT = 328;
const GC_WITHDRAW_QUEUE = 472;
const GC_PERP_ASSET_MAP = 360;
const GC_GTI_HEADER = 392;
const GC_ATB_HEADER = 424;
const GC_LEN = 1120;
const ARENA_NUM_ARENAS = 52;
const ARENA_PREFIX_LEN = 80;

/** Addresses stored in Phoenix's global config account (offsets pinned in programs/unwicked/src/phoenix/read.rs). */
export function parsePhoenixGlobalConfig(d: ReadonlyUint8Array) {
  if (d.length < GC_LEN) throw new Error("Phoenix global config too short");
  const at = (o: number) => addrDec.decode(d.slice(o, o + 32));
  return {
    collateralMint: at(GC_COLLATERAL_MINT),
    globalVault: at(GC_GLOBAL_VAULT),
    withdrawQueue: at(GC_WITHDRAW_QUEUE),
    perpAssetMap: at(GC_PERP_ASSET_MAP),
    gtiHeader: at(GC_GTI_HEADER),
    atbHeader: at(GC_ATB_HEADER),
  };
}

/** Number of arenas (header included) recorded in a Phoenix arena header account. */
export function phoenixArenaCount(d: ReadonlyUint8Array): number {
  if (d.length < ARENA_PREFIX_LEN) throw new Error("Phoenix arena header too short");
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(ARENA_NUM_ARENAS, true);
}

async function arenaGroup(program: Address, header: Address, n: number, seed: string): Promise<Address[]> {
  const rest = await Promise.all(Array.from({ length: n - 1 }, (_, i) => phoenixArenaPda(program, seed, i + 1)));
  return [header, ...rest.map(([a]) => a)];
}

/** Read Phoenix's global config and trader-arena headers from the cluster. */
export async function fetchPhoenixContext(
  rpc: Rpc<GetAccountInfoApi & GetMultipleAccountsApi>,
  keys: { program: Address; globalConfig: Address; hawkeyeProgram: Address; logAuthority: Address } = PHOENIX_PROD,
): Promise<PhoenixContext> {
  const gc = await fetchEncodedAccount(rpc, keys.globalConfig);
  if (!gc.exists) throw new Error("Phoenix global config account not found");
  const p = parsePhoenixGlobalConfig(gc.data);
  const [gti, atb] = await fetchEncodedAccounts(rpc, [p.gtiHeader, p.atbHeader]);
  if (!gti?.exists || !atb?.exists) throw new Error("Phoenix trader arena headers not found");
  const tail = [
    ...(await arenaGroup(keys.program, p.gtiHeader, phoenixArenaCount(gti.data), "global_trader_index")),
    ...(await arenaGroup(keys.program, p.atbHeader, phoenixArenaCount(atb.data), "active_trader_buffer")),
  ];
  return {
    program: keys.program,
    hawkeyeProgram: keys.hawkeyeProgram,
    logAuthority: keys.logAuthority,
    globalConfig: keys.globalConfig,
    perpAssetMap: p.perpAssetMap,
    collateralMint: p.collateralMint,
    globalVault: p.globalVault,
    withdrawQueue: p.withdrawQueue,
    traderTail: tail,
  };
}

// ----------------------------------------------------------- position mint

export async function positionMintExists(
  rpc: Rpc<GetAccountInfoApi>,
  series: Address,
  strikeIdx: number,
  side: Side,
): Promise<boolean> {
  const [mint] = await positionMintPda(series, strikeIdx, side);
  return (await fetchEncodedAccount(rpc, mint)).exists;
}

export interface InitPositionMintParams {
  payer: Signerish;
  market: Address;
  series: Address;
  strikeIdx: number;
  side: Side;
}

export async function initPositionMintIx(p: InitPositionMintParams): Promise<Instruction> {
  const [mint] = await positionMintPda(p.series, p.strikeIdx, p.side);
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [signer(p.payer, true), ro(p.series), ro(p.market), rw(mint), ro(TOKEN_2022_PROGRAM), ro(SYSTEM_PROGRAM)],
    encodeIx("init_position_mint", [{ t: "i16", v: p.strikeIdx }, { t: "u8", v: p.side }]),
  );
}

// -------------------------------------------------------------- buy / close

const TRADE_CU = BUDGET_CU.trade;

export interface BuyParams {
  buyer: Signerish;
  market: Address;
  series: Address;
  strikeIdx: number;
  side: Side;
  qty: bigint;
  /** Slippage ceiling; take it from `maxCostWithSlippage(quote.costUsdc, bps)`. */
  maxCostUsdc: bigint;
  usdcMint: Address;
  phoenix: PhoenixAddresses;
  /** Set true when the position mint is known to exist; otherwise init_position_mint is prepended (it fails if the mint exists, so check with `positionMintExists`). */
  positionMintExists?: boolean;
  /** Defaults to the buyer's USDC associated token account. */
  buyerUsdc?: Address;
  computeUnits?: number;
  /** The quote this buy is built from; a `belowMinimum` quote is refused unless `allowBelowMinimum`. */
  quote?: BuyQuote;
  allowBelowMinimum?: boolean;
}

/** The `buy` instruction alone. */
export async function buyIx(p: BuyParams): Promise<Instruction> {
  const buyer = addressOf(p.buyer);
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [mint] = await positionMintPda(p.series, p.strikeIdx, p.side);
  const [buyerPosition] = await associatedTokenPda(buyer, mint, TOKEN_2022_PROGRAM);
  const buyerUsdc = p.buyerUsdc ?? (await associatedTokenPda(buyer, p.usdcMint))[0];
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.buyer, true), ro(config), rw(vault), rw(vaultUsdc), rw(p.market), rw(p.series), rw(mint),
      rw(buyerPosition), rw(buyerUsdc), ro(p.phoenix.perpAssetMap), ro(p.phoenix.globalConfig),
      ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(ASSOCIATED_TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
    ],
    encodeIx("buy", [
      { t: "i16", v: p.strikeIdx },
      { t: "u8", v: p.side },
      { t: "u64", v: p.qty },
      { t: "u64", v: p.maxCostUsdc },
    ]),
  );
}

/**
 * Compute budget (400k) + init_position_mint when the mint is new + buy.
 * The program creates the buyer's Token-2022 position account itself.
 */
export async function buyTx(p: BuyParams): Promise<Instruction[]> {
  if (p.quote?.belowMinimum && !p.allowBelowMinimum) {
    throw new UnwickedError("BelowMinNotional", "quote is below the minimum size; the program would refuse it");
  }
  const ixs: Instruction[] = [setComputeUnitLimitIx(p.computeUnits ?? TRADE_CU)];
  if (!p.positionMintExists) {
    ixs.push(await initPositionMintIx({ payer: p.buyer, market: p.market, series: p.series, strikeIdx: p.strikeIdx, side: p.side }));
  }
  ixs.push(await buyIx(p));
  return ixs;
}

export interface CloseParams {
  holder: Signerish;
  market: Address;
  series: Address;
  strikeIdx: number;
  side: Side;
  qty: bigint;
  /** Slippage floor; take it from `minProceedsWithSlippage(quote.proceedsUsdc, bps)`. */
  minProceedsUsdc: bigint;
  usdcMint: Address;
  phoenix: PhoenixAddresses;
  /** Defaults to the holder's USDC associated token account. */
  holderUsdc?: Address;
  /** Prepend an idempotent create of `holderUsdc` (default true when it is the default ATA). */
  createUsdcAta?: boolean;
  computeUnits?: number;
}

export async function closeIx(p: CloseParams): Promise<Instruction> {
  const holder = addressOf(p.holder);
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [mint] = await positionMintPda(p.series, p.strikeIdx, p.side);
  const [holderPosition] = await associatedTokenPda(holder, mint, TOKEN_2022_PROGRAM);
  const holderUsdc = p.holderUsdc ?? (await associatedTokenPda(holder, p.usdcMint))[0];
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.holder), ro(config), rw(vault), rw(vaultUsdc), rw(p.market), rw(p.series), rw(mint),
      rw(holderPosition), rw(holderUsdc), ro(p.phoenix.perpAssetMap), ro(p.phoenix.globalConfig),
      ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM),
    ],
    encodeIx("close", [
      { t: "i16", v: p.strikeIdx },
      { t: "u8", v: p.side },
      { t: "u64", v: p.qty },
      { t: "u64", v: p.minProceedsUsdc },
    ]),
  );
}

/** Compute budget + (optional) USDC account creation + close. The holder must also pay fees: use it as fee payer. */
export async function closeTx(p: CloseParams): Promise<Instruction[]> {
  const ixs: Instruction[] = [setComputeUnitLimitIx(p.computeUnits ?? TRADE_CU)];
  const holder = addressOf(p.holder);
  if (!p.holderUsdc && p.createUsdcAta !== false) {
    const [ata] = await associatedTokenPda(holder, p.usdcMint);
    ixs.push(createAtaIdempotentIx(p.holder, ata, holder, p.usdcMint));
  }
  ixs.push(await closeIx(p));
  return ixs;
}

// ------------------------------------------- series cache and NAV refresh

export async function updateSeriesIx(market: Address, series: Address, phoenix: PhoenixAddresses): Promise<Instruction> {
  const [config] = await configPda();
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [ro(config), ro(market), rw(series), ro(phoenix.perpAssetMap), ro(phoenix.globalConfig)],
    encodeIx("update_series"),
  );
}

/** Distinct non-zero isolated subaccounts of the registered markets, ascending. */
export const isolatedSubs = (markets: { market: Market }[]): number[] =>
  [...new Set(markets.map((m) => m.market.isolatedSub).filter((s) => s !== 0))].sort((a, b) => a - b);

/** Live series across all markets, market by market in Config order, each in slot order. */
export const allLiveSeries = (markets: { address: Address; market: Market }[]): { market: Address; series: Address }[] =>
  markets.flatMap((m) => liveSeriesOf(m.market).map((s) => ({ market: m.address, series: s })));

export async function refreshNavIx(p: Protocol): Promise<Instruction> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [hedger] = await hedgerPda();
  const ph = p.phoenix;
  const [trader] = await phoenixTraderPda(ph.program, hedger, 0);
  const [hedgerUsdc] = await associatedTokenPda(hedger, p.config.usdcMint);
  const [hedgerCollateral] = await associatedTokenPda(hedger, ph.collateralMint);
  // devnet build: no Phoenix tail, no isolated-sub trader accounts (the program refuses extras)
  const devnet = p.network === "devnet";
  const subTraders = devnet ? [] : await Promise.all(isolatedSubs(p.markets).map((s) => phoenixTraderPda(ph.program, hedger, s)));
  const remaining: Address[] = [
    ...p.markets.map((m) => m.address),
    ...(devnet ? [] : ph.traderTail),
    ...allLiveSeries(p.markets).map((s) => s.series),
    ...subTraders.map(([a]) => a),
  ];
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      ro(config), rw(vault), ro(vaultUsdc), ro(trader), ro(hedgerUsdc), ro(hedgerCollateral),
      ro(ph.collateralMint), ro(ph.perpAssetMap), ro(ph.globalConfig), ro(ph.program), ro(ph.hawkeyeProgram),
      ...remaining.map(ro),
    ],
    encodeIx("refresh_nav"),
  );
}

/** update_series for the given series (see `planVaultRefresh`), then refresh_nav: the prefix deposits and withdrawals need in the same tx. */
export async function refreshNavPrefix(p: Protocol, updates: { market: Address; series: Address }[]): Promise<Instruction[]> {
  const ups = await Promise.all(updates.map((s) => updateSeriesIx(s.market, s.series, p.phoenix)));
  return [...ups, await refreshNavIx(p)];
}

function planFor(p: { protocol: Protocol; fresh: VaultFreshness; landingSlots?: number; computeUnits?: number }, createsAccount: boolean) {
  return planVaultRefresh({
    markets: p.protocol.markets,
    freshSlots: { mark: p.protocol.config.markFreshSlots, cache: p.protocol.config.cacheFreshSlots },
    fresh: p.fresh,
    landingSlots: p.landingSlots,
    createsAccount,
    // a caller-set limit replaces the computed one, and is the cap the plan must fit
    maxCu: p.computeUnits,
  });
}

// ---------------------------------------------------- deposit / withdraw

export interface VaultTxFreshness {
  /**
   * Cluster slot and per-series cache slots as just read. Only the series whose cache would be too old
   * by the time the transaction lands get an `update_series` in it; if those do not fit one transaction
   * `depositTx`/`withdrawTx` throw `VaultBusyError` (retry in a few seconds, the keeper is refreshing them).
   */
  fresh: VaultFreshness;
  /** Slots between reading `fresh.currentSlot` and landing (default 15, about 6 s). */
  landingSlots?: number;
}

export interface DepositParams extends VaultTxFreshness {
  user: Signerish;
  protocol: Protocol;
  usdcAmount: bigint;
  /** Slippage floor on shares; use `depositShares` with the current supply and NAV, minus tolerance. */
  minShares: bigint;
  computeUnits?: number;
}

async function vaultAccounts(user: Signerish, protocol: Protocol) {
  const u = addressOf(user);
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [userUsdc] = await associatedTokenPda(u, protocol.config.usdcMint);
  const [userShares] = await associatedTokenPda(u, shareMint, TOKEN_2022_PROGRAM);
  return { u, config, vault, vaultUsdc, shareMint, userUsdc, userShares };
}

/**
 * compute budget, ATA create, update_series for the stale series only, refresh_nav, deposit.
 * Needs a v0 transaction with a lookup table on mainnet (see the module note).
 */
export async function depositTx(p: DepositParams): Promise<Instruction[]> {
  const a = await vaultAccounts(p.user, p.protocol);
  const deposit = ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.user), ro(a.config), rw(a.vault), rw(a.vaultUsdc), rw(a.shareMint), rw(a.userUsdc), rw(a.userShares),
      ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM),
    ],
    encodeIx("deposit", [{ t: "u64", v: p.usdcAmount }, { t: "u64", v: p.minShares }]),
  );
  const plan = planFor(p, true);
  return [
    setComputeUnitLimitIx(p.computeUnits ?? plan.computeUnits),
    createAtaIdempotentIx(p.user, a.userShares, a.u, a.shareMint, TOKEN_2022_PROGRAM),
    ...(await refreshNavPrefix(p.protocol, plan.updates)),
    deposit,
  ];
}

export interface WithdrawParams extends VaultTxFreshness {
  user: Signerish;
  protocol: Protocol;
  shares: bigint;
  /** Slippage floor on USDC out. */
  minUsdc: bigint;
  computeUnits?: number;
}

/** Same shape as `depositTx`; also creates the user's USDC account if missing. */
export async function withdrawTx(p: WithdrawParams): Promise<Instruction[]> {
  const a = await vaultAccounts(p.user, p.protocol);
  const withdraw = ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.user), ro(a.config), rw(a.vault), rw(a.vaultUsdc), rw(a.shareMint), rw(a.userUsdc), rw(a.userShares),
      ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM),
    ],
    encodeIx("withdraw", [{ t: "u64", v: p.shares }, { t: "u64", v: p.minUsdc }]),
  );
  const plan = planFor(p, true);
  return [
    setComputeUnitLimitIx(p.computeUnits ?? plan.computeUnits),
    createAtaIdempotentIx(p.user, a.userUsdc, a.u, p.protocol.config.usdcMint),
    ...(await refreshNavPrefix(p.protocol, plan.updates)),
    withdraw,
  ];
}

// ------------------------------------------------------------ hedge (part B)

const HEDGE_CU = BUDGET_CU.hedge;
const COLLATERAL_CU = BUDGET_CU.collateral;
const SETTLE_CU = BUDGET_CU.record;

/** The devnet build refuses every hedging instruction (error 6026); fail before building one. */
function assertHedgeable(p: Protocol): void {
  if (p.network === "devnet") throw new UnwickedError("HedgingUnavailable", "the devnet build does not hedge the vault");
}

const marketEntry = (p: Protocol, market: Address): Market => {
  const m = p.markets.find((x) => x.address === market);
  if (!m) throw new Error(`market ${market} is not registered in this protocol snapshot`);
  return m.market;
};

/**
 * `hedge` for one market (permissionless). Remaining accounts: Phoenix's global trader index group then
 * active trader buffer group (writable), then every live series of the market in `live_series` slot order,
 * nothing else. The program refuses a second order for the market in the same slot with
 * `HedgeBandNotExceeded`, so send at most one `hedge` per market per slot.
 */
export async function hedgeIx(p: Protocol, market: Address): Promise<Instruction> {
  assertHedgeable(p);
  const m = marketEntry(p, market);
  const ph = p.phoenix;
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [hedger] = await hedgerPda();
  const [trader] = await phoenixTraderPda(ph.program, hedger, m.isolatedSub);
  const [spline] = await phoenixSplinePda(ph.program, m.phoenixMarket);
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      ro(config), ro(vault), rw(market), ro(hedger), rw(trader), rw(ph.perpAssetMap), rw(m.phoenixMarket), rw(spline),
      rw(ph.globalConfig), ro(ph.logAuthority), ro(ph.program), ro(ph.hawkeyeProgram),
      ...ph.traderTail.map(rw),
      ...liveSeriesOf(m).map(ro),
    ],
    encodeIx("hedge"),
  );
}

/** compute budget + hedge. */
export async function hedgeTx(p: Protocol, market: Address, computeUnits = HEDGE_CU): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits), await hedgeIx(p, market)];
}

/**
 * `sync_hedge` for one market (permissionless): re-reads the hedger's Phoenix position into
 * `Market.hedge_base_lots`. `refresh_nav` trusts that field, so run it on a schedule.
 * Remaining accounts: the two Phoenix trader groups.
 */
export async function syncHedgeIx(p: Protocol, market: Address): Promise<Instruction> {
  assertHedgeable(p);
  const m = marketEntry(p, market);
  const ph = p.phoenix;
  const [vault] = await vaultPda();
  const [hedger] = await hedgerPda();
  const [trader] = await phoenixTraderPda(ph.program, hedger, m.isolatedSub);
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [ro(vault), rw(market), ro(trader), ro(ph.perpAssetMap), ro(ph.globalConfig), ro(ph.program), ro(ph.hawkeyeProgram), ...ph.traderTail.map(ro)],
    encodeIx("sync_hedge"),
  );
}

export async function syncHedgeTx(p: Protocol, market: Address, computeUnits = HEDGE_CU): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits), await syncHedgeIx(p, market)];
}

// ------------------------------------------------------ collateral (part B)

export interface MoveCollateralParams {
  /** The keeper or the admin; pays the rent of a new isolated subaccount. */
  signer: Signerish;
  protocol: Protocol;
  /** micro-USDC. */
  amount: bigint;
  /** true: vault-usdc -> Phoenix; false: Phoenix -> vault-usdc (Phoenix may queue it). */
  toPhoenix: boolean;
  /** 0 = the cross account, else the isolated subaccount of a registered market. */
  sub: number;
  computeUnits?: number;
}

/**
 * `move_collateral(amount, to_phoenix, sub)`. Remaining accounts: the two Phoenix trader groups
 * (writable), then for `sub != 0` the hedger's trader account of `sub` and a market whose
 * `isolated_sub` is `sub`.
 */
export async function moveCollateralIx(p: MoveCollateralParams): Promise<Instruction> {
  assertHedgeable(p.protocol);
  const ph = p.protocol.phoenix;
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [hedger] = await hedgerPda();
  const [trader] = await phoenixTraderPda(ph.program, hedger, 0);
  const [hedgerUsdc] = await associatedTokenPda(hedger, p.protocol.config.usdcMint);
  const [hedgerCollateral] = await associatedTokenPda(hedger, ph.collateralMint);
  const [emberState] = await emberStatePda(ph.program);
  const [emberVault] = await emberVaultPda(ph.program);
  const tail: Meta[] = ph.traderTail.map(rw);
  if (p.sub !== 0) {
    const m = p.protocol.markets.find((x) => x.market.isolatedSub === p.sub);
    if (!m) throw new Error(`no registered market uses isolated subaccount ${p.sub}`);
    const [subTrader] = await phoenixTraderPda(ph.program, hedger, p.sub);
    tail.push(rw(subTrader), ro(m.address));
  }
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.signer, true), ro(config), rw(vault), rw(vaultUsdc), ro(hedger), rw(trader), rw(hedgerUsdc), rw(hedgerCollateral),
      ro(p.protocol.config.usdcMint), rw(ph.collateralMint), ro(emberState), rw(emberVault), rw(ph.globalVault), rw(ph.globalConfig),
      ro(ph.logAuthority), rw(ph.perpAssetMap), rw(ph.withdrawQueue), ro(ph.program), ro(EMBER_PROGRAM), ro(TOKEN_PROGRAM), ro(SYSTEM_PROGRAM),
      ...tail,
    ],
    encodeIx("move_collateral", [{ t: "u64", v: p.amount }, { t: "bool", v: p.toPhoenix }, { t: "u8", v: p.sub }]),
  );
}

export async function moveCollateralTx(p: MoveCollateralParams): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(p.computeUnits ?? COLLATERAL_CU), await moveCollateralIx(p)];
}

/**
 * `sweep_collateral` (permissionless): unwraps Phoenix collateral the hedger's collateral account holds
 * (a queued withdrawal Phoenix paid out later) and sends every USDC the hedger holds to vault-usdc.
 */
export async function sweepCollateralIx(protocol: Protocol): Promise<Instruction> {
  assertHedgeable(protocol);
  const ph = protocol.phoenix;
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [hedger] = await hedgerPda();
  const [hedgerUsdc] = await associatedTokenPda(hedger, protocol.config.usdcMint);
  const [hedgerCollateral] = await associatedTokenPda(hedger, ph.collateralMint);
  const [emberState] = await emberStatePda(ph.program);
  const [emberVault] = await emberVaultPda(ph.program);
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      ro(config), rw(vault), rw(vaultUsdc), ro(hedger), rw(hedgerUsdc), rw(hedgerCollateral), ro(protocol.config.usdcMint),
      rw(ph.collateralMint), ro(emberState), rw(emberVault), ro(ph.globalConfig), ro(ph.withdrawQueue), ro(EMBER_PROGRAM), ro(TOKEN_PROGRAM),
    ],
    encodeIx("sweep_collateral"),
  );
}

export async function sweepCollateralTx(protocol: Protocol, computeUnits = COLLATERAL_CU): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits), await sweepCollateralIx(protocol)];
}

/** Addresses of the hedger PDA and its two token accounts (USDC and Phoenix collateral), e.g. to read balances. */
export async function hedgerTokenAccounts(protocol: Protocol): Promise<{ hedger: Address; usdc: Address; collateral: Address }> {
  const [hedger] = await hedgerPda();
  const [usdc] = await associatedTokenPda(hedger, protocol.config.usdcMint);
  const [collateral] = await associatedTokenPda(hedger, protocol.phoenix.collateralMint);
  return { hedger, usdc, collateral };
}

// ------------------------------------------------------ settlement (part B)

export interface RecordSampleParams {
  /** Any signer inside the 300 s window (usually the fee payer); only the keeper or admin after it. */
  sampler: Signerish;
  market: Address;
  series: Address;
  phoenix: PhoenixAddresses;
}

/**
 * `record_sample`. The program accepts a sample only in the first 5 s of each 20 s bucket after expiry, one
 * per bucket, with a strictly newer Phoenix mark slot; `settlementState` gives the timing.
 */
export async function recordSampleIx(p: RecordSampleParams): Promise<Instruction> {
  const [config] = await configPda();
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [signer(p.sampler), ro(config), ro(p.market), rw(p.series), ro(p.phoenix.perpAssetMap), ro(p.phoenix.globalConfig)],
    encodeIx("record_sample"),
  );
}

export async function recordSampleTx(p: RecordSampleParams, computeUnits = SETTLE_CU): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits), await recordSampleIx(p)];
}

/** `finalize_settlement` (permissionless): needs `expiry + 300 s` and at least 3 samples. */
export async function finalizeSettlementIx(p: { market: Address; series: Address }): Promise<Instruction> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [rw(config), rw(vault), rw(p.market), rw(p.series)],
    encodeIx("finalize_settlement"),
  );
}

export async function finalizeSettlementTx(p: { market: Address; series: Address }, computeUnits = SETTLE_CU): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits), await finalizeSettlementIx(p)];
}

// ---------------------------------------------------------------- redeem

export interface RedeemParams {
  holder: Signerish;
  series: Address;
  strikeIdx: number;
  side: Side;
  qty: bigint;
  usdcMint: Address;
  /** Defaults to the holder's USDC associated token account. */
  holderUsdc?: Address;
  /** Prepend an idempotent create of `holderUsdc` (redeemTx; default true when it is the default ATA). */
  createUsdcAta?: boolean;
  computeUnits?: number;
}

/** `redeem(strike_idx, side, qty)` on a settled series. Works while the protocol is paused. */
export async function redeemIx(p: RedeemParams): Promise<Instruction> {
  const holder = addressOf(p.holder);
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [mint] = await positionMintPda(p.series, p.strikeIdx, p.side);
  const [holderPosition] = await associatedTokenPda(holder, mint, TOKEN_2022_PROGRAM);
  const holderUsdc = p.holderUsdc ?? (await associatedTokenPda(holder, p.usdcMint))[0];
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [
      signer(p.holder), ro(config), rw(vault), rw(vaultUsdc), rw(p.series), rw(mint), rw(holderPosition), rw(holderUsdc),
      ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM),
    ],
    encodeIx("redeem", [{ t: "i16", v: p.strikeIdx }, { t: "u8", v: p.side }, { t: "u64", v: p.qty }]),
  );
}

/** Compute budget + (optional) USDC account creation + redeem. */
export async function redeemTx(p: RedeemParams): Promise<Instruction[]> {
  const ixs: Instruction[] = [setComputeUnitLimitIx(p.computeUnits ?? TRADE_CU)];
  const holder = addressOf(p.holder);
  if (!p.holderUsdc && p.createUsdcAta !== false) {
    const [ata] = await associatedTokenPda(holder, p.usdcMint);
    ixs.push(createAtaIdempotentIx(p.holder, ata, holder, p.usdcMint));
  }
  ixs.push(await redeemIx(p));
  return ixs;
}

// ------------------------------------------------------------------ roll

const ROLL_CU = 1_000_000;

export interface RollParams {
  /** Holder of the old position and buyer of the new one (also the fee payer). */
  owner: Signerish;
  usdcMint: Address;
  phoenix: PhoenixAddresses;
  /** The position being exited. */
  exit: {
    market: Address;
    series: Address;
    /** The old series as last read: decides close (open) or redeem (settled). */
    seriesState: Series;
    strikeIdx: number;
    side: Side;
    qty: bigint;
    /** Unix seconds; defaults to the wall clock. */
    now?: number | bigint;
    /** `quoteClose` of this exit. Required while the series is open (it sets the slippage floor). */
    closeQuote?: CloseQuote;
    /** Close slippage tolerance in bps (default 100). */
    slippageBps?: number;
  };
  /** The position being opened. */
  buy: {
    market: Address;
    series: Address;
    side: Side;
    /** `quoteBuy` of the new position; it fixes strike, qty and the cost ceiling. */
    quote: BuyQuote;
    slippageBps?: number;
    /** Same meaning as `BuyParams.positionMintExists`. */
    positionMintExists?: boolean;
    allowBelowMinimum?: boolean;
    /** The new series as last read: when given, a series that is not open, expired, or inside its sale cutoff is refused up front. */
    seriesState?: Series;
  };
  computeUnits?: number;
}

/**
 * Close (series open) or redeem (series settled) the old position and buy the new one in ONE transaction:
 * the exit's USDC lands in the owner's USDC account before `buy` takes the premium out of it, so the
 * proceeds can fund the new position. A series that has expired but is not settled yet can do neither and is
 * refused here (wait for `finalize_settlement`).
 */
export async function rollTx(p: RollParams): Promise<Instruction[]> {
  const { exit, buy } = p;
  const now = exit.now ?? Math.floor(Date.now() / 1000);
  const owner = addressOf(p.owner);
  const state = settlementState(exit.seriesState, now);
  if (state.kind === "settling") throw new UnwickedError("SettlementNotReady", "the old series has expired but is not settled yet");
  if (state.kind === "open" && exit.seriesState.status !== 0) throw new UnwickedError("SeriesNotOpen", "the old series is not open");
  const target = buy.seriesState;
  if (target) {
    const t = BigInt(Math.floor(Number(now)));
    if (target.status !== 0 || t >= target.expiryTs) throw new UnwickedError("SeriesNotOpen", "the new series is not open for sale");
    if (t >= target.expiryTs - target.saleCutoffSecs) throw new UnwickedError("InsideSaleCutoff", "the new series is inside its sale cutoff");
  }
  if (buy.quote.belowMinimum && !buy.allowBelowMinimum) {
    throw new UnwickedError("BelowMinNotional", "quote is below the minimum size; the program would refuse it");
  }
  const [ownerUsdc] = await associatedTokenPda(owner, p.usdcMint);
  const ixs: Instruction[] = [
    setComputeUnitLimitIx(p.computeUnits ?? ROLL_CU),
    createAtaIdempotentIx(p.owner, ownerUsdc, owner, p.usdcMint),
  ];
  if (state.kind === "open") {
    if (!exit.closeQuote) throw new Error("rollTx: the old series is open, pass exit.closeQuote (quoteClose)");
    ixs.push(
      await closeIx({
        holder: p.owner, market: exit.market, series: exit.series, strikeIdx: exit.strikeIdx, side: exit.side, qty: exit.qty,
        minProceedsUsdc: minProceedsWithSlippage(exit.closeQuote.proceedsUsdc, exit.slippageBps ?? 100),
        usdcMint: p.usdcMint, phoenix: p.phoenix, holderUsdc: ownerUsdc,
      }),
    );
  } else {
    ixs.push(
      await redeemIx({
        holder: p.owner, series: exit.series, strikeIdx: exit.strikeIdx, side: exit.side, qty: exit.qty,
        usdcMint: p.usdcMint, holderUsdc: ownerUsdc,
      }),
    );
  }
  if (!buy.positionMintExists) {
    ixs.push(await initPositionMintIx({ payer: p.owner, market: buy.market, series: buy.series, strikeIdx: buy.quote.strikeIdx, side: buy.side }));
  }
  ixs.push(
    await buyIx({
      buyer: p.owner, market: buy.market, series: buy.series, strikeIdx: buy.quote.strikeIdx, side: buy.side, qty: buy.quote.qty,
      maxCostUsdc: maxCostWithSlippage(buy.quote.costUsdc, buy.slippageBps ?? 100), usdcMint: p.usdcMint, phoenix: p.phoenix, buyerUsdc: ownerUsdc,
    }),
  );
  return ixs;
}

// ------------------------------------------------- transaction size

/** Solana's packet limit for a serialized transaction. */
export const MAX_TX_BYTES = 1232;

/**
 * Serialized size in bytes of a v0 transaction built from `instructions` (signature slots included),
 * with the accounts compressed against `tables` (`{ tableAddress: addresses[] }`) when given.
 * Compare with `MAX_TX_BYTES` before sending a big transaction.
 */
export function estimateTxSize(p: {
  instructions: Instruction[];
  feePayer: Address;
  tables?: Record<Address, Address[]>;
}): number {
  const base = toTransactionMessage({
    instructions: p.instructions,
    feePayer: p.feePayer,
    blockhash: { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 0n },
  });
  const msg = p.tables && Object.keys(p.tables).length > 0 ? compressTransactionMessageUsingAddressLookupTables(base, p.tables) : base;
  return getTransactionEncoder().encode(compileTransaction(msg)).length;
}

// ------------------------------------------------- messages, lookup tables

/** Compile instructions into a v0 transaction message (no signatures yet). */
export function toTransactionMessage(p: {
  instructions: Instruction[];
  feePayer: Address;
  blockhash: { blockhash: Blockhash; lastValidBlockHeight: bigint };
}) {
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(p.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(p.blockhash, m),
    (m) => appendTransactionMessageInstructions(p.instructions, m),
  );
}

/** Compress a message's accounts against lookup tables (`{ tableAddress: addresses[] }`). */
export function withLookupTable<M extends Parameters<typeof compressTransactionMessageUsingAddressLookupTables>[0]>(
  message: M,
  tables: Record<Address, Address[]>,
) {
  return compressTransactionMessageUsingAddressLookupTables(message, tables);
}

/** Static accounts plus every live series: the contents of the protocol's lookup table. */
export async function lookupTableAddresses(p: Protocol): Promise<Address[]> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [hedger] = await hedgerPda();
  const ph = p.phoenix;
  const [trader] = await phoenixTraderPda(ph.program, hedger, 0);
  const [hedgerUsdc] = await associatedTokenPda(hedger, p.config.usdcMint);
  const [hedgerCollateral] = await associatedTokenPda(hedger, ph.collateralMint);
  if (p.network === "devnet") {
    // what a devnet transaction can name: the mirror (both mark slots), the placeholder Phoenix slots refresh_nav lists, markets, live series
    const devnetAll: Address[] = [
      UNWICKED_PROGRAM_ID, config, vault, vaultUsdc, shareMint, p.config.usdcMint,
      TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM,
      ph.program, ph.hawkeyeProgram, ph.globalConfig, ph.perpAssetMap, ph.collateralMint,
      trader, hedgerUsdc, hedgerCollateral,
      ...p.markets.map((m) => m.address),
      ...allLiveSeries(p.markets).map((s) => s.series),
    ];
    return [...new Set(devnetAll)];
  }
  const subs = await Promise.all(isolatedSubs(p.markets).map((s) => phoenixTraderPda(ph.program, hedger, s)));
  const splines = await Promise.all(p.markets.map((m) => phoenixSplinePda(ph.program, m.market.phoenixMarket)));
  const [emberState] = await emberStatePda(ph.program);
  const [emberVault] = await emberVaultPda(ph.program);
  const all: Address[] = [
    UNWICKED_PROGRAM_ID, config, vault, vaultUsdc, shareMint, hedger, p.config.usdcMint,
    TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM,
    ph.program, ph.hawkeyeProgram, ph.globalConfig, ph.perpAssetMap, ph.collateralMint,
    ph.logAuthority, ph.globalVault, ph.withdrawQueue, EMBER_PROGRAM, emberState, emberVault,
    trader, hedgerUsdc, hedgerCollateral, ...subs.map(([a]) => a), ...ph.traderTail,
    ...p.markets.map((m) => m.market.phoenixMarket), ...splines.map(([a]) => a),
    ...p.markets.map((m) => m.address),
    ...allLiveSeries(p.markets).map((s) => s.series),
  ];
  return [...new Set(all)];
}

export interface LookupTableIxs {
  lookupTable: Address;
  create: Instruction;
  /** One extend per chunk; send each in its own transaction if the set is large. */
  extend: Instruction[];
}

const LUT_EXTEND_CHUNK = 20;

/**
 * Address Lookup Table create + extend instructions. `recentSlot` must be a
 * recent finalized-or-processed slot (the table address derives from it).
 * Send `create` first, wait a slot, then the extends; a table is usable once
 * its addresses are a slot old.
 */
export async function buildLookupTableIxs(p: {
  authority: Signerish;
  payer: Signerish;
  recentSlot: bigint;
  addresses: Address[];
}): Promise<LookupTableIxs> {
  const authority = addressOf(p.authority);
  const slotBytes = new Uint8Array(8);
  new DataView(slotBytes.buffer).setBigUint64(0, p.recentSlot, true);
  const [table, bump] = await getProgramDerivedAddress({
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM,
    seeds: [new Uint8Array(addrEnc.encode(authority)), slotBytes],
  });
  const createData = new Uint8Array(13);
  const cv = new DataView(createData.buffer);
  cv.setUint32(0, 0, true);
  cv.setBigUint64(4, p.recentSlot, true);
  createData[12] = bump;
  const create = ixOf(
    ADDRESS_LOOKUP_TABLE_PROGRAM,
    [rw(table), signer(p.authority), signer(p.payer, true), ro(SYSTEM_PROGRAM)],
    createData,
  );
  const extend: Instruction[] = [];
  for (let i = 0; i < p.addresses.length; i += LUT_EXTEND_CHUNK) {
    const chunk = p.addresses.slice(i, i + LUT_EXTEND_CHUNK);
    const data = new Uint8Array(12 + 32 * chunk.length);
    const dv = new DataView(data.buffer);
    dv.setUint32(0, 2, true);
    dv.setBigUint64(4, BigInt(chunk.length), true);
    chunk.forEach((a, j) => data.set(addrEnc.encode(a), 12 + 32 * j));
    extend.push(
      ixOf(ADDRESS_LOOKUP_TABLE_PROGRAM, [rw(table), signer(p.authority), signer(p.payer, true), ro(SYSTEM_PROGRAM)], data),
    );
  }
  return { lookupTable: table, create, extend };
}

// ------------------------------------------- mark mirror (devnet build only)

/** One entry of `post_marks`: a Phoenix mainnet PerpAssetMap entry as the relayer read it. */
export interface MarkPost {
  /** Slot of the market in Phoenix mainnet's PerpAssetMap. */
  assetIndex: number;
  /** Market symbol; at most 16 bytes, zero padded. */
  symbol: string | Uint8Array;
  /** Phoenix market account (must equal `Market.phoenixMarket`). */
  marketAccount: Address;
  tickSize: bigint;
  assetId: number;
  baseLotDecimals: number;
  markTicks: bigint;
  /** Mainnet slot of that Phoenix mark; must be newer than the stored one. */
  sourceSlot: bigint;
}

/** Wire size of one `MarkPost`. */
export const MARK_POST_LEN = 81;

const U64_MAX = (1n << 64n) - 1n;

/** Borsh `Vec<MarkPost>`: u32 length then 81 bytes per entry. */
export function encodeMarkPosts(marks: MarkPost[]): Uint8Array {
  const out = new Uint8Array(4 + MARK_POST_LEN * marks.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, marks.length, true);
  marks.forEach((m, i) => {
    const o = 4 + MARK_POST_LEN * i;
    const raw = typeof m.symbol === "string" ? new TextEncoder().encode(m.symbol) : m.symbol;
    if (raw.length > 16) throw new Error(`symbol longer than 16 bytes: ${m.symbol}`);
    for (const v of [m.markTicks, m.sourceSlot, m.tickSize]) if (v < 0n || v > U64_MAX) throw new Error("mark post: u64 out of range");
    for (const v of [m.assetIndex, m.assetId]) if (!Number.isInteger(v) || v < 0 || v > 0xffff_ffff) throw new Error(`mark post: u32 out of range: ${v}`);
    if (!Number.isInteger(m.baseLotDecimals) || m.baseLotDecimals < -128 || m.baseLotDecimals > 127) throw new Error(`mark post: i8 out of range: ${m.baseLotDecimals}`);
    dv.setUint32(o, m.assetIndex, true);
    out.set(raw, o + 4);
    out.set(addrEnc.encode(m.marketAccount), o + 20);
    dv.setBigUint64(o + 52, m.tickSize, true);
    dv.setUint32(o + 60, m.assetId, true);
    dv.setInt8(o + 64, m.baseLotDecimals);
    dv.setBigUint64(o + 65, m.markTicks, true);
    dv.setBigUint64(o + 73, m.sourceSlot, true);
  });
  return out;
}

/** A `MarkPost` from a mirror entry's static fields and new mark fields (the static fields must repeat on every post). */
export const markPostFromEntry = (
  e: Pick<MirrorEntry, "assetIndex" | "symbol" | "marketAccount" | "tickSize" | "assetId" | "baseLotDecimals">,
  markTicks: bigint,
  sourceSlot: bigint,
): MarkPost => ({
  assetIndex: e.assetIndex, symbol: e.symbol, marketAccount: e.marketAccount, tickSize: e.tickSize, assetId: e.assetId,
  baseLotDecimals: e.baseLotDecimals, markTicks, sourceSlot,
});

/** `init_mark_mirror(relayer)`: admin only; creates the mirror at the `["marks"]` PDA. */
export async function initMarkMirrorIx(admin: Signerish, relayer: Address): Promise<Instruction> {
  const [config] = await configPda();
  const [mirror] = await markMirrorPda();
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [signer(admin, true), ro(config), rw(mirror), ro(SYSTEM_PROGRAM)],
    encodeIx("init_mark_mirror", [{ t: "pubkey", v: relayer }]),
  );
}

/** `set_mark_relayer(relayer)`: admin only. */
export async function setMarkRelayerIx(admin: Signerish, relayer: Address): Promise<Instruction> {
  const [config] = await configPda();
  const [mirror] = await markMirrorPda();
  return ixOf(UNWICKED_PROGRAM_ID, [signer(admin), ro(config), rw(mirror)], encodeIx("set_mark_relayer", [{ t: "pubkey", v: relayer }]));
}

/**
 * `post_marks`: the relayer copies Phoenix mainnet marks into the mirror (1 to 12 entries; allowed while
 * paused). An entry is refused unless its `sourceSlot` is newer than the stored one, and a second post of
 * the same entry in the same devnet slot is refused (`ParamStepTooLarge`): send one call per interval.
 */
export async function postMarksIx(relayer: Signerish, marks: MarkPost[]): Promise<Instruction> {
  if (marks.length < 1 || marks.length > MAX_MARKETS) throw new Error(`post_marks takes 1..${MAX_MARKETS} entries, got ${marks.length}`);
  const [mirror] = await markMirrorPda();
  return ixOf(UNWICKED_PROGRAM_ID, [signer(relayer), rw(mirror)], encodeIx("post_marks", [{ t: "raw", v: encodeMarkPosts(marks) }]));
}

/** Compute limit for `post_marks` of `n` entries (39.2k CU measured for 10 updates, 37.9k creating, on the SBPF v3 devnet build, plus headroom). */
export const postMarksCu = (n: number): number => 30_000 + 8_000 * Math.max(1, n);

/** Compute-unit limit + `post_marks`. 10 entries without the limit instruction is a 1,026 byte transaction. */
export async function postMarksTx(relayer: Signerish, marks: MarkPost[], computeUnits?: number): Promise<Instruction[]> {
  return [setComputeUnitLimitIx(computeUnits ?? postMarksCu(marks.length)), await postMarksIx(relayer, marks)];
}

export { registeredMarkets };
