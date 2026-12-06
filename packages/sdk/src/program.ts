/**
 * The BPF Loader Upgradeable program accounts, enough to compare a deployed build with a recorded hash.
 * Hashing itself is left to the caller (node:crypto, WebCrypto): this module has no runtime dependency.
 */
import { type Address, getAddressDecoder } from "@solana/kit";

/** Bytes before the executable in a ProgramData account (4 tag + 8 slot + 1 option + 32 authority). */
export const PROGRAM_DATA_HEADER = 45;

const addrDec = getAddressDecoder();

/** The ProgramData address a Program account points at. */
export function programDataAddressOf(programAccountData: Uint8Array): Address {
  if (programAccountData.length < 36) throw new Error("not a BPF Loader Upgradeable program account");
  return addrDec.decode(programAccountData.slice(4, 36));
}

/** `bytes` without its trailing zero padding. */
export function trimTrailingZeros(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
}

/**
 * The executable of a ProgramData account with trailing zero padding stripped: what
 * `solana-verify get-executable-hash` hashes (sha256, lowercase hex).
 */
export function trimExecutable(programData: Uint8Array): Uint8Array {
  if (programData.length < PROGRAM_DATA_HEADER) throw new Error("ProgramData account too short");
  return trimTrailingZeros(programData.subarray(PROGRAM_DATA_HEADER));
}
