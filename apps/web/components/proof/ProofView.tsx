"use client";
import { useMemo } from "react";
import { address } from "@solana/kit";
import { ERROR_MESSAGES, ERROR_NAMES, SETTLE_MIN_SAMPLES, UNWICKED_PROGRAM_ID, type UnwickedErrorName, seriesLabel } from "@unwicked/sdk";
import { FIXTURE, VERIFIED_BUILD_HASH } from "@/lib/config";
import { useActivity, useChain, useHealth, useMarkets, useNow, useOracle, useVault } from "@/lib/data";
import { fmtAgo, fmtPrice, fmtUsd, fpToNumber } from "@/lib/format";
import type { KActivity } from "@/lib/keeper";
import { SITE } from "@/lib/site";
import { AddrLink, NotHedged, SectionHead, Skeleton, TxLink, ui } from "@/components/ui";
import { MarkRelay } from "./MarkRelay";
import s from "./proof.module.css";

/** The literal env check, in this module, so a build drops the other network's hedge UI (see lib/site.ts). */
const HEDGED = process.env.NEXT_PUBLIC_NETWORK === "mainnet";

export function ProofView() {
  const { data: vault } = useVault();
  const { data: refusals } = useActivity("refusal", 200);
  // a devnet vault places no hedge orders
  const { data: hedges } = useActivity("hedge", 30, HEDGED);
  const { data: settles } = useActivity("settle", 60);
  const { data: oracle } = useOracle();
  const { data: markets } = useMarkets();
  const { data: health } = useHealth();
  const now = useNow(30_000);

  const symbolOf = useMemo(() => new Map((markets ?? []).map((m) => [m.address, m.symbol])), [markets]);

  const groups = useMemo(() => {
    const counts = new Map<string, number>((vault?.refusals ?? []).map((r) => [r.errorName, r.count]));
    const rows = new Map<string, KActivity[]>();
    for (const r of refusals ?? []) {
      const list = rows.get(r.name) ?? [];
      list.push(r);
      rows.set(r.name, list);
      if (!counts.has(r.name)) counts.set(r.name, 0);
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count: Math.max(count, rows.get(name)?.length ?? 0), rows: rows.get(name) ?? [] }))
      .sort((a, b) => b.count - a.count);
  }, [vault, refusals]);
  const totalRefusals = groups.reduce((a, g) => a + g.count, 0);

  const settledSeries = useMemo(
    () => [...new Set((settles ?? []).map((x) => String(x.data.series ?? x.series ?? "")).filter(Boolean))],
    [settles],
  );
  const { data: seriesAccs } = useChain(settledSeries.length ? ["proof-series", settledSeries.join(",")] : null, (c) =>
    c.seriesAccounts(settledSeries.map((a) => address(a))),
  );

  const settlements = useMemo(() => {
    const by = new Map<string, { settled?: KActivity; samples: KActivity[] }>();
    for (const e of settles ?? []) {
      const key = String(e.data.series ?? e.series ?? "");
      const g = by.get(key) ?? { samples: [] };
      if (e.name === "Settled") g.settled = e;
      else g.samples.push(e);
      by.set(key, g);
    }
    return [...by.entries()].map(([series, g]) => {
      const acc = seriesAccs?.get(series);
      return {
        series,
        symbol: acc ? symbolOf.get(acc.market) : undefined,
        label: acc ? seriesLabel(acc) : undefined,
        ...g,
        samples: g.samples.sort((a, b) => a.slot - b.slot),
      };
    });
  }, [settles, seriesAccs, symbolOf]);

  return (
    <div className={s.page}>
      <header className={s.head}>
        <h1>Proof</h1>
        <p className={ui.muted}>
          Everything the program did and refused, with the transaction behind each line. A refusal moves no funds: the program checks first and
          reverts the whole transaction.
        </p>
      </header>

      <section aria-labelledby="program" className={s.section}>
        <SectionHead id="program" title="Program" />
        <dl className={s.facts}>
          <div>
            <dt>Program id</dt>
            <dd>
              <AddrLink addr={UNWICKED_PROGRAM_ID} full />
            </dd>
          </div>
          <div>
            <dt>Verified build</dt>
            <dd className="num" data-testid="build-hash">
              {VERIFIED_BUILD_HASH || <span className={ui.faint}>published with the deploy</span>}
            </dd>
          </div>
          <div>
            <dt>Cluster</dt>
            <dd data-testid="cluster-fact">
              {SITE.networkLabel}
              {FIXTURE ? <span className={ui.faint}> · preview data, simulated</span> : null}
            </dd>
          </div>
          <div>
            <dt>Keeper</dt>
            <dd>
              {health ? (
                <>
                  {health.jobs.filter((j) => j.enabled).length} jobs running
                  {health.snapshotAgeMs != null ? <span className={ui.faint}> · chain view {Math.round(health.snapshotAgeMs / 1000)} s old</span> : null}
                </>
              ) : (
                <Skeleton w={14} />
              )}
            </dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="refusals" className={s.section}>
        <SectionHead id="refusals" title="Refusals" note={`${totalRefusals} failed transactions, grouped by the program's error`} />
        {!refusals || !vault ? (
          <p className={ui.empty}>
            <Skeleton w={30} />
          </p>
        ) : groups.length === 0 ? (
          <p className={ui.empty}>No refused transactions yet.</p>
        ) : (
          <ol className={s.scoreboard} data-testid="refusal-scoreboard">
            {groups.map((g) => {
              const idx = ERROR_NAMES.indexOf(g.name as UnwickedErrorName);
              return (
                <li key={g.name} className={s.group} data-testid="refusal-group">
                  <div className={s.groupCount}>
                    <span className="num">{g.count}</span>
                  </div>
                  <div className={s.groupBody}>
                    <h3>
                      <span className="num">{g.name}</span>
                      {idx >= 0 ? <span className={ui.faint}> · code {6000 + idx}</span> : null}
                    </h3>
                    <p className={ui.muted}>{ERROR_MESSAGES[g.name as UnwickedErrorName] ?? "Not one of the program's own errors."}</p>
                    <ul className={s.sigs}>
                      {g.rows.slice(0, 5).map((r) => (
                        <li key={r.signature}>
                          <TxLink sig={r.signature} n={8} />
                          <span className={ui.faint}>
                            {typeof r.data.instruction === "string" ? ` ${r.data.instruction}` : ""}
                            {r.blockTime && now ? ` · ${fmtAgo(r.blockTime, now)}` : ""}
                          </span>
                        </li>
                      ))}
                      {g.rows.length > 5 ? <li className={ui.faint}>and {g.rows.length - 5} more</li> : null}
                    </ul>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {HEDGED ? null : <MarkRelay />}

      <div className={s.two}>
        <section aria-labelledby="hedges" className={s.section}>
          <SectionHead id="hedges" title="Hedges" note={HEDGED ? "Phoenix perp orders placed by the vault" : "Not hedged on devnet"} />
          {!HEDGED ? (
            <NotHedged testId="proof-not-hedged" />
          ) : !hedges ? (
            <Skeleton w={20} />
          ) : hedges.length === 0 ? (
            <p className={ui.empty}>No hedge orders yet.</p>
          ) : (
            <ol className={s.list} data-testid="proof-hedges">
              {hedges.slice(0, 12).map((h) => (
                <li key={h.signature}>
                  <span>
                    {symbolOf.get(String(h.data.market)) ?? "?"}{" "}
                    <span className="num">
                      {String(h.data.before)} → {String(h.data.after)}
                    </span>{" "}
                    <span className={ui.faint}>lots</span>
                  </span>
                  <span className={ui.faint}>{h.blockTime && now ? fmtAgo(h.blockTime, now) : ""}</span>
                  <TxLink sig={h.signature} />
                </li>
              ))}
            </ol>
          )}
        </section>

        <section aria-labelledby="settlements" className={s.section}>
          <SectionHead id="settlements" title="Settlements" note="Averaged Phoenix mark, three samples or more" />
          {!settles ? (
            <Skeleton w={20} />
          ) : settlements.length === 0 ? (
            <p className={ui.empty}>No series has settled yet.</p>
          ) : (
            <ol className={s.list} data-testid="proof-settlements">
              {settlements.map((g) => (
                <li key={g.series} className={s.settleRow}>
                  <span>
                    {g.symbol ?? <Skeleton w={4} />} <span className={ui.faint}>{g.label ?? ""}</span>
                    <br />
                    {g.settled && Number(g.settled.data.samples ?? 0) < SETTLE_MIN_SAMPLES ? (
                      // only a series nobody held settles short of three samples: it owes nothing and has no price
                      <span data-testid="settled-empty">no positions — closed without a price</span>
                    ) : g.settled ? (
                      <>
                        settled at <span className="num">{g.symbol ? fmtPrice(fpToNumber(BigInt(String(g.settled.data.settlePrice))), g.symbol) : ""}</span>{" "}
                        from {String(g.settled.data.samples)} samples, paid <span className="num">{fmtUsd(BigInt(String(g.settled.data.totalPayout ?? 0)))}</span>
                      </>
                    ) : (
                      <>sampling, {g.samples.length} of 3</>
                    )}
                  </span>
                  <span className={s.sampleLinks}>
                    {g.samples.map((x, i) => (
                      <TxLink key={x.signature} sig={x.signature} label={`s${i + 1}`} />
                    ))}
                    {g.settled ? <TxLink sig={g.settled.signature} label="final" /> : null}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>

      <section aria-labelledby="oracle" className={s.section}>
        <SectionHead id="oracle" title="Risk oracle" note="Volatility and funding pushed on chain every 15 minutes" />
        <div className={s.tableWrap}>
          <table className={s.table} data-testid="oracle-table">
            <thead>
              <tr>
                <th scope="col">Market</th>
                <th scope="col">Last cycle</th>
                <th scope="col">Volatility from</th>
                <th scope="col" className={s.r}>
                  σ on chain
                </th>
                <th scope="col">Last push</th>
              </tr>
            </thead>
            <tbody>
              {(oracle ?? []).map((o) => (
                <tr key={o.symbol}>
                  <th scope="row">{o.symbol}</th>
                  <td>
                    {o.result === "pushed" ? "pushed" : o.result}
                    {o.reason ? <span className={s.cellNote}>{o.reason}</span> : null}
                  </td>
                  <td>{o.source === "realised+deribit" ? "realised + Deribit implied" : o.source ?? "—"}</td>
                  <td className={`num ${s.r}`}>{o.lastPush ? `${(Number(o.lastPush.sigmaAtmPpm) / 10_000).toFixed(1)}%` : "—"}</td>
                  <td>
                    {o.lastPush?.signature ? <TxLink sig={o.lastPush.signature} /> : "—"}
                    {o.lastPush?.at && now ? <span className={s.cellNote}>{fmtAgo(Math.floor(o.lastPush.at / 1000), now)}</span> : null}
                  </td>
                </tr>
              ))}
              {!oracle ? (
                <tr>
                  <td colSpan={5}>
                    <Skeleton w={30} />
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
