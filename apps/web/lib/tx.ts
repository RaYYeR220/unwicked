/** Build, check, sign and confirm one transaction; turn every failure into plain words. */
import {
  type Address,
  type Instruction,
  compileTransaction,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
} from "@solana/kit";
import {
  ERROR_MESSAGES,
  MAX_TX_BYTES,
  UnwickedError,
  errorNameFromCode,
  extractCustomErrorCode,
  isVaultBusy,
  toTransactionMessage,
  withLookupTable,
} from "@unwicked/sdk";
import { chain } from "./chain";
import { SITE } from "./site";
import { PREVIEW_WALLET_NAME } from "./wallet/previewId";

export interface Sender {
  address: Address;
  walletName: string;
  /** Sign and send serialized transaction bytes; resolves to the base58 signature. */
  signAndSend(bytes: Uint8Array): Promise<string>;
}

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

const CANCELLED = /reject|denied|declined|cancell?ed|user closed|aborted by user/i;

/** Plain words for anything a transaction can throw. */
export function explainError(e: unknown, logs: readonly string[] = []): { title: string; message: string; errorName?: string } {
  if (e instanceof TxError) return { title: e.title, message: e.message, errorName: e.errorName };
  if (isVaultBusy(e)) return { title: "Refreshing prices", message: "Refreshing prices \u2014 try again in a few seconds", errorName: "VaultBusy" };
  if (e instanceof UnwickedError) {
    return { title: `Refused: ${e.errorName}`, message: ERROR_MESSAGES[e.errorName], errorName: e.errorName };
  }
  const code = extractCustomErrorCode(e) ?? extractCustomErrorCode({ logs });
  const name = code !== undefined ? errorNameFromCode(code) : undefined;
  if (name) return { title: `Refused: ${name}`, message: ERROR_MESSAGES[name], errorName: name };
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const all = [msg, ...logs].join("\n");
  if (CANCELLED.test(msg)) return { title: "Cancelled", message: "You cancelled the request in your wallet. Nothing was sent." };
  if (/insufficient funds|insufficient lamports/i.test(all)) {
    return { title: "Not enough funds", message: `The wallet does not hold enough ${SITE.usdc} (or SOL for fees) for this.` };
  }
  if (/AccountNotFound|could not find account/i.test(all)) {
    return { title: "Missing account", message: `The wallet has no ${SITE.usdc} account yet, or holds no SOL for fees.` };
  }
  return { title: "Transaction failed", message: msg || "The network refused the transaction." };
}

export interface SendOptions {
  lookupTables?: Record<Address, Address[]>;
}

/** Compile `instructions` into a v0 transaction, simulate it, have the wallet sign and send it, then confirm. */
export async function sendInstructions(sender: Sender, instructions: Instruction[], opts: SendOptions = {}): Promise<string> {
  const c = await chain();
  if (process.env.NEXT_PUBLIC_FIXTURE === "1" && c.preview && sender.walletName !== PREVIEW_WALLET_NAME) {
    throw new TxError("Preview build", "This build shows preview data and signs with the preview wallet only.");
  }
  const blockhash = await c.latestBlockhash();
  const base = toTransactionMessage({ instructions, feePayer: sender.address, blockhash });
  const tables = opts.lookupTables && Object.keys(opts.lookupTables).length > 0 ? opts.lookupTables : undefined;
  const message = tables ? withLookupTable(base, tables) : base;
  const tx = compileTransaction(message);
  const bytes = new Uint8Array(getTransactionEncoder().encode(tx));
  if (bytes.length > MAX_TX_BYTES && !c.preview) {
    throw new TxError("Too large", `This transaction is ${bytes.length} bytes; Solana allows ${MAX_TX_BYTES}. The lookup table is missing or out of date.`);
  }
  const sim = await c.simulate(getBase64EncodedWireTransaction(tx));
  if (sim.err) {
    const x = explainError(sim.err, sim.logs);
    throw new TxError(x.title, `${x.message} Nothing was signed.`, x.errorName);
  }
  let signature: string;
  try {
    signature = await sender.signAndSend(bytes);
  } catch (e) {
    const x = explainError(e);
    throw new TxError(x.title, x.message, x.errorName);
  }
  const { err } = await c.confirm(signature, blockhash.lastValidBlockHeight);
  if (err) {
    const x = explainError(err);
    throw new TxError(x.title, x.message, x.errorName, signature);
  }
  return signature;
}
