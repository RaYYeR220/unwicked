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
  compressTransactionMessageUsingAddressLookupTables,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccounts,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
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

  async phoenixContext(maxAgeMs = 10 * 60_000): Promise<PhoenixContext> {
    if (this.phoenixCache && Date.now() - this.phoenixCache.at < maxAgeMs) return this.phoenixCache.ctx;
    const ctx = await fetchPhoenixContext(this.rpc as any, this.phoenixKeys);
    this.phoenixCache = { at: Date.now(), ctx };
    return ctx;
  }

  /** Config, vault, every registered market and the Phoenix context: what the SDK builders take. */
  async loadProtocol(): Promise<Protocol> {
    const [configAddr] = await configPda();
    const [vaultAddr] = await vaultPda();
    const [config, vault, phoenix] = await Promise.all([
      fetchConfig(this.rpc, configAddr),
      fetchVault(this.rpc, vaultAddr),
      this.phoenixContext(),
    ]);
    const addrs = registeredMarkets(config);
    const accs = addrs.length ? await fetchEncodedAccounts(this.rpc, addrs) : [];
    const markets = accs.map((a, i) => {
      if (!a.exists) throw new Error(`market account ${addrs[i]} missing`);
      return { address: addrs[i]!, market: decodeMarket(a.data) };
    });
    return { config, vault, markets, phoenix };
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
