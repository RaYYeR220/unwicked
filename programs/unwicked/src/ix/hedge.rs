use crate::constants::*;
use crate::errors::UnwickedError;
use crate::events::HedgerInitialized;
use crate::state::{Config, Vault};
use anchor_lang::prelude::*;

/// Admin marker for the hedger PDA: stores its bump on the vault. The
/// Phoenix-side registration (trader account + capabilities) happens outside
/// the program: the LiteSVM fixture on localnet, Phoenix's onboarding API on
/// mainnet.
pub fn handle_init_hedger(ctx: Context<InitHedger>) -> Result<()> {
    ctx.accounts.vault.hedger_bump = ctx.bumps.hedger;
    emit!(HedgerInitialized {
        hedger: ctx.accounts.hedger.key(),
        bump: ctx.bumps.hedger,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct InitHedger<'info> {
    pub admin: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ UnwickedError::Unauthorized,
    )]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: address only; the Phoenix trader authority, signs by seeds.
    #[account(seeds = [HEDGER_SEED], bump)]
    pub hedger: UncheckedAccount<'info>,
}
