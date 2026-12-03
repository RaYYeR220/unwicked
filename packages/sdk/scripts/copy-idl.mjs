import { mkdirSync, copyFileSync } from "node:fs";
mkdirSync("dist/idl", { recursive: true });
copyFileSync("src/idl/unwicked.json", "dist/idl/unwicked.json");
