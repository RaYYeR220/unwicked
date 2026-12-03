import { type Address } from "@solana/kit";
import { MAX_LIVE_SERIES, VaultBusyError, allLiveSeries, depositTx, isVaultBusy, withdrawTx } from "@unwicked/sdk";
import { MAX_TX_ACCOUNTS, fitAccountLimit, uniqueAccounts } from "../../lib/fit";
import { isCacheStale, withVaultBusyRetry } from "../../lib/vault-busy";
import { PREVIEW_OWNER, fakeAddress, protocolOf, world } from "../../lib/fixture/world";
import { expect, test } from "./helpers";

const ZERO = "11111111111111111111111111111111" as Address;

/** The preview protocol with exactly `n` live series: trimmed from the last market back, or topped up where slots are free. */
async function protocolWithLive(n: number) {
  const now = Math.floor(Date.now() / 1000);
  const p = protocolOf(await world(now), now);
  const lists = p.markets.map((m) => m.market.liveSeries.filter((a) => a !== ZERO));
  let total = lists.reduce((a, l) => a + l.length, 0);
  for (let i = lists.length - 1; total > n && i >= 0; i--) {
    while (total > n && lists[i]!.length > 0) {
      lists[i]!.pop();
      total--;
    }
  }
  for (let i = 0; total < n && i < lists.length; i++) {
    while (total < n && lists[i]!.length < MAX_LIVE_SERIES) {
      lists[i]!.push(fakeAddress(`extra-series:${i}:${lists[i]!.length}`));
      total++;
    }
  }
  const markets = p.markets.map((m, i) => ({
    ...m,
    market: { ...m.market, liveSeries: [...lists[i]!, ...Array<Address>(MAX_LIVE_SERIES - lists[i]!.length).fill(ZERO)] },
  }));
  return { ...p, markets };
}

const SLOT = 477_000_000n;
/** Every live series cache at the given age (slots) with `used` used strike slots. */
const cachesAt = (protocol: Awaited<ReturnType<typeof protocolWithLive>>, age: bigint, used = 4) => ({
  currentSlot: SLOT,
  caches: allLiveSeries(protocol.markets).map((l) => ({ series: l.series, cacheSlot: SLOT - age, usedSlots: used })),
});

/** Deposit and withdraw with fresh caches: refresh_nav only, the account count is that of the fixed accounts plus every live series. */
async function vaultTxs(n: number) {
  const protocol = await protocolWithLive(n);
  const fresh = cachesAt(protocol, 1n);
  return [
    await depositTx({ user: PREVIEW_OWNER, protocol, usdcAmount: 100_000_000n, minShares: 1n, fresh }),
    await withdrawTx({ user: PREVIEW_OWNER, protocol, shares: 1_000_000n, minUsdc: 1n, fresh }),
  ];
}

/** The live-series cap the program is moving to; vault transactions must keep 4 accounts spare there. */
const SERIES_CAP = 24;
const HEADROOM = 4;

test("vault_transactions_keep_headroom_at_the_series_cap", async () => {
  for (const ixs of await vaultTxs(SERIES_CAP)) {
    const { main } = fitAccountLimit(ixs);
    expect(uniqueAccounts(main), `${SERIES_CAP} live series`).toBeLessThanOrEqual(MAX_TX_ACCOUNTS - HEADROOM);
  }
  test.info().annotations.push({ type: "accounts", description: `${SERIES_CAP} series: deposit ${uniqueAccounts(fitAccountLimit((await vaultTxs(SERIES_CAP))[0]!).main)}` });
});

test("vault_transactions_fit_the_account_limit_beyond_the_cap_up_to_28_series", async () => {
  for (const n of [26, 27, 28]) {
    for (const ixs of await vaultTxs(n)) {
      expect(uniqueAccounts(fitAccountLimit(ixs).main), `${n} live series`).toBeLessThanOrEqual(MAX_TX_ACCOUNTS);
    }
  }
});

test("a vault transaction at the series cap carries update_series only for the stale caches", async () => {
  const protocol = await protocolWithLive(SERIES_CAP);
  const live = allLiveSeries(protocol.markets);
  const fresh = cachesAt(protocol, 1n, 4);
  fresh.caches[3] = { ...fresh.caches[3]!, cacheSlot: SLOT - 80n };
  const ixs = await depositTx({ user: PREVIEW_OWNER, protocol, usdcAmount: 100_000_000n, minShares: 1n, fresh });
  // compute budget, ATA create, 1 update_series, refresh_nav, deposit
  expect(ixs).toHaveLength(5);
  expect(ixs[2]!.accounts![2]!.address).toBe(live[3]!.series);
});

test("a vault transaction is VaultBusy when every cache is stale at the series cap", async () => {
  const protocol = await protocolWithLive(SERIES_CAP);
  const fresh = cachesAt(protocol, 200n, 16);
  await expect(depositTx({ user: PREVIEW_OWNER, protocol, usdcAmount: 1n, minShares: 1n, fresh })).rejects.toBeInstanceOf(VaultBusyError);
  await expect(withdrawTx({ user: PREVIEW_OWNER, protocol, shares: 1n, minUsdc: 1n, fresh })).rejects.toThrow(/VaultBusy: caches refreshing, retry in a few seconds/);
});

test("the vault form retries once on VaultBusy and tells the user", async () => {
  let calls = 0;
  let told = 0;
  const waits: number[] = [];
  const out = await withVaultBusyRetry(
    async () => {
      if (++calls === 1) throw new VaultBusyError(3, "test");
      return "sig";
    },
    () => told++,
    10,
    async (ms) => void waits.push(ms),
  );
  expect([out, calls, told, waits]).toEqual(["sig", 2, 1, [10]]);
  // a second VaultBusy surfaces to the caller, anything else is not retried
  calls = 0;
  const err = await withVaultBusyRetry(async () => { calls++; throw new VaultBusyError(1, "x"); }, () => {}, 0, async () => {}).catch((e) => e);
  expect(isVaultBusy(err)).toBe(true);
  expect(calls).toBe(2);
  calls = 0;
  await expect(withVaultBusyRetry(async () => { calls++; throw new Error("other"); }, () => {}, 0, async () => {})).rejects.toThrow("other");
  expect(calls).toBe(1);
});

test("the vault form re-plans and retries once on CacheStale too", async () => {
  // a buy into an empty series landed between the read and the send: the simulation names CacheStale
  // (lib/tx's TxError carries the program error's name)
  const refused = (name: string) => Object.assign(new Error(`Refused: ${name}`), { errorName: name });
  let calls = 0;
  let told = 0;
  const out = await withVaultBusyRetry(
    async () => {
      if (++calls === 1) throw refused("CacheStale");
      return "sig";
    },
    () => told++,
    0,
    async () => {},
  );
  expect([out, calls, told]).toEqual(["sig", 2, 1]);
  // a raw program error with the code is recognised as well, and a second one surfaces
  expect(isCacheStale(Object.assign(new Error("x"), { context: { code: 6012 } }))).toBe(true);
  expect(isCacheStale(refused("NavStale"))).toBe(false);
  calls = 0;
  const err = await withVaultBusyRetry(async () => { calls++; throw refused("CacheStale"); }, () => {}, 0, async () => {}).catch((e) => e);
  expect([calls, (err as { errorName?: string }).errorName]).toEqual([2, "CacheStale"]);
});
