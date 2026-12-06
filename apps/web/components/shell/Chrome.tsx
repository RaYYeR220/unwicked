"use client";
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Header, NetworkLine, PreviewBanner } from "./Header";
import s from "./shell.module.css";

/**
 * The app frame. Two routes render bare: the landing (`/`), which brings its own header, main and footer,
 * and the framed widget (`/widget`): no banner, no header, no page padding.
 */
export function Chrome({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (path === "/" || path === "/widget" || path.startsWith("/widget/")) return <>{children}</>;
  return (
    <>
      <PreviewBanner />
      <Header />
      <NetworkLine />
      <main className={s.main} id="main">
        {children}
      </main>
    </>
  );
}
