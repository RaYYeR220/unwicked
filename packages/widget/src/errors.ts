/** Plain words for anything a buy can throw. */
import {
  ERROR_MESSAGES,
  UnwickedError,
  errorNameFromCode,
  extractCustomErrorCode,
  isVaultBusy,
} from "@unwicked/sdk";

export class TxError extends Error {
  constructor(
    readonly title: string,
    message: string,
    readonly errorName?: string,
    readonly signature?: string,
  ) {
    super(message);
    this.name = "TxError";
  }
}

/** A signer or host that refused. Nothing was sent. */
export class RejectedError extends Error {
  constructor(message = "You cancelled the request in your wallet. Nothing was sent.") {
    super(message);
    this.name = "RejectedError";
  }
}

const CANCELLED = /reject|denied|declined|cancell?ed|user closed|aborted by user/i;

/** `currency` is what the margin is called in the words ("USDC" by default; a devnet host passes "test USDC"). */
export function explainError(e: unknown, logs: readonly string[] = [], currency = "USDC"): { title: string; message: string; errorName?: string } {
  if (e instanceof TxError) return { title: e.title, message: e.message, errorName: e.errorName };
  if (e instanceof RejectedError) return { title: "Cancelled", message: e.message };
  if (isVaultBusy(e)) return { title: "Refreshing prices", message: "Refreshing prices — try again in a few seconds", errorName: "VaultBusy" };
  if (e instanceof UnwickedError) return { title: `Refused: ${e.errorName}`, message: ERROR_MESSAGES[e.errorName], errorName: e.errorName };
  const code = extractCustomErrorCode(e) ?? extractCustomErrorCode({ logs });
  const name = code !== undefined ? errorNameFromCode(code) : undefined;
  if (name) return { title: `Refused: ${name}`, message: ERROR_MESSAGES[name], errorName: name };
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const all = [msg, ...logs].join("\n");
  if (CANCELLED.test(msg)) return { title: "Cancelled", message: "You cancelled the request in your wallet. Nothing was sent." };
  if (/insufficient funds|insufficient lamports/i.test(all)) {
    return { title: "Not enough funds", message: `The wallet does not hold enough ${currency} (or SOL for fees) for this.` };
  }
  if (/AccountNotFound|could not find account/i.test(all)) {
    return { title: "Missing account", message: `The wallet has no ${currency} account yet, or holds no SOL for fees.` };
  }
  return { title: "Transaction failed", message: msg || "The network refused the transaction." };
}
