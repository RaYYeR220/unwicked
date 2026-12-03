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
export function checkRecordedHash(recorded: string | null | undefined, onchain: string | undefined): string[] {
  const p: string[] = [];
  if (!recorded) p.push("deployments/mainnet.json has no executableHash: record the build's executable hash before any init step (solana-verify get-executable-hash target/deploy/unwicked.so)");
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
