import type { CSSProperties } from "react";
import type { Theme } from "./types";

/**
 * Scoped to `.uw`. Every colour reads an `--uw-*` variable, which defaults to the host app's own token
 * (`--ground`, `--ink`, `--accent` ...) and falls back to a neutral light palette when the host has none.
 */
export const CSS = `
.uw{--uw-ground:var(--ground,#f2f0ea);--uw-ink:var(--ink,#141414);--uw-accent:var(--accent,#1f5c45);--uw-accent-ink:var(--accent-ink,#f2f0ea);
--uw-hairline:var(--hairline,color-mix(in srgb,var(--uw-ink) 12%,transparent));--uw-ink-2:color-mix(in srgb,var(--uw-ink) 72%,var(--uw-ground));
--uw-ink-3:color-mix(in srgb,var(--uw-ink) 60%,var(--uw-ground));--uw-radius:var(--radius-m,2px);
--uw-font:var(--font-body,ui-sans-serif,system-ui,sans-serif);--uw-mono:var(--font-mono,ui-monospace,Menlo,monospace);
box-sizing:border-box;display:grid;gap:12px;padding:16px;background:var(--uw-ground);color:var(--uw-ink);font:14px/1.45 var(--uw-font);border:1px solid var(--uw-hairline);border-radius:var(--uw-radius)}
.uw *,.uw *::before,.uw *::after{box-sizing:border-box}
.uw h2,.uw p,.uw dl,.uw dd,.uw fieldset{margin:0;padding:0}
.uw fieldset{border:0;min-width:0}
.uw-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.uw-head h2{font-size:16px;font-weight:500;letter-spacing:-.02em}
.uw-num{font-family:var(--uw-mono);font-variant-numeric:tabular-nums}
.uw-faint{color:var(--uw-ink-3);font-size:12.5px}
.uw-label{display:block;margin-bottom:6px;color:var(--uw-ink-2);font-size:12px}
.uw-chips{display:flex;flex-wrap:wrap;gap:6px}
.uw-chip{padding:6px 10px;background:transparent;border:1px solid var(--uw-hairline);border-radius:var(--uw-radius);font-size:13px}
.uw-chip[aria-pressed=true]{border-color:var(--uw-ink);background:color-mix(in srgb,var(--uw-ink) 7%,transparent)}
.uw-chip:disabled{opacity:.45}
.uw-field{display:flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid var(--uw-hairline);border-radius:var(--uw-radius)}
.uw-field input{flex:1;min-width:0;border:0;outline:0;background:transparent;font:inherit;font-family:var(--uw-mono)}
.uw-field:focus-within{border-color:var(--uw-ink)}
.uw-rows{display:grid}
.uw-row{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:6px 0;border-top:1px solid var(--uw-hairline)}
.uw-row dd{text-align:right;font-family:var(--uw-mono);font-variant-numeric:tabular-nums}
.uw-row small{display:block;color:var(--uw-ink-3);font-family:var(--uw-font);font-size:11.5px}
.uw-strong{font-weight:600}
.uw-note{color:var(--uw-ink-2);font-size:12.5px}
.uw-check{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;color:var(--uw-ink-2)}
.uw-btn{width:100%;padding:11px 14px;border:1px solid var(--uw-accent);border-radius:var(--uw-radius);background:var(--uw-accent);color:var(--uw-accent-ink);font-weight:500}
.uw-btn:disabled{opacity:.5}
.uw-alert{padding:8px 10px;border:1px dashed var(--uw-ink-3);border-radius:var(--uw-radius);font-size:12.5px}
.uw-alert strong{display:block}
.uw-done{padding:8px 10px;border:1px solid var(--uw-accent);border-radius:var(--uw-radius);font-size:12.5px;word-break:break-all}
.uw :focus-visible{outline:2px solid var(--uw-accent);outline-offset:2px}
.uw .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
`;

const VARS: Record<keyof Theme, string> = {
  ground: "--uw-ground",
  ink: "--uw-ink",
  accent: "--uw-accent",
  accentInk: "--uw-accent-ink",
  hairline: "--uw-hairline",
  radius: "--uw-radius",
  fontBody: "--uw-font",
  fontMono: "--uw-mono",
};

/** Inline custom properties for a `theme` prop; unset keys keep the inherited token. */
export function themeStyle(theme: Theme | undefined): CSSProperties {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(theme ?? {})) if (v && k in VARS) out[VARS[k as keyof Theme]] = v;
  return out as CSSProperties;
}
