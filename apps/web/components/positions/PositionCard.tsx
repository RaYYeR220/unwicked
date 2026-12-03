"use client";
import { useMemo, useState } from "react";
import { address } from "@solana/kit";
import {
  type BuyQuote,
  type CloseQuote,
  type Market,
  PARAMS_STALE_SECS,
  Side,
  closeTx,
  maxCostWithSlippage,
  minProceedsWithSlippage,
  quoteBuy,
  quoteClose,
  quoteRedeem,
  redeemTx,
  rollTx,
  seriesLabel,
  settlementState,
  strikeAt,
} from "@unwicked/sdk";
import { useSWRConfig } from "swr";
import { fpFromUsd, toSeries } from "@/lib/adapt";
import type { BookEntry } from "@/lib/book";
import { chain } from "@/lib/chain";
import { useAttestation } from "@/lib/attest";
import { CLOSE_SLIPPAGE_BPS, ROLL_SLIPPAGE_BPS } from "@/lib/config";
import { useNow } from "@/lib/data";
import { fmtCents, fmtPct, fmtPrice, fmtQty, fmtUsd, fmtUtc, fpToNumber, toCents, utcHm } from "@/lib/format";
import { horizonTitle } from "@/lib/horizon";
import { fetchMark } from "@/lib/phoenix";
import type { KSeries } from "@/lib/keeper";
import { effectiveLeverage, offeredLeverages, ticketFigures } from "@/lib/ticket";
import { TxError, explainError, sendInstructions } from "@/lib/tx";
import { useSender } from "@/lib/wallet/WalletProvider";
import { Countdown, Row, Skeleton, TxLink, ui } from "@/components/ui";
import { Attestation } from "@/components/ui/Attestation";
import { useToast } from "@/components/shell/Toasts";
import { Thread } from "@/components/thread/Thread";
import s from "./positions.module.css";

const KIND_NAMES = ["daily", "weekly", "event"] as const;

/** Largest slippage allowance (<= max) whose cost ceiling stays within what the person saw. */
function buyBpsWithin(cost: bigint, shownCeiling: bigint, max: number): number {
  for (let b = max; b >= 0; b--) if (maxCostWithSlippage(cost, b) <= shownCeiling) return b;
  return 0;
}
/** Largest slippage allowance (<= max) whose proceeds floor stays at or above what the person saw. */
function closeBpsWithin(proceeds: bigint, shownFloor: bigint, max: number): number {
  for (let b = max; b >= 0; b--) if (minProceedsWithSlippage(proceeds, b) >= shownFloor) return b;
  return 0;
}

const moved = (detail: string) => new TxError("The price moved", `${detail} Check the new figures and try again.`);

