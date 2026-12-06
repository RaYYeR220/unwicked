# @unwicked/keeper

Off-chain service for Unwicked. It keeps the on-chain risk parameters fresh,
creates series on a calendar, cranks the caches and the vault NAV, indexes the
program's events (and its refusals) for the UI, serves a small HTTP API, and
runs a capped demo signer so a visitor can place a real trade without a wallet.

Built on `@unwicked/sdk` and `@solana/kit`. Node >= 22.13 (uses the built-in
`node:sqlite`, no native build).

## Run

```sh
pnpm install
pnpm --filter @unwicked/sdk build        # the keeper imports the SDK's dist
pnpm --filter @unwicked/keeper test
KEEPER_RPC_URL=https://... KEEPER_KEYPAIR_PATH=~/.config/solana/unwicked/keeper.json \
  pnpm --filter @unwicked/keeper start
```

Keys are files, never in the repo or the environment. `DRY_RUN=1` runs every job
but sends nothing (signatures are fake), which is the way to watch a new deployment.

## Environment

| Variable | Default | Meaning |
| - | - | - |
| `NETWORK` | `mainnet` | `devnet` or `mainnet`: which build of the program this keeper serves (see Devnet mode). |
| `KEEPER_RPC_URL` | mainnet public RPC | Use a paid endpoint: update_series alone is ~1.2 tx/s at 24 series. |
| `KEEPER_WS_URL` | RPC URL with `ws` scheme | Logs subscription for the indexer. |
| `KEEPER_KEYPAIR_PATH` | `~/.config/solana/unwicked/keeper.json` | Config `keeper`: pays fees, creates series, cranks, owns the lookup table. Required. |
| `RISK_AUTHORITY_KEYPAIR_PATH` | `~/.config/solana/unwicked/risk-authority.json` | Config `risk_authority`: signs `set_risk_params`. If missing, the oracle job is off. |
| `DEMO_KEYPAIR_PATH` | `~/.config/solana/unwicked/demo.json` | Funded demo wallet (SOL for fees, USDC for margin). If missing, `/demo/*` answers 503. |
| `PORT` | `8787` | API port. |
| `SQLITE_PATH` | `services/keeper/data/keeper.db` | Events, refusals, demo counters, lookup-table address. `data/` is gitignored. |
| `PHOENIX_API_BASE` | `https://perp-api.phoenix.trade` | Candles, funding, markets, mark price. |
| `PHOENIX_CLUSTER` | `prod` | `beta` selects the beta Phoenix program addresses. |
| `DERIBIT_API_BASE` | `https://www.deribit.com/api/v2` | Public, keyless. |
| `WEB_ORIGIN` / `META_IMAGE_BASE` | `https://unwicked.vercel.app` / `<WEB_ORIGIN>/img` | Web origin used in `/api/meta` links and the image base (static SVGs shipped by the web app). |
| `HTTP_PACE_MS` | `1000` | Spacing between calls to the public APIs. |
| `EVENTS_PATH` | `services/keeper/events.json` | Event calendar. |
| `CORS_ORIGINS` | `*` | Comma-separated origins allowed to call the API. |
| `EXPLORER_CLUSTER` | empty | `devnet` etc. for explorer links; empty = mainnet. |
| `TRUSTED_IP_HEADER` | none | A header your edge sets itself (`Fly-Client-IP`, `CF-Connecting-IP`, `X-Real-IP`): used verbatim as the visitor's address. Preferred. |
| `TRUST_PROXY` / `TRUSTED_PROXY_HOPS` | off / 1 | Without a trusted header: read `X-Forwarded-For` and take the entry `TRUSTED_PROXY_HOPS` from the **right** (proxies append, so the left side is client-controlled). **Behind a proxy with `TRUST_PROXY` off, every visitor shares the proxy's socket address and so one demo bucket (3 trades a day for everyone).** Set `TRUSTED_IP_HEADER` or `TRUST_PROXY=1` there. |
| `LOOKUP_TABLE_ADDRESS` | none | Existing ALT; otherwise the keeper creates one and stores its address. |
| `ORACLE_INTERVAL_MS` / `SCHEDULER_INTERVAL_MS` / `UPDATE_SERIES_INTERVAL_MS` / `REFRESH_NAV_INTERVAL_MS` / `INDEXER_POLL_MS` | 900000 / 60000 / 10000 / 45000 / 30000 | Job cadence. NAV defaults to 45 s because `nav_fresh_slots` is 150 (~60 s). |
| `HEDGE_INTERVAL_MS` / `SYNC_HEDGE_INTERVAL_MS` / `COLLATERAL_INTERVAL_MS` / `SWEEP_INTERVAL_MS` / `SETTLE_INTERVAL_MS` | 20000 / 60000 / 60000 / 300000 / 1000 | Cadence of the hedge, collateral and settlement jobs. |
| `DEMO_ENABLED` | on | `0` turns the demo off. |
| `DEMO_MARGIN_USDC` | `15000000` | Micro-USDC margin per demo trade ($15: at 2x and up that is at least the $25 of notional a new strike needs). Served in `GET /config` as `demoTrade`, so the app's wording follows it. |
| `DEMO_PER_IP_PER_DAY` / `DEMO_GLOBAL_PER_DAY` | 3 / 40 | UTC-day caps, persisted. |
| `DEMO_SLIPPAGE_BPS` | `100` | Slippage ceiling on the demo buy. |
| `DRY_RUN` | off | `1`: no transaction is sent. |

