import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page, TestInfo } from "@playwright/test";
import { RECORDS, SAMPLE } from "../../lib/landing/threads.data";
import { SITE } from "../../lib/site";
import { expect, test } from "./helpers";

const repo = (t: TestInfo, ...p: string[]) => resolve(t.project.testDir, "../../../..", ...p);
const web = (t: TestInfo, ...p: string[]) => resolve(t.project.testDir, "../..", ...p);
const json = (t: TestInfo, name: string) => JSON.parse(readFileSync(repo(t, "backtest/results", name), "utf8"));

/** The canvas as it is drawn right now. */
const frame = (page: Page) => page.getByTestId("thread-canvas").evaluate((c: HTMLCanvasElement) => c.toDataURL());
/** How much of the canvas is drawn (sampled pixels with any alpha). */
const inked = (page: Page) =>
  page.getByTestId("thread-canvas").evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 64) if (d[i]! > 0) n++;
    return n;
  });

/** Count animation frames the page asks for, so a test can tell a running loop from a paused one. */
async function countFrames(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __frames: number };
    w.__frames = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      w.__frames++;
      return raf(cb);
    };
  });
}
async function framesIn(page: Page, ms: number) {
  const read = () => page.evaluate(() => (window as unknown as { __frames: number }).__frames);
  const a = await read();
  await page.waitForTimeout(ms);
  return (await read()) - a;
}

/** lib/site.ts loaded by plain Node under a given NEXT_PUBLIC_NETWORK, as a build with that variable would see it. */
function siteUnder(t: TestInfo, network: string): { proofLine: string; networkLabel: string } {
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", "const { SITE } = await import(process.argv[1]); process.stdout.write(JSON.stringify(SITE));", pathToFileURL(web(t, "lib/site.ts")).href],
    { env: { ...process.env, NEXT_PUBLIC_NETWORK: network }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out);
}

test("landing_renders_h1_landmarks_and_ctas", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Leverage that can't be liquidated.");
  for (const role of ["banner", "main", "contentinfo"] as const) await expect(page.getByRole(role)).toHaveCount(1);

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "How it works" })).toHaveAttribute("href", "#how");
  await expect(nav.getByRole("link", { name: "Numbers" })).toHaveAttribute("href", "#numbers");
  await expect(nav.getByRole("link", { name: "Underwriters" })).toHaveAttribute("href", "/vault");
  await expect(nav.getByRole("link", { name: "Verify" })).toHaveAttribute("href", "/proof");
  await expect(nav.getByRole("link", { name: "Open app" })).toHaveAttribute("href", "/trade");

  // the secondary call goes to how it works
  await page.getByTestId("cta-secondary").click();
  await expect(page).toHaveURL(/#how$/);
  await expect(page.getByRole("heading", { name: "Nothing closes it before your horizon." })).toBeInViewport();

  // the primary call opens the app's ticket
  const primary = page.getByTestId("cta-primary");
  await expect(primary).toHaveText("Open a protected position");
  await expect(primary).toHaveAttribute("href", "/trade");
  await primary.click();
  await expect(page).toHaveURL(/\/trade$/);
  await expect(page.getByTestId("status-pill")).toBeVisible();
});

