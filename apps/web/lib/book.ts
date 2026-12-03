/** A holder's book: the keeper's index of positions, checked against Token-2022 balances on chain. */
import { type Address, address } from "@solana/kit";
import { type Series, Side, positionMintPda } from "@unwicked/sdk";
import type { ChainSource, Fill } from "./chain";
import { positionKey } from "./chain/types";
import type { KPosition } from "./keeper";

export interface BookEntry {
  key: string;
  series: Address;
  strikeIdx: number;
  side: Side;
  mint: Address;
  /** On-chain balance: the source of truth. */
  qty: bigint;
  /** What the keeper's index says (Bought minus Closed and Redeemed). */
  indexedQty: bigint;
  seriesState: Series | undefined;
  fill: Fill | undefined;
}

export async function loadBook(c: ChainSource, owner: Address, kps: KPosition[]): Promise<BookEntry[]> {
  const refs = await Promise.all(
    kps.map(async (p) => {
      const side = p.side === "long" ? Side.Long : Side.Short;
      const series = address(p.series);
      const [mint] = await positionMintPda(series, p.strikeIdx, side);
      return { series, strikeIdx: p.strikeIdx, side, mint, indexedQty: BigInt(p.qty) };
    }),
  );
  const [balances, seriesMap] = await Promise.all([
    c.positionBalances(owner),
    c.seriesAccounts([...new Set(refs.map((r) => r.series))]),
  ]);
  const held = refs.map((r) => ({ ...r, qty: balances.get(r.mint) ?? 0n })).filter((r) => r.qty > 0n);
  const fills = await c.fills(owner, held);
  return held.map((r) => {
    const key = positionKey(r.series, r.strikeIdx, r.side);
    return { ...r, key, seriesState: seriesMap.get(r.series), fill: fills.get(key) };
  });
}
