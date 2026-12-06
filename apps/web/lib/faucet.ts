/**
 * Plain words for the devnet faucet: what a claim gave, and what every refusal in the keeper's faucet contract means.
 * No imports (only erased types), so a test can load this file in Node.
 */

export interface FaucetErrorLike {
  code?: string;
  message?: string;
  status?: number;
  extra?: Record<string, unknown>;
}

export interface FaucetErrorView {
  title: string;
  body: string;
  /** Set on FaucetPending: the claim was signed and broadcast, so the signature is the way to check it. */
  signature?: string;
  /** Set on RateLimited when the keeper says when to come back. */
  retryAfterSecs?: number;
}

/** "23 h 59 m", "4 m 10 s", "30 s" for a number of seconds. */
export function fmtWait(secs: number): string {
  const s = Math.max(1, Math.ceil(secs));
  if (s >= 3_600) {
    const m = Math.round((s % 3_600) / 60);
    return m === 0 ? `${Math.floor(s / 3_600)} h` : m === 60 ? `${Math.floor(s / 3_600) + 1} h` : `${Math.floor(s / 3_600)} h ${m} m`;
  }
  if (s >= 60) return `${Math.floor(s / 60)} m${s % 60 ? ` ${s % 60} s` : ""}`;
  return `${s} s`;
}

const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x !== "" && Number.isFinite(Number(x)) ? Number(x) : undefined);

/** Every error code of POST /faucet, in words a person can act on. */
export function faucetErrorView(e: unknown): FaucetErrorView {
  const x = (e ?? {}) as FaucetErrorLike;
  const code = x.code ?? "";
  const extra = x.extra ?? {};
  const wait = num(extra.retryAfterSecs);
  const back = wait !== undefined ? `Try again in ${fmtWait(wait)}.` : "Try again later today.";
  switch (code) {
    case "RateLimited": {
      const limit = extra.limit;
      if (limit === "wallet") return { title: "Already claimed today", body: `This wallet has had its test USDC for now. ${back}`, retryAfterSecs: wait };
      if (limit === "ip") return { title: "Too many claims from your network", body: `Your network has used today's claims. ${back}`, retryAfterSecs: wait };
      if (limit === "global") return { title: "Today's faucet is used up", body: `All of today's claims are gone. ${back}`, retryAfterSecs: wait };
      return { title: "Claim limit reached", body: `${back}`, retryAfterSecs: wait };
    }
    case "FaucetPending": {
      const signature = typeof extra.signature === "string" ? extra.signature : undefined;
      return {
        title: "Sent, not confirmed yet",
        body: "The claim was signed and sent and is waiting for the network. It already counts against your daily limit, so do not claim again; the balance shows once it lands. Check the signature below.",
        signature,
      };
    }
    case "FaucetDisabled":
      return { title: "The faucet is off", body: "The test USDC faucet is switched off right now. Come back later." };
    case "FaucetEmpty":
      return { title: "The faucet is out of fuel", body: "Its devnet SOL has run dry, so it cannot send right now. It is topped up by hand; try again later." };
    case "FaucetFailed":
      return { title: "Nothing was sent", body: "The faucet could not send this time, and your claim was not counted. Try again in a moment." };
    case "ClientIpUnknown":
      return { title: "Could not identify this connection", body: "The faucet could not tell where the request came from, so it did not run." };
    case "BadRequest":
      return { title: "Wallet not accepted", body: x.message ? `The faucet refused this address: ${x.message}` : "The faucet did not accept this wallet address." };
    case "unreachable":
    case "unconfigured":
      return { title: "Faucet unreachable", body: x.message ?? "The keeper API is unreachable." };
    default:
      return { title: "The faucet did not answer", body: x.message ?? "Something went wrong. Nothing was confirmed; try again in a moment." };
  }
}

/** "1,000 test USDC" and, when the wallet was low on SOL, " and 0.02 devnet SOL". Amounts arrive as base-unit strings. */
export function faucetGave(r: { usdc: string; sol: string }): string {
  const usdc = Number(BigInt(r.usdc) / 10_000n) / 100;
  const sol = Number(BigInt(r.sol) / 10_000n) / 100_000;
  const u = usdc.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return BigInt(r.sol) > 0n ? `${u} test USDC and ${sol} devnet SOL` : `${u} test USDC`;
}
