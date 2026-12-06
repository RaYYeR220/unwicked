/**
 * A vault transaction that finds too many stale series caches is not built (`VaultBusy`), and one whose
 * plan was overtaken (a buy into an empty series between the read and the landing) is refused with
 * `CacheStale`; either way wait a few seconds, read again and try once more.
 */
import { errorNameFromCode, extractCustomErrorCode, isVaultBusy } from "@unwicked/sdk";
import { PRICES_REFRESHING_TEXT } from "./keeper";

export const VAULT_BUSY_TITLE = "Refreshing prices";
/** The same words the demo shows when the keeper answers `PricesRefreshing`. */
export const VAULT_BUSY_TEXT = PRICES_REFRESHING_TEXT;
/** About 15 slots: the keeper updates every series every 10 s. */
export const VAULT_BUSY_RETRY_MS = 6_000;

/** `CacheStale` from the simulation (a `TxError` names it) or from a raw program error. */
export function isCacheStale(e: unknown): boolean {
  if ((e as { errorName?: unknown } | null)?.errorName === "CacheStale") return true;
  const code = extractCustomErrorCode(e);
  return code !== undefined && errorNameFromCode(code) === "CacheStale";
}

/** Worth one more try after a re-read: `VaultBusy` or `CacheStale`. */
export const isRetryableVaultError = (e: unknown): boolean => isVaultBusy(e) || isCacheStale(e);

/**
 * Run `attempt` (read fresh slots, plan, build, send). On `VaultBusy` or `CacheStale` call `onBusy`, wait
 * and run it once more (it re-reads and re-plans); a second failure is thrown to the caller. Any other
 * error passes straight through.
 */
export async function withVaultBusyRetry<T>(
  attempt: () => Promise<T>,
  onBusy: () => void,
  delayMs = VAULT_BUSY_RETRY_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!isRetryableVaultError(e)) throw e;
    onBusy();
    await sleep(delayMs);
    return attempt();
  }
}
