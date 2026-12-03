import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import type { JobContext } from "../src/cranks.js";
import { oracleJob } from "../src/cranks.js";
import { volSource } from "../src/oracle.js";
import { createApp } from "../src/api.js";
import { MemoryStore } from "../src/store.js";
import { KEEPER_CU } from "../src/ix.js";

const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  return getAddressDecoder().decode(b);
};
const sym = (s: string) => {
  const b = new Uint8Array(16);
  b.set(new TextEncoder().encode(s));
  return b;
};
const closes = Array.from({ length: 720 }, (_, i) => 100 * Math.exp(0.004 * Math.sin(i / 3) * (i % 2 ? 1 : -1)) + i * 0.01);

function ctxFor(over: { iv: () => number | undefined; paramsTs?: bigint }) {
  const oracle = new Map();
  const send = vi.fn(async () => ({ signature: `sig-${send.mock.calls.length}`, ok: true }));
  const market = {
    symbol: sym("SOL"), vol: { sigmaAtmPpm: 0n, skewPutPpm: 0n, skewCallPpm: 0n }, sigmaMinPpm: 100_000n, sigmaMaxPpm: 3_000_000n,
    spreadBps: 2000, minFeeBps: 5, fundingPpmPerHour: 10n, paramsTs: over.paramsTs ?? 0n,
  };
  const protocol = { config: { paramsStaleSecs: 10_800n }, markets: [{ address: addr(2), market }] };
  const ctx = {
    state: { refresh: async () => ({ protocol, series: [] }), oracle },
    oracle: { hourlyCloses: async () => closes, atmIv: async () => over.iv(), fundingPpm: async () => 12n },
    riskAuthority: { address: addr(3) }, keeper: { address: addr(3) }, chain: { send }, log: () => {},
  } as unknown as JobContext;
  return { ctx, oracle, send, market };
}

describe("oracle job status", () => {
  it("labels the source from the IV actually used: NaN or zero IV is 'realised'", () => {
    expect(volSource(0.65)).toBe("realised+deribit");
    expect(volSource(Number.NaN)).toBe("realised");
    expect(volSource(0)).toBe("realised");
    expect(volSource(-1)).toBe("realised");
    expect(volSource(undefined)).toBe("realised");
  });

  it("a NaN IV skips the push and the row says 'realised'", async () => {
    const { ctx, oracle, send } = ctxFor({ iv: () => Number.NaN });
    await oracleJob(1).run(ctx);
    expect(send).not.toHaveBeenCalled();
    expect(oracle.get("SOL")).toMatchObject({ result: "skipped", source: "realised" });
  });

  it("a skipped row carries no signature of its own, the last push keeps its signature", async () => {
    const { ctx, oracle, send, market } = ctxFor({ iv: () => 0.7 });
    const msg1 = await oracleJob(1).run(ctx);
    expect(msg1).toBe("pushed 1, skipped 0, failed 0");
    // set_risk_params goes out with its measured compute limit first
    const [ixs] = send.mock.calls[0] as unknown as [{ programAddress: string; data: Uint8Array }[]];
    expect(ixs[0]!.programAddress).toBe("ComputeBudget111111111111111111111111111111");
    expect(new DataView(ixs[0]!.data.buffer, ixs[0]!.data.byteOffset).getUint32(1, true)).toBe(KEEPER_CU.setRiskParams);
    const first = oracle.get("SOL");
    expect(first).toMatchObject({ result: "pushed", signature: "sig-1", pushSignature: "sig-1", source: "realised+deribit" });
    // the chain now holds the pushed values and they are fresh: the next cycle skips
    const push = first.push;
    Object.assign(market, { vol: { sigmaAtmPpm: push.sigmaAtmPpm, skewPutPpm: push.skewPutPpm, skewCallPpm: push.skewCallPpm }, paramsTs: BigInt(Math.floor(Date.now() / 1000)), fundingPpmPerHour: 12n });
    const msg2 = await oracleJob(1).run(ctx);
    expect(msg2).toBe("pushed 0, skipped 1, failed 0");
    const second = oracle.get("SOL");
    expect(second.result).toBe("skipped");
    expect(second.signature).toBeUndefined();
    expect(second.pushSignature).toBe("sig-1");
    expect(second.push).toBe(push);
    expect(send).toHaveBeenCalledTimes(1);

    // and the API shows no signature on the skipped row but keeps the last push's
    const app = createApp({ cfg: { corsOrigins: ["*"], trustProxy: false, metaImageBase: "x" }, store: new MemoryStore(), getSnapshot: () => undefined, oracle, jobs: () => [] });
    const body = (await (await app.request("/oracle")).json()) as any[];
    expect(body[0]).toMatchObject({ result: "skipped", signature: null });
    expect(body[0].lastPush.signature).toBe("sig-1");
  });
});
