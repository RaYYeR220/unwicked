/**
 * Keep a vault transaction inside Solana's 64-account limit. refresh_nav lists every live series, so a
 * deposit or withdrawal near the series cap can tip over it. First the idempotent account creates move to
 * their own transaction; then, if needed, the compute-unit request goes (with seven or more instructions
 * the default budget, 200k per instruction capped at 1.4M, already covers it).
 */
import type { Instruction } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM } from "@unwicked/sdk";

export const MAX_TX_ACCOUNTS = 64;

/** Distinct accounts (programs included) a set of instructions locks. */
export function uniqueAccounts(instructions: readonly Instruction[]): number {
  const s = new Set<string>();
  for (const ix of instructions) {
    s.add(ix.programAddress);
    for (const a of ix.accounts ?? []) s.add(a.address);
  }
  return s.size;
}

export function fitAccountLimit(ixs: Instruction[]): { pre: Instruction[]; main: Instruction[] } {
  if (uniqueAccounts(ixs) <= MAX_TX_ACCOUNTS) return { pre: [], main: ixs };
  const pre = ixs.filter((ix) => ix.programAddress === ASSOCIATED_TOKEN_PROGRAM);
  let main = ixs.filter((ix) => ix.programAddress !== ASSOCIATED_TOKEN_PROGRAM);
  const work = main.filter((ix) => ix.programAddress !== COMPUTE_BUDGET_PROGRAM);
  if (uniqueAccounts(main) > MAX_TX_ACCOUNTS && work.length >= 7) main = work;
  return { pre, main };
}
