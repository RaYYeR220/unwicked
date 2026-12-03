/** Persistence: one interface, a SQLite implementation (node:sqlite) and an in-memory one for tests. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ActivityType = "hedge" | "refusal" | "settle" | "trade";
export const ACTIVITY_TYPES: readonly ActivityType[] = ["hedge", "refusal", "settle", "trade"];

/** Which activity bucket a program event belongs to (undefined = stored but not listed). */
export function categoryOfEvent(name: string): ActivityType | undefined {
  // trade = what holders do with their positions; hedge = the vault's Phoenix hedge; settle = the keeper's sampling and the series settling
  if (name === "Bought" || name === "Closed" || name === "Redeemed") return "trade";
  if (name === "Hedged" || name === "HedgeSynced") return "hedge";
  if (name === "Settled" || name === "SampleRecorded") return "settle";
  return undefined;
}

/** Events that change a holder's token balance: Bought adds, Closed and Redeemed burn. */
const POSITION_EVENTS = ["Bought", "Closed", "Redeemed"];

export interface NewEvent {
  signature: string;
  /** Position of the event inside the transaction's logs. */
  index: number;
  slot: number;
  blockTime: number | null;
  name: string;
  /** Fee payer / signer of the transaction (the position owner for trades). */
  owner?: string;
  series?: string;
  data: Record<string, unknown>;
}

export interface NewRefusal {
  signature: string;
  slot: number;
  blockTime: number | null;
  errorCode: number | null;
  errorName: string | null;
  instruction: string | null;
  signer?: string;
  /** Raw failure text when the code is not one of ours. */
  detail?: string;
}

export interface ActivityRow {
  id: number;
  type: ActivityType;
  name: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  owner?: string;
  series?: string;
  data: Record<string, unknown>;
}

export interface PositionRow {
  series: string;
  strikeIdx: number;
  side: number;
  /** Bought minus Closed and Redeemed, 1e-8 units. */
  qty: string;
}

export interface Store {
  addEvent(e: NewEvent): boolean;
  addRefusal(r: NewRefusal): boolean;
  activity(type: ActivityType | undefined, limit: number): ActivityRow[];
  positions(owner: string): PositionRow[];
  refusalCounts(): { errorName: string; count: number }[];
  getKv(key: string): string | undefined;
  setKv(key: string, value: string): void;
  /** Atomically take one demo slot for `ip` on `day` (UTC date); false when either cap is reached. */
  demoReserve(day: string, ip: string, perIp: number, global: number): boolean;
  /** Give a reserved slot back (the request failed before spending anything). */
  demoRelease(day: string, ip: string): void;
  close(): void;
}

// ------------------------------------------------------------------ memory

export class MemoryStore implements Store {
  private events: (Omit<ActivityRow, "type"> & { key: string; type?: ActivityType })[] = [];
  private refusals: (ActivityRow & { errorName: string })[] = [];
  private kv = new Map<string, string>();
  private demo = new Map<string, number>();
  private seq = 0;

