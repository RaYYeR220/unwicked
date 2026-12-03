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

## Errors

`describeTxError(err)` turns a failed transaction into a plain message;
`errorNameFromCode(6011)` gives `SlippageExceeded`.

## Develop

```sh
pnpm --filter @unwicked/sdk test
```

The math tests replay `programs/unwicked/tests/vectors/*.json` and require an
exact match.