test("landing_canvas_animates_and_pauses_off_screen_or_hidden", async ({ page }) => {
  await countFrames(page);
  await page.goto("/");
  const canvas = page.getByTestId("thread-canvas");
  await expect(canvas).toHaveAttribute("role", "img");
  await expect(canvas).toHaveAttribute("aria-label", /^One real SOL 10× long from Friday 20 November 2026\./);
  // the caption's text alternative, whatever state the visible caption is in
  await expect(page.getByTestId("thread-text")).toHaveText(
    /^Fri 20 Nov, 15:00 UTC\. A 10× SOL long opens at 68\.36\. Sat 06:00\. A wick to 64\.87 closes the perp\..*\+10\.7% from entry\./,
  );

  // it moves: two frames apart differ (retried, because the story holds still for a few seconds at the end of a loop)
  await expect
    .poll(
      async () => {
        const a = await frame(page);
        await page.waitForTimeout(350);
        return a !== (await frame(page));
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  expect(await framesIn(page, 1000)).toBeGreaterThan(20);

  // off screen: the loop stops asking for frames
  await page.getByRole("contentinfo").scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  expect(await framesIn(page, 1000)).toBeLessThan(3);
  await page.getByTestId("thread-band").scrollIntoViewIfNeeded();
  await expect.poll(() => framesIn(page, 500)).toBeGreaterThan(10);

  // a hidden tab: stopped as well, and running again once it is back
  const setHidden = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await setHidden(true);
  await page.waitForTimeout(100);
  expect(await framesIn(page, 1000)).toBeLessThan(3);
  await setHidden(false);
  await expect.poll(() => framesIn(page, 500)).toBeGreaterThan(10);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("landing_reduced_motion_is_a_resolved_still", async ({ page }) => {
    await countFrames(page);
    await page.goto("/");
    const caption = page.getByTestId("thread-caption");
    // resolved: the last caption, the full count, the figure rolled in
    await expect(caption).toHaveAttribute("data-state", "3");
    await expect(caption).toContainText(`${RECORDS.length} of them in one year of SOL`);
    await expect(page.getByTestId("thread-figure")).toHaveAttribute("data-on", "true");
    // drawn, and still
    await expect.poll(() => inked(page)).toBeGreaterThan(1000);
    const a = await frame(page);
    expect(await framesIn(page, 1200)).toBeLessThan(3);
    expect(await frame(page)).toBe(a);
    // the sections are there without waiting for a scroll
    await expect(page.locator("[data-io]").first()).toHaveCSS("opacity", "1");
  });

  test("landing_keyboard_and_pointer_isolate_one_thread", async ({ page }) => {
    await page.goto("/");
    const band = page.getByTestId("thread-band");
    const chip = page.getByTestId("thread-chip");
    await expect.poll(() => inked(page)).toBeGreaterThan(1000);
    const resolved = await frame(page);

    // keyboard: the first arrow picks the hero, the next steps to the following thread in time
    await band.focus();
    await page.keyboard.press("ArrowRight");
    await expect(chip).toContainText("Fri 20 Nov 2026 · 15:00 UTC");
    await expect(chip).toContainText("+10.7% at 72h");
    await expect(page.getByText(new RegExp(`^\\d+ of ${RECORDS.length}\\. Fri 20 Nov 2026 · 15:00 UTC: dipped −5\\.1%`))).toBeAttached();
    expect(await frame(page)).not.toBe(resolved);
    await page.keyboard.press("ArrowRight");
    await expect(chip).not.toContainText("Fri 20 Nov 2026 · 15:00 UTC");
    await expect(chip).toContainText(/UTC/);
    await page.keyboard.press("Escape");
    await expect(chip).toHaveText("");
    await expect.poll(() => frame(page)).toBe(resolved);

    // pointer: somewhere over the bundle a thread is picked and named
    const box = (await band.boundingBox())!;
    let found = false;
    for (const [fx, fy] of [
      [0.5, 0.6],
      [0.4, 0.55],
      [0.6, 0.65],
      [0.3, 0.6],
      [0.7, 0.5],
    ] as const) {
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      if (((await chip.textContent()) ?? "").includes("at 72h")) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
    await page.mouse.move(box.x + box.width / 2, box.y - 40);
    await expect(chip).toHaveText("");
  });
});

test("landing_network_words_come_from_site_ts", async ({ page }, testInfo) => {
  // the two lines, exactly, from the one module, as a devnet and a mainnet build would load it
  const devnet = siteUnder(testInfo, "devnet");
  const mainnet = siteUnder(testInfo, "mainnet");
  expect(devnet.proofLine).toBe("Live on Solana devnet · priced on live Phoenix marks");
  expect(devnet.networkLabel).toBe("Solana devnet");
  expect(mainnet.proofLine).toBe("Live on Solana mainnet · hedged on Phoenix");
  expect(mainnet.networkLabel).toBe("Solana mainnet");
  expect(() => siteUnder(testInfo, "testnet")).toThrow(/NEXT_PUBLIC_NETWORK must be "devnet" or "mainnet"/);

  // the page under test prints whatever the module says for this build: hero, closing call and footer
  await page.goto("/");
  const lines = page.getByTestId("proof-line");
  await expect(lines).toHaveCount(3);
  for (const line of await lines.all()) await expect(line).toHaveText(SITE.proofLine);
  await expect(page.getByTestId("network-tag")).toHaveText(SITE.networkLabel);
  if (SITE.network === "devnet") {
    const text = await page.locator("body").innerText();
    expect(text).not.toMatch(/mainnet/i);
    expect(text).not.toContain("hedged on Phoenix");
  }
});

test("landing_numbers_equal_the_backtest_json_and_the_sample", async ({ page }, testInfo) => {
  const headline = json(testInfo, "headline.json") as { metrics: { id: string; value: number }[] };
  const byId = new Map(headline.metrics.map((m) => [m.id, m.value]));
  await page.goto("/");

  // every backtest percentage on the page is tagged with its metric id and equals the file, to one decimal
  const metrics = page.locator("[data-metric]");
  expect(await metrics.count()).toBeGreaterThanOrEqual(12);
  for (const el of await metrics.all()) {
    const id = (await el.getAttribute("data-metric"))!;
    expect(byId.has(id), id).toBe(true);
    await expect(el).toHaveText(`${byId.get(id)!.toFixed(1)}%`);
  }
  const headlineId = "crypto_pooled.L10_long.perp.liq_then_close_beyond_liq_price_in_favour_pct";
  await expect(page.locator(`#numbers [data-metric="${headlineId}"]`)).toHaveText(`${byId.get(headlineId)!.toFixed(1)}%`);

  // the underwriter panel
  const uw = json(testInfo, "underwriter.json").pooled_crypto["2025_2026"] as Record<string, number>;
  const usd = (v: number) => `$${Math.round(Math.abs(v)).toLocaleString("en-US")}`;
  await expect(page.locator('[data-uw="total_pnl_usd"]')).toHaveText(`+${usd(uw.total_pnl_usd!)}`);
  await expect(page.locator('[data-uw="annualised_return_pct_of_capital"]')).toHaveText(`${uw.annualised_return_pct_of_capital!.toFixed(0)}%`);
  await expect(page.locator('[data-uw="max_drawdown_usd"]')).toHaveText(`−${usd(uw.max_drawdown_usd!)}`);
  await expect(page.locator('[data-uw="pct_positive_weeks"]')).toHaveText(`${uw.pct_positive_weeks!.toFixed(0)}%`);

  // the illustrative ticket: $100 margin at the backtest's mean 10x weekly fee, max loss rounded up to the cent
  const fee = byId.get("crypto_pooled.L10_long.unwicked.mean_fee_over_intrinsic_pct_of_margin")!;
  const maxLossCents = Math.ceil((100_000_000 + Math.round(1_000_000 * fee)) / 10_000);
  await expect(page.getByTestId("ticket-max-loss")).toContainText(`$${(maxLossCents / 100).toFixed(2)}`);
  await expect(page.getByTestId("ticket-fee")).toHaveText(`$${((maxLossCents - 10_000) / 100).toFixed(2)}`);

  // the sample's counts, recomputed from the data module
  const cutEarly = SAMPLE.cutStayedBelow + RECORDS.length;
  expect(SAMPLE.neverCut + cutEarly).toBe(SAMPLE.entries);
  const note = page.getByTestId("sample-note");
  await expect(note.locator('[data-count="opened"]')).toHaveText(SAMPLE.entries.toLocaleString("en-US"));
  await expect(note.locator('[data-count="cutEarly"]')).toHaveText(cutEarly.toLocaleString("en-US"));
  await expect(note.locator('[data-count="backAbove"]')).toHaveText(String(RECORDS.length));
  await expect(note.locator('[data-count="belowFloor"]')).toHaveText(String(RECORDS.filter((r) => r[3] <= -1000).length));
});
