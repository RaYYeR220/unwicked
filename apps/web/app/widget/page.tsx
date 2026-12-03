import type { Metadata } from "next";
import { WidgetFrame } from "./WidgetFrame";

export const metadata: Metadata = { title: "Protected ticket", robots: { index: false } };

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The ticket as a framed page for hosts that cannot run React. See packages/widget/README.md for the message protocol. */
export default async function WidgetPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const market = (one(sp.market) ?? "SOL").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16) || "SOL";
  const side = one(sp.side) === "short" ? "short" : "long";
  const lev = Number(one(sp.leverage));
  const leverage = Number.isFinite(lev) ? Math.min(20, Math.max(2, lev)) : 5;
  return (
    <>
      <style>{"html,body{background:transparent}body{margin:0}"}</style>
      <WidgetFrame market={market} side={side} leverage={leverage} origins={one(sp.origin) ?? null} />
    </>
  );
}
