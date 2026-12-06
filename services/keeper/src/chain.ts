/** RPC, transaction sending and on-chain state loading. */
import {
  type Address,
  type Instruction,
  type Rpc,
  type RpcSubscriptions,
  type SolanaRpcApi,
  type SolanaRpcSubscriptionsApi,
  type TransactionSigner,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccounts,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Blockhash,
} from "@solana/kit";
import {
  type Config,
  type Market,
  type PhoenixContext,
  type Protocol,
  type Series,
  PHOENIX_BETA,
  PHOENIX_PROD,
  configPda,
  decodeMarket,
  decodeSeries,
  devnetPhoenixContext,
  errorNameFromCode,
  extractCustomErrorCode,
  fetchConfig,
  fetchPhoenixContext,
  fetchVault,
  registeredMarkets,
  vaultPda,
} from "@unwicked/sdk";
import type { KeeperConfig } from "./config.js";

export interface SendOptions {
  lookupTables?: Record<Address, Address[]>;
  /** Land the transaction even if simulation fails (used to put a deliberate refusal on chain). */
  skipPreflight?: boolean;
  /** Called with the signature once the transaction is signed, before it is broadcast: from then on it may land. */
  onSigned?: (signature: string, lastValidBlockHeight: bigint) => void;
}

export interface SimulationResult {
  ok: boolean;
  /** Our program's error code, when the transaction failed on one. */
  errorCode?: number;
  errorName?: string;
  /** Anything else: the RPC error or the raw transaction error. */
  error?: string;
  /** The simulation request itself failed (RPC down, rate limit): says nothing about the transaction. */
  rpcError?: boolean;
  unitsConsumed?: bigint;
}

/** Any well-formed blockhash: simulations ask the node to replace it (`replaceRecentBlockhash`). */
const PLACEHOLDER_BLOCKHASH = "11111111111111111111111111111111" as Blockhash;

/** The custom error code inside a simulation's `err` (`{ InstructionError: [i, { Custom: n }] }`). */
export function customCodeOf(err: unknown): number | undefined {
  const ie = (err as { InstructionError?: [unknown, unknown] } | null)?.InstructionError;
  const inner = ie?.[1] as { Custom?: number | bigint } | undefined;
  return inner?.Custom === undefined ? undefined : Number(inner.Custom);
}

export interface SendResult {
  signature: string;
  ok: boolean;
  errorCode?: number;
  errorName?: string;
  error?: string;
}

export class Chain {
  readonly rpc: Rpc<SolanaRpcApi>;
  readonly rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>;
  private readonly sendAndConfirm;
  private phoenixCache?: { at: number; ctx: PhoenixContext };

  constructor(private readonly cfg: KeeperConfig) {
    this.rpc = createSolanaRpc(cfg.rpcUrl);
    this.rpcSubscriptions = createSolanaRpcSubscriptions(cfg.wsUrl);
    this.sendAndConfirm = sendAndConfirmTransactionFactory({ rpc: this.rpc, rpcSubscriptions: this.rpcSubscriptions });
  }

  get network(): "devnet" | "mainnet" {
    return this.cfg.network === "devnet" ? "devnet" : "mainnet";
  }

  get phoenixKeys() {
    return this.cfg.phoenixCluster === "beta" ? PHOENIX_BETA : PHOENIX_PROD;
  }

  /** Sign and send; resolves with ok=false (not a throw) when the transaction fails on chain. */
  async send(instructions: Instruction[], payer: TransactionSigner, opts: SendOptions = {}): Promise<SendResult> {
    if (this.cfg.dryRun) return { signature: `dry-run-${Date.now()}`, ok: true };
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    let message: any = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    if (opts.lookupTables && Object.keys(opts.lookupTables).length > 0) {
      message = compressTransactionMessageUsingAddressLookupTables(message, opts.lookupTables);
    }
    const signed = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(signed);
    opts.onSigned?.(signature, blockhash.lastValidBlockHeight);
    try {
      await this.sendAndConfirm(signed as any, { commitment: "confirmed", skipPreflight: opts.skipPreflight ?? false });
      return { signature, ok: true };
    } catch (e) {
      const code = extractCustomErrorCode(e);
      // A preflight failure never reaches the chain: surface it to the caller as a throw.
      if (!opts.skipPreflight) throw e;
      return {
        signature,
        ok: false,
        errorCode: code,
        errorName: code === undefined ? undefined : errorNameFromCode(code),
        error: (e as Error).message,
      };
    }
  }

  /**
   * Simulate without signing (signature check off, blockhash replaced by the node): what the transaction
   * would do now. Free: nothing lands, no fee. Runs in dry-run mode too (it sends nothing). Never throws.
   */
  async simulate(instructions: Instruction[], feePayer: Address, opts: SendOptions = {}): Promise<SimulationResult> {
    try {
      let message: any = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: PLACEHOLDER_BLOCKHASH, lastValidBlockHeight: 0n }, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      );
      if (opts.lookupTables && Object.keys(opts.lookupTables).length > 0) {
        message = compressTransactionMessageUsingAddressLookupTables(message, opts.lookupTables);
      }
      const wire = getBase64EncodedWireTransaction(compileTransaction(message));
      const { value } = await this.rpc
        .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" })
        .send();
      if (value.err === null) return { ok: true, unitsConsumed: value.unitsConsumed ?? undefined };
      const code = customCodeOf(value.err);
      return {
        ok: false,
        errorCode: code,
        errorName: code === undefined ? undefined : errorNameFromCode(code),
        error: JSON.stringify(value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
        unitsConsumed: value.unitsConsumed ?? undefined,
      };
    } catch (e) {
      return { ok: false, rpcError: true, error: `simulation request failed: ${(e as Error).message}` };
    }
  }

  async phoenixContext(maxAgeMs = 10 * 60_000): Promise<PhoenixContext> {
    if (this.phoenixCache && Date.now() - this.phoenixCache.at < maxAgeMs) return this.phoenixCache.ctx;
    const ctx = await fetchPhoenixContext(this.rpc as any, this.phoenixKeys);
    this.phoenixCache = { at: Date.now(), ctx };
    return ctx;
  }

  /**
   * Config, vault, every registered market and the mark-source context: what the SDK builders take. On devnet
   * the context is the MarkMirror twice (no Phoenix read); on mainnet it is Phoenix's.
   */
  async loadProtocol(): Promise<Protocol> {
    const [configAddr] = await configPda();
    const [vaultAddr] = await vaultPda();
    const [config, vault] = await Promise.all([fetchConfig(this.rpc, configAddr), fetchVault(this.rpc, vaultAddr)]);
    const devnet = this.network === "devnet";
    const phoenix = devnet ? devnetPhoenixContext(config.usdcMint) : await this.phoenixContext();
    const addrs = registeredMarkets(config);
    const accs = addrs.length ? await fetchEncodedAccounts(this.rpc, addrs) : [];
    const markets = accs.map((a, i) => {
      if (!a.exists) throw new Error(`market account ${addrs[i]} missing`);
      return { address: addrs[i]!, market: decodeMarket(a.data) };
    });
    return { config, vault, markets, phoenix, ...(devnet ? { network: "devnet" as const } : {}) };
  }

  async loadSeries(addresses: Address[]): Promise<{ address: Address; series: Series }[]> {
    if (addresses.length === 0) return [];
    const accs = await fetchEncodedAccounts(this.rpc, addresses);
    const out: { address: Address; series: Series }[] = [];
    accs.forEach((a, i) => {
      if (a.exists) out.push({ address: addresses[i]!, series: decodeSeries(a.data) });
    });
    return out;
  }
}

export type { Config, Market };
