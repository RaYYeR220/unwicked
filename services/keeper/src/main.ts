/** Keeper entry point: wires config, chain, jobs, indexer, API and the demo signer. */
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createApp } from "./api.js";
import { LookupTableManager } from "./alt.js";
import { Chain } from "./chain.js";
import { loadConfig, loadSigner } from "./config.js";
import { PhoenixRest } from "./collateral.js";
import { type Job, JobRunner, buildJobs } from "./cranks.js";
import { DemoLimiter, DemoService } from "./demo.js";
import { UNWICKED_PROGRAM_ID } from "@unwicked/sdk";
import { loadEvents } from "./events.js";
import { Indexer } from "./indexer.js";
import { HedgeGate } from "./ops-jobs.js";
import { OracleSource, PacedHttp } from "./oracle.js";
import { ClockSkew, SettleTracker } from "./settlement.js";
import { KeeperState } from "./state.js";
import { SqliteStore } from "./store.js";

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main() {
  const cfg = loadConfig();
  if (!existsSync(cfg.keeperKeypairPath)) {
    throw new Error(`keeper keypair not found at ${cfg.keeperKeypairPath} (set KEEPER_KEYPAIR_PATH)`);
  }
  const keeper = await loadSigner(cfg.keeperKeypairPath);
  const riskAuthority = existsSync(cfg.riskAuthorityKeypairPath) ? await loadSigner(cfg.riskAuthorityKeypairPath) : undefined;
  const demoSigner = cfg.demo.enabled && existsSync(cfg.demoKeypairPath) ? await loadSigner(cfg.demoKeypairPath) : undefined;
  log(`keeper ${keeper.address}${riskAuthority ? ` risk-authority ${riskAuthority.address}` : " (no risk-authority key: oracle off)"}${demoSigner ? ` demo ${demoSigner.address}` : " (demo off)"}`);

  const store = new SqliteStore(cfg.sqlitePath);
  const chain = new Chain(cfg);
  const state = new KeeperState(chain);
  const events = loadEvents(cfg.eventsPath);
  const oracle = new OracleSource(cfg.phoenixApiBase, cfg.deribitApiBase, new PacedHttp(cfg.httpPaceMs));
  const lut = new LookupTableManager(chain, store, keeper, cfg.lookupTable, log);

  const jobs: Job[] = buildJobs(cfg).map((j) =>
    j.name === "oracle" && !riskAuthority ? { ...j, enabled: false, disabledReason: "no risk-authority keypair" } : j,
  );
  const rest = new PhoenixRest(cfg.phoenixApiBase, new PacedHttp(250));
  const runner = new JobRunner(jobs, {
    cfg, chain, state, store, keeper, riskAuthority: riskAuthority ?? keeper, lut, oracle, events, rest,
    hedgeGate: new HedgeGate(), clock: new ClockSkew(), settle: new SettleTracker(), log,
    noteFailure: (job, msg) => runner.noteFailure(job, msg),
  });

  const indexer = new Indexer(chain.rpc as never, chain.rpcSubscriptions as never, store, log);

  const limiter = new DemoLimiter(store, cfg.demo.perIpPerDay, cfg.demo.globalPerDay);
  // demo mark lookups should not wait behind the 1 req/s pacing of the oracle's HTTP client
  const demoSource = new OracleSource(cfg.phoenixApiBase, cfg.deribitApiBase, new PacedHttp(0));
  const demo = demoSigner ? new DemoService(cfg, chain, state, store, demoSource, demoSigner, limiter) : undefined;

  const app = createApp({ cfg, store, getSnapshot: () => state.snapshot, oracle: state.oracle, jobs: () => runner.status(), demo,
    info: { programId: UNWICKED_PROGRAM_ID, cluster: cfg.explorerCluster || "mainnet-beta", lookupTable: () => lut.address, keeper: keeper.address, riskAuthority: riskAuthority?.address, demo: demoSigner?.address },
  });
  const server = serve({ fetch: app.fetch, port: cfg.port }, (i) => log(`api listening on :${i.port}`));

  await state.refresh(0).catch((e) => log(`initial chain load failed: ${(e as Error).message}`));
  indexer.start(cfg.intervals.indexerPollMs);
  runner.start();

  const stop = () => {
    log("shutting down");
    runner.stop();
    indexer.stop();
    server.close();
    store.close();
    setTimeout(() => process.exit(0), 200);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
