/** Phoenix REST helpers and the on-chain trader header. */
import { AccountRole, type AccountMeta, type Address, type Instruction, address, getAddressDecoder } from "@solana/kit";
import { PHOENIX_PROD } from "@unwicked/sdk";
import { parsePhoenixMarkets, type PhoenixMarketInfo } from "./markets.ts";
import { rentExempt } from "./constants.ts";

export interface HttpResult {
  ok: boolean;
  status: number;
  /** Raw body text, kept verbatim for refusals. */
  text: string;
  json?: unknown;
}

export async function httpJson(url: string, init?: RequestInit, timeoutMs = 30_000): Promise<HttpResult> {
  const res = await fetch(url, {
    ...init,
    headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}), ...init?.headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON: keep the text */
  }
  return { ok: res.ok, status: res.status, text, json };
}

/** `GET /v1/view/exchange/markets` (the path the keeper uses); `/v1/markets` 404s today and is tried second. */
export async function fetchPhoenixMarkets(base: string): Promise<PhoenixMarketInfo[]> {
  let last = "";
  for (const path of ["/v1/view/exchange/markets", "/v1/markets"]) {
    const r = await httpJson(base + path);
    if (r.ok && r.json !== undefined) return parsePhoenixMarkets(r.json);
    last = `${path} -> ${r.status} ${r.text.slice(0, 200)}`;
  }
  throw new Error(`Phoenix markets unavailable: ${last}`);
}

export async function fetchMarkUsd(base: string, symbol: string): Promise<number> {
  const r = await httpJson(`${base}/v1/market/${encodeURIComponent(symbol)}/mark-price`);
  const price = (r.json as { markPrice?: { price?: number } } | undefined)?.markPrice?.price;
  if (!r.ok || typeof price !== "number" || !(price > 0)) throw new Error(`mark price for ${symbol}: ${r.status} ${r.text.slice(0, 200)}`);
  return price;
}

// ----------------------------------------------------------- registration

export interface ApiInstruction {
  programId: string;
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: number[];
}
export interface BuildRegisterResponse {
  instructions: ApiInstruction[];
  traderPda: string;
  traderOnboarder: string;
  txFeePayer: string;
  maxPositions: number;
  includeRegisterTrader: boolean;
}

export function isBuildRegisterResponse(j: unknown): j is BuildRegisterResponse {
  const o = j as Partial<BuildRegisterResponse> | undefined;
  return !!o && Array.isArray(o.instructions) && typeof o.traderPda === "string" && typeof o.traderOnboarder === "string";
}

export function toKitInstruction(i: ApiInstruction): Instruction {
  const accounts: AccountMeta[] = i.keys.map((k) => ({
    address: address(k.pubkey),
    role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY,
  }));
  return { programAddress: address(i.programId), accounts, data: Uint8Array.from(i.data) };
}

const KNOWN_PROGRAMS: Record<string, string> = {
  "11111111111111111111111111111111": "System",
  ComputeBudget111111111111111111111111111111: "ComputeBudget",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "AssociatedToken",
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token",
  [PHOENIX_PROD.program]: "Phoenix (Eternal)",
};
export const programName = (id: string) => KNOWN_PROGRAMS[id] ?? "unknown";

const hex = (b: Uint8Array | number[]) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const addrDec = getAddressDecoder();

export interface DecodedIx {
  program: string;
  programName: string;
  discriminatorHex: string;
  dataLen: number;
  /** One line of what a recognised instruction does. */
  summary?: string;
  /** Accounts this single instruction creates, with the data length when known. */
  creates: { account: string; space?: number; lamports?: bigint; note: string }[];
  accounts: { pubkey: string; signer: boolean; writable: boolean }[];
}