export function PositionCard({
  entry,
  symbol,
  market,
  marketAddress,
  mark,
  closes,
  seriesList,
  readOnly,
  paused,
}: {
  entry: BookEntry;
  symbol: string | undefined;
  market: Market | undefined;
  marketAddress: string | undefined;
  mark: number | undefined;
  closes: number[] | undefined;
  seriesList: KSeries[] | undefined;
  readOnly: boolean;
  paused: boolean;
}) {
  const now = useNow(5_000);
  const [attestedAt] = useAttestation();
  const sender = useSender();
  const toast = useToast();
  const { mutate } = useSWRConfig();
  const [panel, setPanel] = useState<null | "close" | "roll">(null);
  const [busy, setBusy] = useState(false);

  const series = entry.seriesState;
  const side = entry.side === Side.Long ? "long" : "short";
  const levelWord = side === "long" ? "Floor" : "Ceiling";
  const sym = symbol ?? "…";
  const strike = series ? strikeAt(series.refPrice, entry.strikeIdx, series.spacingBps) : undefined;
  const state = series && now !== null ? settlementState(series, now) : undefined;
  const markFp = mark !== undefined ? fpFromUsd(mark) : undefined;
  const horizon = series
    ? { kind: KIND_NAMES[series.kind] ?? "daily", label: seriesLabel(series), expiryTs: Number(series.expiryTs), eventTs: Number(series.eventTs) }
    : undefined;

  const value = useMemo((): { close?: CloseQuote; payout?: bigint; err?: unknown } => {
    if (!series || !state) return {};
    try {
      if (state.kind === "settled") {
        return { payout: quoteRedeem({ series, strikeIdx: entry.strikeIdx, side: entry.side, qty: entry.qty }).payoutUsdc };
      }
      if (state.kind === "open" && market && markFp !== undefined && now !== null) {
        return {
          close: quoteClose({
            config: { paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
            market,
            series,
            mark: markFp,
            now,
            strikeIdx: entry.strikeIdx,
            side: entry.side,
            qty: entry.qty,
          }),
        };
      }
    } catch (e) {
      return { err: e };
    }
    return {};
  }, [series, state, market, markFp, now, entry.strikeIdx, entry.side, entry.qty]);

  const valueUsdc = value.close?.proceedsUsdc ?? value.payout;
  const paid = entry.fill?.costUsdc;
  const pnl = valueUsdc !== undefined && paid !== undefined ? valueUsdc - paid : undefined;
  const canAct = !readOnly && !!sender && !busy;

  /** Close quote on a fresh Phoenix mark and clock, right before a transaction is built. */
  const freshClose = async () => {
    if (!series || !market) throw new TxError("Quote unavailable", "Refresh the page and try again.");
    const m = fpFromUsd((await fetchMark(sym)).price);
    const t = Math.floor(Date.now() / 1000);
    const close = quoteClose({
      config: { paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
      market,
      series,
      mark: m,
      now: t,
      strikeIdx: entry.strikeIdx,
      side: entry.side,
      qty: entry.qty,
    });
    return { mark: m, now: t, close };
  };

  const refresh = () =>
    mutate((k) => Array.isArray(k) && ((k[0] === "k" && typeof k[1] === "string" && k[1].startsWith("/positions")) || (k[0] === "chain" && k[1] === "book")));

  const run = async (what: string, build: () => Promise<Parameters<typeof sendInstructions>[1]>) => {
    if (!sender) return;
    setBusy(true);
    try {
      const sig = await sendInstructions(sender, await build());
      toast({ kind: "ok", title: what, signature: sig });
      setPanel(null);
      void refresh();
    } catch (e) {
      const x = explainError(e);
      toast({ kind: "error", title: x.title, body: x.message, signature: e instanceof TxError ? e.signature : undefined });
    } finally {
      setBusy(false);
    }
  };

  const doClose = () =>
    run(`Closed ${sym} ${side === "long" ? "↑" : "↓"}`, async () => {
      if (!value.close || !marketAddress) throw new TxError("Quote unavailable", "Refresh the page and try again.");
      const shownFloor = minProceedsWithSlippage(value.close.proceedsUsdc, CLOSE_SLIPPAGE_BPS);
      const { close } = await freshClose();
      if (close.proceedsUsdc < shownFloor) throw moved(`The vault now pays ${fmtUsd(close.proceedsUsdc)}, below the ${fmtUsd(shownFloor)} you saw.`);
      const freshFloor = minProceedsWithSlippage(close.proceedsUsdc, CLOSE_SLIPPAGE_BPS);
      const c = await chain();
      const ctx = await c.buyContext();
      return closeTx({
        holder: sender!.address,
        market: address(marketAddress),
        series: entry.series,
        strikeIdx: entry.strikeIdx,
        side: entry.side,
        qty: entry.qty,
        minProceedsUsdc: freshFloor > shownFloor ? freshFloor : shownFloor,
        usdcMint: ctx.usdcMint,
        phoenix: ctx.phoenix,
      });
    });

  const doRedeem = () =>
    run(`Redeemed ${sym} ${side === "long" ? "↑" : "↓"} for ${value.payout !== undefined ? fmtUsd(value.payout) : ""}`, async () => {
      const c = await chain();
      const ctx = await c.buyContext();
      return redeemTx({ holder: sender!.address, series: entry.series, strikeIdx: entry.strikeIdx, side: entry.side, qty: entry.qty, usdcMint: ctx.usdcMint });
    });

  const status =
    state?.kind === "settled" ? "Settled" : state?.kind === "settling" ? "Settling" : state?.kind === "open" ? "Open" : undefined;

  return (
    <article className={s.card} data-testid="position-card" aria-label={`${sym} ${side} position`}>
      <header className={s.cardHead}>
        <h2>
          {sym} <span aria-hidden="true">{side === "long" ? "↑" : "↓"}</span> {side === "long" ? "Long" : "Short"}
        </h2>
        <div className={s.cardTags}>
          {horizon && now !== null ? <span className={ui.tag}>{horizonTitle(horizon, now)}</span> : null}
          {status ? <span className={`${ui.tag} ${status === "Open" ? "" : s.tagStrong}`}>{status}</span> : null}
        </div>
      </header>

      {closes && strike !== undefined ? (
        <Thread
          closes={closes.slice(0, -1)}
          mark={mark}
          level={fpToNumber(strike)}
          side={side}
          height={72}
          levelSinceHours={entry.fill && now !== null ? Math.max(0, (now - entry.fill.openedAt) / 3_600) : undefined}
          levelLabel={`${levelWord} ${fmtPrice(strike, sym)}`}
          settleLabel={horizon ? utcHm(horizon.expiryTs) : undefined}
          settlePrice={state?.kind === "settled" ? fpToNumber(state.settlePrice) : undefined}
          spanLabel="48 h ago"
          label={`${sym} over 48 hours with the ${levelWord.toLowerCase()} at ${fmtPrice(strike, sym)}`}
        />
      ) : (
        <div className={s.threadSlot} />
      )}

      <dl className={ui.rows}>
        <Row label={levelWord}>{strike !== undefined ? fmtPrice(strike, sym) : <Skeleton w={8} />}</Row>
        <Row label="Size" note={markFp !== undefined ? `${fmtUsd((entry.qty * markFp) / 100_000_000_000_000n)} at the mark` : undefined}>
          {fmtQty(entry.qty)} {sym}
        </Row>
        <Row label="Paid" note={entry.fill?.signature ? <TxLink sig={entry.fill.signature} label="first fill" /> : undefined}>
          {paid !== undefined ? fmtUsd(paid, { mode: "ceil" }) : "not indexed"}
        </Row>
        <Row
          label={state?.kind === "settled" ? "Pays out" : "Value now"}
          testId="position-value"
          note={state?.kind === "open" ? "what the vault pays to close" : undefined}
        >
          {valueUsdc !== undefined ? fmtUsd(valueUsdc) : state?.kind === "settling" ? "at settlement" : <Skeleton w={7} />}
        </Row>
        <Row label="PnL" testId="position-pnl" note={pnl !== undefined && paid ? fmtPct((Number(pnl) / Number(paid)) * 100, 1, true) : undefined}>
          {pnl !== undefined ? fmtCents(toCents(pnl), { sign: true }) : "—"}
        </Row>
        <Row
          label={state?.kind === "settled" ? "Settled" : "Settles"}
          testId="position-settles"
          note={
            state?.kind === "open" ? (
              <Countdown to={state.secsToExpiry + (now ?? 0)} />
            ) : state?.kind === "settling" ? (
              `sampling the mark, ${state.sampleCount}/3 · final ${utcHm(state.finalizeAt)} UTC`
            ) : state?.kind === "settled" ? (
              `at ${fmtPrice(state.settlePrice, sym)}`
            ) : undefined
          }
        >
          {horizon ? fmtUtc(horizon.expiryTs) : <Skeleton w={14} />}
        </Row>
      </dl>

      {value.err ? <p className={s.note}>{explainError(value.err).message}</p> : null}

      {readOnly ? null : (
        <footer className={s.actions}>
          {state?.kind === "open" ? (
            <>
              <button
                type="button"
                className={ui.btn}
                onClick={() => setPanel(panel === "close" ? null : "close")}
                aria-expanded={panel === "close"}
                data-testid="close-button"
              >
                Close
              </button>
              <button
                type="button"
                className={ui.btn}
                onClick={() => setPanel(panel === "roll" ? null : "roll")}
                aria-expanded={panel === "roll"}
                data-testid="roll-button"
              >
                Roll
              </button>
            </>
          ) : state?.kind === "settled" ? (
            <button
              type="button"
              className={`${ui.btn} ${ui.primary}`}
              disabled={!canAct || value.payout === undefined || value.payout === 0n}
              onClick={doRedeem}
              data-testid="redeem-button"
            >
              {value.payout === 0n ? "Settled at or past the " + levelWord.toLowerCase() + ": nothing to redeem" : `Redeem ${value.payout !== undefined ? fmtUsd(value.payout) : ""}`}
            </button>
          ) : state?.kind === "settling" ? (
            <p className={s.note}>Closing and rolling stop at the horizon. Redeem opens once the series settles.</p>
          ) : null}
          {!sender && state?.kind !== "settling" ? <p className={s.note}>Connect this wallet to act on the position.</p> : null}
        </footer>
      )}

      {panel === "close" && value.close ? (
        <div className={s.panel} data-testid="close-panel">
          <p>
            Sell the whole position back to the vault for <span className="num">{fmtUsd(value.close.proceedsUsdc)}</span>. You receive at least{" "}
            <span className="num">{fmtUsd(minProceedsWithSlippage(value.close.proceedsUsdc, CLOSE_SLIPPAGE_BPS))}</span> if the mark moves while you sign.
          </p>
          <div className={s.panelActions}>
            <button type="button" className={`${ui.btn} ${ui.primary}`} disabled={!canAct} onClick={doClose} data-testid="confirm-close">
              {busy ? "Approve in your wallet…" : `Close for ${fmtUsd(value.close.proceedsUsdc)}`}
            </button>
            <button type="button" className={ui.link} onClick={() => setPanel(null)}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}

      {panel === "roll" && series && market && marketAddress && value.close ? (
        <RollPanel
          entry={entry}
          symbol={sym}
          side={side}
          market={market}
          marketAddress={marketAddress}
          markFp={markFp}
          closeQuote={value.close}
          seriesList={seriesList}
          busy={busy}
          canAct={canAct}
          paused={paused}
          attested={!!attestedAt}
          onRoll={(target, shownBuy, margin, lev) =>
            run(`Rolled ${sym} ${side === "long" ? "↑" : "↓"} to ${horizonTitle(target, now ?? 0)}`, async () => {
              if (!attestedAt) throw new TxError("Eligibility not confirmed", "Tick the eligibility box in the roll panel before opening the new position.");
              if (!value.close) throw new TxError("Quote unavailable", "Refresh the page and try again.");
              // re-quote both legs on the freshest mark; neither may sign past what the panel showed
              const f = await freshClose();
              const buy = quoteBuy({
                config: { paused, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
                market: market,
                series: toSeries(target),
                mark: f.mark,
                now: f.now,
                side: entry.side,
                leverage: lev,
                marginUsdc: margin,
              });
              const shownCeiling = maxCostWithSlippage(shownBuy.costUsdc, ROLL_SLIPPAGE_BPS);
              const shownFloor = minProceedsWithSlippage(value.close.proceedsUsdc, ROLL_SLIPPAGE_BPS);
              if (buy.costUsdc > shownCeiling) throw moved(`The new position now costs ${fmtUsd(buy.costUsdc, { mode: "ceil" })}, above the ${fmtUsd(shownCeiling, { mode: "ceil" })} ceiling you saw.`);
              if (f.close.proceedsUsdc < shownFloor) throw moved(`The vault now pays ${fmtUsd(f.close.proceedsUsdc)} for the old position, below the ${fmtUsd(shownFloor)} you saw.`);
              const c = await chain();
              const ctx = await c.buyContext();
              const targetAddr = address(target.address);
              const exists = await c.positionMintExists(targetAddr, buy.strikeIdx, entry.side);
              return rollTx({
                owner: sender!.address,
                usdcMint: ctx.usdcMint,
                phoenix: ctx.phoenix,
                exit: {
                  market: address(marketAddress),
                  series: entry.series,
                  seriesState: series,
                  strikeIdx: entry.strikeIdx,
                  side: entry.side,
                  qty: entry.qty,
                  now: f.now,
                  closeQuote: f.close,
                  slippageBps: closeBpsWithin(f.close.proceedsUsdc, shownFloor, ROLL_SLIPPAGE_BPS),
                },
                buy: {
                  market: address(marketAddress),
                  series: targetAddr,
                  side: entry.side,
                  quote: buy,
                  slippageBps: buyBpsWithin(buy.costUsdc, shownCeiling, ROLL_SLIPPAGE_BPS),
                  positionMintExists: exists,
                  seriesState: toSeries(target),
                },
              });
            })
          }
        />
      ) : null}
    </article>
  );
}

function RollPanel({
  entry,
  symbol,
  side,
  market,
  marketAddress,
  markFp,
  closeQuote,
  seriesList,
  busy,
  canAct,
  paused,
  attested,
  onRoll,
}: {
  entry: BookEntry;
  symbol: string;
  side: "long" | "short";
  market: Market;
  marketAddress: string;
  markFp: bigint | undefined;
  closeQuote: CloseQuote;
  seriesList: KSeries[] | undefined;
  busy: boolean;
  canAct: boolean;
  paused: boolean;
  attested: boolean;
  onRoll: (target: KSeries, quote: BuyQuote, margin: bigint, leverage: number) => void;
}) {
  const now = useNow(5_000);
  const targets = useMemo(
    () =>
      (seriesList ?? [])
        .filter(
          (k) =>
            k.market === marketAddress &&
            k.address !== entry.series &&
            k.status === "open" &&
            (now === null || now < k.expiryTs - k.saleCutoffSecs),
        )
        .sort((a, b) => a.expiryTs - b.expiryTs),
    [seriesList, marketAddress, entry.series, now],
  );
  const [pick, setPick] = useState<string | null>(null);
  const [leverage, setLeverage] = useState(5);
  const target = targets.find((t) => t.address === pick) ?? targets[0];
  const tSeries = useMemo(() => (target ? toSeries(target) : undefined), [target]);
  const lev = tSeries ? effectiveLeverage(leverage, tSeries.kind, market.maxLev) : leverage;
  // roll the proceeds into the new position's margin, to the cent below
  const margin = (closeQuote.proceedsUsdc / 10_000n) * 10_000n;

  const quote = useMemo((): { q?: BuyQuote; err?: unknown } => {
    if (!tSeries || markFp === undefined || now === null) return {};
    try {
      return {
        q: quoteBuy({
          config: { paused, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
          market,
          series: tSeries,
          mark: markFp,
          now,
          side: entry.side,
          leverage: lev,
          marginUsdc: margin,
          strict: false,
        }),
      };
    } catch (e) {
      return { err: e };
    }
  }, [tSeries, markFp, now, market, entry.side, lev, margin, paused]);
  const fig = quote.q ? ticketFigures(quote.q, margin) : undefined;
  const levelWord = side === "long" ? "floor" : "ceiling";

  if (targets.length === 0) {
    return (
      <div className={s.panel}>
        <p>No later {symbol} horizon is on sale right now.</p>
      </div>
    );
  }
  return (
    <div className={s.panel} data-testid="roll-panel">
      <p>
        Close this position and open a new {side} in one transaction. The {fmtUsd(closeQuote.proceedsUsdc)} it returns becomes the new margin.
      </p>
      <div className={ui.chips} role="group" aria-label="New horizon">
        {targets.map((t) => (
          <button key={t.address} type="button" aria-pressed={t.address === target?.address} className={ui.chip} onClick={() => setPick(t.address)}>
            <span>{horizonTitle(t, now ?? 0)}</span>
            <span className={ui.chipSub}>
              <Countdown to={t.expiryTs} />
            </span>
          </button>
        ))}
      </div>
      <div className={ui.chips} role="group" aria-label="New leverage">
        {tSeries
          ? offeredLeverages(tSeries.kind, market.maxLev).map(({ lev: l, offered }) => (
              <button
                key={l}
                type="button"
                aria-pressed={l === lev}
                disabled={!offered}
                className={`${ui.chip} ${ui.chipMono}`}
                onClick={() => setLeverage(l)}
              >
                {l}×
              </button>
            ))
          : null}
      </div>
      {quote.q && fig ? (
        <>
        <dl className={ui.rows}>
          <Row label={`New ${levelWord}`}>{fmtPrice(quote.q.floorPrice, symbol)}</Row>
          <Row label="Protection fee" note={`${fmtPct(fig.feePct, 1)} of margin`}>
            {fmtCents(fig.feeCents)}
          </Row>
          <Row label="Max loss" strong>
            {fmtCents(fig.maxLossCents)}
          </Row>
          <Row
            label="From your wallet"
            testId="roll-net"
            note={`new margin ${fmtCents(fig.marginCents)} + fee ${fmtCents(fig.feeCents)} − close ${fmtUsd(closeQuote.proceedsUsdc)}`}
          >
            {fmtUsd(quote.q.costUsdc - closeQuote.proceedsUsdc, { mode: "ceil" })}
          </Row>
        </dl>
        <p className={s.note} data-testid="roll-ceiling">
          You sign a ceiling of {fmtUsd(maxCostWithSlippage(quote.q.costUsdc, ROLL_SLIPPAGE_BPS), { mode: "ceil" })} on the new position and a floor of{" "}
          {fmtUsd(minProceedsWithSlippage(closeQuote.proceedsUsdc, ROLL_SLIPPAGE_BPS))} on the close ({ROLL_SLIPPAGE_BPS / 100}% each for price moves before
          it lands), so at most{" "}
          {fmtUsd(maxCostWithSlippage(quote.q.costUsdc, ROLL_SLIPPAGE_BPS) - minProceedsWithSlippage(closeQuote.proceedsUsdc, ROLL_SLIPPAGE_BPS), { mode: "ceil" })}{" "}
          leaves your wallet.
        </p>
        </>
      ) : quote.err ? (
        <p className={s.note}>{explainError(quote.err).message}</p>
      ) : null}
      <Attestation />
      <div className={s.panelActions}>
        <button
          type="button"
          className={`${ui.btn} ${ui.primary}`}
          disabled={!canAct || !attested || !quote.q || quote.q.belowMinimum || !target}
          onClick={() => target && quote.q && onRoll(target, quote.q, margin, lev)}
          data-testid="confirm-roll"
        >
          {busy ? "Approve in your wallet…" : !attested ? "Confirm eligibility to continue" : target ? `Roll to ${horizonTitle(target, now ?? 0)}` : "Roll"}
        </button>
        {quote.q?.belowMinimum ? <span className={s.note}>Below the minimum for that {levelWord} ({fmtUsd(quote.q.minMarginUsdc, { mode: "ceil" })}).</span> : null}
      </div>
    </div>
  );
}

