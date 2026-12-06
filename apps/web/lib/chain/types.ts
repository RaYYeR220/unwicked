/** What the app reads from the chain. One RPC implementation and one preview implementation. */
import type { Address, Blockhash } from "@solana/kit";
import type { MarkMirror, Market, PhoenixAddresses, Protocol, Series, Side, VaultFreshness } from "@unwicked/sdk";

export interface BuyContext {
  usdcMint: Address;
  phoenix: PhoenixAddresses;
  paused: boolean;
  paramsStaleSecs: bigint;
}

/** A holder's cost basis for one position, rebuilt from the program's Bought/Closed events. */
export interface Fill {
  /** USDC paid for the qty still held (pro rata after partial closes), micro. */
  costUsdc: bigint;
  /** qty-weighted entry mark (FP). */
  entryMark: bigint;
  /** First buy, unix seconds. */
  openedAt: number;
  signature?: string;
}

export interface PositionRef {
  series: Address;
  strikeIdx: number;
  side: Side;
  mint: Address;
  qty: bigint;
}

export interface VaultHolder {
  shareSupply: bigint;
  shareDecimals: number;
  shares: bigint;
  usdc: bigint;
}

export interface SimResult {
  err: unknown;
  logs: readonly string[];
}

/** The MarkMirror account and the cluster slot it was read at (devnet builds). */
export interface MirrorRead {
  mirror: MarkMirror;
  /** The cluster slot at the time of the read. */
  slot: bigint;
  /** `Config.mark_fresh_slots` at the same read. */
  markFreshSlots: bigint;
}

export interface ChainSource {
  readonly preview: boolean;
  buyContext(): Promise<BuyContext>;
  positionMintExists(series: Address, strikeIdx: number, side: Side): Promise<boolean>;
  seriesAccounts(addrs: Address[]): Promise<Map<string, Series>>;
  marketAccounts(addrs: Address[]): Promise<Map<string, Market>>;
  /** Token-2022 balances by mint. */
  positionBalances(owner: Address): Promise<Map<string, bigint>>;
  fills(owner: Address, positions: PositionRef[]): Promise<Map<string, Fill>>;
  vaultHolder(shareMint: Address, owner?: Address): Promise<VaultHolder>;
  protocol(): Promise<Protocol>;
  /** `Config.mark_fresh_slots`: how old (devnet slots) a mark may be before the program refuses a sale. */
  markFreshSlots(): Promise<bigint>;
  /** The MarkMirror PDA, decoded: the marks the devnet program prices from. Rejects on mainnet builds. */
  markMirror(): Promise<MirrorRead>;
  /** Cluster slot and the cache slot of every live series, for planning which update_series a vault transaction needs. */
  vaultFreshness(protocol: Protocol): Promise<VaultFreshness>;
  lookupTables(): Promise<Record<Address, Address[]>>;
  accountExists(addr: Address): Promise<boolean>;
  latestBlockhash(): Promise<{ blockhash: Blockhash; lastValidBlockHeight: bigint }>;
  simulate(wireBase64: string): Promise<SimResult>;
  confirm(signature: string, lastValidBlockHeight: bigint): Promise<{ err: unknown }>;
  /** Fee payer of a landed transaction, base58 (null if it cannot be found). Used to check a host's signed buy. */
  feePayerOf?(signature: string): Promise<string | null>;
}

export const positionKey = (series: string, strikeIdx: number, side: number) => `${series}:${strikeIdx}:${side}`;
