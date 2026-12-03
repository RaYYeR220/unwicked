"use client";
import type { KMarket } from "@/lib/keeper";
import type { Mark } from "@/lib/phoenix";
import { fmtPrice } from "@/lib/format";
import { Skeleton } from "@/components/ui";
import s from "./trade.module.css";

const CLASSES: { id: string; label: string }[] = [
  { id: "crypto", label: "Crypto" },
  { id: "equities", label: "Equities" },
  { id: "commodities", label: "Commodities" },
  { id: "fx", label: "FX" },
];

export const MARKET_NAMES: Record<string, string> = {
  BTC: "Bitcoin",
  ETH: "Ether",
  SOL: "Solana",
  NVDA: "Nvidia",
  TSLA: "Tesla",
  SPY: "S&P 500 ETF",
  QQQ: "Nasdaq 100 ETF",
  GOLD: "Gold",
  WTIOIL: "WTI crude oil",
  EURUSD: "Euro / US dollar",
};

export function MarketRail({
  markets,
  marks,
  selected,
  onSelect,
}: {
  markets: KMarket[] | undefined;
  marks: Record<string, Mark> | undefined;
  selected: string;
  onSelect: (symbol: string) => void;
}) {
  return (
    <nav className={s.rail} aria-label="Markets">
      {CLASSES.map((c) => {
        const list = (markets ?? []).filter((m) => (m.assetClass ?? "crypto") === c.id);
        if (markets && list.length === 0) return null;
        return (
          <section key={c.id} className={s.railGroup}>
            <h2 className={s.railHead}>{c.label}</h2>
            <ul>
              {(markets ? list : [undefined, undefined, undefined]).map((m, i) =>
                m ? (
                  <li key={m.symbol}>
                    <button
                      type="button"
                      className={s.railRow}
                      aria-pressed={m.symbol === selected}
                      onClick={() => onSelect(m.symbol)}
                      data-testid={`market-${m.symbol}`}
                    >
                      <span className={s.railSym}>
                        {m.symbol}
                        <span className={s.railName}>{MARKET_NAMES[m.symbol] ?? ""}</span>
                      </span>
                      <span className={s.railMark}>{marks?.[m.symbol] ? fmtPrice(marks[m.symbol]!.price, m.symbol) : <Skeleton w={7} />}</span>
                      <span className={s.railLev}>{m.maxLev}×</span>
                    </button>
                  </li>
                ) : (
                  <li key={i} className={s.railRow} aria-hidden="true">
                    <Skeleton w={5} />
                  </li>
                ),
              )}
            </ul>
          </section>
        );
      })}
    </nav>
  );
}
