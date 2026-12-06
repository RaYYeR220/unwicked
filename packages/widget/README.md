# @unwicked/widget

The Unwicked protected ticket, for a wallet or perps app to offer inside its own UI. A protected long is a call at a floor, a protected short is a put at a ceiling; the position has no liquidation price, and the most it can lose is the margin plus a fee that is shown before anything is signed.

Two ways in: a React component, or an iframe for hosts that cannot run React. Both run the same quote (`quoteBuy` from `@unwicked/sdk`), the same rules as the Unwicked app, and the same sign path.

## What the ticket enforces

- Leverage caps by series kind: daily series go to the market's cap, weekly and event series stop at 10x.
- Minimum notional: $25 for a new strike, $1 when the strike already exists.
- Max loss = margin + fee, printed to the cent (rounded up). `Liquidation price: none`.
- The wallet signs a ceiling of the quote + 0.5%, and the ticket shows it. Before building the transaction it re-quotes on a fresh mark and refuses if the price now exceeds the ceiling that was shown.
- The US/CA/UK attestation is checked inside the sign path (`openProtected`), not only in the UI, so a caller cannot skip it.

## Install

```sh
pnpm add @unwicked/widget @unwicked/sdk @solana/kit react
```

The package ships TypeScript source for bundlers (Vite, Next.js with `transpilePackages: ["@unwicked/widget", "@unwicked/sdk"]`). It has no Next.js dependency, and it does not draw a wallet button: the host passes its wallet.

## React

```tsx
import { ProtectedTicket, createKeeperSource } from "@unwicked/widget";

const source = createKeeperSource({
  keeperUrl: "https://keeper.example",      // the keeper's HTTP API
  phoenixUrl: "https://perp-api.phoenix.trade",
  chain,                                    // your reads: buyContext, positionMintExists, latestBlockhash, simulate, confirm
});

<ProtectedTicket
  source={source}
  market="SOL"
  side="long"
  defaultLeverage={5}
  wallet={{ wallet, account }}              // Wallet Standard wallet + account, a Wallet Standard wallet, or your own signer
  onQuote={(q) => track(q)}
  onSigned={(signature) => refresh(signature)}
  theme={{ accent: "#5b3df5" }}
/>;
```

| Prop | Meaning |
| --- | --- |
| `source` | `TicketSource`: `load(symbol)`, `mark(symbol)` plus the chain reads. `createKeeperSource` builds one from the keeper API and Phoenix REST; its `mark` option replaces the Phoenix mark (devnet: read the MarkMirror). |
| `market`, `side`, `defaultLeverage`, `defaultMargin` | What the ticket opens on. Leverage falls back to the highest the series offers. |
| `wallet` | A `TicketSigner` (`{ address, signAndSend(bytes) → signature }`), a Wallet Standard wallet (uses `accounts[0]`), or `{ wallet, account, chain? }`. Uses the `solana:signAndSendTransaction` feature. Without one the button reads "Connect a wallet to open". |
| `chain` | Wallet Standard chain id for a Wallet Standard wallet; default `solana:mainnet` (the default is for third-party embeds on mainnet; on devnet pass `solana:devnet`). |
| `currencyLabel` | What the margin is called next to the amount and in error words; default `USDC`. A devnet host passes `test USDC`. |
| `onQuote(q)` | Printed figures each time the quote changes (see `unwicked:quote` below). |
| `onSigned(signature)` | The base58 signature your wallet returned, after the transaction confirmed. |
| `onError({title, message})` | A refusal, a price move, or a cancelled signature. Nothing was sent. |
| `theme` | `ground, ink, accent, accentInk, hairline, radius, fontBody, fontMono`. By default the ticket reads the host's own CSS variables (`--ground`, `--ink`, `--accent`, `--accent-ink`, `--hairline`, `--radius-m`, `--font-body`, `--font-mono`) and falls back to a neutral light palette. |

Styles are scoped to `.uw` and shipped inside the component; there is no stylesheet to import.

## iframe

For a host that cannot run React:

```html
<iframe id="unwicked" title="Protected position"
  src="https://UNWICKED-HOST/widget?market=SOL&side=long&leverage=5&origin=https://your.app"
  width="400" height="760" style="border:0"></iframe>
```

Query parameters: `market` (symbol, default `SOL`), `side` (`long`|`short`), `leverage` (2 to 20), and `origin` (required to talk at all): one or more exact origins, comma separated, that may exchange messages with the frame. Scheme and host and port, no path, no wildcard.

The host side, from `@unwicked/widget/protocol` (no React):

```ts
import { listenToWidget, sendToWidget } from "@unwicked/widget/protocol";

const frame = document.getElementById("unwicked") as HTMLIFrameElement;
const widgetOrigin = "https://UNWICKED-HOST";

const stop = listenToWidget({
  widgetOrigin,
  frame: () => frame.contentWindow,
  onReady: () => sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:connect", address: wallet.address }),
  onQuote: (q) => console.log(q.floor, q.maxLoss, q.fee, q.ceiling, q.series),
  async onSignRequest({ id, tx }) {
    try {
      const signature = await wallet.signAndSendTransaction(base64ToBytes(tx));
      sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:signed", id, signature });
    } catch {
      sendToWidget(frame.contentWindow, widgetOrigin, { type: "unwicked:rejected", id });
    }
  },
});
```

