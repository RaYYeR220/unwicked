import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { Providers } from "@/components/shell/Providers";
import { Header, PreviewBanner } from "@/components/shell/Header";
import s from "@/components/shell/shell.module.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Unwicked", template: "%s · Unwicked" },
  description:
    "Leverage that can't be liquidated. Perp-like PnL on Phoenix markets with a fixed floor, a max loss you see before you sign, and settlement at the horizon you pick.",
  icons: { icon: "/icon.svg" },
};

export const viewport: Viewport = {
  themeColor: "#f2f0ea",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <Providers>
          <PreviewBanner />
          <Header />
          <main className={s.main} id="main">
            {children}
          </main>
        </Providers>
      </body>
    </html>
  );
}
