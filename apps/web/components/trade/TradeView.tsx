"use client";
import { useMemo, useState } from "react";
import { address } from "@solana/kit";
import {
  type BuyQuote,
  ERROR_MESSAGES,
  PARAMS_STALE_SECS,
  Side,
  UnwickedError,
  buyTx,
  maxCostWithSlippage,
  quoteBuy,
} from "@unwicked/sdk";
import { useSearchParams } from "next/navigation";
import { useSWRConfig } from "swr";
import { fpFromUsd, toMarket, toSeries } from "@/lib/adapt";
import { useAttestation } from "@/lib/attest";
import { chain } from "@/lib/chain";
import { BUY_SLIPPAGE_BPS } from "@/lib/config";
import { useCloses, useMark, useMarkets, useMarks, useNow, useSeriesList, useVault } from "@/lib/data";
import { fmtCents, fmtLev, fmtPct, fmtPrice, fmtUsd, fmtUtc, fpToNumber, parseUsd, utcHm, utcDow } from "@/lib/format";
import { byExpiry, horizonNote, horizonTitle } from "@/lib/horizon";
import type { KSeries } from "@/lib/keeper";
import { effectiveLeverage, offeredLeverages, ticketFigures } from "@/lib/ticket";
import { TxError, explainError, sendInstructions } from "@/lib/tx";
import { useSender } from "@/lib/wallet/WalletProvider";
import { Countdown, Row, Skeleton, ui } from "@/components/ui";
import { useToast } from "@/components/shell/Toasts";
import { Thread } from "@/components/thread/Thread";
import { MARKET_NAMES, MarketRail } from "./MarketRail";
import { TryLive } from "./TryLive";
import s from "./trade.module.css";

type SideName = "long" | "short";

function writeParams(p: Record<string, string>) {
  const u = new URL(window.location.href);
  for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
  window.history.replaceState(null, "", u);
}

const saleOpen = (k: KSeries, now: number) => k.status === "open" && now < k.expiryTs - k.saleCutoffSecs;

