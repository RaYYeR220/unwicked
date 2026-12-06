/** Chain reads over JSON-RPC (@solana/kit). */
import {
  type Address,
  type Base64EncodedWireTransaction,
  address,
  createSolanaRpc,
  fetchAddressesForLookupTables,
  fetchEncodedAccount,
  fetchEncodedAccounts,
  signature as toSignature,
} from "@solana/kit";
import {
  type PhoenixContext,
  type Series,
  type Market,
  Side,
  TOKEN_2022_PROGRAM,
  associatedTokenPda,
  configPda,
  decodeConfig,
  decodeMarket,
  decodeSeries,
  decodeTxEvents,
  decodeVault,
  devnetPhoenixContext,
  fetchMarkMirror,
  MARK_MIRROR_ADDRESS,
  markAccounts,
  eventsNamed,
  fetchConfig,
  fetchPhoenixContext,
  allLiveSeries,
  cacheInfoOf,
  positionMintExists,
  registeredMarkets,
  vaultPda,
} from "@unwicked/sdk";
import { LOOKUP_TABLE, RPC_URL } from "../config";
import { keeperGet } from "../keeper";
import { type ChainSource, type Fill, type PositionRef, positionKey } from "./types";

const rpc = createSolanaRpc(RPC_URL);

/** The lookup table: NEXT_PUBLIC_LOOKUP_TABLE if set, else what the keeper reports on GET /config (it may create it after start, so a miss is retried). */
let tableMemo: { at: number; table: string } | undefined;
async function lookupTableAddress(): Promise<string> {
  if (LOOKUP_TABLE) return LOOKUP_TABLE;
  if (tableMemo && (tableMemo.table || Date.now() - tableMemo.at < 15_000)) return tableMemo.table;
  const cfg = await keeperGet<{ lookupTable?: string | null }>("/config").catch(() => undefined);
  tableMemo = { at: Date.now(), table: cfg?.lookupTable ?? "" };
  return tableMemo.table;
}

let phoenixMemo: { at: number; ctx: Promise<PhoenixContext> } | undefined;
const phoenixContext = () => {
  if (!phoenixMemo || Date.now() - phoenixMemo.at > 300_000) {
    phoenixMemo = { at: Date.now(), ctx: fetchPhoenixContext(rpc) };
    phoenixMemo.ctx.catch(() => (phoenixMemo = undefined));
  }
  return phoenixMemo.ctx;
};

async function configAccount() {
  const [cfg] = await configPda();
  return fetchConfig(rpc, cfg);
}

async function tokenAmount(ata: Address): Promise<bigint> {
  const acc = await fetchEncodedAccount(rpc, ata);
  if (!acc.exists || acc.data.length < 72) return 0n;
  return new DataView(acc.data.buffer, acc.data.byteOffset, acc.data.byteLength).getBigUint64(64, true);
}

