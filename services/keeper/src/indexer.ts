/**
 * Event indexer. Two paths feed one `processTransaction`:
 *  - a logsSubscribe on the program (low latency),
 *  - a signature poll (fallback; catches whatever the socket missed).
 * Successful transactions yield the program's Anchor events; failed ones become
 * refusals with the custom error code mapped to its name (the scoreboard).
 */
import { type Address, getAddressDecoder } from "@solana/kit";
import idl from "@unwicked/sdk/idl" with { type: "json" };
import { UNWICKED_PROGRAM_ID, errorNameFromCode, extractCustomErrorCode } from "@unwicked/sdk";
import type { Store } from "./store.js";

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } } | { option: IdlType } | { vec: IdlType };
interface IdlField { name: string; type: IdlType }
interface IdlTypeDef {
  name: string;
  type: { kind: "struct"; fields: IdlField[] } | { kind: "enum"; variants: { name: string }[] };
}
interface IdlEvent { name: string; discriminator: number[] }

const addrDec = getAddressDecoder();
const typeDefs = new Map((idl.types as IdlTypeDef[]).map((t) => [t.name, t]));
const eventDefs = (idl.events as IdlEvent[]).map((e) => ({
  name: e.name,
  disc: Uint8Array.from(e.discriminator),
  def: typeDefs.get(e.name),
}));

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
  bytes(n: number) { const x = this.b.slice(this.off, this.off + n); this.off += n; return x; }
}

/** Decoded values are JSON-safe: 64/128-bit integers as decimal strings, pubkeys as base58. */
function readType(c: Cursor, t: IdlType): unknown {
  if (typeof t === "string") {
    switch (t) {
      case "u8": return c.u8();
      case "bool": return c.u8() !== 0;
      case "u16": return c.u16();
      case "i16": return c.i16();
      case "u32": return c.u32();
      case "i32": return c.i32();
      case "u64": return c.u64().toString();
      case "i64": return c.i64().toString();
      case "u128": { const lo = c.u64(); const hi = c.u64(); return ((hi << 64n) | lo).toString(); }
      case "i128": { const lo = c.u64(); const hi = c.i64(); return ((hi << 64n) | lo).toString(); }
      case "pubkey": return addrDec.decode(c.bytes(32));
      default: throw new Error(`unsupported IDL type ${t}`);
    }
  }
  if ("array" in t) {
    const [inner, n] = t.array;
    return Array.from({ length: n }, () => readType(c, inner));
  }
  if ("option" in t) return c.u8() ? readType(c, t.option) : null;
  if ("vec" in t) {
    const n = c.u32();
    return Array.from({ length: n }, () => readType(c, t.vec));
  }
  const def = typeDefs.get(t.defined.name);
  if (!def) throw new Error(`unknown IDL type ${t.defined.name}`);
  if (def.type.kind === "enum") return def.type.variants[c.u8()]?.name;
  return Object.fromEntries(def.type.fields.map((f) => [f.name, readType(c, f.type)]));
}

export interface DecodedEvent {
  name: string;
  data: Record<string, unknown>;
  /** Index of the "Program data:" line within the logs. */
  index: number;
}

/** Anchor events emitted by `programId` in a transaction's logs (CPI'd programs' data lines are ignored). */
export function decodeProgramEvents(logs: readonly string[], programId: string = UNWICKED_PROGRAM_ID): DecodedEvent[] {
  const stack: string[] = [];
  const out: DecodedEvent[] = [];
  logs.forEach((line, index) => {
    let m = /^Program (\w+) invoke \[\d+\]/.exec(line);
    if (m) { stack.push(m[1]!); return; }
    m = /^Program (\w+) (success|failed)/.exec(line);
    if (m) { stack.pop(); return; }
    if (stack[stack.length - 1] !== programId) return;
    const d = /^Program data: (\S+)/.exec(line);
    if (!d) return;
    let raw: Uint8Array;
    try { raw = Uint8Array.from(Buffer.from(d[1]!, "base64")); } catch { return; }
    const ev = eventDefs.find((e) => raw.length >= 8 && e.disc.every((b, i) => raw[i] === b));
    if (!ev || !ev.def || ev.def.type.kind !== "struct") return;
    try {
      const c = new Cursor(raw.subarray(8));
      const data = Object.fromEntries(ev.def.type.fields.map((f) => [f.name, readType(c, f.type)]));
      out.push({ name: ev.name, data, index });
    } catch {
      // truncated or from a newer IDL: skip the event rather than the whole transaction
    }
  });
  return out;
}

