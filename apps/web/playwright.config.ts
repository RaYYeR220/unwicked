import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3311);

/** End-to-end tests run against a production build in preview mode (no network, no wallet extension). */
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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 960 } } }],
  webServer: {
    command: `pnpm run build && pnpm exec next start -p ${PORT}`,
    env: { NEXT_PUBLIC_FIXTURE: "1", NEXT_DIST_DIR: ".next-fixture" },
    url: `http://localhost:${PORT}/trade`,
    timeout: 300_000,
    reuseExistingServer: !process.env.CI,
  },
});
