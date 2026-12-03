import { type Address } from "@solana/kit";
import { MAX_LIVE_SERIES, depositTx, withdrawTx } from "@unwicked/sdk";
import { MAX_TX_ACCOUNTS, fitAccountLimit, uniqueAccounts } from "../../lib/fit";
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

async function vaultTxs(n: number) {
  const protocol = await protocolWithLive(n);
  return [
    await depositTx({ user: PREVIEW_OWNER, protocol, usdcAmount: 100_000_000n, minShares: 1n }),
    await withdrawTx({ user: PREVIEW_OWNER, protocol, shares: 1_000_000n, minUsdc: 1n }),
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

test("vault_transactions_fit_the_account_limit_up_to_32_series", async () => {
  for (const n of [30, 31, 32]) {
    for (const ixs of await vaultTxs(n)) {
      expect(uniqueAccounts(fitAccountLimit(ixs).main), `${n} live series`).toBeLessThanOrEqual(MAX_TX_ACCOUNTS);
    }
  }
});
