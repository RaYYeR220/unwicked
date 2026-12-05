/**
 * `init:devnet` end to end in dry-run mode against two mock JSON-RPC servers (a "devnet" and a "mainnet" fixture):
 * the real script runs as a child process, reads the fixture Phoenix PerpAssetMap, plans, and writes nothing.
 * Also checks the safety properties: a wrong cluster is refused, the mainnet side only ever sees reads, and no
 * key file is created in a dry run.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { GENESIS_HASH, PHOENIX_PROD } from "@unwicked/sdk";
import { DEVNET_MARKETS } from "../lib/devnet.ts";
import { parsePhoenixMarkets } from "../lib/markets.ts";
import { MAP_ENTRY_LEN, MAP_HEADER_LEN } from "../lib/perp-map.ts";

const root = resolve(__dirname, "..", "..");
const saved = parsePhoenixMarkets((JSON.parse(readFileSync(join(root, "scripts/data/phoenix-launch-markets.json"), "utf8")) as { markets: unknown[] }).markets);

// ---- fixtures: a Phoenix GlobalConfig + PerpAssetMap holding the ten launch markets at mainnet slot 1,000,000

const MAINNET_SLOT = 1_000_000;
const MAP_ADDRESS = getAddressDecoder().decode(new Uint8Array(32).fill(0x42));
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const bs58 = (a: string) => {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of a) n = n * 58n + BigInt(alphabet.indexOf(ch));
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
};

function phoenixGlobalConfig(): Uint8Array {
  const d = new Uint8Array(1120);
  d.set(bs58(MAP_ADDRESS), 360);
  return d;
}

function perpAssetMap(markAgeSlots: number): Uint8Array {
  const slotCount = DEVNET_MARKETS.length;
  const d = new Uint8Array(MAP_HEADER_LEN + slotCount * MAP_ENTRY_LEN);
  new DataView(d.buffer).setUint32(32, slotCount, true);
  DEVNET_MARKETS.forEach((r, i) => {
    const id = saved.find((m) => m.symbol === r.symbol)!;
    const e = d.subarray(MAP_HEADER_LEN + i * MAP_ENTRY_LEN, MAP_HEADER_LEN + (i + 1) * MAP_ENTRY_LEN);
    const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
    e.set(new TextEncoder().encode(r.symbol), 0);
    dv.setBigUint64(32, BigInt(MAINNET_SLOT - markAgeSlots), true);
    dv.setBigUint64(40, 5_000_000n + BigInt(i), true);
    e.set(bs58(id.marketPubkey), 920);
    dv.setBigUint64(952, id.tickSize, true);
    dv.setUint16(960, id.assetId & 0xffff, true);
    dv.setInt8(962, id.baseLotsDecimals);
    dv.setUint16(964, id.assetId >>> 16, true);
  });
  return d;
}

interface Mock {
  server: Server;
  url: string;
  methods: string[];
}

async function mockRpc(genesis: string, accounts: Map<string, Uint8Array>, slot: number): Promise<Mock> {
  const methods: string[] = [];
  const acct = (a: string) => {
    const data = accounts.get(a);
    return data ? { data: [b64(data), "base64"], executable: false, lamports: 1_000_000, owner: "11111111111111111111111111111111", rentEpoch: 0, space: data.length } : null;
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = JSON.parse(body) as { id: number; method: string; params?: any[] };
      methods.push(j.method);
      const ctx = { slot };
      let result: unknown;
      switch (j.method) {
        case "getGenesisHash": result = genesis; break;
        case "getSlot": result = slot; break;
        case "getBalance": result = { context: ctx, value: 10_000_000_000 }; break;
        case "getMinimumBalanceForRentExemption": result = (Number(j.params![0]) + 128) * 6960; break;
        case "getMultipleAccounts": result = { context: ctx, value: (j.params![0] as string[]).map(acct) }; break;
        case "getAccountInfo": {
          const a = acct(j.params![0]);
          const cfg = j.params![1] as { dataSlice?: { offset: number; length: number } } | undefined;
          if (a && cfg?.dataSlice) {
            const full = accounts.get(j.params![0])!;
            const part = full.subarray(cfg.dataSlice.offset, cfg.dataSlice.offset + cfg.dataSlice.length);
            a.data = [b64(part), "base64"];
          }
          result = { context: ctx, value: a };
          break;
        }
        default:
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `mock: ${j.method} not served` } }));
          return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}`, methods };
}

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), join(root, "scripts/init-devnet.ts"), ...args], { cwd: root, timeout: 90_000 }, (err, stdout, stderr) => {
      done({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

describe("init:devnet dry run against fixtures", () => {
  let devnet: Mock;
  let mainnet: Mock;
  let staleMainnet: Mock;
  let wrongCluster: Mock;
  let tmp: string;
  const mainnetAccounts = (age: number) =>
    new Map<string, Uint8Array>([
      [PHOENIX_PROD.globalConfig, phoenixGlobalConfig()],
      [MAP_ADDRESS, perpAssetMap(age)],
    ]);

  beforeAll(async () => {
    devnet = await mockRpc(GENESIS_HASH.devnet, new Map(), 2_000);
    mainnet = await mockRpc(GENESIS_HASH.mainnet, mainnetAccounts(4), MAINNET_SLOT);
    staleMainnet = await mockRpc(GENESIS_HASH.mainnet, mainnetAccounts(400), MAINNET_SLOT);
    wrongCluster = await mockRpc(GENESIS_HASH.mainnet, new Map(), 2_000);
    tmp = mkdtempSync(join(tmpdir(), "init-devnet-"));
  });
  afterAll(() => {
    for (const m of [devnet, mainnet, staleMainnet, wrongCluster]) m.server.close();
  });

  const common = () => [
    "--out-dir", join(tmp, "out"),
    "--faucet-keypair", join(tmp, "faucet.json"),
    "--mint-keypair", join(tmp, "mint.json"),
    "--keeper-keypair", join(tmp, "keeper.json"),
    "--risk-authority-keypair", join(tmp, "risk.json"),
    "--demo-keypair", join(tmp, "demo.json"),
    "--deployer-keypair", join(tmp, "deployer.json"),
  ];

  it("plans the whole launch, shows the ten marks it would post, and creates nothing", async () => {
    const r = await run(["--rpc", devnet.url, "--mainnet-rpc", mainnet.url, ...common()]);
    expect(r.stderr).not.toMatch(/ERROR/);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/DRY RUN/);
    expect(r.stdout).toMatch(/10 of 10 launch markets found, identities match the saved snapshot/);
    for (const m of DEVNET_MARKETS) expect(r.stdout).toMatch(new RegExp(`post  ${m.symbol}\\s+map slot\\s+\\d+`));
    expect(r.stdout).toMatch(/post_marks BTC ETH SOL NVDA TSLA SPY QQQ GOLD WTIOIL EURUSD \(\d+ bytes\)/);
    expect(r.stdout).toMatch(/TODO\s+test USDC mint/);
    expect(r.stdout).toMatch(/BLOCKED init_config  \(program not deployed on this cluster\)/);
    expect(r.stdout).toMatch(/101000\.000000 test USDC {2}minted by the faucet: seed 100000\.000000 \+ demo 1000\.000000/);
    // nothing created: no key files, no deployments record touched
    for (const f of ["faucet.json", "mint.json", "keeper.json", "risk.json", "demo.json"]) expect(existsSync(join(tmp, f))).toBe(false);
    // a secret never reaches the output
    expect(r.stdout).not.toMatch(/\[\s*\d+,\s*\d+,\s*\d+/);
    // only reads, on both sides
    const writes = /^(send|simulate|requestAirdrop)/i;
    expect([...devnet.methods, ...mainnet.methods].filter((m) => writes.test(m))).toEqual([]);
    const reads = new Set(["getGenesisHash", "getMultipleAccounts", "getAccountInfo", "getSlot"]);
    expect(mainnet.methods.filter((m) => !reads.has(m))).toEqual([]);
    expect(mainnet.methods).toContain("getAccountInfo");
    // the dry-run record is written to the out dir only
    expect(readdirSync(join(tmp, "out")).some((f) => f.startsWith("devnet-dryrun-"))).toBe(true);
  }, 120_000);

  it("refuses an rpc that is not devnet, even for a dry run, before reading anything else", async () => {
    const r = await run(["--rpc", wrongCluster.url, "--mainnet-rpc", mainnet.url, ...common()]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/refusing to run: the rpc is mainnet, expected devnet/);
    expect(wrongCluster.methods).toEqual(["getGenesisHash"]);
  }, 120_000);

  it("a devnet rpc given as the mainnet source is not used: marks are unavailable and post_marks is blocked", async () => {
    const r = await run(["--rpc", devnet.url, "--mainnet-rpc", devnet.url, ...common()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Phoenix mainnet marks: UNAVAILABLE \(mainnet read rpc: the rpc is devnet, expected mainnet/);
    expect(r.stdout).not.toMatch(/post {2}BTC/);
  }, 120_000);

  it("does not post a mainnet mark older than 150 slots (devnet freshness then lapses, fail closed)", async () => {
    const r = await run(["--rpc", devnet.url, "--mainnet-rpc", staleMainnet.url, ...common()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/SKIP  BTC\s+mainnet mark is 400 slots old \(limit 150\)/);
    expect(r.stdout).not.toMatch(/post  BTC/);
  }, 120_000);

  it("--send without --yes sends nothing", async () => {
    const before = devnet.methods.length;
    const r = await run(["--send", "--rpc", devnet.url, "--mainnet-rpc", mainnet.url, ...common()]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--send needs --yes/);
    expect(devnet.methods.length).toBe(before);
  }, 120_000);
});
