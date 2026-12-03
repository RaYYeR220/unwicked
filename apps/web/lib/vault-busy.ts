/** A vault transaction that finds too many stale series caches is not built; wait a few seconds and try once more. */
import { isVaultBusy } from "@unwicked/sdk";

export const VAULT_BUSY_TITLE = "Refreshing prices";
export const VAULT_BUSY_TEXT = "Refreshing prices \u2014 try again in a few seconds";
/** About 15 slots: the keeper updates every series every 10 s. */
export const VAULT_BUSY_RETRY_MS = 6_000;

/**
 * Run `attempt` (read fresh slots, build, send). On `VaultBusy` call `onBusy`, wait and run it once more;
 * a second `VaultBusy` is thrown to the caller. Any other error passes straight through.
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
    if (!isVaultBusy(e)) throw e;
    onBusy();
    await sleep(delayMs);
    return attempt();
  }
}
