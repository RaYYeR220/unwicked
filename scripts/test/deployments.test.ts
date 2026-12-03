import { describe, expect, it } from "vitest";
import { checkRecordedHash, mergeDeployments } from "../lib/deployments.ts";
import { KNOWN_ONBOARDER, checkRegisterResponse } from "../lib/register-guard.ts";
import { DEPLOYER } from "../lib/constants.ts";

const H = "f7a508e36850ac2946440bcddde136666df9e32ccb19e2046a459985bde874bc";
const OTHER = "0".repeat(64);

describe("recorded build hash gate", () => {
  it("proceeds when the recorded hash equals the deployed one", () => {
    expect(checkRecordedHash(H, H)).toEqual([]);
  });
  it("refuses when the record is missing or malformed", () => {
    expect(checkRecordedHash(null, H).join()).toMatch(/no executableHash/);
    expect(checkRecordedHash(undefined, H).join()).toMatch(/no executableHash/);
    expect(checkRecordedHash("ABC", H).join()).toMatch(/not a 64-character/);
  });
  it("refuses a mismatch and prints both hashes", () => {
    const p = checkRecordedHash(OTHER, H).join();
    expect(p).toContain(OTHER);
    expect(p).toContain(H);
    expect(p).toMatch(/differs/);
  });
  it("refuses when the deployed hash cannot be read", () => {
    expect(checkRecordedHash(H, undefined).join()).toMatch(/could not be read/);
  });
});

describe("deployments file merge", () => {
  const upd = { admin: DEPLOYER as string, keeper: "K", riskAuthority: "R", deployer: DEPLOYER as string, programId: "P", hedger: "H", hedgerTrader: "T", lookupTable: "LUT", signatures: ["s1", "s2"], failed: false, now: "t" };
  it("keeps the recorded executable hash and never takes one from the chain", () => {
    expect(mergeDeployments({ executableHash: H }, upd).executableHash).toBe(H);
    expect(mergeDeployments({ executableHash: null }, upd).executableHash).toBeNull();
    expect(mergeDeployments({}, upd).executableHash).toBeNull();
  });
  it("accumulates init signatures without duplicates and keeps other recorded facts", () => {
    const a = mergeDeployments({ executableHash: H, signatures: { deploy: "d", init: ["s1"], smoke: ["x"] } }, upd);
    expect(a.signatures).toEqual({ deploy: "d", init: ["s1", "s2"], smoke: ["x"] });
    expect(a.status).toBe("initialized");
    expect(mergeDeployments({}, { ...upd, failed: true }).status).toBe("init-partial");
  });
});

describe("onboarder pin", () => {
  const base = {
    instructions: [] as never[],
    traderPda: "T",
    traderOnboarder: "SomeOtherOnboarder",
    txFeePayer: DEPLOYER,
    maxPositions: 128,
    includeRegisterTrader: true,
  };
  it("flags a changed onboarder", () => {
    const p = checkRegisterResponse(base, { deployer: DEPLOYER, hedger: "H", expectedTrader: "T", maxPositions: 128, onboarder: KNOWN_ONBOARDER });
    expect(p.join()).toMatch(/onboarder is SomeOtherOnboarder, expected the pinned EzkM8Y/);
  });
});

