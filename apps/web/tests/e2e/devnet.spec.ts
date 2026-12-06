/**
 * The devnet build (the default), in preview mode: its labels, the mark relay on /proof, the hedge surfaces that say
 * "not hedged", the test USDC faucet and every answer it can give, and the landing's event wording.
 */
import { type Page, type Route } from "@playwright/test";
import { faucetErrorView, faucetGave, fmtWait } from "../../lib/faucet";
import type { KConfig, KHealth, KSeries } from "../../lib/keeper";
import { connectPreviewWallet, expect, test } from "./helpers";

const APP_LINE = "Devnet · test USDC · prices are live Phoenix marks";
const REPO = "https://github.com/RaYYeR220/unwicked";

async function json<T>(page: Page, path: string): Promise<T> {
  return (await (await page.request.get(`/fixture${path}`)).json()) as T;
}

/** A refused claim is an HTTP error the browser logs once; that line is expected, any other console error is not. */
function expectOnlyTheRefusal(consoleErrors: string[], status: number) {
  const seen = consoleErrors.splice(0);
  expect(seen).toEqual([`Failed to load resource: the server responded with a status of ${status} (${STATUS_TEXT[status]})`]);
}
const STATUS_TEXT: Record<number, string> = { 400: "Bad Request", 429: "Too Many Requests", 502: "Bad Gateway", 503: "Service Unavailable" };

const reply = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });

// ------------------------------------------------------------ labels

test("devnet_app_says_it_is_devnet_and_test_usdc", async ({ page }) => {
  for (const path of ["/trade", "/positions", "/vault", "/proof"]) {
    await page.goto(path);
    await expect(page.getByTestId("network-line")).toHaveText(APP_LINE);
    // the header pill shows the real network even in a preview build; the data is labelled as preview next to it
    await expect(page.getByTestId("status-pill")).toHaveText("Solana devnet · preview data");
  }
  await page.goto("/proof");
  await expect(page.getByTestId("cluster-fact")).toHaveText("Solana devnet · preview data, simulated");

  await page.goto("/trade");
  await expect(page.getByTestId("margin-input").locator("xpath=following-sibling::span")).toHaveText("test USDC");
  await expect(page.getByText("USDC", { exact: true })).toHaveCount(0);
  await page.goto("/vault");
  await expect(page.getByText("test USDC in wallet")).toBeVisible();
  await expect(page.getByLabel("test USDC to deposit")).toBeVisible();
  await expect(page.getByText("USDC in wallet", { exact: true })).toHaveCount(0);
});

test("devnet_explorer_links_carry_the_cluster", async ({ page }) => {
  await page.goto("/proof");
  const links = page.locator('a[href*="solscan.io/"]');
  await expect.poll(() => links.count()).toBeGreaterThan(5);
  const hrefs = await links.evaluateAll((els) => els.map((a) => (a as HTMLAnchorElement).href));
  expect(hrefs.length).toBeGreaterThan(5);
  for (const h of hrefs) expect(h).toMatch(/[?&]cluster=devnet$/);
  // the program id link is an address link, the settlement links are tx links: both kinds
  expect(hrefs.some((h) => h.includes("/account/"))).toBe(true);
  expect(hrefs.some((h) => h.includes("/tx/"))).toBe(true);
});

// ------------------------------------------------------------ hedge surfaces

test("devnet_vault_and_proof_say_not_hedged_and_link_the_hedge_tests", async ({ page }) => {
  const hedgeCalls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/fixture/activity") && r.url().includes("type=hedge")) hedgeCalls.push(r.url());
  });

  await page.goto("/vault");
  await expect(page.getByTestId("exposure-table").getByRole("row")).toHaveCount(11);
  await expect(page.getByTestId("hedge-cell")).toHaveCount(10);
  for (const cell of await page.getByTestId("hedge-cell").all()) await expect(cell).toHaveText("Not hedged");
  await expect(page.getByTestId("hedge-feed")).toHaveCount(0);
  const note = page.getByTestId("not-hedged");
  await expect(note).toContainText("Not hedged on devnet.");
  const links = note.getByTestId("hedge-proof-link");
  await expect(links).toHaveCount(2);
  await expect(links.nth(0)).toHaveAttribute("href", `${REPO}/blob/HEAD/programs/unwicked/tests/hedge.rs`);
  await expect(links.nth(1)).toHaveAttribute("href", `${REPO}/blob/HEAD/programs/unwicked/tests/phoenix_cpi.rs`);

  await page.goto("/proof");
  await expect(page.getByTestId("proof-not-hedged")).toContainText("Not hedged on devnet.");
  await expect(page.getByTestId("proof-hedges")).toHaveCount(0);
  await expect(page.getByTestId("proof-not-hedged").getByTestId("hedge-proof-link")).toHaveCount(2);

  // the app never asks the keeper for hedge orders on devnet
  expect(hedgeCalls).toEqual([]);
});

