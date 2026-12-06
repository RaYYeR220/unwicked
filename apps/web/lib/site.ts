/**
 * Every sentence that names the network lives here, and nowhere else in the app.
 * NEXT_PUBLIC_NETWORK is fixed at build time: "devnet" (the default) or "mainnet".
 *
 * The wording is picked with the literal env check below, not through a lookup, so the bundler drops the
 * other network's sentences: a devnet bundle carries no mainnet claim and a mainnet bundle none of devnet's.
 *
 * Plain TypeScript with no imports, so a test can load it under another NEXT_PUBLIC_NETWORK.
 */

export type Network = "devnet" | "mainnet";

const RAW = process.env.NEXT_PUBLIC_NETWORK ?? "devnet";
if (RAW !== "devnet" && RAW !== "mainnet") {
  throw new Error(`NEXT_PUBLIC_NETWORK must be "devnet" or "mainnet", got "${RAW}"`);
}

export const NETWORK: Network = RAW === "mainnet" ? "mainnet" : "devnet";
/** True in a devnet build (the default). Folded at build time, so devnet-only UI is dropped from mainnet bundles. */
export const IS_DEVNET: boolean = RAW !== "mainnet";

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
  hedged: boolean;
  vaultLoss: string;
  payoutsBackedBy: string;
  exitsWaitForHedge: boolean;
  /** The vault page: what the vault does, and what offsets the holders' delta. */
  vaultIntro: string;
  exposureNote: string;
  /** The quiet persistent line in the app frame (empty on mainnet). */
  appLine: string;
  /** What the ticket calls its price source. */
  markSource: string;
  /** The landing's line on where prices come from. */
  marksNote: string;
  /** The landing's devnet-only honest limit: who posts the marks there, and that the vault is not hedged (null on mainnet). */
  relayLimit: readonly [string, string] | null;
}

const WORDING: Wording =
  RAW === "mainnet"
    ? {
        label: "Solana mainnet",
        proofLine: "Live on Solana mainnet · hedged on Phoenix",
        cliCluster: "mainnet-beta",
        verifyFlags: "",
        usdc: "USDC",
        hedged: true,
        vaultLoss: "A gap past the hedge",
        payoutsBackedBy: "its NAV and its hedge",
        exitsWaitForHedge: true,
        vaultIntro: "The vault sells every protected position, hedges the delta on Phoenix perps, and keeps the protection fees.",
        exposureNote: "Holders' delta is what the vault is short; the hedge offsets it on Phoenix.",
        appLine: "",
        markSource: "Phoenix perp mark",
        marksNote: "Prices are Phoenix marks.",
        relayLimit: null,
      }
    : {
        label: "Solana devnet",
        proofLine: "Live on Solana devnet · priced on live Phoenix marks",
        cliCluster: "devnet",
        verifyFlags: " --cluster devnet",
        usdc: "test USDC",
        hedged: false,
        vaultLoss: "A price gap",
        payoutsBackedBy: "its NAV",
        exitsWaitForHedge: false,
        vaultIntro: "The vault sells every protected position and keeps the protection fees. On devnet it is not hedged.",
        exposureNote: "Holders' delta is what the vault is short; on devnet nothing offsets it.",
        appLine: "Devnet · test USDC · prices are live Phoenix marks",
        markSource: "Phoenix mark, relayed on chain",
        marksNote: "Prices are Phoenix marks, relayed to devnet by our keeper.",
        relayLimit: ["On devnet our keeper relays the marks", "(bounded on-chain) and the vault is not hedged."],
      };

/** Optional public source repository (GitHub-style URL); without it the landing names the docs instead of linking them. */
const REPO_URL = (process.env.NEXT_PUBLIC_REPO_URL ?? "").replace(/\/+$/, "");

export const SITE = {
  network: NETWORK,
  /** The network tag in the nav and the app header: "Solana devnet". */
  networkLabel: WORDING.label,
  /** The one-line proof under the hero, the closing call and the footer. */
  proofLine: WORDING.proofLine,
  /** Cluster moniker for the CLI commands printed on the page (`solana-verify -u …`). */
  cliCluster: WORDING.cliCluster,
  verifyFlags: WORDING.verifyFlags,
  /** "test USDC" on devnet. */
  usdc: WORDING.usdc,
  /** Whether the vault hedges its book on Phoenix. */
  hedged: WORDING.hedged,
  /** How the vault can lose, how far payouts are backed, and whether an exit can wait for hedge collateral. */
  vaultLoss: WORDING.vaultLoss,
  payoutsBackedBy: WORDING.payoutsBackedBy,
  exitsWaitForHedge: WORDING.exitsWaitForHedge,
  vaultIntro: WORDING.vaultIntro,
  exposureNote: WORDING.exposureNote,
  /** The quiet persistent line in the app frame: "Devnet · test USDC · prices are live Phoenix marks" (empty on mainnet). */
  appLine: WORDING.appLine,
  /** The ticket's price source: "Phoenix perp mark", or on devnet the same mark as relayed into the program's mirror. */
  markSource: WORDING.markSource,
  /** "Prices are Phoenix marks." (on devnet: relayed by our keeper). */
  marksNote: WORDING.marksNote,
  /** Devnet only: the honest limit that names the relayed marks and the unhedged vault. */
  relayLimit: WORDING.relayLimit,
  repoUrl: REPO_URL,
} as const;

/** A file in the source repository, or null when no repository URL is configured. */
export const repoFile = (path: string): string | null => (REPO_URL ? `${REPO_URL}/blob/HEAD/${path}` : null);

/** Where the hedge is proven on devnet, where the vault holds none: the LiteSVM tests in the repository. */
export const HEDGE_PROOF_FILES = ["programs/unwicked/tests/hedge.rs", "programs/unwicked/tests/phoenix_cpi.rs"] as const;
