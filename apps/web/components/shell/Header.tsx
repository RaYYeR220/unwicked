"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { FIXTURE } from "@/lib/config";
import { useConfig, useHealth, useMarkWindow } from "@/lib/data";
import { SITE } from "@/lib/site";
import { BrandMark } from "./BrandMark";
import { WalletButton } from "./WalletButton";
import s from "./shell.module.css";

const NAV = [
  { href: "/trade", label: "Trade" },
  { href: "/positions", label: "Positions" },
  { href: "/vault", label: "Vault" },
  { href: "/proof", label: "Proof" },
];

function StatusPill() {
  const { data, error } = useHealth();
  const { data: markWindow } = useMarkWindow();
  if (FIXTURE) {
    return (
      <span className={s.pill} data-testid="status-pill" title="Prices, positions and signatures are simulated">
        <span className={`${s.dot} ${s.dotPreview}`} aria-hidden="true" />
        {SITE.networkLabel} · preview data
      </span>
    );
  }
  const age = data?.snapshotAgeMs;
  const isKeeper = !!data && Array.isArray(data.jobs);
  const down = !!error || (!!data && !isKeeper);
  const live = isKeeper && !!data.ok && age !== null && age !== undefined && age < 90_000;
  // devnet: the program refuses sales on a mark older than its window, so say so when any market's mirror is
  const marksStale = markWindow !== undefined && !!data?.relay?.markets.some((m) => Number(m.mirrorAgeDevnetSlots ?? 0) > markWindow);
  const label = down ? "keeper offline" : !data ? "connecting" : marksStale ? "marks stale" : live ? "live" : "stale";
  return (
    <span className={s.pill} data-testid="status-pill" title={age != null ? `Chain view ${Math.round(age / 1000)} s old` : undefined}>
      <span className={`${s.dot} ${live && !marksStale ? s.dotLive : down ? s.dotDown : ""}`} aria-hidden="true" />
      {SITE.networkLabel} · {label}
    </span>
  );
}

export function Header() {
  const path = usePathname();
  return (
    <header className={s.header}>
      <div className={s.headerInner}>
        <Link href="/" className={s.brand}>
          <BrandMark className={s.brandMark} />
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

/**
 * The quiet persistent line under the header: which network this is and what the money is. It also says so, loudly,
 * if the keeper this build talks to is on another network (a devnet site must never sit on a mainnet keeper).
 */
export function NetworkLine() {
  const { data: config } = useConfig();
  // either way round: a devnet site on a mainnet keeper, or a mainnet site on a devnet one
  const mismatch = config?.network !== undefined && config.network !== SITE.network;
  return (
    <>
      {SITE.appLine ? (
        <p className={s.netLine} data-testid="network-line">
          {SITE.appLine}
        </p>
      ) : null}
      {mismatch ? (
        <p className={s.netMismatch} role="alert" data-testid="network-mismatch">
          This site is built for {SITE.network}, but its keeper reports {config?.network}. Do not sign anything until that is fixed.
        </p>
      ) : null}
    </>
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
