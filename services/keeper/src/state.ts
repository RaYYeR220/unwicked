/** In-memory view of the chain shared by the jobs and the API. */
import { type Address } from "@solana/kit";
import { type Protocol, type Series, liveSeriesOf } from "@unwicked/sdk";
import type { Chain } from "./chain.js";
import type { RiskPush } from "./oracle.js";

export interface Snapshot {
  at: number;
  protocol: Protocol;
  series: { address: Address; series: Series }[];
}

export interface OracleStatus {
  at: number;
  /** "pushed" | "skipped" | "error" */
  result: string;
  detail: string;
  /** What sigma was built from: "realised+deribit" or "realised". */
  source?: string;
  /** Last successful push, kept across skipped/failed cycles. */
  push?: RiskPush;
  pushAt?: number;
  /** Signature of the push made in this cycle (only on a `pushed` row). */
  signature?: string;
  /** Signature of the last successful push, kept across skipped/failed cycles. */
  pushSignature?: string;
}

export class KeeperState {
  snapshot?: Snapshot;
  oracle = new Map<string, OracleStatus>();
  private inflight?: Promise<Snapshot>;

  constructor(private readonly chain: Chain) {}

  /** Reload the chain view unless a load finished within `maxAgeMs`; concurrent callers share one load. */
  async refresh(maxAgeMs = 3_000): Promise<Snapshot> {
    if (this.snapshot && Date.now() - this.snapshot.at < maxAgeMs) return this.snapshot;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const protocol = await this.chain.loadProtocol();
      const addrs = protocol.markets.flatMap((m) => liveSeriesOf(m.market));
      const series = await this.chain.loadSeries(addrs);
      this.snapshot = { at: Date.now(), protocol, series };
      return this.snapshot;
    })().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }
}