export interface RefusalInfo {
  errorCode: number | null;
  errorName: string | null;
  instruction: string | null;
  detail?: string;
}

/**
 * Turn a failed transaction into a refusal record. The code only counts when the
 * program that failed is ours (a CPI into Phoenix has its own error space).
 */
export function decodeRefusal(err: unknown, logs: readonly string[] | null | undefined, programId: string = UNWICKED_PROGRAM_ID): RefusalInfo {
  const lines = logs ?? [];
  let instruction: string | null = null;
  let failing: { program: string; code: number } | undefined;
  const stack: string[] = [];
  for (const line of lines) {
    let m = /^Program (\w+) invoke \[\d+\]/.exec(line);
    if (m) { stack.push(m[1]!); continue; }
    m = /^Program log: Instruction: (\w+)/.exec(line);
    if (m && stack[stack.length - 1] === programId) instruction = m[1]!;
    m = /^Program (\w+) failed: custom program error: (0x[0-9a-fA-F]+)/.exec(line);
    if (m) failing = { program: m[1]!, code: parseInt(m[2]!, 16) };
    if (/^Program \w+ (success|failed)/.test(line)) stack.pop();
  }
  let code: number | undefined;
  if (failing) code = failing.program === programId ? failing.code : undefined;
  else code = extractCustomErrorCode(err);
  const name = code === undefined ? undefined : errorNameFromCode(code);
  const foreign = failing && failing.program !== programId;
  return {
    errorCode: code ?? null,
    errorName: name ?? null,
    instruction,
    detail: name ? undefined : foreign ? `program ${failing!.program} failed: custom 0x${failing!.code.toString(16)}` : safeStringify(err),
  };
}

function safeStringify(x: unknown): string {
  try { return JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(x); } catch { return String(x); }
}

/**
 * A successful transaction whose only program instruction is `post_marks` (the devnet relay, every 8 s): it
 * emits nothing the indexer stores, so it is not worth a `getTransaction`.
 */
export function isRelayOnly(logs: readonly string[] | null | undefined): boolean {
  const ixs = (logs ?? []).filter((l) => l.startsWith("Program log: Instruction: "));
  return ixs.length === 1 && ixs[0] === "Program log: Instruction: PostMarks";
}

export interface IndexedTx {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
  logs: readonly string[] | null | undefined;
  feePayer?: string;
}

/** Store one transaction's events, or its refusal. Returns what was newly stored. */
export function processTransaction(store: Store, tx: IndexedTx, programId: string = UNWICKED_PROGRAM_ID): { events: number; refusal: boolean } {
  const logs = tx.logs ?? [];
  if (!logs.some((l) => l.startsWith(`Program ${programId} invoke`))) return { events: 0, refusal: false };
  if (tx.err) {
    const r = decodeRefusal(tx.err, logs, programId);
    const added = store.addRefusal({
      signature: tx.signature, slot: tx.slot, blockTime: tx.blockTime, errorCode: r.errorCode, errorName: r.errorName,
      instruction: r.instruction, signer: tx.feePayer, detail: r.detail,
    });
    return { events: 0, refusal: added };
  }
  let n = 0;
  for (const e of decodeProgramEvents(logs, programId)) {
    const series = typeof e.data.series === "string" ? e.data.series : undefined;
    if (store.addEvent({ signature: tx.signature, index: e.index, slot: tx.slot, blockTime: tx.blockTime, name: e.name, owner: tx.feePayer, series, data: e.data })) n++;
  }
  return { events: n, refusal: false };
}

// ------------------------------------------------------------------ service

