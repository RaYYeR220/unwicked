import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TxError } from "../src/errors";
import { buildOpen, openProtected } from "../src/open";
import { ProtectedTicket } from "../src/ProtectedTicket";
import { computeQuote } from "../src/quote";
import { toSigner, walletStandardSigner } from "../src/wallet";
import { OWNER, fixtureSource } from "./fixtureSource";

const SIG = "5".repeat(88);
const now = () => Math.floor(Date.now() / 1000);

async function setup(attested = true) {
  const source = fixtureSource();
  const mark = vi.spyOn(source, "mark");
  const data = await source.load("SOL");
  const series = data.series.find((s) => now() < s.expiryTs - s.saleCutoffSecs)!;
  const marginUsdc = 100_000_000n;
  const { q } = computeQuote({ data, series, mark: await source.mark("SOL"), now: now(), side: "long", leverage: 5, marginUsdc });
  const signAndSend = vi.fn(async (_tx: Uint8Array) => SIG);
  mark.mockClear();
  return { source, mark, signAndSend, args: { source, signer: { address: OWNER, signAndSend }, attested, data, series, side: "long" as const, leverage: 5, marginUsdc, shown: q! } };
}

describe("the sign path", () => {
  it("refuses before anything is built when eligibility is not confirmed", async () => {
    const t = await setup(false);
    await expect(openProtected(t.args)).rejects.toMatchObject({ title: "Eligibility not confirmed" });
    expect(t.mark).not.toHaveBeenCalled();
    expect(t.signAndSend).not.toHaveBeenCalled();
  });

  it("re-quotes on a fresh mark, then hands the host a transaction and returns its signature", async () => {
    const t = await setup();
    const done = await openProtected(t.args);
    expect(t.mark).toHaveBeenCalledTimes(1);
    expect(t.signAndSend).toHaveBeenCalledTimes(1);
    expect(t.signAndSend.mock.calls[0]![0].length).toBeGreaterThan(100);
    expect(done.signature).toBe(SIG);
  });

  it("never signs above the ceiling the ticket showed", async () => {
    const t = await setup();
    const low = { costUsdc: t.args.shown.costUsdc / 2n };
    await expect(openProtected({ ...t.args, shown: low })).rejects.toMatchObject({ title: "The price moved" });
    expect(t.signAndSend).not.toHaveBeenCalled();
  });

  it("a host that declines surfaces as Cancelled, with nothing sent", async () => {
    const t = await setup();
    const signer = { address: OWNER, signAndSend: async () => { throw new Error("User rejected the request"); } };
    await expect(openProtected({ ...t.args, signer })).rejects.toMatchObject({ title: "Cancelled" });
  });

  it("buildOpen signs nothing and binds the ceiling to the shown quote", async () => {
    const t = await setup();
    const b = await buildOpen(t.args);
    expect(b.ceiling).toBeGreaterThanOrEqual(b.fresh.costUsdc);
    expect(t.signAndSend).not.toHaveBeenCalled();
    expect(TxError).toBeTruthy();
  });
});

describe("wallet input", () => {
  it("wraps a Wallet Standard wallet and returns the base58 signature", async () => {
    const signAndSendTransaction = vi.fn(async () => [{ signature: new Uint8Array(64).fill(1) }]);
    const wallet = { features: { "solana:signAndSendTransaction": { signAndSendTransaction } }, accounts: [{ address: OWNER }] };
    const s = toSigner(wallet, "solana:devnet")!;
    expect(s.address).toBe(OWNER);
    const sig = await s.signAndSend(new Uint8Array([1]));
    expect(sig.length).toBeGreaterThan(60);
    expect(signAndSendTransaction).toHaveBeenCalledWith({ account: { address: OWNER }, transaction: new Uint8Array([1]), chain: "solana:devnet" });
  });
  it("passes a plain signer through, and throws on a wallet that cannot sign and send", () => {
    const own = { address: OWNER, signAndSend: async () => SIG };
    expect(toSigner(own)).toBe(own);
    expect(toSigner(null)).toBeNull();
    expect(() => walletStandardSigner({ wallet: { features: {} }, account: { address: OWNER } })).toThrow(/signAndSendTransaction/);
  });
});

describe("render", () => {
  it("prints the fixed rules and carries no wallet UI", () => {
    const html = renderToStaticMarkup(createElement(ProtectedTicket, { source: fixtureSource(), market: "SOL", side: "long", defaultLeverage: 5, theme: { accent: "#123456" } }));
    expect(html).toContain("Liquidation price");
    expect(html).toContain("none");
    expect(html).toContain("Connect a wallet to open");
    expect(html).toContain("--uw-accent:#123456");
    expect(html.toLowerCase()).not.toContain("select wallet");
  });
});

import { generateKeyPairSigner, getBase58Decoder, signBytes } from "@solana/kit";
import { signatureCovers } from "../src/open";

