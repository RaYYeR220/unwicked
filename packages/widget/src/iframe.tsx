import { useEffect, useMemo, useRef, useState } from "react";
import { type Bridge, createBridge } from "./bridge";
import { parseOrigins } from "./protocol";
import { ProtectedTicket, type ProtectedTicketProps } from "./ProtectedTicket";
import type { QuoteEvent } from "./quote";
import type { TicketSigner } from "./types";

export interface IframeTicketProps extends Omit<ProtectedTicketProps, "wallet" | "onQuote" | "onSigned"> {
  /** The `?origin=` value: comma-separated exact origins that may talk to this frame. */
  origins: string | null | undefined;
}

/**
 * The ticket as a framed page: quotes and sign requests go to the parent window (only to an allowed origin),
 * and the host's `unwicked:connect` supplies the address. The frame never holds a key.
 */
export function IframeTicket({ origins: param, ...rest }: IframeTicketProps) {
  const origins = useMemo(() => parseOrigins(param), [param]);
  const [bridge, setBridge] = useState<Bridge | null>(null);
  const [signer, setSigner] = useState<TicketSigner | null>(null);
  // the latest quote, re-sent when a new bridge comes up after the quote was first printed
  const latest = useRef<QuoteEvent | null>(null);

  useEffect(() => {
    const parent = window.parent !== window ? window.parent : null;
    const b = createBridge({ parent, origins, win: window });
    setBridge(b);
    if (latest.current) b.send({ type: "unwicked:quote", ...latest.current });
    const sync = () => setSigner(b.signer);
    const off = b.subscribe(sync);
    return () => {
      off();
      b.close();
      setBridge(null);
      setSigner(null);
    };
  }, [origins]);

  return (
    <>
      {origins.length === 0 ? (
        <p className="uw-faint" role="status" data-testid="uw-no-origin" style={{ padding: 8 }}>
          No host origin set: this frame stays silent and cannot sign. Add <code>?origin=https://your.app</code>.
        </p>
      ) : null}
      <ProtectedTicket
        {...rest}
        wallet={signer}
        connectLabel="Connect a wallet in the app to open"
        onQuote={(ev) => {
          latest.current = ev;
          bridge?.send({ type: "unwicked:quote", ...ev });
        }}
      />
    </>
  );
}