## Devnet mode

`NETWORK=devnet` runs the same keeper against the devnet build of the program (test USDC, marks from the
MarkMirror, no hedge). At start it **refuses to run** unless the chain agrees with the network and the launch
record (`deployments/devnet.json`, or `DEPLOYMENTS_PATH`): the write RPC's genesis hash is devnet's (the URL
never decides), the Phoenix read RPC is mainnet's, the deployed executable hash equals the recorded one, the
Config names this keeper and the recorded test USDC mint, the MarkMirror is owned by the program and its relayer is this keeper
and the recorded relayer, and the faucet key is the test mint's authority. A mainnet keeper checks the same
against `deployments/mainnet.json` and mainnet USDC. After a program upgrade a mainnet keeper refuses to start until the recorded `executableHash` is updated to the new hash.

| Variable | Default | Meaning |
| - | - | - |
| `DEVNET_RPC_URL` / `DEVNET_WS_URL` | `https://api.devnet.solana.com` | Where devnet transactions go. `KEEPER_RPC_URL` is ignored on devnet. |
| `MAINNET_READ_RPC_URL` | `https://api.mainnet-beta.solana.com` | Read-only source of the Phoenix marks. Nothing is ever sent to it. A keyed endpoint is advisable: the public one answers 429. |
| `DEPLOYMENTS_PATH` | `deployments/<network>.json` | Launch record for the startup cross-check. |
| `RELAY_INTERVAL_MS` | `8000` | Relay cadence. |
| `MAINNET_MARK_MAX_AGE_SLOTS` | `150` | A Phoenix mark older than this (mainnet slots) is not posted. |
| `FAUCET_ENABLED` | on (devnet) | `0` turns the faucet off. Needs the faucet key. |
| `FAUCET_KEYPAIR_PATH` | `~/.config/solana/unwicked/faucet.json` | The test USDC mint authority. If missing, `/faucet` answers 503. |
| `FAUCET_USDC_AMOUNT` | `1000000000` | Base units per claim (1,000 test USDC). |
| `FAUCET_SOL_LAMPORTS` / `FAUCET_SOL_BELOW_LAMPORTS` | `20000000` / `10000000` | Top-up (0.02 SOL) sent when the wallet holds less than 0.01 SOL. |
| `FAUCET_PER_WALLET_PER_DAY` / `FAUCET_PER_IP_PER_DAY` / `FAUCET_GLOBAL_PER_DAY` | 1 / 3 / 200 | Rolling 24 h caps, persisted in SQLite. |
| `FAUCET_MIN_KEEPER_LAMPORTS` | `1500000000` | No claim is served while the keeper holds less SOL than this (it pays fees and the top-up). 1.5 SOL: the keeper also pays every relay post and crank, and when it runs dry the marks stop and every sale halts. `/health` shows its balance under `wallets`. |
| `DEMO_REFILL_BELOW_USDC` / `DEMO_REFILL_USDC` | `200000000` / `1000000000` | When the demo wallet holds under $200 of test USDC, the `wallets` job mints it 1,000 more (the faucet key signs the mint, the keeper pays the fee). |
| `WALLETS_INTERVAL_MS` | `60000` | Cadence of the `wallets` job. |

