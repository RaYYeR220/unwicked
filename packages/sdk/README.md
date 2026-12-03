# @unwicked/sdk

Quote, size and send protected perps on Unwicked. The quote engine is a BigInt
copy of the on-chain Black-Scholes, so the price you show is the price the
program charges, to the micro-USDC.

```sh
pnpm add @unwicked/sdk
```

Built on `@solana/kit` (the same stack as Phoenix's `@ellipsis-labs/rise`).
`@unwicked/sdk/math` is dependency-free if all you need is the pricing.

## Quote

```ts
import { quoteBuy, decodeMarket, decodeSeries, Side } from "@unwicked/sdk";

const q = quoteBuy({
  config,            // decodeConfig(bytes)
  market,            // decodeMarket(bytes)
  series,            // decodeSeries(bytes)
  mark,              // Phoenix mark, FP (1e12 = $1)
  now: BigInt(Math.floor(Date.now() / 1000)),
  side: Side.Long,
  leverage: 10,      // 2 <= L <= cap (cap is 10x on weekly and event series)
  marginUsdc: 100_000_000n, // $100
});

q.floorPrice;   // the strike you are protected at, FP
q.qty;          // position size, 1e-8 units
q.costUsdc;     // all-in price, exactly what `buy` takes
q.maxLossUsdc;  // what you can lose
q.minMarginUsdc; // below this quoteBuy throws BelowMinNotional (new strikes need $25 notional); pass strict: false to get the quote anyway
```

Longs get the highest grid strike at or under `S(1 - 1/L)`, shorts the lowest at
or over `S(1 + 1/L)`. When a series has used all 16 strike slots, the quote
moves to a used slot within one grid step. `quoteClose` prices a sell-back.

## Build a buy transaction

```ts
import { buyTx, maxCostWithSlippage, toTransactionMessage, positionMintExists } from "@unwicked/sdk";

const instructions = await buyTx({
  buyer: signer,                     // a Kit signer, or just an address
  market: marketAddress,
  series: seriesAddress,
  strikeIdx: q.strikeIdx,
  side: Side.Long,
  qty: q.qty,
  maxCostUsdc: maxCostWithSlippage(q.costUsdc, 50), // 0.5%
  usdcMint: config.usdcMint,
  phoenix: { globalConfig, perpAssetMap },
  positionMintExists: await positionMintExists(rpc, seriesAddress, q.strikeIdx, Side.Long),
});

const message = toTransactionMessage({ instructions, feePayer: signer.address, blockhash });
```

`buyTx` prepends the compute budget and, for a new strike, `init_position_mint`.
`closeTx` does the same for selling back. Pass `quote` to `buyTx` and it refuses a below-minimum quote.

## Vault deposits and withdrawals

`depositTx` / `withdrawTx` prepend `update_series` for every live series and
`refresh_nav`, as the program needs a NAV from the last two slots. That carries
dozens of accounts, so on mainnet send a v0 transaction with an address lookup
table: `lookupTableAddresses(protocol)` gives the contents,
`buildLookupTableIxs` creates the table, `withLookupTable` compresses the
message. `fetchPhoenixContext(rpc)` reads Phoenix's trader-index accounts that
`refresh_nav` needs.

## Hedge, collateral, settlement, redeem, roll

Builders for the rest of the program (all return Kit instructions):

- `hedgeIx(protocol, market)` / `syncHedgeIx`: permissionless. `hedge` passes Phoenix's two trader groups
  (writable) and then every live series of the market in `live_series` order; the program takes one hedge order
  per market per slot (a second one in the same slot is `HedgeBandNotExceeded`).
- `moveCollateralTx({ signer, protocol, amount, toPhoenix, sub })` (keeper or admin) and `sweepCollateralIx`
  (permissionless). A withdrawal from Phoenix may be queued; the vault only counts it as
  `pendingPhoenixWithdrawUsdc` (bookkeeping, NAV already counts it).
- `recordSampleIx({ sampler, market, series, phoenix })`, `finalizeSettlementIx({ market, series })`.
  `settlementState(series, now)` says whether a series is `open`, `settling` (bucket number, seconds into the
  bucket, whether the 5 s accept window is open, whether the bucket is already sampled, window closed, can
  finalize, next bucket time) or `settled`.
- `redeemTx({ holder, series, strikeIdx, side, qty, usdcMint })` and `quoteRedeem({ series, strikeIdx, side, qty })`
  (payout = `floor(qty * intrinsic at settle_price / 1e14)`).
- `rollTx({ owner, usdcMint, phoenix, exit, buy })`: closes (series open, needs `exit.closeQuote`) or redeems
  (series settled) the old position and buys the new one from `buy.quote` in one transaction. An expired,
  unsettled old series is refused.
- Events: `decodeTxEvents(logs)` returns every event the program emitted (Anchor discriminator + Borsh, driven by
  the IDL); `decodeEvent`, `decodeEventLog`, `eventsNamed` for single events. 64-bit and wider integers are `bigint`.

Not verified against a live cluster: Ember state/vault derivation, the compute-unit budgets (1.0M hedge, 1.4M
collateral, 0.4M settlement), and the Phoenix account order for `hedge`/`move_collateral`, which follow the
program's docs and IDL flags.

## Errors

`describeTxError(err)` turns a failed transaction into a plain message;
`errorNameFromCode(6011)` gives `SlippageExceeded`.

## Develop

```sh
pnpm --filter @unwicked/sdk test
```

The math tests replay `programs/unwicked/tests/vectors/*.json` and require an
exact match.
