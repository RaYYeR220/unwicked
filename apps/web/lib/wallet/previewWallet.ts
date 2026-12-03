/**
 * Preview wallet (fixture mode only): a Wallet Standard wallet that "signs" with a random
 * signature, so every flow can be walked through without funds or a network.
 */
import { getAddressEncoder } from "@solana/kit";
import type {
  SolanaSignAndSendTransactionFeature,
  SolanaSignAndSendTransactionInput,
  SolanaSignTransactionFeature,
  SolanaSignTransactionInput,
} from "@solana/wallet-standard-features";
import type { Wallet, WalletAccount, WalletIcon } from "@wallet-standard/base";
import type {
  StandardConnectFeature,
  StandardDisconnectFeature,
  StandardEventsFeature,
  StandardEventsListeners,
} from "@wallet-standard/features";
import { registerWallet } from "@wallet-standard/wallet";
import { PREVIEW_OWNER } from "../fixture/world";

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#141414"/><path d="M5 12 L11 9 L15 18 L19 11 L27 14" fill="none" stroke="#f2f0ea" stroke-width="1.6"/><path d="M5 22 H27" stroke="#1f5c45" stroke-width="1.6"/></svg>';

const CHAINS = ["solana:mainnet", "solana:devnet"] as const;
export const PREVIEW_WALLET_NAME = "Preview wallet";

const randomSignature = () => {
  const b = new Uint8Array(64);
  crypto.getRandomValues(b);
  return b;
};

class PreviewWallet implements Wallet {
  readonly version = "1.0.0" as const;
  readonly name = PREVIEW_WALLET_NAME;
  readonly icon = `data:image/svg+xml;base64,${btoa(ICON_SVG)}` as WalletIcon;
  readonly chains = CHAINS;
  readonly features: StandardConnectFeature &
    StandardDisconnectFeature &
    StandardEventsFeature &
    SolanaSignAndSendTransactionFeature &
    SolanaSignTransactionFeature;

  #accounts: WalletAccount[] = [];
  #listeners = new Set<StandardEventsListeners["change"]>();
  readonly #account: WalletAccount = {
    address: PREVIEW_OWNER,
    publicKey: new Uint8Array(getAddressEncoder().encode(PREVIEW_OWNER)),
    chains: CHAINS,
    features: ["solana:signAndSendTransaction", "solana:signTransaction"],
  };

  constructor() {
    this.features = {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          this.#accounts = [this.#account];
          this.#emit();
          return { accounts: this.#accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          this.#accounts = [];
          this.#emit();
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event, listener) => {
          this.#listeners.add(listener);
          return () => this.#listeners.delete(listener);
        },
      },
      "solana:signAndSendTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signAndSendTransaction: async (...inputs: readonly SolanaSignAndSendTransactionInput[]) => {
          await new Promise((r) => setTimeout(r, 350));
          return inputs.map(() => ({ signature: randomSignature() }));
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs: readonly SolanaSignTransactionInput[]) =>
          inputs.map((i) => ({ signedTransaction: i.transaction })),
      },
    };
  }

  get accounts() {
    return this.#accounts;
  }

  #emit() {
    for (const l of this.#listeners) l({ accounts: this.#accounts });
  }
}

let registered = false;
export function registerPreviewWallet() {
  if (registered) return;
  registered = true;
  registerWallet(new PreviewWallet());
}
