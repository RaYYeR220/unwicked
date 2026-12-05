/**
 * Program event decoders: Anchor `emit!` events arrive as `Program data: <base64>` log lines holding the
 * 8-byte event discriminator and the Borsh fields. Decoding is driven by the IDL, so every event in the
 * IDL decodes; the interfaces below give the shapes of the ones a client usually reads.
 *
 * Integers of 64 bits and more are `bigint`, `pubkey` fields are base58 addresses, `[u8; N]` fields are
 * `Uint8Array`, field names are camelCase.
 */
import { type Address, getAddressDecoder } from "@solana/kit";
import { UNWICKED_PROGRAM_ID } from "./constants.js";
import { idl } from "./idl.js";

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } } | { option: IdlType } | { vec: IdlType };
interface IdlField { name: string; type: IdlType }
interface IdlTypeDef {
  name: string;
  type: { kind: "struct"; fields: IdlField[] } | { kind: "enum"; variants: { name: string }[] };
}

const addrDec = getAddressDecoder();
const typeDefs = new Map((idl.types as unknown as IdlTypeDef[]).map((t) => [t.name, t]));
const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

const eventDefs = (idl.events as { name: string; discriminator: number[] }[]).map((e) => {
  const def = typeDefs.get(e.name);
  if (!def || def.type.kind !== "struct") throw new Error(`event ${e.name} has no struct type in the IDL`);
  return { name: e.name, disc: Uint8Array.from(e.discriminator), fields: def.type.fields };
});
/** Names of every event the program emits, in IDL order. */
export const EVENT_NAMES: readonly string[] = eventDefs.map((e) => e.name);

