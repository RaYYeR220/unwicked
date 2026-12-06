/**
 * The mark every quote is priced on.
 *
 * Mainnet: Phoenix's public REST, the same mark the program reads from the PerpAssetMap.
 * Devnet: the MarkMirror account, because that is the mark the devnet program reads. A relayer copies Phoenix's
 * mainnet marks into it every few seconds, so the figure is Phoenix's, a few slots old, and the ticket prices
 * exactly what the program will. If the mirror is older than the program's mark window, sales refuse
 * (MarkStale), and the age is reported here so the page can say so.
 */
import { mirrorMarkFp, mirrorSymbol } from "@unwicked/sdk";
import { chain } from "./chain";
import { fpToNumber } from "./format";
import { type Mark as RestMark, fetchMark as fetchPhoenixMark } from "./phoenix";

export interface Mark extends RestMark {
  /** Devnet slots since the mirror entry was posted (devnet builds only). */
  ageSlots?: number;
}

/** The program's mark window on devnet (`Config.mark_fresh_slots`, 50 as initialised): older than this and a sale refuses. */
export const MARK_WINDOW_SLOTS = 50;

/** One mirror read answers every symbol asked within this window. */
const SHARE_MS = 1_500;
let memo: { at: number; read: ReturnType<Awaited<ReturnType<typeof chain>>["markMirror"]> } | undefined;

async function mirrorRead() {
  if (!memo || Date.now() - memo.at > SHARE_MS) {
    const c = await chain();
    const read = c.markMirror();
    memo = { at: Date.now(), read };
    read.catch(() => {
      if (memo?.read === read) memo = undefined;
    });
  }
  return memo.read;
}

export async function fetchMark(symbol: string): Promise<Mark> {
  if (process.env.NEXT_PUBLIC_NETWORK === "mainnet") return fetchPhoenixMark(symbol);
  const { mirror, slot } = await mirrorRead();
  const e = mirror.entries.find((x) => mirrorSymbol(x) === symbol);
  if (!e) throw new Error(`The mark mirror holds no ${symbol} mark.`);
  return { price: fpToNumber(mirrorMarkFp(e)), slot: Number(e.sourceSlot), ageSlots: Number(slot - e.postedSlot) };
}

/** True when a devnet mark is older than the program accepts (its sales refuse). */
export const markIsStale = (m: Mark | undefined): boolean => m?.ageSlots !== undefined && m.ageSlots > MARK_WINDOW_SLOTS;
