/**
 * Devnet facts and the pure parts of the devnet relay: which Phoenix mainnet marks may be posted into the
 * program's MarkMirror, and what a devnet launch looks like (sizes, key files, cluster identity).
 * No network, no chain: `init-devnet.ts` and `verify-onchain.ts --cluster devnet` do the I/O.
 */
import { dirname, join } from "node:path";
import {
  CACHE_FRESH_SLOTS,
  GENESIS_HASH,
  type MirrorEntry,
  type Network,
  networkOfGenesisHash,
  mirrorSymbol,
} from "@unwicked/sdk";
import { DEFAULT_KEEPER_KEYPAIR, KEY_DIR } from "./constants.ts";
import { DEFAULTS, LAUNCH_MARKETS, type LaunchMarket } from "./markets.ts";

export const DEVNET_RPC = "https://api.devnet.solana.com";
/** Read-only source of the marks. Nothing is ever sent to it. */
export const MAINNET_READ_RPC = "https://api.mainnet-beta.solana.com";

export const FAUCET_KEYPAIR = join(KEY_DIR, "faucet.json");
export const TEST_MINT_KEYPAIR = join(KEY_DIR, "test-usdc-mint.json");
export const KEEPER_KEYPAIR = DEFAULT_KEEPER_KEYPAIR;
export const RISK_KEYPAIR = join(dirname(DEFAULT_KEEPER_KEYPAIR), "risk-authority.json");

/** Test USDC is a classic SPL Token mint with 6 decimals (N6). */
export const TEST_USDC_DECIMALS = 6;
/** N9 sizing. */
export const DEVNET_SEED_USDC = 100_000_000_000n; // 100,000 test USDC
export const DEVNET_DEMO_USDC = 1_000_000_000n; // 1,000 test USDC
export const DEVNET_DEMO_SOL = 100_000_000n; // 0.1 devnet SOL for fees
export const DEVNET_MAX_OPEN_NOTIONAL_USD = 50_000;

/** The launch table with the devnet notional cap (market set, leverage caps, strike grid, sigma bounds unchanged). */
export const DEVNET_MARKETS: readonly LaunchMarket[] = LAUNCH_MARKETS.map((r) => ({ ...r, maxOpenNotionalUsd: DEVNET_MAX_OPEN_NOTIONAL_USD }));

/**
 * The mirror's step bound only holds while a mark old enough to be re-anchored freely is already too old
 * to sell against: `mark_fresh_slots` must not exceed the mirror's step window.
 */
export function configProblems(d: { markFreshSlots: bigint } = DEFAULTS): string[] {
  const p: string[] = [];
  if (d.markFreshSlots > BigInt(CACHE_FRESH_SLOTS)) p.push(`mark_fresh_slots ${d.markFreshSlots} exceeds the mirror's step window of ${CACHE_FRESH_SLOTS} slots`);
  return p;
}

/** Reasons the connected cluster is not the one this run targets (the url never decides: the genesis hash does). */
export function clusterProblems(genesisHash: string, want: Network): string[] {
  const got = networkOfGenesisHash(genesisHash);
  if (got === want) return [];
  return [`the rpc is ${got ?? `an unknown cluster (genesis ${genesisHash})`}, expected ${want} (genesis ${GENESIS_HASH[want]})`];
}

// ------------------------------------------------------------------ relay selection (shared with the keeper)

export { selectPostable, type Postable, type PostableInput, type Skipped } from "@unwicked/sdk";

/** The only builder skip that is not a failure: the calendar has no series to create right now. Anything else means the step could not be built. */
export const isBenignSkip = (reason: string): boolean => /nothing to create/.test(reason);

/** A mirror entry's symbol, or undefined. */
export const mirrorBySymbol = (mirror: readonly MirrorEntry[], symbol: string): MirrorEntry | undefined => mirror.find((e) => mirrorSymbol(e) === symbol);

