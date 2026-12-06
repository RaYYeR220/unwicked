/**
 * init_config bakes the keeper and the risk authority into Config for good (there is no instruction to rotate them),
 * so both must be keys we can actually sign with, distinct, ordinary wallets (on the ed25519 curve).
 */
import { isOffCurveAddress } from "@solana/kit";

export interface AuthorityInput {
  deployer: string;
  /** Pubkeys from env / flags. */
  keeper?: string;
  riskAuthority?: string;
  /** Public halves read from the keypair files (undefined = file missing or unreadable). */
  keeperFileAddress?: string;
  riskFileAddress?: string;
  keeperPath: string;
  riskPath: string;
}

export function validateAuthorities(i: AuthorityInput): string[] {
  const p: string[] = [];
  if (!i.keeper) p.push("KEEPER_PUBKEY (or --keeper) is not set");
  if (!i.riskAuthority) p.push("RISK_AUTHORITY_PUBKEY (or --risk-authority) is not set");
  if (!i.keeperFileAddress) p.push(`keeper keypair file ${i.keeperPath} is missing or unreadable (KEEPER_KEYPAIR_PATH)`);
  if (!i.riskFileAddress) p.push(`risk authority keypair file ${i.riskPath} is missing or unreadable (RISK_AUTHORITY_KEYPAIR_PATH)`);
  if (i.keeper && i.keeperFileAddress && i.keeper !== i.keeperFileAddress) p.push(`keeper pubkey ${i.keeper} is not the public key of ${i.keeperPath} (${i.keeperFileAddress})`);
  if (i.riskAuthority && i.riskFileAddress && i.riskAuthority !== i.riskFileAddress) p.push(`risk authority pubkey ${i.riskAuthority} is not the public key of ${i.riskPath} (${i.riskFileAddress})`);
  if (i.keeper && i.riskAuthority && i.keeper === i.riskAuthority) p.push("keeper and risk authority are the same key");
  if (i.keeper === i.deployer) p.push("keeper is the deployer");
  if (i.riskAuthority === i.deployer) p.push("risk authority is the deployer");
  for (const [name, a] of [["keeper", i.keeper], ["risk authority", i.riskAuthority]] as const) {
    if (!a) continue;
    try {
      if (isOffCurveAddress(a as never)) p.push(`${name} ${a} is off the ed25519 curve (a PDA cannot sign)`);
    } catch {
      p.push(`${name} ${a} is not a valid address`);
    }
  }
  return p;
}

/** New keypair file (64-byte JSON array), mode 600, written once (`wx`: an existing file is never overwritten). The secret is never printed. */
export async function generateKeypairFile(path: string): Promise<{ address: string; signer: import("@solana/kit").KeyPairSigner }> {
  const { randomBytes } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder } = await import("@solana/kit");
  const seed = new Uint8Array(randomBytes(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const file = [...seed, ...new Uint8Array(getAddressEncoder().encode(signer.address))];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(file), { mode: 0o600, flag: "wx" });
  return { address: signer.address, signer };
}
