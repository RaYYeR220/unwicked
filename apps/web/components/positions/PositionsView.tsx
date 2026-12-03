"use client";
import { useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { type Address, address, isAddress } from "@solana/kit";
import { useSelectedWalletAccount } from "@solana/react";
import type { Market } from "@unwicked/sdk";
import { toMarket } from "@/lib/adapt";
import { loadBook } from "@/lib/book";
import { useChain, useClosesMany, useMarkets, useMarks, usePositions, useSeriesList, useVault } from "@/lib/data";
import { shortAddr } from "@/lib/format";
import { Skeleton, ui } from "@/components/ui";
import { PositionCard } from "./PositionCard";
import s from "./positions.module.css";

export function PositionsView() {
  const params = useSearchParams();
  const router = useRouter();
  const [account] = useSelectedWalletAccount();
  const viewParam = params.get("owner");
  const owner: Address | undefined = viewParam && isAddress(viewParam) ? address(viewParam) : account ? (account.address as Address) : undefined;
  const readOnly = !!viewParam && viewParam !== account?.address;

  const { data: kps, error: kErr } = usePositions(owner);
  const { data: markets } = useMarkets();
  const { data: seriesList } = useSeriesList();
  const { data: vault } = useVault();
  const kpsKey = (kps ?? []).map((p) => `${p.series}:${p.strikeIdx}:${p.side}:${p.qty}`).join("|");
  const { data: book, error: bookErr } = useChain(owner && kps ? ["book", owner, kpsKey] : null, (c) => loadBook(c, owner!, kps!), 20_000);

  const marketByAddr = useMemo(() => {
    const m = new Map<string, { symbol: string; market: Market; address: string }>();
    for (const k of markets ?? []) m.set(k.address, { symbol: k.symbol, market: toMarket(k), address: k.address });
    return m;
  }, [markets]);
  const symbols = useMemo(() => {
    const out = new Set<string>();
    for (const b of book ?? []) {
      const sym = b.seriesState ? marketByAddr.get(b.seriesState.market)?.symbol : undefined;
      if (sym) out.add(sym);
    }
    return [...out].sort();
  }, [book, marketByAddr]);
  const { data: marks } = useMarks(symbols, 5_000);
  const { data: closes } = useClosesMany(symbols);

  const sorted = useMemo(
    () => [...(book ?? [])].sort((a, b) => Number((a.seriesState?.expiryTs ?? 0n) - (b.seriesState?.expiryTs ?? 0n))),
    [book],
  );

  return (
    <div className={s.page}>
      <header className={s.head}>
        <div>
          <h1>Positions</h1>
          <p className={ui.muted}>
            {owner ? (
              <>
                {readOnly ? "Viewing " : "Wallet "}
                <span className="num">{shortAddr(owner, 6)}</span>
                {readOnly ? " (read only)" : ""}. Values are what the vault pays to buy each position back right now.
              </>
            ) : (
              "Every position has a fixed floor or ceiling and settles at its horizon. Nothing closes it early."
            )}
          </p>
        </div>
        <LookupForm onLookup={(a) => router.replace(`/positions?owner=${a}`)} />
      </header>

      {!owner ? (
        <div className={s.empty}>
          <p>Connect a wallet to see its positions, or look up any address.</p>
          <button type="button" className={`${ui.btn} ${ui.primary}`} onClick={() => window.dispatchEvent(new Event("unwicked:connect"))}>
            Connect wallet
          </button>
        </div>
      ) : kErr || bookErr ? (
        <div className={ui.caution} role="alert">
          <strong>Positions did not load.</strong>
          {(kErr as Error)?.message ?? (bookErr as Error)?.message}
        </div>
      ) : !book ? (
        <div className={s.grid} aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className={s.card}>
              <Skeleton w={12} />
              <div style={{ height: 64 }} />
              <Skeleton w={30} />
            </div>
          ))}
        </div>
      ) : sorted.length === 0 ? (
        <div className={s.empty}>
          <p>No open positions{readOnly ? " at this address" : ""}.</p>
          <a className={`${ui.btn} ${ui.primary}`} href="/trade">
            Open a protected position
          </a>
        </div>
      ) : (
        <div className={s.grid} data-testid="positions-list">
          {sorted.map((b) => {
            const m = b.seriesState ? marketByAddr.get(b.seriesState.market) : undefined;
            return (
              <PositionCard
                key={b.key}
                entry={b}
                symbol={m?.symbol}
                market={m?.market}
                marketAddress={m?.address}
                mark={m ? marks?.[m.symbol]?.price : undefined}
                closes={m ? closes?.[m.symbol] : undefined}
                seriesList={seriesList}
                readOnly={readOnly}
                paused={vault?.paused ?? false}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function LookupForm({ onLookup }: { onLookup: (a: string) => void }) {
  const [v, setV] = useState("");
  const valid = isAddress(v.trim());
  return (
    <form
      className={s.lookup}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onLookup(v.trim());
      }}
    >
      <label htmlFor="lookup" className="sr-only">
        Look up an address
      </label>
      <input id="lookup" placeholder="Look up any address" value={v} onChange={(e) => setV(e.target.value)} spellCheck={false} autoComplete="off" />
      <button type="submit" className={`${ui.btn} ${ui.small}`} disabled={!valid}>
        View
      </button>
    </form>
  );
}
