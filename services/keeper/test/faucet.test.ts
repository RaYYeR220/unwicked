import { describe, expect, it, vi } from "vitest";
import { type Address, getAddressDecoder } from "@solana/kit";
import { AccountRole } from "@solana/kit";
import { associatedTokenPda, TOKEN_PROGRAM } from "@unwicked/sdk";
import { FAUCET_WINDOW_MS, FaucetError, FaucetService, WalletWatch } from "../src/faucet.js";
import type { FaucetConfig } from "../src/config.js";
import { MemoryStore, SqliteStore, type Store } from "../src/store.js";

const dec = getAddressDecoder();
const addr = (n: number): Address => {
  const b = new Uint8Array(32);
  b[0] = n;
  b[31] = 3;
  return dec.decode(b);
};
const cfg = (over: Partial<FaucetConfig> = {}): FaucetConfig & { explorerCluster: string } => ({
  enabled: true, keypairPath: "x", usdcAmount: 1_000_000_000n, solTopUpLamports: 20_000_000n, solBelowLamports: 10_000_000n,
  perWalletPerDay: 1, perIpPerDay: 3, globalPerDay: 200, minKeeperLamports: 200_000_000n, explorerCluster: "devnet", ...over,
});
const payer = { address: addr(1) };
const authority = { address: addr(2) };
const MINT = addr(3);

function setup(o: { config?: Partial<FaucetConfig>; store?: Store; walletSol?: bigint; keeperSol?: bigint; delayMs?: number; status?: () => unknown; height?: bigint } = {}) {
  const store = o.store ?? new MemoryStore();
  const t = { now: 1_000_000_000_000 };
  const sent: { ixs: any[] }[] = [];
  const chain = {
    rpc: {
      getBlockHeight: () => ({ send: async () => o.height ?? 100n }),
      getSignatureStatuses: () => ({ send: async () => ({ value: [o.status ? o.status() : null] }) }),
      getBalance: (a: Address) => ({ send: async () => ({ value: a === payer.address ? (o.keeperSol ?? 5_000_000_000n) : (o.walletSol ?? 0n) }) }),
    },
    simulate: vi.fn(async () => ({ ok: true })),
    send: vi.fn(async (ixs: any[], _p?: unknown, opts?: { onSigned?: (s: string, h: bigint) => void }) => {
      opts?.onSigned?.(`sig${sent.length + 1}`, 1_000n);
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      sent.push({ ixs });
      return { signature: `sig${sent.length}`, ok: true };
    }),
  };
  const logs: string[] = [];
  const svc = new FaucetService(cfg(o.config), chain as never, store, payer as never, authority as never, MINT, () => t.now, (m) => logs.push(m), 5);
  return { svc, store, chain, sent, t, logs };
}
const w = (n: number) => addr(100 + n);

