import { useEffect, useMemo, useRef, useState } from "react";
import type { BuyQuote } from "@unwicked/sdk";
import { useAttestation } from "./attest";
import { explainError } from "./errors";
import { fmtPct, fmtPrice, fmtUsd, fpToNumber, parseUsd, fmtCents } from "./format";
import { fmtUtc } from "./horizon";
import { openProtected } from "./open";
import { type QuoteEvent, type SideName, BUY_SLIPPAGE_BPS, ceilingOf, computeQuote, leverageFor, quoteEvent } from "./quote";
import { CSS, themeStyle } from "./styles";
import { LEVERAGES, offeredLeverages, ticketFigures } from "./ticket";
import type { MarketData, Theme, TicketSource } from "./types";
import { type WalletInput, toSigner } from "./wallet";

export interface ProtectedTicketProps {
  /** Where markets, series, marks and chain reads come from. */
  source: TicketSource;
  /** Market symbol, e.g. "SOL". */
  market: string;
  side?: SideName;
  defaultLeverage?: number;
  /** Margin in dollars as typed; default "100". */
  defaultMargin?: string;
  /** The host's wallet: a signer, a Wallet Standard wallet, or `{ wallet, account }`. No wallet UI lives here. */
  wallet?: WalletInput | null;
  /** Wallet Standard chain id for a Wallet Standard `wallet`; default "solana:mainnet". A devnet host passes "solana:devnet". */
  chain?: string;
  /** What the margin is called next to the amount and in error words; default "USDC" (a devnet host passes "test USDC"). */
  currencyLabel?: string;
  /** Fires with the printed figures each time the quote changes. */
  onQuote?: (q: QuoteEvent) => void;
  /** Fires with the signature once the host's wallet has signed and the transaction is confirmed. */
  onSigned?: (signature: string) => void;
  /** Fires when opening fails or is cancelled. */
  onError?: (e: { title: string; message: string }) => void;
  /** Shown instead of the connect hint when there is no wallet. */
  connectLabel?: string;
  theme?: Theme;
  className?: string;
}

type Busy = null | "building" | "signing";

