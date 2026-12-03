/** US/CA/UK eligibility, confirmed once per device (same key as the Unwicked app). */
import { useCallback, useSyncExternalStore } from "react";

const KEY = "unwicked.eligibility.v1";
const listeners = new Set<() => void>();
let session: string | null = null;

function read(): string | null {
  try {
    return window.localStorage.getItem(KEY) ?? session;
  } catch {
    return session;
  }
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => e.key === KEY && cb();
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

/** [confirmed-at ISO string or null, setter]. Null on the server. Blocked storage still gates this session. */
export function useAttestation(): [string | null, (on: boolean) => void] {
  const value = useSyncExternalStore(subscribe, read, () => null);
  const set = useCallback((on: boolean) => {
    session = on ? new Date().toISOString() : null;
    try {
      if (on) window.localStorage.setItem(KEY, session!);
      else window.localStorage.removeItem(KEY);
    } catch {
      // storage blocked (third-party iframe): the session value above carries it
    }
    for (const l of listeners) l();
  }, []);
  return [value, set];
}
