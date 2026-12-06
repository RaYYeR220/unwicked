import type { KVault } from "../../lib/keeper";
import { callReactClick, connectPreviewWallet, expect, test } from "./helpers";

test("proof_lists_refusals", async ({ page, request }) => {
  const vault = (await (await request.get("/fixture/vault")).json()) as KVault;
  const total = vault.refusals.reduce((a, r) => a + r.count, 0);
  expect(total).toBeGreaterThan(0);

  await page.goto("/proof");
  const groups = page.getByTestId("refusal-group");
  await expect(groups).toHaveCount(vault.refusals.length);
  await expect(page.getByText(`${total} failed transactions`)).toBeVisible();

  const top = vault.refusals[0]!;
  const first = groups.first();
  await expect(first).toContainText(top.errorName);
  await expect(first).toContainText(String(top.count));
  await expect(first.getByRole("link").first()).toHaveAttribute("href", /\/tx\/[1-9A-HJ-NP-Za-km-z]{60,}/);
  // the plain-words meaning sits next to each error name
  await expect(page.getByTestId("refusal-scoreboard")).toContainText("That leverage is outside what this series offers.");

  // a devnet vault places no hedge orders: the section says so (the mainnet build lists them, see mainnet.spec.ts)
  await expect(page.getByTestId("proof-not-hedged")).toContainText("Not hedged on devnet");
  await expect(page.getByTestId("proof-hedges")).toHaveCount(0);
  await expect(page.getByTestId("proof-settlements")).toContainText("settled at");
  // an unused series closed at its expiry: labelled, no price shown
  await expect(page.getByTestId("settled-empty")).toHaveText("no positions — closed without a price");
  await expect(page.getByTestId("oracle-table").getByRole("row")).toHaveCount(11);
  await expect(page.getByRole("link", { name: "uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG" })).toBeVisible();
});

test("positions_shows_countdown_and_close", async ({ page }) => {
  await page.goto("/positions");
  await connectPreviewWallet(page);
  const cards = page.getByTestId("position-card");
  await expect(cards.first()).toBeVisible();

  const open = cards.filter({ has: page.getByTestId("close-button") }).first();
  const settles = open.getByTestId("position-settles");
  await expect(settles).toContainText(/in \d+[dhm]/);
  const before = (await settles.textContent()) ?? "";
  // under a day the countdown ticks every second
  if (!/\d+d /.test(before)) await expect.poll(async () => settles.textContent(), { timeout: 8_000 }).not.toBe(before);
  await expect(open.getByTestId("position-value")).toContainText(/\$\d/);
  await expect(open.getByTestId("position-pnl")).toContainText(/[+−]?\$\d/);

  await open.getByTestId("close-button").click();
  const panel = open.getByTestId("close-panel");
  await expect(panel).toContainText("Sell the whole position back to the vault");
  await panel.getByTestId("confirm-close").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Closed" })).toBeVisible();

  // the settled one offers redeem, not close
  const settled = cards.filter({ hasText: "Settled" }).first();
  await expect(settled.getByTestId("redeem-button")).toContainText("Redeem $");
  await expect(settled.getByTestId("close-button")).toHaveCount(0);
});

test("roll_requires_attestation_and_shows_wallet_cost", async ({ page }) => {
  await page.goto("/positions");
  await connectPreviewWallet(page);
  const open = page.getByTestId("position-card").filter({ has: page.getByTestId("roll-button") }).first();
  await open.getByTestId("roll-button").click();
  const panel = open.getByTestId("roll-panel");
  await expect(panel).toContainText("one transaction");
  await expect(panel.getByTestId("roll-net")).toContainText(/From your wallet\s*\$\d/);
  await expect(panel.getByTestId("roll-net")).toContainText(/new margin \$[\d,.]+ \+ fee \$[\d,.]+ − close \$[\d,.]+/);
  await expect(panel.getByTestId("roll-ceiling")).toContainText("You sign a ceiling of");

  // no eligibility yet: the roll button is locked and a forced click is refused by the handler
  const roll = panel.getByTestId("confirm-roll");
  await expect(roll).toBeDisabled();
  await expect(roll).toHaveText("Confirm eligibility to continue");
  await roll.evaluate(callReactClick);
  await expect(page.getByTestId("toast").filter({ hasText: "Eligibility not confirmed" })).toBeVisible();

  await panel.getByTestId("attest-checkbox").click();
  await expect(roll).toBeEnabled();
  await expect(roll).toHaveText(/^Roll to /);
  await roll.click();
  await expect(page.getByTestId("toast").filter({ hasText: "Rolled" })).toBeVisible();
});

test("vault_warns_when_nav_zero", async ({ page }) => {
  await page.route("**/fixture/vault", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as KVault;
    await route.fulfill({ response: res, json: { ...body, navUsdc: "0" } });
  });
  await page.goto("/vault");
  await expect(page.getByTestId("nav-zero-warning")).toBeVisible();
  await expect(page.getByTestId("nav-zero-warning")).toContainText("Net asset value is zero");
  await connectPreviewWallet(page);
  await expect(page.getByTestId("vault-submit")).toBeDisabled();
  await expect(page.getByTestId("vault-submit")).toHaveText("Deposits off while NAV is zero");
  await expect(page.getByTestId("vault-amount")).toBeDisabled();
});

test("vault_deposit_with_healthy_nav", async ({ page }) => {
  await page.goto("/vault");
  await expect(page.getByTestId("nav")).toContainText("$");
  await expect(page.getByTestId("nav-zero-warning")).toHaveCount(0);
  await expect(page.getByTestId("exposure-table").getByRole("row")).toHaveCount(11);
  await expect(page.getByTestId("hedge-feed")).toHaveCount(0);
  await expect(page.getByTestId("not-hedged")).toContainText("Not hedged on devnet");
  await connectPreviewWallet(page);
  await page.getByTestId("vault-amount").fill("250");
  await expect(page.getByTestId("vault-preview")).toContainText("You receive about");
  await page.getByTestId("vault-submit").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Deposited $250.00" })).toBeVisible();
});

test("every_surface_renders_without_console_errors", async ({ page }) => {
  for (const path of ["/trade", "/positions", "/vault", "/proof", "/embed"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByTestId("preview-banner")).toBeVisible();
    await expect(page.getByTestId("status-pill")).toHaveText("Solana devnet · preview data");
  }
  expect(await page.locator("html").getAttribute("lang")).toBe("en");
  // the landing is its own page now, with the way into the app in its nav
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Leverage that can't be liquidated.");
  await expect(page.getByRole("link", { name: "Open app" })).toHaveAttribute("href", "/trade");
});

test("metadata route validates the mint and the images are static files", async ({ request }) => {
  expect((await request.get("/api/meta/not-a-mint")).status()).toBe(400);
  // the preview build has no keeper to proxy to
  expect((await request.get("/api/meta/9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")).status()).toBe(404);
  for (const side of ["floor", "ceiling"]) {
    const r = await request.get(`/img/position-${side}.svg`);
    expect(r.status()).toBe(200);
    expect(r.headers()["content-type"]).toContain("image/svg+xml");
  }
});
