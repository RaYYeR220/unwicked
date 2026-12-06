"use client";
import { useMemo, useState } from "react";
import { type Address, address } from "@solana/kit";
import { useSelectedWalletAccount } from "@solana/react";
import { depositShares, depositTx, withdrawTx, withdrawUsdc } from "@unwicked/sdk";
import { useSWRConfig } from "swr";
import { chain } from "@/lib/chain";
import { VAULT_SLIPPAGE_BPS } from "@/lib/config";
import { useActivity, useChain, useMarkets, useMarks, useNow, useSeriesList, useVault } from "@/lib/data";
import { fmtAgo, fmtPrice, fmtUnits, fmtUsd, fmtUsdCompact, fpToNumber, parseUnits, parseUsd } from "@/lib/format";
import type { KActivity } from "@/lib/keeper";
import { fitAccountLimit } from "@/lib/fit";
import { SITE } from "@/lib/site";
import { TxError, explainError, sendInstructions } from "@/lib/tx";
import { VAULT_BUSY_TEXT, VAULT_BUSY_TITLE, withVaultBusyRetry } from "@/lib/vault-busy";
import { useSender } from "@/lib/wallet/WalletProvider";
import { NotHedged, SectionHead, Skeleton, TxLink, ui } from "@/components/ui";
import { FaucetPanel } from "@/components/faucet/FaucetPanel";
import { useToast } from "@/components/shell/Toasts";
import s from "./vault.module.css";

const BPS = 10_000n;
/** The literal env check, in this module, so a build drops the other network's hedge UI (see lib/site.ts). */
const HEDGED = process.env.NEXT_PUBLIC_NETWORK === "mainnet";

export function VaultView() {
  const { data: vault, error: vErr } = useVault();
  const { data: markets } = useMarkets();
  const { data: seriesList } = useSeriesList();
  // a devnet vault places no hedge orders, so there is nothing to read
  const { data: hedges } = useActivity("hedge", 60, HEDGED);
  const [account] = useSelectedWalletAccount();
  const owner = account?.address as Address | undefined;
  const shareMint = vault?.shareMint;
  const { data: holder } = useChain(shareMint ? ["vault-holder", shareMint, owner ?? ""] : null, (c) => c.vaultHolder(address(shareMint!), owner), 20_000);
  const marketAddrs = useMemo(() => (markets ?? []).map((m) => m.address), [markets]);
  const { data: marketAccs } = useChain(marketAddrs.length ? ["market-accounts", marketAddrs.join(",")] : null, (c) => c.marketAccounts(marketAddrs.map((a) => address(a))), 300_000);
  const symbols = useMemo(() => (markets ?? []).map((m) => m.symbol), [markets]);
  const { data: marks } = useMarks(symbols, 15_000);

  const nav = vault ? BigInt(vault.navUsdc) : undefined;
  const supply = holder?.shareSupply;
  const dp = holder?.shareDecimals ?? 6;
  const insolvent = nav === 0n;
  const perShare = nav !== undefined && supply ? Number(nav) / Number(supply) : undefined;
  const stress = vault ? BigInt(vault.stressLossUsdc) : undefined;
  const stressCap = nav !== undefined ? (nav * 3_000n) / BPS : undefined;

  const exposure = useMemo(() => {
    if (!markets || !seriesList) return [];
    const lastHedge = new Map<string, KActivity>();
    for (const h of hedges ?? []) {
      const m = String(h.data.market ?? "");
      if (!lastHedge.has(m)) lastHedge.set(m, h);
    }
    return markets.map((m) => {
      const ss = seriesList.filter((x) => x.market === m.address);
      const delta = ss.reduce((a, x) => a + BigInt(x.netDeltaFp), 0n);
      const liability = ss.reduce((a, x) => a + BigInt(x.liabilityUsdc), 0n);
      const dec = marketAccs?.get(m.address)?.baseLotsDecimals;
      const h = lastHedge.get(m.address);
      const hedgeUnits = h && dec !== undefined ? Number(h.data.after) / 10 ** dec : undefined;
      const px = marks?.[m.symbol]?.price;
      return {
        symbol: m.symbol,
        open: BigInt(m.openNotionalUsdc),
        cap: BigInt(m.maxOpenNotionalUsdc),
        liability,
        deltaUnits: Number(delta) / 1e12,
        hedgeUnits,
        px,
      };
    });
  }, [markets, seriesList, hedges, marketAccs, marks]);

  return (
    <div className={s.page}>
      <header className={s.head}>
        <h1>Vault</h1>
        <p className={ui.muted} data-testid="vault-intro">
          {SITE.vaultIntro} Depositors own it pro rata through vault shares.
        </p>
      </header>

      {vErr ? (
        <div className={ui.caution} role="alert">
          <strong>The vault did not load.</strong>
          {(vErr as Error).message}
        </div>
      ) : null}

      {insolvent ? (
        <div className={ui.caution} role="alert" data-testid="nav-zero-warning">
          <strong>Net asset value is zero.</strong>
          The vault owes holders at least as much as it holds. A deposit now would go straight to paying those holders, and your shares would be
          worth nothing until the vault recovers. Deposits are switched off here until the value is above zero.
        </div>
      ) : null}

      <dl className={s.figures}>
        <div className={s.figureMain}>
          <dt>Net asset value</dt>
          <dd className="num" data-testid="nav">
            {nav !== undefined ? fmtUsd(nav) : <Skeleton w={12} />}
          </dd>
        </div>
        <div>
          <dt>Per share</dt>
          <dd className="num" data-testid="nav-per-share">
            {perShare !== undefined ? `$${perShare.toFixed(6)}` : insolvent ? "$0.000000" : <Skeleton w={8} />}
          </dd>
        </div>
        <div>
          <dt>Shares outstanding</dt>
          <dd className="num">{supply !== undefined ? fmtUnits(supply, dp, 2) : <Skeleton w={8} />}</dd>
        </div>
        <div>
          <dt>Owed to holders at settlement</dt>
          <dd className="num">{vault ? fmtUsd(BigInt(vault.pendingPayouts)) : <Skeleton w={8} />}</dd>
        </div>
        <div>
          <dt>Worst-case stress loss</dt>
          <dd className="num">
            {stress !== undefined ? fmtUsdCompact(stress) : <Skeleton w={8} />}
            {stress !== undefined && stressCap ? <span className={s.figNote}> of {fmtUsdCompact(stressCap)} cap</span> : null}
          </dd>
        </div>
      </dl>

      <div className={s.split}>
        <Exposure rows={exposure} />
        <Stake nav={nav} supply={supply} dp={dp} holder={holder} insolvent={insolvent} paused={vault?.paused ?? false} />
      </div>

      {HEDGED ? <HedgeFeed hedges={hedges} markets={markets?.map((m) => ({ address: m.address, symbol: m.symbol }))} decimals={marketAccs} /> : <HedgeNone />}
    </div>
  );
}

