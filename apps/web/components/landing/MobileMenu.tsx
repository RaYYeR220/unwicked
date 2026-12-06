"use client";
/** The landing's compact menu for narrow screens: the same four links the wide nav shows, one tap away. */
import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import s from "./landing.module.css";

export function MobileMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const close = () => setOpen(false);
  return (
    <div className={s.menuWrap} ref={ref}>
      <button ref={button} type="button" className={s.menuBtn} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((o) => !o)} data-testid="landing-menu-button">
        Menu
      </button>
      {open ? (
        <div className={s.menuPanel} id={id} data-testid="landing-menu">
          <a href="#how" onClick={close}>
            How it works
          </a>
          <a href="#numbers" onClick={close}>
            Numbers
          </a>
          <Link href="/vault" onClick={close}>
            Underwriters
          </Link>
          <Link href="/proof" onClick={close}>
            Verify
          </Link>
        </div>
      ) : null}
    </div>
  );
}
