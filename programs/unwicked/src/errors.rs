use anchor_lang::prelude::*;

/// The program's errors, code `6000 + position`. The 26 shared variants are
/// frozen; new ones are appended. Anchor's `#[error_code]` refuses `#[cfg]`
/// on a variant, so the list is written once here and each build picks the
/// tail: the devnet build appends `HedgingUnavailable` (6026), the mainnet
/// build adds nothing.
macro_rules! unwicked_error {
    ($($tail:ident),*) => {
        #[error_code]
        pub enum UnwickedError {
            Paused,
            MarkStale,
            ParamsStale,
            SeriesNotOpen,
            InsideSaleCutoff,
            StrikeOffGrid,
            LeverageOutOfBounds,
            StrikeSlotsFull,
            BelowMinNotional,
            NotionalCapExceeded,
            StressCapExceeded,
            SlippageExceeded,
            CacheStale,
            NavStale,
            InvalidSeriesSet,
            InsufficientLiquidity,
            SettlementNotReady,
            SampleTooSoon,
            NotEnoughSamples,
            AlreadySettled,
            ParamOutOfBounds,
            ParamStepTooLarge,
            ExpiryOutOfRange,
            HedgeBandNotExceeded,
            Unauthorized,
            MathOverflow,
            $($tail,)*
        }
    };
}

#[cfg(not(feature = "devnet"))]
unwicked_error!();
// Devnet: Phoenix has no devnet, so nothing hedges; every hedging
// instruction fails with `HedgingUnavailable`.
#[cfg(feature = "devnet")]
unwicked_error!(HedgingUnavailable);
