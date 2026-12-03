"use client";
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Header, PreviewBanner } from "./Header";
import s from "./shell.module.css";

/** The site frame. The framed widget route (`/widget`) renders bare: no banner, no header, no page padding. */
export function Chrome({ children }: { children: ReactNode }) {
  const path = usePathname();
  if (path === "/widget" || path.startsWith("/widget/")) return <>{children}</>;
  return (
    <>
      <PreviewBanner />
      <Header />
      <main className={s.main} id="main">
        {children}
      </main>
    </>
  );
}
