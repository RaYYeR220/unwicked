/**
 * The iframe message protocol. Pure and framework-free, so a host page can import `@unwicked/widget/protocol`
 * without React. Every message is a flat JSON object with a `type`; every inbound message is checked for
 * origin, source window and shape before anything reads it.
 */
import type { QuoteEvent } from "./quote";

export type { QuoteEvent };

export const PROTOCOL_VERSION = 1;

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
export const isAddress = (v: unknown): v is string => typeof v === "string" && v.length >= 32 && v.length <= 44 && B58.test(v);
export const isSignature = (v: unknown): v is string => typeof v === "string" && v.length >= 64 && v.length <= 90 && B58.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;

/** Widget -> host. */
export type WidgetMessage =
  | { type: "unwicked:ready"; version: number }
  | ({ type: "unwicked:quote" } & QuoteEvent)
  | { type: "unwicked:sign-request"; id: string; tx: string };

/** Host -> widget. */
export type HostMessage =
  | { type: "unwicked:connect"; address: string }
  | { type: "unwicked:disconnect" }
  | { type: "unwicked:signed"; id: string; signature: string }
  | { type: "unwicked:rejected"; id: string; reason?: string };

/** Plain ASCII origins only: lowercase host of letters, digits, dots and hyphens, optional port. Rules out `;`, `'`, `,` and friends that a URL parser tolerates. */
const STRICT_ORIGIN = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;

/**
 * Parse an `?origin=` value: one or more comma-separated exact origins (scheme + host + port).
 * A wildcard, "null", a path or a non-http(s) scheme is dropped, so an empty result means "talk to nobody".
 */
export function parseOrigins(param: string | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of (param ?? "").split(",")) {
    const s = raw.trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if ((u.protocol === "https:" || u.protocol === "http:") && u.origin === s && STRICT_ORIGIN.test(s) && !out.includes(s)) out.push(s);
    } catch {
      // not an origin: dropped
    }
  }
  return out;
}

/**
 * The `Content-Security-Policy` value for `/widget`: only the origins in `?origin=` may frame it, and nobody may when
 * the parameter is missing or invalid. `allowEnv` (the `WIDGET_FRAME_ANCESTORS` setting, space or comma separated)
 * narrows the requested origins to the ones the operator allows.
 */
export function frameAncestors(originParam: string | null | undefined, allowEnv?: string | null): string {
  let origins = parseOrigins(originParam);
  const envSet = (allowEnv ?? "").trim() !== "";
  const allowed = parseOrigins((allowEnv ?? "").trim().replace(/\s+/g, ","));
  // a set but unusable allowlist fails closed
  if (envSet) origins = origins.filter((o) => allowed.includes(o));
  return `frame-ancestors ${origins.length > 0 ? origins.join(" ") : "'none'"}`;
}

export const isAllowedOrigin = (origin: string, allow: readonly string[]) => allow.includes(origin);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validate a message the host sent to the widget. Null for anything that is not exactly one of ours. */
export function parseHostMessage(data: unknown): HostMessage | null {
  if (!isObj(data) || typeof data.type !== "string") return null;
  switch (data.type) {
    case "unwicked:connect":
      return isAddress(data.address) ? { type: data.type, address: data.address } : null;
    case "unwicked:disconnect":
      return { type: data.type };
    case "unwicked:signed":
      return isId(data.id) && isSignature(data.signature) ? { type: data.type, id: data.id, signature: data.signature } : null;
    case "unwicked:rejected":
      return isId(data.id)
        ? { type: data.type, id: data.id, ...(typeof data.reason === "string" ? { reason: data.reason.slice(0, 200) } : {}) }
        : null;
    default:
      return null;
  }
}

const isDec = (v: unknown): v is string => typeof v === "string" && /^-?\d{1,15}(\.\d{1,12})?$/.test(v);

/** Validate a message the widget sent to the host. */
export function parseWidgetMessage(data: unknown): WidgetMessage | null {
  if (!isObj(data) || typeof data.type !== "string") return null;
  switch (data.type) {
    case "unwicked:ready":
      return typeof data.version === "number" ? { type: data.type, version: data.version } : null;
    case "unwicked:quote":
      if (
        typeof data.market === "string" &&
        (data.side === "long" || data.side === "short") &&
        typeof data.leverage === "number" &&
        typeof data.series === "string" &&
        isDec(data.floor) &&
        isDec(data.maxLoss) &&
        isDec(data.fee) &&
        isDec(data.ceiling) &&
        typeof data.settlesAt === "number"
      ) {
        return {
          type: data.type,
          market: data.market,
          side: data.side,
          leverage: data.leverage,
          series: data.series,
          floor: data.floor,
          maxLoss: data.maxLoss,
          fee: data.fee,
          ceiling: data.ceiling,
          settlesAt: data.settlesAt,
        };
      }
      return null;
    case "unwicked:sign-request":
      return isId(data.id) && typeof data.tx === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(data.tx) ? { type: data.type, id: data.id, tx: data.tx } : null;
    default:
      return null;
  }
}

/** A window-like target `postMessage` can be called on. */
export interface Poster {
  postMessage(message: unknown, targetOrigin: string): void;
}

/**
 * Post to every allowed origin. `targetOrigin` makes the browser drop the message unless the receiving window
 * really is at that origin, so a framed page on any other origin sees nothing.
 */
export function postTo(target: Poster | null | undefined, origins: readonly string[], msg: WidgetMessage | HostMessage): void {
  if (!target) return;
  for (const o of origins) target.postMessage(msg, o);
}

/** A message event as far as validation cares. */
export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

/** The checked message from the host, or null (wrong origin, wrong window, wrong shape). */
export function acceptHostMessage(e: MessageLike, parent: unknown, allow: readonly string[]): HostMessage | null {
  if (!isAllowedOrigin(e.origin, allow) || e.source !== parent) return null;
  return parseHostMessage(e.data);
}

export interface WidgetListener {
  /** Origin the iframe is served from, e.g. "https://unwicked.example". */
  widgetOrigin: string;
  /** The iframe element's contentWindow; messages from any other window are ignored. */
  frame: () => Window | null | undefined;
  onReady?(m: Extract<WidgetMessage, { type: "unwicked:ready" }>): void;
  onQuote?(m: Extract<WidgetMessage, { type: "unwicked:quote" }>): void;
  onSignRequest?(m: Extract<WidgetMessage, { type: "unwicked:sign-request" }>): void;
}

/** Host side: listen for the widget's messages, validated. Returns the cleanup. */
export function listenToWidget(l: WidgetListener, win: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  const handler = (e: Event) => {
    const m = e as unknown as MessageEvent;
    if (m.origin !== l.widgetOrigin || m.source !== l.frame()) return;
    const msg = parseWidgetMessage(m.data);
    if (!msg) return;
    if (msg.type === "unwicked:ready") l.onReady?.(msg);
    else if (msg.type === "unwicked:quote") l.onQuote?.(msg);
    else l.onSignRequest?.(msg);
  };
  win.addEventListener("message", handler);
  return () => win.removeEventListener("message", handler);
}

/** Host side: send a message into the iframe, addressed to the widget's origin only. */
export function sendToWidget(frame: Window | null | undefined, widgetOrigin: string, msg: HostMessage): void {
  frame?.postMessage(msg, widgetOrigin);
}