// ------------------------------------------------------------ mark relay

test("proof_shows_the_mark_relay_per_market", async ({ page }) => {
  await page.goto("/proof");
  const health = await json<KHealth>(page, "/health");
  const config = await json<KConfig>(page, "/config");
  expect(health.relay?.markets.length).toBe(10);

  const section = page.getByTestId("mark-relay");
  await expect(section.getByTestId("relay-row")).toHaveCount(10);
  // the relayer and the mark account are the ones the keeper reports, linked with the devnet cluster
  await expect(section.getByTestId("relayer")).toContainText(config.relayer!);
  const relayerLink = section.getByTestId("relayer").getByRole("link");
  await expect(relayerLink).toHaveAttribute("href", new RegExp(`/account/${config.relayer}\\?cluster=devnet$`));
  await expect(section.getByRole("link", { name: config.markMirror! })).toHaveAttribute("href", /\?cluster=devnet$/);

  await expect(section.getByTestId("mark-window")).toHaveText("40 slots");
  const num = (t: string) => Number(t.replace(/,/g, ""));
  for (const { symbol } of health.relay!.markets) {
    const row = section.locator(`[data-testid="relay-row"][data-symbol="${symbol}"]`);
    // the page shows the relay's own figures: the mainnet slot the mark was read at (equal), and how far the mirror trails
    // Phoenix (the preview's clock keeps moving, so equal to within a few seconds' worth of slots)
    await expect
      .poll(async () => {
        const now = (await json<KHealth>(page, "/health")).relay!.markets.find((m) => m.symbol === symbol)!;
        const slot = num(await row.getByTestId("relay-source-slot").innerText());
        const lag = num((await row.getByTestId("relay-lag").innerText()).match(/^([0-9,]+) slots?/)![1]!);
        return { sameSlot: slot === Number(now.mainnetMarkSlot), lagClose: Math.abs(lag - Number(now.mirrorLagSlots)) <= 25 };
      })
      .toEqual({ sameSlot: true, lagClose: true });
    // the age is read from the mirror account itself and is inside the program's window (the preview's config says 40)
    const age = num((await row.getByTestId("relay-age").innerText()).match(/^([0-9,]+) slots?/)![1]!);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThanOrEqual(40);
    await expect(row).toContainText("fresh");
  }
  await expect(section.getByRole("link", { name: /^[1-9A-HJ-NP-Za-km-z]{8}…/ }).first()).toHaveAttribute("href", /\/tx\/.*\?cluster=devnet$/);
});

test("devnet_quotes_are_priced_on_the_mirror_not_on_phoenix_rest", async ({ page }) => {
  const rest: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/mark-price")) rest.push(r.url());
  });
  await page.goto("/trade");
  await expect(page.getByTestId("ticket-mark")).toContainText(/\d/);
  await expect(page.getByTestId("row-fee")).toContainText("$");
  await expect(page.getByTestId("quote")).toHaveAttribute("data-mark", /^\d{13,}$/);
  // the mark hook has run (the figure is on screen) and the page is quiet: any Phoenix REST call would have been made
  await page.waitForLoadState("networkidle");
  expect(rest).toEqual([]);
  await expect(page.getByText("Phoenix mark, relayed on chain")).toBeVisible();
});

// ------------------------------------------------------------ faucet

