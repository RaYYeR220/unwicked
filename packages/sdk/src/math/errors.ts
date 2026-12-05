/** Names of the program's error codes, in declaration order (code = 6000 + index). */
export const ERROR_NAMES = [
  "Paused",
  "MarkStale",
  "ParamsStale",
  "SeriesNotOpen",
  "InsideSaleCutoff",
  "StrikeOffGrid",
  "LeverageOutOfBounds",
  "StrikeSlotsFull",
  "BelowMinNotional",
  "NotionalCapExceeded",
  "StressCapExceeded",
  "SlippageExceeded",
  "CacheStale",
  "NavStale",
  "InvalidSeriesSet",
  "InsufficientLiquidity",
  "SettlementNotReady",
  "SampleTooSoon",
  "NotEnoughSamples",
  "AlreadySettled",
  "ParamOutOfBounds",
  "ParamStepTooLarge",
  "ExpiryOutOfRange",
  "HedgeBandNotExceeded",
  "Unauthorized",
  "MathOverflow",
  /** Devnet build only (code 6026): the vault is not hedged there. */
  "HedgingUnavailable",
] as const;

export type UnwickedErrorName = (typeof ERROR_NAMES)[number];

/** Thrown by the math and quote modules; mirrors an on-chain error by name. */
export class UnwickedError extends Error {
  readonly errorName: UnwickedErrorName;
  readonly code: number;
  constructor(name: UnwickedErrorName, detail?: string) {
    super(detail ? `${name}: ${detail}` : name);
    this.name = "UnwickedError";
    this.errorName = name;
    this.code = 6000 + ERROR_NAMES.indexOf(name);
  }
}
