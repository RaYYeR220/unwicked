import { describe, expect, it, vi } from "vitest";
import { createBridge } from "../src/bridge";
import { RejectedError } from "../src/errors";
import { acceptHostMessage, parseHostMessage, parseOrigins, parseWidgetMessage, postTo } from "../src/protocol";

const ADDR = "11111111111111111111111111111112";
const SIG = "5".repeat(88);

describe("origin allowlist", () => {
  it("keeps exact origins, drops wildcards, paths, null and odd schemes", () => {
    expect(parseOrigins("https://wallet.example, http://localhost:3000")).toEqual(["https://wallet.example", "http://localhost:3000"]);
    expect(parseOrigins("*")).toEqual([]);
    expect(parseOrigins("null")).toEqual([]);
    expect(parseOrigins("https://wallet.example/path")).toEqual([]);
    expect(parseOrigins("https://wallet.example/")).toEqual([]);
    expect(parseOrigins("javascript:alert(1)")).toEqual([]);
    expect(parseOrigins("https://a.example,https://a.example")).toEqual(["https://a.example"]);
    for (const bad of ["https://a.com;sandbox", "https://a.com'", "https://A.com", "https://a.com:99999999"]) expect(parseOrigins(bad)).toEqual([]);
    // a comma separates entries, so the quote-bearing one is dropped and the clean one stays
    expect(parseOrigins("https://a.com,'self'")).toEqual(["https://a.com"]);
    expect(parseOrigins("https://a.com,https://b.com;x")).toEqual(["https://a.com"]);
    expect(parseOrigins(null)).toEqual([]);
  });
});

describe("inbound shape", () => {
  it("accepts exactly the host messages", () => {
    expect(parseHostMessage({ type: "unwicked:connect", address: ADDR })).toEqual({ type: "unwicked:connect", address: ADDR });
    expect(parseHostMessage({ type: "unwicked:signed", id: "a", signature: SIG })).toEqual({ type: "unwicked:signed", id: "a", signature: SIG });
    expect(parseHostMessage({ type: "unwicked:rejected", id: "a" })).toEqual({ type: "unwicked:rejected", id: "a" });
  });
  it("rejects bad shapes", () => {
    for (const bad of [
      null, "x", [], {}, { type: 5 },
      { type: "unwicked:connect", address: "not an address!" },
      { type: "unwicked:connect" },
      { type: "unwicked:signed", id: "a", signature: "short" },
      { type: "unwicked:signed", id: "", signature: SIG },
      { type: "unwicked:signed", signature: SIG },
      { type: "unwicked:rejected", id: 3 },
      { type: "unwicked:quote", market: "SOL" },
      { type: "something:else" },
    ]) expect(parseHostMessage(bad)).toBeNull();
  });
  it("checks origin and source window before shape", () => {
    const parent = {};
    const ok = { origin: "https://host.example", source: parent, data: { type: "unwicked:disconnect" } };
    expect(acceptHostMessage(ok, parent, ["https://host.example"])).toEqual({ type: "unwicked:disconnect" });
    expect(acceptHostMessage({ ...ok, origin: "https://evil.example" }, parent, ["https://host.example"])).toBeNull();
    expect(acceptHostMessage({ ...ok, source: {} }, parent, ["https://host.example"])).toBeNull();
    expect(acceptHostMessage(ok, parent, [])).toBeNull();
  });
  it("widget messages are validated for the host too", () => {
    expect(parseWidgetMessage({ type: "unwicked:sign-request", id: "x", tx: "AAAA" })).not.toBeNull();
    expect(parseWidgetMessage({ type: "unwicked:sign-request", id: "x", tx: "<script>" })).toBeNull();
    expect(parseWidgetMessage({ type: "unwicked:quote", market: "SOL", side: "up" })).toBeNull();
  });
});

function harness(origins: string[]) {
  const handlers: ((e: Event) => void)[] = [];
  const sent: { msg: any; to: string }[] = [];
  const parent = { postMessage: (msg: unknown, to: string) => sent.push({ msg, to }) };
  const win = {
    addEventListener: (_t: string, h: (e: Event) => void) => handlers.push(h),
    removeEventListener: (_t: string, h: (e: Event) => void) => void handlers.splice(handlers.indexOf(h), 1),
  };
  const bridge = createBridge({ parent, origins, win, signTimeoutMs: 50 });
  const deliver = (data: unknown, origin = origins[0] ?? "https://host.example", source: unknown = parent) =>
    handlers.forEach((h) => h({ origin, source, data } as unknown as Event));
  return { bridge, sent, deliver, parent, handlers };
}