test("faucet_gives_test_usdc_to_the_connected_wallet", async ({ page }) => {
  await page.goto("/trade");
  // without a wallet the button asks for one, and opens the connect menu
  const claim = page.getByTestId("faucet").first().getByTestId("faucet-claim");
  await expect(claim).toHaveText("Connect a wallet to get test USDC");
  await claim.click();
  await expect(page.getByRole("button", { name: "Preview wallet" })).toBeVisible();
  await page.getByRole("button", { name: "Preview wallet" }).click();
  await expect(page.getByTestId("wallet-button")).not.toHaveText("Connect wallet");

  // the claim is also in the wallet menu itself
  await page.getByTestId("wallet-button").click();
  const menuFaucet = page.getByTestId("faucet-menu");
  await expect(menuFaucet).toBeVisible();
  await menuFaucet.getByTestId("faucet-claim").click();
  await expect(menuFaucet.getByTestId("faucet-done")).toContainText("Sent 1,000 test USDC and 0.02 devnet SOL");
  await expect(menuFaucet.getByTestId("faucet-done").getByRole("link")).toHaveAttribute("href", /\/tx\/[1-9A-HJ-NP-Za-km-z]{60,}\?cluster=devnet$/);
  await expect(page.getByTestId("toast").filter({ hasText: "Sent 1,000 test USDC and 0.02 devnet SOL" })).toBeVisible();
});

test("faucet_on_the_vault_page_reports_the_claim", async ({ page }) => {
  await page.goto("/vault");
  await connectPreviewWallet(page);
  const panel = page.locator("section[data-testid='faucet']").last();
  await expect(panel.getByTestId("faucet-claim")).toHaveText("Get 1,000 test USDC");
  await panel.getByTestId("faucet-claim").click();
  await expect(panel.getByTestId("faucet-done")).toContainText("Sent 1,000 test USDC");
});

interface Case {
  name: string;
  status: number;
  body: unknown;
  title: string;
  text: RegExp;
}

