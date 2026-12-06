/**
 * The landing ("one thread, then all of them"). A server component: every backtest figure is read at build
 * time from backtest/results/*.json, every count from the thread sample, every product limit from the app's
 * own constants, and every network word from lib/site.ts.
 */
import Link from "next/link";
import { KIND_WEEKLY, MAX_LEVERAGE_LONG_SERIES, UNWICKED_PROGRAM_ID, maxLeverage } from "@unwicked/sdk";
import { BrandMark } from "@/components/shell/BrandMark";
import { PRICE_DP, fmtCents, fmtPct, fmtUtc, utcHm } from "@/lib/format";
import { HOLD_HOURS, RANGE, UNDERWRITER, closedAboveLiq, meanPnl, pct1, perpLiquidated, weeklyFee } from "@/lib/landing/numbers";
import { COUNTS, FLOOR_PCT, HERO, HOURS, LEVERAGE, SPAN, fmtDate, fmtPrice } from "@/lib/landing/threads";
import { SITE, repoFile } from "@/lib/site";
import { LEVERAGES, ticketFigures } from "@/lib/ticket";
import { EventCardLine, EventChip, EventInSentence } from "./EventHorizon";
import { MobileMenu } from "./MobileMenu";
import { RevealRoot } from "./RevealRoot";
import { ThreadBand } from "./ThreadBand";
import s from "./landing.module.css";

// ---- product limits, from the app's constants ----
const MIN_LEV = LEVERAGES[0];
const MAX_LEV = LEVERAGES[LEVERAGES.length - 1];
const LONG_SERIES_CAP = MAX_LEVERAGE_LONG_SERIES;
const MARKETS = Object.keys(PRICE_DP);
const WORDS = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"];
const countWord = (n: number) => WORDS[n] ?? String(n);
const lev = (x: number) => `${x}×`;
const group = (n: number) => n.toLocaleString("en-US");

// ---- the backtest: weekly holds at the leverages it reports (headline.json's L5 / L10 / L20) ----
const BT = { low: 5, mid: 10, high: 20 } as const;
if (HOLD_HOURS !== 7 * 24) throw new Error(`backtest hold is ${HOLD_HOURS} h; the landing's copy says "week"`);
const ABOVE_MID = closedAboveLiq(BT.mid);
const LIQ_MID = perpLiquidated(BT.mid);
const ABOVE_HIGH = closedAboveLiq(BT.high);
const LIQ_HIGH = perpLiquidated(BT.high);
if (ABOVE_MID.value <= 50) throw new Error("the numbers headline says more than half; the backtest no longer does");
const FEE_LEVELS = [BT.low, BT.mid, BT.high] as const;
/** The ticket's fee: the backtest's mean for a weekly long at the ticket's leverage. */
const FEE_TICKET = weeklyFee(LEVERAGE, "long");
/** What a week costs at the product's top leverage, which is why it is daily only. */
const FEE_MAX_LONG = weeklyFee(MAX_LEV, "long");
/**
 * The first honest limit says Unwicked's mean PnL is below the perp's at every reported leverage and side except
 * the low-leverage long, which is only slightly ahead. Hold the copy to the file.
 */
const SLIGHTLY = 2; // points of margin
for (const l of FEE_LEVELS) {
  for (const side of ["long", "short"] as const) {
    const edge = meanPnl(l, side, "unwicked") - meanPnl(l, side, "perp");
    const expectAhead = l === BT.low && side === "long";
    if (expectAhead ? !(edge > 0 && edge < SLIGHTLY) : edge >= 0) {
      throw new Error(`honest limits: mean PnL at ${l}x ${side} is ${edge.toFixed(2)} points vs the perp; the copy no longer holds`);
    }
  }
}

