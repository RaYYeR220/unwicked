/**
 * Startup cross-check: the keeper refuses to run when the chain it is pointed at contradicts the network
 * it was told to serve or the launch record (deployments/<network>.json). A devnet keeper must never accept
 * a mainnet program/Config (and the other way round), so the genesis hash decides, never the URL.
 *
 * `startupProblems` is pure; `readStartupFacts` does the reads; `verifyStartup` throws with every problem.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Address, type GetAccountInfoApi, type GetGenesisHashApi, type Rpc, getAddressDecoder } from "@solana/kit";
import {
  GENESIS_HASH,
  MARK_MIRROR_ADDRESS,
  type Network,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
  USDC_MINT_MAINNET,
  configPda,
  decodeConfig,
  decodeMarkMirror,
  networkOfGenesisHash,
  programDataAddressOf,
  trimExecutable,
} from "@unwicked/sdk";

/** The parts of deployments/<network>.json the check reads. Missing or null means "not recorded". */
export interface DeploymentRecord {
  cluster?: string | null;
  programId?: string | null;
  executableHash?: string | null;
  config?: { keeper?: string | null } | null;
  relayer?: string | null;
  faucet?: string | null;
  testUsdcMint?: string | null;
  markMirror?: string | null;
  lookupTable?: string | null;
  /** Devnet: the demo wallet the keeper refills with test USDC. */
  demoWallet?: string | null;
}

export function readDeploymentRecord(path: string): DeploymentRecord {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`launch record not found at ${path} (set DEPLOYMENTS_PATH)`);
  }
  try {
    return JSON.parse(text) as DeploymentRecord;
  } catch {
    throw new Error(`launch record ${path} is not valid JSON`);
  }
}

export interface MintFacts {
  owner: Address;
  decimals: number;
  authority: Address | null;
}

export interface StartupFacts {
  network: Network;
  /** The cluster the write RPC is on. */
  genesisHash: string;
  /** Devnet mode: the cluster the Phoenix read RPC is on. */
  mainnetReadGenesisHash?: string;
  record: DeploymentRecord;
  /** sha256 of the deployed executable, or undefined when the program is not deployed there. */
  programHash?: string;
  config?: { usdcMint: Address; keeper: Address };
  /** The keeper's own signer. */
  keeper: Address;
  /** Devnet: the MarkMirror account. */
  mirror?: { owner: Address; relayer: Address };
  /** Devnet faucet: the faucet signer (undefined when the faucet is off) and the test mint on chain. */
  faucetSigner?: Address;
  mint?: MintFacts;
}

const HEX64 = /^[0-9a-f]{64}$/;

export function startupProblems(f: StartupFacts): string[] {
  const p: string[] = [];
  const net = networkOfGenesisHash(f.genesisHash);
  if (net !== f.network) {
    p.push(`NETWORK=${f.network} but the rpc is ${net ?? `an unknown cluster (genesis ${f.genesisHash})`}; genesis of ${f.network} is ${GENESIS_HASH[f.network]}`);
  }
  if (f.network === "devnet" && f.mainnetReadGenesisHash !== GENESIS_HASH.mainnet) {
    p.push(`MAINNET_READ_RPC_URL is not Solana mainnet (genesis ${f.mainnetReadGenesisHash ?? "unreadable"}); the relayed marks must come from mainnet`);
  }
  // on the wrong cluster nothing else is meaningful
  if (net !== f.network) return p;
  const r = f.record;
  const wantCluster = f.network === "devnet" ? "devnet" : "mainnet-beta";
  if (r.cluster !== wantCluster) p.push(`launch record is for cluster "${r.cluster ?? "?"}", this keeper serves ${f.network} (${wantCluster})`);
  if (r.programId !== UNWICKED_PROGRAM_ID) p.push(`launch record names program ${r.programId ?? "?"}, the SDK's is ${UNWICKED_PROGRAM_ID}`);

  if (!r.executableHash || !HEX64.test(r.executableHash)) p.push("launch record has no executableHash (64 lowercase hex): cannot tell which build is deployed");
  if (f.programHash === undefined) p.push(`program ${UNWICKED_PROGRAM_ID} is not deployed on this cluster`);
  else if (r.executableHash && f.programHash !== r.executableHash) p.push(`deployed executable hash ${f.programHash} differs from the recorded ${r.executableHash}`);

  if (!f.config) {
    p.push("the protocol Config is not initialised on this cluster");
  } else {
    if (f.config.keeper !== f.keeper) p.push(`Config.keeper is ${f.config.keeper}, this keeper's key is ${f.keeper}`);
    if (r.config?.keeper && r.config.keeper !== f.config.keeper) p.push(`Config.keeper ${f.config.keeper} differs from the recorded ${r.config.keeper}`);
    if (f.network === "mainnet") {
      if (f.config.usdcMint !== USDC_MINT_MAINNET) p.push(`Config.usdcMint ${f.config.usdcMint} is not mainnet USDC ${USDC_MINT_MAINNET}`);
    } else {
      if (f.config.usdcMint === USDC_MINT_MAINNET) p.push("Config.usdcMint is mainnet USDC on a devnet keeper");
      if (!r.testUsdcMint) p.push("launch record has no testUsdcMint");
      else if (f.config.usdcMint !== r.testUsdcMint) p.push(`Config.usdcMint ${f.config.usdcMint} differs from the recorded test USDC ${r.testUsdcMint}`);
    }
  }

  if (f.network === "devnet") {
    if (r.markMirror !== MARK_MIRROR_ADDRESS) p.push(`launch record's markMirror ${r.markMirror ?? "?"} is not the MarkMirror PDA ${MARK_MIRROR_ADDRESS}`);
    if (!f.mirror) p.push(`the MarkMirror ${MARK_MIRROR_ADDRESS} is not initialised`);
    else {
      if (f.mirror.owner !== UNWICKED_PROGRAM_ID) p.push(`the MarkMirror is owned by ${f.mirror.owner}, not the program`);
      if (f.mirror.relayer !== f.keeper) p.push(`the MarkMirror's relayer is ${f.mirror.relayer}, this keeper's key is ${f.keeper}: post_marks would be refused`);
      if (!r.relayer) p.push("launch record has no relayer");
      else if (r.relayer !== f.mirror.relayer) p.push(`the MarkMirror's relayer ${f.mirror.relayer} differs from the recorded ${r.relayer}`);
    }
    if (f.faucetSigner) {
      if (!r.faucet) p.push("launch record has no faucet key");
      else if (r.faucet !== f.faucetSigner) p.push(`faucet key ${f.faucetSigner} differs from the recorded ${r.faucet}`);
      if (!f.mint) p.push(`test USDC mint ${r.testUsdcMint ?? "?"} not found`);
      else {
        if (f.mint.owner !== TOKEN_PROGRAM) p.push(`test USDC mint is owned by ${f.mint.owner}, expected the classic Token program`);
        if (f.mint.decimals !== 6) p.push(`test USDC mint has ${f.mint.decimals} decimals, expected 6`);
        if (f.mint.authority !== f.faucetSigner) p.push(`test USDC mint authority is ${f.mint.authority ?? "none"}, not the faucet key ${f.faucetSigner}`);
      }
    }
  }
  return p;
}

