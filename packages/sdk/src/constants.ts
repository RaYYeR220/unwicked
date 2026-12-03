import { address } from "@solana/kit";

export const UNWICKED_PROGRAM_ID = address("uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG");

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

export const MAX_MARKETS = 12;
export const MAX_LIVE_SERIES = 4;
export const SECONDS_PER_YEAR = 31_536_000;
/** Risk params older than this (seconds) block sales and double the close spread. */
export const PARAMS_STALE_SECS = 10_800;
