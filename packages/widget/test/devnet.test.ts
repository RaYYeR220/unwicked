import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { explainError } from "../src/errors";
import { createKeeperSource } from "../src/keeperSource";
import { ProtectedTicket } from "../src/ProtectedTicket";
import { fixtureSource } from "./fixtureSource";

describe("a devnet host's words and mark", () => {
  it("calls the margin USDC by default and whatever the host passes otherwise", () => {
    const base = { source: fixtureSource(), market: "SOL", side: "long" as const };
    const plain = renderToStaticMarkup(createElement(ProtectedTicket, base));
    expect(plain).toContain(">USDC<");
    const devnet = renderToStaticMarkup(createElement(ProtectedTicket, { ...base, currencyLabel: "test USDC" }));
    expect(devnet).toContain(">test USDC<");
    expect(devnet).not.toContain(">USDC<");
  });

  it("puts the currency into the error words", () => {
    expect(explainError(new Error("insufficient funds for fee"), [], "test USDC").message).toContain("enough test USDC");
    expect(explainError(new Error("could not find account"), [], "test USDC").message).toContain("no test USDC account");
    expect(explainError(new Error("insufficient funds")).message).toContain("enough USDC (");
  });

  it("takes the mark from the host's own source when it supplies one, and from Phoenix otherwise", async () => {
    const fetched: string[] = [];
    const fetchStub = (async (u: string | URL | Request) => {
      fetched.push(String(u));
      return Response.json({ markPrice: { price: 100 } });
    }) as typeof fetch;
    const chain = (await import("./fixtureSource")).fixtureSource();
    const ownMark = vi.fn(async () => 123_000_000_000_000n);
    const withOwn = createKeeperSource({ keeperUrl: "/k", phoenixUrl: "/p", chain, fetch: fetchStub, mark: ownMark });
    expect(await withOwn.mark("SOL")).toBe(123_000_000_000_000n);
    expect(ownMark).toHaveBeenCalledWith("SOL");
    expect(fetched).toEqual([]);
    const plain = createKeeperSource({ keeperUrl: "/k", phoenixUrl: "/p", chain, fetch: fetchStub });
    expect(await plain.mark("SOL")).toBe(100_000_000_000_000n);
    expect(fetched).toEqual(["/p/v1/market/SOL/mark-price"]);
  });
});
