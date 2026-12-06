/**
 * The scripts resolve @unwicked/sdk through its package exports, which point at its build output (dist/, not
 * committed). On a fresh clone `pnpm verify:devnet` and `pnpm verify:onchain` build it once first; later runs skip it.
 */
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdk = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "sdk");
if (!existsSync(join(sdk, "dist", "index.js"))) {
  console.log("building @unwicked/sdk once (its dist/ is not committed)...");
  execSync("pnpm --filter @unwicked/sdk build", { stdio: "inherit" });
}
