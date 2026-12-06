"use client";
/**
 * "Get test USDC" (devnet builds only): one button that asks the keeper's faucet for 1,000 test USDC for the connected
 * wallet, and says in plain words what happened for every answer the faucet can give.
 */
import { useState } from "react";
import { useSelectedWalletAccount } from "@solana/react";
import { useSWRConfig } from "swr";
import { useFaucetInfo } from "@/lib/data";
import { faucetErrorView, faucetGave, fmtWait, type FaucetErrorView } from "@/lib/faucet";
import { type KFaucetResult, KeeperError, keeperPost } from "@/lib/keeper";
import { shortAddr } from "@/lib/format";
import { SITE } from "@/lib/site";
import { TxLink, ui } from "@/components/ui";
import { useToast } from "@/components/shell/Toasts";
import s from "./faucet.module.css";

type Phase = { kind: "idle" } | { kind: "busy" } | { kind: "done"; r: KFaucetResult } | { kind: "fail"; v: FaucetErrorView };

function FaucetPanelImpl({ variant = "card" }: { variant?: "card" | "compact" }) {
  const [account] = useSelectedWalletAccount();
  const { data: info } = useFaucetInfo();
  const toast = useToast();
  const { mutate } = useSWRConfig();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const busy = phase.kind === "busy";
  const off = info?.enabled === false;
  // a claim that was sent but is unconfirmed already counts against the limit: no second click until the page is reloaded
  const pending = phase.kind === "fail" && !!phase.v.signature;

  const claim = async () => {
    if (!account) {
      window.dispatchEvent(new Event("unwicked:connect"));
      return;
    }
    setPhase({ kind: "busy" });
    try {
      const r = await keeperPost<KFaucetResult>("/faucet", { wallet: account.address });
      setPhase({ kind: "done", r });
      toast({ kind: "ok", title: `Sent ${faucetGave(r)}`, body: `To ${shortAddr(account.address, 6)}.`, signature: r.signature });
      // balances and the faucet's own counters move
      void mutate((k) => Array.isArray(k) && ((k[0] === "chain" && k[1] === "vault-holder") || (k[0] === "k" && k[1] === "/faucet")));
    } catch (e) {
      const ke = e instanceof KeeperError ? e : undefined;
      setPhase({ kind: "fail", v: faucetErrorView(ke ? { code: ke.code, message: ke.message, status: ke.status, extra: ke.extra } : { message: (e as Error)?.message }) });
    }
  };

  const perClaim = info?.usdcPerClaim ? Number(BigInt(info.usdcPerClaim) / 1_000_000n) : 1_000;
  const label = busy ? "Sending…" : pending ? "Waiting for the network" : !account ? `Connect a wallet to get ${SITE.usdc}` : off ? "Faucet is off" : `Get ${perClaim.toLocaleString("en-US")} ${SITE.usdc}`;

  return (
    <section className={`${s.panel} ${variant === "compact" ? s.compact : ""}`} aria-label={variant === "compact" ? `Get ${SITE.usdc} (wallet menu)` : `Get ${SITE.usdc}`} data-testid={variant === "compact" ? "faucet-menu" : "faucet"}>
      {variant === "card" ? <h2 className={s.head}>Need {SITE.usdc}?</h2> : <p className={s.head}>{SITE.usdc}</p>}
      <p className={s.note}>
        {SITE.usdc} has no value; it only pays margin and vault deposits on devnet. One claim per wallet a day{" "}
        {info?.solTopUpLamports ? `(it adds ${Number(BigInt(info.solTopUpLamports) / 10_000n) / 100_000} devnet SOL if the wallet is nearly empty).` : "(with a little devnet SOL if the wallet is nearly empty)."}
      </p>
      <div className={s.row}>
        <button type="button" className={`${ui.btn} ${ui.primary}`} onClick={claim} disabled={busy || off || pending} data-testid="faucet-claim">
          {label}
        </button>
      </div>
      {off ? (
        <p className={`${s.status} ${s.warn}`} data-testid="faucet-off">
          <strong>The faucet is off</strong>
          Claims are switched off right now. Come back later.
        </p>
      ) : null}
      <div role="status" aria-live="polite" data-testid="faucet-status">
        {phase.kind === "done" ? (
          <p className={`${s.status} ${s.ok}`} data-testid="faucet-done">
            <strong>Sent {faucetGave(phase.r)}</strong>
            <span>
              To <span className="num">{shortAddr(phase.r.wallet, 6)}</span>. Next claim from {new Date(phase.r.nextClaimAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
            </span>
            <span className={s.sig}>
              <TxLink sig={phase.r.signature} n={8} />
            </span>
          </p>
        ) : null}
        {phase.kind === "fail" ? (
          <p className={`${s.status} ${s.warn}`} data-testid="faucet-error">
            <strong>{phase.v.title}</strong>
            <span>{phase.v.body}</span>
            {phase.v.signature ? (
              <span className={s.sig}>
                <TxLink sig={phase.v.signature} n={8} />
              </span>
            ) : null}
            {phase.v.retryAfterSecs !== undefined ? <span className="sr-only">Retry in {fmtWait(phase.v.retryAfterSecs)}.</span> : null}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Rendered on devnet builds only: a mainnet bundle carries none of this (the check is folded at build time). */
export const FaucetPanel = process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? () => null : FaucetPanelImpl;
