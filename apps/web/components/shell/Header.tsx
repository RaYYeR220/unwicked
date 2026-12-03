"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CLUSTER_LABEL, FIXTURE } from "@/lib/config";
import { useHealth } from "@/lib/data";
import { WalletButton } from "./WalletButton";
import s from "./shell.module.css";

const NAV = [
  { href: "/trade", label: "Trade" },
  { href: "/positions", label: "Positions" },
  { href: "/vault", label: "Vault" },
  { href: "/proof", label: "Proof" },
];

/** The brand mark: a wick that dips toward a floor and does not break it. */
function Mark() {
  return (
    <svg width="22" height="14" viewBox="0 0 22 14" aria-hidden="true" className={s.brandMark}>
      <path d="M1 5.5 L6 3 L9.5 9.6 L13 2.2 L21 4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M1 11.5 H21" stroke="var(--accent)" strokeWidth="1.4" />
    </svg>
  );
}

function StatusPill() {
  const { data, error } = useHealth();
  if (FIXTURE) {
    return (
      <span className={s.pill} data-testid="status-pill" title="Prices, positions and signatures are simulated">
        <span className={`${s.dot} ${s.dotPreview}`} aria-hidden="true" />
        Preview data
      </span>
    );
  }
  const age = data?.snapshotAgeMs;
  const isKeeper = !!data && Array.isArray(data.jobs);
  const down = !!error || (!!data && !isKeeper);
  const live = isKeeper && !!data.ok && age !== null && age !== undefined && age < 90_000;
  const label = down ? "keeper offline" : !data ? "connecting" : live ? "live" : "stale";
  return (
    <span className={s.pill} data-testid="status-pill" title={age != null ? `Chain view ${Math.round(age / 1000)} s old` : undefined}>
      <span className={`${s.dot} ${live ? s.dotLive : down ? s.dotDown : ""}`} aria-hidden="true" />
      {CLUSTER_LABEL} · {label}
    </span>
  );
}

export function Header() {
  const path = usePathname();
  return (
    <header className={s.header}>
      <div className={s.headerInner}>
        <Link href="/trade" className={s.brand}>
          <Mark />
          <span>Unwicked</span>
        </Link>
        <nav className={s.nav} aria-label="Main">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={s.navLink} aria-current={path.startsWith(n.href) ? "page" : undefined}>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className={s.headerEnd}>
          <StatusPill />
          <WalletButton />
        </div>
      </div>
    </header>
  );
}

export function PreviewBanner() {
  if (!FIXTURE) return null;
  return (
    <div className={s.banner} role="note" data-testid="preview-banner">
      Preview data. Prices follow a recorded Phoenix snapshot; positions, fills and signatures are simulated and nothing is sent to the network.
    </div>
  );
}