class Cursor {
  off = 0;
  private v: DataView;
  constructor(private b: Uint8Array) {
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8() { return this.v.getUint8(this.off++); }
  u16() { const x = this.v.getUint16(this.off, true); this.off += 2; return x; }
  i16() { const x = this.v.getInt16(this.off, true); this.off += 2; return x; }
  u32() { const x = this.v.getUint32(this.off, true); this.off += 4; return x; }
  i32() { const x = this.v.getInt32(this.off, true); this.off += 4; return x; }
  u64() { const x = this.v.getBigUint64(this.off, true); this.off += 8; return x; }
  i64() { const x = this.v.getBigInt64(this.off, true); this.off += 8; return x; }
  bytes(n: number) {
    if (this.off + n > this.b.length) throw new RangeError("event data truncated");
    const x = this.b.slice(this.off, this.off + n);
    this.off += n;
    return x;
  }
}

function read(c: Cursor, t: IdlType): unknown {
  if (typeof t === "string") {
    switch (t) {
      case "u8": return c.u8();
      case "bool": return c.u8() !== 0;
      case "u16": return c.u16();
      case "i16": return c.i16();
      case "u32": return c.u32();
      case "i32": return c.i32();
      case "u64": return c.u64();
      case "i64": return c.i64();
      case "u128": { const lo = c.u64(); const hi = c.u64(); return (hi << 64n) | lo; }
      case "i128": { const lo = c.u64(); const hi = c.i64(); return (hi << 64n) | lo; }
      case "pubkey": return addrDec.decode(c.bytes(32));
      default: throw new Error(`unsupported IDL type ${t}`);
    }
  }
  if ("array" in t) {
    const [inner, n] = t.array;
    if (inner === "u8") return c.bytes(n);
    return Array.from({ length: n }, () => read(c, inner));
  }
  if ("option" in t) return c.u8() ? read(c, t.option) : null;
  if ("vec" in t) return Array.from({ length: c.u32() }, () => read(c, t.vec));
  const def = typeDefs.get(t.defined.name);
  if (!def) throw new Error(`unknown IDL type ${t.defined.name}`);
  if (def.type.kind === "enum") return def.type.variants[c.u8()]?.name;
  return Object.fromEntries(def.type.fields.map((f) => [camel(f.name), read(c, f.type)]));
}

// ------------------------------------------------------------------ shapes

export interface BoughtEvent { series: Address; idx: number; side: number; qty: bigint; cost: bigint; model: bigint; mark: bigint }
export interface ClosedEvent { series: Address; idx: number; side: number; qty: bigint; proceeds: bigint; model: bigint; mark: bigint }
export interface HedgedEvent {
  market: Address;
  /** Signed base lots (long > 0) before and after the order, and the target from the series caches. */
  before: bigint; after: bigint; target: bigint;
  mark: bigint; lots: bigint; reduceOnly: boolean; slot: bigint;
}
export interface HedgeSyncedEvent { market: Address; baseLots: bigint; slot: bigint }
export interface CollateralMovedEvent {
  amount: bigint; toPhoenix: boolean; sub: number; arrived: bigint; returned: bigint; pendingWithdrawUsdc: bigint;
}
export interface CollateralSweptEvent { unwrapped: bigint; returned: bigint; pendingWithdrawUsdc: bigint }
export interface SampleRecordedEvent { series: Address; mark: bigint; markSlot: bigint; samples: number; bucket: bigint; ts: bigint }
export interface SettledEvent { series: Address; settlePrice: bigint; samples: number; totalPayout: bigint }
export interface RedeemedEvent { series: Address; idx: number; side: number; qty: bigint; payout: bigint; settlePrice: bigint }
export interface SeriesUpdatedEvent {
  series: Address; mark: bigint; netDeltaFp: bigint; liabilityUsdc: bigint; stressUpUsdc: bigint; stressDownUsdc: bigint; slot: bigint;
}
export interface NavRefreshedEvent {
  navUsdc: bigint; idleUsdc: bigint; phoenixEquityUsdc: bigint; liabilityUsdc: bigint; pendingPayouts: bigint; stressLossUsdc: bigint; slot: bigint;
}
export interface DepositedEvent { user: Address; usdcAmount: bigint; shares: bigint; navUsdc: bigint; shareSupply: bigint }
/** Devnet build: `MarksPosted.marks[i]`. */
export interface PostedMark { assetIndex: number; markTicks: bigint; sourceSlot: bigint }
/** Devnet build: the devnet slot of the post and the marks written. */
export interface MarksPostedEvent { slot: bigint; marks: PostedMark[] }
export interface MarkMirrorInitializedEvent { mirror: Address; relayer: Address }
export interface MarkRelayerSetEvent { relayer: Address }
export interface WithdrawnEvent { user: Address; shares: bigint; usdcAmount: bigint; navUsdc: bigint; shareSupply: bigint }

/** Typed shapes by event name; events not listed (admin and setup events) decode to a plain record. */
export interface EventShapes {
  Bought: BoughtEvent;
  Closed: ClosedEvent;
  Hedged: HedgedEvent;
  HedgeSynced: HedgeSyncedEvent;
  CollateralMoved: CollateralMovedEvent;
  CollateralSwept: CollateralSweptEvent;
  SampleRecorded: SampleRecordedEvent;
  Settled: SettledEvent;
  Redeemed: RedeemedEvent;
  SeriesUpdated: SeriesUpdatedEvent;
  NavRefreshed: NavRefreshedEvent;
  Deposited: DepositedEvent;
  Withdrawn: WithdrawnEvent;
  MarksPosted: MarksPostedEvent;
  MarkMirrorInitialized: MarkMirrorInitializedEvent;
  MarkRelayerSet: MarkRelayerSetEvent;
}

export type UnwickedEvent = {
  [K in keyof EventShapes]: { name: K; data: EventShapes[K] };
}[keyof EventShapes] | { name: Exclude<string, keyof EventShapes>; data: Record<string, unknown> };

export interface DecodedLogEvent {
  name: string;
  data: Record<string, unknown>;
}

/** Decode one event from its raw bytes (discriminator + Borsh). Undefined when the discriminator is not ours. */
export function decodeEvent(raw: Uint8Array): DecodedLogEvent | undefined {
  if (raw.length < 8) return undefined;
  const ev = eventDefs.find((e) => e.disc.every((b, i) => raw[i] === b));
  if (!ev) return undefined;
  const c = new Cursor(raw.subarray(8));
  return { name: ev.name, data: Object.fromEntries(ev.fields.map((f) => [camel(f.name), read(c, f.type)])) };
}

/** Decode a `Program data: <base64>` log line. Undefined when it is not a program event. */
export function decodeEventLog(line: string): DecodedLogEvent | undefined {
  const m = /^Program data: (\S+)/.exec(line);
  if (!m) return undefined;
  let raw: Uint8Array;
  try { raw = Uint8Array.from(atob(m[1]!), (ch) => ch.charCodeAt(0)); } catch { return undefined; }
  try { return decodeEvent(raw); } catch { return undefined; }
}

export interface TxEvent extends DecodedLogEvent {
  /** Index of the `Program data:` line in the logs. */
  index: number;
}

/**
 * Every event `programId` emitted in a transaction's logs, in order. Data lines of other programs (the
 * Phoenix CPIs) are skipped by following the invoke/return stack; events from a failed instruction are
 * not in the logs of a successful transaction, and a truncated or unknown line is ignored.
 */
export function decodeTxEvents(logs: readonly string[], programId: string = UNWICKED_PROGRAM_ID): TxEvent[] {
  const stack: string[] = [];
  const out: TxEvent[] = [];
  logs.forEach((line, index) => {
    let m = /^Program (\w+) invoke \[\d+\]/.exec(line);
    if (m) { stack.push(m[1]!); return; }
    m = /^Program (\w+) (success|failed)/.exec(line);
    if (m) { stack.pop(); return; }
    if (stack[stack.length - 1] !== programId) return;
    const ev = decodeEventLog(line);
    if (ev) out.push({ ...ev, index });
  });
  return out;
}

/** Narrowing helper: the events of one name, typed. */
export function eventsNamed<K extends keyof EventShapes>(events: readonly DecodedLogEvent[], name: K): EventShapes[K][] {
  return events.filter((e) => e.name === name).map((e) => e.data as unknown as EventShapes[K]);
}
