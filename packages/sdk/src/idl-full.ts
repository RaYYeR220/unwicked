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
 */
import mainnetIdl from "./idl/unwicked.json" with { type: "json" };
import devnetIdl from "./idl/unwicked.devnet.json" with { type: "json" };

/** The full IDLs, doc comments included. Kept apart from `idl.ts` so an app that only builds transactions does not bundle them. */
export { mainnetIdl, devnetIdl };
