/**
 * Address lookup table upkeep. refresh_nav lists every live series, which only
 * fits a v0 transaction with a table; a new series PDA must be in the table a
 * slot before a transaction that uses it can rely on it.
 */
import type { Address, TransactionSigner } from "@solana/kit";
import { getAddressDecoder } from "@solana/kit";
import { buildLookupTableIxs, lookupTableAddresses, setComputeUnitLimitIx, type Protocol } from "@unwicked/sdk";
import type { Chain } from "./chain.js";
import { KEEPER_CU, extendLookupTableIx } from "./ix.js";
import type { Store } from "./store.js";

const KV_ALT = "alt.address";
const LUT_HEADER = 56;
/** Addresses per extend transaction (its compute limit, `KEEPER_CU.lookupTableExtend`, is measured at this size). */
export const EXTEND_CHUNK = 20;
const addrDec = getAddressDecoder();

export interface LookupTableState {
  addresses: Address[];
  lastExtendedSlot: bigint;
}

/** Parse an address-lookup-table account (56-byte header: u32 type, u64 deactivation slot, u64 last extended slot, u8 start index, option authority, u16 pad; then 32-byte addresses). */
export function parseLookupTable(data: Uint8Array): LookupTableState {
  if (data.length < LUT_HEADER || (data.length - LUT_HEADER) % 32 !== 0) throw new Error("not a lookup table account");
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const addresses: Address[] = [];
  for (let o = LUT_HEADER; o < data.length; o += 32) addresses.push(addrDec.decode(data.slice(o, o + 32)));
  return { addresses, lastExtendedSlot: dv.getBigUint64(12, true) };
}

/** Addresses in `wanted` that the table does not hold yet, order kept. */
export const missingFromTable = (wanted: Address[], have: Address[]): Address[] => {
  const h = new Set(have);
  return wanted.filter((a) => !h.has(a));
};

export class LookupTableManager {
  constructor(
    private readonly chain: Chain,
    private readonly store: Store,
    private readonly keeper: TransactionSigner,
    private readonly configured: string | undefined,
    private readonly log: (m: string) => void,
  ) {}

  get address(): Address | undefined {
    return (this.configured ?? this.store.getKv(KV_ALT)) as Address | undefined;
  }

  private async read(table: Address): Promise<LookupTableState | undefined> {
    const acc = await this.chain.rpc.getAccountInfo(table, { encoding: "base64", commitment: "confirmed" }).send();
    if (!acc.value) return undefined;
    return parseLookupTable(Uint8Array.from(Buffer.from(acc.value.data[0], "base64")));
  }

  /**
   * Make the table hold everything the protocol needs: create it if absent, extend
   * it with whatever is missing. `ready` is true only when nothing was missing and
   * the last extension is at least a slot old.
   */
  async ensure(protocol: Protocol): Promise<{ table: Address; addresses: Address[]; ready: boolean }> {
    const wanted = await lookupTableAddresses(protocol);
    let table = this.address;
    if (!table) {
      const recentSlot = (await this.chain.rpc.getSlot({ commitment: "finalized" }).send()) as bigint;
      const built = await buildLookupTableIxs({ authority: this.keeper, payer: this.keeper, recentSlot, addresses: [] });
      const res = await this.chain.send([setComputeUnitLimitIx(KEEPER_CU.lookupTableCreate), built.create], this.keeper);
      if (!res.ok) throw new Error(`lookup table create failed: ${res.error}`);
      table = built.lookupTable;
      this.store.setKv(KV_ALT, table);
      this.log(`created lookup table ${table}`);
    }
    const state = (await this.read(table)) ?? { addresses: [], lastExtendedSlot: 0n };
    const missing = missingFromTable(wanted, state.addresses);
    for (let i = 0; i < missing.length; i += EXTEND_CHUNK) {
      const chunk = missing.slice(i, i + EXTEND_CHUNK);
      const res = await this.chain.send(
        [setComputeUnitLimitIx(KEEPER_CU.lookupTableExtend), extendLookupTableIx(table, this.keeper, this.keeper, chunk)],
        this.keeper,
      );
      if (!res.ok) throw new Error(`lookup table extend failed: ${res.error}`);
      this.log(`lookup table +${chunk.length} addresses`);
    }
    const slot = (await this.chain.rpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
    const ready = missing.length === 0 && state.lastExtendedSlot < slot;
    return { table, addresses: missing.length ? [...state.addresses, ...missing] : state.addresses, ready };
  }
}