function Exposure({
  rows,
}: {
  rows: { symbol: string; open: bigint; cap: bigint; liability: bigint; deltaUnits: number; hedgeUnits: number | undefined; px: number | undefined }[];
}) {
  const fmtU = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(1) : Math.abs(x) >= 1 ? x.toFixed(3) : x.toFixed(4));
  return (
    <section aria-labelledby="exposure" className={s.exposure}>
      <SectionHead id="exposure" title="Exposure by market" note={SITE.exposureNote} />
      <div className={s.tableWrap}>
        <table className={s.table} data-testid="exposure-table">
          <thead>
            <tr>
              <th scope="col">Market</th>
              <th scope="col">Open notional</th>
              <th scope="col" className={s.r}>
                Liability
              </th>
              <th scope="col" className={s.r}>
                Holders&apos; delta
              </th>
              <th scope="col" className={s.r}>
                Hedge
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0
              ? [0, 1, 2].map((i) => (
                  <tr key={i}>
                    <td colSpan={5}>
                      <Skeleton w={30} />
                    </td>
                  </tr>
                ))
              : rows.map((r) => {
                  const used = r.cap > 0n ? Number((r.open * 1000n) / r.cap) / 10 : 0;
                  return (
                    <tr key={r.symbol}>
                      <th scope="row">{r.symbol}</th>
                      <td>
                        <div className={s.bar} title={`${used.toFixed(1)}% of the ${fmtUsdCompact(r.cap)} cap`}>
                          <span style={{ width: `${Math.min(100, used)}%` }} />
                        </div>
                        <span className={`num ${s.barText}`}>
                          {fmtUsdCompact(r.open)} <span className={ui.faint}>/ {fmtUsdCompact(r.cap)}</span>
                        </span>
                      </td>
                      <td className={`num ${s.r}`}>{fmtUsdCompact(r.liability)}</td>
                      <td className={`num ${s.r}`}>
                        {fmtU(r.deltaUnits)}
                        {r.px !== undefined ? <span className={s.cellNote}>{fmtUsdCompact(BigInt(Math.round(r.deltaUnits * r.px * 1e6)))}</span> : null}
                      </td>
                      <td className={`num ${s.r}`}>
                        {!HEDGED ? (
                          <span className={ui.faint} data-testid="hedge-cell">
                            Not hedged
                          </span>
                        ) : (
                          <>
                            {r.hedgeUnits !== undefined ? fmtU(r.hedgeUnits) : "—"}
                            {r.hedgeUnits !== undefined && r.px !== undefined ? (
                              <span className={s.cellNote}>{fmtUsdCompact(BigInt(Math.round(r.hedgeUnits * r.px * 1e6)))}</span>
                            ) : null}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Stake({
  nav,
  supply,
  dp,
  holder,
  insolvent,
  paused,
}: {
  nav: bigint | undefined;
  supply: bigint | undefined;
  dp: number;
  holder: { shares: bigint; usdc: bigint } | undefined;
  insolvent: boolean;
  paused: boolean;
}) {
  const sender = useSender();
  const toast = useToast();
  const { mutate } = useSWRConfig();
  const [tab, setTab] = useState<"deposit" | "withdraw">("deposit");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);

  const mine = holder && nav !== undefined && supply ? (holder.shares * nav) / (supply || 1n) : undefined;
  const usdcIn = tab === "deposit" ? parseUsd(amount) : undefined;
  const sharesIn = tab === "withdraw" ? parseUnits(amount, dp) : undefined;

  const preview = (() => {
    try {
      if (tab === "deposit" && usdcIn && usdcIn > 0n && nav !== undefined && supply !== undefined) {
        const sh = depositShares(usdcIn, supply, nav);
        return { out: sh, min: (sh * (BPS - BigInt(VAULT_SLIPPAGE_BPS))) / BPS };
      }
      if (tab === "withdraw" && sharesIn && sharesIn > 0n && nav !== undefined && supply !== undefined) {
        const u = withdrawUsdc(sharesIn, supply, nav);
        return { out: u, min: (u * (BPS - BigInt(VAULT_SLIPPAGE_BPS))) / BPS };
      }
    } catch (e) {
      return { err: e };
    }
    return undefined;
  })();

  const over =
    tab === "deposit" ? !!(usdcIn && holder && usdcIn > holder.usdc && sender) : !!(sharesIn && holder && sharesIn > holder.shares && sender);
  const depositBlocked = tab === "deposit" && (insolvent || paused);
  const disabled = !sender || busy || !preview || "err" in preview || over || depositBlocked;

  const submit = async () => {
    if (!sender || !preview || !("out" in preview)) return;
    setBusy(true);
    try {
      const c = await chain();
      // a busy vault (too many stale caches for one transaction) is retried once after a few seconds
      const sig = await withVaultBusyRetry(
        async () => {
          const [protocol, tables] = await Promise.all([c.protocol(), c.lookupTables()]);
          const fresh = await c.vaultFreshness(protocol);
          const ixs =
            tab === "deposit"
              ? await depositTx({ user: sender.address, protocol, usdcAmount: usdcIn!, minShares: preview.min!, fresh })
              : await withdrawTx({ user: sender.address, protocol, shares: sharesIn!, minUsdc: preview.min!, fresh });
          // near the series cap a vault transaction can pass Solana's 64-account limit: see lib/fit.ts
          const { pre, main } = fitAccountLimit(ixs);
          for (const ix of pre) {
            const ata = ix.accounts?.[1]?.address;
            if (ata && !(await c.accountExists(ata))) await sendInstructions(sender, [ix]);
          }
          return sendInstructions(sender, main, { lookupTables: tables });
        },
        () => toast({ kind: "info", title: VAULT_BUSY_TITLE, body: VAULT_BUSY_TEXT }),
      );
      toast({
        kind: "ok",
        title: tab === "deposit" ? `Deposited ${fmtUsd(usdcIn!)}` : `Withdrew ${fmtUsd(preview.out!)}`,
        body: tab === "deposit" ? `${fmtUnits(preview.out!, dp, 2)} shares` : `${fmtUnits(sharesIn!, dp, 2)} shares burned`,
        signature: sig,
      });
      setAmount("");
      void mutate((k) => Array.isArray(k) && (k[1] === "/vault" || k[1] === "vault-holder"));
    } catch (e) {
      const x = explainError(e);
      toast({ kind: "error", title: x.title, body: x.message, signature: e instanceof TxError ? e.signature : undefined });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="stake" className={s.stake}>
      <SectionHead id="stake" title="Your stake" />
      <dl className={ui.rows}>
        <div className={ui.row}>
          <dt>Shares</dt>
          <dd>{sender && holder ? fmtUnits(holder.shares, dp, 2) : "—"}</dd>
        </div>
        <div className={ui.row}>
          <dt>Worth</dt>
          <dd>{sender && mine !== undefined ? fmtUsd(mine) : "—"}</dd>
        </div>
        <div className={ui.row}>
          <dt>{SITE.usdc} in wallet</dt>
          <dd>{sender && holder ? fmtUsd(holder.usdc) : "—"}</dd>
        </div>
      </dl>

      <FaucetPanel />

      <div className={s.tabs} role="tablist" aria-label="Deposit or withdraw">
        {(["deposit", "withdraw"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => {
              setTab(t);
              setAmount("");
            }}
            data-testid={`tab-${t}`}
          >
            {t === "deposit" ? "Deposit" : "Withdraw"}
          </button>
        ))}
      </div>

      <div className={ui.field}>
        {tab === "deposit" ? <span className={ui.fieldAffix}>$</span> : null}
        <input
          aria-label={tab === "deposit" ? `${SITE.usdc} to deposit` : "Shares to withdraw"}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          disabled={depositBlocked}
          data-testid="vault-amount"
        />
        <span className={ui.fieldAffixEnd}>{tab === "deposit" ? SITE.usdc : "shares"}</span>
      </div>
      {tab === "withdraw" && holder && holder.shares > 0n ? (
        <button type="button" className={ui.link} onClick={() => setAmount(fmtUnits(holder.shares, dp, dp).replace(/,/g, ""))}>
          Withdraw all
        </button>
      ) : null}

      <p className={s.preview} data-testid="vault-preview">
        {preview && "out" in preview
          ? tab === "deposit"
            ? `You receive about ${fmtUnits(preview.out!, dp, 2)} shares (at least ${fmtUnits(preview.min!, dp, 2)}).`
            : `You receive about ${fmtUsd(preview.out!)} (at least ${fmtUsd(preview.min!)}).`
          : preview && "err" in preview
            ? explainError(preview.err).message
            : "The transaction refreshes every series and the NAV first, so you get the value as of that slot."}
      </p>

      <button
        type="button"
        className={`${ui.btn} ${ui.primary} ${ui.block}`}
        disabled={disabled}
        onClick={submit}
        data-testid="vault-submit"
      >
        {busy
          ? "Approve in your wallet…"
          : !sender
            ? "Connect a wallet"
            : depositBlocked
              ? insolvent
                ? "Deposits off while NAV is zero"
                : "Deposits paused"
              : over
                ? "More than the wallet holds"
                : tab === "deposit"
                  ? "Deposit"
                  : "Withdraw"}
      </button>
    </section>
  );
}

/** Devnet: where the hedge feed would be. */
function HedgeNone() {
  return (
    <section aria-labelledby="hedges" className={s.feed}>
      <SectionHead id="hedges" title="Hedge" note="Not hedged on devnet" />
      <NotHedged />
    </section>
  );
}

function HedgeFeed({
  hedges,
  markets,
  decimals,
}: {
  hedges: KActivity[] | undefined;
  markets: { address: string; symbol: string }[] | undefined;
  decimals: Map<string, { baseLotsDecimals: number }> | undefined;
}) {
  const now = useNow(30_000);
  const sym = new Map((markets ?? []).map((m) => [m.address, m.symbol]));
  return (
    <section aria-labelledby="hedges" className={s.feed}>
      <SectionHead id="hedges" title="Hedge feed" note="Orders the vault placed on Phoenix, newest first." />
      {!hedges ? (
        <p className={ui.empty}>
          <Skeleton w={30} />
        </p>
      ) : hedges.length === 0 ? (
        <p className={ui.empty}>No hedge orders yet.</p>
      ) : (
        <ol className={s.feedList} data-testid="hedge-feed">
          {hedges.slice(0, 20).map((h) => {
            const market = String(h.data.market ?? "");
            const symbol = sym.get(market) ?? "?";
            const dec = decimals?.get(market)?.baseLotsDecimals;
            const before = Number(h.data.before ?? 0);
            const after = Number(h.data.after ?? 0);
            const lots = after - before;
            const units = dec !== undefined ? Math.abs(lots) / 10 ** dec : undefined;
            const mark = h.data.mark ? fpToNumber(BigInt(String(h.data.mark))) : undefined;
            return (
              <li key={h.signature} className={s.feedRow}>
                <span className={`num ${ui.faint}`}>{h.blockTime && now ? fmtAgo(h.blockTime, now) : ""}</span>
                <span>
                  {lots > 0 ? "Bought" : "Sold"} <span className="num">{units !== undefined ? units.toFixed(Math.min(4, dec ?? 4)) : Math.abs(lots)}</span> {symbol}
                  {mark !== undefined ? (
                    <>
                      {" "}
                      at <span className="num">{fmtPrice(mark, symbol)}</span>
                    </>
                  ) : null}
                  {h.data.reduceOnly ? <span className={ui.faint}> · reduce only</span> : null}
                </span>
                <TxLink sig={h.signature} />
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
