"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { type QuoteEvent, listenToWidget, sendToWidget } from "@unwicked/widget/protocol";
import { useMark } from "@/lib/data";
import { fmtPrice } from "@/lib/format";
import { explainError } from "@/lib/tx";
import { useSender } from "@/lib/wallet/WalletProvider";
import { ui } from "@/components/ui";
import s from "./embed.module.css";

const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const REACT_SNIPPET = `import { ProtectedTicket, createKeeperSource } from "@unwicked/widget";

const source = createKeeperSource({ keeperUrl, phoenixUrl, chain }); // your RPC reads

<ProtectedTicket
  source={source}
  market="SOL"
  side="long"
  defaultLeverage={5}
  wallet={{ wallet, account }}          // a Wallet Standard wallet + account, or your own signer
  onQuote={(q) => track(q.maxLoss)}
  onSigned={(signature) => refreshPositions(signature)}
  theme={{ accent: "#5b3df5" }}        // optional: inherits your CSS variables by default
/>`;

const IFRAME_SNIPPET = `<iframe id="unwicked" title="Protected position"
  src="https://YOUR-UNWICKED-HOST/widget?market=SOL&side=long&leverage=5&origin=https://your.app"
  width="400" height="760" style="border:0"></iframe>

<script type="module">
  import { listenToWidget, sendToWidget } from "@unwicked/widget/protocol";
  const frame = document.getElementById("unwicked");
  const widgetOrigin = "https://YOUR-UNWICKED-HOST";

  listenToWidget({
    widgetOrigin,
    frame: () => frame.contentWindow,
    onReady: () => sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:connect", address: wallet.address }),
    onQuote: (q) => console.log(q.floor, q.maxLoss, q.fee, q.ceiling),
    async onSignRequest({ id, tx }) {
      try {
        const signature = await wallet.signAndSendTransaction(base64ToBytes(tx)); // your wallet
        sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:signed", id, signature });
      } catch {
        sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:rejected", id });
      }
    },
  });
</script>`;

interface Request {
  id: string;
  tx: string;
}

