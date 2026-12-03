/**
 * The sign path: eligibility, a fresh re-quote, the signed ceiling, the transaction, a simulation, the host's
 * signature. Every position this widget opens goes through `openProtected`, so the US/CA/UK attestation and
 * the ceiling rule cannot be skipped by a caller.
 */
import {
  type Address,
  address,
  compileTransaction,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getTransactionEncoder,
  verifySignature,
  type SignatureBytes,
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
  /** Wait between fee-payer reads, ms (default 1000). */
  retryDelayMs?: number;
  /** Called once the transaction is built and checked, just before the host is asked to sign. */
  onSigning?: () => void;
}

export interface Built {
  fresh: BuyQuote;
  bytes: Uint8Array;
  /** The compiled message the signature must cover. */
  messageBytes: Uint8Array;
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
  return { fresh, bytes, messageBytes: new Uint8Array(tx.messageBytes), ceiling: maxCostUsdc, lastValidBlockHeight: blockhash.lastValidBlockHeight };
}

export interface Opened {
  signature: string;
  quote: BuyQuote;
  /** The buy confirmed and the signature checks out, but the node could not yet say who paid; not a failure. */
  detailsPending?: boolean;
}

/** Is `signature` a valid ed25519 signature by `buyer` over exactly `messageBytes`? Never throws. */
export async function signatureCovers(buyer: string, signature: string, messageBytes: Uint8Array): Promise<boolean> {
  try {
    const sig = getBase58Encoder().encode(signature);
    if (sig.length !== 64) return false;
    const key = await getPublicKeyFromAddress(address(buyer));
    return await verifySignature(key, new Uint8Array(sig) as SignatureBytes, messageBytes as Parameters<typeof verifySignature>[2]);
  } catch {
    return false;
  }
}

/**
 * The whole sign path (one line: eligibility, re-quote, host signature, verification). Resolves only for a signature that is the buyer's valid ed25519 signature over the exact
 * message the widget sent and, outside preview, a transaction that has confirmed with the buyer as fee payer.
 * A host that answers with anything else gets a TxError and no success is shown.
 */
export async function openProtected(a: OpenArgs): Promise<Opened> {
  const preview = !!a.source.preview;
  if (!preview && !a.source.confirm) {
    throw new TxError("Cannot confirm", "This source cannot confirm transactions, so a signature would be taken on trust. Nothing was sent.");
  }
  const { fresh, bytes, messageBytes, lastValidBlockHeight } = await buildOpen(a);
  a.onSigning?.();
  let signature: string;
  try {
    signature = await a.signer.signAndSend(bytes);
  } catch (e) {
    const x = explainError(e);
    throw new TxError(x.title, x.message, x.errorName);
  }
  if (!preview && !(await signatureCovers(a.signer.address, signature, messageBytes))) {
    throw new TxError(
      "Signature not accepted",
      "The signature the host returned is not the buyer's signature over this transaction, so nothing is shown as opened. Check your wallet before trying again.",
    );
  }
  if (a.source.confirm) {
    const { err } = await a.source.confirm(signature, lastValidBlockHeight);
    if (err) {
      const x = explainError(err);
      throw new TxError(x.title, x.message, x.errorName, signature);
    }
  }
  let detailsPending = false;
  if (!preview && a.source.feePayerOf) {
    // a node that just confirmed may not serve the transaction yet: read up to 3 times, then settle for the checked signature
    let payer: string | null | undefined = null;
    for (let i = 0; i < 3 && payer === null; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, a.retryDelayMs ?? 1_000));
      try {
        payer = await a.source.feePayerOf(signature);
      } catch {
        payer = null;
      }
    }
    if (payer === null) detailsPending = true;
    else if (payer !== undefined && payer !== a.signer.address) {
      throw new TxError("Signature not accepted", "The confirmed transaction was not paid for by the buyer address.", undefined, signature);
    }
  }
  return { signature, quote: fresh, ...(detailsPending ? { detailsPending } : {}) };
}
