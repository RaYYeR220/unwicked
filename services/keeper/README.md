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
| `KEEPER_RPC_URL` | mainnet public RPC | Use a paid endpoint: update_series alone is ~1.6 tx/s at 32 series. |
| `KEEPER_WS_URL` | RPC URL with `ws` scheme | Logs subscription for the indexer. |
| `KEEPER_KEYPAIR_PATH` | `~/.config/solana/unwicked/keeper.json` | Config `keeper`: pays fees, creates series, cranks, owns the lookup table. Required. |
| `RISK_AUTHORITY_KEYPAIR_PATH` | `~/.config/solana/unwicked/risk-authority.json` | Config `risk_authority`: signs `set_risk_params`. If missing, the oracle job is off. |
| `DEMO_KEYPAIR_PATH` | `~/.config/solana/unwicked/demo.json` | Funded demo wallet (SOL for fees, USDC for margin). If missing, `/demo/*` answers 503. |
| `PORT` | `8787` | API port. |
| `SQLITE_PATH` | `services/keeper/data/keeper.db` | Events, refusals, demo counters, lookup-table address. `data/` is gitignored. |
| `PHOENIX_API_BASE` | `https://perp-api.phoenix.trade` | Candles, funding, markets, mark price. |
| `PHOENIX_CLUSTER` | `prod` | `beta` selects the beta Phoenix program addresses. |
| `DERIBIT_API_BASE` | `https://www.deribit.com/api/v2` | Public, keyless. |
| `HTTP_PACE_MS` | `1000` | Spacing between calls to the public APIs. |
| `EVENTS_PATH` | `services/keeper/events.json` | Event calendar. |
| `CORS_ORIGINS` | `*` | Comma-separated origins allowed to call the API. |
| `EXPLORER_CLUSTER` | empty | `devnet` etc. for explorer links; empty = mainnet. |
| `TRUSTED_IP_HEADER` | none | A header your edge sets itself (`Fly-Client-IP`, `CF-Connecting-IP`, `X-Real-IP`): used verbatim as the visitor's address. Preferred. |
| `TRUST_PROXY` / `TRUSTED_PROXY_HOPS` | off / 1 | Without a trusted header: read `X-Forwarded-For` and take the entry `TRUSTED_PROXY_HOPS` from the **right** (proxies append, so the left side is client-controlled). |
| `LOOKUP_TABLE_ADDRESS` | none | Existing ALT; otherwise the keeper creates one and stores its address. |
| `ORACLE_INTERVAL_MS` / `SCHEDULER_INTERVAL_MS` / `UPDATE_SERIES_INTERVAL_MS` / `REFRESH_NAV_INTERVAL_MS` / `INDEXER_POLL_MS` | 900000 / 60000 / 20000 / 45000 / 30000 | Job cadence. NAV defaults to 45 s because `nav_fresh_slots` is 150 (~60 s). |
| `DEMO_ENABLED` | on | `0` turns the demo off. |
| `DEMO_MARGIN_USDC` | `2000000` | Micro-USDC margin per demo trade ($2). |
| `DEMO_PER_IP_PER_DAY` / `DEMO_GLOBAL_PER_DAY` | 3 / 40 | UTC-day caps, persisted. |
| `DEMO_SLIPPAGE_BPS` | `100` | Slippage ceiling on the demo buy. |
| `DRY_RUN` | off | `1`: no transaction is sent. |

## Jobs

Each job is its own loop, never overlaps itself, and a failure is logged and
counted (see `GET /health`), never fatal.

| Job | Every | What it does |
| - | - | - |
| `oracle` | 15 min | Per market: 30 days of hourly Phoenix candles, realised vol = stdev of log returns x sqrt(24*365), blended 50/50 with the Deribit ATM IV for BTC/ETH (`currency=BTC/ETH`) and SOL (`currency=USDC`, `SOL_USDC` instruments; expiry nearest 30 days, at least 7 out; strike nearest spot, call/put average). Skews from the class table, funding from the mean of the last 24 hourly Phoenix funding rows (floored at 0, capped at 500 ppm/h). Clamps sigma to the market bounds and every value to the program's +-25% step, then `set_risk_params`. Skips a market whose params are under an hour old and unchanged within 1%. Also skips (keeping the on-chain params, valid up to 3 h) when BTC/ETH/SOL has no Deribit IV this cycle, or when fewer than 500 hourly candles (~21 days) came back; it never degrades to realised-only for those three. Reasons are visible at `GET /oracle`. Keeps the stored `spread_bps` / `min_fee_bps`. |
| `scheduler` | 60 s | Creates missing series (calendar below) within 4 live per market and 32 total; new series PDAs go into the lookup table straight away. Retires nothing. |
| `update_series` | 20 s | One `update_series` tx per live series (400k CU, four in flight). |
| `refresh_nav` | 45 s | Makes sure the lookup table holds every live series (extends it if not, then waits a slot), then v0 `refresh_nav`. |
| `hedge`, `sync_hedge`, `move_collateral`, `sweep_collateral`, `record_sample`, `finalize_settlement` | n/a | **Disabled.** Their instructions are not in the IDL yet. Call `registerPartBJob(name, run)` from `src/cranks.ts` once the SDK has the builder and the job switches on with its default cadence. `GET /health` shows them with the reason. |

