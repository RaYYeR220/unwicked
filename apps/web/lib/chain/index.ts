/** The chain source for this build: JSON-RPC, or the preview world in fixture mode (loaded only then). */
import { FIXTURE } from "../config";
import type { ChainSource } from "./types";

let memo: Promise<ChainSource> | undefined;

export function chain(): Promise<ChainSource> {
  if (!memo) {
    memo = FIXTURE
      ? import("./fixture").then((m) => m.fixtureChain)
      : import("./rpc").then((m) => m.rpcChain);
  }
  return memo;
}

export * from "./types";