Jobs on devnet: `relay` and `wallets` are added; `hedge`, `sync_hedge`, `move_collateral` and `sweep_collateral` are off
(listed in `/health` with a reason); `oracle`, `scheduler`, `update_series`, `refresh_nav` and `settle` run
unchanged (`settle` reads each sample's mark slot from the mirror entry's devnet posted slot, and never hedges).

`wallets` (every 60 s) reads the keeper's SOL and the demo wallet's test USDC for `/health`, and refills the demo
wallet with 1,000 test USDC once it holds under $200 (a demo trade spends about $15, so 1,000 lasts about 65 trades
and the daily cap is 40). Without the faucet key it only reports.

### Mark relay

Every `RELAY_INTERVAL_MS` the `relay` job reads the Phoenix PerpAssetMap entries of the registered markets from
mainnet (neighbouring entries merge into one `dataSlice` read, plus one `getSlot` for the clock; the map address
comes from Phoenix's GlobalConfig once and is pinned) and posts every entry that advanced in one `post_marks`.
Each entry is checked first because the program reverts the whole call when one is refused: it must still be the
registered market (symbol, market account, tick size, lot decimals; a reassigned map slot is never posted), its
mark at most 150 mainnet slots old, its source slot ahead of the mirror's, within 10% of the mirror's mark when
that was posted in the last 150 devnet slots, and not already written in this devnet slot. A node whose read lags
its own `getSlot`, or that goes backwards, posts nothing. A 429 backs the relay off without further calls: 4 s at first (under one relay
interval, so the next tick reads again), doubling to 30 s while the same RPC keeps answering 429; the program's mark
window is about 20 s, so a longer pause would let every mark lapse. `/health` names the RPC that answered 429. The transaction is simulated; if the program still refuses the batch, entries are tried one
at a time and only the accepted ones are posted. `ParamStepTooLarge` on a same-slot retry means "already posted
this devnet slot" and is not an error. An entry that is left out simply ages on devnet and sales for it halt.

### Faucet

`GET /faucet` returns the amounts and caps; `POST /faucet {"wallet": "<base58>"}` sends 1,000 test USDC to the
wallet's token account (created if missing) and, when the wallet holds under 0.01 devnet SOL, 0.02 SOL, in one
transaction (the keeper pays, the faucet key signs the mint). Success: `200 {wallet, usdc, sol, signature,
explorer, nextClaimAt}` (`usdc` base units with 6 decimals, `sol` lamports). Errors are `{error, message}`:
`400 BadRequest` (bad wallet), `400 ClientIpUnknown`, `429 RateLimited` (`limit`: `wallet` | `ip` | `global`,
`retryAfterSecs`), `502 FaucetFailed`, `502 FaucetPending` (signed and sent but unconfirmed: the claim stays counted until its signature resolves), `503 FaucetDisabled` / `FaucetEmpty`. The client address is resolved as
for the demo signer. A claim is reserved before anything is sent (so parallel requests cannot pass a cap) and given
back when nothing landed. Pending claims (sent, not yet confirmed) are watched in memory: after a restart an unconfirmed claim stays counted until its 24 h window ends, so a claim that did land is never paid twice (fail closed).

## Jobs

Each job is its own loop, never overlaps itself, and a failure is logged and
counted (see `GET /health`), never fatal.

| Job | Every | What it does |
| - | - | - |
| `oracle` | 15 min | Per market: 30 days of hourly Phoenix candles, realised vol = stdev of log returns x sqrt(24*365), blended 50/50 with the Deribit ATM IV for BTC/ETH (`currency=BTC/ETH`) and SOL (`currency=USDC`, `SOL_USDC` instruments; expiry nearest 30 days, at least 7 out; strike nearest spot, call/put average). Skews from the class table, funding from the mean of the last 24 hourly Phoenix funding rows (floored at 0, capped at 500 ppm/h). Clamps sigma to the market bounds and every value to the program's +-25% step, then `set_risk_params`. Skips a market whose params are under an hour old and unchanged within 1%. Also skips (keeping the on-chain params, valid up to 3 h) when BTC/ETH/SOL has no Deribit IV this cycle, or when fewer than 500 hourly candles (~21 days) came back; it never degrades to realised-only for those three. Reasons are visible at `GET /oracle`. Keeps the stored `spread_bps` / `min_fee_bps`. |
| `scheduler` | 60 s | Creates missing series (calendar below) within 4 live per market and 24 total; new series PDAs go into the lookup table straight away. Retires nothing. `create_series` asks for 70k compute units, a lookup-table create or extend (20 addresses) 25k each, `set_risk_params` 30k: each at least 1.3x the units measured in LiteSVM (`KEEPER_CU` in `src/ix.ts`). |
| `update_series` | 10 s (fixed rate) | Every live series with an open position once per pass, so deposits and withdrawals find caches inside the 50-slot mark window. Empty series (no open quantity in any strike slot) are never updated: the program counts them as 0 without their cache, and the first buy into one shows up as a position on the next pass. Compute limit = 30k + 58k per used strike slot (cap 1.4M), cheap series share a tx (<= 4 ix, <= 1M CU), five tx in flight. Each tx is simulated first; a batch the program refuses is retried one series at a time and a series that still fails is skipped (no fee); a failed simulation request (RPC) is retried once, then counted as failed. |
| `refresh_nav` | 45 s (fixed rate) | Makes sure the lookup table holds every live series (extends it if not, then waits a slot), then v0 `refresh_nav`, with `update_series` in front for each series with positions whose cache would be past `cache_fresh_slots` when it lands (`planVaultRefresh`). On `CacheStale` or `VaultBusy` it runs an update pass at once and tries again. |
| `hedge` | 20 s | Per market with an open hedge or a live series holding positions: simulates `hedge` (with `update_series` in front for the market's series with positions whose cache would be too old) and sends it only when the simulation succeeds (the gap is past the band). A gap inside the band (`HedgeBandNotExceeded`) is skipped quietly; any other simulation failure is counted and nothing is sent. A gate allows at most one send per market per 1.5 s (the program takes one order per market per slot). |
| `sync_hedge` | 60 s | `sync_hedge` per market with a recorded hedge, so `refresh_nav` (which trusts `Market.hedge_base_lots`) sees the real Phoenix position after a liquidation. A market recorded flat is skipped (only `hedge` opens a position, and it records its own fill). |
| `move_collateral` | 60 s | Reads the hedger's per-subaccount portfolio value and initial margin from Phoenix REST (`GET /v1/trader/state/{hedger}`) and the vault USDC balance, then `decideCollateral` (pure, tested): usage above 60% tops the subaccount up to 45%, below 30% frees the excess down to 45%; idle vault USDC is kept at or above `pending_payouts` + the intrinsic value of series expiring within 24 h + $20. When both cannot hold, margin wins over the 24 h reserve but never over `pending_payouts` + $20. No withdrawal is requested while `pending_phoenix_withdraw_usdc > 0` (the queued amount is still in Phoenix equity, so usage looks low). Moves under $5 are skipped. Target band, no state: top up only above 60% and only to 45%; free excess only below 30% and only down to 45%; a liquidity withdrawal takes only what keeps the subaccount at or below 45% usage, so a top-up can never be pulled back. A shortfall that cannot be covered that way is logged and shown in the job message in `/health` ("liquidity shortfall: keeper cannot free funds without breaching margin target"). |
| `sweep_collateral` | 5 min | `sweep_collateral` when the hedger's Phoenix-collateral or USDC token account holds a balance (a queued withdrawal Phoenix paid out later). |
| `settle` | 1 s | For every series at or past expiry and not settled: records a sample a fraction of a second into each 20 s bucket (the program accepts only the first 5 s of a bucket, one per bucket, with a strictly newer Phoenix mark slot, so it skips the send while the mark has not advanced and retries inside the window), finalizes at `expiry + 300 s` + 1.5 s with 3+ samples, then reloads the live sets and the lookup table and runs `hedge` for the market. If the window closed with fewer than 3 samples (keeper was down) it samples once per bucket as the keeper until it has 3, then finalizes. An empty series (no open quantity) is never sampled: it is finalized at `expiry` + 1.5 s with zero samples (settle price 0, nothing owed), also while paused. Keeps an expired series' cache warm with `update_series` (never ahead of a sample; never for an empty series). While the protocol is paused it leaves every series with positions alone (`record_sample` is refused then; `redeem` is not) and only finalizes empty ones. Bucket timing uses the cluster clock, estimated from a recent block time. |

Skews (ppm): crypto put 250k / call 150k, equities 200k / 120k, commodities 150k / 100k, fx 80k / 80k.

### Series calendar (UTC)

- **daily**: next 21:00 at least ~1 h out. Equities, commodities and fx skip Saturday/Sunday expiries.
- **weekly**: first Friday 21:00 at least 48 h out (so it never shares an expiry with the daily; series PDAs are market + expiry).
- **weekend**: Mon 15:00 expiry, created from Friday 21:00 (stored as a weekly-kind series, label `WKND-...`, 10x cap, 30 min cutoff).
- **event**: from `events.json` and Phoenix `earningsDatesV2` (NVDA, TSLA) when the event is within 14 days. Expiry = event + 1 h for macro events; earnings expire past the next regular open.
- Creation priority when slots are scarce: daily, weekly, event, weekend.

### events.json

- FOMC Wed 9 Dec 2026 19:00 UTC (statement 14:00 ET, Fed calendar), expiry 20:00 UTC.
- `event_var_ppm` is the event's variance (return squared) in ppm: `total_variance` adds `event_var_ppm * 1e6` to sigma^2*T (both unitless variance), no time scaling. A 2% one-hour move is 400 ppm. Derivation: `pnpm --filter @unwicked/keeper derive-event-var <dataDir>` (the directory with the hourly candle CSVs) takes the hourly candle starting at each of 31 FOMC announcements (2023-2026; crypto from Binance hourly, NVDA/TSLA/SPY from Phoenix hourly where available), r = ln(close/open), mean r^2 minus the asset's ordinary hourly variance (that hour is already inside sigma^2*T). Symbols with no data (QQQ, GOLD, WTIOIL, EURUSD) carry labelled assumptions in the file.
- CPI is **not** in the calendar: bls.gov blocks automated requests (403), so the November-2026 release date is unverified. Add an `events[]` entry when it is confirmed.
- Earnings variance (NVDA 4900, TSLA 6400 ppm) is an assumption; there is too little Phoenix history to derive it.

## Indexer

A `logsSubscribe` on the program plus a signature poll as fallback feed one
`processTransaction`. Successful transactions yield the program's Anchor events
(decoded from the IDL, so new events are picked up when the IDL gains them).
Activity buckets: `Bought`, `Closed` and `Redeemed` are `trade` (what holders do; a redeem takes its qty off
`/positions`), `Hedged` and `HedgeSynced` are `hedge`, `SampleRecorded` and `Settled` are `settle`.
Failed transactions become **refusals**: custom code, error name from the SDK
map (only when the failing program is Unwicked, not a CPI), instruction name,
signer. Stored in SQLite.

## API

JSON, CORS enabled. 64/128-bit integers are strings.

- `GET /health` network, jobs, snapshot age; on devnet also the relay (per market: Phoenix mark age, how many mainnet slots the mirror trails it, the mirror's age in devnet slots, last post, 429 counters and which RPC answered 429), the faucet counters, and `wallets` (the keeper's lamports, the faucet's stop level, the demo wallet's test USDC and its refills)
- `GET /config` program id, cluster, network, lookup table address (null until the keeper has created or been given one), keeper / risk-authority / demo pubkeys, `demoTrade` (`marginUsdc`, `perIpPerDay`, `globalPerDay`; null when the demo is off), live-series cap (24); on devnet also the MarkMirror, relayer, test USDC mint and faucet info
- `GET /faucet`, `POST /faucet {wallet}` devnet only, see Faucet
- `GET /oracle` per market: last result (pushed/skipped/error), sigma source, skip reason, last successful push
- `GET /markets`, `GET /series`, `GET /vault` (with the refusal scoreboard)
- `GET /positions/:owner` net Bought minus Closed and Redeemed from indexed events; the Token-2022 balance on chain is the source of truth
- `GET /activity?type=hedge|refusal|settle|trade&limit=` newest first
- `GET /api/meta/:mint` Token-2022 metadata JSON (name, symbol, description, image, attributes) for a position mint of a live series; name and symbol match the on-chain Token-2022 metadata (`SOL ↑ floor 135.00 · 05 Dec 21:00 UTC`, `UW-SOL`); `image` is a static SVG under `META_IMAGE_BASE` (default `<WEB_ORIGIN>/img`), `external_url` points at `WEB_ORIGIN` (default https://unwicked.vercel.app). The program bakes `https://unwicked.vercel.app/api/meta/<mint>` into the mints; the web app proxies that route to this endpoint
- `POST /demo/try {market, side: "long"|"short", leverage}` buys `DEMO_MARGIN_USDC` ($15) of margin from the demo wallet
- `POST /demo/try-refused {market}` sends a deliberate over-leverage buy (21x, or cap+1) and returns the failed signature and error name

### Demo signer

Quotes with the SDK against the mark the program will read (Phoenix's on mainnet; on devnet the MarkMirror
entry, refused up front when it would leave the mark window before the buy lands), takes the daily series first.
A margin under $25 of notional cannot open a new strike slot, so if the target strike is new the demo uses the
used slot nearest the requested leverage, or answers `NeedsExistingStrike` ("demo needs an existing strike"); the
default $15 clears it at any leverage from 2x. Caps are 3 per IP and 40 overall per UTC day, stored in SQLite
(restart-safe). A try is spent only once its transaction may have landed: a request that fails before sending, or
that the node's preflight simulation refuses, gives its slot back. Refusals come back in plain words:
`503 PricesRefreshing` ("prices are refreshing; try again in a few seconds") for a stale mark, series cache or NAV,
`503 DemoWalletEmpty` when the demo wallet is out of test USDC or SOL, another program refusal by its name and
message; anything else is `500 demo_failed` with a sanitised reason (no RPC URL or key). The refused variant is
sent with `skipPreflight` so the failure lands on chain with a signature, and it counts against the same caps.

### Client address and the per-IP cap

The cap is only as good as the address it keys on. Order of trust: `TRUSTED_IP_HEADER` verbatim
(use this when your host sets one, e.g. Fly's `Fly-Client-IP`); else, with `TRUST_PROXY=1`, the
`X-Forwarded-For` entry `TRUSTED_PROXY_HOPS` (default 1) from the right; else the socket peer. IPv6 is
bucketed by its /64 and IPv4-mapped addresses are unwrapped. If no address can be determined the demo
is refused (400 `ClientIpUnknown`); there is no shared "unknown" bucket. Tradeoffs: a header must be one
your edge overwrites, otherwise it is spoofable; a wrong hop count either buckets everyone behind the
proxy together (too few hops) or reads a client-supplied entry (too many); a /64 bucket can group
unrelated users on one prefix but stops address rotation. `POST /demo/try-refused` shares the same
visitor quota as `/demo/try`.