### Message protocol

Every message is a flat JSON object with a `type`. Version 1.

Frame to host:

| `type` | Fields | When |
| --- | --- | --- |
| `unwicked:ready` | `version` | The frame loaded and its allowlist is valid. Reply with `unwicked:connect`. |
| `unwicked:quote` | `market`, `side`, `leverage`, `series` (account address), `floor` (price, decimal string; the ceiling on a short), `maxLoss`, `fee`, `ceiling` (USD, decimal strings with 2 places), `settlesAt` (unix seconds) | Each time the printed quote changes. `maxLoss` = margin + `fee`; `ceiling` is the most the wallet signs for (quote + 0.5%). |
| `unwicked:sign-request` | `id`, `tx` (base64) | The person pressed Open and every check passed. `tx` is one unsigned v0 transaction, simulated clean, with the host address as fee payer. |

Host to frame:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `unwicked:connect` | `address` (base58) | The host's connected wallet. Needed before the frame can build a transaction. |
| `unwicked:disconnect` | | The wallet went away. |
| `unwicked:signed` | `id`, `signature` (base58) | The host's wallet signed and sent the transaction in `sign-request` `id`. The frame shows the signature. |
| `unwicked:rejected` | `id`, `reason?` | The person declined, or signing failed. The frame shows "Cancelled". |

Request ids are random UUIDs. A sign request that gets no answer for two minutes fails with "The host wallet did not answer. Nothing was sent."

## Security notes

- **The frame never holds keys.** It gets the host's public address, builds an unsigned transaction and asks the host to sign it. The host decides, with its own wallet UI.
- **Origin allowlist.** The frame sends only to the origins in `?origin=`, using `postMessage(msg, targetOrigin)` per origin, so the browser drops the message unless the parent really is at that origin. With no valid `origin` it sends nothing and ignores everything, and says so on screen.
- **Inbound checks.** Every message the frame receives must come from `window.parent`, from an allowed origin, and match one of the four host shapes exactly (addresses and signatures must be base58 of a plausible length, `id` a short string). Anything else is dropped without a reply. The host-side `listenToWidget` does the mirror check: exact widget origin, the iframe's own `contentWindow`, and a known shape.
- **Always pass `widgetOrigin` and the frame's window when you send.** `sendToWidget` addresses the widget's origin only; never post with `"*"`.
- **Replies are bound to a request.** `unwicked:signed` must carry the `id` of a pending request; a stray or repeated reply is ignored.
- **Verify what you sign.** The host sees the whole transaction. A host that wants to check it can decode `tx` and look for the Unwicked program and its own address; the frame's own checks (ceiling, re-quote, simulation) are there to stop a mistake, not to replace the host's review.
- **Frame-embedding.** The app answers `/widget` with `Content-Security-Policy: frame-ancestors <the origins in ?origin=>`, or `'none'` when `origin` is missing or invalid, so the allowlist also decides who may embed the frame. Set `WIDGET_FRAME_ANCESTORS` (space or comma separated origins) on the server to narrow it further; it can only remove origins, never add them, and a value with no valid origin means nobody may frame the page.
- **Signatures are verified.** On `unwicked:signed` the frame checks that the signature is the buyer's ed25519 signature over the exact message bytes it sent. Anything else (a random base58 string, a signature over a different transaction or from another key) is refused and nothing is shown as opened, and `onSigned` does not fire. Outside preview the frame also requires the transaction to confirm (a source without `confirm` is refused), and, where the source provides `feePayerOf`, that the confirmed fee payer is the buyer.
- **The host must sign and submit exactly the requested transaction** and return that transaction's signature. A host that changes the transaction, or returns another signature, will fail the check above.
- **Changing wallet.** A second `unwicked:connect` with a different address replaces the address the frame uses for the next request; a request already sent keeps the address it was built for, and its signature is checked against that address. Send `unwicked:disconnect` first if you want the frame to stop offering to sign in between.
- **Eligibility.** The attestation is stored in the frame's `localStorage` under the same key as the app (`unwicked.eligibility.v1`). Where third-party storage is blocked it holds for the session. Hosts remain responsible for their own jurisdiction rules.

## Development

```sh
pnpm --filter @unwicked/widget test        # vitest: quote -> figures -> events, the sign path, the protocol, the bridge
pnpm --filter @unwicked/widget typecheck
pnpm --filter @unwicked/web test:e2e       # includes widget_emits_quote_message and widget_sign_roundtrip_fixture
```

The `/embed` page of the app is a demo host that shows the framed ticket beside a plain perp ticket and the integration snippets.
