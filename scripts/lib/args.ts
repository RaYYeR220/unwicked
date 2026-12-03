/** Tiny flag parser: `--flag`, `--key value`, `--key=value`. */
export interface Args {
  flags: Map<string, string | true>;
  positionals: string[];
}

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      flags.set(a.slice(2, eq), a.slice(eq + 1));
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else flags.set(key, true);
  }
  return { flags, positionals };
}

export const has = (a: Args, k: string) => a.flags.has(k);

/** String flag, else the environment variable, else the default. */
export function str(a: Args, k: string, env?: string, d?: string): string | undefined {
  const v = a.flags.get(k);
  if (typeof v === "string") return v;
  if (env && process.env[env]) return process.env[env];
  return d;
}

/** Decimal USDC string ("12.5") to micro-USDC. Rejects more than 6 decimals and negatives. */
export function usdcToMicro(v: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(v.trim());
  if (!m) throw new Error(`not a USDC amount (max 6 decimals): ${v}`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

/** Decimal SOL string to lamports. */
export function solToLamports(v: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(v.trim());
  if (!m) throw new Error(`not a SOL amount (max 9 decimals): ${v}`);
  return BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

export const fmtUsdc = (micro: bigint): string => {
  const neg = micro < 0n;
  const x = neg ? -micro : micro;
  return `${neg ? "-" : ""}${x / 1_000_000n}.${(x % 1_000_000n).toString().padStart(6, "0")}`;
};
export const fmtSol = (lamports: bigint): string => {
  const x = lamports < 0n ? -lamports : lamports;
  return `${lamports < 0n ? "-" : ""}${x / 1_000_000_000n}.${(x % 1_000_000_000n).toString().padStart(9, "0")}`;
};

/** Host of an RPC URL only: provider keys live in the path or query (`/v2/<key>`, `?api-key=`), so neither is ever printed or written. */
export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(unparseable rpc url)";
  }
}
