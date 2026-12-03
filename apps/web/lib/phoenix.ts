/** Phoenix public REST: live mark and hourly candles (the same endpoints the keeper prices from). */
import { PHOENIX_API } from "./config";

export interface Mark {
  price: number;
  slot: number;
}

export async function fetchMark(symbol: string): Promise<Mark> {
  const res = await fetch(`${PHOENIX_API}/v1/market/${encodeURIComponent(symbol)}/mark-price`);
  if (!res.ok) throw new Error(`Phoenix mark for ${symbol}: HTTP ${res.status}`);
  const j = (await res.json()) as { markPrice: { price: number | string; slot: number } };
  return { price: Number(j.markPrice.price), slot: j.markPrice.slot };
}

/** Hourly mark closes for the last `hours` hours, oldest first. */
export async function fetchCloses(symbol: string, hours = 48): Promise<{ time: number; close: number }[]> {
  const end = Date.now();
  const start = end - (hours + 2) * 3_600_000;
  const res = await fetch(
    `${PHOENIX_API}/v1/candles/${encodeURIComponent(symbol)}?timeframe=1h&startTime=${start}&endTime=${end}&limit=${hours + 4}`,
  );
  if (!res.ok) throw new Error(`Phoenix candles for ${symbol}: HTTP ${res.status}`);
  const rows = (await res.json()) as { time: number; markClose?: number; close: number }[];
  return rows.slice(-hours).map((r) => ({ time: r.time, close: Number(r.markClose ?? r.close) }));
}