const CASES: Case[] = [
  { name: "wallet_limit", status: 429, body: { error: "RateLimited", message: "x", limit: "wallet", retryAfterSecs: 5_025 }, title: "Already claimed today", text: /Try again in 1 h 24 m\./ },
  { name: "ip_limit", status: 429, body: { error: "RateLimited", message: "x", limit: "ip", retryAfterSecs: 600 }, title: "Too many claims from your network", text: /Try again in 10 m\./ },
  { name: "global_limit", status: 429, body: { error: "RateLimited", message: "x", limit: "global", retryAfterSecs: 86_399 }, title: "Today's faucet is used up", text: /Try again in 24 h\./ },
  {
    name: "pending",
    status: 502,
    body: { error: "FaucetPending", message: "x", signature: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW" },
    title: "Sent, not confirmed yet",
    text: /do not claim again/,
  },
  { name: "disabled", status: 503, body: { error: "FaucetDisabled", message: "faucet keypair not configured" }, title: "The faucet is off", text: /switched off/ },
  { name: "empty", status: 503, body: { error: "FaucetEmpty", message: "x" }, title: "The faucet is out of fuel", text: /try again later/ },
  { name: "failed", status: 502, body: { error: "FaucetFailed", message: "x" }, title: "Nothing was sent", text: /claim was not counted/ },
  { name: "no_ip", status: 400, body: { error: "ClientIpUnknown", message: "x" }, title: "Could not identify this connection", text: /did not run/ },
  { name: "bad_wallet", status: 400, body: { error: "BadRequest", message: "wallet cannot be the keeper address" }, title: "Wallet not accepted", text: /wallet cannot be the keeper address/ },
];

for (const c of CASES) {
  test(`faucet_error_${c.name}_is_explained`, async ({ page, consoleErrors }) => {
    await page.route("**/fixture/faucet", (route) => (route.request().method() === "POST" ? reply(route, c.status, c.body) : route.fallback()));
    await page.goto("/trade");
    await connectPreviewWallet(page);
    const panel = page.locator("section[data-testid='faucet']").first();
    await panel.getByTestId("faucet-claim").click();
    const err = panel.getByTestId("faucet-error");
    await expect(err).toContainText(c.title);
    await expect(err).toContainText(c.text);
    if (c.name === "pending") {
      // the signature is the way to check a claim that may have landed
      await expect(err.getByRole("link")).toHaveAttribute("href", /\/tx\/5VERv8NMvzbJ.*\?cluster=devnet$/);
    }
    // nothing was gained: no success line, no success toast
    await expect(panel.getByTestId("faucet-done")).toHaveCount(0);
    await expect(page.getByTestId("toast")).toHaveCount(0);
    expectOnlyTheRefusal(consoleErrors, c.status);
  });
}

test("faucet_unreachable_keeper_is_explained", async ({ page, consoleErrors }) => {
  await page.route("**/fixture/faucet", (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()));
  await page.goto("/trade");
  await connectPreviewWallet(page);
  const panel = page.locator("section[data-testid='faucet']").first();
  await panel.getByTestId("faucet-claim").click();
  await expect(panel.getByTestId("faucet-error")).toContainText("Faucet unreachable");
  await expect(panel.getByTestId("faucet-error")).toContainText("The keeper API is unreachable.");
  // the browser logs the aborted request itself, once
  expect(consoleErrors.splice(0)).toEqual(["Failed to load resource: net::ERR_FAILED"]);
});

test("faucet_switched_off_disables_the_button_before_a_click", async ({ page }) => {
  await page.route("**/fixture/faucet", (route) =>
    route.request().method() === "GET" ? reply(route, 200, { enabled: false, disabledReason: "faucet keypair not configured" }) : route.fallback(),
  );
  await page.goto("/trade");
  await connectPreviewWallet(page);
  const panel = page.locator("section[data-testid='faucet']").first();
  await expect(panel.getByTestId("faucet-claim")).toBeDisabled();
  await expect(panel.getByTestId("faucet-claim")).toHaveText("Faucet is off");
  await expect(panel.getByTestId("faucet-off")).toContainText("switched off");
});

test("faucet_words_are_plain_for_every_code", () => {
  expect(fmtWait(1)).toBe("1 s");
  expect(fmtWait(59.2)).toBe("1 m");
  expect(fmtWait(3_590)).toBe("59 m 50 s");
  expect(fmtWait(3_600)).toBe("1 h");
  expect(fmtWait(86_399)).toBe("24 h");
  expect(faucetGave({ usdc: "1000000000", sol: "0" })).toBe("1,000 test USDC");
  expect(faucetGave({ usdc: "1000000000", sol: "20000000" })).toBe("1,000 test USDC and 0.02 devnet SOL");
  // an unknown code and a missing retry time still say something useful
  expect(faucetErrorView({ code: "http_500", message: "boom" })).toMatchObject({ title: "The faucet did not answer", body: "boom" });
  expect(faucetErrorView({ code: "RateLimited", extra: { limit: "wallet" } }).body).toContain("Try again later today.");
  expect(faucetErrorView(undefined).title).toBe("The faucet did not answer");
});

// ------------------------------------------------------------ event wording

const eventOf = (series: KSeries[]) => series.filter((s) => s.kind === "event" && s.status === "open").sort((a, b) => a.expiryTs - b.expiryTs)[0];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longDay = (ts: number) => {
  const d = new Date(ts * 1000);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

test("landing_names_the_event_the_keeper_has_open_and_no_other", async ({ page }) => {
  // as the preview serves it today: whatever event series it lists is what the page names
  const series = await json<KSeries[]>(page, "/series");
  const ev = eventOf(series);
  await page.goto("/");
  if (ev) {
    const name = /^E-([A-Z]+)/.exec(ev.label)![1]!;
    await expect(page.getByTestId("event-card")).toContainText(`Through ${name} on ${longDay(ev.eventTs)}, expiry`);
    await expect(page.getByTestId("event-chip")).toHaveText(name);
  } else {
    await expect(page.getByTestId("event-card")).toContainText("None is open right now.");
    await expect(page.getByTestId("event-chip")).toHaveText("Event");
  }

  // no event open: generic wording, no event name and no date anywhere on the page
  await page.route("**/fixture/series", async (route) => {
    const all = (await (await route.fetch()).json()) as KSeries[];
    await reply(route, 200, all.filter((s) => s.kind !== "event"));
  });
  await page.goto("/");
  await expect(page.getByTestId("event-card")).toContainText("None is open right now.");
  await expect(page.getByTestId("event-chip")).toHaveText("Event");
  await expect(page.getByTestId("event-sentence")).toHaveText("a scheduled event");
  const text = await page.locator("body").innerText();
  expect(text).not.toContain("FOMC");
  expect(text).not.toMatch(/9 December|December 2026/);
});

test("landing_follows_the_next_event_series_when_the_calendar_changes", async ({ page }) => {
  // a CPI release a week out, listed by the keeper: the page names it, with its own day and expiry time
  const eventTs = Math.floor(Date.now() / 1000) + 7 * 86_400;
  const expiryTs = eventTs + 3_600;
  await page.route("**/fixture/series", async (route) => {
    const all = (await (await route.fetch()).json()) as KSeries[];
    const base = all.find((s) => s.kind === "daily")!;
    const cpi: KSeries = { ...base, address: base.address, kind: "event", label: "E-CPI-20990101T13", expiryTs, eventTs, status: "open", saleCutoffSecs: 1_800 };
    await reply(route, 200, [...all.filter((s) => s.kind !== "event"), cpi]);
  });
  await page.goto("/");
  const hh = new Date(expiryTs * 1000).toISOString().slice(11, 16);
  await expect(page.getByTestId("event-card")).toHaveText(`Through CPI on ${longDay(eventTs)}, expiry ${hh} UTC.`);
  await expect(page.getByTestId("event-chip")).toHaveText("CPI");
  await expect(page.getByTestId("event-sentence")).toHaveText("CPI");
  expect(await page.locator("body").innerText()).not.toContain("FOMC");
});

// ------------------------------------------------------------ mobile (390 px)

test.describe("at 390 px", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("landing_trade_and_faucet_flow_works_on_a_phone", async ({ page }) => {
    await page.goto("/");
    // the wide nav links are folded into a compact menu
    await expect(page.getByRole("link", { name: "Numbers" })).toBeHidden();
    const menu = page.getByTestId("landing-menu-button");
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.tap();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    const panel = page.getByTestId("landing-menu");
    await expect(panel.getByRole("link")).toHaveText(["How it works", "Numbers", "Underwriters", "Verify"]);
    await panel.getByRole("link", { name: "How it works" }).tap();
    await expect(page).toHaveURL(/#how$/);
    await expect(panel).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Nothing closes it before your horizon." })).toBeInViewport();
    // nothing spills sideways
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // the page's own call to action opens the app
    await page.getByTestId("cta-primary").tap();
    await expect(page).toHaveURL(/\/trade$/);
    await expect(page.getByTestId("network-line")).toHaveText(APP_LINE);
    await expect(page.getByTestId("ticket-mark")).toContainText(/\d/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // connect, then take the faucet's test USDC from the page
    await connectPreviewWallet(page);
    const panelFaucet = page.locator("section[data-testid='faucet']").first();
    await panelFaucet.scrollIntoViewIfNeeded();
    await panelFaucet.getByTestId("faucet-claim").tap();
    await expect(panelFaucet.getByTestId("faucet-done")).toContainText("Sent 1,000 test USDC");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

// ------------------------------------------------------------ the mark window is the program's, and staleness says so

test("a stalled relay shows as stale against the window read from the chain config", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("unwicked.fixture.relay", "stalled"));
  // the trade ticket refuses to look fine: the program would refuse the sale
  await page.goto("/trade");
  const warn = page.getByTestId("mark-stale");
  await expect(warn).toBeVisible();
  await expect(warn).toContainText("older than 40 slots");

  // /proof: every row stale, against the 40-slot window
  await page.goto("/proof");
  const rows = page.getByTestId("relay-row");
  await expect(rows).toHaveCount(10);
  for (const row of await rows.all()) await expect(row).toContainText("stale, sales stopped");
  await expect(page.getByTestId("mark-window")).toHaveText("40 slots");
  await expect(page.getByTestId("relay-asof")).toContainText("at the last read");
});

// ------------------------------------------------------------ keeper on the wrong network

test("a keeper that reports another network gets a warning, in either direction", async ({ page }) => {
  await page.route("**/fixture/config", async (route) => {
    const c = (await (await route.fetch()).json()) as KConfig;
    await reply(route, 200, { ...c, network: "mainnet" });
  });
  await page.goto("/trade");
  await expect(page.getByTestId("network-mismatch")).toContainText("built for devnet, but its keeper reports mainnet");
});

// ------------------------------------------------------------ /embed and /widget

test("the framed widget speaks test USDC and prices on the mirror", async ({ page, baseURL }) => {
  const rest: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/mark-price")) rest.push(r.url());
  });
  await page.goto(`/widget?market=SOL&side=long&leverage=5&origin=${encodeURIComponent(new URL(baseURL!).origin)}`);
  await expect(page.getByTestId("uw-margin").locator("xpath=following-sibling::span")).toHaveText("test USDC");
  await expect(page.getByText("USDC", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("uw-margin")).toBeVisible();
  // a quote is on the ticket, built on the mirror's mark
  await expect(page.getByTestId("uw-max-loss")).toContainText("$");
  await page.waitForLoadState("networkidle");
  expect(rest).toEqual([]);
});

test("the embed page says test USDC wherever it names the margin", async ({ page }) => {
  await page.goto("/embed");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const text = await page.locator("body").innerText();
  expect(text).not.toMatch(/(?<!test )\bUSDC\b/);
  expect(text).not.toMatch(/mainnet/i);
});
