import { homedir } from "node:os";
import { join } from "node:path";
import { address } from "@solana/kit";

export { UNWICKED_PROGRAM_ID, PHOENIX_PROD } from "@unwicked/sdk";

export const DEPLOYER = address("4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT");
/** The vault's hedger PDA (seeds ["hedger"] under the program): Phoenix trader authority. */
export const HEDGER_PDA = address("FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A");
export const USDC_MINT = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

export const PHOENIX_API = "https://perp-api.phoenix.trade";
export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";

export const KEY_DIR = join(homedir(), ".config", "solana", "unwicked");
export const DEFAULT_DEPLOYER_KEYPAIR = join(KEY_DIR, "deployer.json");
export const DEFAULT_KEEPER_KEYPAIR = join(KEY_DIR, "keeper.json");
export const DEFAULT_DEMO_KEYPAIR = join(KEY_DIR, "demo.json");

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Mainnet rent-exempt minimum = (data length + 128) * 5080 lamports (probed from getMinimumBalanceForRentExemption, Dec 2026). The scripts prefer the live RPC value. */
export const RENT_LAMPORTS_PER_BYTE = 5080n;
export const rentExempt = (dataLen: number): bigint => BigInt(dataLen + 128) * RENT_LAMPORTS_PER_BYTE;
