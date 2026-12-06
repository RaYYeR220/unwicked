# Launching Unwicked

**Status.** Devnet is live (section "Devnet" below, record `deployments/devnet.json`). Mainnet is ready and not deployed: everything from "What goes where" to "Verify" is the mainnet runbook, `deployments/mainnet.json` still says `pre-launch`, and `pnpm register:hedger` and `pnpm init:mainnet` have only been run as dry runs.

This is the operator runbook. It takes you from an empty deployer wallet to a live vault, ten markets and a running keeper (mainnet; the devnet launch is described under "Devnet"). Every step is a command; the three scripts that touch the chain default to a dry run and send nothing until you add `--send --yes`.

```
fund  ->  register hedger  ->  build  ->  deploy  ->  init  ->  keeper  ->  web  ->  verify
```

## What goes where

| Thing | Value |
| - | - |
| Program ID | `uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG` |
| Program keypair | `~/.config/solana/unwicked/program-unwicked.json` |
| Deployer / admin / upgrade authority | `4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT`, `~/.config/solana/unwicked/deployer.json` |
| Hedger PDA (Phoenix trader authority) | `FifMA3hxCWRdKY1geJkWgEEN1EV54RQXQ9EDQ2JTPe6A` |
| Keeper wallet | `~/.config/solana/unwicked/keeper.json` (you create it) |
| Risk authority | `~/.config/solana/unwicked/risk-authority.json` (you create it) |
| Demo wallet | `~/.config/solana/unwicked/demo.json` (`init:mainnet` creates it) |

Keys stay in `~/.config/solana/unwicked/`. The scripts take paths from flags or env and never print a secret key. Do not paste a keypair anywhere.

Create the two missing keys once, and note their public addresses:

```sh
solana-keygen new --no-bip39-passphrase -o ~/.config/solana/unwicked/keeper.json
solana-keygen new --no-bip39-passphrase -o ~/.config/solana/unwicked/risk-authority.json
export KEEPER_PUBKEY=$(solana-keygen pubkey ~/.config/solana/unwicked/keeper.json)
export RISK_AUTHORITY_PUBKEY=$(solana-keygen pubkey ~/.config/solana/unwicked/risk-authority.json)
```