export function ProtectedTicket(props: ProtectedTicketProps) {
  const { source, market: symbol, onQuote, onSigned, onError } = props;
  const currency = props.currencyLabel ?? "USDC";
  const [data, setData] = useState<MarketData | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [mark, setMark] = useState<bigint | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [side, setSide] = useState<SideName>(props.side ?? "long");
  const [leverage, setLeverage] = useState(props.defaultLeverage ?? 5);
  const [marginText, setMarginText] = useState(props.defaultMargin ?? "100");
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [fail, setFail] = useState<{ title: string; message: string } | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [detailsPending, setDetailsPending] = useState(false);
  const [attestedAt, setAttested] = useAttestation();

  useEffect(() => setSide(props.side ?? "long"), [props.side]);

  // market and series, refreshed on a slow clock
  useEffect(() => {
    let live = true;
    const run = () =>
      source.load(symbol).then(
        (d) => live && (setData(d), setLoadErr(null)),
        (e: unknown) => live && setLoadErr(e instanceof Error ? e.message : "Markets did not load."),
      );
    setData(null);
    setPick(null);
    void run();
    const id = setInterval(run, 30_000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [source, symbol]);

  // the live mark, polled
  useEffect(() => {
    let live = true;
    const run = () =>
      source.mark(symbol).then(
        (m) => live && setMark(m),
        () => undefined,
      );
    setMark(null);
    void run();
    const id = setInterval(run, 4_000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [source, symbol]);

  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 5_000);
    return () => clearInterval(id);
  }, []);

  const open = (data?.series ?? []).filter((s) => now < s.expiryTs - s.saleCutoffSecs);
  const series = open.find((s) => s.address === pick) ?? open[0];
  const marginUsdc = parseUsd(marginText);
  const lev = data && series ? leverageFor(leverage, { data, series }) : leverage;

  const quote = useMemo((): { q?: BuyQuote; err?: unknown } => {
    if (!data || !series || mark === null || marginUsdc === undefined) return {};
    return computeQuote({ data, series, mark, now, side, leverage, marginUsdc });
  }, [data, series, mark, now, side, leverage, marginUsdc]);
  const q = quote.q;
  const fig = q && marginUsdc !== undefined ? ticketFigures(q, marginUsdc) : undefined;
  const ceiling = q ? ceilingOf(q) : undefined;
  const levelWord = side === "long" ? "Floor" : "Ceiling";

  // emit the printed figures whenever they change
  const lastEvent = useRef("");
  useEffect(() => {
    if (!q || !series || marginUsdc === undefined || q.belowMinimum) return;
    const ev = quoteEvent({ symbol, side, leverage: lev, marginUsdc, series, q });
    const key = JSON.stringify(ev);
    if (key === lastEvent.current) return;
    lastEvent.current = key;
    onQuote?.(ev);
  }, [q, series, marginUsdc, symbol, side, lev, onQuote]);

  const signer = toSigner(props.wallet, props.chain);
  const errText = quote.err ? explainError(quote.err, [], currency) : undefined;
  const below = q?.belowMinimum;

  const cta = (() => {
    if (busy === "building") return "Checking the transaction…";
    if (busy === "signing") return "Approve in your wallet…";
    if (signature) return "Open another";
    if (!signer) return props.connectLabel ?? "Connect a wallet to open";
    if (!q) return errText ? "Quote unavailable" : "Quoting…";
    if (below) return `Minimum margin ${fmtUsd(q.minMarginUsdc, "ceil")}`;
    if (!attestedAt) return "Confirm eligibility to continue";
    return `Open protected ${side} · ${fig ? fmtCents(fig.maxLossCents) : ""}`;
  })();
  const disabled = !!busy || (!signature && (!signer || !q || !!below || !series || !attestedAt));

  const submit = async () => {
    if (signature) {
      setSignature(null);
      return;
    }
    if (!signer || !data || !series || !q || marginUsdc === undefined) return;
    setFail(null);
    setBusy("building");
    try {
      const done = await openProtected({
        currency,
        source,
        signer,
        attested: !!attestedAt,
        data,
        series,
        side,
        leverage,
        marginUsdc,
        shown: q,
        onSigning: () => setBusy("signing"),
      });
      setSignature(done.signature);
      setDetailsPending(!!done.detailsPending);
      onSigned?.(done.signature);
    } catch (e) {
      const x = explainError(e, [], currency);
      setFail(x);
      onError?.(x);
    } finally {
      setBusy(null);
    }
  };

  const perPct = q && mark !== null ? (q.qty * mark) / 100_000_000_000_000n / 100n : undefined;

  return (
    <section className={`uw ${props.className ?? ""}`} style={themeStyle(props.theme)} aria-label={`Protected ${symbol} position`} data-testid="uw-ticket">
      <style>{CSS}</style>
      <header className="uw-head">
        <h2>
          {symbol} · protected {side}
        </h2>
        <span className="uw-num" data-testid="uw-mark">
          {mark !== null ? fmtPrice(mark, symbol) : "…"}
        </span>
      </header>

      {loadErr && !data ? (
        <div className="uw-alert" role="alert" data-testid="uw-load-error">
          <strong>Markets did not load.</strong>
          {loadErr}
        </div>
      ) : null}

      <fieldset>
        <legend className="uw-label">Direction</legend>
        <div className="uw-chips" role="group" aria-label="Direction">
          {(["long", "short"] as const).map((sd) => (
            <button key={sd} type="button" className="uw-chip" aria-pressed={side === sd} onClick={() => setSide(sd)} data-testid={`uw-side-${sd}`}>
              {sd === "long" ? "↑ Long · floor below" : "↓ Short · ceiling above"}
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="uw-label">Horizon</legend>
        <div className="uw-chips" role="group" aria-label="Horizon">
          {open.length === 0 ? (
            <span className="uw-faint">{data ? "No series open on this market right now." : "Loading…"}</span>
          ) : (
            open.map((s) => (
              <button key={s.address} type="button" className="uw-chip" aria-pressed={s.address === series?.address} onClick={() => setPick(s.address)} data-testid="uw-horizon">
                {s.label}
              </button>
            ))
          )}
        </div>
      </fieldset>

      <fieldset>
        <legend className="uw-label">Leverage</legend>
        <div className="uw-chips" role="group" aria-label="Leverage">
          {(data && series ? offeredLeverages(series.series.kind, data.market.maxLev) : LEVERAGES.map((l) => ({ lev: l, offered: true }))).map(({ lev: l, offered }) => (
            <button key={l} type="button" className="uw-chip uw-num" aria-pressed={l === lev} disabled={!offered} onClick={() => setLeverage(l)} data-testid={`uw-lev-${l}`}>
              {l}×
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="uw-label">
          <label htmlFor="uw-margin">Margin</label>
        </legend>
        <div className="uw-field">
          <span>$</span>
          <input id="uw-margin" inputMode="decimal" autoComplete="off" value={marginText} onChange={(e) => setMarginText(e.target.value)} data-testid="uw-margin" />
          <span className="uw-faint">{currency}</span>
        </div>
        <p className="uw-faint" style={{ marginTop: 6 }}>
          {q
            ? `Minimum here ${fmtUsd(q.minMarginUsdc, "ceil")}. ${q.opensNewSlot ? "This floor is new, and a new floor needs $25 of notional." : "This floor already exists, so $1 of notional is enough."}`
            : "A new floor needs $25 of notional; adding to an existing floor needs $1."}
        </p>
      </fieldset>

      {errText ? (
        <div className="uw-alert" role="alert" data-testid="uw-quote-error">
          <strong>{errText.title.replace(/^Refused: /, "Not available: ")}</strong>
          {errText.message}
        </div>
      ) : null}

      <div data-testid="uw-quote" data-series={series?.address ?? ""} data-cost={q?.costUsdc.toString() ?? ""}>
        <dl className="uw-rows">
          <div className="uw-row" data-testid="uw-row-floor">
            <dt>{levelWord}</dt>
            <dd data-testid="uw-floor">
              {q ? fmtPrice(q.floorPrice, symbol) : "…"}
              {q && mark ? <small>{fmtPct((fpToNumber(q.floorPrice) / fpToNumber(mark) - 1) * 100, 1)} from the mark</small> : null}
            </dd>
          </div>
          <div className="uw-row" data-testid="uw-row-liquidation">
            <dt>
              Liquidation price<span className="sr">: </span>
            </dt>
            <dd>none</dd>
          </div>
          <div className="uw-row">
            <dt>Protection fee</dt>
            <dd data-testid="uw-fee">{fig ? fmtCents(fig.feeCents) : "…"}</dd>
          </div>
          <div className="uw-row uw-strong">
            <dt>Max loss</dt>
            <dd>
              <span data-testid="uw-max-loss">{fig ? fmtCents(fig.maxLossCents) : "…"}</span>
              {fig ? <small>{`margin ${fmtCents(fig.marginCents)} + fee ${fmtCents(fig.feeCents)}`}</small> : null}
            </dd>
          </div>
          <div className="uw-row">
            <dt>Settles</dt>
            <dd>{series ? fmtUtc(series.expiryTs) : "…"}</dd>
          </div>
        </dl>
        <p className="uw-note" style={{ marginTop: 8 }}>
          This fee is what the market charges for the chance your position would have been liquidated.
        </p>
        {ceiling !== undefined ? (
          <p className="uw-note" style={{ marginTop: 8 }} data-testid="uw-signed-ceiling">
            You sign a ceiling of <span className="uw-num">{fmtUsd(ceiling, "ceil")}</span> (quote + {BUY_SLIPPAGE_BPS / 100}% for price moves before your transaction lands). The buy takes
            the price at that moment, never more.
          </p>
        ) : null}
        {q && fig && perPct !== undefined ? (
          <p className="uw-note" style={{ marginTop: 8 }}>
            Nothing closes this position early. At settlement, each 1% {symbol} ends {side === "long" ? "above" : "below"} the {levelWord.toLowerCase()} adds {fmtUsd(perPct)};{" "}
            {side === "long" ? "at or below" : "at or above"} it you lose {fmtCents(fig.maxLossCents)} and nothing more.
          </p>
        ) : null}
      </div>

      {attestedAt ? (
        <p className="uw-faint" data-testid="uw-attested">
          Eligibility confirmed on this device.{" "}
          <button type="button" onClick={() => setAttested(false)} style={{ background: "none", border: 0, padding: 0, textDecoration: "underline" }}>
            Undo
          </button>
        </p>
      ) : (
        <label className="uw-check">
          <input type="checkbox" checked={false} onChange={(e) => setAttested(e.target.checked)} data-testid="uw-attest" />
          <span>I am not a person or company in the United States, Canada or the United Kingdom, and I am not acting for one.</span>
        </label>
      )}

      {fail ? (
        <div className="uw-alert" role="alert" data-testid="uw-fail">
          <strong>{fail.title}</strong>
          {fail.message}
        </div>
      ) : null}
      {signature ? (
        <p className="uw-done" role="status" data-testid="uw-signature">
          {detailsPending ? "Opened — confirmation details still loading. " : "Opened. "}Signature <span className="uw-num">{signature}</span>
        </p>
      ) : null}

      <button type="button" className="uw-btn" disabled={disabled} onClick={submit} data-testid="uw-sign">
        {cta}
      </button>
    </section>
  );
}

