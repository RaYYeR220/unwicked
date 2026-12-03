import { describe, expect, it } from "vitest";
import type { Address } from "@solana/kit";
import { LAUNCH_MARKETS } from "../lib/markets.ts";
import { collateralMoved, missingSeriesKinds, nextStep, planSteps, riskPushNeeded, type PlanOptions } from "../lib/plan.ts";
import { REQUIRED_CAPABILITIES } from "../lib/phoenix.ts";
import type { OnchainState } from "../lib/state.ts";
import { DEPLOYER } from "../lib/constants.ts";

const A = (s: string) => s as Address;
const NOW = 1_800_000_000;

function emptyState(over: Partial<OnchainState> = {}): OnchainState {
  return {
    nowSecs: NOW,
    program: { deployed: true, upgradeAuthority: DEPLOYER },
    vaultUsdcBalance: 0n,
    shareSupply: 0n,
    deployerShares: 0n,
    hedger: A("hedger"),
    derived: { vaultUsdc: A("vu"), shareMint: A("sm") },
    trader: { address: A("trader") },
    isolated: [
      { sub: 1, address: A("i1"), exists: false },
      { sub: 2, address: A("i2"), exists: false },
    ],
    markets: LAUNCH_MARKETS.map((r) => ({ symbol: r.symbol, address: A(`m-${r.symbol}`) })),
    series: [],
    ...over,
  };
}

const opts = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  rows: LAUNCH_MARKETS,
  keeper: "K",
  riskAuthority: "R",
  deployer: DEPLOYER,
  seedUsdc: 100_000_000n,
  collateralUsdc: 60_000_000n,
  isolatedUsdc: 10_000_000n,
  demoSolLamports: 50_000_000n,
  demoUsdc: 5_000_000n,
  lookupTable: "missing",
  demo: { sol: 0n, usdc: 0n },
  phoenixMissing: new Set(),
  ...o,
});

const status = (plan: ReturnType<typeof planSteps>, id: string) => plan.find((p) => p.id === id)!;

const readyTrader = {
  address: A("trader"),
  header: { key: A("k"), authority: A("hedger"), quoteLotCollateral: 0n, flags: REQUIRED_CAPABILITIES, maxPositions: 128, pdaIndex: 0, subaccountIndex: 0 },
};

describe("planSteps", () => {
  it("lists the whole flow in order", () => {
    const ids = planSteps(emptyState(), opts()).map((p) => p.id);
    expect(ids.slice(0, 6)).toEqual(["init_config", "init_vault", "init_hedger", "seed_deposit", "move_collateral:0", "add_market:BTC"]);
    expect(ids.filter((i) => i.startsWith("add_market"))).toHaveLength(10);
    expect(ids.filter((i) => i.startsWith("set_risk"))).toHaveLength(10);
    expect(ids.filter((i) => i.startsWith("series:"))).toHaveLength(20);
    expect(ids.slice(-2)).toEqual(["lookup_table", "demo_wallet"]);
    expect(ids).toContain("move_collateral:1");
    expect(ids).toContain("move_collateral:2");
  });

  it("blocks everything chain-side before the program is deployed", () => {
    const plan = planSteps(emptyState({ program: { deployed: false } }), opts());
    for (const id of ["init_config", "init_vault", "add_market:SOL", "series:SOL:daily", "set_risk:SOL", "lookup_table"]) {
      expect(status(plan, id)).toMatchObject({ status: "blocked", reason: "program not deployed on this cluster" });
    }
  });

  it("init_config needs the upgrade authority and both pubkeys", () => {
    expect(status(planSteps(emptyState({ program: { deployed: true, upgradeAuthority: A("someone") } }), opts()), "init_config").status).toBe("blocked");
    expect(status(planSteps(emptyState(), opts({ keeper: undefined })), "init_config").status).toBe("blocked");
    expect(status(planSteps(emptyState(), opts()), "init_config").status).toBe("todo");
  });

  it("treats init_hedger as done once init_vault stored the bump", () => {
    const vault = { hedgerBump: 254 } as OnchainState["vault"];
    expect(status(planSteps(emptyState({ vault }), opts()), "init_hedger").status).toBe("done");
    expect(status(planSteps(emptyState(), opts()), "init_hedger").status).toBe("todo");
  });

  it("holds the seed deposit until the hedger can trade on Phoenix", () => {
    expect(status(planSteps(emptyState(), opts()), "seed_deposit")).toMatchObject({ status: "blocked" });
    expect(status(planSteps(emptyState({ trader: readyTrader }), opts()), "seed_deposit").status).toBe("todo");
    expect(status(planSteps(emptyState({ trader: readyTrader, deployerShares: 5n }), opts()), "seed_deposit").status).toBe("done");
    expect(status(planSteps(emptyState({ trader: readyTrader }), opts({ seedUsdc: 0n })), "seed_deposit").reason).toMatch(/--seed-usdc/);
  });

  it("is idempotent: a finished launch plans nothing", () => {
    const rows = LAUNCH_MARKETS;
    const marketOf = (r: (typeof rows)[number]) => ({
      vol: { sigmaAtmPpm: r.sigmaInitPpm + 1n },
      fundingPpmPerHour: 5n,
      paramsTs: BigInt(NOW - 60),
      liveSeries: [A(`s-${r.symbol}-d`), A(`s-${r.symbol}-w`)],
    });
    const series = rows.flatMap((r) => [
      { address: A(`s-${r.symbol}-d`), series: { kind: 0, status: 0, expiryTs: BigInt(NOW + 86_400), market: A(`m-${r.symbol}`) } },
      { address: A(`s-${r.symbol}-w`), series: { kind: 1, status: 0, expiryTs: BigInt(NOW + 5 * 86_400), market: A(`m-${r.symbol}`) } },
    ]);
    const st = emptyState({
      config: {} as OnchainState["config"],
      vault: { hedgerBump: 255 } as OnchainState["vault"],
      shareSupply: 100_000_000n,
      deployerShares: 100_000_000n,
      vaultUsdcBalance: 20_000_000n,
      trader: { ...readyTrader, header: { ...readyTrader.header, quoteLotCollateral: 60_000_000n } },
      isolated: [
        { sub: 1, address: A("i1"), exists: true },
        { sub: 2, address: A("i2"), exists: true },
      ],
      markets: rows.map((r) => ({ symbol: r.symbol, address: A(`m-${r.symbol}`), market: marketOf(r) as never })),
      series: series as never,
    });
    const plan = planSteps(st, opts({ lookupTable: "complete", demo: { sol: 50_000_000n, usdc: 5_000_000n } }));
    expect(plan.filter((p) => p.status !== "done")).toEqual([]);
    expect(nextStep(plan)).toBeUndefined();
  });

  it("picks up where a partial run stopped", () => {
    const st = emptyState({ config: {} as never, vault: { hedgerBump: 255 } as never, shareSupply: 0n, trader: readyTrader });
    const plan = planSteps(st, opts());
    expect(nextStep(plan)?.id).toBe("seed_deposit");
    expect(status(plan, "init_config").status).toBe("done");
    expect(status(plan, "init_vault").status).toBe("done");
  });

  it("blocks add_market when the Phoenix identity failed its cross-check", () => {
    expect(status(planSteps(emptyState(), opts({ phoenixMissing: new Set(["SOL"]) })), "add_market:SOL").status).toBe("blocked");
    expect(status(planSteps(emptyState(), opts({ phoenixMissing: new Set(["SOL"]) })), "add_market:BTC").status).toBe("todo");
  });

  it("blocks the lookup table without an authority keypair and skips the demo when funded", () => {
    expect(status(planSteps(emptyState(), opts({ lookupTable: "no-authority" })), "lookup_table").status).toBe("blocked");
    expect(status(planSteps(emptyState(), opts({ lookupTable: "incomplete" })), "lookup_table")).toMatchObject({ status: "todo", reason: "extend with missing addresses" });
    expect(status(planSteps(emptyState(), opts({ demo: { sol: 50_000_000n, usdc: 5_000_000n } })), "demo_wallet").status).toBe("done");
    expect(status(planSteps(emptyState(), opts({ demo: { sol: 1n, usdc: 5_000_000n } })), "demo_wallet").status).toBe("todo");
  });
});