/** A sample host. It is not a real wallet: its "wallet" is the preview wallet from this app's header. */
export function EmbedDemo() {
  const sender = useSender();
  const { data: mark } = useMark("SOL", 4_000);
  const frame = useRef<HTMLIFrameElement>(null);
  const [origin, setOrigin] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuoteEvent | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [request, setRequest] = useState<Request | null>(null);
  const [ready, setReady] = useState(false);
  const [lev, setLev] = useState(5);

  useEffect(() => setOrigin(window.location.origin), []);
  const push = (line: string) => setLog((l) => [line, ...l].slice(0, 8));

  const src = useMemo(() => (origin ? `/widget?market=SOL&side=long&leverage=5&origin=${encodeURIComponent(origin)}` : null), [origin]);

  // widget -> host
  useEffect(() => {
    if (!origin) return;
    return listenToWidget({
      widgetOrigin: origin,
      frame: () => frame.current?.contentWindow,
      onReady: () => {
        setReady(true);
        push("ready");
      },
      onQuote: (q) => {
        setQuote(q);
        push(`quote ${q.market} ${q.side} ${q.leverage}x · max loss $${q.maxLoss}`);
      },
      onSignRequest: (m) => {
        setRequest({ id: m.id, tx: m.tx });
        push(`sign-request ${m.id}`);
      },
    });
  }, [origin]);

  // host -> widget: tell the frame which address is connected
  useEffect(() => {
    if (!origin || !ready) return;
    const w = frame.current?.contentWindow;
    sendToWidget(w, origin, sender ? { type: "unwicked:connect", address: sender.address } : { type: "unwicked:disconnect" });
  }, [origin, ready, sender]);

  const reply = (m: Parameters<typeof sendToWidget>[2]) => sendToWidget(frame.current?.contentWindow, origin!, m);

  const approve = async () => {
    if (!request) return;
    const { id, tx } = request;
    setRequest(null);
    if (!sender) {
      reply({ type: "unwicked:rejected", id, reason: "wallet not connected" });
      return;
    }
    try {
      const signature = await sender.signAndSend(fromBase64(tx));
      push(`signed ${signature.slice(0, 8)}…`);
      reply({ type: "unwicked:signed", id, signature });
    } catch (e) {
      push(`rejected: ${explainError(e).title}`);
      reply({ type: "unwicked:rejected", id, reason: explainError(e).title });
    }
  };
  const decline = () => {
    if (!request) return;
    reply({ type: "unwicked:rejected", id: request.id });
    push("rejected by the person");
    setRequest(null);
  };

  const m = mark?.price;
  const liq = m ? m * (1 - 0.9 / lev) : undefined;

  return (
    <>
      <p className={s.demoTag} data-testid="demo-host-label">
        Demo host. Not a wallet, not affiliated with one; it only shows where the ticket sits.
      </p>
      <div className={s.host} aria-label="Demo host app">
        <div className={s.hostBar}>
          <span className={s.hostDot} aria-hidden="true" />
          <span>Demo host · Perps</span>
          <span className={s.hostSpacer} />
          <span className={s.faint} data-testid="host-wallet">
            {sender ? `signing as ${sender.address.slice(0, 4)}…${sender.address.slice(-4)}` : "no wallet connected (use Connect wallet above)"}
          </span>
        </div>
        <div className={s.hostBody}>
          <section className={s.plain} aria-label="The host's own perp ticket">
            <h2>SOL-PERP</h2>
            <p className="num">{m ? fmtPrice(m, "SOL") : "…"}</p>
            <div className={ui.chips} role="group" aria-label="Plain ticket leverage">
              {[2, 5, 10, 20].map((l) => (
                <button key={l} type="button" className={`${ui.chip} ${ui.chipMono}`} aria-pressed={l === lev} onClick={() => setLev(l)}>
                  {l}×
                </button>
              ))}
            </div>
            <dl className={s.plainRows}>
              <div>
                <dt>Liquidation price</dt>
                <dd className="num">{liq ? fmtPrice(liq, "SOL") : "…"}</dd>
              </div>
              <div>
                <dt>Max loss</dt>
                <dd>the whole margin, plus funding</dd>
              </div>
            </dl>
            <button type="button" className={`${ui.btn} ${ui.block}`} disabled>
              Open perp (demo)
            </button>
          </section>

          <section className={s.slot} aria-label="Protected tab">
            <h2>Protected</h2>
            {src ? <iframe ref={frame} id="unwicked-frame" title="Protected SOL position" src={src} className={s.frame} data-testid="embed-frame" /> : null}
          </section>
        </div>

        <div className={s.hostFoot}>
          {request ? (
            <div className={s.approve} role="dialog" aria-label="Wallet request" data-testid="host-request">
              <strong>Wallet request</strong>
              <span>The protected ticket asks this wallet to sign one transaction ({Math.round((request.tx.length * 3) / 4)} bytes).</span>
              <span className={s.approveBtns}>
                <button type="button" className={`${ui.btn} ${ui.primary}`} onClick={approve} data-testid="host-approve">
                  Approve
                </button>
                <button type="button" className={ui.btn} onClick={decline} data-testid="host-decline">
                  Decline
                </button>
              </span>
            </div>
          ) : null}
          <div className={s.events}>
            <h3>Events the host received</h3>
            <p className="num" data-testid="host-last-quote">
              {quote ? `floor ${quote.floor} · max loss ${quote.maxLoss} · fee ${quote.fee} · ceiling ${quote.ceiling}` : "no quote yet"}
            </p>
            <ol data-testid="host-log">
              {log.map((l, i) => (
                <li key={`${i}-${l}`} className={s.faint}>
                  {l}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>

      <section className={s.snippets} aria-label="Integration">
        <h2>React</h2>
        <pre>
          <code>{REACT_SNIPPET}</code>
        </pre>
        <h2>Any page, with an iframe</h2>
        <pre>
          <code>{IFRAME_SNIPPET}</code>
        </pre>
        <p className={s.faint}>
          Messages the frame sends: <span className="num">unwicked:ready</span>, <span className="num">unwicked:quote</span>, <span className="num">unwicked:sign-request</span>. Messages the host
          sends: <span className="num">unwicked:connect</span>, <span className="num">unwicked:signed</span>, <span className="num">unwicked:rejected</span>. The frame only talks to the
          origins in <span className="num">?origin=</span>.
        </p>
      </section>
    </>
  );
}