// ---- the illustrative ticket: the hero's entry, a weekly 10x long, the backtest's mean fee ----
/** $100.00, in micro-USDC. */
const MARGIN_USDC = 100_000_000n;
const ticket = ticketFigures({ maxLossUsdc: MARGIN_USDC + BigInt(Math.round((Number(MARGIN_USDC) * FEE_TICKET.value) / 100)) }, MARGIN_USDC);
const FLOOR = fmtPrice(HERO.entry * (1 + FLOOR_PCT / 100));
/** The weekly series a buyer at that hour would take: the next Friday 21:00 UTC more than a day away. */
function weeklyExpiry(ms: number): number {
  const from = ms + 86_400_000;
  const d = new Date(from);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7), 21);
  if (t < from) t += 7 * 86_400_000;
  return t;
}
const SETTLES = weeklyExpiry(HERO.at) / 1000;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "20 Nov 15:00" (the position token's own date format zero-pads the day: "05 Dec 21:00"). */
const dayMonHm = (sec: number, pad: boolean) => {
  const d = new Date(sec * 1000);
  return `${pad ? String(d.getUTCDate()).padStart(2, "0") : d.getUTCDate()} ${MON[d.getUTCMonth()]} ${utcHm(sec)}`;
};
/** The position token's name, as the program writes it: "SOL ↑ floor 61.52 · 27 Nov 21:00 UTC". */
const TOKEN_NAME = `SOL ↑ floor ${FLOOR} · ${dayMonHm(SETTLES, true)} UTC`;
/** Each 1% the price ends above the floor pays margin x leverage / 100. */
const PER_PCT = fmtCents((ticket.marginCents * BigInt(LEVERAGE)) / 100n);
const WEEKLY_OFFER = LEVERAGES.map((l) => ({ l, offered: l <= maxLeverage(KIND_WEEKLY, MAX_LEV) }));

// ---- the thread sample ----
const MONTHS = Math.round((SPAN.to - SPAN.from) / (365.25 / 12) / 86_400_000);

const PROGRAM_ID = String(UNWICKED_PROGRAM_ID);

function Arrow() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M1 7h11M8 3l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function ProofLine({ className = "" }: { className?: string }) {
  return (
    <p className={`${s.proof} ${className}`} data-testid="proof-line">
      <i aria-hidden="true" />
      {SITE.proofLine}
    </p>
  );
}

/** A metric from headline.json, tagged with its id so the page can be checked against the file. */
function Pct({ m }: { m: { id: string; value: number } }) {
  return <span data-metric={m.id}>{pct1(m)}</span>;
}

function Doc({ path, children }: { path: string; children: string }) {
  const href = repoFile(path);
  if (href)
    return (
      <a className={s.ul} href={href}>
        {children}
      </a>
    );
  return (
    <span className={s.docName}>
      {children}
      <code>{path}</code>
    </span>
  );
}

function Nav() {
  return (
    <header className={s.nav}>
      <div className={s.wrap}>
        <a className={s.brand} href="#top" aria-label="Unwicked, home">
          <BrandMark />
          Unwicked
        </a>
        <nav className={s.links} aria-label="Main">
          <a className={`${s.link} ${s.hideM}`} href="#how">
            How it works
          </a>
          <a className={`${s.link} ${s.hideM}`} href="#numbers">
            Numbers
          </a>
          <Link className={`${s.link} ${s.hideM}`} href="/vault">
            Underwriters
          </Link>
          <Link className={`${s.link} ${s.hideM}`} href="/proof">
            Verify
          </Link>
          <MobileMenu />
          <span className={s.net} data-testid="network-tag">
            <i aria-hidden="true" />
            {SITE.networkLabel}
          </span>
          <Link className={s.btnS} href="/trade">
            Open app
          </Link>
        </nav>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className={s.hero} id="top" aria-labelledby="hero-title">
      <div className={`${s.wrap} ${s.head}`}>
        <h1 id="hero-title" className={`${s.h1} ${s.reveal}`}>
          Leverage that can&apos;t be liquidated.
        </h1>
        <p className={`${s.sub} ${s.reveal} ${s.d1}`}>
          Pick a leverage and a horizon. Your floor and your worst case are printed before you sign, and no wick, gap or weekend closes the position
          early.
        </p>
        <div className={`${s.ctas} ${s.reveal} ${s.d2}`}>
          <Link className={s.btn} href="/trade" data-testid="cta-primary">
            Open a protected position
            <Arrow />
          </Link>
          <a className={s.btn2} href="#how" data-testid="cta-secondary">
            How the floor works
          </a>
        </div>
        <ProofLine className={`${s.reveal} ${s.d3}`} />
      </div>
      <div className={`${s.wrap} ${s.stage} ${s.revealO}`}>
        <ThreadBand />
      </div>
    </section>
  );
}

function How() {
  return (
    <section className={s.sec} id="how" aria-labelledby="how-title">
      <div className={s.wrap}>
        <div className={s.howHead} data-io="">
          <div>
            <p className={s.eyebrow}>How it works</p>
            <h2 id="how-title" className={s.h2}>
              Nothing closes it before your horizon.
            </h2>
          </div>
          <p className={s.lede}>
            A protected long is a call struck at your floor; a protected short is a put struck at your ceiling. Above the floor your PnL moves with the
            price, as on a perp. Below it you lose what you paid, and nothing more.
          </p>
        </div>
        <div className={s.steps}>
          <div className={s.step} data-io="">
            <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden="true">
              <line x1="12" y1="30" x2="286" y2="30" className={s.gFaint} strokeWidth="1" strokeDasharray="1.5 4" vectorEffect="non-scaling-stroke" />
              <line x1="288" y1="20" x2="288" y2="40" className={s.gTick} strokeWidth="1" vectorEffect="non-scaling-stroke" />
              <circle cx="12" cy="30" r="3.5" fill="none" className={s.gInk} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
            </svg>
            <span className={s.n}>01</span>
            <h3 className={s.h3}>Pick</h3>
            <p>
              A market, long or short, {lev(MIN_LEV)} to {lev(MAX_LEV)}, and a horizon: today, this week, the weekend, or through <EventInSentence />.
            </p>
          </div>
          <div className={s.step} data-io="">
            <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="fz1" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" className={s.stopAcc} stopOpacity=".16" />
                  <stop offset="1" className={s.stopAcc} stopOpacity="0" />
                </linearGradient>
              </defs>
              <rect x="12" y="46" width="276" height="18" fill="url(#fz1)" />
              <line x1="12" y1="22" x2="286" y2="22" className={s.gFaint} strokeWidth="1" strokeDasharray="1.5 4" vectorEffect="non-scaling-stroke" />
              <line x1="288" y1="12" x2="288" y2="32" className={s.gTick} strokeWidth="1" vectorEffect="non-scaling-stroke" />
              <circle cx="12" cy="22" r="3.5" fill="none" className={s.gInk} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
            </svg>
            <span className={s.n}>02</span>
            <h3 className={s.h3}>Pay once</h3>
            <p>Margin plus a protection fee, both on the ticket before you sign. The transaction refuses to charge more.</p>
          </div>
          <div className={s.step} data-io="">
            <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="fz2" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" className={s.stopAcc} stopOpacity=".16" />
                  <stop offset="1" className={s.stopAcc} stopOpacity="0" />
                </linearGradient>
              </defs>
              <rect x="12" y="46" width="276" height="18" fill="url(#fz2)" />
              <path
                d="M12 22 L30 20 L46 25 L60 23 L74 30 L86 38"
                fill="none"
                className={s.gInk}
                strokeWidth="1.5"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path d="M92 38 H110" className={s.gStub} strokeWidth="1.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              <path
                d="M86 38 L98 26 L120 24 L150 19 L176 22 L204 16 L232 18 L262 11 L288 9"
                fill="none"
                className={s.gAcc}
                strokeWidth="1.6"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <circle cx="12" cy="22" r="3.5" fill="none" className={s.gInk} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
              <circle cx="288" cy="9" r="3" className={s.fAcc} />
            </svg>
            <span className={s.n}>03</span>
            <h3 className={s.h3}>Hold</h3>
            <p>No liquidation price, no margin call. Hold to the horizon and redeem, or sell it back before then at the quoted bid.</p>
          </div>
        </div>
      </div>
    </section>
  );
}

function Ticket() {
  return (
    <section className={s.sec} id="ticket" aria-labelledby="ticket-title">
      <div className={`${s.wrap} ${s.split}`}>
        <div data-io="">
          <p className={s.eyebrow}>The ticket</p>
          <h2 id="ticket-title" className={s.h2}>
            Your worst case, printed first.
          </h2>
          <p className={s.lede}>
            Before anything is signed, the ticket shows your floor, the fee and the most you can lose. It keeps a row for the liquidation price, because
            that is the first thing a trader looks for. It says none.
          </p>
          <ul className={s.points}>
            <li>
              <b>Max loss is margin plus fee,</b> rounded up to the cent. Nothing is charged after the buy.
            </li>
            <li>
              <b>Your wallet signs a ceiling</b> just above the quote. If the price moves past it before the transaction lands, the buy is refused.
            </li>
            <li>
              <b>The position is a Token-2022 token</b> in your wallet, named for what it is:
              <br />
              <span className={s.tok}>{TOKEN_NAME}</span>
            </li>
          </ul>
        </div>
        <div className={s.tkWrap} data-io="">
          <div className={s.tk} role="group" aria-label="Example protected-long ticket" data-testid="landing-ticket">
            <div className={s.tkH}>
              <h3>SOL · protected long</h3>
              <span className={s.mono}>{fmtPrice(HERO.entry)}</span>
            </div>
            <div className={s.tkF}>
              <span className={s.lab}>Direction</span>
              <div className={s.chips}>
                <span className={`${s.c} ${s.cOn}`}>↑ Long · floor below</span>
                <span className={s.c}>↓ Short · ceiling above</span>
              </div>
            </div>
            <div className={s.tkF}>
              <span className={s.lab}>Horizon</span>
              <div className={s.chips}>
                <span className={s.c}>Daily</span>
                <span className={`${s.c} ${s.cOn}`}>Weekly</span>
                <span className={s.c}>Weekend</span>
                <span className={s.c}>
                  <EventChip />
                </span>
              </div>
            </div>
            <div className={s.tkF}>
              <span className={s.lab}>Leverage</span>
              <div className={s.chips}>
                {WEEKLY_OFFER.map(({ l, offered }) => (
                  <span
                    key={l}
                    className={`${s.c} ${s.cMono} ${l === LEVERAGE ? s.cOn : ""} ${offered ? "" : s.cOff}`}
                    title={offered ? undefined : `${lev(l)} is daily only`}
                  >
                    {lev(l)}
                    {offered ? null : <span className="sr-only"> (daily only)</span>}
                  </span>
                ))}
              </div>
            </div>
            <div className={s.tkF}>
              <span className={s.lab}>Margin</span>
              <div className={s.field}>
                <span>$</span>
                {fmtCents(ticket.marginCents).slice(1)}
                <span data-testid="ticket-currency">{SITE.usdc}</span>
              </div>
            </div>
            <dl className={s.rows}>
              <div>
                <dt>Floor</dt>
                <dd>
                  {FLOOR}
                  <small>{fmtPct(FLOOR_PCT, 1)} from the mark</small>
                </dd>
              </div>
              <div className={s.liq}>
                <dt>Liquidation price</dt>
                <dd>none</dd>
              </div>
              <div>
                <dt>Protection fee</dt>
                <dd data-testid="ticket-fee">{fmtCents(ticket.feeCents)}</dd>
              </div>
              <div className={s.strong}>
                <dt>Max loss</dt>
                <dd data-testid="ticket-max-loss">
                  {fmtCents(ticket.maxLossCents)}
                  <small>
                    margin {fmtCents(ticket.marginCents)} + fee {fmtCents(ticket.feeCents)}
                  </small>
                </dd>
              </div>
              <div>
                <dt>Settles</dt>
                <dd>{fmtUtc(SETTLES)}</dd>
              </div>
            </dl>
            <p className={s.tkN}>
              Nothing closes this position early. At settlement, each 1% SOL ends above the floor adds {PER_PCT}; at or below it you lose{" "}
              {fmtCents(ticket.maxLossCents)} and nothing more.
            </p>
            <Link className={`${s.btn} ${s.tkB}`} href="/trade">
              Open a protected position
            </Link>
          </div>
          <p className={s.note}>
            Illustrative ticket at SOL&apos;s {dayMonHm(HERO.at / 1000, false)} UTC price. The fee is the backtest&apos;s mean for a {lev(LEVERAGE)} weekly
            long (<Pct m={FEE_TICKET} /> of margin); the app quotes it live from the mark.
          </p>
        </div>
      </div>
    </section>
  );
}

function Numbers() {
  return (
    <section className={s.sec} id="numbers" aria-labelledby="numbers-title">
      <div className={s.wrap}>
        <div data-io="">
          <p className={s.eyebrow}>The numbers</p>
          <h2 id="numbers-title" className={`${s.h2} ${s.h2w}`}>
            More than half of them were right about the week.
          </h2>
        </div>
        <div className={s.figs}>
          <div data-io="">
            <div className={`${s.big} ${s.bigAcc}`}>
              <Pct m={ABOVE_MID} />
            </div>
            <p>of {lev(BT.mid)} weekly longs that a perp liquidated closed the week above the liquidation price.</p>
          </div>
          <div data-io="">
            <div className={s.big}>
              <Pct m={LIQ_MID} />
            </div>
            <p>of {lev(BT.mid)} weekly perp longs were liquidated at some point inside the week.</p>
          </div>
          <div data-io="">
            <div className={s.big}>
              <Pct m={ABOVE_HIGH} />
            </div>
            <p>
              at {lev(BT.high)}: of the <Pct m={LIQ_HIGH} /> of weekly longs a perp liquidated, the share that closed the week above the liquidation
              price.
            </p>
          </div>
        </div>
        <div className={s.cost} data-io="">
          <div className={s.costT}>
            <b>What a week of protection costs</b>
            Mean fee over the margin, long / short. It is why weekly, weekend and event series stop at {lev(LONG_SERIES_CAP)}.
          </div>
          {FEE_LEVELS.map((l) => (
            <div key={l} className={s.costV}>
              <div className={s.lv}>{lev(l)}</div>
              <div className={s.pp}>
                <span className="sr-only">long </span>
                <Pct m={weeklyFee(l, "long")} />
                <span className={s.slash} aria-hidden="true">
                  /
                </span>
                <span className="sr-only">, short </span>
                <Pct m={weeklyFee(l, "short")} />
              </div>
            </div>
          ))}
        </div>
        <div className={s.method} data-io="">
          <p>
            <b>Backtest.</b> BTC, ETH and SOL pooled, {RANGE}: a position opened at every hourly close and held {HOLD_HOURS} hours. Binance spot hourly
            bars stand in for Phoenix perps, no funding is modelled, and a perp liquidation fills at the liquidation price with no penalty, which flatters
            the perp.
          </p>
          <p data-testid="sample-note">
            <b>The threads at the top.</b> A separate {MONTHS}-month hourly sample of SOL {lev(LEVERAGE)} longs held {HOURS} hours, {fmtDate(SPAN.from)} to{" "}
            {fmtDate(SPAN.to)}: <span data-count="opened">{group(COUNTS.opened)}</span> opened,{" "}
            <span data-count="cutEarly">{group(COUNTS.cutEarly)}</span> closed early by the perp,{" "}
            <span data-count="backAbove">{group(COUNTS.backAbove)}</span> of those back above entry at {HOURS}h.{" "}
            <span data-count="belowFloor">{group(COUNTS.belowFloor)}</span> of the {group(COUNTS.backAbove)} dipped below the floor on the way; with
            nothing to liquidate them, those stayed open too.
          </p>
        </div>
      </div>
    </section>
  );
}

function HorizonGlyph({ end, event }: { end: number; event?: number }) {
  return (
    <svg viewBox="0 0 280 22" preserveAspectRatio="none" aria-hidden="true">
      <line x1="4" y1="11" x2="276" y2="11" className={s.gTrack} strokeDasharray="1.5 4" vectorEffect="non-scaling-stroke" />
      <line x1="4" y1="11" x2={end} y2="11" className={s.gAcc} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      <circle cx="4" cy="11" r="3" fill="none" className={s.gInk} strokeWidth="1.3" vectorEffect="non-scaling-stroke" />
      {event !== undefined ? <circle cx={event} cy="11" r="2" className={s.fInk} /> : null}
      <line x1={end} y1="4" x2={end} y2="18" className={s.gAcc} strokeWidth="1" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Markets() {
  return (
    <section className={s.sec} id="markets" aria-labelledby="markets-title">
      <div className={s.wrap}>
        <div data-io="">
          <p className={s.eyebrow}>Markets and horizons</p>
          <h2 id="markets-title" className={s.h2}>
            {countWord(MARKETS.length)} markets. You pick when it ends.
          </h2>
        </div>
        <ul className={s.tickers} aria-label="Markets" data-io="">
          {MARKETS.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
        <div className={s.hz}>
          <div data-io="">
            <HorizonGlyph end={44} />
            <h3 className={s.h3}>Daily</h3>
            <p>Settles at 21:00 UTC.</p>
            <p className={s.lev}>
              {lev(MIN_LEV)} to {lev(MAX_LEV)}
            </p>
          </div>
          <div data-io="">
            <HorizonGlyph end={276} />
            <h3 className={s.h3}>Weekly</h3>
            <p>Settles Friday at 21:00 UTC.</p>
            <p className={s.lev}>
              {lev(MIN_LEV)} to {lev(LONG_SERIES_CAP)}
            </p>
          </div>
          <div data-io="">
            <HorizonGlyph end={114} />
            <h3 className={s.h3}>Weekend</h3>
            <p>Friday 21:00 to Monday 15:00 UTC: the gap a perp can&apos;t sit through.</p>
            <p className={s.lev}>
              {lev(MIN_LEV)} to {lev(LONG_SERIES_CAP)}
            </p>
          </div>
          <div data-io="">
            <HorizonGlyph end={96} event={84} />
            <h3 className={s.h3}>Through an event</h3>
            <EventCardLine />
            <p className={s.lev}>
              {lev(MIN_LEV)} to {lev(LONG_SERIES_CAP)}
            </p>
          </div>
        </div>
        <p className={s.mkN} data-io="">
          {lev(MAX_LEV)} is offered on daily series only: at {lev(MAX_LEV)}, a week of protection costs <Pct m={FEE_MAX_LONG} /> of the margin on a long.{" "}
          <span data-testid="marks-note">{SITE.marksNote}</span>
        </p>
      </div>
    </section>
  );
}

function Underwriters() {
  return (
    <section className={s.sec} id="vault" aria-labelledby="vault-title">
      <div className={`${s.wrap} ${s.split}`}>
        <div data-io="">
          <p className={s.eyebrow}>For underwriters</p>
          <h2 id="vault-title" className={s.h2}>
            The other side is a vault. It earns the fee, and it can lose.
          </h2>
          <p className={s.lede}>
            Deposit {SITE.usdc} and get vault shares at NAV. The vault sells every protected position at a price computed on-chain (Black-Scholes with skew, at
            the Phoenix mark) and keeps the fee and the spread.
          </p>
          <p className={s.lede}>
            A sale is refused when the vault&apos;s worst-case loss under a price gap would pass its stress cap, and every refusal comes back as a named
            error code.
          </p>
          <p className={s.risk} data-testid="vault-risk">
            <b>It can lose.</b> {SITE.vaultLoss}, a wrong mark or a run of buyers who were right is the vault&apos;s loss, and payouts are backed by the
            vault, not beyond it.
          </p>
          <div className={s.rowCtas}>
            <Link className={s.btn2} href="/vault">
              Open the vault
            </Link>
          </div>
        </div>
        <div data-io="">
          <div className={s.panel} data-testid="underwriter-panel">
            <div className={s.big} data-uw="total_pnl_usd">
              {UNDERWRITER.pnl}
            </div>
            <p className={s.cap2}>Underwriter backtest, {UNDERWRITER.period} entries</p>
            <div className={s.kv}>
              <div>
                <b data-uw="annualised_return_pct_of_capital">{UNDERWRITER.annualised}</b>
                <span>annualised on capital at risk</span>
              </div>
              <div>
                <b data-uw="max_drawdown_usd">{UNDERWRITER.maxDrawdown}</b>
                <span>max drawdown</span>
              </div>
              <div>
                <b data-uw="pct_positive_weeks">{UNDERWRITER.positiveWeeks}</b>
                <span>positive weeks</span>
              </div>
            </div>
            <p className={s.note}>
              Out of sample for the spread choice only. One {UNDERWRITER.notional} protected long and one short per hour per market, held to expiry and
              delta-hedged hourly on perps in the model. Capital at risk is measured with hindsight; no funding is modelled. A backtest, not a live
              return.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function Wallets() {
  return (
    <section className={s.sec} id="widget" aria-labelledby="widget-title">
      <div className={`${s.wrap} ${s.split}`}>
        <div data-io="">
          <p className={s.eyebrow}>For wallets</p>
          <h2 id="widget-title" className={s.h2}>
            Put the ticket inside your wallet.
          </h2>
          <p className={s.lede}>
            <code className={s.code}>@unwicked/widget</code> is the same ticket for a wallet or a perps app, as a React component or an iframe. It runs
            the app&apos;s quote and rules, never holds keys, and hands your wallet one unsigned transaction to sign.
          </p>
          <ul className={s.points}>
            <li>
              <b>The rules travel with it:</b> leverage caps per series and the minimum size are enforced in the ticket.
            </li>
            <li>
              <b>The same printed worst case:</b> liquidation price none, max loss to the cent.
            </li>
            <li>
              <b>The eligibility check runs inside the sign path,</b> so a host can&apos;t skip it.
            </li>
          </ul>
        </div>
        <div data-io="">
          <div className={s.codebox}>
            <div className={s.bar}>
              <span>wallet.tsx</span>
              <span>@unwicked/widget</span>
            </div>
            <pre className={s.pre}>
              <span className={s.k}>import</span> {"{ ProtectedTicket, createKeeperSource } "}
              <span className={s.k}>from</span> <span className={s.s}>&quot;@unwicked/widget&quot;</span>;{"\n\n"}
              <span className={s.k}>const</span>
              {" source = createKeeperSource({ keeperUrl, phoenixUrl, chain });\n\n"}
              <span className={s.p}>&lt;</span>
              <span className={s.k}>ProtectedTicket</span>
              {"\n  source={source}\n  market="}
              <span className={s.s}>&quot;SOL&quot;</span>
              {"\n  side="}
              <span className={s.s}>&quot;long&quot;</span>
              {"\n  defaultLeverage={"}
              <span className={s.k}>5</span>
              {"}\n  wallet={{ wallet, account }}   "}
              <span className={s.cm}>{"// your wallet signs"}</span>
              {"\n  onSigned={(signature) => refresh(signature)}\n"}
              <span className={s.p}>/&gt;</span>
            </pre>
            <div className={s.bot}>No React? The iframe speaks a small postMessage protocol: a quote out, one unsigned transaction out, a signature back.</div>
          </div>
        </div>
      </div>
    </section>
  );
}

const COMMANDS: { cmd: string; lead: string; rest: string }[] = [
  { cmd: `solana-verify get-program-hash -u ${SITE.cliCluster} ${PROGRAM_ID}`, lead: "The program is the code in the repo.", rest: "Compare the executable hash with a local build of the same commit." },
  {
    cmd: `pnpm verify:onchain${SITE.verifyFlags}`,
    lead: "The deployment matches its record.",
    rest: `Program, hash, config, the ${countWord(MARKETS.length).toLowerCase()} markets, the vault and live series, checked against the committed launch facts. PASS or FAIL per line.`,
  },
  { cmd: "cargo test -p unwicked --lib", lead: "The math.", rest: "Fixed-point ln, exp, sqrt and the normal CDF against a float reference; put-call parity, quotes, caches, settlement." },
  {
    cmd: "cargo test -p unwicked --features localnet-debug --test trade",
    lead: "The program next to Phoenix's own deployed programs,",
    rest: "in an in-process VM: admin, CPI, series, vault, trade, hedge and settle suites.",
  },
  { cmd: "pnpm --filter @unwicked/sdk test", lead: "The quote you see is the price you pay.", rest: "The SDK replays the program's test vectors and must match them exactly." },
  { cmd: "python -I -m pytest backtest", lead: "The backtest prices with the same formula,", rest: "checked against the program's vectors." },
];

function Verify() {
  return (
    <section className={s.sec} id="verify" aria-labelledby="verify-title">
      <div className={s.wrap}>
        <div data-io="">
          <p className={s.eyebrow}>Open and verifiable</p>
          <h2 id="verify-title" className={s.h2}>
            Don&apos;t take this page&apos;s word for it.
          </h2>
          <p className={s.lede}>
            The program, the SDK, the keeper and the backtest are open source under MIT. Every claim on this page has a command or a file next to it in
            the repo.
          </p>
        </div>
        <div className={s.cmds} data-testid="verify-commands">
          {COMMANDS.map((c) => (
            <div key={c.cmd} className={s.cmd} data-io="">
              <code>
                <span className={s.p}>$</span> {c.cmd}
              </code>
              <p>
                <b>{c.lead}</b> {c.rest}
              </p>
            </div>
          ))}
          <div className={s.cmd} data-io="">
            <code>Program ID</code>
            <p>
              <span className={s.pid}>{PROGRAM_ID}</span>
            </p>
          </div>
        </div>
        <div className={s.linksRow} data-io="">
          <Doc path="CLAIMS.md">Every claim and how to check it</Doc>
          <Doc path="JUDGES.md">Review it in five minutes</Doc>
          <Doc path="MOCKS.md">What is live and what is simulated</Doc>
        </div>
      </div>
    </section>
  );
}

const LIMITS: (readonly [string, string] | null)[] = [
  [
    "It doesn't make leverage cheaper on average.",
    `In the backtest, mean PnL is below a plain perp's at ${lev(BT.mid)} and ${lev(BT.high)} and for shorts; only ${lev(BT.low)} long comes out slightly ahead. The case is surviving the wick.`,
  ],
  ["Your worst case is larger than a perp's.", "You can lose the whole outlay, margin plus fee, where a liquidated perp loses about the margin."],
  ["The backtest flatters the perp.", "Binance spot stands in for Phoenix perps, no funding is modelled, and perp liquidations fill with no penalty."],
  ["Payouts are backed by the vault,", `and are only as good as ${SITE.payoutsBackedBy}.`],
  ["Prices come from Phoenix's mark,", "and volatility, skew and funding from one risk-oracle key whose powers are bounded on-chain."],
  SITE.relayLimit,
  SITE.exitsWaitForHedge ? ["An exit can wait.", "A close or a redeem can pause until hedge collateral comes back to the vault."] : null,
  ["Settlement can be nudged, not steered.", "It averages bucketed mark samples; a sampler can still choose which buckets."],
  ["The program is not audited.", "The tests and the documents are our own."],
];

function Limits() {
  return (
    <section className={s.sec} id="limits" aria-labelledby="limits-title">
      <div className={s.wrap}>
        <div data-io="">
          <p className={s.eyebrow}>Honest limits</p>
          <h2 id="limits-title" className={s.h2}>
            What it doesn&apos;t do.
          </h2>
        </div>
        <ol className={s.lim} data-testid="limits">
          {LIMITS.filter((l) => l !== null).map(([lead, rest]) => (
            <li key={lead} data-io="">
              <span>
                <b>{lead}</b> {rest}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Close() {
  return (
    <section className={s.close} id="open" aria-labelledby="close-title">
      <div className={s.wrap}>
        <h2 id="close-title" className={s.h2} data-io="">
          Pick a horizon.
          <br />
          Keep the position.
        </h2>
        <div className={s.ctas} data-io="">
          <Link className={s.btn} href="/trade">
            Open a protected position
            <Arrow />
          </Link>
          <Link className={s.btn2} href="/vault">
            Underwrite it
          </Link>
        </div>
        <div data-io="">
          <ProofLine />
        </div>
      </div>
    </section>
  );
}

function Footer() {
  const docs = [
    { path: "CLAIMS.md", label: "Claims" },
    { path: "JUDGES.md", label: "Review guide" },
  ];
  return (
    <footer className={s.footer}>
      <div className={s.wrap}>
        <span>Unwicked · MIT</span>
        <nav aria-label="Footer">
          <Link href="/trade">Trade</Link>
          <Link href="/vault">Vault</Link>
          <Link href="/proof">Proof</Link>
          {SITE.repoUrl
            ? docs.map((d) => (
                <a key={d.path} href={repoFile(d.path) ?? undefined}>
                  {d.label}
                </a>
              ))
            : null}
          {SITE.repoUrl ? <a href={SITE.repoUrl}>Source</a> : null}
        </nav>
        <span data-testid="proof-line">{SITE.proofLine}</span>
      </div>
    </footer>
  );
}

export function Landing() {
  return (
    <RevealRoot>
      <div className={s.grain} aria-hidden="true" />
      <Nav />
      <main id="main">
        <Hero />
        <How />
        <Ticket />
        <Numbers />
        <Markets />
        <Underwriters />
        <Wallets />
        <Verify />
        <Limits />
        <Close />
      </main>
      <Footer />
    </RevealRoot>
  );
}