describe("faucet claim", () => {
  it("mints 1,000 test USDC (6 decimals) from the faucet key and tops up SOL for an empty wallet, in one transaction", async () => {
    const f = setup();
    const r = await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" });
    expect(r).toMatchObject({ wallet: w(1), usdc: "1000000000", sol: "20000000", signature: "sig1" });
    expect(r.explorer).toBe("https://explorer.solana.com/tx/sig1?cluster=devnet");
    expect(r.nextClaimAt).toBe(new Date(f.t.now + FAUCET_WINDOW_MS).toISOString());
    expect(f.sent).toHaveLength(1);
    const ixs = f.sent[0]!.ixs;
    // compute limit, create ATA (keeper pays), MintToChecked (faucet signs), System transfer
    expect(ixs).toHaveLength(4);
    const mint = ixs[2];
    expect([...mint.data.subarray(0, 1)]).toEqual([14]);
    expect(new DataView(mint.data.buffer, mint.data.byteOffset).getBigUint64(1, true)).toBe(1_000_000_000n);
    expect(mint.data[9]).toBe(6);
    expect(mint.accounts[0].address).toBe(MINT);
    expect(mint.accounts[2]).toMatchObject({ address: authority.address, role: AccountRole.READONLY_SIGNER });
    expect(ixs[1].accounts[0]).toMatchObject({ address: payer.address, role: AccountRole.WRITABLE_SIGNER });
    expect(ixs[3].accounts[1].address).toBe(w(1));
  });

  it("sends no SOL to a wallet that already holds 0.01 SOL or more", async () => {
    const f = setup({ walletSol: 10_000_000n });
    const r = await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" });
    expect(r.sol).toBe("0");
    expect(f.sent[0]!.ixs).toHaveLength(3);
  });

  it("rejects a second claim from the same wallet for 24 h, then allows it", async () => {
    const f = setup();
    await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" });
    const e = await f.svc.claim({ wallet: w(1), ip: "2.2.2.2" }).catch((x) => x);
    expect(e).toBeInstanceOf(FaucetError);
    expect(e).toMatchObject({ status: 429, code: "RateLimited", extra: { limit: "wallet", retryAfterSecs: 86_400 } });
    f.t.now += FAUCET_WINDOW_MS - 1_000;
    await expect(f.svc.claim({ wallet: w(1), ip: "2.2.2.2" })).rejects.toMatchObject({ extra: { limit: "wallet", retryAfterSecs: 1 } });
    f.t.now += 1_001;
    await expect(f.svc.claim({ wallet: w(1), ip: "2.2.2.2" })).resolves.toMatchObject({ signature: "sig2" });
  });

  it("allows 3 claims per IP in 24 h and refuses the fourth", async () => {
    const f = setup();
    for (let i = 1; i <= 3; i++) await f.svc.claim({ wallet: w(i), ip: "9.9.9.9" });
    await expect(f.svc.claim({ wallet: w(4), ip: "9.9.9.9" })).rejects.toMatchObject({ status: 429, extra: { limit: "ip" } });
    await expect(f.svc.claim({ wallet: w(4), ip: "8.8.8.8" })).resolves.toBeDefined();
  });

  it("stops at 200 claims a day in total", async () => {
    const f = setup({ config: { globalPerDay: 5, perIpPerDay: 100 } });
    for (let i = 1; i <= 5; i++) await f.svc.claim({ wallet: w(i), ip: `1.1.1.${i}` });
    await expect(f.svc.claim({ wallet: w(6), ip: "1.1.1.6" })).rejects.toMatchObject({ status: 429, extra: { limit: "global" } });
    expect(f.svc.stats()).toMatchObject({ claims24h: 5, remainingToday: 0, served: 5, rejected: { global: 1 } });
  });

  it("holds the wallet cap under concurrent requests: exactly one of ten parallel claims is served", async () => {
    const f = setup({ delayMs: 20 });
    const res = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => f.svc.claim({ wallet: w(1), ip: `5.5.5.${i}` })));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected" && (r.reason as FaucetError).code === "RateLimited")).toHaveLength(9);
    expect(f.sent).toHaveLength(1);
  });

  it("holds the IP and global caps under concurrent requests", async () => {
    const a = setup({ delayMs: 20 });
    const byIp = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => a.svc.claim({ wallet: w(i), ip: "7.7.7.7" })));
    expect(byIp.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const b = setup({ delayMs: 20, config: { globalPerDay: 4, perIpPerDay: 100 } });
    const global = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => b.svc.claim({ wallet: w(i), ip: `6.6.6.${i}` })));
    expect(global.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    expect(b.sent).toHaveLength(4);
  });

  it("holds the caps on the SQLite store too (same wallet, 10 parallel claims)", async () => {
    const store = new SqliteStore(":memory:");
    const f = setup({ store, delayMs: 10 });
    const res = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => f.svc.claim({ wallet: w(1), ip: `5.5.5.${i}` })));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(store.faucetCounts(f.t.now, FAUCET_WINDOW_MS)).toMatchObject({ last24h: 1, confirmed24h: 1 });
    store.close();
  });

  it("gives the claim back when the transaction fails, so the wallet can retry", async () => {
    const f = setup();
    f.chain.send.mockRejectedValueOnce(new Error("blockhash not found"));
    await expect(f.svc.claim({ wallet: w(1), ip: "1.1.1.1" })).rejects.toMatchObject({ status: 502, code: "FaucetFailed" });
    expect(f.svc.stats().claims24h).toBe(0);
    await expect(f.svc.claim({ wallet: w(1), ip: "1.1.1.1" })).resolves.toBeDefined();
  });

  it("gives the claim back when the failure is before anything was signed", async () => {
    const f = setup();
    f.chain.send.mockImplementationOnce((async () => { throw new Error("blockhash fetch failed"); }) as never);
    await expect(f.svc.claim({ wallet: w(1), ip: "1.1.1.1" })).rejects.toMatchObject({ code: "FaucetFailed" });
    expect(f.svc.stats().claims24h).toBe(0);
  });

  it("keeps the claim when the transaction was signed and the send then errors (it may still land)", async () => {
    const f = setup({ status: () => null });
    f.chain.send.mockImplementationOnce((async (_i: unknown, _p: unknown, opts: any) => { opts.onSigned("sigX", 1_000n); throw new Error("confirmation timed out"); }) as never);
    const e = await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" }).catch((x) => x);
    expect(e).toMatchObject({ status: 502, code: "FaucetPending", extra: { signature: "sigX" } });
    expect(f.svc.stats().claims24h).toBe(1);
    await expect(f.svc.claim({ wallet: w(1), ip: "2.2.2.2" })).rejects.toMatchObject({ code: "RateLimited", extra: { limit: "wallet" } });
  });

  it("a pending claim is resolved by its signature: landed stays, failed on chain releases, null before expiry stays, null after expiry releases, a status RPC that always throws stays", async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pend = async (o: { status: () => unknown; height?: bigint; statusThrows?: boolean }) => {
      const f = setup({ status: o.status, height: o.height });
      if (o.statusThrows) (f.chain.rpc as any).getSignatureStatuses = () => ({ send: async () => { throw new Error("rpc down"); } });
      f.chain.send.mockImplementationOnce((async (_i: unknown, _p: unknown, opts: any) => { opts.onSigned("sigX", 1_000n); throw new Error("timeout"); }) as never);
      await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" }).catch(() => {});
      await wait(600);
      return f.svc.stats().claims24h;
    };
    expect(await pend({ status: () => ({ err: null, confirmationStatus: "confirmed" }), height: 500n })).toBe(1);
    expect(await pend({ status: () => ({ err: { InstructionError: [0, "x"] } }), height: 500n })).toBe(0);
    expect(await pend({ status: () => null, height: 999n })).toBe(1); // blockhash still valid: it may yet land
    expect(await pend({ status: () => null, height: 1_001n })).toBe(0); // expired and absent: it can never land
    expect(await pend({ status: () => null, height: 1_001n, statusThrows: true })).toBe(1); // never saw an answer: stays counted
  });

  it("gives the claim back when the simulation fails, and does not leak the detail to the caller", async () => {
    const f = setup();
    f.chain.simulate.mockResolvedValueOnce({ ok: false, errorName: "SomethingInternal" } as never);
    const e = await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" }).catch((x) => x);
    expect(e).toMatchObject({ status: 502, code: "FaucetFailed" });
    expect(JSON.stringify(e.extra) + e.message).not.toMatch(/SomethingInternal/);
    expect(f.logs.join()).toMatch(/SomethingInternal/);
    expect(f.chain.send).not.toHaveBeenCalled();
    expect(f.svc.stats().claims24h).toBe(0);
  });

  it("refuses while the keeper is low on SOL for fees (503), without using a claim", async () => {
    const f = setup({ keeperSol: 100_000_000n });
    await expect(f.svc.claim({ wallet: w(1), ip: "1.1.1.1" })).rejects.toMatchObject({ status: 503, code: "FaucetEmpty" });
    expect(f.svc.stats().claims24h).toBe(0);
    expect(f.chain.send).not.toHaveBeenCalled();
  });

  it("rejects a malformed wallet, and the keeper / faucet / mint addresses, before taking a claim", async () => {
    const f = setup();
    for (const bad of ["", "not an address", "0xabc", addr(1), addr(2), MINT]) {
      await expect(f.svc.claim({ wallet: bad, ip: "1.1.1.1" })).rejects.toMatchObject({ status: 400, code: "BadRequest" });
    }
    expect(f.svc.stats()).toMatchObject({ claims24h: 0, rejected: { invalid: 6 } });
  });

  it("info and stats report the caps and counters", async () => {
    const f = setup();
    await f.svc.claim({ wallet: w(1), ip: "1.1.1.1" });
    expect(f.svc.info()).toMatchObject({
      enabled: true, testUsdcMint: MINT, usdcPerClaim: "1000000000", solTopUpLamports: "20000000", solBelowLamports: "10000000",
      caps: { perWalletPerDay: 1, perIpPerDay: 3, globalPerDay: 200 }, claims24h: 1, remainingToday: 199,
    });
    expect(f.svc.stats()).toMatchObject({ confirmed24h: 1, allTime: 1, served: 1 });
  });
});