describe("signature verification (live mode)", () => {
  async function live() {
    const t = await setup();
    const buyer = await generateKeyPairSigner();
    const source = Object.assign(Object.create(t.source), { preview: false, confirm: vi.fn(async () => ({ err: null })) });
    return { t, buyer, source };
  }
  const b58 = getBase58Decoder();

  it("rejects a random, well-formed signature and shows no success", async () => {
    const { t, buyer, source } = await live();
    const random = b58.decode(crypto.getRandomValues(new Uint8Array(64)));
    const signer = { address: buyer.address, signAndSend: async () => random };
    await expect(openProtected({ ...t.args, source, signer })).rejects.toMatchObject({ title: "Signature not accepted" });
    expect(source.confirm).not.toHaveBeenCalled();
  });

  it("accepts the buyer's real signature over the exact message the widget sent", async () => {
    const { t, buyer, source } = await live();
    let sent: Uint8Array | undefined;
    const signer = {
      address: buyer.address,
      signAndSend: async (tx: Uint8Array) => {
        sent = tx;
        // wire format: 1 length byte, 64 signature bytes, then the message
        const message = tx.slice(1 + 64);
        return b58.decode(await signBytes(buyer.keyPair.privateKey, message));
      },
    };
    const done = await openProtected({ ...t.args, source, signer });
    expect(sent).toBeTruthy();
    expect(done.signature.length).toBeGreaterThan(60);
    expect(source.confirm).toHaveBeenCalledTimes(1);
  });

  it("rejects a valid signature over different bytes, and one from a different key", async () => {
    const { buyer } = await live();
    const other = await generateKeyPairSigner();
    const msg = new Uint8Array([1, 2, 3]);
    const good = b58.decode(await signBytes(buyer.keyPair.privateKey, msg));
    expect(await signatureCovers(buyer.address, good, msg)).toBe(true);
    expect(await signatureCovers(buyer.address, good, new Uint8Array([1, 2, 4]))).toBe(false);
    expect(await signatureCovers(other.address, good, msg)).toBe(false);
    expect(await signatureCovers(buyer.address, "not base58!", msg)).toBe(false);
  });

  async function paid(feePayerOf: (s: string, buyer: string) => Promise<string | null | undefined>) {
    const { t, buyer, source } = await live();
    Object.assign(source, { feePayerOf: vi.fn((s: string) => feePayerOf(s, buyer.address)) });
    const signer = { address: buyer.address, signAndSend: async (tx: Uint8Array) => b58.decode(await signBytes(buyer.keyPair.privateKey, tx.slice(65))) };
    return { t, buyer, source, run: () => openProtected({ ...t.args, source, signer, retryDelayMs: 1 }) };
  }

  it("fee payer: undefined skips the check", async () => {
    const p = await paid(async () => undefined);
    await expect(p.run()).resolves.toMatchObject({ signature: expect.any(String) });
  });

  it("fee payer: null then the buyer succeeds after a retry", async () => {
    let n = 0;
    const p = await paid(async (_s, buyer) => (n++ < 1 ? null : buyer));
    const r = await p.run();
    expect(r.detailsPending).toBeUndefined();
    expect(p.source.feePayerOf).toHaveBeenCalledTimes(2);
  });

  it("fee payer: still null after 3 reads is a success marked details-pending, not a failure", async () => {
    const p = await paid(async () => null);
    const r = await p.run();
    expect(r.detailsPending).toBe(true);
    expect(p.source.feePayerOf).toHaveBeenCalledTimes(3);
  });

  it("fee payer: a read that throws every time counts as null, so details-pending", async () => {
    const p = await paid(async () => {
      throw new Error("RPC lag");
    });
    const r = await p.run();
    expect(r.detailsPending).toBe(true);
    expect(p.source.feePayerOf).toHaveBeenCalledTimes(3);
  });

  it("fee payer: a non-null mismatch is refused", async () => {
    const p = await paid(async () => OWNER);
    await expect(p.run()).rejects.toMatchObject({ title: "Signature not accepted" });
    expect(p.source.feePayerOf).toHaveBeenCalledTimes(1);
  });

  it("refuses to run without confirm outside preview, and checks the fee payer when it can", async () => {
    const { t, buyer, source } = await live();
    const noConfirm = Object.assign(Object.create(t.source), { preview: false, confirm: undefined });
    const signer = { address: buyer.address, signAndSend: async () => SIG };
    await expect(openProtected({ ...t.args, source: noConfirm, signer })).rejects.toMatchObject({ title: "Cannot confirm" });
    const withPayer = Object.assign(source, { feePayerOf: async () => OWNER });
    const real = {
      address: buyer.address,
      signAndSend: async (tx: Uint8Array) => b58.decode(await signBytes(buyer.keyPair.privateKey, tx.slice(65))),
    };
    await expect(openProtected({ ...t.args, source: withPayer, signer: real })).rejects.toMatchObject({ title: "Signature not accepted" });
  });
});
