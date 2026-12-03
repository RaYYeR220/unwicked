"use client";
/** Transaction results: what happened, the signature with its explorer link, and plain-word errors. */
import { createContext, use, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { FIXTURE } from "@/lib/config";
import { explorerName, txUrl } from "@/lib/explorer";
import { shortAddr } from "@/lib/format";
import s from "./shell.module.css";

export interface Toast {
  kind: "ok" | "error" | "info";
  title: string;
  body?: ReactNode;
  signature?: string;
}

interface Entry extends Toast {
  id: number;
}

const ToastContext = createContext<(t: Toast) => void>(() => {});

export const useToast = () => use(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Entry[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (t: Toast) => {
      const id = ++seq.current;
      setItems((xs) => [...xs.slice(-3), { ...t, id }]);
      setTimeout(() => dismiss(id), t.kind === "error" ? 20_000 : 12_000);
    },
    [dismiss],
  );
  const value = useMemo(() => push, [push]);
  return (
    <ToastContext value={value}>
      {children}
      <ol className={s.toasts} aria-live="polite" aria-label="Notifications">
        {items.map((t) => (
          <li key={t.id} className={`${s.toast} ${t.kind === "error" ? s.toastError : ""}`} data-testid="toast">
            <div className={s.toastHead}>
              <strong>{t.title}</strong>
              <button type="button" className={s.toastClose} onClick={() => dismiss(t.id)} aria-label="Dismiss">
                ×
              </button>
            </div>
            {t.body ? <div className={s.toastBody}>{t.body}</div> : null}
            {t.signature ? (
              <div className={s.toastSig}>
                <span className="num">{shortAddr(t.signature, 8)}</span>
                <a href={txUrl(t.signature)} target="_blank" rel="noreferrer">
                  View on {explorerName}
                </a>
              </div>
            ) : null}
            {FIXTURE && t.signature ? <div className={s.toastPreview}>Preview: nothing was sent to the network.</div> : null}
          </li>
        ))}
      </ol>
    </ToastContext>
  );
}
