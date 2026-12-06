/**
 * The program's two IDLs.
 *
 * `idl/unwicked.json` is the mainnet build (default cargo features) and stays exactly what
 * `anchor build` writes for it. `idl/unwicked.devnet.json` is the devnet build
 * (`anchor build ... -- --features devnet`): the mainnet IDL plus the mark mirror (account
 * `MarkMirror`, instructions `init_mark_mirror` / `set_mark_relayer` / `post_marks`, three events
 * and their types) and error 6026 `HedgingUnavailable`. Every mainnet item appears in it unchanged
 * (pinned by a test), so discriminators, account layouts and event decoders are looked up in the
 * superset; a mainnet client simply never uses the extra items.
 *
 * `idl` here is the devnet IDL without its prose (`idl/unwicked.lite.json`, written by `scripts/strip-idl.mjs`):
 * what the encoders and decoders read, and what an app bundles. The full IDLs are in `idl-full.ts`.
 */
import liteIdl from "./idl/unwicked.lite.json" with { type: "json" };

/** The superset every decoder and encoder reads (no doc strings). */
export const idl = liteIdl;
