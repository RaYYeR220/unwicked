/**
 * Launch facts (deployments/mainnet.json). The executable hash in it is the BUILD's hash, recorded before launch;
 * the chain is checked against it and never writes it, so the check never compares the chain with itself.
 */
export interface DeploymentsFile {
  status?: string;
  programId?: string;
  executableHash?: string | null;
  config?: { admin?: string | null; keeper?: string | null; riskAuthority?: string | null };
  lookupTable?: string | null;
  signatures?: { deploy?: string | null; registerHedger?: string | null; init?: string[]; smoke?: string[] };
  [k: string]: unknown;
}

/** Reasons init must not send: the recorded build hash is missing or is not the deployed program's. */
export function checkRecordedHash(recorded: string | null | undefined, onchain: string | undefined, file = "deployments/mainnet.json"): string[] {
  const p: string[] = [];
  if (!recorded) p.push(`${file} has no executableHash: record the build's executable hash before any init step (solana-verify get-executable-hash target/deploy/unwicked.so)`);
  else if (!/^[0-9a-f]{64}$/.test(recorded)) p.push(`recorded executableHash "${recorded}" is not a 64-character lowercase hex sha256`);
  if (!onchain) p.push("the deployed program's executable hash could not be read (program not deployed?)");
  if (recorded && onchain && recorded !== onchain) p.push(`recorded build hash ${recorded} differs from the deployed program's ${onchain}: the wrong binary is on chain, or the record is stale`);
  return p;
}

export interface DeploymentsUpdate {
  admin: string;
  keeper?: string | null;
  riskAuthority?: string | null;
  deployer: string;
  programId: string;
  hedger: string;
  hedgerTrader: string;
  lookupTable?: string;
  signatures: string[];
  failed: boolean;
  now: string;
}

/** New file content from the current one. `executableHash` is kept exactly as recorded, never taken from the chain. */
export function mergeDeployments(cur: DeploymentsFile, u: DeploymentsUpdate): DeploymentsFile {
  return {
    ...cur,
    status: u.failed ? "init-partial" : "initialized",
    programId: u.programId,
    deployer: u.deployer,
    hedger: u.hedger,
    hedgerTrader: u.hedgerTrader,
    executableHash: cur.executableHash ?? null,
    config: { admin: u.admin, keeper: u.keeper ?? cur.config?.keeper ?? null, riskAuthority: u.riskAuthority ?? cur.config?.riskAuthority ?? null },
    lookupTable: u.lookupTable ?? cur.lookupTable ?? null,
    signatures: { ...cur.signatures, init: [...new Set([...(cur.signatures?.init ?? []), ...u.signatures])] },
    updatedAt: u.now,
  };
}

// ------------------------------------------------------------------ devnet

/**
 * Devnet facts (deployments/devnet.json), same idea as the mainnet file: `executableHash` is the hash of the
 * devnet BUILD (`anchor build ... -- --features devnet`), recorded by hand; the chain is checked against it and
 * never writes it. Everything else is what `init:devnet --send` found or created, and what
 * `verify:onchain --cluster devnet` checks strictly.
 */
export interface DevnetDeploymentsFile {
  status?: string;
  cluster?: string;
  programId?: string;
  executableHash?: string | null;
  deployer?: string;
  config?: { admin?: string | null; keeper?: string | null; riskAuthority?: string | null };
  /** The relayer allowed to post marks (the keeper). */
  relayer?: string | null;
  /** Mint authority of the test USDC mint (held by the keeper's faucet). */
  faucet?: string | null;
  testUsdcMint?: string | null;
  markMirror?: string;
  pdas?: { config?: string; vault?: string; vaultUsdc?: string; shareMint?: string };
  markets?: Record<string, string>;
  demoWallet?: string | null;
  lookupTable?: string | null;
  /**
   * `seedDeposit` and `demoFund` name the launch transfers `verify:devnet` re-reads (vault +100,000 and demo wallet
   * +1,000 test USDC): the launch facts stay provable after trades have moved the live balances.
   */
  signatures?: { deploy?: string | null; init?: string[]; smoke?: string[]; seedDeposit?: string | null; demoFund?: string | null };
  [k: string]: unknown;
}

export interface DevnetDeploymentsUpdate {
  admin: string;
  keeper?: string | null;
  riskAuthority?: string | null;
  relayer?: string | null;
  faucet?: string | null;
  testUsdcMint?: string | null;
  deployer: string;
  programId: string;
  markMirror: string;
  pdas: { config: string; vault: string; vaultUsdc: string; shareMint: string };
  markets: Record<string, string>;
  demoWallet?: string | null;
  lookupTable?: string;
  signatures: string[];
  /** The seed deposit and the demo wallet's test USDC funding of this run, if it sent them. */
  named?: { seedDeposit?: string; demoFund?: string };
  failed: boolean;
  now: string;
}

/**
 * New devnet file content from the current one. `executableHash` is kept exactly as recorded, and so are the named
 * launch transfers once recorded: a later run (a demo SOL top-up, say) never replaces them.
 */
export function mergeDevnetDeployments(cur: DevnetDeploymentsFile, u: DevnetDeploymentsUpdate): DevnetDeploymentsFile {
  return {
    ...cur,
    status: u.failed ? "init-partial" : "initialized",
    cluster: "devnet",
    programId: u.programId,
    deployer: u.deployer,
    executableHash: cur.executableHash ?? null,
    config: { admin: u.admin, keeper: u.keeper ?? cur.config?.keeper ?? null, riskAuthority: u.riskAuthority ?? cur.config?.riskAuthority ?? null },
    relayer: u.relayer ?? cur.relayer ?? null,
    faucet: u.faucet ?? cur.faucet ?? null,
    testUsdcMint: u.testUsdcMint ?? cur.testUsdcMint ?? null,
    markMirror: u.markMirror,
    pdas: u.pdas,
    markets: u.markets,
    demoWallet: u.demoWallet ?? cur.demoWallet ?? null,
    lookupTable: u.lookupTable ?? cur.lookupTable ?? null,
    signatures: {
      ...cur.signatures,
      init: [...new Set([...(cur.signatures?.init ?? []), ...u.signatures])],
      ...(!cur.signatures?.seedDeposit && u.named?.seedDeposit ? { seedDeposit: u.named.seedDeposit } : {}),
      ...(!cur.signatures?.demoFund && u.named?.demoFund ? { demoFund: u.named.demoFund } : {}),
    },
    updatedAt: u.now,
  };
}
