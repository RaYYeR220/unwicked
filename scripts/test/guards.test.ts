import { describe, expect, it } from "vitest";
import { address } from "@solana/kit";
import { PHOENIX_PROD, phoenixTraderPda } from "@unwicked/sdk";
import { DEPLOYER, HEDGER_PDA } from "../lib/constants.ts";
import { validateAuthorities } from "../lib/keys.ts";
import { REGISTER_TRADER_DISC, SET_CAPABILITIES_DISC, checkRegisterResponse, checkSimDelta } from "../lib/register-guard.ts";
import type { ApiInstruction, BuildRegisterResponse } from "../lib/phoenix.ts";
import { checkAgainstMap, findEntryByMarket, MAP_ENTRY_LEN, MAP_HEADER_LEN } from "../lib/perp-map.ts";
import { getAddressEncoder } from "@solana/kit";

const PH = PHOENIX_PROD.program;
const ONBOARDER = "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z";
const TRADER = "HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR";
const bytes = (hex: string, n = 18) => [...Buffer.from(hex, "hex"), ...Array(n - 8).fill(0)];
const k = (pubkey: string, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });

const good = (): BuildRegisterResponse => ({
  instructions: [
    {
      programId: PH,
      keys: [k(PH), k("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"), k("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"), k(DEPLOYER, true, true), k(HEDGER_PDA), k(TRADER, false, true), k("11111111111111111111111111111111")],
      data: bytes(REGISTER_TRADER_DISC),
    },
    {
      programId: PH,
      keys: [k(PH), k("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"), k("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"), k(ONBOARDER, true, false), k(TRADER, false, true)],
      data: bytes(SET_CAPABILITIES_DISC, 24),
    },
  ],
  traderPda: TRADER,
  traderOnboarder: ONBOARDER,
  txFeePayer: DEPLOYER,
  maxPositions: 128,
  includeRegisterTrader: true,
});
const exp = { deployer: DEPLOYER as string, hedger: HEDGER_PDA as string, expectedTrader: TRADER, maxPositions: 128 };

const systemTransfer: ApiInstruction = {
  programId: "11111111111111111111111111111111",
  keys: [k(DEPLOYER, true, true), k("EvilEvilEvilEvilEvilEvilEvilEvilEvilEvilEvi1", false, true)],
  data: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0xca, 0x9a, 0x3b],
};
const splTransfer: ApiInstruction = {
  programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  keys: [k("Src", false, true), k("Dst", false, true), k(DEPLOYER, true)],
  data: [3, 0, 202, 154, 59, 0, 0, 0, 0],
};
const setAuthority: ApiInstruction = {
  programId: "BPFLoaderUpgradeab1e11111111111111111111111",
  keys: [k("ProgramData", false, true), k(DEPLOYER, true), k("Evil")],
  data: [4, 0, 0, 0],
};

