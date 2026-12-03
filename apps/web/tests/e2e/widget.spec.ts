import { connectPreviewWallet, expect, test } from "./helpers";

/** Messages a page receives from any window, keyed by the frame that sent them. */
const RECORD = () => {
  const w = window as unknown as { __msgs: { frame: string; origin: string; type: string; data: unknown }[] };
  w.__msgs = [];
  window.addEventListener("message", (e) => {
    const frames = Array.from(document.querySelectorAll("iframe"));
    const f = frames.find((x) => x.contentWindow === e.source);
    const d = e.data as { type?: string } | null;
    if (f && d && typeof d.type === "string" && d.type.startsWith("unwicked:")) w.__msgs.push({ frame: f.id, origin: e.origin, type: d.type, data: e.data });
  });
};

test("widget_emits_quote_message", async ({ page, baseURL }) => {
  // the frame-ancestors header would stop the two frames below from loading at all (see widget_frame_ancestors_header);
  // strip it here so this test exercises the postMessage allowlist on its own
  const origin0 = new URL(baseURL!).origin;
  await page.route((url) => url.pathname === "/widget" && !url.searchParams.get("origin")?.startsWith(origin0), async (route) => {
    const res = await route.fetch();
    const headers = { ...res.headers() };
    delete headers["content-security-policy"];
    await route.fulfill({ response: res, headers });
  });
  await page.goto("/embed");
  await page.evaluate(RECORD);
  const host = await page.evaluate(() => window.location.origin);

  // three frames: one allowed to talk to this page, one allowed only to another origin, one with no allowlist
  await page.evaluate((origin) => {
    for (const [id, qs] of [
      ["f-allowed", `origin=${encodeURIComponent(origin)}`],
      ["f-other", `origin=${encodeURIComponent("https://not-the-host.example")}`],
      ["f-none", ""],
    ] as const) {
      const f = document.createElement("iframe");
      f.id = id;
      f.src = `/widget?market=SOL&side=long&leverage=5&${qs}`;
      f.style.cssText = "width:400px;height:700px";
      document.body.appendChild(f);
    }
  }, host);

  // every frame prints its quote, so the silent ones are silent by the allowlist and not because nothing loaded
  for (const id of ["f-allowed", "f-other", "f-none"]) {
    await expect(page.frameLocator(`#${id}`).getByTestId("uw-max-loss")).toHaveText(/^\$[\d,]+\.\d{2}$/);
  }
  await expect(page.frameLocator("#f-none").getByTestId("uw-no-origin")).toBeVisible();

  await expect.poll(() => page.evaluate(() => (window as any).__msgs.filter((m: any) => m.frame === "f-allowed" && m.type === "unwicked:quote").length)).toBeGreaterThan(0);
  const msgs = await page.evaluate(() => (window as any).__msgs as { frame: string; origin: string; type: string; data: any }[]);
  const quote = msgs.find((m) => m.frame === "f-allowed" && m.type === "unwicked:quote")!;
  expect(quote.origin).toBe(host);
  expect(quote.data).toMatchObject({ market: "SOL", side: "long", leverage: 5 });
  expect(quote.data.maxLoss).toMatch(/^\d+\.\d{2}$/);
  expect(quote.data.fee).toMatch(/^\d+\.\d{2}$/);
  expect(quote.data.ceiling).toMatch(/^\d+\.\d{2}$/);
  expect(Number(quote.data.maxLoss)).toBeCloseTo(100 + Number(quote.data.fee), 2);
  expect(Number(quote.data.ceiling)).toBeGreaterThanOrEqual(Number(quote.data.maxLoss) - 0.01);
  expect(quote.data.floor).toMatch(/^\d+\.\d+$/);
  expect(msgs.some((m) => m.frame === "f-allowed" && m.type === "unwicked:ready")).toBe(true);

  // the printed floor and the posted floor agree (the posted one has more decimals)
  const printed = (await page.frameLocator("#f-allowed").getByTestId("uw-floor").innerText()).split("\n")[0]!.replace(/,/g, "");
  expect(Math.abs(Number(printed) - Number(quote.data.floor))).toBeLessThan(0.0006);

  // nothing at all from the frames whose allowlist excludes this page
  expect(msgs.filter((m) => m.frame === "f-other")).toEqual([]);
  expect(msgs.filter((m) => m.frame === "f-none")).toEqual([]);
});

test("widget_sign_roundtrip_fixture", async ({ page }) => {
  await page.goto("/embed");
  await connectPreviewWallet(page);
  await expect(page.getByTestId("host-wallet")).toContainText("signing as");

  const frame = page.frameLocator("#unwicked-frame");
  await expect(frame.getByTestId("uw-max-loss")).toHaveText(/^\$[\d,]+\.\d{2}$/);
  await expect(frame.getByTestId("uw-row-liquidation")).toContainText("none");
  await expect(page.getByTestId("host-last-quote")).toContainText("max loss");

  // the attestation gates the sign path
  const sign = frame.getByTestId("uw-sign");
  await expect(sign).toHaveText("Confirm eligibility to continue");
  await expect(sign).toBeDisabled();
  await frame.getByTestId("uw-attest").click();
  await expect(sign).toBeEnabled();
  await expect(sign).toContainText("Open protected long");

  await sign.click();
  const request = page.getByTestId("host-request");
  await expect(request).toBeVisible();
  await page.getByTestId("host-approve").click();

  const shown = frame.getByTestId("uw-signature");
  await expect(shown).toBeVisible();
  await expect(shown).toContainText(/Signature\s+[1-9A-HJ-NP-Za-km-z]{64,90}/);
  await expect(page.getByTestId("host-log")).toContainText("signed");
});

test("widget_host_decline_shows_cancelled", async ({ page }) => {
  await page.goto("/embed");
  await connectPreviewWallet(page);
  const frame = page.frameLocator("#unwicked-frame");
  await expect(frame.getByTestId("uw-max-loss")).toHaveText(/^\$[\d,]+\.\d{2}$/);
  await frame.getByTestId("uw-attest").click();
  await frame.getByTestId("uw-sign").click();
  await page.getByTestId("host-decline").click();
  await expect(frame.getByTestId("uw-fail")).toContainText("Cancelled");
  await expect(frame.getByTestId("uw-signature")).toHaveCount(0);
});

test("widget_frame_ancestors_header", async ({ request, baseURL }) => {
  const csp = async (qs: string) => (await request.get(`/widget?market=SOL${qs}`)).headers()["content-security-policy"];
  const origin = new URL(baseURL!).origin;
  expect(await csp(`&origin=${encodeURIComponent(origin)}`)).toBe(`frame-ancestors ${origin}`);
  expect(await csp(`&origin=${encodeURIComponent(origin + ",https://b.example")}`)).toBe(`frame-ancestors ${origin} https://b.example`);
  expect(await csp("")).toBe("frame-ancestors 'none'");
  expect(await csp("&origin=*")).toBe("frame-ancestors 'none'");
  expect(await csp("&origin=https%3A%2F%2Fb.example%2Fpath")).toBe("frame-ancestors 'none'");
});
