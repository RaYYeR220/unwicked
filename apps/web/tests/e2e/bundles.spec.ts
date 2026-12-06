/**
 * What each build ships to the browser. Both preview builds are on disk by the time this runs (see playwright.config.ts):
 * a devnet bundle must carry no mainnet claim, and a mainnet bundle none of devnet's.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestInfo } from "@playwright/test";
import { expect, test } from "./helpers";

function chunks(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".js")) out.push(readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}

const staticDir = (t: TestInfo, dist: string) => resolve(t.project.testDir, "../..", dist, "static");

/** The sentences only a mainnet build may say (lib/site.ts, the vault page, the hedge surfaces). */
const MAINNET_ONLY = [
  "Live on Solana mainnet",
  "Solana mainnet",
  "· hedged on Phoenix",
  // the program's own doc comments, which ride in the IDL unless the SDK strips them
  "hedged on Phoenix perps",
  "A gap past the hedge",
  "its NAV and its hedge",
  "hedges the delta on Phoenix perps",
  "the hedge offsets it on Phoenix",
  "An exit can wait",
  "Phoenix perp mark",
  "Phoenix perp orders placed by the vault",
  "Orders the vault placed on Phoenix",
];

/** The sentences only a devnet build may say. */
const DEVNET_ONLY = [
  "Live on Solana devnet",
  "Solana devnet",
  "Devnet · test USDC",
  "test USDC",
  "Not hedged on devnet",
  "Phoenix mark, relayed on chain",
  "On devnet it is not hedged",
  "Mark relay",
  "our keeper relays the marks",
  "relayed to devnet by our keeper",
  "The faucet is off",
  "Already claimed today",
];

test("devnet_client_bundle_carries_no_mainnet_claim", ({}, testInfo) => {
  const js = chunks(staticDir(testInfo, ".next-fixture"));
  expect(js.length).toBeGreaterThan(100_000);
  // sanity: the devnet wording is there to find
  expect(js).toContain("Live on Solana devnet");
  for (const phrase of MAINNET_ONLY) expect(js, `devnet bundle contains "${phrase}"`).not.toContain(phrase);
});

test("mainnet_client_bundle_carries_no_devnet_ui", ({}, testInfo) => {
  const js = chunks(staticDir(testInfo, ".next-fixture-mainnet"));
  expect(js.length).toBeGreaterThan(100_000);
  expect(js).toContain("Live on Solana mainnet");
  for (const phrase of DEVNET_ONLY) expect(js, `mainnet bundle contains "${phrase}"`).not.toContain(phrase);
});
