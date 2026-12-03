import type { Metadata } from "next";
import s from "./embed.module.css";

export const metadata: Metadata = { title: "Embed" };

export default function EmbedPage() {
  return (
    <div className={s.wrap}>
      <header className={s.head}>
        <h1>Embed</h1>
        <p>
          The protected ticket as a component a wallet or an app can drop in: the same quote, floor and max loss as the
          trade page, signed by the host&apos;s own wallet connection.
        </p>
      </header>
      <div className={s.host} aria-label="Sample wallet host">
        <div className={s.hostBar}>
          <span className={s.hostDot} aria-hidden="true" />
          <span>Sample wallet</span>
        </div>
        <div className={s.hostBody}>
          <div className={s.slot} data-testid="embed-slot">
            <p>The embeddable ticket mounts here.</p>
            <p className={s.faint}>
              <span className="num">&lt;ProtectedTicket market=&quot;SOL&quot; side=&quot;long&quot; /&gt;</span>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