describe("faucet logs", () => {
  it("never logs an rpc URL or key from a failed send", async () => {
    const f = setup();
    f.chain.send.mockImplementationOnce(async () => { throw new Error("fetch failed https://devnet.example/v1/SECRETKEY?api-key=abc"); });
    await expect(f.svc.claim({ wallet: w(9), ip: "1.1.1.1" })).rejects.toMatchObject({ code: "FaucetFailed" });
    expect(f.logs.join()).not.toMatch(/SECRETKEY|api-key=abc|devnet\.example/);
  });
});

describe("wallet watch (devnet)", () => {
  const DEMO = addr(50);
  function watch(o: { demoUsdc?: bigint | null; authority?: boolean; keeperSol?: bigint } = {}) {
    const sent: any[][] = [];
    const chain = {
      rpc: {
        getBalance: () => ({ send: async () => ({ value: o.keeperSol ?? 4_500_000_000n }) }),
        getTokenAccountBalance: () => ({
          send: async () => {
            if (o.demoUsdc === null) throw new Error("Invalid param: could not find account");
            return { value: { amount: String(o.demoUsdc ?? 984_880_000n), decimals: 6 } };
          },
        }),
      },
      simulate: vi.fn(async () => ({ ok: true })),
      send: vi.fn(async (ixs: any[]) => {
        sent.push(ixs);
        return { signature: `refill${sent.length}`, ok: true };
      }),
    };
    const logs: string[] = [];
    const ww = new WalletWatch(chain as never, {
      keeper: payer as never, minKeeperLamports: 1_500_000_000n,
      demo: { wallet: DEMO, mint: MINT, authority: o.authority === false ? undefined : (authority as never), belowUsdc: 200_000_000n, refillUsdc: 1_000_000_000n },
    }, (m) => logs.push(m), () => 42);
    return { ww, chain, sent, logs };
  }

  it("reports the keeper's SOL and the demo wallet's test USDC, and leaves a funded demo wallet alone", async () => {
    const x = watch();
    expect(await x.ww.tick()).toMatch(/keeper 4\.500 SOL, demo 984\.88 test USDC/);
    expect(x.ww.status).toMatchObject({ keeper: payer.address, keeperLamports: "4500000000", faucetMinKeeperLamports: "1500000000", demo: DEMO, demoUsdc: "984880000", refills: 0 });
    expect(x.chain.send).not.toHaveBeenCalled();
  });

  it("refills the demo wallet with 1,000 test USDC once it holds under $200, minted by the faucet key into its token account", async () => {
    const x = watch({ demoUsdc: 199_999_999n });
    expect(await x.ww.tick()).toMatch(/demo wallet refilled refill1/);
    expect(x.chain.simulate).toHaveBeenCalledTimes(1);
    const ixs = x.sent[0]!;
    const [ata] = await associatedTokenPda(DEMO, MINT, TOKEN_PROGRAM);
    const mintTo = ixs[2];
    expect(mintTo.programAddress).toBe(TOKEN_PROGRAM);
    expect(mintTo.data[0]).toBe(14); // MintToChecked
    expect(new DataView(mintTo.data.buffer, mintTo.data.byteOffset).getBigUint64(1, true)).toBe(1_000_000_000n);
    expect(mintTo.data[9]).toBe(6);
    expect(mintTo.accounts.map((a: { address: string }) => a.address)).toEqual([MINT, ata, authority.address]);
    expect(x.ww.status).toMatchObject({ demoUsdc: "1199999999", refills: 1, lastRefill: { at: 42, signature: "refill1", usdc: "1000000000" } });
    expect(x.logs.join()).toMatch(/refilled/);
  });

  it("a demo wallet with no token account yet counts as empty and is refilled", async () => {
    const x = watch({ demoUsdc: null });
    await x.ww.tick();
    expect(x.sent).toHaveLength(1);
  });

  it("without the faucet key it reports a low demo wallet and sends nothing; a refill that would fail is not sent", async () => {
    const noKey = watch({ demoUsdc: 5_000_000n, authority: false });
    expect(await noKey.ww.tick()).toMatch(/no faucet key/);
    expect(noKey.chain.send).not.toHaveBeenCalled();
    const refused = watch({ demoUsdc: 5_000_000n });
    refused.chain.simulate.mockResolvedValueOnce({ ok: false, error: "https://rpc.example/?api-key=SEC" } as never);
    await expect(refused.ww.tick()).rejects.toThrow(/demo refill would fail \(<url>\)/);
    expect(refused.chain.send).not.toHaveBeenCalled();
  });
});
