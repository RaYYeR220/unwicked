/**
 * Instruction builders the SDK does not have yet (set_risk_params, create_series,
 * lookup-table extend). Same pattern as the SDK: 8-byte Anchor discriminator from
 * the IDL plus hand-encoded Borsh args.
 */
import {
  AccountRole,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
  getAddressEncoder,
} from "@solana/kit";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM,
  SYSTEM_PROGRAM,
  UNWICKED_PROGRAM_ID,
  configPda,
  ixOf,
  seriesPda,
  symbolBytes,
} from "@unwicked/sdk";

/**
 * Compute units of the keeper's fixed-shape transactions, compute-budget instruction included, measured in
 * LiteSVM (`keeper_tx_compute_units` in programs/unwicked/tests/series.rs): create_series at its worst kind,
 * set_risk_params signed by a separate risk authority (the step checks run), the lookup table create, and an
 * extend by a full chunk of 20 addresses (the core-BPF lookup-table program). The larger of the two program
 * builds is kept: the default build measures 46,644 and 18,734, the localnet-debug build 47,073 and 19,148.
 */
export const KEEPER_MEASURED_CU = {
  createSeries: 47_073,
  setRiskParams: 19_148,
  lookupTableCreate: 10_505,
  lookupTableExtend20: 11_812,
} as const;

/** The limits these transactions request: each at least 1.3x its measured number (`KEEPER_MEASURED_CU`). */
export const KEEPER_CU = {
  createSeries: 70_000,
  setRiskParams: 30_000,
  lookupTableCreate: 25_000,
  lookupTableExtend: 25_000,
} as const;

const disc: Record<string, Uint8Array> = Object.fromEntries(
  (idl.instructions as { name: string; discriminator: number[] }[]).map((i) => [i.name, Uint8Array.from(i.discriminator)]),
);
const addrEnc = getAddressEncoder();

class Writer {
  private parts: number[] = [];
  constructor(name: string) {
    const d = disc[name];
    if (!d) throw new Error(`unknown instruction ${name}`);
    this.parts.push(...d);
  }
  private int(v: bigint, bytes: number, signed: boolean) {
    const lo = signed ? -(1n << BigInt(bytes * 8 - 1)) : 0n;
    const hi = signed ? (1n << BigInt(bytes * 8 - 1)) - 1n : (1n << BigInt(bytes * 8)) - 1n;
    if (v < lo || v > hi) throw new Error(`integer out of range: ${v}`);
    let x = BigInt.asUintN(bytes * 8, v);
    for (let i = 0; i < bytes; i++) { this.parts.push(Number(x & 0xffn)); x >>= 8n; }
    return this;
  }
  u8(v: number) { return this.int(BigInt(v), 1, false); }
  u16(v: number) { return this.int(BigInt(v), 2, false); }
  u64(v: bigint | number) { return this.int(BigInt(v), 8, false); }
  i64(v: bigint | number) { return this.int(BigInt(v), 8, true); }
  raw(b: Uint8Array) { this.parts.push(...b); return this; }
  done() { return Uint8Array.from(this.parts); }
}

type Meta = AccountMeta | AccountSignerMeta;
const ro = (address: Address): Meta => ({ address, role: AccountRole.READONLY });
const rw = (address: Address): Meta => ({ address, role: AccountRole.WRITABLE });
const signerMeta = (s: TransactionSigner, writable: boolean): Meta => ({
  address: s.address,
  role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
  signer: s,
});

export interface SetRiskParamsArgs {
  sigmaAtmPpm: bigint;
  skewPutPpm: bigint;
  skewCallPpm: bigint;
  spreadBps: number;
  minFeeBps: number;
  fundingPpmPerHour: bigint;
}

/** set_risk_params(vol: VolParams{sigma_atm_ppm, skew_put_ppm, skew_call_ppm}, spread_bps u16, min_fee_bps u16, funding_ppm_per_hour u64). */
export async function setRiskParamsIx(signer: TransactionSigner, market: Address, a: SetRiskParamsArgs): Promise<Instruction> {
  const [config] = await configPda();
  const data = new Writer("set_risk_params")
    .u64(a.sigmaAtmPpm).u64(a.skewPutPpm).u64(a.skewCallPpm)
    .u16(a.spreadBps).u16(a.minFeeBps).u64(a.fundingPpmPerHour)
    .done();
  return ixOf(UNWICKED_PROGRAM_ID, [signerMeta(signer, false), ro(config), rw(market)], data);
}

export interface CreateSeriesArgs {
  expiryTs: number;
  kind: number;
  /** At most 24 bytes of ASCII. */
  label: string;
  eventTs: number;
  eventVarPpm: number;
  saleCutoffSecs: number;
}

export const labelBytes = (label: string): Uint8Array => {
  const raw = new TextEncoder().encode(label);
  if (raw.length > 24) throw new Error(`series label longer than 24 bytes: ${label}`);
  const out = new Uint8Array(24);
  out.set(raw);
  return out;
};

/** create_series; the signer (keeper or admin) pays the series rent. Returns the instruction and the series PDA. */
export async function createSeriesIx(
  signer: TransactionSigner,
  market: Address,
  phoenix: { perpAssetMap: Address; globalConfig: Address },
  a: CreateSeriesArgs,
): Promise<{ ix: Instruction; series: Address }> {
  const [config] = await configPda();
  const [series] = await seriesPda(market, a.expiryTs);
  const data = new Writer("create_series")
    .i64(a.expiryTs).u8(a.kind).raw(labelBytes(a.label)).i64(a.eventTs).u64(a.eventVarPpm).i64(a.saleCutoffSecs)
    .done();
  return {
    series,
    ix: ixOf(
      UNWICKED_PROGRAM_ID,
      [signerMeta(signer, true), rw(config), rw(market), rw(series), ro(phoenix.perpAssetMap), ro(phoenix.globalConfig), ro(SYSTEM_PROGRAM)],
      data,
    ),
  };
}

/** Address Lookup Table ExtendLookupTable (instruction 2). */
export function extendLookupTableIx(table: Address, authority: TransactionSigner, payer: TransactionSigner, addresses: Address[]): Instruction {
  const data = new Uint8Array(12 + 32 * addresses.length);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, BigInt(addresses.length), true);
  addresses.forEach((a, i) => data.set(addrEnc.encode(a), 12 + 32 * i));
  return ixOf(ADDRESS_LOOKUP_TABLE_PROGRAM, [rw(table), signerMeta(authority, false), signerMeta(payer, true), ro(SYSTEM_PROGRAM)], data);
}

export { symbolBytes };