type StartupRpc = Rpc<GetAccountInfoApi & GetGenesisHashApi>;

async function account(rpc: StartupRpc, a: Address): Promise<{ owner: Address; data: Uint8Array } | undefined> {
  const r = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
  return r.value ? { owner: r.value.owner, data: Uint8Array.from(Buffer.from(r.value.data[0], "base64")) } : undefined;
}

export async function readStartupFacts(o: {
  network: Network;
  rpc: StartupRpc;
  /** Devnet mode: the Phoenix read rpc. */
  mainnetRpc?: StartupRpc;
  record: DeploymentRecord;
  keeper: Address;
  faucetSigner?: Address;
}): Promise<StartupFacts> {
  const genesisHash = await o.rpc.getGenesisHash().send();
  const facts: StartupFacts = { network: o.network, genesisHash, record: o.record, keeper: o.keeper, faucetSigner: o.faucetSigner };
  if (o.network === "devnet") facts.mainnetReadGenesisHash = o.mainnetRpc ? await o.mainnetRpc.getGenesisHash().send() : undefined;
  // nothing below is read from a cluster that is already the wrong one: its answers would only mislead
  if (networkOfGenesisHash(genesisHash) !== o.network) return facts;

  const program = await account(o.rpc, UNWICKED_PROGRAM_ID);
  if (program) {
    const pd = await account(o.rpc, programDataAddressOf(program.data));
    if (pd) facts.programHash = createHash("sha256").update(trimExecutable(pd.data)).digest("hex");
  }
  const [configAddr] = await configPda();
  const cfg = await account(o.rpc, configAddr);
  if (cfg && cfg.owner === UNWICKED_PROGRAM_ID) {
    const c = decodeConfig(cfg.data);
    facts.config = { usdcMint: c.usdcMint, keeper: c.keeper };
  }
  if (o.network === "devnet") {
    const m = await account(o.rpc, MARK_MIRROR_ADDRESS);
    if (m) facts.mirror = { owner: m.owner, relayer: decodeMarkMirror(m.data).relayer };
    if (o.faucetSigner && o.record.testUsdcMint) {
      const mint = await account(o.rpc, o.record.testUsdcMint as Address);
      if (mint && mint.data.length >= 82) {
        const authority = new DataView(mint.data.buffer, mint.data.byteOffset, mint.data.byteLength).getUint32(0, true) === 1;
        facts.mint = { owner: mint.owner, decimals: mint.data[44]!, authority: authority ? getAddressDecoder().decode(mint.data.slice(4, 36)) : null };
      }
    }
  }
  return facts;
}

/** Throws one error naming every contradiction; returns the facts when the chain agrees with the network and the record. */
export async function verifyStartup(o: Parameters<typeof readStartupFacts>[0]): Promise<StartupFacts> {
  const facts = await readStartupFacts(o);
  const problems = startupProblems(facts);
  if (problems.length) throw new Error(`refusing to start (NETWORK=${o.network}):\n  - ${problems.join("\n  - ")}`);
  return facts;
}
