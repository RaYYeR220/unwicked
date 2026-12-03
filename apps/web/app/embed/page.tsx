import type { Metadata } from "next";
import { EmbedDemo } from "./EmbedDemo";
import s from "./embed.module.css";

export const metadata: Metadata = { title: "Embed" };

export default function EmbedPage() {
  return (
    <div className={s.wrap}>
      <header className={s.head}>
        <h1>Embed</h1>
        <p>
          The protected ticket inside someone else&apos;s app. Below is a demo host, a stand-in for a wallet&apos;s perps tab, with the ticket framed next to the
          host&apos;s own plain perp ticket. The host keeps the keys: the frame builds the transaction and asks the host to sign it.
        </p>
      </header>
      <EmbedDemo />
    </div>
  );
}
