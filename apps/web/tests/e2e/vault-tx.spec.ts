import { type Address } from "@solana/kit";
import { MAX_LIVE_SERIES, depositTx, withdrawTx } from "@unwicked/sdk";
import { MAX_TX_ACCOUNTS, fitAccountLimit, uniqueAccounts } from "../../lib/fit";
import { PREVIEW_OWNER, fakeAddress, protocolOf, world } from "../../lib/fixture/world";
import { expect, test } from "./helpers";

const ZERO = "11111111111111111111111111111111" as Address;

/** The preview protocol with `extra` more live series spread over markets with free slots (up to the keeper's 32). */
async function protocolWith(extra: number) {
  const now = Math.floor(Date.now() / 1000);
  const p = protocolOf(await world(now), now);
  let left = extra;
  const markets = p.markets.map((m) => {
    const live = m.market.liveSeries.filter((a) => a !== ZERO);
    while (left > 0 && live.length < MAX_LIVE_SERIES) {
      live.push(fakeAddress(`extra-series:${left}`));
      left--;
    }
    return { ...m, market: { ...m.market, liveSeries: [...live, ...Array<Address>(MAX_LIVE_SERIES - live.length).fill(ZERO)] } };
  });
  return { ...p, markets };
}

const liveCount = (p: Awaited<ReturnType<typeof protocolWith>>) =>
  p.markets.reduce((a, m) => a + m.market.liveSeries.filter((x) => x !== ZERO).length, 0);

test("vault_transactions_fit_the_account_limit_up_to_32_series", async () => {
  for (const extra of [0, 1, 2]) {
    const protocol = await protocolWith(extra);
    const n = liveCount(protocol);
    const dep = await depositTx({ user: PREVIEW_OWNER, protocol, usdcAmount: 100_000_000n, minShares: 1n });
    const wd = await withdrawTx({ user: PREVIEW_OWNER, protocol, shares: 1_000_000n, minUsdc: 1n });
    for (const ixs of [dep, wd]) {
      const { main } = fitAccountLimit(ixs);
      expect(uniqueAccounts(main), `${n} live series`).toBeLessThanOrEqual(MAX_TX_ACCOUNTS);
    }
    test.info().annotations.push({
      type: "accounts",
      description: `${n} series: deposit ${uniqueAccounts(dep)} -> ${uniqueAccounts(fitAccountLimit(dep).main)}`,
    });
  }
});
