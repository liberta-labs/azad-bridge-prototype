//! STUB: the claim program, a stand-in for the statement a withdrawal proof proves (SPEC.md
//! section 12, "Stage 2 build order", step 5). It reads the ID of the circuit a claim goes through
//! and commits it, and checks nothing: a proof of it shows nothing about a withdrawal. The real
//! program is stage 3's.
//!
//! A circuit is built for a proof of this program that commits the circuit's own ID, so a proof
//! made for one circuit is invalid in every other (SPEC.md section 8, settled).

#![no_main]
sp1_zkvm::entrypoint!(main);

pub fn main() {
    let id: [u8; 32] = sp1_zkvm::io::read_vec().try_into().expect("a circuit's ID is 32 bytes");
    sp1_zkvm::io::commit_slice(&id);
}
