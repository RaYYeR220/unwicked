// Writes src/idl/unwicked.lite.json: the devnet IDL (the superset every decoder and encoder reads) without the
// prose (`docs` arrays and metadata.description). The SDK's own encoders read this copy, so apps that bundle the SDK
// do not ship the program's doc comments. The full IDLs stay as they are, exported on their own paths.
import { readFileSync, writeFileSync } from "node:fs";
const strip = (v) => {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "docs").map(([k, x]) => [k, strip(x)]));
  return v;
};
const idl = JSON.parse(readFileSync("src/idl/unwicked.devnet.json", "utf8"));
const lite = strip(idl);
delete lite.metadata?.description;
writeFileSync("src/idl/unwicked.lite.json", JSON.stringify(lite) + "\n");
