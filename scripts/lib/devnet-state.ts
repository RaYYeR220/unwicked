/** One read of everything the devnet planner and verifier need from a devnet cluster. Read-only. */
import { type Address, getAddressDecoder } from "@solana/kit";
import {
  type Config,
  type MarkMirror,
  type Series,
  type Vault,
  MARK_MIRROR_ADDRESS,
  TOKEN_2022_PROGRAM,
  UNWICKED_PROGRAM_ID,
  associatedTokenPda,
  configPda,
  decodeConfig,
  decodeMarkMirror,
  decodeMarket,
  decodeSeries,
  decodeVault,
  liveSeriesOf,
  marketPda,
  shareMintPda,
  vaultPda,
  vaultUsdcPda,
} from "@unwicked/sdk";
import { type RawAccount, type SolRpc, getAccounts, mintSupply, tokenAmount } from "./chain.ts";
import { programDataPda } from "./ixs.ts";
import { type ProgramInfo, parseProgramAccounts } from "./state.ts";
import type { MarketState } from "./state.ts";

const addrDec = getAddressDecoder();

export interface TestMintInfo {
  exists: boolean;
  owner?: Address;
  decimals?: number;
  /** null = no mint authority (fixed supply). */
  mintAuthority?: Address | null;
  freezeAuthority?: Address | null;
  supply: bigint;
}

/** SPL Token mint layout: authority option (4 + 32), supply (8), decimals (1), initialized (1), freeze option (4 + 32). */
export function parseMint(a?: RawAccount): TestMintInfo {
  if (!a || a.data.length < 82) return { exists: !!a, owner: a?.owner, supply: 0n };
  const dv = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  return {
    exists: true,
    owner: a.owner,
    decimals: a.data[44],
    mintAuthority: dv.getUint32(0, true) === 1 ? addrDec.decode(a.data.slice(4, 36)) : null,
    freezeAuthority: dv.getUint32(46, true) === 1 ? addrDec.decode(a.data.slice(50, 82)) : null,
    supply: mintSupply(a),
  };
}

export interface DevnetState {
  nowSecs: number;
  /** Devnet slot at read time. */
  slot: bigint;
  program: ProgramInfo;
  config?: Config;
  vault?: Vault;
  vaultUsdcBalance: bigint;
  shareSupply: bigint;
  /** Share tokens the deployer (the seed depositor) holds. */
  deployerShares: bigint;
  shareMintOwner?: Address;
  derived: { vaultUsdc: Address; shareMint: Address };
  /** Present once `init_mark_mirror` ran. `mirrorOwner` is the account's owner program. */
  mirror?: MarkMirror;
  mirrorOwner?: Address;
  testMint: TestMintInfo;
  /** Test USDC the deployer holds. */
  deployerUsdc: bigint;
  demo: { sol: bigint; usdc: bigint };
  markets: MarketState[];
  series: { address: Address; series: Series }[];
}

export interface DevnetReadOptions {
  symbols: readonly string[];
  /** The test USDC mint (a key file's public half, or the recorded address). */
  testMint?: Address;
  deployer: Address;
  demo?: Address;
}

function safe<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

export async function readDevnet(rpc: SolRpc, o: DevnetReadOptions): Promise<DevnetState> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [programData] = await programDataPda();
  const [deployerSharesAta] = await associatedTokenPda(o.deployer, shareMint, TOKEN_2022_PROGRAM);
  const deployerUsdcAta = o.testMint ? (await associatedTokenPda(o.deployer, o.testMint))[0] : undefined;
  const demoUsdcAta = o.testMint && o.demo ? (await associatedTokenPda(o.demo, o.testMint))[0] : undefined;
  const mkts = await Promise.all(o.symbols.map(async (symbol) => ({ symbol, address: (await marketPda(symbol))[0] })));

  const keys: Address[] = [UNWICKED_PROGRAM_ID, programData, config, vault, vaultUsdc, shareMint, deployerSharesAta, MARK_MIRROR_ADDRESS, ...mkts.map((m) => m.address)];
  const extra: (Address | undefined)[] = [o.testMint, deployerUsdcAta, demoUsdcAta];
  const extraKeys = extra.filter((x): x is Address => !!x);
  const accs = await getAccounts(rpc, [...keys, ...extraKeys]);
  const at = (i: number) => accs[i];
  const extraAt = (a: Address | undefined) => (a ? accs[keys.length + extraKeys.indexOf(a)] : undefined);
  const mktStart = 8;

  const slot = (await rpc.getSlot({ commitment: "confirmed" }).send()) as bigint;
  const demoSol = o.demo ? (await rpc.getBalance(o.demo, { commitment: "confirmed" }).send()).value : 0n;
  const [cAcc, vAcc, vuAcc, smAcc, dsAcc, mirAcc] = [at(2), at(3), at(4), at(5), at(6), at(7)];

  const state: DevnetState = {
    nowSecs: Math.floor(Date.now() / 1000),
    slot,
    program: parseProgramAccounts(at(0), at(1)),
    config: cAcc ? safe(() => decodeConfig(cAcc.data)) : undefined,
    vault: vAcc ? safe(() => decodeVault(vAcc.data)) : undefined,
    vaultUsdcBalance: tokenAmount(vuAcc),
    shareSupply: mintSupply(smAcc),
    deployerShares: tokenAmount(dsAcc),
    shareMintOwner: smAcc?.owner,
    derived: { vaultUsdc, shareMint },
    mirror: mirAcc ? safe(() => decodeMarkMirror(mirAcc.data)) : undefined,
    mirrorOwner: mirAcc?.owner,
    testMint: parseMint(extraAt(o.testMint)),
    deployerUsdc: tokenAmount(extraAt(deployerUsdcAta)),
    demo: { sol: demoSol, usdc: tokenAmount(extraAt(demoUsdcAta)) },
    markets: mkts.map((m, k) => {
      const a = at(mktStart + k);
      return { ...m, market: a ? safe(() => decodeMarket(a.data)) : undefined };
    }),
    series: [],
  };

  const liveAddrs = state.markets.flatMap((m) => (m.market ? liveSeriesOf(m.market) : []));
  if (liveAddrs.length) {
    const sAccs = await getAccounts(rpc, liveAddrs);
    sAccs.forEach((a, i) => {
      const s = a ? safe(() => decodeSeries(a.data)) : undefined;
      if (s) state.series.push({ address: liveAddrs[i]!, series: s });
    });
  }
  return state;
}