/** Decode what is knowable from an API instruction without Phoenix's IDL: system creates, compute budget, and the Phoenix discriminator. */
export function decodeApiInstruction(i: ApiInstruction): DecodedIx {
  const data = Uint8Array.from(i.data);
  const dv = new DataView(data.buffer);
  const name = programName(i.programId);
  const out: DecodedIx = {
    program: i.programId,
    programName: name,
    discriminatorHex: hex(data.slice(0, 8)),
    dataLen: data.length,
    creates: [],
    accounts: i.keys.map((k) => ({ pubkey: k.pubkey, signer: k.isSigner, writable: k.isWritable })),
  };
  if (name === "System" && data.length >= 4) {
    const kind = dv.getUint32(0, true);
    if (kind === 0 && data.length >= 52) {
      const lamports = dv.getBigUint64(4, true);
      const space = Number(dv.getBigUint64(12, true));
      out.summary = `CreateAccount ${i.keys[1]?.pubkey ?? "?"} space=${space} lamports=${lamports} owner=${addrDec.decode(data.slice(20, 52))}`;
      out.creates.push({ account: i.keys[1]?.pubkey ?? "?", space, lamports, note: "System CreateAccount" });
    } else if (kind === 2 && data.length >= 12) out.summary = `Transfer ${dv.getBigUint64(4, true)} lamports`;
  } else if (name === "ComputeBudget") {
    if (data[0] === 2 && data.length >= 5) out.summary = `SetComputeUnitLimit ${dv.getUint32(1, true)}`;
    else if (data[0] === 3 && data.length >= 9) out.summary = `SetComputeUnitPrice ${dv.getBigUint64(1, true)} micro-lamports`;
  } else if (name === "AssociatedToken") {
    const ata = i.keys[1]?.pubkey;
    if (ata) out.creates.push({ account: ata, space: 165, lamports: rentExempt(165), note: "associated token account" });
    out.summary = "Create associated token account";
  }
  return out;
}

/** Size of a Phoenix trader account with room for `maxPositions` positions: 224-byte header, 16-byte map prefix, 40 bytes per entry. */
export const traderAccountSize = (maxPositions: number) => 224 + 16 + 40 * maxPositions;

// ----------------------------------------------------------- trader header

export const TRADER_CAPABILITY = {
  HOT: 1 << 0,
  CAN_PLACE_LIMIT: 1 << 1,
  CAN_PLACE_MARKET: 1 << 2,
  CAN_RISK_INCREASE: 1 << 3,
  CAN_DEPOSIT: 1 << 4,
  CAN_WITHDRAW: 1 << 5,
} as const;
/** What the hedger needs before it can trade and move collateral (Phoenix REQUIRED_TRADER_CAPABILITIES). */
export const REQUIRED_CAPABILITIES = TRADER_CAPABILITY.CAN_PLACE_MARKET | TRADER_CAPABILITY.CAN_DEPOSIT | TRADER_CAPABILITY.CAN_WITHDRAW;

export interface TraderHeader {
  key: Address;
  authority: Address;
  /** i64 quote lots (1e-6 USD) in the header: authoritative for cold traders only. */
  quoteLotCollateral: bigint;
  flags: number;
  maxPositions: number;
  pdaIndex: number;
  subaccountIndex: number;
}

/**
 * Header of a Phoenix trader account (phoenix-rise-accounts 0.12: 224 bytes):
 * 8 discriminant, 16 sequence, 32 key, 32 authority, 8 collateral, u32 flags, ... u32 max_positions at 112,
 * pda index at 154, subaccount index at 155. Returns undefined when the data is too short.
 */
export function parseTraderHeader(data: Uint8Array): TraderHeader | undefined {
  if (data.length < 224) return undefined;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    key: addrDec.decode(data.slice(24, 56)),
    authority: addrDec.decode(data.slice(56, 88)),
    quoteLotCollateral: dv.getBigInt64(88, true),
    flags: dv.getUint32(96, true),
    maxPositions: dv.getUint32(112, true),
    pdaIndex: data[154]!,
    subaccountIndex: data[155]!,
  };
}

export const hasCapabilities = (flags: number, mask = REQUIRED_CAPABILITIES) => (flags & mask) === mask;
export const capabilityNames = (flags: number): string[] =>
  Object.entries(TRADER_CAPABILITY).filter(([, bit]) => (flags & bit) !== 0).map(([n]) => n);