Install once: `pnpm install`, then `pnpm --filter @unwicked/sdk build` (the scripts and keeper read the SDK's `dist`).

## Funding

Send both to the deployer, `4jT49J3R...vuFgT`. Numbers come from mainnet's `getMinimumBalanceForRentExemption` (5,080 lamports per byte plus the 128-byte header) and the size of `target/deploy/unwicked.so` (877,128 bytes with the size-optimised release profile; the hash goes in `deployments/mainnet.json`). Re-run the arithmetic after a rebuild: `solana rent` reads whatever cluster your CLI points at (devnet by default here), so use `--url https://api.mainnet-beta.solana.com` or ask `pnpm init:mainnet`, which prints its own estimate. The figures below are the read-only RPC call `getMinimumBalanceForRentExemption` on mainnet-beta for 963,045 bytes (program data account: 45-byte header + `--max-len 963000`, the binary plus about 10%), 877,165 bytes (upload buffer: 37-byte header + binary) and 36 bytes (program account):

```sh
curl -s https://api.mainnet-beta.solana.com -H 'content-type: application/json'   -d '{"jsonrpc":"2.0","id":1,"method":"getMinimumBalanceForRentExemption","params":[963045]}'   # 4,892,918,840 lamports
```

**SOL**

| Item | SOL |
| - | - |
| Program data account, `--max-len 963000` (permanent) | 4.893 |
| Upload buffer, same size as the binary (refunded when the deploy finishes) | 4.457 |
| Program account | 0.001 |
| **Conservative peak during `solana program deploy`**: buffer and data account both funded at once (rent only; about 0.01 more for the roughly 900 write transactions, more with a priority fee) | **9.35** |
| Init: Config, Vault, 10 markets, 20 series, token accounts, Phoenix trader accounts, lookup table, demo SOL, fees | 0.21 (0.25 with buffer) |
| **Have in the wallet before you start** (conservative peak + init with buffer + 0.1 for deploy fees) | **about 9.7** |
| Left locked after the deploy refund (program data + program account) | about 4.894 |

Two honest numbers for the peak. If the upgradeable loader funds the data account from the buffer's lamports when it finishes, the real peak is about the locked 4.89 SOL plus fees. If it creates the data account from the payer and only refunds the buffer afterwards, the peak is the 9.35 above. I have not run a deploy to tell which, so fund the conservative figure; whatever the loader does not need comes straight back.

`--max-len 963000` leaves about 10% room for a bigger upgrade. Without it the data account is exactly the binary's size (4.457 SOL, peak 8.91 SOL) and any larger build needs `solana program extend`. Your call; the table above assumes the headroom.

**Keeper wallet.** It pays for every keeper transaction. The estimate below is computed from the job plan (`services/keeper/README.md`) for a realistic launch: 10 markets, about 14 live series, about 5 of them holding positions, spread over 4 markets with a hedge. Each transaction pays 5,000 lamports per signature. The keeper sets no compute-unit price, so its priority fee is 0 (`--priority-fee` applies to `init:mainnet` only). Empty series (no open position) cost nothing between creation and expiry: they are never updated or sampled, and the first buy into one writes its cache itself.

| Job | What it sends | Transactions a day | Signatures a day |
| - | - | - | - |
| `update_series` | every 10 s, series with positions only; 5 series of up to 3 used strike slots pack into 2 transactions (at most 4 per transaction and 1M CU) | 8,640 passes x 2 = 17,280 | 17,280 |
| `refresh_nav` | every 45 s, with `update_series` in front for any series with positions whose cache aged (same transaction, no extra signature) | 1,920 | 1,920 |
| `sync_hedge` | every 60 s, markets with a recorded hedge (4); markets recorded flat are skipped | 5,760 | 5,760 |
| `hedge` | simulated every 20 s (free), sent only past the $25 band; assumed one send per hedged market per 10 min | 576 | 576 |
| `oracle` (`set_risk_params`) | every 15 min, a push when params moved over 1% or are an hour old; assumed 2 pushes an hour per market | 480 | 960 (keeper pays, risk authority signs) |
| `settle` | about 10.4 expiries a day (73 a week); about 4 with positions: 15 samples + finalize; about 6.4 empty: one finalize at the expiry | 70 | 70 |
| `scheduler` (`create_series`) | about 10.4 a day | 11 | 11 |
| lookup table extend | at most one per new series | 11 | 11 |
| `move_collateral`, `sweep_collateral` | only when the margin band or a payout needs it | about 6 | about 6 |
| **Total** | | **about 26,100** | **about 26,600 = 0.133 SOL** |

Not a fee, but also out of the keeper wallet: series rent, 3,322,320 lamports (526 bytes) per `create_series`, about 0.035 SOL a day and never refunded (no instruction closes a settled series); lookup-table growth, 162,560 lamports per address, about 0.002 SOL a day. **About 0.17 SOL a day in all.** The largest line is `update_series`: each series with positions that does not fit a shared transaction adds 8,640 transactions (0.043 SOL) a day, and one with 9 or more used strike slots always goes alone. For comparison, the earlier plan (every live series updated every 10 s, every market synced every 60 s, every expiry sampled) came to about 61,000 transactions, 0.31 SOL a day, on the same launch. Put 3 SOL on the keeper for the first two weeks (2.4 SOL at this rate) and watch `/health`.

**USDC** (mainnet USDC, `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, in the deployer's associated token account)

| Item | USDC |
| - | - |
| Vault seed | 150 |
| of which moved to Phoenix cross margin | 100 |
| of which moved to each isolated subaccount (GOLD, WTIOIL) | 10 + 10 |
| stays in the vault as idle reserve | 30 |
| Demo wallet (a demo trade is $15 of margin plus its fee) | 50 |
| **Total** | **200** |

These are starting amounts for a small vault, not a rule. Pass your own with `--seed-usdc`, `--collateral-usdc`, `--isolated-usdc`, `--demo-usdc`. The script refuses a seed smaller than collateral plus isolated.

## Launch parameters

Ten markets. Phoenix's market address, asset id, tick size and lot size are fetched from Phoenix at run time and cross-checked against the snapshot in `scripts/data/phoenix-launch-markets.json`; any drift stops the run before `add_market`.

| Symbol | Offered max leverage | Strike spacing | Stress gap | Phoenix subaccount | Sigma bounds (start) |
| - | - | - | - | - | - |
| BTC | 20x | 50 bps | 1500 bps | cross | 30-150% (55%) |
| ETH | 20x | 50 | 1500 | cross | 35-180% (70%) |
| SOL | 20x | 50 | 1500 | cross | 45-200% (85%) |
| NVDA | 10x | 50 | 1200 | cross | 25-150% (50%) |
| TSLA | 10x | 50 | 1200 | cross | 30-180% (65%) |
| SPY | 10x | 25 | 800 | cross | 8-60% (18%) |
| QQQ | 10x | 25 | 800 | cross | 10-70% (22%) |
| GOLD | 10x | 25 | 800 | isolated 1 | 10-80% (25%) |
| WTIOIL | 10x | 50 | 1200 | isolated 2 | 15-90% (35%) |
| EURUSD | 20x | 10 | 400 | cross | 3-25% (7%) |

Same on every market: spread 2000 bps of time value, minimum fee 5 bps, hedge slippage band 30 bps. Config: stress cap 3000 bps, freshness windows 50 / 150 / 150 slots, params stale after 10,800 s.

The devnet build uses the same config. There the mark window (50 slots) must stay at or below 150 slots: `post_marks` bounds each move of a mirrored mark to 10% only while the stored mark is less than 150 slots old, so a longer mark window would let sales price off a mark that the next post may replace by any amount.

Launch caps, chosen for a small vault:

- **Max open notional: $5,000 per market.** A ceiling on what can be sold in one market while the vault is small. Raise it with `update_market` as the vault grows.
- **Hedge band: $25.** The hedge trades only when the delta gap is worth at least $25 at the mark.
- **Max hedge step: $1,000 of notional per order**, converted to Phoenix lots at the live mark when the market is added (BTC about 190 lots of 0.0001, SOL about 1,500 lots of 0.01). One order per market per slot, so a full $5,000 hedge takes five orders, a few seconds.

Sigma bounds are launch assumptions, not measurements. The keeper clamps every push to them and moves sigma at most 25% per update; widen them with `update_market` if a market sits on a bound.

## 1. Register the hedger on Phoenix

The vault trades through a Phoenix trader account owned by the hedger PDA. Phoenix builds the registration instructions and co-signs as onboarder; you sign as fee payer. This needs only the deployer and does not depend on the program, so you can do it first.

```sh
pnpm register:hedger                 # dry run: asks Phoenix to build, creates nothing, prints the accounts and rent
pnpm register:hedger --send --yes    # signs with the deployer, Phoenix submits, then confirms the account on chain
```

It creates one account, `HoQZrTxPQprVxwDoH3wcMuWXue5uUc2AjoVAUjMTq3hR` (the hedger's cross account, 128 positions; `--max-positions` takes 32 to 128), about 0.028 SOL. Before signing, `--send` checks Phoenix's reply against a fixed allowlist (exactly two Phoenix instructions, `register_trader` and `set_trader_capabilities_delegated`; the deployer is the only signer and only on the first, paying for the hedger's trader account; the Phoenix onboarder the only other signer; fee payer and `maxPositions` as requested) and simulates the transaction: the deployer may lose no more SOL than the rent and fee and no USDC. Anything else is refused and nothing is signed. It then confirms the account is owned by Phoenix, belongs to the hedger, and carries the place-market, deposit and withdraw capabilities. Pass `--rpc <url>` (or `RPC_URL`) for a paid endpoint.

If Phoenix refuses (geo or policy), the script prints the response body verbatim and exits 2 without creating anything. Keep that text. The alternative is Phoenix's builder onboarding (Flight): it needs a registered builder key and consumes one of the builder's onboarding slots, so ask Phoenix on Discord before relying on it. Do not continue to init without a registered hedger.

## 2. Build

Before building, check the metadata host. The position-token metadata URL is compiled into the program: `METADATA_URI_BASE` in `programs/unwicked/src/constants.rs` defaults to `https://unwicked.vercel.app/api/meta/` (the origin of the live web app). The build-time environment variable `UNWICKED_METADATA_URI_BASE` overrides it (include the scheme and the trailing slash), for example `UNWICKED_METADATA_URI_BASE=https://app.example.com/api/meta/ pnpm build:program`. **If the production web origin is not `unwicked.vercel.app`, set the variable for the production build.** It cannot be changed without an upgrade, and every position mint stores it.

```sh
pnpm build:program        # anchor build --tools-version v1.52 --arch v0
ls -l target/deploy/unwicked.so
solana-verify get-executable-hash target/deploy/unwicked.so
```

The hash of record is the executable hash: sha256 of the program bytes with trailing zero padding removed. `solana-verify get-executable-hash` prints it, and so does the on-chain read (`solana-verify get-program-hash`, and `pnpm verify:onchain`). A plain `sha256sum` of the `.so` is a different number whenever the file ends in zero bytes, and a deployed program data account is padded to `--max-len`, so never compare that one. Without `solana-verify`: `node -e` over the file, strip trailing zero bytes, sha256. For the current build it is `394616601db30a39aba6572e76bd69a8cd4002a5004d21bfe19509a3261f437d` (877,113 bytes once trimmed); recompute after every rebuild. Put it in `deployments/mainnet.json` under `executableHash` before launch.

Build from a clean checkout of the commit you are launching, without the `localnet-debug` feature (it is off by default; do not pass `--features`). Write down the commit and the executable hash.

Verifiable build: `solana-verify build` builds in its own container with its own toolchain. This program needs platform-tools v1.52 with `--arch v0`; use `solana-verify` only if its image can be pinned to that, otherwise the hash will not match your local build and it proves nothing. The hash of record is the executable hash of the binary you deploy. `pnpm verify:onchain` compares `deployments/mainnet.json`'s `executableHash` with the on-chain program (trailing zero padding stripped, the way `solana-verify get-program-hash` does).

**SBPF v0 on mainnet.** The mainnet build is SBPF v0 (platform-tools v1.52, `--arch v0`), which mainnet still accepts: the feature that stops v0, v1 and v2 deployments (`disable_sbpf_v0_v1_v2_deployment`, `B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g`) is pending there. Once it is active, neither a first deploy nor an upgrade of this binary goes through; a deployed v0 program keeps running. Check before deploying with `solana feature status B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g --url https://api.mainnet-beta.solana.com`; if it is active, the mainnet build has to move to v3 like the devnet one (new binary, new hash, the LiteSVM suites rerun on it).

### Devnet build

Devnet has that feature active (since slot 528,768,000), so the devnet build is SBPF v3 with Anchor's defaults, platform-tools v1.57:

```sh
anchor build -- --features devnet        # platform-tools v1.57, --arch v3
ls -l target/deploy/unwicked.so          # 737,024 bytes
solana-verify get-executable-hash target/deploy/unwicked.so
```

Record the executable hash in `deployments/devnet.json` (`af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc`, 737,009 bytes trimmed, for the current source). The devnet LiteSVM suite runs on this binary and refuses any other (`cargo test -p unwicked --features devnet --test devnet`). The two builds need different platform-tools. `cargo-build-sbf` switches them with `--tools-version` where it may create symlinks; where it cannot (Windows without symlink rights), point the `platform-tools` junction under the Solana CLI's `platform-tools-sdk/sbf/dependencies` at `~/.cache/solana/v1.52/platform-tools` for the mainnet and LiteSVM test builds and at `v1.57` for the devnet build, then build. Build the mainnet binary last before a mainnet deploy, so `target/deploy/unwicked.so` is the one you mean.

## 3. Deploy

Use a paid RPC and a priority fee; the public endpoint drops write transactions.

```sh
solana program deploy target/deploy/unwicked.so \
  --url "$RPC_URL" --use-rpc \
  --keypair ~/.config/solana/unwicked/deployer.json \
  --program-id ~/.config/solana/unwicked/program-unwicked.json \
  --upgrade-authority ~/.config/solana/unwicked/deployer.json \
  --max-len 963000 \
  --with-compute-unit-price 20000
```

If it fails part-way, the CLI prints the buffer address. Resume with the same command plus `--buffer <address>`; do not start a second upload. When it finishes:

```sh
solana program show uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG --url "$RPC_URL"
```

The upgrade authority must read `4jT49J3R...vuFgT`: `init_config` only accepts it.

**Upgrade authority policy.** The deployer keeps it through launch and judging, so a bad finding can be fixed with an upgrade. After that, move it off the hot key to a multisig or hardware key:

```sh
solana program set-upgrade-authority uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG \
  --new-upgrade-authority <MULTISIG_OR_COLD_PUBKEY> --keypair ~/.config/solana/unwicked/deployer.json --url "$RPC_URL"
```

Going immutable (`--final`) is irreversible and removes the ability to patch the program; do it only as a deliberate decision once the program has been reviewed. The deployer is also the Config admin, which is a separate role from the upgrade authority.

## 4. Init

Dry run first. It reads the chain, prints what is done, what is left and what is blocked, builds the instructions it can, simulates the next step and writes a record to `scripts/out/` (gitignored).

```sh
export RPC_URL=<paid endpoint>
pnpm init:mainnet --seed-usdc 150 --collateral-usdc 100 --isolated-usdc 10 --demo-sol 0.05 --demo-usdc 50
```

Send, once the plan reads as you expect:

```sh
pnpm init:mainnet --send --yes --seed-usdc 150 --collateral-usdc 100 --isolated-usdc 10 --demo-sol 0.05 --demo-usdc 50
```

What it does, in order, each step skipped if the chain already shows it done:

1. `init_config` with the deployer as admin, `KEEPER_PUBKEY` as keeper and `RISK_AUTHORITY_PUBKEY` as risk authority. Both are permanent (no instruction rotates them), so the script refuses unless `KEEPER_KEYPAIR_PATH` and `RISK_AUTHORITY_KEYPAIR_PATH` both exist, their public keys equal the two pubkeys you gave, the keeper, the risk authority and the deployer are three different keys, and both are ordinary on-curve wallets.
2. `init_vault`: vault, vault USDC account and the Token-2022 share mint. This also stores the hedger bump, so `init_hedger` has nothing left to do and is reported as done.
3. Seed deposit from the deployer.
4. `move_collateral` of the cross amount to Phoenix.
5. `add_market` for each of the ten markets. Before each one the script reads Phoenix's on-chain PerpAssetMap, finds the market's slot, and refuses unless the entry's market account, symbol, tick size, lot decimals and asset id all match what it is about to register (market identity is immutable). The slot, not Phoenix's REST `assetId`, is what the program stores as `asset_index`; the two differ for GOLD (slot 20, id 65556) and EURUSD (slot 105, id 65641).
6. `move_collateral` to isolated subaccounts 1 (GOLD) and 2 (WTIOIL), which creates them.
7. The first `set_risk_params` per market, computed with the keeper's own oracle code (30 days of hourly Phoenix candles, Deribit IV for BTC, ETH and SOL). If an input is missing the market keeps its starting params and the keeper takes over on its first cycle.
8. The first daily and the first weekly series per market.
9. The address lookup table, owned by the keeper wallet so the keeper can extend it, filled with every address `refresh_nav` needs.
10. The demo wallet: creates `demo.json` if absent (mode 600), then funds its SOL and USDC.

The seed deposit runs before the markets so the first deposit is trivial: with no market registered, its `refresh_nav` has nothing to price. The order is otherwise harmless, since `refresh_nav` counts a not-yet-created isolated subaccount trader as zero. The seed deposit asks for at least 99% of the shares it should mint, and counts as done once the deployer holds shares.

Every init transaction carries a priority fee (`--priority-fee`, micro-lamports per compute unit, default 5000, `0` for none).

It refuses to send while any step is blocked (missing flag, hedger not registered, program not deployed, Phoenix identity mismatch) or the wallet is short. A failed step stops the run; fix the cause and re-run the same command. The state checks are exact except one: whether the cross collateral already moved is judged from the Phoenix trader header and the vault's USDC balance. Do not re-run `init:mainnet --send` after the keeper has started trading unless you pass `--only` for a single step.

The record `scripts/out/deploy-<timestamp>.json` holds every address, every signature and an explorer link per transaction. `scripts/out/latest.json` remembers the lookup table address. On `--send` the script also updates the tracked `deployments/mainnet.json` (executable hash, program id, config keys, lookup table, init signatures): commit it. Add the deploy, `register:hedger` and smoke-trade signatures to it by hand. RPC URLs are never written: only the host is printed or recorded.

## 5. Keeper

On the always-on host:

```sh
pnpm install && pnpm --filter @unwicked/sdk build
export KEEPER_RPC_URL=<paid endpoint>
export KEEPER_KEYPAIR_PATH=~/.config/solana/unwicked/keeper.json
export RISK_AUTHORITY_KEYPAIR_PATH=~/.config/solana/unwicked/risk-authority.json
export DEMO_KEYPAIR_PATH=~/.config/solana/unwicked/demo.json
export LOOKUP_TABLE_ADDRESS=<from the deploy record>
export CORS_ORIGINS=<production web origin>
export TRUSTED_IP_HEADER=<your edge's client-IP header>     # or TRUST_PROXY=1; see services/keeper/README.md
DRY_RUN=1 pnpm --filter @unwicked/keeper start                # watch one full cycle: nothing is sent
pnpm --filter @unwicked/keeper start
```

Check `GET /health` (every job green) and `GET /oracle` (a push or a clear skip reason per market). The full environment list is in `services/keeper/README.md`.

## 6. Web

Point the web app at the cluster and the keeper API: the program ID above, the RPC endpoint, the keeper's public API URL and the lookup table address from the deploy record. The web origin must be the same one compiled into `METADATA_URI_BASE` (default or `UNWICKED_METADATA_URI_BASE`), because position tokens link to `<origin>/api/meta/<mint>`.

## 7. Verify

Read-only; works against any cluster. It prints PASS, FAIL or SKIP per line and exits non-zero on any FAIL. It reads the launch facts from the tracked `deployments/mainnet.json` (executable hash, keeper, risk authority, lookup table, init and smoke signatures); flags override it. A missing hash, key, lookup table or signature list is a FAIL, not a skip.

```sh
pnpm verify:onchain --rpc "$RPC_URL"
```

It checks the program account, its upgrade authority and executable hash; Config (admin, keeper, risk authority, paused false, defaults, ten markets); each market's parameters against the launch table, its `asset_index` against the market's slot in Phoenix's PerpAssetMap, and its identity against Phoenix's live list; risk params fresh; the vault, share mint and seed; the hedger's Phoenix trader account (owned by Phoenix, authority, capabilities); the isolated subaccounts; the recorded lookup table; at least one live open series per market; and that every recorded signature exists and succeeded. Run it again after the keeper has been up a few minutes: params and series keep rolling.

Before deploy, `pnpm verify:onchain --expect-undeployed` passes if the program is absent (and says so), and fails if it is already there.

## Devnet

Phoenix perps run on mainnet only and devnet refuses SBPF v0 deployments, so devnet runs the `devnet` build (SBPF v3, see "Devnet build" above): marks come from a `MarkMirror` account the keeper writes from Phoenix's mainnet PerpAssetMap, test USDC replaces USDC, and the vault is not hedged. Same program ID, same ten markets, same series schedule; leverage caps, stress gaps and sigma bounds as in the launch table. Devnet sizing: vault seed 100,000 test USDC, max open notional $50,000 per market, demo wallet 1,000 test USDC.

How it was launched (the deploy used `--max-len 900000`, as in the live program's data account). All steps default to a dry run and `--send --yes` sends, devnet only; the script checks the devnet genesis hash and that the Phoenix source RPC is mainnet and read-only:

```sh
anchor build -- --features devnet                              # SBPF v3, platform-tools v1.57
solana program deploy target/deploy/unwicked.so --url https://api.devnet.solana.com --use-rpc \
  --keypair ~/.config/solana/unwicked/deployer.json \
  --program-id ~/.config/solana/unwicked/program-unwicked.json \
  --upgrade-authority ~/.config/solana/unwicked/deployer.json --max-len 900000
pnpm init:devnet                                               # dry run
pnpm init:devnet --send --yes                                  # mint, config, vault, mirror, first marks, seed, ten markets, series, lookup table, demo wallet
DEVNET_RPC_URL=https://api.devnet.solana.com pnpm verify:devnet
```

`init:devnet` creates `faucet.json` (the test USDC mint authority, held by the keeper), `keeper.json`, `risk-authority.json` and `demo.json` under `~/.config/solana/unwicked/` when missing and never prints a key. The keeper is also the mark relayer. The executable hash of the devnet build (`af35f04055abe318fd2661abf8fe29b039c3efcc87cb6b5d6ea59876b52e6ffc`) must be in `deployments/devnet.json` before a send, and equal to the deployed program's. The record holds the deploy signature, the 52 init signatures (with the seed deposit and the demo wallet's funding named as `signatures.seedDeposit` and `signatures.demoFund`), the mirror, the test mint and the lookup table; `pnpm verify:devnet` checks all of it and proves the launch amounts from those two transactions, so a vault and a demo wallet that trades have moved still pass (158 PASS, 0 FAIL on 6 Dec 2026; the live balances print as INFO).

Keeper on devnet:

```sh
export NETWORK=devnet
export DEVNET_RPC_URL=<devnet endpoint>
export MAINNET_READ_RPC_URL=<mainnet endpoint>      # read-only, the Phoenix marks
export KEEPER_KEYPAIR_PATH=~/.config/solana/unwicked/keeper.json
export RISK_AUTHORITY_KEYPAIR_PATH=~/.config/solana/unwicked/risk-authority.json
export DEMO_KEYPAIR_PATH=~/.config/solana/unwicked/demo.json
export FAUCET_KEYPAIR_PATH=~/.config/solana/unwicked/faucet.json
export LOOKUP_TABLE_ADDRESS=EebCUHwXkT8rpc3nTqfrhNU9npNygbzivA8cfHEuveCw
pnpm --filter @unwicked/keeper start
```

At start the keeper cross-checks the chain against `deployments/devnet.json` and refuses to run on a mismatch (genesis hash, program hash, config keys, mirror owner and relayer, faucet authority). Live: https://136-115-247-9.sslip.io (`/health`, `/config`, `/faucet`, `/oracle`). Web app: https://unwicked.vercel.app, built with `NEXT_PUBLIC_NETWORK=devnet`.

Operational notes:

- **Marks.** `post_marks` is relayer-only, needs the Phoenix source slot to advance, moves a mark at most 10% per post while the stored one is under 150 devnet slots old, and takes one post per market per slot. The relay (every 8 s) skips any Phoenix mark older than 150 mainnet slots; a skipped market goes stale on devnet and its sales halt, which is the intended fail-closed behaviour.
- **RPC.** The public devnet and mainnet endpoints rate-limit a full keeper (`update_series` alone is more than one transaction a second, the relay reads mainnet every 8 s). Use a keyed endpoint for both; the relay backs off on a 429 (4 s at first, at most 30 s) but sales halt while marks age past the 50-slot window.
- **Faucet.** The keeper tracks its pending claims in memory and the caps in SQLite. After a restart a claim whose transaction was sent but not yet confirmed stays counted until its 24 h window ends (fail closed: the wallet may have to wait). No claim is served while the keeper holds under 1.5 SOL: the keeper also pays every relay post, and a keeper out of SOL stops the marks and with them every sale. `/health` shows the keeper's balance and the demo wallet's under `wallets`; the keeper refills the demo wallet with 1,000 test USDC whenever it falls under 200.
- **Hedging.** Off on devnet. The keeper lists the hedge, sync_hedge, move_collateral and sweep_collateral jobs as disabled in `/health`; on-chain the same instructions fail with `HedgingUnavailable` (6026).
- **Mainnet keeper.** It reads `deployments/mainnet.json` at start and checks the deployed executable hash against its `executableHash`. After a program upgrade it refuses to start until that field is updated to the new hash: record the new hash, commit it, then restart.
- **Upgrade authority.** On devnet it is the deployer key `4jT49J3RBwYCAQCCaLPDLZGW7xt21CiaY83giuvfuFgT`, not revoked.

## Not scripted

- The mainnet smoke trade (one $15 buy on SOL from the demo wallet, which opens a new strike from 2x, then `update_series`, `hedge`, check the Phoenix position, close). Do it from the web app or the SDK, and add the signatures to your launch notes.
- Pausing (`set_paused`) and `update_market` are program instructions with no CLI wrapper here.
- Rotating the keeper or risk authority, which the program does not expose after `init_config`.
