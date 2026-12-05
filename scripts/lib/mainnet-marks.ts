/**
 * Read-only access to Phoenix's mainnet PerpAssetMap, the source of the devnet mirror's marks (N7).
 * Everything here is `getAccountInfo` / `getSlot` / `getGenesisHash`: nothing is ever sent to mainnet, and the
 * connection is refused unless its genesis hash is mainnet's.
 */
import { type Address } from "@solana/kit";
import { PHOENIX_PROD, parsePhoenixGlobalConfig } from "@unwicked/sdk";
import { type SolRpc, getAccount } from "./chain.ts";
import { clusterProblems } from "./devnet.ts";
import type { LaunchMarket, PhoenixMarketInfo } from "./markets.ts";
import { type MapMarkEntry, checkAgainstMap, entryRange, parseMarkEntry } from "./perp-map.ts";

/** Throws unless `rpc` is Solana mainnet. */
export async function assertMainnetReader(rpc: SolRpc): Promise<void> {
  const hash = await rpc.getGenesisHash().send();
  const p = clusterProblems(hash, "mainnet");
  if (p.length) throw new Error(`mainnet read rpc: ${p.join("; ")}`);
}

export interface LocatedMarks {
  /** Phoenix's PerpAssetMap account (from its GlobalConfig). */
  mapAddress: Address;
  /** Map slot of each launch market, found by its market account. */
  slots: Map<string, number>;
  entries: Map<string, MapMarkEntry>;
  /** Identity mismatches between the snapshot and the map (a market with a problem is left out). */
  problems: string[];
}

/** Find every launch market in the map by its (snapshot) market account and check its identity there. One full read of the map. */
export async function locateMarks(rpc: SolRpc, rows: readonly LaunchMarket[], saved: readonly PhoenixMarketInfo[]): Promise<LocatedMarks> {
  const gc = await getAccount(rpc, PHOENIX_PROD.globalConfig);
  if (!gc) throw new Error("Phoenix GlobalConfig not found on mainnet");
  const mapAddress = parsePhoenixGlobalConfig(gc.data).perpAssetMap;
  const map = await getAccount(rpc, mapAddress);
  if (!map) throw new Error(`Phoenix PerpAssetMap ${mapAddress} not found on mainnet`);
  const out: LocatedMarks = { mapAddress, slots: new Map(), entries: new Map(), problems: [] };
  for (const r of rows) {
    const id = saved.find((m) => m.symbol === r.symbol);
    if (!id) {
      out.problems.push(`${r.symbol}: not in the saved Phoenix snapshot`);
      continue;
    }
    const chk = checkAgainstMap(map.data, { symbol: r.symbol, marketPubkey: id.marketPubkey, tickSize: id.tickSize, baseLotsDecimals: id.baseLotsDecimals, assetId: id.assetId });
    if (chk.problems.length || !chk.entry) {
      out.problems.push(...chk.problems);
      continue;
    }
    const e = parseMarkEntry(map.data, chk.entry.slot);
    if (!e) {
      out.problems.push(`${r.symbol}: map slot ${chk.entry.slot} is not a live perp`);
      continue;
    }
    out.slots.set(r.symbol, e.slot);
    out.entries.set(r.symbol, e);
  }
  return out;
}

/** Re-read just the entries of the given slots (`dataSlice`, one entry each) and the mainnet slot. */
export async function readMarks(rpc: SolRpc, mapAddress: Address, slots: ReadonlyMap<string, number>): Promise<{ entries: Map<string, MapMarkEntry>; mainnetSlot: bigint; problems: string[] }> {
  const entries = new Map<string, MapMarkEntry>();
  const problems: string[] = [];
  let mainnetSlot = 0n;
  for (const [symbol, slot] of slots) {
    const res = await rpc.getAccountInfo(mapAddress, { encoding: "base64", commitment: "confirmed", dataSlice: entryRange(slot) }).send();
    if (res.context.slot > mainnetSlot) mainnetSlot = res.context.slot;
    if (!res.value) {
      problems.push(`${symbol}: PerpAssetMap account missing`);
      continue;
    }
    const e = parseMarkEntry(Uint8Array.from(Buffer.from(res.value.data[0], "base64")), slot, true);
    if (!e) problems.push(`${symbol}: map slot ${slot} is not a live perp any more`);
    else entries.set(symbol, e);
  }
  return { entries, mainnetSlot, problems };
}
