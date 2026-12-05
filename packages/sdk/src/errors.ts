import { ERROR_NAMES, UnwickedError, type UnwickedErrorName } from "./math/errors.js";

export { ERROR_NAMES, UnwickedError, type UnwickedErrorName };

export const ERROR_CODE_BASE = 6000;

/** Plain-language messages for a UI, by error name. */
export const ERROR_MESSAGES: Record<UnwickedErrorName, string> = {
  Paused: "Trading is paused right now.",
  MarkStale: "The price feed is stale. Try again in a moment.",
  ParamsStale: "Pricing parameters are out of date. Try again shortly.",
  SeriesNotOpen: "This series is not open for trading.",
  InsideSaleCutoff: "Too close to expiry to open a new position.",
  StrikeOffGrid: "That floor price is not on the strike grid.",
  LeverageOutOfBounds: "That leverage is outside what this series offers.",
  StrikeSlotsFull: "This series has no free strike slots; pick an existing strike.",
  BelowMinNotional: "The position is below the minimum size.",
  NotionalCapExceeded: "The market has reached its open-notional cap.",
  StressCapExceeded: "The vault's risk limit is reached; try a smaller size.",
  SlippageExceeded: "The price moved past your limit. Refresh the quote.",
  CacheStale: "Series pricing cache is stale; it needs a refresh first.",
  NavStale: "Vault value is stale; it needs a refresh first.",
  InvalidSeriesSet: "The set of live series passed does not match the market.",
  InsufficientLiquidity: "The vault does not hold enough free USDC for this.",
  SettlementNotReady: "Settlement is not ready yet.",
  SampleTooSoon: "Settlement samples are too close together.",
  NotEnoughSamples: "Not enough settlement samples yet.",
  AlreadySettled: "This series is already settled.",
  ParamOutOfBounds: "A parameter is out of bounds.",
  ParamStepTooLarge: "The parameter change is too large in one step.",
  ExpiryOutOfRange: "The expiry is out of the allowed range.",
  HedgeBandNotExceeded: "The hedge is still within its band.",
  Unauthorized: "Not authorized.",
  MathOverflow: "Arithmetic overflow.",
  HedgingUnavailable: "Hedging is not available on devnet.",
};

/** Error name for a program error code (6000+), or undefined if it is not ours. */
export function errorNameFromCode(code: number): UnwickedErrorName | undefined {
  return ERROR_NAMES[code - ERROR_CODE_BASE];
}

export function errorMessageFromCode(code: number): string | undefined {
  const n = errorNameFromCode(code);
  return n ? ERROR_MESSAGES[n] : undefined;
}

/**
 * Pull a custom program error code out of whatever a transaction failure
 * threw: a Kit SolanaError (context.code), a JSON-RPC simulation error
 * (`{InstructionError: [i, {Custom: n}]}`), or a log line
 * "custom program error: 0x1771".
 */
export function extractCustomErrorCode(err: unknown): number | undefined {
  const seen = new Set<unknown>();
  const walk = (e: unknown): number | undefined => {
    if (e === null || typeof e !== "object" || seen.has(e)) return undefined;
    seen.add(e);
    const o = e as Record<string, unknown>;
    if (typeof o.Custom === "number") return o.Custom;
    const ctx = o.context as Record<string, unknown> | undefined;
    if (ctx && typeof ctx.code === "number") return ctx.code;
    if (Array.isArray(o.InstructionError)) {
      const r = walk(o.InstructionError[1]);
      if (r !== undefined) return r;
    }
    for (const v of [o.cause, o.logs, ctx?.logs]) {
      if (Array.isArray(v)) {
        for (const line of v) {
          const m = typeof line === "string" && /custom program error: (0x[0-9a-fA-F]+)/.exec(line);
          if (m) return parseInt(m[1]!, 16);
        }
      }
      const r = walk(v);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  const code = walk(err);
  if (code !== undefined) return code;
  if (err instanceof Error) {
    const m = /custom program error: (0x[0-9a-fA-F]+)/.exec(err.message);
    if (m) return parseInt(m[1]!, 16);
  }
  return undefined;
}

/** Friendly message for a failed transaction, or undefined if it is not one of our errors. */
export function describeTxError(err: unknown): string | undefined {
  const code = extractCustomErrorCode(err);
  return code === undefined ? undefined : errorMessageFromCode(code);
}
