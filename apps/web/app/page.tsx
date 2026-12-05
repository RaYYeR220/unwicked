import type { Metadata } from "next";
import { Landing } from "@/components/landing/Landing";

export const metadata: Metadata = {
  title: { absolute: "Unwicked · Leverage that can't be liquidated" },
  description:
    "Leverage that can't be liquidated, on Solana. Your floor and your worst case are printed before you sign; no wick, gap or weekend closes the position early.",
};

export default function Home() {
  return <Landing />;
}
