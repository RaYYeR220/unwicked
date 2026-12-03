use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod ix;
pub mod math;
pub mod phoenix;
pub mod state;

declare_id!("uWeaZE11ceKe4bGXEYf8iLDVEWLQsczn3U7mHA7LKyG");

#[program]
pub mod unwicked {
    use super::*;

    pub fn ping(_ctx: Context<Ping>) -> Result<()> {
        msg!("phoenix {}", crate::phoenix::cpi::phoenix_program_id());
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Ping {}
