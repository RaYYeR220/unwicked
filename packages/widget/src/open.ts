/**
 * The sign path: eligibility, a fresh re-quote, the signed ceiling, the transaction, a simulation, the host's
 * signature. Every position this widget opens goes through `openProtected`, so the US/CA/UK attestation and
 * the ceiling rule cannot be skipped by a caller.
 */
import {
  type Address,
  address,
  compileTransaction,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
} from "@solana/kit";
import { type BuyQuote, ERROR_MESSAGES, MAX_TX_BYTES, buyTx, maxCostWithSlippage, quoteBuy, toTransactionMessage } from "@unwicked/sdk";
import { TxError, explainError } from "./errors";
import { fmtUsd } from "./format";
import { BUY_SLIPPAGE_BPS, type SideName, buyConfig, ceilingOf, leverageFor, sideEnum } from "./quote";
import type { MarketData, SeriesChoice, TicketSigner, TicketSource } from "./types";

export interface OpenArgs {
  source: TicketSource;
  signer: TicketSigner;
  /** Has the person confirmed they are outside the US, Canada and the UK? */
  attested: boolean;
  data: MarketData;
  series: SeriesChoice;
  side: SideName;
  leverage: number;
  marginUsdc: bigint;
  /** The quote the ticket is showing: the signed ceiling is bound to it. */
  shown: Pick<BuyQuote, "costUsdc">;
  /** unix seconds; defaults to the clock. */
  now?: () => number;
  /** Called once the transaction is built and checked, just before the host is asked to sign. */
  onSigning?: () => void;
}

export interface Built {
  fresh: BuyQuote;
  bytes: Uint8Array;
  ceiling: bigint;
  lastValidBlockHeight: bigint;
}

/** Re-quote on a fresh mark, enforce the shown ceiling, build and simulate the transaction. Signs nothing. */
export async function buildOpen(a: OpenArgs): Promise<Built> {
  if (!a.attested) {
    throw new TxError("Eligibility not confirmed", "Confirm you are outside the United States, Canada and the United Kingdom before opening a position.");
  }
  const shownCeiling = ceilingOf(a.shown);
  const mark = await a.source.mark(a.data.symbol);
  const fresh = quoteBuy({
    config: buyConfig(a.data.paused),
    market: a.data.market,
    series: a.series.series,
    mark,
    now: (a.now ?? (() => Math.floor(Date.now() / 1000)))(),
    side: sideEnum(a.side),
    leverage: leverageFor(a.leverage, a),
    marginUsdc: a.marginUsdc,
  });
  if (fresh.costUsdc > shownCeiling) {
    throw new TxError(
      "The price moved",
      `This position now costs ${fmtUsd(fresh.costUsdc, "ceil")}, above the ${fmtUsd(shownCeiling, "ceil")} ceiling you saw. Check the new figures and sign again.`,
    );
  }
  const freshCeiling = maxCostWithSlippage(fresh.costUsdc, BUY_SLIPPAGE_BPS);
  const maxCostUsdc = freshCeiling < shownCeiling ? freshCeiling : shownCeiling;

  const ctx = await a.source.buyContext();
  if (ctx.paused) throw new TxError("Refused: Paused", ERROR_MESSAGES.Paused, "Paused");
  const seriesAddr = address(a.series.address);
  const side = sideEnum(a.side);
  const exists = await a.source.positionMintExists(seriesAddr, fresh.strikeIdx, side);
  const ixs = await buyTx({
    buyer: address(a.signer.address),
    market: address(a.data.address),
    series: seriesAddr,
    strikeIdx: fresh.strikeIdx,
    side,
    qty: fresh.qty,
    maxCostUsdc,
    usdcMint: ctx.usdcMint,
    phoenix: ctx.phoenix,
    positionMintExists: exists,
    quote: fresh,
  });
  const blockhash = await a.source.latestBlockhash();
  const tx = compileTransaction(toTransactionMessage({ instructions: ixs, feePayer: address(a.signer.address) as Address, blockhash }));
  const bytes = new Uint8Array(getTransactionEncoder().encode(tx));
  if (bytes.length > MAX_TX_BYTES && !a.source.preview) {
    throw new TxError("Too large", `This transaction is ${bytes.length} bytes; Solana allows ${MAX_TX_BYTES}.`);
  }
  const sim = await a.source.simulate(getBase64EncodedWireTransaction(tx));
  if (sim.err) {
    const x = explainError(sim.err, sim.logs);
    throw new TxError(x.title, `${x.message} Nothing was signed.`, x.errorName);
  }
  return { fresh, bytes, ceiling: maxCostUsdc, lastValidBlockHeight: blockhash.lastValidBlockHeight };
}

export interface Opened {
  signature: string;
  quote: BuyQuote;
}

/** The whole sign path. Resolves to the signature the host's wallet returned; throws a TxError otherwise. */
export async function openProtected(a: OpenArgs): Promise<Opened> {
  const { fresh, bytes, lastValidBlockHeight } = await buildOpen(a);
  a.onSigning?.();
  let signature: string;
  try {
    signature = await a.signer.signAndSend(bytes);
  } catch (e) {
    const x = explainError(e);
    throw new TxError(x.title, x.message, x.errorName);
  }
  if (a.source.confirm) {
    const { err } = await a.source.confirm(signature, lastValidBlockHeight);
    if (err) {
      const x = explainError(err);
      throw new TxError(x.title, x.message, x.errorName, signature);
    }
  }
  return { signature, quote: fresh };
}
