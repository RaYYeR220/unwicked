/**
 * Automated contrast check for the text on the main pages: every visible text node's colour against the colour behind
 * it (WCAG 2.x ratio: 4.5:1, or 3:1 for large text). Disabled controls are exempt (WCAG's "inactive components").
 */
import type { Page } from "@playwright/test";
import { connectPreviewWallet, expect, test } from "./helpers";

interface Violation {
  text: string;
  tag: string;
  cls: string;
  color: string;
  bg: string;
  ratio: number;
  need: number;
}

async function violations(page: Page): Promise<{ checked: number; bad: Violation[] }> {
  return page.evaluate(() => {
    type RGBA = [number, number, number, number];
    const parse = (c: string): RGBA | null => {
      let m = /^rgba?\(([^)]+)\)$/.exec(c.trim());
      if (m) {
        const p = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
        return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
      }
      m = /^color\(srgb ([^)]+)\)$/.exec(c.trim());
      if (m) {
        const p = m[1]!.split(/[\s/]+/).filter(Boolean).map(Number);
        return [p[0]! * 255, p[1]! * 255, p[2]! * 255, p[3] ?? 1];
      }
      return null;
    };
    const over = (top: RGBA, under: RGBA): RGBA => {
      const a = top[3] + under[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [0, 1, 2].map((i) => (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a).concat(a) as RGBA;
    };
    const lum = ([r, g, b]: RGBA) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (a: RGBA, b: RGBA) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    const backdrop = (el: Element): RGBA => {
      const layers: RGBA[] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const c = parse(getComputedStyle(e).backgroundColor);
        if (c && c[3] > 0) {
          layers.push(c);
          if (c[3] >= 0.99) break;
        }
      }
      let acc: RGBA = [10, 13, 12, 1]; // the page ground, if nothing opaque is found
      for (const l of layers.reverse()) acc = over(l, acc);
      return acc;
    };
    const opacityOf = (el: Element) => {
      let o = 1;
      for (let e: Element | null = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
      return o;
    };

    const bad: Violation[] = [];
    let checked = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !n.textContent?.trim()) continue;
      if (["SCRIPT", "STYLE", "NOSCRIPT", "CANVAS", "TITLE"].includes(el.tagName)) continue;
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (st.display === "none" || st.visibility === "hidden" || r.width < 2 || r.height < 2) continue;
      if (el.closest("[aria-hidden='true'], [disabled], [aria-disabled='true'], .sr-only")) continue;
      seen.add(el);
      const under = backdrop(el);
      const fg = parse(st.color);
      if (!fg) continue;
      const alpha = fg[3] * opacityOf(el);
      const text = over([fg[0], fg[1], fg[2], alpha], under);
      const px = parseFloat(st.fontSize);
      const large = px >= 24 || (px >= 18.66 && Number(st.fontWeight) >= 700);
      const need = large ? 3 : 4.5;
      const got = ratio(text, under);
      checked++;
      if (got < need) {
        bad.push({
          text: n.textContent.trim().slice(0, 50),
          tag: el.tagName.toLowerCase(),
          cls: String(el.className).slice(0, 60),
          color: st.color,
          bg: `rgb(${under.slice(0, 3).map(Math.round).join(",")})`,
          ratio: Math.round(got * 100) / 100,
          need,
        });
      }
    }
    return { checked, bad };
  });
}

const PAGES: { path: string; ready: string; wallet?: boolean }[] = [
  { path: "/", ready: "[data-testid=landing-ticket]" },
  { path: "/trade", ready: "[data-testid=quote] [data-testid=fee-value]" },
  { path: "/vault", ready: "[data-testid=exposure-table] tbody tr:nth-child(3)" },
  { path: "/proof", ready: "[data-testid=mark-relay-table] [data-testid=relay-row]" },
  { path: "/positions", ready: "main", wallet: true },
];

for (const p of PAGES) {
  test(`contrast_${p.path === "/" ? "landing" : p.path.slice(1)}_text_meets_wcag_aa`, async ({ page }) => {
    await page.goto(p.path);
    if (p.wallet) await connectPreviewWallet(page);
    await expect(page.locator(p.ready).first()).toBeVisible();
    // settled: no skeleton left, no finite animation still running or waiting to start (the landing's entrances)
    await expect(page.locator('[class*="skeleton"]')).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity && a.playState === "running").length))
      .toBe(0);
    const { checked, bad } = await violations(page);
    expect(checked).toBeGreaterThan(20);
    expect(bad, JSON.stringify(bad, null, 1)).toEqual([]);
  });
}
