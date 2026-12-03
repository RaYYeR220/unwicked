import { PARAMS_STALE_SECS, Side, quoteBuy } from "@unwicked/sdk";
import { toMarket, toSeries } from "../../lib/adapt";
import { fmtCents } from "../../lib/format";
import type { KMarket, KSeries } from "../../lib/keeper";
import { ticketFigures } from "../../lib/ticket";
import { centsOf, connectPreviewWallet, expect, test } from "./helpers";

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

  await expect(page.getByTestId("row-max-loss")).toContainText(`margin ${fmtCents(margin / 10_000n)} + fee ${shot.fee}`);
  await expect(page.getByTestId("row-fee")).toContainText("of margin");
  await expect(page.getByTestId("row-liquidation")).toContainText("Liquidation price");
  await expect(page.getByTestId("row-liquidation")).toContainText("none");
  await expect(page.getByLabel("Liquidation price: none")).toBeVisible();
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
  await expect(page.getByTestId("lev-20")).toHaveAttribute("aria-checked", "true");

  // the weekly series stops at 10x and the choice falls back to 10x
  await page.getByTestId("horizon-weekly").click();
  await expect(page.getByTestId("horizon-weekly")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("lev-20")).toBeDisabled();
  await expect(page.getByTestId("lev-10")).toBeEnabled();
  await expect(page.getByTestId("lev-10")).toHaveAttribute("aria-checked", "true");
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
