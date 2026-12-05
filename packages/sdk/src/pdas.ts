import { type Address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  EMBER_PROGRAM,
  TOKEN_PROGRAM,
  UNWICKED_PROGRAM_ID,
} from "./constants.js";

const utf8 = new TextEncoder();
const addr = getAddressEncoder();
export type Pda = readonly [Address, number];

function le(value: bigint | number, bytes: number, signed: boolean): Uint8Array {
  const out = new Uint8Array(bytes);
  const view = new DataView(out.buffer);
  const v = BigInt(value);
  if (bytes === 8) signed ? view.setBigInt64(0, v, true) : view.setBigUint64(0, v, true);
  else if (bytes === 2) signed ? view.setInt16(0, Number(v), true) : view.setUint16(0, Number(v), true);
  else out[0] = Number(v);
  return out;
}

/** Market symbol as the 16 zero-padded bytes used in the PDA seed and the account. */
export function symbolBytes(symbol: string | Uint8Array): Uint8Array {
  const raw = typeof symbol === "string" ? utf8.encode(symbol) : symbol;
  if (raw.length > 16) throw new Error(`symbol longer than 16 bytes: ${symbol}`);
  const out = new Uint8Array(16);
  out.set(raw);
  return out;
}

const pda = (seeds: Uint8Array[], programAddress: Address = UNWICKED_PROGRAM_ID): Promise<Pda> =>
  getProgramDerivedAddress({ programAddress, seeds });

export const configPda = () => pda([utf8.encode("config")]);
export const vaultPda = () => pda([utf8.encode("vault")]);
export const vaultUsdcPda = () => pda([utf8.encode("vault-usdc")]);
export const shareMintPda = () => pda([utf8.encode("share-mint")]);
export const hedgerPda = () => pda([utf8.encode("hedger")]);
/** Devnet build: the mark mirror. */
export const markMirrorPda = () => pda([utf8.encode("marks")]);
export const marketPda = (symbol: string | Uint8Array) =>
  pda([utf8.encode("market"), symbolBytes(symbol)]);
export const seriesPda = (market: Address, expiryTs: bigint | number) =>
  pda([utf8.encode("series"), new Uint8Array(addr.encode(market)), le(expiryTs, 8, true)]);
export const positionMintPda = (series: Address, strikeIdx: number, side: 0 | 1) =>
  pda([
    utf8.encode("pos"),
    new Uint8Array(addr.encode(series)),
    le(strikeIdx, 2, true),
    le(side, 1, false),
  ]);

/** Associated token account of `owner` for `mint` under `tokenProgram` (default SPL Token). */
export const associatedTokenPda = (
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM,
) =>
  pda(
    [
      new Uint8Array(addr.encode(owner)),
      new Uint8Array(addr.encode(tokenProgram)),
      new Uint8Array(addr.encode(mint)),
    ],
    ASSOCIATED_TOKEN_PROGRAM,
  );

/** Phoenix trader account of `authority` (pda index 0, subaccount `sub`). */
export const phoenixTraderPda = (phoenixProgram: Address, authority: Address, sub = 0) =>
  pda([utf8.encode("trader"), new Uint8Array(addr.encode(authority)), new Uint8Array([0, sub])], phoenixProgram);

/** Phoenix multi-arena overflow account `index >= 1` of a group (`seed` = "global_trader_index" | "active_trader_buffer"). */
export const phoenixArenaPda = (phoenixProgram: Address, seed: string, index: number) =>
  pda([utf8.encode(seed), le(index, 2, false)], phoenixProgram);

/** Phoenix spline collection of a Phoenix market (the account `hedge` passes next to the orderbook). */
export const phoenixSplinePda = (phoenixProgram: Address, phoenixMarket: Address) =>
  pda([utf8.encode("spline"), new Uint8Array(addr.encode(phoenixMarket))], phoenixProgram);

/** Ember state / vault PDAs: seeds `[phoenix program id, "state" | "vault"]` under the Ember program. */
export const emberStatePda = (phoenixProgram: Address) =>
  pda([new Uint8Array(addr.encode(phoenixProgram)), utf8.encode("state")], EMBER_PROGRAM);
export const emberVaultPda = (phoenixProgram: Address) =>
  pda([new Uint8Array(addr.encode(phoenixProgram)), utf8.encode("vault")], EMBER_PROGRAM);
