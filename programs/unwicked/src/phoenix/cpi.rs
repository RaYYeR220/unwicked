use anchor_lang::prelude::Pubkey;
use phoenix_rise as _;

/// Phoenix program id as exposed by the instruction crate.
pub fn phoenix_program_id() -> Pubkey {
    Pubkey::new_from_array(phoenix_rise_ix::constants::phoenix_program_id().to_bytes())
}
