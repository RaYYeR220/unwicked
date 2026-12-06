import { PARAMS_STALE_SECS, Side, maxCostWithSlippage, quoteBuy } from "@unwicked/sdk";
import { toMarket, toSeries } from "../../lib/adapt";
import { BUY_SLIPPAGE_BPS } from "../../lib/config";
import { fmtCents, fmtUsd } from "../../lib/format";
import type { KMarket, KSeries } from "../../lib/keeper";
import { ticketFigures } from "../../lib/ticket";
import { callReactClick, centsOf, connectPreviewWallet, expect, test } from "./helpers";

test("trade_ticket_shows_max_loss_and_fee", async ({ page, request }) => {
  await page.goto("/trade?market=BTC");
  const quote = page.getByTestId("quote");
  await expect(quote).not.toHaveAttribute("data-cost", "");
  await expect(page.getByTestId("max-loss-value")).toHaveText(/^\$[\d,]+\.\d{2}$/);

  // read the quote inputs and the printed figures in one go, so a mark tick cannot split them
  const shot = await page.evaluate(() => {
    const q = document.querySelector<HTMLElement>('[data-testid="quote"]')!;
    const d = { ...q.dataset } as Record<string, string>;
    return {
      symbol: d.symbol!,
      series: d.series!,
      side: d.side!,
      leverage: d.leverage!,
      mark: d.mark!,
      now: d.now!,
      margin: d.margin!,
      cost: d.cost!,
      maxLoss: document.querySelector('[data-testid="max-loss-value"]')!.textContent!,
      fee: document.querySelector('[data-testid="fee-value"]')!.textContent!,
      ceiling: document.querySelector('[data-testid="signed-ceiling"]')!.textContent!,
    };
  });

  // the same quote, computed here with the SDK from what the keeper serves
  const markets = (await (await request.get("/fixture/markets")).json()) as KMarket[];
  const series = (await (await request.get("/fixture/series")).json()) as KSeries[];
  const km = markets.find((m) => m.symbol === shot.symbol)!;
  const ks = series.find((s) => s.address === shot.series)!;
  expect(km).toBeTruthy();
  expect(ks).toBeTruthy();
  const margin = BigInt(shot.margin!);
  const q = quoteBuy({
    config: { paused: false, paramsStaleSecs: BigInt(PARAMS_STALE_SECS) },
    market: toMarket(km),
    series: toSeries(ks),
    mark: BigInt(shot.mark!),
    now: Number(shot.now),
    side: shot.side === "long" ? Side.Long : Side.Short,
    leverage: Number(shot.leverage),
    marginUsdc: margin,
    strict: false,
  });
  expect(q.costUsdc.toString()).toBe(shot.cost);
  const fig = ticketFigures(q, margin);

  // max loss = margin + fee, exactly as printed
  expect(shot.maxLoss).toBe(fmtCents(fig.maxLossCents));
  expect(shot.fee).toBe(fmtCents(fig.feeCents));
  expect(centsOf(shot.maxLoss)).toBe(margin / 10_000n + centsOf(shot.fee));
  expect(fig.maxLossCents).toBeGreaterThanOrEqual(q.maxLossUsdc / 10_000n);

  // the signed ceiling is printed too: quote + 0.5%
  const ceiling = maxCostWithSlippage(q.costUsdc, BUY_SLIPPAGE_BPS);
  expect(shot.ceiling).toContain(`You sign a ceiling of ${fmtUsd(ceiling, { mode: "ceil" })}`);
  expect(ceiling).toBeGreaterThanOrEqual(q.maxLossUsdc);

  await expect(page.getByTestId("row-max-loss")).toContainText(`margin ${fmtCents(margin / 10_000n)} + fee ${shot.fee}`);
  await expect(page.getByTestId("row-fee")).toContainText("of margin");
  await expect(page.getByTestId("row-liquidation")).toHaveText("Liquidation price: none");
  await expect(page.getByTestId("row-liquidation")).toBeVisible();
  await expect(page.getByText("This fee is what the market charges for the chance your position would have been liquidated.")).toBeVisible();
  await expect(page.getByTestId("row-floor")).toContainText("from the mark");
  await expect(page.getByTestId("min-margin-hint")).toContainText("Minimum here");
});

test("weekly_series_caps_leverage_at_10x", async ({ page }) => {
  await page.goto("/trade?market=BTC");
  await expect(page.getByTestId("horizon-daily")).toBeEnabled();

  // daily BTC goes to 20x
  await page.getByTestId("horizon-daily").click();
  await expect(page.getByTestId("lev-20")).toBeEnabled();
  await page.getByTestId("lev-20").click();
  await expect(page.getByTestId("lev-20")).toHaveAttribute("aria-pressed", "true");

  // the weekly series stops at 10x and the choice falls back to 10x
  await page.getByTestId("horizon-weekly").click();
  await expect(page.getByTestId("horizon-weekly")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("lev-20")).toBeDisabled();
  await expect(page.getByTestId("lev-10")).toBeEnabled();
  await expect(page.getByTestId("lev-10")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("quote")).toHaveAttribute("data-leverage", "10");
  await expect(page.getByText("Weekly and event series stop at 10×")).toBeVisible();

  // a market capped at 10x has no 20x even on its daily
  await page.getByTestId("market-NVDA").click();
  await page.getByTestId("horizon-daily").click();
  await expect(page.getByTestId("lev-20")).toBeDisabled();
});