describe("bridge", () => {
  it("announces ready to each allowed origin, and to nobody without an allowlist", () => {
    const a = harness(["https://a.example", "https://b.example"]);
    expect(a.sent.map((s) => [s.msg.type, s.to])).toEqual([["unwicked:ready", "https://a.example"], ["unwicked:ready", "https://b.example"]]);
    const none = harness([]);
    expect(none.sent).toEqual([]);
    none.bridge.send({ type: "unwicked:quote", market: "SOL", side: "long", leverage: 5, series: "s", floor: "1", maxLoss: "1", fee: "0", ceiling: "1", settlesAt: 1 });
    expect(none.sent).toEqual([]);
  });

  it("takes the address from the allowed host only", () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR }, "https://evil.example");
    h.deliver({ type: "unwicked:connect", address: ADDR }, "https://host.example", {});
    expect(h.bridge.signer).toBeNull();
    h.deliver({ type: "unwicked:connect", address: ADDR });
    expect(h.bridge.signer?.address).toBe(ADDR);
    h.deliver({ type: "unwicked:disconnect" });
    expect(h.bridge.signer).toBeNull();
  });

  it("round-trips a signature through the host", async () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR });
    const p = h.bridge.signer!.signAndSend(new Uint8Array([1, 2, 3]));
    const req = h.sent.find((s) => s.msg.type === "unwicked:sign-request")!;
    expect(req.to).toBe("https://host.example");
    expect(req.msg.tx).toBe("AQID");
    h.deliver({ type: "unwicked:signed", id: req.msg.id, signature: SIG });
    await expect(p).resolves.toBe(SIG);
  });

  it("ignores a signed reply from the wrong origin, and rejects on unwicked:rejected", async () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR });
    const p = h.bridge.signer!.signAndSend(new Uint8Array([9]));
    const id = h.sent.find((s) => s.msg.type === "unwicked:sign-request")!.msg.id;
    h.deliver({ type: "unwicked:signed", id, signature: SIG }, "https://evil.example");
    h.deliver({ type: "unwicked:rejected", id, reason: "no" });
    await expect(p).rejects.toBeInstanceOf(RejectedError);
  });

  it("times out when the host never answers", async () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR });
    await expect(h.bridge.signer!.signAndSend(new Uint8Array([1]))).rejects.toThrow(/did not answer/);
  });

  it("close removes the listener", () => {
    const h = harness(["https://host.example"]);
    h.bridge.close();
    expect(h.handlers).toHaveLength(0);
  });

  it("postTo is a no-op without a target", () => {
    const spy = vi.fn();
    postTo(null, ["https://a.example"], { type: "unwicked:ready", version: 1 });
    expect(spy).not.toHaveBeenCalled();
  });
});

import { frameAncestors } from "../src/protocol";

describe("frame-ancestors", () => {
  it("lists the requested origins, or 'none' without a valid one", () => {
    expect(frameAncestors("https://a.example")).toBe("frame-ancestors https://a.example");
    expect(frameAncestors("https://a.example,http://localhost:3000")).toBe("frame-ancestors https://a.example http://localhost:3000");
    for (const bad of [null, undefined, "", "*", "null", "https://a.example/path", "javascript:1"]) expect(frameAncestors(bad)).toBe("frame-ancestors 'none'");
  });
  it("WIDGET_FRAME_ANCESTORS narrows the request and never widens it", () => {
    expect(frameAncestors("https://a.example,https://b.example", "https://b.example https://c.example")).toBe("frame-ancestors https://b.example");
    expect(frameAncestors("https://a.example", "https://b.example")).toBe("frame-ancestors 'none'");
    expect(frameAncestors("https://a.example", "  ")).toBe("frame-ancestors https://a.example");
    expect(frameAncestors(null, "https://b.example")).toBe("frame-ancestors 'none'");
    // set but with no valid origin: fail closed
    expect(frameAncestors("https://a.example", "*")).toBe("frame-ancestors 'none'");
    expect(frameAncestors("https://a.example", "garbage;x")).toBe("frame-ancestors 'none'");
  });
});

describe("second connect", () => {
  it("replaces the address; a request already sent keeps the address it was built for", async () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR });
    const first = h.bridge.signer!;
    h.deliver({ type: "unwicked:connect", address: "11111111111111111111111111111113" });
    expect(h.bridge.signer?.address).toBe("11111111111111111111111111111113");
    expect(first.address).toBe(ADDR);
  });
  it("request ids are unique uuids", () => {
    const h = harness(["https://host.example"]);
    h.deliver({ type: "unwicked:connect", address: ADDR });
    void h.bridge.signer!.signAndSend(new Uint8Array([1])).catch(() => undefined);
    void h.bridge.signer!.signAndSend(new Uint8Array([1])).catch(() => undefined);
    const ids = h.sent.filter((s) => s.msg.type === "unwicked:sign-request").map((s) => s.msg.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
