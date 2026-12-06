import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3311);
/** A second preview build with NEXT_PUBLIC_NETWORK=mainnet, for the wording that switches with the network. */
const MAINNET_PORT = Number(process.env.E2E_MAINNET_PORT ?? PORT + 1);
const MAINNET_SPEC = /mainnet\.spec\.ts$/;
/** The source repository the builds link (the hedge tests, the docs). */
const REPO_URL = "https://github.com/RaYYeR220/unwicked";
const browser = { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 960 } };

/** End-to-end tests run against production builds in preview mode (no network, no wallet extension). */
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: 3,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", testIgnore: MAINNET_SPEC, use: browser },
    { name: "mainnet", testMatch: MAINNET_SPEC, use: { ...browser, baseURL: `http://localhost:${MAINNET_PORT}` } },
  ],
  // Playwright sets the servers up one after the other, and each command builds the SDK itself (`pnpm run sdk`), so the
  // second does not depend on the first having built it, and no two SDK builds ever overlap
  webServer: [
    {
      command: `pnpm run build && pnpm exec next start -p ${PORT}`,
      env: { NEXT_PUBLIC_FIXTURE: "1", NEXT_DIST_DIR: ".next-fixture", NEXT_PUBLIC_NETWORK: "devnet", NEXT_PUBLIC_REPO_URL: REPO_URL },
      url: `http://localhost:${PORT}/trade`,
      timeout: 300_000,
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `pnpm run sdk && pnpm exec next build && pnpm exec next start -p ${MAINNET_PORT}`,
      env: { NEXT_PUBLIC_FIXTURE: "1", NEXT_DIST_DIR: ".next-fixture-mainnet", NEXT_PUBLIC_NETWORK: "mainnet", NEXT_PUBLIC_REPO_URL: REPO_URL },
      url: `http://localhost:${MAINNET_PORT}/vault`,
      timeout: 300_000,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
