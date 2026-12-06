"use client";
import type { ReactNode } from "react";
import { FIXTURE } from "@/lib/config";
import { addressUrl, explorerName, txUrl } from "@/lib/explorer";
import { fmtCountdown, shortAddr } from "@/lib/format";
import { useNow } from "@/lib/data";
import { HEDGE_PROOF_FILES, repoFile } from "@/lib/site";
import s from "./ui.module.css";

export const ui = s;

export function Row({ label, children, note, strong, testId }: { label: ReactNode; children: ReactNode; note?: ReactNode; strong?: boolean; testId?: string }) {
  return (
    <div className={`${s.row} ${strong ? s.rowStrong : ""}`} data-testid={testId}>
      <dt>{label}</dt>
      <dd>
        {children}
        {note ? <span className={s.rowNote}>{note}</span> : null}
      </dd>
    </div>
  );
}

export function Skeleton({ w = 6 }: { w?: number }) {
  return <span className={s.skeleton} style={{ width: `${w}ch` }} aria-hidden="true" />;
}

/** A transaction signature with its explorer link. In preview mode the signature is simulated. */
export function TxLink({ sig, label, n = 6 }: { sig: string; label?: string; n?: number }) {
  return (
    <a
      className={s.mono}
      href={txUrl(sig)}
      target="_blank"
      rel="noreferrer"
      title={FIXTURE ? "Preview signature: not on chain" : `View on ${explorerName}`}
    >
      {label ?? shortAddr(sig, n)}
    </a>
  );
}

export function AddrLink({ addr, n = 4, full }: { addr: string; n?: number; full?: boolean }) {
  return (
    <a className={s.mono} href={addressUrl(addr)} target="_blank" rel="noreferrer" title={`View on ${explorerName}`}>
      {full ? addr : shortAddr(addr, n)}
    </a>
  );
}

/** "in 2h 41m 05s", ticking. Renders nothing until mounted. */
export function Countdown({ to, prefix = "in ", done = "now" }: { to: number; prefix?: string; done?: string }) {
  const now = useNow(1_000);
  if (now === null) return <Skeleton w={9} />;
  const left = to - now;
  return <span className={s.mono}>{left > 0 ? `${prefix}${fmtCountdown(left)}` : done}</span>;
}

export function SectionHead({ title, note, id }: { title: string; note?: ReactNode; id?: string }) {
  return (
    <header className={s.sectionHead}>
      <h2 id={id}>{title}</h2>
      {note ? <p>{note}</p> : null}
    </header>
  );
}

/** ↑ long / ↓ short, with the side of the protection. */
export function SideMark({ side, withWord = true }: { side: "long" | "short"; withWord?: boolean }) {
  return (
    <span>
      <span aria-hidden="true">{side === "long" ? "↑" : "↓"}</span>
      {withWord ? ` ${side === "long" ? "Long" : "Short"}` : <span className="sr-only">{side}</span>}
    </span>
  );
}

/**
 * Devnet: the vault holds no Phoenix perp, so the hedge surfaces say so and point at the proof of the hedge
 * that does exist: the program's LiteSVM tests, linked in the source repository (named when no repository URL is set).
 */
function NotHedgedImpl({ testId = "not-hedged" }: { testId?: string }) {
  return (
    <p className={s.notHedged} data-testid={testId}>
      <strong>Not hedged on devnet.</strong> The vault holds no Phoenix position here. The hedge itself is proven by the program&apos;s tests against the real Phoenix
      binaries:{" "}
      {HEDGE_PROOF_FILES.map((path, i) => {
        const href = repoFile(path);
        const name = path.split("/").pop()!;
        return (
          <span key={path}>
            {i > 0 ? " and " : ""}
            {href ? (
              <a href={href} target="_blank" rel="noreferrer" data-testid="hedge-proof-link">
                {name}
              </a>
            ) : (
              <span className={s.mono} title={path}>
                {path}
              </span>
            )}
          </span>
        );
      })}
      .
    </p>
  );
}

/** Devnet builds only (the check is folded at build time, so a mainnet bundle carries none of this). */
export const NotHedged = process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? (_: { testId?: string }) => null : NotHedgedImpl;
