/** Eligibility attestation, kept once per device. */
import { useCallback, useSyncExternalStore } from "react";

const KEY = "unwicked.eligibility.v1";
const listeners = new Set<() => void>();

function read(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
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

/** [confirmed-at ISO string or null, setter]. Null on the server and before mount. */
export function useAttestation(): [string | null, (on: boolean) => void] {
  const value = useSyncExternalStore(subscribe, read, () => null);
  const set = useCallback((on: boolean) => {
    try {
      if (on) window.localStorage.setItem(KEY, new Date().toISOString());
      else window.localStorage.removeItem(KEY);
    } catch {
      // storage blocked: the checkbox still gates this session through component state
    }
    for (const l of listeners) l();
  }, []);
  return [value, set];
}