test("attestation_required_before_sign", async ({ page }) => {
  await page.goto("/trade?market=SOL");
  await connectPreviewWallet(page);
  const sign = page.getByTestId("sign-button");
  await expect(page.getByTestId("quote")).not.toHaveAttribute("data-cost", "");
  await expect(sign).toBeDisabled();
  await expect(sign).toHaveText("Confirm eligibility to continue");

  await page.getByTestId("attest-checkbox").click();
  await expect(page.getByTestId("attested")).toBeVisible();
  await expect(sign).toBeEnabled();
  await expect(sign).toContainText("Open protected long");

  await sign.click();
  const toast = page.getByTestId("toast").filter({ hasText: "Opened SOL" });
  await expect(toast).toBeVisible();
  await expect(toast.getByRole("link", { name: /View on/ })).toHaveAttribute("href", /\/tx\/[1-9A-HJ-NP-Za-km-z]{60,}/);

  // once per device: still confirmed after a reload
  await page.reload();
  await expect(page.getByTestId("attested")).toBeVisible();
  await expect(page.getByTestId("attest-checkbox")).toHaveCount(0);
});

test("try_it_live_shows_signature_and_refusal", async ({ page }) => {
  await page.goto("/trade?market=ETH");
  await page.getByTestId("try-live-button").click();
  const res = page.getByTestId("demo-result");
  await expect(res).toContainText("Opened ETH");
  await expect(res.getByRole("link")).toHaveAttribute("href", /\/tx\//);

  await page.getByTestId("see-refusal").click();
  const ref = page.getByTestId("demo-refused");
  await expect(ref).toContainText("LeverageOutOfBounds");
  await expect(ref.getByRole("link").first()).toHaveAttribute("href", /\/tx\//);
});

test("try_it_live_states_the_keepers_demo_margin", async ({ page }) => {
  // the amount is the keeper's (GET /config demoTrade), never a number baked into the page
  await page.goto("/trade?market=ETH");
  const lede = page.getByTestId("try-live-lede");
  await expect(lede).toContainText("with $15 of margin");
  await page.getByTestId("try-live-button").click();
  const res = page.getByTestId("demo-result");
  await expect(res).toContainText("with $15 of margin");
  // $15 opens its own floor at any leverage from 2x: no "joined an existing floor" note
  await expect(res).not.toContainText("existing floor");

  await page.route("**/fixture/config", async (route) => {
    const c = (await (await route.fetch()).json()) as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...c, demoTrade: { marginUsdc: "20000000", perIpPerDay: 3, globalPerDay: 40 } }) });
  });
  await page.reload();
  await expect(page.getByTestId("try-live-lede")).toContainText("with $20 of margin");
  expect(await page.getByTestId("try-live").innerText()).not.toMatch(/\$2 /);
});

test("try_it_live_says_prices_are_refreshing_and_names_other_refusals", async ({ page, consoleErrors }) => {
  const answers = [
    { status: 503, body: { error: "PricesRefreshing", message: "prices are refreshing; try again in a few seconds" } },
    { status: 503, body: { error: "DemoWalletEmpty", message: "the demo wallet is empty right now" } },
  ];
  await page.route("**/fixture/demo/try", async (route) => {
    const a = answers.shift()!;
    await route.fulfill({ status: a.status, contentType: "application/json", body: JSON.stringify(a.body) });
  });
  await page.goto("/trade?market=BTC");
  await page.getByTestId("try-live-button").click();
  const alert = page.getByTestId("try-live").getByRole("alert");
  await expect(alert).toHaveText("Refreshing prices — try again in a few seconds");
  await expect(alert).not.toContainText("simulation");
  await page.getByTestId("try-live-button").click();
  await expect(alert).toHaveText("The demo wallet is out of funds right now. Try again in a few minutes, or connect a wallet to trade.");
  // the two refusals are the only console errors (the browser logs a failed resource per non-2xx answer)
  expect(consoleErrors.splice(0)).toEqual(Array(2).fill("Failed to load resource: the server responded with a status of 503 (Service Unavailable)"));
});

test("fixture_build_offers_only_the_preview_wallet", async ({ page }) => {
  // a real-looking wallet announces itself through the Wallet Standard before the app loads
  await page.addInitScript(() => {
    const wallet = {
      version: "1.0.0",
      name: "Phantom",
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=",
      chains: ["solana:mainnet"],
      accounts: [],
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [] }) },
        "standard:events": { version: "1.0.0", on: () => () => {} },
        "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signAndSendTransaction: async () => [] },
      },
    };
    const callback = (api: { register: (w: unknown) => void }) => {
      api.register(wallet);
      (window as unknown as { __realWalletRegistered: boolean }).__realWalletRegistered = true;
    };
    window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  });
  await page.goto("/trade");
  await page.getByTestId("wallet-button").click();
  await expect(page.getByRole("button", { name: "Preview wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Phantom" })).toHaveCount(0);
  // the app's registry did receive it: the filter is what keeps it out
  expect(await page.evaluate(() => (window as unknown as { __realWalletRegistered?: boolean }).__realWalletRegistered)).toBe(true);
});

test("buy_refuses_without_attestation_even_if_clicked", async ({ page }) => {
  await page.goto("/trade?market=BTC");
  await connectPreviewWallet(page);
  await expect(page.getByTestId("quote")).not.toHaveAttribute("data-cost", "");
  // the button is disabled; call its click handler directly so the handler's own guard is what refuses
  await expect(page.getByTestId("sign-button")).toBeDisabled();
  await page.getByTestId("sign-button").evaluate(callReactClick);
  await expect(page.getByTestId("toast").filter({ hasText: "Eligibility not confirmed" })).toBeVisible();
  await expect(page.getByTestId("toast").filter({ hasText: "Opened" })).toHaveCount(0);
});
