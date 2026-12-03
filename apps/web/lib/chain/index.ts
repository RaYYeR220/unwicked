/** The chain source for this build: JSON-RPC, or the preview world in fixture mode (loaded only then). */
import type { ChainSource } from "./types";

let memo: Promise<ChainSource> | undefined;

export function chain(): Promise<ChainSource> {
  if (!memo) {
    // the literal env check (not the imported constant) lets the bundler drop the unused branch
    memo =
      process.env.NEXT_PUBLIC_FIXTURE === "1"
        ? import("./fixture").then((m) => m.fixtureChain)
        : import("./rpc").then((m) => m.rpcChain);
  }
  return memo;
}

export * from "./types";
