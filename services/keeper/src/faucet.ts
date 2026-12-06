/**
 * Devnet faucet (N8): 1,000 test USDC to a wallet, plus 0.02 devnet SOL when it holds under 0.01.
 * Caps (rolling 24 h): 1 claim per wallet, 3 per IP, 200 in total. The keeper pays fees and the SOL top-up,
 * the faucet key signs the mint (it is the test USDC mint authority).
 *
 * A claim is reserved in the store BEFORE anything is read or sent, atomically, so concurrent requests cannot
 * pass a cap together; a claim that provably sent nothing is given back.
 */
import {
  type Address,
  type TransactionSigner,
  address,
  isAddress,
} from "@solana/kit";
import {
  TOKEN_PROGRAM,
  associatedTokenPda,
  createAtaIdempotentIx,
  mintToCheckedIx,
  setComputeUnitLimitIx,
  systemTransferIx,
} from "@unwicked/sdk";
import type { Chain } from "./chain.js";
import type { FaucetConfig } from "./config.js";
import { sanitizeError } from "./sanitize.js";
import type { Store } from "./store.js";

export const FAUCET_WINDOW_MS = 24 * 3_600_000;
const TEST_USDC_DECIMALS = 6;
/** Status lookups for a broadcast claim (at the poll interval); after the last one it simply stays counted until the 24 h window passes. */
const PENDING_LOOKS = 40;
/** ATA create + MintToChecked + System transfer, measured with margin. */
const FAUCET_TX_CU = 80_000;

