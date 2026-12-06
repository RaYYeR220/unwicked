/**
 * Runs in the "mainnet" project against a second preview build made with NEXT_PUBLIC_NETWORK=mainnet
 * (see playwright.config.ts): the wording lib/site.ts switches, rendered for real.
 */
import { expect, test } from "./helpers";

test("mainnet_build_renders_the_mainnet_wording", async ({ page }) => {
  await page.goto("/");
  const lines = page.getByTestId("proof-line");
  await expect(lines).toHaveCount(3);
  for (const line of await lines.all()) await expect(line).toHaveText("Live on Solana mainnet · hedged on Phoenix");
  await expect(page.getByTestId("network-tag")).toHaveText("Solana mainnet");
  await expect(page.getByTestId("ticket-currency")).toHaveText("USDC");
  await expect(page.getByTestId("vault-risk")).toContainText("It can lose. A gap past the hedge, a wrong mark");

  // the hedge-backed limits are back: eight, with the exit that can wait for hedge collateral
  const limits = page.getByTestId("limits");
  await expect(limits.getByRole("listitem")).toHaveCount(8);
  await expect(limits).toContainText("and are only as good as its NAV and its hedge.");
  await expect(limits).toContainText("An exit can wait. A close or a redeem can pause until hedge collateral comes back to the vault.");
  await expect(limits).not.toContainText("relays the marks");
  await expect(page.getByTestId("marks-note")).toHaveText("Prices are Phoenix marks.");

  const commands = page.getByTestId("verify-commands");
  await expect(commands).toContainText("$ solana-verify get-program-hash -u mainnet-beta ");
  await expect(commands).toContainText("$ pnpm verify:onchain");
  await expect(commands).not.toContainText("--cluster");
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/devnet/i);
  expect(text).not.toContain("test USDC");

  await page.goto("/vault");
  await expect(page.getByTestId("vault-intro")).toContainText(
    "The vault sells every protected position, hedges the delta on Phoenix perps, and keeps the protection fees.",
  );
  await expect(page.getByText("Holders' delta is what the vault is short; the hedge offsets it on Phoenix.")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toMatch(/devnet/i);
});

test("mainnet_build_keeps_the_hedge_surfaces_and_carries_no_devnet_ui", async ({ page }) => {
  const rest: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/mark-price")) rest.push(r.url());
  });

  await page.goto("/vault");
  await expect(page.getByTestId("hedge-feed").getByRole("link").first()).toHaveAttribute("href", /\/tx\/[^?]+$/);
  await expect(page.getByTestId("hedge-cell")).toHaveCount(0);
  await expect(page.getByTestId("not-hedged")).toHaveCount(0);
  await expect(page.getByTestId("faucet")).toHaveCount(0);
  await expect(page.getByTestId("network-line")).toHaveCount(0);
  await expect(page.getByText("USDC in wallet", { exact: true })).toBeVisible();
  await expect(page.getByTestId("status-pill")).toHaveText("Solana mainnet · preview data");

  await page.goto("/proof");
  await expect(page.getByTestId("proof-hedges").getByRole("listitem").first()).toBeVisible();
  await expect(page.getByTestId("proof-not-hedged")).toHaveCount(0);
  await expect(page.getByTestId("mark-relay")).toHaveCount(0);
  await expect(page.getByTestId("cluster-fact")).toHaveText("Solana mainnet · preview data, simulated");
  // mainnet explorer links have no cluster parameter
  const hrefs = await page.locator('a[href*="solscan.io/"]').evaluateAll((els) => els.map((a) => (a as HTMLAnchorElement).href));
  expect(hrefs.length).toBeGreaterThan(5);
  for (const h of hrefs) expect(h).not.toContain("cluster=");

  await page.goto("/trade");
  await expect(page.getByTestId("margin-input").locator("xpath=following-sibling::span")).toHaveText("USDC");
  await expect(page.getByTestId("faucet")).toHaveCount(0);
  await expect(page.getByText("Phoenix perp mark")).toBeVisible();
  // mainnet prices are Phoenix's own REST mark
  await expect(page.getByTestId("ticket-mark")).toContainText(/\d/);
  expect(rest.length).toBeGreaterThan(0);
});

test("mainnet widget says USDC and keeps Phoenix's REST mark; a devnet keeper is flagged", async ({ page, baseURL }) => {
  const rest: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/mark-price")) rest.push(r.url());
  });
  await page.goto(`/widget?market=SOL&side=long&leverage=5&origin=${encodeURIComponent(new URL(baseURL!).origin)}`);
  await expect(page.getByTestId("uw-margin").locator("xpath=following-sibling::span")).toHaveText("USDC");
  await expect.poll(() => rest.length).toBeGreaterThan(0);

  await page.route("**/fixture/config", async (route) => {
    const c = await (await route.fetch()).json();
    await route.fulfill({ json: { ...c, network: "devnet" } });
  });
  await page.goto("/vault");
  await expect(page.getByTestId("network-mismatch")).toContainText("built for mainnet, but its keeper reports devnet");
});
