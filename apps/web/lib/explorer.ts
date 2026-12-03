import { CLUSTER, EXPLORER } from "./config";

const cluster = CLUSTER === "mainnet-beta" ? "" : CLUSTER;

export const explorerName =
  EXPLORER === "explorer" ? "Solana Explorer" : EXPLORER === "solanafm" ? "SolanaFM" : "Solscan";

function base(kind: "tx" | "address"): string {
  if (EXPLORER === "explorer") return `https://explorer.solana.com/${kind}/`;
  if (EXPLORER === "solanafm") return `https://solana.fm/${kind === "tx" ? "tx" : "address"}/`;
  return `https://solscan.io/${kind === "tx" ? "tx" : "account"}/`;
}

const suffix = () => {
  if (!cluster) return "";
  return EXPLORER === "solanafm" ? `?cluster=${cluster}-solana` : `?cluster=${cluster}`;
};

export const txUrl = (signature: string) => `${base("tx")}${signature}${suffix()}`;
export const addressUrl = (addr: string) => `${base("address")}${addr}${suffix()}`;
