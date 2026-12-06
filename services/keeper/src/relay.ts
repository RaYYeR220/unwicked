/**
 * Devnet mark relay (N7). Every `RELAY_INTERVAL_MS` the keeper reads the Phoenix PerpAssetMap entries of the
 * registered markets from MAINNET (read-only, as few calls as possible) and posts every entry that advanced in
 * one `post_marks` on devnet. Fail closed: an entry that is stale, did not advance, changed identity or could not
 * be read freshly is left out, so its devnet mark ages and sales for it halt.
 *
 * `post_marks` reverts the whole call when one entry is refused, so every entry is checked here first
 * (`selectPostable`: step bound, advanced source slot, immutable static fields, mark age) and the transaction is
 * simulated before it is sent; if the program still refuses the batch, entries are tried one at a time and only
 * the ones it accepts are posted.
 */
import type { Address, GetAccountInfoApi, GetSlotApi, Rpc, TransactionSigner } from "@solana/kit";
import {
  MARK_MIRROR_ADDRESS,
  type Market,
  type MapMarkEntry,
  type MarkPost,
  PHOENIX_PROD,
  errorNameFromCode,
  extractCustomErrorCode,
  fetchMarkMirror,
  marketSymbol,
  mirrorEntryOf,
  parsePhoenixGlobalConfig,
  postMarksTx,
  readMapMarks,
  selectPostable,
} from "@unwicked/sdk";
import type { Chain } from "./chain.js";
import { sanitizeError } from "./sanitize.js";

/** A mainnet read whose `context.slot` trails the node's own `getSlot` by more than this is a lagging node (about 16 s). */
export const MAX_READ_LAG_SLOTS = 40n;
/** Fewer mainnet slots than this behind the highest one ever seen is a node going backwards. */
const MAX_SLOT_REGRESSION = 10n;
/**
 * A 429 backs off 4 s at first (under one 8 s relay interval, so the next tick reads again), doubling to 30 s.
 * The program's mark window is 50 slots, about 20 s: a longer pause would let every mark lapse.
 */
export const BACKOFF_MIN_MS = 4_000;
export const BACKOFF_MAX_MS = 30_000;
/** An entry the program keeps refusing is left out for 30 s, doubling per refusal up to 10 min, so it does not cost a round of simulations every tick. */
const COOLDOWN_MIN_MS = 30_000;
const COOLDOWN_MAX_MS = 600_000;

export type RelayMarketResult = "posted" | "skipped" | "unread";

export interface RelayMarketStatus {
  symbol: string;
  assetIndex: number;
  result: RelayMarketResult;
  reason?: string;
  /** Mainnet slot of Phoenix's current mark, and how many mainnet slots old it is. */
  mainnetMarkSlot?: bigint;
  mainnetAgeSlots?: bigint;
  /** Mainnet slots by which the mirror's mark trails Phoenix's now (0 right after a post). */
  mirrorLagSlots?: bigint;
  /** Devnet slots since the mirror entry was written (what the program's freshness rules see). */
  mirrorAgeDevnetSlots?: bigint;
}

export interface RelayStatus {
  at?: number;
  mainnetSlot?: bigint;
  devnetSlot?: bigint;
  markets: RelayMarketStatus[];
  lastPost?: { at: number; signature: string; symbols: string[] };
  posts: number;
  /** Ticks that posted nothing (nothing advanced, a read failed, a node lagged). */
  idleTicks: number;
  rateLimited: number;
  backoffUntil?: number;
  /** Which rpc answered the 429 behind the current backoff. */
  rateLimitedBy?: "mainnet" | "devnet";
  lastError?: string;
}

export const isRateLimited = (e: unknown): boolean => {
  const status = (e as { context?: { statusCode?: number } } | undefined)?.context?.statusCode;
  return status === 429 || /\b429\b|too many requests/i.test(String((e as Error | undefined)?.message ?? ""));
};

export interface RelayDeps {
  devnet: Pick<Chain, "rpc" | "send" | "simulate">;
  mainnetRpc: Rpc<GetAccountInfoApi & GetSlotApi>;
  keeper: TransactionSigner;
  maxAgeSlots: bigint;
  log: (msg: string) => void;
  now?: () => number;
}

