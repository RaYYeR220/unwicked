"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useSelectedWalletAccount } from "@solana/react";
import { type UiWallet, useConnect, useDisconnect } from "@wallet-standard/react";
import { FaucetPanel } from "@/components/faucet/FaucetPanel";
import { FIXTURE } from "@/lib/config";
import { addressUrl, explorerName } from "@/lib/explorer";
import { shortAddr } from "@/lib/format";
import { explainError } from "@/lib/tx";
import { useToast } from "./Toasts";
import s from "./shell.module.css";

function WalletOption({ wallet, onDone }: { wallet: UiWallet; onDone: () => void }) {
  const [isConnecting, connect] = useConnect(wallet);
  const [, setAccount] = useSelectedWalletAccount();
  const toast = useToast();
  return (
    <li>
      <button
        type="button"
        className={s.menuItem}
        disabled={isConnecting}
        onClick={async () => {
          try {
            const accounts = await connect();
            if (accounts[0]) setAccount(accounts[0]);
            onDone();
          } catch (e) {
            const x = explainError(e);
            toast({ kind: "error", title: x.title === "Cancelled" ? "Not connected" : x.title, body: x.message });
          }
        }}
      >
        {/* wallet icons are data URIs supplied by the wallet itself */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={wallet.icon} alt="" width={20} height={20} />
        <span>{wallet.name}</span>
        {isConnecting ? <span className={s.menuNote}>Approve in wallet…</span> : null}
      </button>
    </li>
  );
}

function DisconnectItem({ wallet, onDone }: { wallet: UiWallet; onDone: () => void }) {
  const [, disconnect] = useDisconnect(wallet);
  const [, setAccount] = useSelectedWalletAccount();
  return (
    <li>
      <button
        type="button"
        className={s.menuItem}
        onClick={async () => {
          setAccount(undefined);
          await disconnect().catch(() => {});
          onDone();
        }}
      >
        Disconnect
      </button>
    </li>
  );
}

export function WalletButton() {
  const [account, , wallets] = useSelectedWalletAccount();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("unwicked:connect", show);
    return () => window.removeEventListener("unwicked:connect", show);
  }, []);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const owner = account ? wallets.find((w) => w.accounts.some((a) => a.address === account.address)) : undefined;
  const close = () => setOpen(false);

  return (
    <div className={s.wallet} ref={ref}>
      <button
        type="button"
        className={`${s.walletBtn} ${account ? s.walletOn : ""}`}
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
        data-testid="wallet-button"
      >
        {mounted && account ? <span className="num">{shortAddr(account.address)}</span> : "Connect wallet"}
      </button>
      {open ? (
        <div className={s.menu} id={menuId}>
          {account && owner ? (
            <>
              <p className={s.menuHead}>
                {owner.name}
                <span className="num">{shortAddr(account.address, 6)}</span>
              </p>
              <ul>
                <li>
                  <button
                    type="button"
                    className={s.menuItem}
                    onClick={() => {
                      void navigator.clipboard?.writeText(account.address).catch(() => {});
                      close();
                    }}
                  >
                    Copy address
                  </button>
                </li>
                <li>
                  <a className={s.menuItem} href={addressUrl(account.address)} target="_blank" rel="noreferrer" onClick={close}>
                    View on {explorerName}
                  </a>
                </li>
                <DisconnectItem wallet={owner} onDone={close} />
              </ul>
              <FaucetPanel variant="compact" />
            </>
          ) : wallets.length > 0 ? (
            <>
              <p className={s.menuHead}>Connect a Solana wallet</p>
              <ul>
                {wallets.map((w) => (
                  <WalletOption key={w.name} wallet={w} onDone={close} />
                ))}
              </ul>
              {FIXTURE ? <p className={s.menuFoot}>The preview wallet signs nothing real.</p> : null}
            </>
          ) : (
            <>
              <p className={s.menuHead}>No Solana wallet in this browser</p>
              <ul>
                <li>
                  <a className={s.menuItem} href="https://solflare.com/download" target="_blank" rel="noreferrer">
                    Get Solflare
                  </a>
                </li>
                <li>
                  <a className={s.menuItem} href="https://phantom.com/download" target="_blank" rel="noreferrer">
                    Get Phantom
                  </a>
                </li>
              </ul>
              <p className={s.menuFoot}>On Android, any Mobile Wallet Adapter wallet appears here.</p>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
