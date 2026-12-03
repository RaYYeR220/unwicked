"use client";
/**
 * Wallet Standard connection (Solflare, Phantom, Backpack, and Mobile Wallet Adapter on Android),
 * the selected account, and a `Sender` that signs and sends through it.
 */
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from "react";
import { type Address, getBase58Decoder } from "@solana/kit";
import {
  SelectedWalletAccountContextProvider,
  useSelectedWalletAccount,
  useSignAndSendTransaction,
} from "@solana/react";
import type { UiWallet, UiWalletAccount } from "@wallet-standard/react";
import { CHAIN_ID, FIXTURE } from "../config";
import type { Sender } from "../tx";

const STORAGE_KEY = "unwicked.wallet.v1";

const stateSync = {
  getSelectedWallet: () => {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  },
  storeSelectedWallet: (key: string) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, key);
    } catch {
      // storage blocked: the selection lasts for this page only
    }
  },
  deleteSelectedWallet: () => {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // nothing stored
    }
  },
};

const isSolanaWallet = (w: UiWallet) =>
  w.chains.some((c) => c.startsWith("solana:")) && w.features.includes("standard:connect");

const SenderContext = createContext<Sender | null>(null);

/** The connected wallet's sender, or null. */
export const useSender = () => use(SenderContext);

function Bridge({ account, walletName, onSender }: { account: UiWalletAccount; walletName: string; onSender: (s: Sender | null) => void }) {
  const signAndSend = useSignAndSendTransaction(account, CHAIN_ID);
  useEffect(() => {
    const b58 = getBase58Decoder();
    onSender({
      address: account.address as Address,
      walletName,
      signAndSend: async (bytes) => {
        const { signature } = await signAndSend({ transaction: bytes });
        return b58.decode(signature);
      },
    });
    return () => onSender(null);
  }, [account, walletName, signAndSend, onSender]);
  return null;
}

function BridgeHost({ onSender }: { onSender: (s: Sender | null) => void }) {
  const [account, , wallets] = useSelectedWalletAccount();
  const walletName = useMemo(
    () => wallets.find((w) => account && w.accounts.some((a) => a.address === account.address))?.name ?? "Wallet",
    [wallets, account],
  );
  const canSend = !!account && account.features.includes("solana:signAndSendTransaction") && account.chains.includes(CHAIN_ID);
  useEffect(() => {
    if (!canSend) onSender(null);
  }, [canSend, onSender]);
  return canSend ? <Bridge key={account.address} account={account} walletName={walletName} onSender={onSender} /> : null;
}

function registerExtraWallets() {
  if (FIXTURE) void import("./previewWallet").then((m) => m.registerPreviewWallet());
  if (typeof navigator !== "undefined" && /android/i.test(navigator.userAgent) && window.isSecureContext) {
    void import("@solana-mobile/wallet-standard-mobile").then((m) =>
      m.registerMwa({
        appIdentity: { name: "Unwicked", uri: window.location.origin, icon: "/icon.svg" },
        authorizationCache: m.createDefaultAuthorizationCache(),
        chains: [CHAIN_ID],
        chainSelector: m.createDefaultChainSelector(),
        onWalletNotFound: m.createDefaultWalletNotFoundHandler(),
      }),
    );
  }
}

let extrasRegistered = false;

export function WalletProvider({ children }: { children: ReactNode }) {
  const [sender, setSender] = useState<Sender | null>(null);
  useEffect(() => {
    if (extrasRegistered) return;
    extrasRegistered = true;
    registerExtraWallets();
  }, []);
  return (
    <SelectedWalletAccountContextProvider filterWallets={isSolanaWallet} stateSync={stateSync}>
      <BridgeHost onSender={setSender} />
      <SenderContext value={sender}>{children}</SenderContext>
    </SelectedWalletAccountContextProvider>
  );
}
