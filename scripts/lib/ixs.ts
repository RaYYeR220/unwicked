/**
 * Instruction builders the SDK does not carry: init_config, init_vault, init_hedger, add_market,
 * plus plain System / SPL helpers. Same pattern as the SDK and keeper: 8-byte Anchor
 * discriminator from the IDL followed by hand-encoded Borsh args.
 */
import {
  AccountRole,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import {
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
  configPda,
  hedgerPda,
  ixOf,
  marketPda,
  shareMintPda,
  symbolBytes,
  vaultPda,
  vaultUsdcPda,
} from "@unwicked/sdk";
import type { AddMarketValues } from "./markets.ts";

export const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111");

const disc: Record<string, Uint8Array> = Object.fromEntries(
  (idl.instructions as { name: string; discriminator: number[] }[]).map((i) => [i.name, Uint8Array.from(i.discriminator)]),
);
const addrEnc = getAddressEncoder();

export class Writer {
  private parts: number[] = [];
  constructor(name?: string) {
    if (name) {
      const d = disc[name];
      if (!d) throw new Error(`unknown instruction ${name}`);
      this.parts.push(...d);
    }
  }
  private int(v: bigint, bytes: number, signed: boolean) {
    const lo = signed ? -(1n << BigInt(bytes * 8 - 1)) : 0n;
    const hi = signed ? (1n << BigInt(bytes * 8 - 1)) - 1n : (1n << BigInt(bytes * 8)) - 1n;
    if (v < lo || v > hi) throw new Error(`integer out of range: ${v}`);
    let x = BigInt.asUintN(bytes * 8, v);
    for (let i = 0; i < bytes; i++) {
      this.parts.push(Number(x & 0xffn));
      x >>= 8n;
    }
    return this;
  }
  u8(v: number) { return this.int(BigInt(v), 1, false); }
  u16(v: number) { return this.int(BigInt(v), 2, false); }
  u32(v: number) { return this.int(BigInt(v), 4, false); }
  u64(v: bigint | number) { return this.int(BigInt(v), 8, false); }
  i64(v: bigint | number) { return this.int(BigInt(v), 8, true); }
  raw(b: Uint8Array) { this.parts.push(...b); return this; }
  pubkey(a: string) { return this.raw(new Uint8Array(addrEnc.encode(a as Address))); }
  done() { return Uint8Array.from(this.parts); }
}

type Meta = AccountMeta | AccountSignerMeta;
const ro = (a: Address): Meta => ({ address: a, role: AccountRole.READONLY });
const rw = (a: Address): Meta => ({ address: a, role: AccountRole.WRITABLE });
const sgn = (s: TransactionSigner, writable: boolean): Meta => ({
  address: s.address,
  role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
  signer: s,
});

/** The program's ProgramData account (its upgrade authority is the init gate). */
export const programDataPda = () =>
  getProgramDerivedAddress({ programAddress: BPF_LOADER_UPGRADEABLE, seeds: [new Uint8Array(addrEnc.encode(UNWICKED_PROGRAM_ID))] });

export interface InitConfigValues {
  riskAuthority: string;
  keeper: string;
  markFreshSlots: bigint;
  cacheFreshSlots: bigint;
  navFreshSlots: bigint;
  paramsStaleSecs: bigint;
  stressCapBps: number;
}

/** init_config(params): the signer must be the program's upgrade authority. */
export async function initConfigIx(admin: TransactionSigner, usdcMint: Address, v: InitConfigValues): Promise<Instruction> {
  const [config] = await configPda();
  const [programData] = await programDataPda();
  const data = new Writer("init_config")
    .pubkey(v.riskAuthority).pubkey(v.keeper)
    .u64(v.markFreshSlots).u64(v.cacheFreshSlots).u64(v.navFreshSlots).i64(v.paramsStaleSecs).u16(v.stressCapBps)
    .done();
  return ixOf(UNWICKED_PROGRAM_ID, [sgn(admin, true), rw(config), ro(usdcMint), ro(UNWICKED_PROGRAM_ID), ro(programData), ro(SYSTEM_PROGRAM)], data);
}

/** init_vault(): creates the vault, its USDC account and the Token-2022 share mint. */
export async function initVaultIx(admin: TransactionSigner, usdcMint: Address): Promise<Instruction> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  return ixOf(
    UNWICKED_PROGRAM_ID,
    [sgn(admin, true), ro(config), rw(vault), ro(usdcMint), rw(vaultUsdc), rw(shareMint), ro(TOKEN_PROGRAM), ro(TOKEN_2022_PROGRAM), ro(SYSTEM_PROGRAM)],
    new Writer("init_vault").done(),
  );
}

