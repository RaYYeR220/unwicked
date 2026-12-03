"use client";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { WalletProvider } from "@/lib/wallet/WalletProvider";
import { ToastProvider } from "./Toasts";

export function Providers({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{ errorRetryCount: 4, errorRetryInterval: 4_000, shouldRetryOnError: true }}>
      <ToastProvider>
        <WalletProvider>{children}</WalletProvider>
      </ToastProvider>
    </SWRConfig>
  );
}
