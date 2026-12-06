"use client";
/**
 * The landing's root. Sections marked `data-io` rise in as they reach the viewport. Two failsafes make sure nothing
 * stays hidden: 1.6 s after mount `data-shown` is set, and the stylesheet then shows the hero's entrance and every
 * `data-io` section at once; 2.6 s after load each section is also marked `data-io="in"` directly. So the scroll
 * reveal only plays for what the reader reaches in the first seconds.
 * Without a script nothing is hidden for good: the CSS hides `data-io` only under `scripting: enabled` and rises it in by itself after 3 s.
 */
import { type ReactNode, useEffect, useRef } from "react";
import s from "./landing.module.css";

export function RevealRoot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const items = [...root.querySelectorAll<HTMLElement>("[data-io]")];
    const show = (el: Element) => el.setAttribute("data-io", "in");
    const ob = new IntersectionObserver(
      (es) => {
        for (const e of es) {
          if (!e.isIntersecting) continue;
          show(e.target);
          ob.unobserve(e.target);
        }
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    items.forEach((el) => ob.observe(el));

    const shown = window.setTimeout(() => root.setAttribute("data-shown", ""), 1600);
    let all = 0;
    const onLoad = () => {
      all = window.setTimeout(() => items.forEach(show), 2600);
    };
    if (document.readyState === "complete") onLoad();
    else window.addEventListener("load", onLoad, { once: true });

    return () => {
      ob.disconnect();
      window.clearTimeout(shown);
      window.clearTimeout(all);
      window.removeEventListener("load", onLoad);
    };
  }, []);

  return (
    <div ref={ref} className={s.page} data-landing="">
      {children}
    </div>
  );
}