/** init_hedger(): admin marker; stores the hedger bump on the vault (init_vault already does). */
export async function initHedgerIx(admin: TransactionSigner): Promise<Instruction> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [hedger] = await hedgerPda();
  return ixOf(UNWICKED_PROGRAM_ID, [sgn(admin, false), ro(config), rw(vault), ro(hedger)], new Writer("init_hedger").done());
}

/** add_market(args): returns the instruction and the market PDA. */
export async function addMarketIx(admin: TransactionSigner, v: AddMarketValues): Promise<{ ix: Instruction; market: Address }> {
  const [config] = await configPda();
  const [market] = await marketPda(v.symbol);
  const data = new Writer("add_market")
    .raw(symbolBytes(v.symbol))
    .pubkey(v.phoenixMarket)
    .u32(v.assetIndex)
    .u64(v.tickSize)
    .u8(v.baseLotsDecimals)
    .u8(v.isolatedSub)
    .u64(v.hedgeBandUsdc)
    .u64(v.maxHedgeStepLots)
    .u16(v.slippageBps)
    .u8(v.maxLev)
    .u16(v.spacingBps)
    .u16(v.gapBps)
    .u64(v.maxOpenNotionalUsdc)
    .u64(v.sigmaAtmPpm).u64(v.skewPutPpm).u64(v.skewCallPpm)
    .u64(v.sigmaMinPpm)
    .u64(v.sigmaMaxPpm)
    .u16(v.spreadBps)
    .u16(v.minFeeBps)
    .u64(v.fundingPpmPerHour)
    .done();
  return { market, ix: ixOf(UNWICKED_PROGRAM_ID, [sgn(admin, true), rw(config), rw(market), ro(SYSTEM_PROGRAM)], data) };
}

/** ComputeBudget SetComputeUnitPrice (micro-lamports per compute unit). */
export function setComputeUnitPriceIx(microLamports: bigint): Instruction {
  const data = new Writer().u8(3).u64(microLamports).done();
  return ixOf(address("ComputeBudget111111111111111111111111111111"), [], data);
}

/** System Transfer. */
export function systemTransferIx(from: TransactionSigner, to: Address, lamports: bigint): Instruction {
  const data = new Writer().u32(2).u64(lamports).done();
  return ixOf(SYSTEM_PROGRAM, [sgn(from, true), rw(to)], data);
}

/** SPL Token TransferChecked (instruction 12). */
export function transferCheckedIx(authority: TransactionSigner, source: Address, mint: Address, dest: Address, amount: bigint, decimals: number): Instruction {
  const data = new Writer().u8(12).u64(amount).u8(decimals).done();
  return ixOf(TOKEN_PROGRAM, [rw(source), ro(mint), rw(dest), sgn(authority, false)], data);
}

export { UNWICKED_PROGRAM_ID };

// ------------------------------------------------------------ test USDC (devnet)

/** System CreateAccount (instruction 0): `account` signs its own creation. */
export function createAccountIx(payer: TransactionSigner, account: TransactionSigner, lamports: bigint, space: number, owner: Address): Instruction {
  const data = new Writer().u32(0).u64(lamports).u64(space).pubkey(owner).done();
  return ixOf(SYSTEM_PROGRAM, [sgn(payer, true), sgn(account, true)], data);
}

/** SPL Token InitializeMint2 (instruction 20): no freeze authority, no rent sysvar account needed. */
export function initializeMint2Ix(mint: Address, decimals: number, mintAuthority: Address): Instruction {
  const data = new Writer().u8(20).u8(decimals).pubkey(mintAuthority).u8(0).done();
  return ixOf(TOKEN_PROGRAM, [rw(mint)], data);
}

/** SPL Token MintToChecked (instruction 14): the mint authority signs. */
export function mintToCheckedIx(mint: Address, dest: Address, authority: TransactionSigner, amount: bigint, decimals: number): Instruction {
  const data = new Writer().u8(14).u64(amount).u8(decimals).done();
  return ixOf(TOKEN_PROGRAM, [rw(mint), rw(dest), sgn(authority, false)], data);
}

/** Size of an SPL Token mint account. */
export const MINT_ACCOUNT_LEN = 82;