export function TradeView() {
  const params = useSearchParams();
  const [symbol, setSymbol] = useState(() => (params.get("market") ?? "BTC").toUpperCase());
  const [side, setSide] = useState<SideName>(() => (params.get("side") === "short" ? "short" : "long"));
  const [seriesPick, setSeriesPick] = useState<string | null>(null);
  const [leverage, setLeverage] = useState(10);
  const [marginText, setMarginText] = useState("100");

  const { data: markets, error: marketsErr } = useMarkets();
  const { data: seriesList, error: seriesErr } = useSeriesList();
  const keeperErr = (marketsErr ?? seriesErr) as Error | undefined;
  const { data: vault } = useVault();
  const symbols = useMemo(() => (markets ?? []).map((m) => m.symbol), [markets]);
  const { data: marks } = useMarks(symbols);
  const { data: mark } = useMark(symbol);
  const { data: closes } = useCloses(symbol);
  const now = useNow(5_000);

  const kMarket = markets?.find((m) => m.symbol === symbol);
  const horizons = useMemo(
    () => (seriesList ?? []).filter((x) => x.symbol === symbol && x.status === "open").sort(byExpiry),
    [seriesList, symbol],
  );
  const openHorizons = now === null ? horizons : horizons.filter((h) => saleOpen(h, now));
  const kSeries = horizons.find((h) => h.address === seriesPick && (now === null || saleOpen(h, now))) ?? openHorizons[0];

  const market = useMemo(() => (kMarket ? toMarket(kMarket) : undefined), [kMarket]);
  const series = useMemo(() => (kSeries ? toSeries(kSeries) : undefined), [kSeries]);
  const lev = market && series ? effectiveLeverage(leverage, series.kind, market.maxLev) : leverage;
  const marginUsdc = parseUsd(marginText);
  const markFp = mark ? fpFromUsd(mark.price) : undefined;
  const sideEnum = side === "long" ? Side.Long : Side.Short;

  const quote = useMemo((): { q?: BuyQuote; err?: unknown } => {
    if (!market || !series || markFp === undefined || now === null || marginUsdc === undefined) return {};
    if (marginUsdc <= 0n) return { err: new UnwickedError("BelowMinNotional") };
    try {
      return {
        q: quoteBuy({
          config: { paused: vault?.paused ?? false, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
          market,
          series,
          mark: markFp,
          now,
          side: sideEnum,
          leverage: lev,
          marginUsdc,
          strict: false,
        }),
      };
    } catch (e) {
      return { err: e };
    }
  }, [market, series, markFp, now, marginUsdc, sideEnum, lev, vault?.paused]);

  const selectMarket = (sym: string) => {
    setSymbol(sym);
    setSeriesPick(null);
    writeParams({ market: sym });
  };
  const selectSide = (sd: SideName) => {
    setSide(sd);
    writeParams({ side: sd });
  };

  const markNum = mark?.price;
  const change24 = closes && closes.length >= 25 && markNum !== undefined ? (markNum / closes[closes.length - 25]!.close - 1) * 100 : undefined;
  const levelLabel = quote.q ? `${side === "long" ? "Floor" : "Ceiling"} ${fmtPrice(quote.q.floorPrice, symbol)}` : undefined;

  return (
    <div className={s.layout}>
      <MarketRail markets={markets} marks={marks} selected={symbol} onSelect={selectMarket} />

      <div className={s.main}>
        {keeperErr && !(markets && seriesList) ? (
          <div className={`${ui.caution} ${s.keeperDown}`} role="alert" data-testid="keeper-error">
            <strong>Markets and horizons did not load.</strong>
            {keeperErr.message} The live price comes straight from Phoenix; quotes need the series list from the keeper.
          </div>
        ) : null}
        <section className={s.ticket} aria-labelledby="ticket-title">
          <header className={s.ticketHead}>
            <div className={s.ticketTitle}>
              <h1 id="ticket-title">
                {symbol}
                <span className={s.ticketName}>{MARKET_NAMES[symbol] ?? ""} · Phoenix perp mark</span>
              </h1>
            </div>
            <div className={s.ticketMark}>
              <span className="num" data-testid="ticket-mark">
                {markNum !== undefined ? fmtPrice(markNum, symbol) : <Skeleton w={9} />}
              </span>
              <span className={s.ticketChange}>{change24 !== undefined ? `${fmtPct(change24, 2, true)} 24 h` : " "}</span>
            </div>
          </header>

          <Thread
            key={symbol}
            closes={(closes ?? []).slice(0, -1).map((c) => c.close)}
            mark={markNum}
            level={quote.q ? fpToNumber(quote.q.floorPrice) : undefined}
            side={side}
            height={128}
            levelLabel={levelLabel}
            settleLabel={kSeries ? `${utcDow(kSeries.expiryTs)} ${utcHm(kSeries.expiryTs)}` : undefined}
            drawIn
            spanLabel="48 h ago"
            label={`${symbol} over the last 48 hours${levelLabel ? `, ${levelLabel.toLowerCase()} until the horizon` : ""}`}
          />

          <div className={s.ticketBody}>
            <div className={s.controls}>
              <fieldset className={s.group}>
                <legend className={ui.label}>Direction</legend>
                <div className={s.segmented} role="group" aria-label="Direction">
                  {(["long", "short"] as const).map((sd) => (
                    <button key={sd} type="button" aria-pressed={side === sd} onClick={() => selectSide(sd)} data-testid={`side-${sd}`}>
                      <span className={s.segGlyph} aria-hidden="true">
                        {sd === "long" ? "↑" : "↓"}
                      </span>
                      <span>
                        {sd === "long" ? "Long" : "Short"}
                        <span className={s.segSub}>{sd === "long" ? "floor below the mark" : "ceiling above the mark"}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </fieldset>

              <fieldset className={s.group}>
                <legend className={ui.label}>Horizon</legend>
                <div className={ui.chips} role="radiogroup" aria-label="Horizon">
                  {horizons.length === 0 ? (
                    <span className={ui.faint}>{seriesList ? "No series open on this market right now." : <Skeleton w={20} />}</span>
                  ) : (
                    horizons.map((h) => {
                      const open = now === null || saleOpen(h, now);
                      return (
                        <button
                          key={h.address}
                          type="button"
                          role="radio"
                          aria-checked={h.address === kSeries?.address}
                          className={ui.chip}
                          disabled={!open}
                          onClick={() => setSeriesPick(h.address)}
                          data-testid={`horizon-${h.kind}${h.label.startsWith("WKND") ? "-weekend" : ""}`}
                          title={open ? horizonNote(h) : "Sales on this series have closed"}
                        >
                          <span>{now === null ? <Skeleton w={10} /> : horizonTitle(h, now)}</span>
                          <span className={ui.chipSub}>{open ? <Countdown to={h.expiryTs} /> : "sales closed"}</span>
                        </button>
                      );
                    })
                  )}
                </div>
                {kSeries ? <p className={s.hint}>{horizonNote(kSeries)}</p> : null}
              </fieldset>

              <fieldset className={s.group}>
                <legend className={ui.label}>Leverage</legend>
                <div className={ui.chips} role="radiogroup" aria-label="Leverage">
                  {(market && series ? offeredLeverages(series.kind, market.maxLev) : [2, 3, 5, 10, 20].map((l) => ({ lev: l, offered: true }))).map(
                    ({ lev: l, offered }) => (
                      <button
                        key={l}
                        type="button"
                        role="radio"
                        aria-checked={l === lev}
                        className={`${ui.chip} ${ui.chipMono}`}
                        disabled={!offered}
                        onClick={() => setLeverage(l)}
                        data-testid={`lev-${l}`}
                        title={offered ? undefined : series && series.kind !== 0 ? "Weekly and event series stop at 10×" : `${symbol} offers up to ${market?.maxLev}×`}
                      >
                        {l}×
                      </button>
                    ),
                  )}
                </div>
                {series && market && series.kind !== 0 && market.maxLev > 10 ? (
                  <p className={s.hint}>Weekly and event series stop at 10×; {symbol} daily series go to {market.maxLev}×.</p>
                ) : null}
              </fieldset>

              <fieldset className={s.group}>
                <legend className={ui.label}>
                  <label htmlFor="margin">Margin</label>
                </legend>
                <div className={ui.field}>
                  <span className={ui.fieldAffix}>$</span>
                  <input
                    id="margin"
                    inputMode="decimal"
                    autoComplete="off"
                    value={marginText}
                    onChange={(e) => setMarginText(e.target.value)}
                    aria-describedby="margin-hint"
                    data-testid="margin-input"
                  />
                  <span className={ui.fieldAffixEnd}>USDC</span>
                </div>
                <p className={s.hint} id="margin-hint" data-testid="min-margin-hint">
                  {quote.q ? (
                    <>
                      Minimum here {fmtUsd(quote.q.minMarginUsdc, { mode: "ceil" })}.{" "}
                      {quote.q.opensNewSlot ? "This floor is new, and a new floor needs $25 of notional." : "This floor already exists, so $1 of notional is enough."}
                    </>
                  ) : (
                    "A new floor needs $25 of notional; adding to an existing floor needs $1."
                  )}
                </p>
              </fieldset>
            </div>

            <QuotePanel
              symbol={symbol}
              side={side}
              quote={quote}
              marginUsdc={marginUsdc}
              markFp={markFp}
              now={now}
              kSeries={kSeries}
              marketAddress={kMarket?.address}
              leverage={lev}
            />
          </div>
        </section>

        <TryLive symbol={symbol} side={side} leverage={lev} />
      </div>
    </div>
  );
}

function QuotePanel({
  symbol,
  side,
  quote,
  marginUsdc,
  markFp,
  now,
  kSeries,
  marketAddress,
  leverage,
}: {
  symbol: string;
  side: SideName;
  quote: { q?: BuyQuote; err?: unknown };
  marginUsdc: bigint | undefined;
  markFp: bigint | undefined;
  now: number | null;
  kSeries: KSeries | undefined;
  marketAddress: string | undefined;
  leverage: number;
}) {
  const sender = useSender();
  const toast = useToast();
  const { mutate } = useSWRConfig();
  const [attestedAt, setAttested] = useAttestation();
  const [busy, setBusy] = useState<null | "building" | "signing">(null);
  const q = quote.q;
  const fig = q && marginUsdc !== undefined ? ticketFigures(q, marginUsdc) : undefined;
  const levelWord = side === "long" ? "Floor" : "Ceiling";
  const errText = quote.err ? explainError(quote.err) : undefined;
  const below = q?.belowMinimum;

  const blocked = !q || below || !kSeries || !marketAddress;
  const cta = (() => {
    if (busy === "building") return "Checking the transaction…";
    if (busy === "signing") return "Approve in your wallet…";
    if (!sender) return "Connect a wallet to open";
    if (!q) return errText ? "Quote unavailable" : "Quoting…";
    if (below) return `Minimum margin ${fmtUsd(q.minMarginUsdc, { mode: "ceil" })}`;
    if (!attestedAt) return "Confirm eligibility to continue";
    return `Open protected ${side} · ${fig ? fmtCents(fig.maxLossCents) : ""}`;
  })();

  const open = async () => {
    if (!sender) {
      window.dispatchEvent(new Event("unwicked:connect"));
      return;
    }
    if (!q || !kSeries || !marketAddress || !fig) return;
    setBusy("building");
    try {
      const c = await chain();
      const ctx = await c.buyContext();
      if (ctx.paused) throw new TxError("Refused: Paused", ERROR_MESSAGES.Paused, "Paused");
      const sideEnum = side === "long" ? Side.Long : Side.Short;
      const seriesAddr = address(kSeries.address);
      const exists = await c.positionMintExists(seriesAddr, q.strikeIdx, sideEnum);
      const ixs = await buyTx({
        buyer: sender.address,
        market: address(marketAddress),
        series: seriesAddr,
        strikeIdx: q.strikeIdx,
        side: sideEnum,
        qty: q.qty,
        maxCostUsdc: maxCostWithSlippage(q.costUsdc, BUY_SLIPPAGE_BPS),
        usdcMint: ctx.usdcMint,
        phoenix: ctx.phoenix,
        positionMintExists: exists,
        quote: q,
      });
      setBusy("signing");
      const sig = await sendInstructions(sender, ixs);
      toast({
        kind: "ok",
        title: `Opened ${symbol} ${side === "long" ? "↑ long" : "↓ short"}`,
        body: `${levelWord} ${fmtPrice(q.floorPrice, symbol)}. Max loss ${fmtCents(fig.maxLossCents)}. ${now ? `Settles ${fmtUtc(kSeries.expiryTs)}.` : ""}`,
        signature: sig,
      });
      void mutate((k) => Array.isArray(k) && k[0] === "k" && typeof k[1] === "string" && (k[1].startsWith("/positions") || k[1] === "/series"));
    } catch (e) {
      const x = explainError(e);
      toast({ kind: "error", title: x.title, body: x.message, signature: e instanceof TxError ? e.signature : undefined });
    } finally {
      setBusy(null);
    }
  };

  const perPct = q && markFp !== undefined ? (q.qty * markFp) / 100_000_000_000_000n / 100n : undefined;

  return (
    <div
      className={s.quote}
      data-testid="quote"
      data-symbol={symbol}
      data-series={kSeries?.address ?? ""}
      data-side={side}
      data-leverage={leverage}
      data-mark={markFp?.toString() ?? ""}
      data-now={now ?? ""}
      data-margin={marginUsdc?.toString() ?? ""}
      data-cost={q?.costUsdc.toString() ?? ""}
    >
      {errText ? (
        <div className={ui.caution} role="alert" data-testid="quote-error">
          <strong>{errText.title.replace(/^Refused: /, "Not available: ")}</strong>
          {errText.message}
        </div>
      ) : null}

      <dl className={ui.rows}>
        <Row label={levelWord} testId="row-floor" note={q && markFp ? `${fmtPct((fpToNumber(q.floorPrice) / fpToNumber(markFp) - 1) * 100, 1, true)} from the mark` : undefined}>
          {q ? fmtPrice(q.floorPrice, symbol) : <Skeleton w={8} />}
        </Row>
        <Row label="Liquidation price" testId="row-liquidation">
          <span aria-label="Liquidation price: none">none</span>
        </Row>
        <Row label="Effective leverage" testId="row-leverage" note={q ? `${fmtUsd(q.notionalUsdc)} notional` : undefined}>
          {q ? fmtLev(q.effLeverage) : <Skeleton w={5} />}
        </Row>
        <Row label="Protection fee" testId="row-fee" note={fig ? `${fmtPct(fig.feePct, 1)} of margin` : undefined}>
          <span data-testid="fee-value">{fig ? fmtCents(fig.feeCents) : <Skeleton w={6} />}</span>
        </Row>
      </dl>
      <p className={s.feeLine}>This fee is what the market charges for the chance your position would have been liquidated.</p>
      <dl className={ui.rows}>
        <Row
          label="Max loss"
          strong
          testId="row-max-loss"
          note={fig ? `margin ${fmtCents(fig.marginCents)} + fee ${fmtCents(fig.feeCents)}` : undefined}
        >
          <span data-testid="max-loss-value">{fig ? fmtCents(fig.maxLossCents) : <Skeleton w={7} />}</span>
        </Row>
        <Row label="Settles" testId="row-settles" note={kSeries ? <Countdown to={kSeries.expiryTs} /> : undefined}>
          {kSeries ? fmtUtc(kSeries.expiryTs) : <Skeleton w={14} />}
        </Row>
      </dl>
      {q && fig && perPct !== undefined ? (
        <p className={s.payoff}>
          Nothing closes this position early. At settlement, each 1% {symbol} ends {side === "long" ? "above" : "below"} the{" "}
          {levelWord.toLowerCase()} adds {fmtUsd(perPct)}; {side === "long" ? "at or below" : "at or above"} it you lose {fmtCents(fig.maxLossCents)} and nothing more.
        </p>
      ) : null}

      <div className={s.attest}>
        {attestedAt ? (
          <p className={ui.faint} data-testid="attested">
            Eligibility confirmed on this device.{" "}
            <button type="button" className={ui.link} onClick={() => setAttested(false)}>
              Undo
            </button>
          </p>
        ) : (
          <label className={s.check}>
            <input type="checkbox" checked={false} onChange={(e) => setAttested(e.target.checked)} data-testid="attest-checkbox" />
            <span>I am not a person or company in the United States, Canada or the United Kingdom, and I am not acting for one.</span>
          </label>
        )}
      </div>

      <button
        type="button"
        className={`${ui.btn} ${ui.primary} ${ui.block}`}
        disabled={!!busy || (!!sender && (blocked || !attestedAt))}
        onClick={open}
        data-testid="sign-button"
      >
        {cta}
      </button>
    </div>
  );
}
