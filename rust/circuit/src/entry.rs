//! A circuit's entry on L1: the seven hashes an operator commits for each copy, in the order it
//! posts them (SPEC.md section 8, settled).

/// An entry is seven 32-byte hashes.
pub const ENTRY_BYTES: usize = 7 * 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// SHA-256 of the seed, which the operator posts if the copy is opened.
    pub seed: [u8; 32],
    /// SHA-256 of the encrypted tables.
    pub tables: [u8; 32],
    /// SHA-256 of Celestia's commitments to the blobs the encrypted tables are cut into, in order
    /// (see `blobs`).
    pub commitments: [u8; 32],
    /// The leaf hash of each proof coin's reveal script.
    pub proof_inputs: [[u8; 32]; 3],
    /// SHA-256 of the circuit's secret, which the cancel's script locks on.
    pub cancel: [u8; 32],
}

impl Entry {
    pub fn to_bytes(&self) -> [u8; ENTRY_BYTES] {
        let words = [self.seed, self.tables, self.commitments, self.proof_inputs[0], self.proof_inputs[1], self.proof_inputs[2], self.cancel];
        let mut bytes = [0u8; ENTRY_BYTES];
        bytes.copy_from_slice(&words.concat());
        bytes
    }
}