/** The slice of Kit's RPC the indexer uses (typed loosely so tests can fake it). */
export interface IndexerRpc {
  getSignaturesForAddress(a: Address, cfg: Record<string, unknown>): { send(): Promise<{ signature: string; slot: bigint | number; err: unknown; blockTime: bigint | number | null }[]> };
  getTransaction(sig: string, cfg: Record<string, unknown>): { send(): Promise<{
    slot: bigint | number;
    blockTime: bigint | number | null;
    meta: { err: unknown; logMessages?: string[] | null } | null;
    transaction: { message: { accountKeys: string[] } };
  } | null> };
}
export interface IndexerSubs {
  logsNotifications(filter: { mentions: [Address] }, cfg: { commitment: string }): {
    subscribe(o: { abortSignal: AbortSignal }): Promise<AsyncIterable<{ context: { slot: bigint | number }; value: { signature: string; err: unknown; logs: string[] } }>>;
  };
}

const KV_LAST_SIG = "indexer.lastSignature";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Indexer {
  private abort = new AbortController();
  private seen = new Set<string>();
  constructor(
    private readonly rpc: IndexerRpc,
    private readonly subs: IndexerSubs | undefined,
    private readonly store: Store,
    private readonly log: (msg: string) => void = () => {},
    private readonly programId: Address = UNWICKED_PROGRAM_ID,
  ) {}

  /** Fetch a transaction and store it. Idempotent. */
  async ingestSignature(signature: string, hint?: { slot: number; err: unknown; logs: string[] }): Promise<void> {
    if (this.seen.has(signature)) return;
    if (hint && !hint.err && isRelayOnly(hint.logs)) {
      this.seen.add(signature);
      return;
    }
    let tx: Awaited<ReturnType<ReturnType<IndexerRpc["getTransaction"]>["send"]>> = null;
    for (let i = 0; i < 4 && !tx; i++) {
      try {
        tx = await this.rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
      } catch (e) {
        this.log(`getTransaction ${signature}: ${(e as Error).message}`);
      }
      if (!tx) await sleep(1_500);
    }
    this.seen.add(signature);
    if (this.seen.size > 5_000) this.seen.clear();
    if (tx) {
      processTransaction(this.store, {
        signature, slot: Number(tx.slot), blockTime: tx.blockTime === null ? null : Number(tx.blockTime),
        err: tx.meta?.err ?? null, logs: tx.meta?.logMessages, feePayer: tx.transaction.message.accountKeys[0],
      }, this.programId);
    } else if (hint) {
      processTransaction(this.store, { signature, slot: hint.slot, blockTime: null, err: hint.err, logs: hint.logs }, this.programId);
    }
  }

  /** Poll for signatures newer than the last one seen, oldest first. */
  async poll(): Promise<number> {
    const until = this.store.getKv(KV_LAST_SIG);
    const rows = await this.rpc
      .getSignaturesForAddress(this.programId, { limit: until ? 200 : 50, commitment: "confirmed", ...(until ? { until } : {}) })
      .send();
    if (rows.length === 0) return 0;
    for (const r of [...rows].reverse()) await this.ingestSignature(r.signature);
    this.store.setKv(KV_LAST_SIG, rows[0]!.signature);
    return rows.length;
  }

  /** Run the subscription (reconnecting) and the poll loop until `stop()`. */
  start(pollMs: number): void {
    const signal = this.abort.signal;
    void (async () => {
      while (!signal.aborted) {
        try {
          await this.poll();
        } catch (e) {
          this.log(`indexer poll: ${(e as Error).message}`);
        }
        await sleep(pollMs);
      }
    })();
    if (!this.subs) return;
    const subs = this.subs;
    void (async () => {
      let backoff = 1_000;
      while (!signal.aborted) {
        try {
          const it = await subs.logsNotifications({ mentions: [this.programId] }, { commitment: "confirmed" }).subscribe({ abortSignal: signal });
          backoff = 1_000;
          for await (const n of it) {
            await this.ingestSignature(n.value.signature, { slot: Number(n.context.slot), err: n.value.err, logs: n.value.logs });
          }
        } catch (e) {
          if (signal.aborted) return;
          this.log(`indexer subscription: ${(e as Error).message}; retry in ${backoff}ms`);
        }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    })();
  }

  stop(): void {
    this.abort.abort();
  }
}