  addEvent(e: NewEvent): boolean {
    const key = `${e.signature}:${e.index}`;
    if (this.events.some((x) => x.key === key)) return false;
    this.events.push({
      id: ++this.seq, key, type: categoryOfEvent(e.name), name: e.name, signature: e.signature,
      slot: e.slot, blockTime: e.blockTime, owner: e.owner, series: e.series, data: e.data,
    });
    return true;
  }
  addRefusal(r: NewRefusal): boolean {
    if (this.refusals.some((x) => x.signature === r.signature)) return false;
    this.refusals.push({
      id: ++this.seq, type: "refusal", name: r.errorName ?? "UnknownError", errorName: r.errorName ?? "UnknownError",
      signature: r.signature, slot: r.slot, blockTime: r.blockTime, owner: r.signer,
      data: { errorCode: r.errorCode, instruction: r.instruction, detail: r.detail },
    });
    return true;
  }
  activity(type: ActivityType | undefined, limit: number): ActivityRow[] {
    const listed: ActivityRow[] = this.events
      .filter((e): e is typeof e & { type: ActivityType } => e.type !== undefined)
      .map(({ key: _key, ...r }) => r);
    return [...listed, ...this.refusals.map(({ errorName: _n, ...r }) => r)]
      .filter((r) => !type || r.type === type)
      .sort((a, b) => b.slot - a.slot || b.id - a.id)
      .slice(0, limit);
  }
  positions(owner: string): PositionRow[] {
    const m = new Map<string, PositionRow>();
    for (const e of this.events) {
      if (e.owner !== owner || !POSITION_EVENTS.includes(e.name)) continue;
      const k = `${e.data.series}:${e.data.idx}:${e.data.side}`;
      const cur = m.get(k) ?? { series: String(e.data.series), strikeIdx: Number(e.data.idx), side: Number(e.data.side), qty: "0" };
      const d = BigInt(String(e.data.qty)) * (e.name === "Bought" ? 1n : -1n); // Closed and Redeemed burn the tokens
      cur.qty = (BigInt(cur.qty) + d).toString();
      m.set(k, cur);
    }
    return [...m.values()].filter((p) => BigInt(p.qty) > 0n);
  }
  refusalCounts() {
    const c = new Map<string, number>();
    for (const r of this.refusals) c.set(r.errorName, (c.get(r.errorName) ?? 0) + 1);
    return [...c].map(([errorName, count]) => ({ errorName, count })).sort((a, b) => b.count - a.count);
  }
  getKv = (k: string) => this.kv.get(k);
  setKv = (k: string, v: string) => void this.kv.set(k, v);
  demoReserve(day: string, ip: string, perIp: number, global: number): boolean {
    const g = this.demo.get(`${day}|*`) ?? 0;
    const i = this.demo.get(`${day}|${ip}`) ?? 0;
    if (i >= perIp || g >= global) return false;
    this.demo.set(`${day}|*`, g + 1);
    this.demo.set(`${day}|${ip}`, i + 1);
    return true;
  }
  demoRelease(day: string, ip: string): void {
    for (const k of [`${day}|*`, `${day}|${ip}`]) this.demo.set(k, Math.max(0, (this.demo.get(k) ?? 0) - 1));
  }
  close() {}
}

// ------------------------------------------------------------------ sqlite

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL, idx INTEGER NOT NULL, slot INTEGER NOT NULL, block_time INTEGER,
  name TEXT NOT NULL, category TEXT, owner TEXT, series TEXT, data TEXT NOT NULL,
  UNIQUE(signature, idx)
);
CREATE INDEX IF NOT EXISTS events_owner ON events(owner, name);
CREATE INDEX IF NOT EXISTS events_cat ON events(category, slot);
CREATE TABLE IF NOT EXISTS refusals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL UNIQUE, slot INTEGER NOT NULL, block_time INTEGER,
  error_code INTEGER, error_name TEXT, instruction TEXT, signer TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS refusals_slot ON refusals(slot);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS demo_usage (day TEXT NOT NULL, ip TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(day, ip));
