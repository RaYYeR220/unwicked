/** One read of everything the planner and the verifier need from a cluster. Read-only. */
import { createHash } from "node:crypto";
import { type Address, getAddressDecoder } from "@solana/kit";
import {
  type Config,
  type Market,
  type Series,
  PHOENIX_PROD,
  associatedTokenPda,
  configPda,
  decodeConfig,
  decodeMarket,
  decodeSeries,
  decodeVault,
  hedgerPda,
  liveSeriesOf,
  marketPda,
  phoenixTraderPda,
  vaultPda,
  vaultUsdcPda,
  shareMintPda,
  UNWICKED_PROGRAM_ID,
  TOKEN_2022_PROGRAM,
  type Vault,
} from "@unwicked/sdk";
import { type RawAccount, type SolRpc, getAccounts, mintSupply, tokenAmount } from "./chain.ts";
import { DEPLOYER } from "./constants.ts";
import { programDataPda } from "./ixs.ts";
import { type TraderHeader, parseTraderHeader } from "./phoenix.ts";

const addrDec = getAddressDecoder();
const PROGRAM_DATA_HEADER = 45;

export interface ProgramInfo {
  /** Program account exists and is executable. */
  deployed: boolean;
  programDataAddress?: Address;
  /** Upgrade authority; null = immutable. Undefined when the program data could not be read. */
  upgradeAuthority?: Address | null;
  lastDeploySlot?: bigint;
  /** Bytes of ELF after the 45-byte header, trailing zero padding removed (what solana-verify hashes). */
  executableLen?: number;
  /** sha256 hex of the trimmed executable bytes. */
  hash?: string;
}

export interface MarketState {
  symbol: string;
  address: Address;
  market?: Market;
}

export interface OnchainState {
  nowSecs: number;
  program: ProgramInfo;
  config?: Config;
  vault?: Vault;
  vaultUsdcBalance: bigint;
  shareSupply: bigint;
  /** Share tokens held by the deployer (the seed depositor). */
  deployerShares: bigint;
  shareMintOwner?: Address;
  hedger: Address;
  /** PDAs the vault must point at. */
  derived: { vaultUsdc: Address; shareMint: Address };
  trader: { address: Address; account?: RawAccount; header?: TraderHeader };
  isolated: { sub: number; address: Address; exists: boolean }[];
  markets: MarketState[];
  series: { address: Address; series: Series }[];
}

/** Hash the way `solana-verify get-program-hash` does: sha256 of the program data with trailing zeros stripped. */
export function trimmedHash(elf: Uint8Array): { hash: string; len: number } {
  let end = elf.length;
  while (end > 0 && elf[end - 1] === 0) end--;
  return { hash: createHash("sha256").update(elf.subarray(0, end)).digest("hex"), len: end };
}

/** Parse the BPF Loader Upgradeable program + program-data accounts. */
export function parseProgramAccounts(program?: RawAccount, programData?: RawAccount): ProgramInfo {
  if (!program || !program.executable) return { deployed: false };
  const info: ProgramInfo = { deployed: true };
  if (program.data.length >= 36) info.programDataAddress = addrDec.decode(program.data.slice(4, 36));
  if (programData && programData.data.length >= PROGRAM_DATA_HEADER) {
    const dv = new DataView(programData.data.buffer, programData.data.byteOffset, programData.data.byteLength);
    info.lastDeploySlot = dv.getBigUint64(4, true);
    info.upgradeAuthority = programData.data[12] === 1 ? addrDec.decode(programData.data.slice(13, 45)) : null;
    const t = trimmedHash(programData.data.subarray(PROGRAM_DATA_HEADER));
    info.hash = t.hash;
    info.executableLen = t.len;
  }
  return info;
}

export interface ReadOptions {
  symbols: readonly string[];
  isolatedSubs: readonly number[];
}

export async function readOnchain(rpc: SolRpc, opts: ReadOptions): Promise<OnchainState> {
  const [config] = await configPda();
  const [vault] = await vaultPda();
  const [vaultUsdc] = await vaultUsdcPda();
  const [shareMint] = await shareMintPda();
  const [hedger] = await hedgerPda();
  const [programData] = await programDataPda();
  const [trader] = await phoenixTraderPda(PHOENIX_PROD.program, hedger, 0);
  const [deployerSharesAta] = await associatedTokenPda(DEPLOYER, shareMint, TOKEN_2022_PROGRAM);
  const isoAddrs = await Promise.all(opts.isolatedSubs.map(async (s) => ({ sub: s, address: (await phoenixTraderPda(PHOENIX_PROD.program, hedger, s))[0] })));
  const mkts = await Promise.all(opts.symbols.map(async (symbol) => ({ symbol, address: (await marketPda(symbol))[0] })));

  const keys: Address[] = [UNWICKED_PROGRAM_ID, programData, config, vault, vaultUsdc, shareMint, trader, deployerSharesAta, ...isoAddrs.map((i) => i.address), ...mkts.map((m) => m.address)];
  const accs = await getAccounts(rpc, keys);
  const at = (i: number) => accs[i];
  const [pAcc, pdAcc, cAcc, vAcc, vuAcc, smAcc, trAcc] = [at(0), at(1), at(2), at(3), at(4), at(5), at(6)];
  const dsAcc = at(7);
  const isoStart = 8;
  const mktStart = isoStart + isoAddrs.length;

  const state: OnchainState = {
    nowSecs: Math.floor(Date.now() / 1000),
    program: parseProgramAccounts(pAcc, pdAcc),
    config: cAcc ? safe(() => decodeConfig(cAcc.data)) : undefined,
    vault: vAcc ? safe(() => decodeVault(vAcc.data)) : undefined,
    vaultUsdcBalance: tokenAmount(vuAcc),
    shareSupply: mintSupply(smAcc),
    deployerShares: tokenAmount(dsAcc),
    shareMintOwner: smAcc?.owner,
    hedger,
    derived: { vaultUsdc, shareMint },
    trader: { address: trader, account: trAcc, header: trAcc ? parseTraderHeader(trAcc.data) : undefined },
    isolated: isoAddrs.map((i, k) => ({ sub: i.sub, address: i.address, exists: !!at(isoStart + k) })),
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

function safe<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/** Deployer-side balances the init script needs. */
export async function readDeployerAssets(rpc: SolRpc, deployer: Address, usdcMint: Address) {
  const [ata] = await associatedTokenPda(deployer, usdcMint);
  const [acc] = await getAccounts(rpc, [ata]);
  const bal = await rpc.getBalance(deployer, { commitment: "confirmed" }).send();
  return { sol: bal.value, usdc: tokenAmount(acc), usdcAta: ata, usdcAtaExists: !!acc };
}
