/** RPC plumbing: reads, simulation, sending with polling confirmation, key loading. Secret keys are never printed. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

export type SolRpc = Rpc<SolanaRpcApi>;
export const createRpc = (url: string): SolRpc => createSolanaRpc(url);

export const expandHome = (p: string) => (p.startsWith("~") ? p.replace("~", homedir()) : p);

/** Load a Solana CLI keypair file (JSON array of 64 bytes). Errors never include file contents. */
export async function loadSigner(path: string): Promise<KeyPairSigner> {
  let raw: string;
  try {
    raw = readFileSync(expandHome(path), "utf8");
  } catch {
    throw new Error(`cannot read keypair file ${path}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(JSON.parse(raw) as number[]);
  } catch {
    throw new Error(`${path}: not a JSON byte array`);
  }
  if (bytes.length !== 64) throw new Error(`${path}: expected a 64-byte keypair, got ${bytes.length} bytes`);
  return createKeyPairSignerFromBytes(bytes);
}

export interface RawAccount {
  lamports: bigint;
  owner: Address;
  executable: boolean;
  data: Uint8Array;
}

/** Fetch accounts in batches of 100; undefined for a missing account. */
export async function getAccounts(rpc: SolRpc, addrs: Address[]): Promise<(RawAccount | undefined)[]> {
  const out: (RawAccount | undefined)[] = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const chunk = addrs.slice(i, i + 100);
    const res = await rpc.getMultipleAccounts(chunk, { encoding: "base64", commitment: "confirmed" }).send();
    for (const v of res.value) {
      out.push(
        v
          ? { lamports: v.lamports, owner: v.owner, executable: v.executable, data: Uint8Array.from(Buffer.from(v.data[0], "base64")) }
          : undefined,
      );
    }
  }
  return out;
}

export const getAccount = async (rpc: SolRpc, a: Address) => (await getAccounts(rpc, [a]))[0];

export async function getSolBalance(rpc: SolRpc, a: Address): Promise<bigint> {
  return (await rpc.getBalance(a, { commitment: "confirmed" }).send()).value;
}

/** SPL token account amount (offset 64), or 0n when the account is missing. */
export const tokenAmount = (acc?: RawAccount): bigint =>
  acc && acc.data.length >= 72 ? new DataView(acc.data.buffer, acc.data.byteOffset).getBigUint64(64, true) : 0n;

/** Mint supply (offset 36, same base layout for Token and Token-2022). */
export const mintSupply = (acc?: RawAccount): bigint =>
  acc && acc.data.length >= 44 ? new DataView(acc.data.buffer, acc.data.byteOffset).getBigUint64(36, true) : 0n;

export const explorerTx = (sig: string, cluster = "") => `https://solscan.io/tx/${sig}${cluster ? `?cluster=${cluster}` : ""}`;
export const explorerAcct = (a: string, cluster = "") => `https://solscan.io/account/${a}${cluster ? `?cluster=${cluster}` : ""}`;

export type Tables = Record<Address, Address[]>;

export interface Simulation {
  ok: boolean;
  err?: string;
  unitsConsumed?: bigint;
  logs: string[];
}

/** Simulate without signatures (sigVerify off, fresh blockhash): what the transaction would do if the signers signed it. */
export async function simulate(rpc: SolRpc, instructions: Instruction[], feePayer: Address, tables?: Tables): Promise<Simulation> {
  try {
    const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    let message: any = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    if (tables && Object.keys(tables).length) message = compressTransactionMessageUsingAddressLookupTables(message, tables);
    const wire = getBase64EncodedWireTransaction(compileTransaction(message));
    const res = await rpc
      .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
      .send();
    return {
      ok: res.value.err === null,
      err: res.value.err === null ? undefined : JSON.stringify(res.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
      unitsConsumed: res.value.unitsConsumed ?? undefined,
      logs: res.value.logs ?? [],
    };
  } catch (e) {
    return { ok: false, err: `simulation request failed: ${(e as Error).message}`, logs: [] };
  }
}

export interface AccountsSimulation extends Simulation {
  /** Post-simulation state of the requested accounts (undefined when missing). */
  accounts: ({ lamports: bigint; data: Uint8Array } | undefined)[];
}

/** Simulate and return the post-state of `addresses` (to check what a transaction would do to them). */
export async function simulateAccounts(rpc: SolRpc, instructions: Instruction[], feePayer: Address, addresses: Address[]): Promise<AccountsSimulation> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const message: any = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const wire = getBase64EncodedWireTransaction(compileTransaction(message));
  const res = await rpc
    .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses } })
    .send();
  return {
    ok: res.value.err === null,
    err: res.value.err === null ? undefined : JSON.stringify(res.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    unitsConsumed: res.value.unitsConsumed ?? undefined,
    logs: res.value.logs ?? [],
    accounts: (res.value.accounts ?? []).map((a) => (a ? { lamports: a.lamports, data: Uint8Array.from(Buffer.from(a.data[0], "base64")) } : undefined)),
  };
}

export interface Sent {
  signature: string;
}

/** Sign (signers are embedded in the instruction metas plus the payer), send with preflight, poll until confirmed. */
export async function sendAndConfirm(
  rpc: SolRpc,
  instructions: Instruction[],
  payer: TransactionSigner,
  tables?: Tables,
  timeoutMs = 90_000,
): Promise<Sent> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  let message: any = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  if (tables && Object.keys(tables).length) message = compressTransactionMessageUsingAddressLookupTables(message, tables);
  const signed = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(signed);
  const wire = getBase64EncodedWireTransaction(signed);
  await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3n }).send();
  await waitForSignature(rpc, signature, timeoutMs, blockhash.lastValidBlockHeight);
  return { signature };
}

export async function waitForSignature(rpc: SolRpc, signature: string, timeoutMs: number, lastValidBlockHeight?: bigint): Promise<void> {
  const start = Date.now();
  for (;;) {
    const st = (await rpc.getSignatureStatuses([signature as any], { searchTransactionHistory: true }).send()).value[0];
    if (st) {
      if (st.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(st.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
      if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return;
    }
    if (lastValidBlockHeight !== undefined) {
      const h = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
      if (h > lastValidBlockHeight) throw new Error(`transaction ${signature} expired before confirming (blockhash too old); check the explorer before retrying`);
    }
    if (Date.now() - start > timeoutMs) throw new Error(`transaction ${signature} not confirmed after ${timeoutMs / 1000}s; check the explorer before retrying`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}
