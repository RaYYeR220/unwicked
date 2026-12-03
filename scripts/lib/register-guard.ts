/**
 * Hard allowlist for the instructions Phoenix's `build-register-ixs` hands back. `--send` signs with the deployer, so
 * nothing outside this exact shape is ever signed: two Phoenix instructions, the deployer paying only for the
 * hedger's trader account, the onboarder as the only other signer. Plus a simulation check that the transaction
 * moves no SOL beyond the expected rent and fee and no USDC at all.
 */
import { PHOENIX_PROD } from "@unwicked/sdk";
import type { ApiInstruction, BuildRegisterResponse } from "./phoenix.ts";

/**
 * Phoenix's onboarder key as returned by build-register-ixs (identical across every dry run on 2026-12-03 and 12-04).
 * Pinned so a changed answer is a stop, not a silent co-signer swap. Phoenix may rotate it: confirm against their docs or
 * team, then pass --onboarder <key>.
 */
export const KNOWN_ONBOARDER = "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z";
export const REGISTER_TRADER_DISC = "4bf3e0a701053320";
export const SET_CAPABILITIES_DISC = "cfaa111535235897";
const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, "0")).join("");

export interface GuardExpect {
  deployer: string;
  hedger: string;
  /** Trader PDA derived locally from the hedger (seeds trader, hedger, [0,0]). */
  expectedTrader: string;
  maxPositions: number;
  phoenixProgram?: string;
  /** Pinned Phoenix onboarder; the response must name exactly this key. */
  onboarder?: string;
}

/** Every reason the response must not be signed. Empty = the shape is exactly the expected one. */
export function checkRegisterResponse(b: BuildRegisterResponse, e: GuardExpect): string[] {
  const phoenix = e.phoenixProgram ?? PHOENIX_PROD.program;
  const p: string[] = [];
  if (e.maxPositions < 32 || e.maxPositions > 128) p.push(`maxPositions ${e.maxPositions} outside 32..=128`);
  if (b.txFeePayer !== e.deployer) p.push(`txFeePayer is ${b.txFeePayer}, not the deployer`);
  if (b.maxPositions !== e.maxPositions) p.push(`maxPositions in the response is ${b.maxPositions}, requested ${e.maxPositions}`);
  if (b.traderPda !== e.expectedTrader) p.push(`traderPda ${b.traderPda} is not the derived ${e.expectedTrader}`);
  if (e.onboarder && b.traderOnboarder !== e.onboarder) p.push(`onboarder is ${b.traderOnboarder}, expected the pinned ${e.onboarder}`);
  if (b.traderOnboarder === e.deployer) p.push("the onboarder is the deployer");
  if (!Array.isArray(b.instructions) || b.instructions.length !== 2) {
    p.push(`expected exactly 2 instructions, got ${b.instructions?.length}`);
    return p;
  }
  const [i0, i1] = b.instructions as [ApiInstruction, ApiInstruction];
  b.instructions.forEach((ix, n) => {
    if (ix.programId !== phoenix) p.push(`instruction #${n} targets ${ix.programId}, not the Phoenix program`);
    if (!ix.data.every((x) => Number.isInteger(x) && x >= 0 && x < 256) || ix.data.length < 8 || ix.data.length > 64) p.push(`instruction #${n} data is malformed`);
  });
  if (hex(i0.data.slice(0, 8)) !== REGISTER_TRADER_DISC) p.push(`instruction #0 is not register_trader (discriminator ${hex(i0.data.slice(0, 8))})`);
  if (hex(i1.data.slice(0, 8)) !== SET_CAPABILITIES_DISC) p.push(`instruction #1 is not set_trader_capabilities_delegated (discriminator ${hex(i1.data.slice(0, 8))})`);
  const signers0 = i0.keys.filter((k) => k.isSigner).map((k) => k.pubkey);
  const signers1 = i1.keys.filter((k) => k.isSigner).map((k) => k.pubkey);
  if (signers0.length !== 1 || signers0[0] !== e.deployer) p.push(`instruction #0 signers are [${signers0.join(", ")}], expected only the deployer`);
  if (signers1.length !== 1 || signers1[0] !== b.traderOnboarder) p.push(`instruction #1 signers are [${signers1.join(", ")}], expected only the onboarder ${b.traderOnboarder}`);
  const keys0 = i0.keys.map((k) => k.pubkey);
  if (!keys0.includes(e.hedger)) p.push("instruction #0 does not reference the hedger PDA");
  if (!keys0.includes(e.expectedTrader)) p.push("instruction #0 does not reference the derived trader PDA");
  const traderKey = i0.keys.find((k) => k.pubkey === e.expectedTrader);
  if (traderKey && (traderKey.isSigner || !traderKey.isWritable)) p.push("the trader PDA must be writable and not a signer");
  const hedgerKey = i0.keys.find((k) => k.pubkey === e.hedger);
  if (hedgerKey && (hedgerKey.isSigner || hedgerKey.isWritable)) p.push("the hedger PDA must be read-only and not a signer");
  const deployerKey = i0.keys.find((k) => k.pubkey === e.deployer);
  if (deployerKey && !deployerKey.isSigner) p.push("the deployer must be the signer of instruction #0");
  // the deployer may appear only in instruction #0, as the payer
  if (i1.keys.some((k) => k.pubkey === e.deployer)) p.push("the deployer is referenced by instruction #1");
  return p;
}

export interface SimDelta {
  preSol: bigint;
  postSol: bigint;
  /** null when the USDC token account does not exist before or after. */
  preUsdc: bigint | null;
  postUsdc: bigint | null;
  expectedRent: bigint;
  feeAllowance: bigint;
}

/** Reasons the simulated effect is too big: more SOL out than rent + fee, or any USDC change. */
export function checkSimDelta(d: SimDelta): string[] {
  const p: string[] = [];
  const spent = d.preSol - d.postSol;
  const cap = d.expectedRent + d.feeAllowance;
  if (spent > cap) p.push(`deployer SOL drops by ${spent} lamports, more than the expected rent + fee ${cap}`);
  if (d.postSol > d.preSol) p.push("deployer SOL rises in simulation");
  if (d.preUsdc !== d.postUsdc) p.push(`deployer USDC changes in simulation (${d.preUsdc} -> ${d.postUsdc})`);
  return p;
}
