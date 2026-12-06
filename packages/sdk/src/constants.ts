import { address } from "@solana/kit";

export const UNWICKED_PROGRAM_ID = address("uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG");

/** Circle's USDC on mainnet: the only collateral mint a mainnet Config may name. */
export const USDC_MINT_MAINNET = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
export const ADDRESS_LOOKUP_TABLE_PROGRAM = address("AddressLookupTab1e1111111111111111111111111");

/** Phoenix mainnet addresses (from phoenix-rise-ix); beta has its own set. */
export const PHOENIX_PROD = {
  program: address("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"),
  globalConfig: address("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"),
  logAuthority: address("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"),
  hawkeyeProgram: address("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"),
} as const;
export const PHOENIX_BETA = {
  program: address("phDEVv4w6BcfkLrLNeXr8HhhgQxnxziVGXpGPcaadMf"),
  globalConfig: address("3CkM38UaZW6nyTJku4ABE5jjS5AComQErrkd55LGTfxa"),
  logAuthority: address("8Q1zeC7qAPUhJ2ncHAW8N1TGcpMVDsSxdSBPLaE8G2ab"),
  hawkeyeProgram: address("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"),
} as const;

/** Ember: the 1:1 USDC <-> Phoenix collateral wrap (its state and vault PDAs derive from the Phoenix program id). */
export const EMBER_PROGRAM = address("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");

export const MAX_MARKETS = 12;
export const MAX_LIVE_SERIES = 4;
export const SECONDS_PER_YEAR = 31_536_000;
/** Risk params older than this (seconds) block sales and double the close spread. */
export const PARAMS_STALE_SECS = 10_800;

/** Settlement sampling (programs/unwicked/src/constants.rs). */
export const SETTLE_WINDOW_SECS = 300;
export const SETTLE_MIN_SAMPLES = 3;
/** Bucket length: `(now - expiry) / 20`, one sample per bucket. */
export const SETTLE_MIN_SAMPLE_GAP_SECS = 20;
/** A sample is accepted only in the first seconds of its bucket. */
export const SETTLE_SAMPLE_ACCEPT_SECS = 5;
export const STATUS_OPEN = 0;
export const STATUS_SETTLING = 1;
export const STATUS_SETTLED = 2;

/** Devnet build: the mark mirror (programs/unwicked/src/state/mirror.rs). PDA of `["marks"]`, pinned by a test. */
export const MARK_MIRROR_ADDRESS = address("GPdQ9hJMZGmTz6qoYGhHWFF8DRwpiqZiMp9dPGBzvZyM");
/** A post may move a mark at most this far (bps) from one that was posted within `CACHE_FRESH_SLOTS` devnet slots. */
export const MIRROR_MAX_STEP_BPS = 1_000;
/** The mirror's step window: a mark posted this recently (devnet slots) is step-bounded. `Config.mark_fresh_slots` must not exceed it. */
export const CACHE_FRESH_SLOTS = 150;
/** The keeper posts all configured markets in one `post_marks` this often (ms). */
export const RELAY_INTERVAL_MS = 8_000;
/** A Phoenix mainnet mark older than this many mainnet slots is not posted (devnet freshness then lapses, sales halt). */
export const MAINNET_MARK_MAX_AGE_SLOTS = 150;
/** Genesis hashes: how a script tells the clusters apart whatever the RPC url says. */
export const GENESIS_HASH = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
} as const;