export const rpcChain: ChainSource = {
  preview: false,

  async buyContext() {
    const config = await configAccount();
    // devnet: the mark-reading accounts are the MarkMirror twice; mainnet: Phoenix's own
    const phoenix = process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? markAccounts("mainnet", await phoenixContext()) : markAccounts("devnet");
    return {
      usdcMint: config.usdcMint,
      phoenix,
      paused: config.paused,
      paramsStaleSecs: config.paramsStaleSecs,
    };
  },

  positionMintExists: (series, strikeIdx, side) => positionMintExists(rpc, series, strikeIdx, side),

  async seriesAccounts(addrs) {
    const out = new Map<string, Series>();
    if (addrs.length === 0) return out;
    const accs = await fetchEncodedAccounts(rpc, addrs);
    accs.forEach((a, i) => {
      if (a.exists) out.set(addrs[i]!, decodeSeries(a.data));
    });
    return out;
  },

  async marketAccounts(addrs) {
    const out = new Map<string, Market>();
    if (addrs.length === 0) return out;
    const accs = await fetchEncodedAccounts(rpc, addrs);
    accs.forEach((a, i) => {
      if (a.exists) out.set(addrs[i]!, decodeMarket(a.data));
    });
    return out;
  },

  async positionBalances(owner) {
    const res = await rpc
      .getTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM }, { encoding: "jsonParsed" })
      .send();
    const out = new Map<string, bigint>();
    for (const t of res.value) {
      const info = (t.account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string } } } }).parsed?.info;
      if (!info?.mint || !info.tokenAmount?.amount) continue;
      out.set(info.mint, (out.get(info.mint) ?? 0n) + BigInt(info.tokenAmount.amount));
    }
    return out;
  },

  /** Cost basis from the holder's own transactions on each position account (the Bought/Closed events). */
  async fills(owner, positions: PositionRef[]) {
    const out = new Map<string, Fill>();
    await Promise.all(
      positions.map(async (p) => {
        const [ata] = await associatedTokenPda(owner, p.mint, TOKEN_2022_PROGRAM);
        const sigs = await rpc.getSignaturesForAddress(ata, { limit: 20 }).send();
        let boughtQty = 0n;
        let boughtCost = 0n;
        let markQty = 0n;
        let first: number | undefined;
        let firstSig: string | undefined;
        for (const s of sigs.filter((x) => x.err === null).reverse()) {
          const tx = await rpc
            .getTransaction(s.signature, { maxSupportedTransactionVersion: 0, encoding: "json" })
            .send();
          const logs = tx?.meta?.logMessages ?? [];
          for (const b of eventsNamed(decodeTxEvents(logs), "Bought")) {
            if (b.series !== p.series || b.idx !== p.strikeIdx || b.side !== p.side) continue;
            boughtQty += b.qty;
            boughtCost += b.cost;
            markQty += b.mark * b.qty;
            if (first === undefined) {
              first = Number(s.blockTime ?? 0);
              firstSig = s.signature;
            }
          }
        }
        if (boughtQty === 0n) return;
        out.set(positionKey(p.series, p.strikeIdx, p.side), {
          costUsdc: (boughtCost * p.qty) / boughtQty,
          entryMark: markQty / boughtQty,
          openedAt: first ?? 0,
          signature: firstSig,
        });
      }),
    );
    return out;
  },

  async vaultHolder(shareMint, owner) {
    const supply = await rpc.getTokenSupply(shareMint).send();
    let shares = 0n;
    let usdc = 0n;
    if (owner) {
      const config = await configAccount();
      const [sharesAta] = await associatedTokenPda(owner, shareMint, TOKEN_2022_PROGRAM);
      const [usdcAta] = await associatedTokenPda(owner, config.usdcMint);
      [shares, usdc] = await Promise.all([tokenAmount(sharesAta), tokenAmount(usdcAta)]);
    }
    return { shareSupply: BigInt(supply.value.amount), shareDecimals: supply.value.decimals, shares, usdc };
  },

  async protocol() {
    const [[cfgAddr], [vaultAddr]] = await Promise.all([configPda(), vaultPda()]);
    const [cfgAcc, vaultAcc] = await fetchEncodedAccounts(rpc, [cfgAddr, vaultAddr]);
    if (!cfgAcc?.exists || !vaultAcc?.exists) throw new Error("The protocol accounts were not found on this cluster.");
    const config = decodeConfig(cfgAcc.data);
    const vault = decodeVault(vaultAcc.data);
    const addrs = registeredMarkets(config);
    const accs = await fetchEncodedAccounts(rpc, addrs);
    const markets = accs.map((a, i) => {
      if (!a.exists) throw new Error(`Market account ${addrs[i]} is missing.`);
      return { address: addrs[i]!, market: decodeMarket(a.data) };
    });
    if (process.env.NEXT_PUBLIC_NETWORK === "mainnet") return { config, vault, markets, phoenix: await phoenixContext() };
    return { config, vault, markets, phoenix: devnetPhoenixContext(config.usdcMint), network: "devnet" };
  },

  async markFreshSlots() {
    return (await configAccount()).markFreshSlots;
  },

  async markMirror() {
    if (process.env.NEXT_PUBLIC_NETWORK === "mainnet") throw new Error("There is no mark mirror on mainnet.");
    const [mirror, slot, config] = await Promise.all([fetchMarkMirror(rpc, MARK_MIRROR_ADDRESS), rpc.getSlot({ commitment: "confirmed" }).send(), configAccount()]);
    return { mirror, slot, markFreshSlots: config.markFreshSlots };
  },

  async vaultFreshness(protocol) {
    const [slot, accounts] = await Promise.all([
      rpc.getSlot({ commitment: "confirmed" }).send(),
      rpcChain.seriesAccounts(allLiveSeries(protocol.markets).map((l) => l.series)),
    ]);
    return { currentSlot: slot, caches: cacheInfoOf(accounts) };
  },

  async lookupTables() {
    const table = await lookupTableAddress();
    if (!table) return {};
    return fetchAddressesForLookupTables([address(table)], rpc);
  },

  async accountExists(addr) {
    return (await fetchEncodedAccount(rpc, addr)).exists;
  },

  async latestBlockhash() {
    const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    return value;
  },

  async simulate(wireBase64) {
    const { value } = await rpc
      .simulateTransaction(wireBase64 as Base64EncodedWireTransaction, {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
      })
      .send();
    return { err: value.err, logs: value.logs ?? [] };
  },

  async feePayerOf(sig) {
    const tx = await rpc.getTransaction(toSignature(sig), { maxSupportedTransactionVersion: 0, encoding: "json", commitment: "confirmed" }).send();
    return tx?.transaction.message.accountKeys[0] ?? null;
  },

  async confirm(sig, lastValidBlockHeight) {
    const s = toSignature(sig);
    for (let i = 0; i < 90; i++) {
      const { value } = await rpc.getSignatureStatuses([s]).send();
      const st = value[0];
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return { err: st.err };
      if (st?.err) return { err: st.err };
      if (i % 5 === 4) {
        const h = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
        if (h > lastValidBlockHeight) throw new Error("The transaction expired before it landed. Nothing moved; try again.");
      }
      await new Promise((r) => setTimeout(r, 1_500));
    }
    throw new Error("The transaction is still unconfirmed. Check the explorer link before trying again.");
  },
};

