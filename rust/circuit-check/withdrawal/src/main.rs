//! The reduced proof program (SPEC.md section 2.7, item 6; section 12, stage 2 build order step
//! 7b): what an operator proves when its claim on a deposit is challenged. It checks that the
//! operator paid a withdrawal matched to that deposit, and commits the ID of the circuit the
//! operator holds for the deposit, so the proof goes through that circuit and gives up nothing,
//! while a proof for any other circuit gives up the circuit's secret (SPEC.md section 8, settled).
//! The checks are in `withdrawal-check`.
//!
//! STUB: Ethereum's finality. One trusted key vouches for the state root the program reads,
//! in the place a proof of Ethereum's consensus will take.
//!
//! An input the checks refuse makes the program stop with the reason, and no proof of it can be
//! made.

#![no_main]
sp1_zkvm::entrypoint!(main);

pub fn main() {
    let input: withdrawal_check::Input = sp1_zkvm::io::read();
    match withdrawal_check::check(&input) {
        Ok(id) => sp1_zkvm::io::commit_slice(&id),
        Err(refusal) => panic!("refused: {refusal}"),
    }
}