describe("series and risk helpers", () => {
  const live = (kind: number, expiryOffset: number, status = 0) => ({ kind, status, expiryTs: BigInt(NOW + expiryOffset) });
  it("reports the kinds a market lacks, ignoring expired and settled series", () => {
    expect(missingSeriesKinds([], NOW)).toEqual(["daily", "weekly"]);
    expect(missingSeriesKinds([live(0, 3600)], NOW)).toEqual(["weekly"]);
    expect(missingSeriesKinds([live(0, 3600), live(1, 86400)], NOW)).toEqual([]);
    expect(missingSeriesKinds([live(0, -10), live(1, 86400, 2)], NOW)).toEqual(["daily", "weekly"]);
    expect(missingSeriesKinds([live(2, 3600)], NOW)).toEqual(["daily", "weekly"]);
  });

  it("decides whether the first risk push is still due", () => {
    const row = LAUNCH_MARKETS[0]!;
    const fresh = { vol: { sigmaAtmPpm: row.sigmaInitPpm + 5n }, fundingPpmPerHour: 3n, paramsTs: BigInt(NOW - 100) };
    expect(riskPushNeeded(row, fresh, NOW)).toBe(false);
    expect(riskPushNeeded(row, { ...fresh, vol: { sigmaAtmPpm: row.sigmaInitPpm }, fundingPpmPerHour: 0n }, NOW)).toBe(true);
    expect(riskPushNeeded(row, { ...fresh, paramsTs: BigInt(NOW - 4000) }, NOW)).toBe(true);
  });

  it("recognises moved collateral from the trader header or from the vault's own USDC", () => {
    const base = { trader: { address: A("t") }, vaultUsdcBalance: 100_000_000n, shareSupply: 100_000_000n };
    expect(collateralMoved(base, 60_000_000n)).toBe(false);
    expect(collateralMoved(base, 0n)).toBe(true);
    expect(collateralMoved({ ...base, vaultUsdcBalance: 40_000_000n }, 60_000_000n)).toBe(true);
    expect(collateralMoved({ ...base, trader: readyTrader as never }, 60_000_000n)).toBe(false);
    expect(collateralMoved({ ...base, trader: { ...readyTrader, header: { ...readyTrader.header, quoteLotCollateral: 59_000_000n } } as never }, 60_000_000n)).toBe(true);
  });
});
