/** Keeper entry point: wires config, chain, jobs, indexer, API and the demo signer. */
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { type Address, createSolanaRpc } from "@solana/kit";
import { createApp } from "./api.js";
import { LookupTableManager } from "./alt.js";
import { Chain } from "./chain.js";
import { loadConfig, loadSigner } from "./config.js";
import { PhoenixRest } from "./collateral.js";
import { type Job, JobRunner, buildJobs } from "./cranks.js";
import { DemoLimiter, DemoService } from "./demo.js";
import { FaucetService, WalletWatch } from "./faucet.js";
import { MarkRelay } from "./relay.js";
import { readDeploymentRecord, verifyStartup } from "./startup.js";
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

  const devnet = cfg.network === "devnet";
  const record = readDeploymentRecord(cfg.deploymentsPath);
  let faucetSigner = undefined as Awaited<ReturnType<typeof loadSigner>> | undefined;
  let faucetOff: string | undefined;
  if (!cfg.faucet.enabled) faucetOff = devnet ? "FAUCET_ENABLED=0" : "the faucet exists on devnet only";
  else if (cfg.dryRun) faucetOff = "DRY_RUN=1";
  else if (!existsSync(cfg.faucet.keypairPath)) {
    faucetOff = "faucet keypair not configured"; // clients see this; the path stays in the log
    log(`faucet off: no faucet keypair at ${cfg.faucet.keypairPath} (set FAUCET_KEYPAIR_PATH)`);
  }
  else faucetSigner = await loadSigner(cfg.faucet.keypairPath);

  const chain = new Chain(cfg);
  const mainnetRpc = devnet ? createSolanaRpc(cfg.mainnetReadRpcUrl) : undefined;
  // refuse to start when the cluster, program build, Config, MarkMirror or keys contradict NETWORK or the launch record
  await verifyStartup({ network: cfg.network, rpc: chain.rpc, mainnetRpc, record, keeper: keeper.address, faucetSigner: faucetSigner?.address });
  log(`network ${cfg.network}: cluster, program build and Config match ${cfg.deploymentsPath}`);

  const store = new SqliteStore(cfg.sqlitePath);
  const state = new KeeperState(chain);
  const events = loadEvents(cfg.eventsPath);
  const oracle = new OracleSource(cfg.phoenixApiBase, cfg.deribitApiBase, new PacedHttp(cfg.httpPaceMs));
  const lut = new LookupTableManager(chain, store, keeper, cfg.lookupTable ?? (devnet ? record.lookupTable ?? undefined : undefined), log);
  const relay = devnet && mainnetRpc ? new MarkRelay({ devnet: chain, mainnetRpc, keeper, maxAgeSlots: cfg.relay.maxAgeSlots, log }) : undefined;

  // devnet: keeper SOL and the demo wallet's test USDC for /health, and the demo wallet's refill (needs the faucet key)
  const demoWallet = (demoSigner?.address ?? record.demoWallet ?? undefined) as Address | undefined;
  const wallets = devnet
    ? new WalletWatch(chain, {
        keeper,
        minKeeperLamports: cfg.faucet.minKeeperLamports,
        demo: demoWallet && record.testUsdcMint
          ? { wallet: demoWallet, mint: record.testUsdcMint as Address, authority: faucetSigner, belowUsdc: cfg.demo.refillBelowUsdc, refillUsdc: cfg.demo.refillUsdc }
          : undefined,
      }, log)
    : undefined;

  const jobs: Job[] = buildJobs(cfg).map((j) =>
    j.name === "oracle" && !riskAuthority ? { ...j, enabled: false, disabledReason: "no risk-authority keypair" } : j,
  );
  const rest = new PhoenixRest(cfg.phoenixApiBase, new PacedHttp(250));
  const runner = new JobRunner(jobs, {
    cfg, chain, state, store, keeper, riskAuthority: riskAuthority ?? keeper, lut, oracle, events, rest,
    relay, wallets, hedgeGate: new HedgeGate(), clock: new ClockSkew(), settle: new SettleTracker(), log,
    noteFailure: (job, msg) => runner.noteFailure(job, msg),
  });

  const indexer = new Indexer(chain.rpc as never, chain.rpcSubscriptions as never, store, log);

  const limiter = new DemoLimiter(store, cfg.demo.perIpPerDay, cfg.demo.globalPerDay);
  // demo mark lookups should not wait behind the 1 req/s pacing of the oracle's HTTP client
  const demoSource = new OracleSource(cfg.phoenixApiBase, cfg.deribitApiBase, new PacedHttp(0));
  const demo = demoSigner ? new DemoService(cfg, chain, state, store, demoSource, demoSigner, limiter) : undefined;

  const faucet = faucetSigner && record.testUsdcMint
    ? new FaucetService({ ...cfg.faucet, explorerCluster: cfg.explorerCluster }, chain, store, keeper, faucetSigner, record.testUsdcMint as Address, undefined, log)
    : undefined;
  if (devnet && !faucet && !faucetOff) faucetOff = "launch record has no testUsdcMint";
  if (devnet && faucet) log("faucet on");

  const app = createApp({ cfg, store, getSnapshot: () => state.snapshot, oracle: state.oracle, jobs: () => runner.status(), demo,
    network: cfg.network, relay: relay ? () => relay.status : undefined, faucet, faucetOff, wallets: wallets ? () => wallets.status : undefined,
    info: {
      programId: UNWICKED_PROGRAM_ID, cluster: cfg.explorerCluster || "mainnet-beta", lookupTable: () => lut.address, keeper: keeper.address,
      riskAuthority: riskAuthority?.address, demo: demoSigner?.address,
      demoTrade: demo ? { marginUsdc: cfg.demo.marginUsdc, perIpPerDay: cfg.demo.perIpPerDay, globalPerDay: cfg.demo.globalPerDay } : undefined,
      ...(devnet ? { markMirror: record.markMirror ?? undefined, relayer: record.relayer ?? undefined, usdcMint: record.testUsdcMint ?? undefined } : {}),
    },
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