interface RelayMarket {
  address: Address;
  market: Pick<Market, "symbol" | "phoenixMarket" | "assetIndex" | "tickSize" | "baseLotsDecimals">;
}

export class MarkRelay {
  readonly status: RelayStatus = { markets: [], posts: 0, idleTicks: 0, rateLimited: 0 };
  private mapAddress?: Address;
  private backoffMs = 0;
  private highestMainnetSlot = 0n;
  private readonly cooldown = new Map<string, { until: number; ms: number }>();
  private readonly now: () => number;

  constructor(private readonly d: RelayDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Phoenix's PerpAssetMap address, from its GlobalConfig, read once and pinned for the life of the process. */
  private async resolveMap(): Promise<Address> {
    if (this.mapAddress) return this.mapAddress;
    const r = await this.d.mainnetRpc.getAccountInfo(PHOENIX_PROD.globalConfig, { encoding: "base64", commitment: "confirmed" }).send();
    if (!r.value) throw new Error("Phoenix GlobalConfig not found on mainnet");
    this.mapAddress = parsePhoenixGlobalConfig(Uint8Array.from(Buffer.from(r.value.data[0], "base64"))).perpAssetMap;
    return this.mapAddress;
  }

  private markStatus(markets: RelayMarket[], result: RelayMarketResult, reason: string): void {
    this.status.markets = markets.map((m) => ({ symbol: marketSymbol(m.market as Market), assetIndex: m.market.assetIndex, result, reason }));
  }

  private idle(msg: string): string {
    this.status.idleTicks++;
    return msg;
  }

  /** Back off after a 429 from `rpc`: doubles while the same rpc keeps answering 429, starts over for the other one. */
  private backOff(rpc: "mainnet" | "devnet"): string {
    if (this.status.rateLimitedBy !== rpc) this.backoffMs = 0;
    this.backoffMs = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, this.backoffMs * 2));
    this.status.backoffUntil = this.now() + this.backoffMs;
    this.status.rateLimitedBy = rpc;
    this.status.rateLimited++;
    this.status.lastError = `${rpc} rpc answered 429`;
    return this.idle(`${rpc} rpc answered 429, backing off ${Math.round(this.backoffMs / 1000)} s`);
  }

  /** A good read from `rpc` ends a backoff that rpc caused. */
  private recovered(rpc: "mainnet" | "devnet"): void {
    if (this.status.rateLimitedBy !== rpc) return;
    this.backoffMs = 0;
    this.status.backoffUntil = undefined;
    this.status.rateLimitedBy = undefined;
  }

  /**
   * One relay pass over the registered markets. Throws on anything unexpected (the job counts it as a failure).
   * A 429 from either RPC (mainnet reads, devnet reads and sends) backs the relay off without further calls.
   */
  async tick(markets: RelayMarket[]): Promise<string> {
    try {
      return await this.pass(markets);
    } catch (e) {
      if (!isRateLimited(e)) {
        this.status.lastError = sanitizeError((e as Error).message);
        throw new Error(this.status.lastError);
      }
      // mainnet reads catch their own 429 in `pass`: anything rate-limited that gets here came from the devnet rpc
      return this.backOff("devnet");
    }
  }

  private async pass(markets: RelayMarket[]): Promise<string> {
    const now = this.now();
    this.status.at = now;
    if (this.backoffMs > 0 && this.status.backoffUntil !== undefined && now < this.status.backoffUntil) {
      return this.idle(`${this.status.rateLimitedBy ?? "rpc"} rpc rate limited, waiting ${Math.ceil((this.status.backoffUntil - now) / 1000)} s`);
    }
    if (markets.length === 0) return this.idle("no markets registered");

    // ---- read Phoenix on mainnet
    let read;
    let mainnetSlot: bigint;
    try {
      const map = await this.resolveMap();
      read = await readMapMarks(this.d.mainnetRpc, map, markets.map((m) => m.market.assetIndex));
      // the clock for "how old is this mark" is a separate getSlot taken after the read: a response's own context
      // slot is whatever the serving node had, which is exactly what must not be trusted on its own
      mainnetSlot = (await this.d.mainnetRpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
    } catch (e) {
      this.markStatus(markets, "unread", "mainnet read failed");
      if (isRateLimited(e)) return this.backOff("mainnet");
      throw new Error(`mainnet read: ${(e as Error).message}`);
    }
    this.recovered("mainnet");

    if (mainnetSlot + MAX_SLOT_REGRESSION < this.highestMainnetSlot) {
      this.markStatus(markets, "unread", "mainnet node went backwards");
      return this.idle(`mainnet node reports slot ${mainnetSlot}, behind ${this.highestMainnetSlot} seen before; not posting`);
    }
    if (read.contextSlotMin === undefined || read.contextSlotMin + MAX_READ_LAG_SLOTS < mainnetSlot) {
      this.markStatus(markets, "unread", "mainnet read lags");
      return this.idle(`mainnet read is at slot ${read.contextSlotMin ?? "?"} while the node is at ${mainnetSlot}; not posting`);
    }
    if (mainnetSlot > this.highestMainnetSlot) this.highestMainnetSlot = mainnetSlot;
    const clock = read.contextSlotMax! > mainnetSlot ? read.contextSlotMax! : mainnetSlot;
    this.status.mainnetSlot = clock;

    // ---- each entry must still be the market it was registered for (a reassigned map slot is never posted)
    const entries = new Map<string, MapMarkEntry>();
    const verdicts = new Map<string, string>();
    for (const { market } of markets) {
      const symbol = marketSymbol(market as Market);
      const e = read.entries.get(market.assetIndex);
      if (!e) {
        verdicts.set(symbol, `unread: ${read.problems.get(market.assetIndex) ?? "no entry"}`);
        continue;
      }
      const wrong =
        e.symbol !== symbol ? `symbol "${e.symbol}"` :
        e.marketAccount !== market.phoenixMarket ? `market account ${e.marketAccount}` :
        e.tickSize !== market.tickSize ? `tick size ${e.tickSize}` :
        e.baseLotDecimals !== market.baseLotsDecimals ? `lot decimals ${e.baseLotDecimals}` :
        undefined;
      if (wrong) {
        verdicts.set(symbol, `map slot ${market.assetIndex} now holds ${wrong}: not the registered market; never posted`);
        this.d.log(`[relay] ${symbol}: map slot ${market.assetIndex} was reassigned (${wrong}); skipping`);
        continue;
      }
      entries.set(symbol, e);
    }

    // ---- the mirror and the devnet clock
    const [devnetSlot, mirror] = await Promise.all([
      this.d.devnet.rpc.getSlot({ commitment: "confirmed" }).send() as Promise<bigint>,
      fetchMarkMirror(this.d.devnet.rpc, MARK_MIRROR_ADDRESS),
    ]);
    this.status.devnetSlot = devnetSlot;
    const symbols = markets.map((m) => marketSymbol(m.market as Market));
    const cooling = (s: string) => (this.cooldown.get(s)?.until ?? 0) > this.now();
    for (const s of symbols) if (cooling(s) && entries.has(s)) verdicts.set(s, "the program refused it recently; waiting before trying again");
    const sel = selectPostable({ symbols: symbols.filter((s) => !cooling(s)), entries, mainnetSlot: clock, devnetSlot, mirror: mirror.entries, maxAgeSlots: this.d.maxAgeSlots });
    for (const s of sel.skipped) if (!verdicts.has(s.symbol)) verdicts.set(s.symbol, s.reason);
    let posts = sel.posts;

    // ---- send
    let signature: string | undefined;
    let note = "";
    if (posts.length > 0) {
      const sent = await this.post(posts.map((p) => ({ symbol: p.symbol, post: p.post })));
      if (sent.signature) {
        signature = sent.signature;
        this.status.posts++;
        this.status.lastPost = { at: this.now(), signature, symbols: sent.posted };
        posts = posts.filter((p) => sent.posted.includes(p.symbol));
      } else {
        posts = [];
      }
      for (const [symbol, reason] of sent.dropped) {
        verdicts.set(symbol, reason);
        const ms = Math.min(COOLDOWN_MAX_MS, (this.cooldown.get(symbol)?.ms ?? COOLDOWN_MIN_MS / 2) * 2);
        this.cooldown.set(symbol, { until: this.now() + ms, ms });
      }
      for (const s of sent.posted) this.cooldown.delete(s);
      note = sent.note;
    }
    const posted = new Set(posts.map((p) => p.symbol));
    this.recovered("devnet"); // every devnet call of this pass answered

    // ---- status
    this.status.markets = markets.map(({ market }): RelayMarketStatus => {
      const symbol = marketSymbol(market as Market);
      const e = entries.get(symbol);
      const cur = mirrorEntryOf(mirror, market.assetIndex);
      const isPosted = posted.has(symbol);
      return {
        symbol,
        assetIndex: market.assetIndex,
        result: isPosted ? "posted" : verdicts.get(symbol)?.startsWith("unread") ? "unread" : "skipped",
        reason: isPosted ? undefined : verdicts.get(symbol),
        mainnetMarkSlot: e?.markSlot,
        mainnetAgeSlots: e ? clock - e.markSlot : undefined,
        mirrorLagSlots: isPosted && e ? clock - e.markSlot : cur && e ? clock - cur.sourceSlot : undefined,
        mirrorAgeDevnetSlots: isPosted ? 0n : cur ? devnetSlot - cur.postedSlot : undefined,
      };
    });
    if (!signature) return this.idle(note || `nothing to post (${[...verdicts.values()].slice(0, 2).join("; ") || "no entry advanced"})`);
    this.status.lastError = undefined;
    return `posted ${posted.size}/${markets.length} ${signature}${note ? ` (${note})` : ""}`;
  }

  /**
   * Simulate, then send. A batch the program refuses is split: each entry is simulated alone and only those
   * the program accepts are posted. `ParamStepTooLarge` on a same-devnet-slot retry means the entry was
   * already written this slot (one post per entry per devnet slot): not an error.
   */
  private async post(items: { symbol: string; post: MarkPost }[]): Promise<{ signature?: string; posted: string[]; dropped: Map<string, string>; note: string }> {
    const dropped = new Map<string, string>();
    const build = (xs: typeof items) => postMarksTx(this.d.keeper, xs.map((x) => x.post));
    let batch = items;
    let ixs = await build(batch);
    let sim = await this.d.devnet.simulate(ixs, this.d.keeper.address);
    if (sim.rpcError) sim = await this.d.devnet.simulate(ixs, this.d.keeper.address);
    if (sim.rpcError) throw new Error(`post_marks simulation: ${sim.error}`);
    if (!sim.ok) {
      const firstName = sim.errorName ?? sim.error ?? "unknown";
      const keep: typeof items = [];
      for (const it of items) {
        const one = await this.d.devnet.simulate(await build([it]), this.d.keeper.address);
        if (one.rpcError) throw new Error(`post_marks simulation: ${one.error}`);
        if (one.ok) keep.push(it);
        else {
          const why = one.errorName ?? one.error ?? "unknown";
          dropped.set(it.symbol, why === "ParamStepTooLarge" ? "already posted this devnet slot or step too large" : `the program refuses it (${why})`);
          if (why !== "ParamStepTooLarge") this.d.log(`[relay] ${it.symbol}: the program refuses it (${why}); left out`);
        }
      }
      if (keep.length === 0) {
        return { posted: [], dropped, note: firstName === "ParamStepTooLarge" ? "already posted this devnet slot" : `post_marks refused (${firstName})` };
      }
      batch = keep;
      ixs = await build(batch);
      const again = await this.d.devnet.simulate(ixs, this.d.keeper.address);
      if (!again.ok) return { posted: [], dropped, note: `post_marks refused (${again.errorName ?? again.error})` };
    }
    try {
      const res = await this.d.devnet.send(ixs, this.d.keeper);
      return { signature: res.signature, posted: batch.map((b) => b.symbol), dropped, note: dropped.size ? `${dropped.size} left out` : "" };
    } catch (e) {
      const name = errorNameOf(e);
      if (name === "ParamStepTooLarge") return { posted: [], dropped, note: "already posted this devnet slot" };
      throw e;
    }
  }
}

const errorNameOf = (e: unknown): string | undefined => {
  const c = extractCustomErrorCode(e);
  return c === undefined ? undefined : errorNameFromCode(c);
};