`;

type Row = Record<string, unknown>;

export class SqliteStore implements Store {
  private db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  addEvent(e: NewEvent): boolean {
    const r = this.db
      .prepare(
        "INSERT OR IGNORE INTO events(signature, idx, slot, block_time, name, category, owner, series, data) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(e.signature, e.index, e.slot, e.blockTime, e.name, categoryOfEvent(e.name) ?? null, e.owner ?? null, e.series ?? null, JSON.stringify(e.data));
    return Number(r.changes) > 0;
  }

  addRefusal(r: NewRefusal): boolean {
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO refusals(signature, slot, block_time, error_code, error_name, instruction, signer, detail) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(r.signature, r.slot, r.blockTime, r.errorCode, r.errorName, r.instruction, r.signer ?? null, r.detail ?? null);
    return Number(res.changes) > 0;
  }

  activity(type: ActivityType | undefined, limit: number): ActivityRow[] {
    const out: ActivityRow[] = [];
    if (type !== "refusal") {
      const rows = this.db
        .prepare(
          `SELECT * FROM events WHERE category IS NOT NULL ${type ? "AND category = ?" : ""} ORDER BY slot DESC, id DESC LIMIT ?`,
        )
        .all(...(type ? [type, limit] : [limit])) as Row[];
      for (const r of rows) {
        out.push({
          id: Number(r.id), type: r.category as ActivityType, name: String(r.name), signature: String(r.signature),
          slot: Number(r.slot), blockTime: r.block_time === null ? null : Number(r.block_time),
          owner: (r.owner as string | null) ?? undefined, series: (r.series as string | null) ?? undefined,
          data: JSON.parse(String(r.data)),
        });
      }
    }
    if (!type || type === "refusal") {
      const rows = this.db.prepare("SELECT * FROM refusals ORDER BY slot DESC, id DESC LIMIT ?").all(limit) as Row[];
      for (const r of rows) {
        out.push({
          id: Number(r.id), type: "refusal", name: String(r.error_name ?? "UnknownError"), signature: String(r.signature),
          slot: Number(r.slot), blockTime: r.block_time === null ? null : Number(r.block_time),
          owner: (r.signer as string | null) ?? undefined,
          data: { errorCode: r.error_code, instruction: r.instruction, detail: r.detail },
        });
      }
    }
    return out.sort((a, b) => b.slot - a.slot || b.id - a.id).slice(0, limit);
  }

  positions(owner: string): PositionRow[] {
    const rows = this.db
      .prepare(`SELECT name, data FROM events WHERE owner = ? AND name IN (${POSITION_EVENTS.map((n) => `'${n}'`).join(",")})`)
      .all(owner) as Row[];
    const m = new Map<string, PositionRow>();
    for (const r of rows) {
      const d = JSON.parse(String(r.data)) as Record<string, unknown>;
      const k = `${d.series}:${d.idx}:${d.side}`;
      const cur = m.get(k) ?? { series: String(d.series), strikeIdx: Number(d.idx), side: Number(d.side), qty: "0" };
      cur.qty = (BigInt(cur.qty) + BigInt(String(d.qty)) * (r.name === "Bought" ? 1n : -1n)).toString();
      m.set(k, cur);
    }
    return [...m.values()].filter((p) => BigInt(p.qty) > 0n);
  }

  refusalCounts() {
    const rows = this.db
      .prepare("SELECT COALESCE(error_name,'UnknownError') AS n, COUNT(*) AS c FROM refusals GROUP BY n ORDER BY c DESC")
      .all() as Row[];
    return rows.map((r) => ({ errorName: String(r.n), count: Number(r.c) }));
  }

  getKv(key: string) {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
    return r ? String(r.value) : undefined;
  }
  setKv(key: string, value: string) {
    this.db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  demoReserve(day: string, ip: string, perIp: number, global: number): boolean {
    const get = this.db.prepare("SELECT n FROM demo_usage WHERE day = ? AND ip = ?");
    const bump = this.db.prepare(
      "INSERT INTO demo_usage(day, ip, n) VALUES (?, ?, 1) ON CONFLICT(day, ip) DO UPDATE SET n = n + 1",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const g = Number((get.get(day, "*") as Row | undefined)?.n ?? 0);
      const i = Number((get.get(day, ip) as Row | undefined)?.n ?? 0);
      if (i >= perIp || g >= global) {
        this.db.exec("ROLLBACK");
        return false;
      }
      bump.run(day, "*");
      bump.run(day, ip);
      this.db.exec("COMMIT");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  demoRelease(day: string, ip: string): void {
    const dec = this.db.prepare("UPDATE demo_usage SET n = MAX(0, n - 1) WHERE day = ? AND ip = ?");
    dec.run(day, "*");
    dec.run(day, ip);
  }

  close() {
    this.db.close();
  }
}
