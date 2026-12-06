/** MarkMirror account bytes for tests (layout: decodeMarkMirror in the SDK). */
import { type Address, getAddressEncoder } from "@solana/kit";
import { MARK_MIRROR_SIZE, MIRROR_ENTRY_LEN, devnetIdl } from "@unwicked/sdk";

const enc = getAddressEncoder();
const sym = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};

export interface MirrorRow { assetIndex: number; symbol: string; market: Address; ticks: bigint; source: bigint; posted: bigint }

export function mirrorData(rows: MirrorRow[], relayer: Address): Uint8Array {
  const out = new Uint8Array(MARK_MIRROR_SIZE);
  out.set((devnetIdl.accounts as { name: string; discriminator: number[] }[]).find((a) => a.name === "MarkMirror")!.discriminator);
  out.set(enc.encode(relayer), 8);
  out[40] = 255;
  out[41] = rows.length;
  rows.forEach((r, i) => {
    const o = 42 + i * MIRROR_ENTRY_LEN;
    const dv = new DataView(out.buffer);
    dv.setUint32(o, r.assetIndex, true);
    out.set(sym(r.symbol), o + 4);
    out.set(enc.encode(r.market), o + 20);
    dv.setBigUint64(o + 52, 10n, true);
    dv.setUint32(o + 60, 100 + r.assetIndex - 1, true);
    out[o + 64] = 4;
    dv.setBigUint64(o + 65, r.ticks, true);
    dv.setBigUint64(o + 73, r.source, true);
    dv.setBigUint64(o + 81, r.posted, true);
  });
  return out;
}
