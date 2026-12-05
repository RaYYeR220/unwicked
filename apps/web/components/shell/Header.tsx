"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { FIXTURE } from "@/lib/config";
import { useHealth } from "@/lib/data";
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

export function PreviewBanner() {
  if (!FIXTURE) return null;
  return (
    <div className={s.banner} role="note" data-testid="preview-banner">
      Preview data. Prices follow a recorded Phoenix snapshot; positions, fills and signatures are simulated and nothing is sent to the network.
    </div>
  );
}
