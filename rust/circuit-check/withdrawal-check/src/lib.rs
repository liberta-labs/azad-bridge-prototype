//! The checks of the reduced proof program (SPEC.md section 2.7, item 6; section 12, stage 2
//! build order step 7b): what an operator proves when its claim on a deposit is challenged, in
//! place of the STUB claim program that commits the circuit ID it is given and checks nothing.
//!
//! The program in `../withdrawal` runs these inside SP1. `withdrawal` in `../script` runs them on
//! an ordinary machine, with SP1's executor or without it, and the TypeScript clients gather the
//! input (`src/withdrawalProof.ts`).
//!
//! What it shows (`check`): under an Ethereum state root, the withdrawal desk holds a withdrawal
//! as paid by an operator and matched to a deposit, and the portal holds the match as final; the
//! operator's payment is on Bitcoin, with its amount, the user's script and the tag, under blocks
//! whose work is checked; every earlier match of the withdrawal ended on Bitcoin without paying
//! that operator; and its output is the ID of the circuit the operator holds for the deposit, so a
//! proof goes through that circuit alone.
//!
//! STUB: Ethereum's finality. One trusted key vouches for the state root (`settings::
//! FINALITY_SIGNER`), in the place a proof of Ethereum's consensus will take (SPEC.md section 8,
//! open). The program checks nothing that makes the state final.

pub mod bitcoin;
pub mod ethereum;
pub mod input;
pub mod settings;
mod statement;

pub use input::Input;
pub use statement::{check, circuit_id, tag_of, Deployment};

/// Why the program refused its input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal(pub String);

impl Refusal {
    pub fn new(reason: &str) -> Self {
        Refusal(reason.to_string())
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Returns a refusal unless the condition holds.
#[macro_export]
macro_rules! ensure {
    ($cond:expr, $($reason:tt)+) => {
        if !$cond {
            return Err($crate::Refusal(format!($($reason)+)));
        }
    };
}

/// Returns a refusal.
#[macro_export]
macro_rules! refuse {
    ($($reason:tt)+) => {
        return Err($crate::Refusal(format!($($reason)+)))
    };
}
