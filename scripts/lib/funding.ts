/** Funding estimate for the init flow (not the program deploy: that is in DEPLOY.md). Pure, rent function injected. */
import { CONFIG_SIZE, MARKET_SIZE, SERIES_SIZE, VAULT_SIZE } from "@unwicked/sdk";
import { traderAccountSize } from "./phoenix.ts";

export interface FundingItem {
  label: string;
  lamports: bigint;
}

export interface FundingInput {
  rent: (dataLen: number) => bigint;
  markets: number;
  seriesPerMarket: number;
  isolatedSubs: number;
  lookupTableAddresses: number;
  demoLamports: bigint;
  /** Expected number of transactions (fee budget). */
  txCount?: number;
}

/** Token-2022 mint with metadata pointer + token metadata (name, symbol, empty uri) ~ 400 bytes; generous. */
const SHARE_MINT_BYTES = 600;
const TOKEN_ACCOUNT_BYTES = 165;
const LUT_HEADER = 56;

export function estimateInitSol(i: FundingInput): { items: FundingItem[]; total: bigint } {
  const items: FundingItem[] = [
    { label: "Config account", lamports: i.rent(CONFIG_SIZE) },
    { label: "Vault account", lamports: i.rent(VAULT_SIZE) },
    { label: "vault-usdc token account", lamports: i.rent(TOKEN_ACCOUNT_BYTES) },
    { label: "share mint (Token-2022 + metadata, ~600 B)", lamports: i.rent(SHARE_MINT_BYTES) },
    { label: `${i.markets} market accounts`, lamports: i.rent(MARKET_SIZE) * BigInt(i.markets) },
    { label: `${i.markets * i.seriesPerMarket} series accounts (first daily + weekly)`, lamports: i.rent(SERIES_SIZE) * BigInt(i.markets * i.seriesPerMarket) },
    { label: "hedger USDC + Phoenix-collateral token accounts", lamports: i.rent(TOKEN_ACCOUNT_BYTES) * 2n },
    { label: "Phoenix cross trader account (128 positions)", lamports: i.rent(traderAccountSize(128)) },
    { label: `${i.isolatedSubs} isolated Phoenix subaccounts (1 position each)`, lamports: i.rent(traderAccountSize(1)) * BigInt(i.isolatedSubs) },
    { label: `address lookup table (${i.lookupTableAddresses} addresses)`, lamports: i.rent(LUT_HEADER + 32 * i.lookupTableAddresses) },
    { label: "deployer share + demo token accounts", lamports: i.rent(TOKEN_ACCOUNT_BYTES) * 2n },
    { label: "demo wallet SOL for fees", lamports: i.demoLamports },
    { label: "transaction fees", lamports: 5_000n * BigInt(i.txCount ?? 80) },
  ];
  return { items, total: items.reduce((a, b) => a + b.lamports, 0n) };
}
