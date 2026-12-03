import type { Address, Blockhash } from "@solana/kit";
import type { Market, PhoenixAddresses, Series, Side } from "@unwicked/sdk";

/** One open series the ticket can sell, with the label the horizon chip prints. */
export interface SeriesChoice {
  address: string;
  series: Series;
  /** "Today 21:00 UTC", "Fri 11 Dec", "Through FOMC". */
  label: string;
  expiryTs: number;
  saleCutoffSecs: number;
}

/** A market and its open series, in the SDK's account types. */
export interface MarketData {
  symbol: string;
  address: string;
  market: Market;
  series: SeriesChoice[];
  paused: boolean;
}

export interface BuyContext {
  usdcMint: Address;
  phoenix: PhoenixAddresses;
  paused: boolean;
}

/** The chain reads a buy needs. The app's own chain source already satisfies this. */
export interface ChainReads {
  /** A preview source skips the transaction size check. */
  readonly preview?: boolean;
  buyContext(): Promise<BuyContext>;
  positionMintExists(series: Address, strikeIdx: number, side: Side): Promise<boolean>;
  latestBlockhash(): Promise<{ blockhash: Blockhash; lastValidBlockHeight: bigint }>;
  simulate(wireBase64: string): Promise<{ err: unknown; logs: readonly string[] }>;
  /** Required outside preview: a signature is only shown as success once it has confirmed. */
  confirm?(signature: string, lastValidBlockHeight: bigint): Promise<{ err: unknown }>;
  /** Optional: the fee payer of a confirmed transaction (base58; null if it cannot be found, undefined if this chain cannot say). Anything but undefined must equal the buyer. */
  feePayerOf?(signature: string): Promise<string | null | undefined>;
}

/** Everything the ticket reads: markets and series, the live mark, and the chain. */
export interface TicketSource extends ChainReads {
  load(symbol: string): Promise<MarketData>;
  /** Phoenix mark in FP (1e12 = $1). */
  mark(symbol: string): Promise<bigint>;
}

/**
 * What signs. The host owns the key: the widget hands over unsigned transaction bytes and gets back a
 * base58 signature of the transaction the wallet sent.
 */
export interface TicketSigner {
  /** Base58 address of the fee payer and buyer. */
  address: string;
  signAndSend(transaction: Uint8Array): Promise<string>;
}

export interface Theme {
  ground?: string;
  ink?: string;
  accent?: string;
  accentInk?: string;
  hairline?: string;
  radius?: string;
  fontBody?: string;
  fontMono?: string;
}
