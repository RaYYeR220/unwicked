import type { Metadata, Viewport } from "next";
import { Archivo } from "next/font/google";
import { GeistMono } from "geist/font/mono";
import { Providers } from "@/components/shell/Providers";
import { Chrome } from "@/components/shell/Chrome";
import "./globals.css";

// self-hosted by next/font at build time: no font request leaves the site at runtime
const archivo = Archivo({ subsets: ["latin"], axes: ["wdth"], display: "swap", variable: "--font-archivo" });

export const metadata: Metadata = {
  title: { default: "Unwicked", template: "%s · Unwicked" },
  description:
    "Leverage that can't be liquidated. Perp-like PnL on Phoenix markets with a fixed floor, a max loss you see before you sign, and settlement at the horizon you pick.",
  icons: { icon: "/icon.svg" },
};

export const viewport: Viewport = {
  themeColor: "#0a0d0c",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${GeistMono.variable}`} data-scroll-behavior="smooth">
      <body>
        <Providers>
          <Chrome>{children}</Chrome>
        </Providers>
      </body>
    </html>
  );
}