export class FaucetError extends Error {
  constructor(
    readonly status: 400 | 429 | 502 | 503,
    message: string,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface FaucetResult {
  wallet: string;
  /** Test USDC sent, base units (6 decimals). */
  usdc: string;
  /** Devnet SOL sent in lamports ("0" when the wallet already had enough). */
  sol: string;
  signature: string;
  explorer: string;
  /** When this wallet may claim again (ISO 8601). */
  nextClaimAt: string;
}

export interface FaucetInfo {
  enabled: boolean;
  disabledReason?: string;
  testUsdcMint?: string;
  usdcPerClaim: string;
  solTopUpLamports: string;
  solBelowLamports: string;
  caps: { perWalletPerDay: number; perIpPerDay: number; globalPerDay: number };
  /** Claims in the last 24 h (pending ones included) and how many places are left in the global cap. */
  claims24h: number;
  remainingToday: number;
}

export interface FaucetStats {
  enabled: boolean;
  claims24h: number;
  confirmed24h: number;
  allTime: number;
  remainingToday: number;
  /** Since this process started. */
  served: number;
  rejected: { wallet: number; ip: number; global: number; invalid: number };
  failed: number;
}

export class FaucetService {
  private served = 0;
  private failed = 0;
  private rejected = { wallet: 0, ip: 0, global: 0, invalid: 0 };

  constructor(
    private readonly cfg: FaucetConfig & { explorerCluster: string },
    private readonly chain: Pick<Chain, "rpc" | "send" | "simulate">,
    private readonly store: Store,
    /** Pays fees, rent for the new token account and the SOL top-up. */
    private readonly payer: TransactionSigner,
    /** The test USDC mint authority. */
    private readonly authority: TransactionSigner,
    private readonly mint: Address,
    private readonly now: () => number = Date.now,
    private readonly log: (msg: string) => void = () => {},
    /** How often a broadcast-but-unconfirmed claim is looked up (released only on a failed status or once its blockhash has expired with no status). */
    private readonly pendingPollMs = 15_000,
  ) {}

  private limits() {
    return { perWallet: this.cfg.perWalletPerDay, perIp: this.cfg.perIpPerDay, global: this.cfg.globalPerDay, windowMs: FAUCET_WINDOW_MS };
  }

  stats(): FaucetStats {
    const c = this.store.faucetCounts(this.now(), FAUCET_WINDOW_MS);
    return {
      enabled: true,
      claims24h: c.last24h,
      confirmed24h: c.confirmed24h,
      allTime: c.allTime,
      remainingToday: Math.max(0, this.cfg.globalPerDay - c.last24h),
      served: this.served,
      rejected: { ...this.rejected },
      failed: this.failed,
    };
  }

  info(): FaucetInfo {
    const s = this.stats();
    return {
      enabled: true,
      testUsdcMint: this.mint,
      usdcPerClaim: this.cfg.usdcAmount.toString(),
      solTopUpLamports: this.cfg.solTopUpLamports.toString(),
      solBelowLamports: this.cfg.solBelowLamports.toString(),
      caps: { perWalletPerDay: this.cfg.perWalletPerDay, perIpPerDay: this.cfg.perIpPerDay, globalPerDay: this.cfg.globalPerDay },
      claims24h: s.claims24h,
      remainingToday: s.remainingToday,
    };
  }

  private explorer(sig: string): string {
    const c = this.cfg.explorerCluster;
    return `https://explorer.solana.com/tx/${sig}${c ? `?cluster=${c}` : ""}`;
  }

  async claim(req: { wallet: string; ip: string }): Promise<FaucetResult> {
    if (!isAddress(req.wallet)) {
      this.rejected.invalid++;
      throw new FaucetError(400, "wallet must be a base58 Solana address", "BadRequest");
    }
    const wallet = address(req.wallet);
    if (wallet === this.payer.address || wallet === this.authority.address || wallet === this.mint) {
      this.rejected.invalid++;
      throw new FaucetError(400, "that address cannot receive from the faucet", "BadRequest");
    }
    const now = this.now();
    const r = this.store.faucetReserve(now, wallet, req.ip, this.limits());
    if (!r.ok) {
      this.rejected[r.limit]++;
      const what = r.limit === "wallet" ? "this wallet already claimed" : r.limit === "ip" ? "this address has reached its claims" : "the faucet is empty for today";
      throw new FaucetError(429, `${what}; try again in ${Math.ceil(r.retryAfterSecs / 60)} min`, "RateLimited", { limit: r.limit, retryAfterSecs: r.retryAfterSecs });
    }
    try {
      return await this.send(r.id, wallet, now);
    } catch (e) {
      // sent nothing (or nothing that landed): give the claim back so a retry is possible
      // a claim whose transaction was signed may still land: it stays counted and is resolved by its signature
      if (e instanceof FaucetError && e.code === "FaucetPending") throw e;
      this.store.faucetRelease(r.id);
      if (e instanceof FaucetError) throw e;
      this.failed++;
      this.log(`[faucet] ${wallet}: ${sanitizeError((e as Error).message)}`);
      throw new FaucetError(502, "the faucet transaction failed; try again shortly", "FaucetFailed");
    }
  }

  /** Resolve a broadcast claim by its signature: it counts until it definitively failed or never landed. */
  private async watchPending(claimId: number, signature: string, lastValidBlockHeight: bigint): Promise<void> {
    const rpc = this.chain.rpc as any;
    for (let i = 0; i < PENDING_LOOKS; i++) {
      await new Promise((r) => setTimeout(r, this.pendingPollMs).unref?.());
      try {
        // height first, status after: if the blockhash had already expired when the status is read, a null status is final
        const height = (await rpc.getBlockHeight({ commitment: "confirmed" }).send()) as bigint;
        const st = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()).value[0];
        if (st) {
          if (st.err) this.store.faucetRelease(claimId); // landed and failed: nothing was paid
          return; // landed: the claim stands
        }
        if (height > lastValidBlockHeight) {
          this.store.faucetRelease(claimId); // expired and not on chain: it can no longer land
          return;
        }
      } catch {
        // a failed lookup proves nothing: keep looking, and keep the claim counted if it never answers
      }
    }
  }

  private async send(claimId: number, wallet: Address, now: number): Promise<FaucetResult> {
    const [keeperSol, walletSol] = await Promise.all([
      this.chain.rpc.getBalance(this.payer.address, { commitment: "confirmed" }).send(),
      this.chain.rpc.getBalance(wallet, { commitment: "confirmed" }).send(),
    ]);
    if (keeperSol.value < this.cfg.minKeeperLamports) {
      this.failed++;
      throw new FaucetError(503, "the faucet is out of devnet SOL for fees; try again later", "FaucetEmpty");
    }
    const sol = walletSol.value < this.cfg.solBelowLamports ? this.cfg.solTopUpLamports : 0n;
    const [ata] = await associatedTokenPda(wallet, this.mint, TOKEN_PROGRAM);
    const ixs = [
      setComputeUnitLimitIx(FAUCET_TX_CU),
      createAtaIdempotentIx(this.payer, ata, wallet, this.mint),
      mintToCheckedIx(this.mint, ata, this.authority, this.cfg.usdcAmount, TEST_USDC_DECIMALS),
      ...(sol > 0n ? [systemTransferIx(this.payer, wallet, sol)] : []),
    ];
    const sim = await this.chain.simulate(ixs, this.payer.address);
    if (!sim.ok) {
      this.failed++;
      this.log(`[faucet] ${wallet}: simulation failed (${sim.errorName ?? sanitizeError(sim.error ?? "")})`);
      throw new FaucetError(502, "the faucet transaction would fail; try again shortly", "FaucetFailed");
    }
    let signature: string | undefined;
    let validUntil = 0n;
    let res;
    try {
      res = await this.chain.send(ixs, this.payer, {
        // recorded before broadcast: from here the claim is never given back on a mere error
        onSigned: (s, lastValid) => {
          signature = s;
          validUntil = lastValid;
          this.store.faucetConfirm(claimId, s);
        },
      });
    } catch (e) {
      if (!signature) throw e; // failed before it was signed (blockhash, build): nothing can land
      this.log(`[faucet] ${wallet}: ${signature} not confirmed (${sanitizeError((e as Error).message)}); watching it`);
      void this.watchPending(claimId, signature, validUntil);
      throw new FaucetError(502, "the faucet transaction was sent but is not confirmed yet; check your wallet in a few minutes before claiming again", "FaucetPending", { signature });
    }
    this.served++;
    return {
      wallet,
      usdc: this.cfg.usdcAmount.toString(),
      sol: sol.toString(),
      signature: res.signature,
      explorer: this.explorer(res.signature),
      nextClaimAt: new Date(now + FAUCET_WINDOW_MS).toISOString(),
    };
  }
}

// ------------------------------------------------------------------ wallet watch (devnet)

export interface WalletStatus {
  at: number;
  /** The keeper pays every relay post, crank and faucet claim: when this runs out, marks stop and sales halt. */
  keeper: string;
  keeperLamports: string;
  /** Below this the faucet stops serving claims (`FAUCET_MIN_KEEPER_LAMPORTS`). */
  faucetMinKeeperLamports: string;
  demo?: string;
  /** Test USDC in the demo wallet, base units (6 decimals). */
  demoUsdc?: string;
  /** The keeper refills the demo wallet with `refillUsdc` test USDC when it holds less than this. */
  refillBelowUsdc?: string;
  refills: number;
  lastRefill?: { at: number; signature: string; usdc: string };
}

export interface WalletWatchOptions {
  keeper: TransactionSigner;
  minKeeperLamports: bigint;
  /** The demo wallet and, with the faucet key (the test USDC mint authority), its refill. */
  demo?: { wallet: Address; mint: Address; authority?: TransactionSigner; belowUsdc: bigint; refillUsdc: bigint };
}

/**
 * Devnet: reads the keeper's SOL and the demo wallet's test USDC for `/health`, and when the demo wallet holds less
 * than `belowUsdc` mints it `refillUsdc` more (the keeper pays the fee, the faucet key signs the mint). One demo
 * trade spends about $15, so 1,000 test USDC is about 65 trades: without a refill the demo would run dry.
 */
export class WalletWatch {
  status?: WalletStatus;
  private refills = 0;
  private lastRefill?: WalletStatus["lastRefill"];

