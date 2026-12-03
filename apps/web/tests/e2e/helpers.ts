import { type Page, expect, test as base } from "@playwright/test";

/** Every test fails on a console error or an uncaught exception in the page. */
export const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await use(errors);
      expect(errors, "console errors").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Connect the preview wallet from the header. */
export async function connectPreviewWallet(page: Page) {
  await page.getByTestId("wallet-button").click();
  await page.getByRole("button", { name: "Preview wallet" }).click();
  await expect(page.getByTestId("wallet-button")).not.toHaveText("Connect wallet");
}

/** "$1,234.56" or "−$1.20" to cents. */
export function centsOf(text: string): bigint {
  const neg = /^[−-]/.test(text.trim());
  const digits = text.replace(/[^0-9.]/g, "");
  const [w, f = "00"] = digits.split(".");
  const c = BigInt(w || "0") * 100n + BigInt((f + "00").slice(0, 2));
  return neg ? -c : c;
}

/** Run a button's React onClick even while it is disabled (React drops DOM clicks on disabled buttons). */
export function callReactClick(el: Element) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  const props = key ? (el as unknown as Record<string, { onClick?: () => void }>)[key] : undefined;
  if (!props?.onClick) throw new Error("no React click handler on this element");
  props.onClick();
}
