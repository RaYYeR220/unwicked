/** Turn what a host has (a Wallet Standard wallet or account, or its own signer) into a TicketSigner. */
import { getBase58Decoder } from "@solana/kit";
import type { TicketSigner } from "./types";

interface StandardAccount {
  address: string;
  [k: string]: unknown;
}
interface StandardWallet {
  features: Record<string, unknown>;
  accounts: readonly StandardAccount[];
}
interface SignAndSendFeature {
  signAndSendTransaction(input: { account: StandardAccount; transaction: Uint8Array; chain: string }): Promise<readonly { signature: Uint8Array }[]>;
}

/** Anything the `wallet` prop accepts. */
export type WalletInput = TicketSigner | StandardWallet | { wallet: Pick<StandardWallet, "features">; account: StandardAccount; chain?: string };

export interface StandardSignerOptions {
  wallet: Pick<StandardWallet, "features">;
  account: StandardAccount;
  /** Wallet Standard chain id; default "solana:mainnet". */
  chain?: string;
}

/** A signer over a Wallet Standard `solana:signAndSendTransaction` feature. */
export function walletStandardSigner(o: StandardSignerOptions): TicketSigner {
  const feature = o.wallet.features["solana:signAndSendTransaction"] as SignAndSendFeature | undefined;
  if (!feature) throw new Error("This wallet does not offer solana:signAndSendTransaction.");
  const b58 = getBase58Decoder();
  return {
    address: o.account.address,
    async signAndSend(transaction) {
      const [out] = await feature.signAndSendTransaction({ account: o.account, transaction, chain: o.chain ?? "solana:mainnet" });
      if (!out) throw new Error("The wallet returned no signature.");
      return b58.decode(out.signature);
    },
  };
}

export function toSigner(w: WalletInput | null | undefined, chain?: string): TicketSigner | null {
  if (!w) return null;
  if ("signAndSend" in w && typeof w.signAndSend === "function") return w;
  if ("account" in w) return walletStandardSigner({ wallet: w.wallet, account: w.account, chain: w.chain ?? chain });
  if ("accounts" in w) {
    const account = w.accounts[0];
    return account ? walletStandardSigner({ wallet: w, account, chain }) : null;
  }
  return null;
}
