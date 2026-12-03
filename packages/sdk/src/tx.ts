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
 * Extension points for later instructions (hedge, sync_hedge, collateral
 * moves, record_sample, finalize_settlement, redeem, roll): add the builder
 * next to `closeIx` using `encodeIx(name, args)` and `ixOf(...)`, and reuse
 * `Protocol` / `PhoenixContext` for the shared accounts.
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
  compressTransactionMessageUsingAddressLookupTables,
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
import { type Config, type Market, type Vault, liveSeriesOf, registeredMarkets } from "./accounts.js";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM,
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  PHOENIX_PROD,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
} from "./constants.js";
import idl from "./idl/unwicked.json" with { type: "json" };
import type { Side } from "./math/bs.js";
import { UnwickedError } from "./math/errors.js";
import type { BuyQuote } from "./quote.js";
import {
  associatedTokenPda,
  configPda,
  hedgerPda,
  phoenixArenaPda,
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
  | { t: "bool"; v: boolean };

/** Anchor instruction data: 8-byte discriminator followed by the Borsh args. */
export function encodeIx(name: string, args: IxArg[] = []): Uint8Array {
  const disc = ixDisc[name];
  if (!disc) throw new Error(`unknown instruction ${name}`);
  const sizes = args.map((a) => (a.t === "i16" ? 2 : a.t === "u64" ? 8 : 1));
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

/** Phoenix addresses the program reads (mark, trader index) plus the fixed ones. */
export interface PhoenixAddresses {
  globalConfig: Address;
  perpAssetMap: Address;
}

/** Everything `refresh_nav` needs from Phoenix. Build with `fetchPhoenixContext`. */
export interface PhoenixContext extends PhoenixAddresses {
  program: Address;
  hawkeyeProgram: Address;
  collateralMint: Address;
  /** Global trader index group (header + overflow arenas) then active trader buffer group, in that order. */
  traderTail: Address[];
}

/** The deployed protocol's per-cluster state the builders need. */
export interface Protocol {
  config: Config;
  vault: Vault;
  /** Registered markets in Config order, with their addresses. */
  markets: { address: Address; market: Market }[];
  phoenix: PhoenixContext;
}

// ------------------------------------------------------- Phoenix lookups

const GC_COLLATERAL_MINT = 296;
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
  keys: { program: Address; globalConfig: Address; hawkeyeProgram: Address } = PHOENIX_PROD,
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
    globalConfig: keys.globalConfig,
    perpAssetMap: p.perpAssetMap,
    collateralMint: p.collateralMint,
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

const TRADE_CU = 400_000;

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
  const subTraders = await Promise.all(isolatedSubs(p.markets).map((s) => phoenixTraderPda(ph.program, hedger, s)));
  const remaining: Address[] = [
    ...p.markets.map((m) => m.address),
    ...ph.traderTail,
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

/** update_series for every live series, then refresh_nav: the prefix deposits and withdrawals need in the same tx. */
export async function refreshNavPrefix(p: Protocol): Promise<Instruction[]> {
  const updates = await Promise.all(allLiveSeries(p.markets).map((s) => updateSeriesIx(s.market, s.series, p.phoenix)));
  return [...updates, await refreshNavIx(p)];
}

// ---------------------------------------------------- deposit / withdraw

const VAULT_CU = 1_400_000;

export interface DepositParams {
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
 * compute budget, ATA creates, update_series x live, refresh_nav, deposit.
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
  return [
    setComputeUnitLimitIx(p.computeUnits ?? VAULT_CU),
    createAtaIdempotentIx(p.user, a.userShares, a.u, a.shareMint, TOKEN_2022_PROGRAM),
    ...(await refreshNavPrefix(p.protocol)),
    deposit,
  ];
}

export interface WithdrawParams {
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
  return [
    setComputeUnitLimitIx(p.computeUnits ?? VAULT_CU),
    createAtaIdempotentIx(p.user, a.userUsdc, a.u, p.protocol.config.usdcMint),
    ...(await refreshNavPrefix(p.protocol)),
    withdraw,
  ];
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
  const subs = await Promise.all(isolatedSubs(p.markets).map((s) => phoenixTraderPda(ph.program, hedger, s)));
  const all: Address[] = [
    UNWICKED_PROGRAM_ID, config, vault, vaultUsdc, shareMint, hedger, p.config.usdcMint,
    TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM,
    ph.program, ph.hawkeyeProgram, ph.globalConfig, ph.perpAssetMap, ph.collateralMint,
    trader, hedgerUsdc, hedgerCollateral, ...subs.map(([a]) => a), ...ph.traderTail,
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

export { registeredMarkets };
