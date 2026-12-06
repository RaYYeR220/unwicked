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
