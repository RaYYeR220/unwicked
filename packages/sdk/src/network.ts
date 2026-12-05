/**
 * Which build of the program a client talks to.
 *
 * `mainnet`: the default build. Marks come from Phoenix's PerpAssetMap, the vault is hedged on Phoenix.
 * `devnet`: the `devnet` cargo build. Marks come from the MarkMirror PDA (a relayer copies Phoenix
 * mainnet marks into it), the vault is not hedged, `refresh_nav` takes no Phoenix accounts. Account
 * lists of every instruction have the same shape in both builds; on devnet the `perp_asset_map` and
 * `global_config` slots both hold the MarkMirror PDA.
 */
import type { Address } from "@solana/kit";
import { GENESIS_HASH, MARK_MIRROR_ADDRESS, PHOENIX_PROD, SYSTEM_PROGRAM } from "./constants.js";
import type { PhoenixAddresses, PhoenixContext } from "./tx.js";

export type Network = "devnet" | "mainnet";
export const NETWORKS: readonly Network[] = ["devnet", "mainnet"];

export const isNetwork = (x: unknown): x is Network => x === "devnet" || x === "mainnet";

/** Cluster a genesis hash belongs to, or undefined (testnet, localnet, ...). */
export function networkOfGenesisHash(hash: string): Network | undefined {
  return hash === GENESIS_HASH.devnet ? "devnet" : hash === GENESIS_HASH.mainnet ? "mainnet" : undefined;
}

/** The mark source accounts of the devnet build: the mirror twice. */
export const DEVNET_MARK_ACCOUNTS: PhoenixAddresses = {
  globalConfig: MARK_MIRROR_ADDRESS,
  perpAssetMap: MARK_MIRROR_ADDRESS,
};

/**
 * The `{ perpAssetMap, globalConfig }` pair mark-reading instructions take: the mirror on devnet, Phoenix's
 * on mainnet (`mainnet` is required there, from `fetchPhoenixContext`).
 */
export function markAccounts(network: Network, mainnet?: PhoenixAddresses): PhoenixAddresses {
  if (network === "devnet") return DEVNET_MARK_ACCOUNTS;
  if (!mainnet) throw new Error("mainnet mark accounts need the Phoenix context (fetchPhoenixContext)");
  return { perpAssetMap: mainnet.perpAssetMap, globalConfig: mainnet.globalConfig };
}

/**
 * A `PhoenixContext` for the devnet build, so a `Protocol` has the same shape on both networks. Nothing here
 * is read on devnet except the mirror: the other addresses only fill account slots (the program ignores
 * them) and `traderTail` is empty because `refresh_nav` takes no Phoenix remaining accounts there.
 */
export function devnetPhoenixContext(usdcMint: Address): PhoenixContext {
  return {
    ...DEVNET_MARK_ACCOUNTS,
    program: PHOENIX_PROD.program,
    hawkeyeProgram: PHOENIX_PROD.hawkeyeProgram,
    logAuthority: PHOENIX_PROD.logAuthority,
    collateralMint: usdcMint,
    globalVault: SYSTEM_PROGRAM,
    withdrawQueue: SYSTEM_PROGRAM,
    traderTail: [],
  };
}
