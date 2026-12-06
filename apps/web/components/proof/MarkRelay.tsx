"use client";
/**
 * Devnet only: the mark relay. The program prices from an on-chain MarkMirror account; a relayer copies Phoenix's mainnet
 * marks into it every few seconds. Per market: the mirrored mark, the mainnet slot it came from, how far it trails
 * Phoenix, and how old it is on devnet (the program refuses sales once it is older than its mark window).
 */
import { mirrorMarkFp, mirrorSymbol } from "@unwicked/sdk";
import { useChain, useConfig, useHealth } from "@/lib/data";
import { fmtPrice, fpToNumber } from "@/lib/format";
import { AddrLink, SectionHead, Skeleton, TxLink, ui } from "@/components/ui";
import s from "./proof.module.css";

/** About how long a slot lasts; only used to say "≈ 2 s" next to a slot count. */
const SLOT_SECS = 0.4;
const slots = (n: number) => n.toLocaleString("en-US");
const slotWord = (n: number) => (n === 1 ? "slot" : "slots");
const approx = (n: number) => (n * SLOT_SECS < 10 ? `≈ ${(n * SLOT_SECS).toFixed(1)} s` : `≈ ${Math.round(n * SLOT_SECS)} s`);

function MarkRelayImpl() {
  const { data: read, error } = useChain(["mark-mirror"], (c) => c.markMirror(), 5_000);
  const { data: health } = useHealth();
  const { data: config } = useConfig();
  const relay = health?.relay ?? undefined;
  const byAsset = new Map((relay?.markets ?? []).map((m) => [m.assetIndex, m]));
  const mirror = read?.mirror;
  const windowSlots = read ? Number(read.markFreshSlots) : undefined;

  return (
    <section aria-labelledby="relay" className={s.section} data-testid="mark-relay">
      <SectionHead
        id="relay"
        title="Mark relay"
        note="Prices are Phoenix's mainnet marks, copied into an on-chain account every few seconds. The program reads that account, so a stale mark stops sales."
      />
      <dl className={s.facts}>
        <div>
          <dt>Mark account</dt>
          <dd>{config?.markMirror ? <AddrLink addr={config.markMirror} full /> : mirror ? <span className={ui.faint}>read from the program</span> : <Skeleton w={20} />}</dd>
        </div>
        <div>
          <dt>Relayer</dt>
          <dd data-testid="relayer">{mirror ? <AddrLink addr={mirror.relayer} full /> : <Skeleton w={20} />}</dd>
        </div>
        <div>
          <dt>Last post</dt>
          <dd>{relay?.lastPost ? <TxLink sig={relay.lastPost.signature} n={8} /> : <span className={ui.faint}>{health ? "none yet" : "—"}</span>}</dd>
        </div>
        <div>
          <dt>Sales stop after</dt>
          <dd className="num" data-testid="mark-window">{windowSlots !== undefined ? `${windowSlots} slots` : <Skeleton w={8} />}</dd>
        </div>
      </dl>
      <p className={ui.faint} data-testid="relay-asof">
        Ages are against the devnet slot at the last read{read ? ` (${slots(Number(read.slot))})` : ""}, refreshed every 5 s. The window is the program's own setting, read from its config.
      </p>
      {error ? (
        <p className={ui.empty} data-testid="mark-relay-error">
          The mark account could not be read: {(error as Error).message}
        </p>
      ) : null}
      <div className={s.tableWrap}>
        <table className={s.table} data-testid="mark-relay-table">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col" className={s.r}>
                Mark on chain
              </th>
              <th scope="col" className={s.r}>
                Mainnet source slot
              </th>
              <th scope="col" className={s.r}>
                Relay lag
              </th>
              <th scope="col" className={s.r}>
                Age on devnet
              </th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {mirror && read
              ? mirror.entries.map((e) => {
                  const symbol = mirrorSymbol(e);
                  const live = byAsset.get(e.assetIndex);
                  const age = Number(read.slot - e.postedSlot);
                  const stale = age > windowSlots!;
                  const lag = live?.mirrorLagSlots !== undefined ? Number(live.mirrorLagSlots) : undefined;
                  return (
                    <tr key={e.assetIndex} data-testid="relay-row" data-symbol={symbol}>
                      <th scope="row">{symbol}</th>
                      <td className={`num ${s.r}`}>{fmtPrice(fpToNumber(mirrorMarkFp(e)), symbol)}</td>
                      <td className={`num ${s.r}`} data-testid="relay-source-slot">
                        {slots(Number(e.sourceSlot))}
                      </td>
                      <td className={`num ${s.r}`} data-testid="relay-lag">
                        {lag !== undefined ? (
                          <>
                            {slots(lag)} {slotWord(lag)}<span className={s.cellNote}>{approx(lag)}</span>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className={`num ${s.r}`} data-testid="relay-age">
                        {slots(age)} {slotWord(age)}<span className={s.cellNote}>{approx(age)}</span>
                      </td>
                      <td>
                        {stale ? "stale, sales stopped" : live?.result === "skipped" ? "kept, waiting" : "fresh"}
                        {live?.reason ? <span className={s.cellNote}>{live.reason}</span> : null}
                      </td>
                    </tr>
                  );
                })
              : !error && (
                  <tr>
                    <td colSpan={6}>
                      <Skeleton w={30} />
                    </td>
                  </tr>
                )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** A mainnet bundle carries none of this (the check is folded at build time). */
export const MarkRelay = process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? () => null : MarkRelayImpl;