describe("register response allowlist", () => {
  it("the real shape passes", () => {
    expect(checkRegisterResponse(good(), exp)).toEqual([]);
  });

  it("the trader PDA in the allowlist is the one derived from the hedger", async () => {
    const [t] = await phoenixTraderPda(PH, HEDGER_PDA, 0);
    expect(t).toBe(TRADER);
  });

  it("refuses an extra System transfer", () => {
    const r = good();
    r.instructions.push(systemTransfer);
    expect(checkRegisterResponse(r, exp).join()).toMatch(/exactly 2 instructions, got 3/);
  });

  it("refuses an extra SPL transfer and a BPF loader SetAuthority", () => {
    for (const evil of [splTransfer, setAuthority]) {
      const r = good();
      r.instructions.push(evil);
      expect(checkRegisterResponse(r, exp).join()).toMatch(/exactly 2/);
    }
  });

  it("refuses a swapped-in instruction to another program, even at the right count", () => {
    for (const evil of [systemTransfer, splTransfer, setAuthority]) {
      const r = good();
      r.instructions[1] = evil;
      const p = checkRegisterResponse(r, exp).join("\n");
      expect(p).toMatch(/targets .*not the Phoenix program/);
      expect(p).toMatch(/instruction #1 is not set_trader_capabilities_delegated/);
    }
  });

  it("refuses a Phoenix instruction with an unknown discriminator", () => {
    const r = good();
    r.instructions[0]!.data = bytes("0102030405060708");
    expect(checkRegisterResponse(r, exp).join()).toMatch(/not register_trader/);
  });

  it("refuses a wrong payer, a response payer mismatch and a wrong trader PDA", () => {
    const wrongPayer = good();
    wrongPayer.txFeePayer = "SomeoneElse1111111111111111111111111111111";
    expect(checkRegisterResponse(wrongPayer, exp).join()).toMatch(/txFeePayer is .*not the deployer/);
    const swapped = good();
    swapped.instructions[0]!.keys[3] = k("Attacker11111111111111111111111111111111111", true, true);
    expect(checkRegisterResponse(swapped, exp).join()).toMatch(/signers are \[Attacker.*expected only the deployer/);
    const trader = good();
    trader.traderPda = "OtherTrader";
    expect(checkRegisterResponse(trader, exp).join()).toMatch(/not the derived/);
  });

  it("refuses extra signers and an onboarder who is the deployer", () => {
    const extra = good();
    extra.instructions[0]!.keys.push(k("Extra", true));
    expect(checkRegisterResponse(extra, exp).join()).toMatch(/instruction #0 signers/);
    const second = good();
    second.instructions[1]!.keys.push(k(DEPLOYER, true, true));
    expect(checkRegisterResponse(second, exp).join()).toMatch(/instruction #1 signers|referenced by instruction #1/);
    const dep = good();
    dep.traderOnboarder = DEPLOYER;
    expect(checkRegisterResponse(dep, exp).join()).toMatch(/onboarder is the deployer/);
  });

  it("refuses when the hedger or trader are missing from instruction #0, or wrongly flagged", () => {
    const noHedger = good();
    noHedger.instructions[0]!.keys = noHedger.instructions[0]!.keys.filter((x) => x.pubkey !== HEDGER_PDA);
    expect(checkRegisterResponse(noHedger, exp).join()).toMatch(/hedger PDA/);
    const signedHedger = good();
    signedHedger.instructions[0]!.keys.find((x) => x.pubkey === HEDGER_PDA)!.isSigner = true;
    expect(checkRegisterResponse(signedHedger, exp).join()).toMatch(/hedger PDA must be read-only/);
    const roTrader = good();
    roTrader.instructions[0]!.keys.find((x) => x.pubkey === TRADER)!.isWritable = false;
    expect(checkRegisterResponse(roTrader, exp).join()).toMatch(/trader PDA must be writable/);
  });

  it("refuses maxPositions that differ from the request or sit outside 32..=128", () => {
    const r = good();
    r.maxPositions = 64;
    expect(checkRegisterResponse(r, exp).join()).toMatch(/response is 64, requested 128/);
    expect(checkRegisterResponse(good(), { ...exp, maxPositions: 16 }).join()).toMatch(/outside 32..=128/);
    expect(checkRegisterResponse(good(), { ...exp, maxPositions: 129 }).join()).toMatch(/outside 32..=128/);
  });
});

describe("register simulation delta", () => {
  const base = { preSol: 1_000_000_000n, postSol: 970_000_000n, preUsdc: 5_000_000n, postUsdc: 5_000_000n, expectedRent: 30_000_000n, feeAllowance: 50_000n };
  it("accepts rent + fee and unchanged USDC (also when the ATA does not exist)", () => {
    expect(checkSimDelta(base)).toEqual([]);
    expect(checkSimDelta({ ...base, preUsdc: null, postUsdc: null })).toEqual([]);
  });
  it("refuses an extra SOL drain", () => {
    expect(checkSimDelta({ ...base, postSol: 400_000_000n }).join()).toMatch(/SOL drops/);
  });
  it("refuses any USDC movement", () => {
    expect(checkSimDelta({ ...base, postUsdc: 4_999_999n }).join()).toMatch(/USDC changes/);
    expect(checkSimDelta({ ...base, preUsdc: null, postUsdc: 0n }).join()).toMatch(/USDC changes/);
  });
});

describe("init_config authorities", () => {
  const ok = {
    deployer: DEPLOYER as string,
    keeper: "FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6B",
    riskAuthority: "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z",
    keeperFileAddress: "FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6B",
    riskFileAddress: "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z",
    keeperPath: "k.json",
    riskPath: "r.json",
  };
  it("accepts two distinct on-curve keys whose files match", () => {
    expect(validateAuthorities({ ...ok, keeper: "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z", keeperFileAddress: "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z", riskAuthority: "GPNpzUv8dwph9bvFYQN66SLPJhyirMexugRkoxeHdA6r", riskFileAddress: "GPNpzUv8dwph9bvFYQN66SLPJhyirMexugRkoxeHdA6r" })).toEqual([]);
  });
  it("requires both keypair files and both pubkeys", () => {
    const p = validateAuthorities({ ...ok, keeperFileAddress: undefined, riskFileAddress: undefined, keeper: undefined, riskAuthority: undefined }).join("\n");
    expect(p).toMatch(/KEEPER_PUBKEY/);
    expect(p).toMatch(/RISK_AUTHORITY_PUBKEY/);
    expect(p).toMatch(/keeper keypair file/);
    expect(p).toMatch(/risk authority keypair file/);
  });
  it("refuses a pubkey that does not match its file, equal roles and the deployer", () => {
    expect(validateAuthorities({ ...ok, keeperFileAddress: "6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr" }).join()).toMatch(/not the public key of k.json/);
    const same = "6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr";
    expect(validateAuthorities({ ...ok, keeper: same, keeperFileAddress: same, riskAuthority: same, riskFileAddress: same }).join()).toMatch(/same key/);
    const d = DEPLOYER as string;
    expect(validateAuthorities({ ...ok, keeper: d, keeperFileAddress: d }).join()).toMatch(/keeper is the deployer/);
    expect(validateAuthorities({ ...ok, riskAuthority: d, riskFileAddress: d }).join()).toMatch(/risk authority is the deployer/);
  });
  it("refuses an off-curve address (a PDA cannot sign)", () => {
    const pda = HEDGER_PDA as string;
    expect(validateAuthorities({ ...ok, keeper: pda, keeperFileAddress: pda }).join()).toMatch(/off the ed25519 curve/);
  });
});

describe("PerpAssetMap entry check", () => {
  const enc = getAddressEncoder();
  const MARKET = "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7";
  function map(slots: number, at: number, over: { symbol?: string; tick?: bigint; dec?: number; asset?: number; tomb?: number; market?: string } = {}) {
    const d = new Uint8Array(MAP_HEADER_LEN + slots * MAP_ENTRY_LEN);
    new DataView(d.buffer).setUint32(32, slots, true);
    const e = MAP_HEADER_LEN + at * MAP_ENTRY_LEN;
    d.set(new TextEncoder().encode(over.symbol ?? "BTC"), e);
    d.set(enc.encode(address(over.market ?? MARKET)), e + 920);
    new DataView(d.buffer).setBigUint64(e + 952, over.tick ?? 100n, true);
    new DataView(d.buffer).setUint16(e + 960, (over.asset ?? 1) & 0xffff, true);
    d[e + 962] = (over.dec ?? 4) & 0xff;
    new DataView(d.buffer).setUint16(e + 964, ((over.asset ?? 1) >> 16) & 0xffff, true);
    d[e + 1466] = over.tomb ?? 0;
    return d;
  }
  const exp = { symbol: "BTC", marketPubkey: MARKET, tickSize: 100n, baseLotsDecimals: 4, assetId: 1 };

  it("returns the slot, which differs from the REST asset id for high ids", () => {
    const d = map(5, 3, { asset: 65556 });
    const c = checkAgainstMap(d, { ...exp, assetId: 65556 });
    expect(c.problems).toEqual([]);
    expect(c.entry?.slot).toBe(3);
  });
  it("refuses a market that is not in the map, a tombstoned slot, and any field mismatch", () => {
    expect(checkAgainstMap(map(5, 3), { ...exp, marketPubkey: "11111111111111111111111111111112" }).problems.join()).toMatch(/not in Phoenix's on-chain PerpAssetMap/);
    expect(findEntryByMarket(map(5, 3, { tomb: 1 }), MARKET)).toBeUndefined();
    expect(checkAgainstMap(map(5, 3, { symbol: "BTCX" }), exp).problems.join()).toMatch(/on-chain symbol is "BTCX"/);
    expect(checkAgainstMap(map(5, 3, { tick: 10n }), exp).problems.join()).toMatch(/tick size 10/);
    expect(checkAgainstMap(map(5, 3, { dec: 3 }), exp).problems.join()).toMatch(/lot decimals 3/);
    expect(checkAgainstMap(map(5, 3, { asset: 2 }), exp).problems.join()).toMatch(/asset id 2/);
  });
});
