/**
 * Every sentence that names the network lives here, and nowhere else in the app.
 * NEXT_PUBLIC_NETWORK is fixed at build time: "devnet" (the default) or "mainnet".
 *
 * Plain TypeScript with no imports, so a test can load it under another NEXT_PUBLIC_NETWORK.
 */

export type Network = "devnet" | "mainnet";

function parseNetwork(raw: string): Network {
  if (raw === "devnet" || raw === "mainnet") return raw;
  throw new Error(`NEXT_PUBLIC_NETWORK must be "devnet" or "mainnet", got "${raw}"`);
}

export const NETWORK: Network = parseNetwork(process.env.NEXT_PUBLIC_NETWORK ?? "devnet");

interface Wording {
  label: string;
  proofLine: string;
  /** Cluster moniker for CLI commands. */
  cliCluster: string;
  /** Flags `pnpm verify:onchain` needs to check this network's deployment record. */
  verifyFlags: string;
  /** What the vault and the margin are paid in. */
  usdc: string;
  /** The vault hedges its book on Phoenix perps only on mainnet; on devnet it is not hedged. */
  vaultLoss: string;
  payoutsBackedBy: string;
  exitsWaitForHedge: boolean;
  /** The vault page: what the vault does, and what offsets the holders' delta. */
  vaultIntro: string;
  exposureNote: string;
}

const WORDING = {
  devnet: {
    label: "Solana devnet",
    proofLine: "Live on Solana devnet · priced on live Phoenix marks",
    cliCluster: "devnet",
    verifyFlags: " --cluster devnet",
    usdc: "test USDC",
    vaultLoss: "A price gap",
    payoutsBackedBy: "its NAV",
    exitsWaitForHedge: false,
    vaultIntro: "The vault sells every protected position and keeps the protection fees. On devnet it is not hedged.",
    exposureNote: "Holders' delta is what the vault is short; on devnet nothing offsets it.",
  },
  mainnet: {
    label: "Solana mainnet",
    proofLine: "Live on Solana mainnet · hedged on Phoenix",
    cliCluster: "mainnet-beta",
    verifyFlags: "",
    usdc: "USDC",
    vaultLoss: "A gap past the hedge",
    payoutsBackedBy: "its NAV and its hedge",
    exitsWaitForHedge: true,
    vaultIntro: "The vault sells every protected position, hedges the delta on Phoenix perps, and keeps the protection fees.",
    exposureNote: "Holders' delta is what the vault is short; the hedge offsets it on Phoenix.",
  },
} as const satisfies Record<Network, Wording>;

/** Optional public source repository (GitHub-style URL); without it the landing names the docs instead of linking them. */
const REPO_URL = (process.env.NEXT_PUBLIC_REPO_URL ?? "").replace(/\/+$/, "");

export const SITE = {
  network: NETWORK,
  /** The network tag in the nav and the app header: "Solana devnet". */
  networkLabel: WORDING[NETWORK].label,
  /** The one-line proof under the hero, the closing call and the footer. */
  proofLine: WORDING[NETWORK].proofLine,
  /** Cluster moniker for the CLI commands printed on the page (`solana-verify -u …`). */
  cliCluster: WORDING[NETWORK].cliCluster,
  verifyFlags: WORDING[NETWORK].verifyFlags,
  /** "test USDC" on devnet. */
  usdc: WORDING[NETWORK].usdc,
  /** How the vault can lose, how far payouts are backed, and whether an exit can wait for hedge collateral. */
  vaultLoss: WORDING[NETWORK].vaultLoss,
  payoutsBackedBy: WORDING[NETWORK].payoutsBackedBy,
  exitsWaitForHedge: WORDING[NETWORK].exitsWaitForHedge,
  vaultIntro: WORDING[NETWORK].vaultIntro,
  exposureNote: WORDING[NETWORK].exposureNote,
  repoUrl: REPO_URL,
} as const;

/** A file in the source repository, or null when no repository URL is configured. */
export const repoFile = (path: string): string | null => (REPO_URL ? `${REPO_URL}/blob/HEAD/${path}` : null);