Skews (ppm): crypto put 250k / call 150k, equities 200k / 120k, commodities 150k / 100k, fx 80k / 80k.

### Series calendar (UTC)

- **daily**: next 21:00 at least ~1 h out. Equities, commodities and fx skip Saturday/Sunday expiries.
- **weekly**: first Friday 21:00 at least 48 h out (so it never shares an expiry with the daily; series PDAs are market + expiry).
- **weekend**: Mon 15:00 expiry, created from Friday 21:00 (stored as a weekly-kind series, label `WKND-...`, 10x cap, 30 min cutoff).
- **event**: from `events.json` and Phoenix `earningsDatesV2` (NVDA, TSLA) when the event is within 14 days. Expiry = event + 1 h for macro events; earnings expire past the next regular open.
- Creation priority when slots are scarce: daily, weekly, event, weekend.

### events.json

- FOMC Wed 9 Dec 2026 19:00 UTC (statement 14:00 ET, Fed calendar), expiry 20:00 UTC.
- `event_var_ppm` is the event's variance (return squared) in ppm: `total_variance` adds `event_var_ppm * 1e6` to sigma^2*T (both unitless variance), no time scaling. A 2% one-hour move is 400 ppm. Derivation: `pnpm --filter @unwicked/keeper derive-event-var [dataDir]` takes the hourly candle starting at each of 31 FOMC announcements (2023-2026; crypto from Binance hourly, NVDA/TSLA/SPY from Phoenix hourly where available), r = ln(close/open), mean r^2 minus the asset's ordinary hourly variance (that hour is already inside sigma^2*T). Symbols with no data (QQQ, GOLD, WTIOIL, EURUSD) carry labelled assumptions in the file.
- CPI is **not** in the calendar: bls.gov blocks automated requests (403), so the November-2026 release date is unverified. Add an `events[]` entry when it is confirmed.
- Earnings variance (NVDA 4900, TSLA 6400 ppm) is an assumption; there is too little Phoenix history to derive it.

## Indexer

A `logsSubscribe` on the program plus a signature poll as fallback feed one
`processTransaction`. Successful transactions yield the program's Anchor events
(decoded from the IDL, so new events are picked up when the IDL gains them;
`Bought`/`Closed` are `trade`, `Hedge*` are `hedge`, `Settled*` are `settle`).
Failed transactions become **refusals**: custom code, error name from the SDK
map (only when the failing program is Unwicked, not a CPI), instruction name,
signer. Stored in SQLite.

## API

JSON, CORS enabled. 64/128-bit integers are strings.

- `GET /health` jobs, snapshot age
- `GET /oracle` per market: last result (pushed/skipped/error), sigma source, skip reason, last successful push
- `GET /markets`, `GET /series`, `GET /vault` (with the refusal scoreboard)
- `GET /positions/:owner` net Bought minus Closed from indexed events; the Token-2022 balance on chain is the source of truth
- `GET /activity?type=hedge|refusal|settle|trade&limit=` newest first
- `GET /api/meta/:mint` Token-2022 metadata JSON (name, symbol, description, image, attributes) for a position mint of a live series; image is a placeholder under `META_IMAGE_BASE`
- `POST /demo/try {market, side: "long"|"short", leverage}` buys $2 of margin from the demo wallet
- `POST /demo/try-refused {market}` sends a deliberate over-leverage buy (21x, or cap+1) and returns the failed signature and error name

### Demo signer

Quotes with the SDK against Phoenix's mark, takes the daily series first. A $2 margin
cannot open a new strike slot (the program wants $25 notional), so if the target strike is
new the demo uses the used slot nearest the requested leverage, or answers
`NeedsExistingStrike` ("demo needs an existing strike"). Caps are 3 per IP and 40 overall
per UTC day, stored in SQLite (restart-safe); a request that fails before sending gives its
slot back. The refused variant is sent with `skipPreflight` so the failure lands on chain
with a signature, and it counts against the same caps.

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
