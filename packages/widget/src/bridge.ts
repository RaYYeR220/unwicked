/** Widget side of the protocol: a bridge to the host window, and a signer that asks the host to sign. */
import { RejectedError } from "./errors";
import { type HostMessage, type MessageLike, type Poster, type WidgetMessage, PROTOCOL_VERSION, acceptHostMessage, postTo } from "./protocol";
import type { TicketSigner } from "./types";

export interface BridgeOptions {
  /** `window.parent`, or a stand-in in tests. */
  parent: Poster | null;
  /** Origins that may talk to this widget. Empty: the bridge is silent and deaf. */
  origins: readonly string[];
  /** Where `message` events arrive (`window`). */
  win: Pick<Window, "addEventListener" | "removeEventListener">;
  /** How long to wait for the host to sign, ms. */
  signTimeoutMs?: number;
}

export interface Bridge {
  /** The host's address, once it has sent `unwicked:connect`. */
  readonly address: string | null;
  readonly signer: TicketSigner | null;
  /** Fires when the connected address changes. */
  subscribe(fn: () => void): () => void;
  send(msg: WidgetMessage): void;
  close(): void;
}

const toBase64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

const newId = (n: number) =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `s${Date.now().toString(36)}${n.toString(36)}${Math.random().toString(36).slice(2, 10)}`;

export function createBridge(o: BridgeOptions): Bridge {
  const listeners = new Set<() => void>();
  const pending = new Map<string, { resolve(sig: string): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let address: string | null = null;
  let seq = 0;

  const send = (msg: WidgetMessage) => postTo(o.parent, o.origins, msg);
  const notify = () => listeners.forEach((f) => f());

  const bridge: Bridge = {
    get address() {
      return address;
    },
    get signer() {
      if (!address) return null;
      const from = address;
      return {
        address: from,
        signAndSend: (tx: Uint8Array) =>
          new Promise<string>((resolve, reject) => {
            const id = newId(seq++);
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error("The host wallet did not answer. Nothing was sent."));
            }, o.signTimeoutMs ?? 120_000);
            pending.set(id, { resolve, reject, timer });
            send({ type: "unwicked:sign-request", id, tx: toBase64(tx) });
          }),
      };
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    send,
    close() {
      o.win.removeEventListener("message", onMessage);
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };

  function onMessage(e: Event) {
    const msg: HostMessage | null = acceptHostMessage(e as unknown as MessageLike, o.parent, o.origins);
    if (!msg) return;
    if (msg.type === "unwicked:connect") {
      if (address !== msg.address) {
        address = msg.address;
        notify();
      }
    } else if (msg.type === "unwicked:disconnect") {
      address = null;
      notify();
    } else {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === "unwicked:signed") p.resolve(msg.signature);
      else p.reject(new RejectedError(msg.reason ? `Declined: ${msg.reason}` : undefined));
    }
  }

  o.win.addEventListener("message", onMessage);
  if (o.origins.length > 0) send({ type: "unwicked:ready", version: PROTOCOL_VERSION });
  return bridge;
}
