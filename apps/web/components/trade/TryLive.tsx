"use client";
/**
 * "Try it live": a real trade from the keeper's demo wallet ($15 of margin by default; the amount and the caps come
 * from the keeper's GET /config), and a deliberate refusal, no wallet needed.
 */
import { useState } from "react";
import Link from "next/link";
import { ERROR_MESSAGES, type UnwickedErrorName } from "@unwicked/sdk";
import { FIXTURE } from "@/lib/config";
import { useConfig } from "@/lib/data";
import { fmtPrice, fmtUsd, fpToNumber } from "@/lib/format";
import { SITE } from "@/lib/site";
import { type KDemoResult, type KRefusedResult, demoErrorText, keeperPost } from "@/lib/keeper";

/** The keeper's default demo margin, shown until /config answers. */
const DEFAULT_DEMO_MARGIN = 15_000_000n;

/** Whole dollars without cents ("$15"), anything else to the cent. */
const fmtMargin = (micro: bigint) => (micro % 1_000_000n === 0n ? `$${(micro / 1_000_000n).toLocaleString("en-US")}` : fmtUsd(micro));
import { TxLink, ui } from "@/components/ui";
import s from "./trade.module.css";

type State =
  | { kind: "idle" }
  | { kind: "busy"; what: "try" | "refused" }
  | { kind: "done"; r: KDemoResult }
  | { kind: "refused"; r: KRefusedResult }
  | { kind: "error"; message: string };

export function TryLive({ symbol, side, leverage }: { symbol: string; side: "long" | "short"; leverage: number }) {
  const [st, setSt] = useState<State>({ kind: "idle" });
  const busy = st.kind === "busy";
  const { data: config } = useConfig();
  const caps = config?.demoTrade ?? null;
  const margin = caps ? BigInt(caps.marginUsdc) : DEFAULT_DEMO_MARGIN;

  const run = async () => {
    setSt({ kind: "busy", what: "try" });
    try {
      setSt({ kind: "done", r: await keeperPost<KDemoResult>("/demo/try", { market: symbol, side, leverage }) });
    } catch (e) {
      setSt({ kind: "error", message: demoErrorText(e, caps) });
    }
  };
  const refuse = async () => {
    setSt({ kind: "busy", what: "refused" });
    try {
      setSt({ kind: "refused", r: await keeperPost<KRefusedResult>("/demo/try-refused", { market: symbol }) });
    } catch (e) {
      setSt({ kind: "error", message: demoErrorText(e, caps) });
    }
  };

  return (
    <section className={s.demo} aria-labelledby="demo-title" data-testid="try-live">
      <div className={s.demoHead}>
        <div>
          <h2 id="demo-title" className={s.demoTitle}>
            No wallet? Try it live.
          </h2>
          <p className={ui.muted} data-testid="try-live-lede">
            The demo wallet opens a real {side} on {symbol} with {fmtMargin(margin)} of margin{FIXTURE ? " (simulated in preview)" : ` on ${SITE.networkLabel}`}, and shows you the signature.
          </p>
        </div>
        <div className={s.demoActions}>
          <button type="button" className={ui.btn} onClick={run} disabled={busy} data-testid="try-live-button">
            {st.kind === "busy" && st.what === "try" ? "Sending…" : "Try it live"}
          </button>
          <button type="button" className={ui.link} onClick={refuse} disabled={busy} data-testid="see-refusal">
            {st.kind === "busy" && st.what === "refused" ? "Sending…" : "See a refusal"}
          </button>
        </div>
      </div>

      {st.kind === "done" ? (
        <div className={s.demoResult} data-testid="demo-result">
          <p>
            Opened {st.r.market} {st.r.side === "long" ? "↑ long" : "↓ short"} with {fmtMargin(BigInt(st.r.marginUsdc))} of margin,{" "}
            {st.r.side === "long" ? "floor" : "ceiling"} <span className="num">{fmtPrice(fpToNumber(BigInt(st.r.floorPrice)), st.r.market)}</span>, paid{" "}
            <span className="num">{fmtUsd(BigInt(st.r.costUsdc), { mode: "ceil" })}</span>.
            {st.r.usedExistingSlot ? " It joined an existing floor: at this leverage the margin is below the $25 of notional a new one needs." : ""}
          </p>
          <p className={s.demoSig}>
            Signature {st.r.signatures[0] ? <TxLink sig={st.r.signatures[0]} n={10} /> : null}
          </p>
        </div>
      ) : null}
      {st.kind === "refused" ? (
        <div className={s.demoResult} data-testid="demo-refused">
          <p>
            Sent a {st.r.leverageTried}× buy on purpose. The program refused it
            {st.r.errorName ? (
              <>
                {" "}with <span className="num">{st.r.errorName}</span>: {ERROR_MESSAGES[st.r.errorName as UnwickedErrorName] ?? "see the transaction."}
              </>
            ) : (
              "."
            )}{" "}
            Nothing moved but the network fee.
          </p>
          <p className={s.demoSig}>
            Failed signature <TxLink sig={st.r.signature} n={10} /> · every refusal is listed on <Link href="/proof">Proof</Link>
          </p>
        </div>
      ) : null}
      {st.kind === "error" ? (
        <p className={s.demoError} role="alert">
          {st.message}
        </p>
      ) : null}
    </section>
  );
}