  constructor(
    private readonly chain: Pick<Chain, "rpc" | "send" | "simulate">,
    private readonly o: WalletWatchOptions,
    private readonly log: (msg: string) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  private async demoUsdc(ata: Address): Promise<bigint> {
    try {
      const acc = await this.chain.rpc.getTokenAccountBalance(ata, { commitment: "confirmed" }).send();
      return BigInt(acc.value.amount);
    } catch (e) {
      // a wallet that never held test USDC has no token account yet: that is a zero balance, not an error
      if (/could not find account|Invalid param/i.test(String((e as Error)?.message))) return 0n;
      throw e;
    }
  }

  async tick(): Promise<string> {
    const keeperLamports = (await this.chain.rpc.getBalance(this.o.keeper.address, { commitment: "confirmed" }).send()).value;
    const d = this.o.demo;
    const status: WalletStatus = {
      at: this.now(),
      keeper: this.o.keeper.address,
      keeperLamports: keeperLamports.toString(),
      faucetMinKeeperLamports: this.o.minKeeperLamports.toString(),
      refills: this.refills,
      lastRefill: this.lastRefill,
    };
    let note = `keeper ${(Number(keeperLamports) / 1e9).toFixed(3)} SOL`;
    if (d) {
      const [ata] = await associatedTokenPda(d.wallet, d.mint, TOKEN_PROGRAM);
      let usdc = await this.demoUsdc(ata);
      Object.assign(status, { demo: d.wallet, refillBelowUsdc: d.belowUsdc.toString() });
      if (usdc < d.belowUsdc) {
        if (!d.authority) note += `, demo wallet low (${usdc} micro test USDC) and no faucet key to refill it`;
        else {
          const signature = await this.refill(ata, d.wallet, d.mint, d.authority, d.refillUsdc);
          usdc += d.refillUsdc;
          this.refills++;
          this.lastRefill = { at: this.now(), signature, usdc: d.refillUsdc.toString() };
          Object.assign(status, { refills: this.refills, lastRefill: this.lastRefill });
          this.log(`[wallets] demo wallet refilled with ${d.refillUsdc} micro test USDC ${signature}`);
          note += `, demo wallet refilled ${signature}`;
        }
      }
      status.demoUsdc = usdc.toString();
      note += `, demo ${(Number(usdc) / 1e6).toFixed(2)} test USDC`;
    }
    this.status = status;
    return note;
  }

  private async refill(ata: Address, wallet: Address, mint: Address, authority: TransactionSigner, amount: bigint): Promise<string> {
    const ixs = [
      setComputeUnitLimitIx(FAUCET_TX_CU),
      createAtaIdempotentIx(this.o.keeper, ata, wallet, mint),
      mintToCheckedIx(mint, ata, authority, amount, TEST_USDC_DECIMALS),
    ];
    const sim = await this.chain.simulate(ixs, this.o.keeper.address);
    if (!sim.ok) throw new Error(`demo refill would fail (${sim.errorName ?? sanitizeError(sim.error ?? "")})`);
    return (await this.chain.send(ixs, this.o.keeper)).signature;
  }
}
