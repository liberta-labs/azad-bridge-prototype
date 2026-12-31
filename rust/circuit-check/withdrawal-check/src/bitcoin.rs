//! Bitcoin as far as the program reads it: a transaction serialized without witnesses, its place
//! in a block's Merkle tree, block headers and the work behind them.
//!
//! Hashes are in the byte order Bitcoin hashes them in, the reverse of what block explorers show.

use crate::{ensure, refuse, Refusal};
use sha2::{Digest, Sha256};

/// SHA-256 twice.
pub fn sha256d(data: &[u8]) -> [u8; 32] {
    Sha256::digest(Sha256::digest(data)).into()
}

/// A coin, by the transaction that made it and its output number.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Outpoint {
    pub txid: [u8; 32],
    pub vout: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub value: u64,
    pub script: Vec<u8>,
}

/// A transaction, read from its serialization without witnesses.
#[derive(Clone, Debug)]
pub struct Tx {
    pub txid: [u8; 32],
    pub inputs: Vec<Outpoint>,
    pub outputs: Vec<Output>,
}

impl Tx {
    /// Reads a transaction serialized without witnesses, which its ID is the hash of. Refuses
    /// one with no inputs, which is how the form with witnesses starts, and one of 64 bytes,
    /// which a Merkle proof cannot tell from an inner node of a block's tree.
    pub fn parse(raw: &[u8]) -> Result<Tx, Refusal> {
        ensure!(raw.len() != 64, "a transaction of 64 bytes could be a node of a block's tree");
        let mut r = Reader { raw, at: 0 };
        r.take(4)?;
        let input_count = r.varint()?;
        ensure!(input_count > 0, "a transaction with no inputs, or one serialized with witnesses");
        let mut inputs = Vec::new();
        for _ in 0..input_count {
            let txid: [u8; 32] = r.take(32)?.try_into().unwrap();
            let vout = u32::from_le_bytes(r.take(4)?.try_into().unwrap());
            let script_length = r.varint()?;
            r.take(script_length)?;
            r.take(4)?;
            inputs.push(Outpoint { txid, vout });
        }
        let output_count = r.varint()?;
        let mut outputs = Vec::new();
        for _ in 0..output_count {
            let value = u64::from_le_bytes(r.take(8)?.try_into().unwrap());
            let script_length = r.varint()?;
            outputs.push(Output { value, script: r.take(script_length)?.to_vec() });
        }
        r.take(4)?;
        ensure!(r.at == raw.len(), "bytes after the transaction's end");
        Ok(Tx { txid: sha256d(raw), inputs, outputs })
    }

    /// Whether the transaction spends `coin`.
    pub fn spends(&self, txid: &[u8; 32], vout: u32) -> bool {
        self.inputs.iter().any(|i| &i.txid == txid && i.vout == vout)
    }
}

struct Reader<'a> {
    raw: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: u64) -> Result<&'a [u8], Refusal> {
        let n = usize::try_from(n).map_err(|_| Refusal::new("a length past the transaction's end"))?;
        let end = self.at.checked_add(n).filter(|end| *end <= self.raw.len());
        let Some(end) = end else { refuse!("a transaction ends early") };
        let bytes = &self.raw[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    /// Bitcoin's variable-length number, in its shortest form only.
    fn varint(&mut self) -> Result<u64, Refusal> {
        let first = self.take(1)?[0];
        let (value, least) = match first {
            0xfd => (u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as u64, 0xfd),
            0xfe => (u32::from_le_bytes(self.take(4)?.try_into().unwrap()) as u64, 0x1_0000),
            0xff => (u64::from_le_bytes(self.take(8)?.try_into().unwrap()), 0x1_0000_0000),
            n => return Ok(n as u64),
        };
        ensure!(value >= least, "a number not in its shortest form");
        Ok(value)
    }
}

/// The root of a block's Merkle tree with `txid` at `index`, given the sibling at every level.
/// Refuses a proof whose length does not use up the index's bits.
pub fn merkle_root(txid: &[u8; 32], mut index: u32, siblings: &[[u8; 32]]) -> Result<[u8; 32], Refusal> {
    let mut node = *txid;
    for sibling in siblings {
        let mut pair = [0u8; 64];
        let (left, right) = if index & 1 == 0 { (&node, sibling) } else { (sibling, &node) };
        pair[..32].copy_from_slice(left);
        pair[32..].copy_from_slice(right);
        node = sha256d(&pair);
        index >>= 1;
    }
    ensure!(index == 0, "a Merkle proof too short for the transaction's position");
    Ok(node)
}

/// An 80-byte block header.
pub struct Header<'a>(pub &'a [u8; 80]);

impl Header<'_> {
    pub fn hash(&self) -> [u8; 32] {
        sha256d(self.0)
    }
    pub fn previous(&self) -> [u8; 32] {
        self.0[4..36].try_into().unwrap()
    }
    pub fn merkle_root(&self) -> [u8; 32] {
        self.0[36..68].try_into().unwrap()
    }
    pub fn bits(&self) -> u32 {
        u32::from_le_bytes(self.0[72..76].try_into().unwrap())
    }

    /// Refuses a header whose hash is above the target its bits give, or whose target is easier
    /// than `max_bits` gives: Bitcoin's own check of a block's work, against a fixed minimum.
    pub fn check_work(&self, max_bits: u32) -> Result<(), Refusal> {
        let target = target_of(self.bits())?;
        let max = target_of(max_bits)?;
        ensure!(target <= max, "a block whose target is easier than the program's minimum");
        let mut hash = self.hash();
        // A block hash is a number written least significant byte first.
        hash.reverse();
        ensure!(hash <= target, "a block whose hash is above its target: it was not mined");
        Ok(())
    }
}

/// The target that compact bits give, as a 256-bit number written most significant byte first.
/// Refuses what Bitcoin refuses: a negative target, a zero one, and one that overflows.
pub fn target_of(bits: u32) -> Result<[u8; 32], Refusal> {
    let size = (bits >> 24) as i64;
    let mantissa = bits & 0x007f_ffff;
    ensure!(bits & 0x0080_0000 == 0 || mantissa == 0, "a negative target");
    let mut target = [0u8; 32];
    for (i, byte) in mantissa.to_be_bytes()[1..].iter().enumerate() {
        // The mantissa's three bytes sit at bytes size - 3 to size - 1 counted from the least
        // significant end, so its first at 32 - size counted from the most significant.
        let at = 32 - size + i as i64;
        if at < 0 {
            ensure!(*byte == 0, "a target past 256 bits");
        } else if at < 32 {
            target[at as usize] = *byte;
        }
    }
    ensure!(target != [0u8; 32], "a target of zero");
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regtest_limit() {
        let mut expected = [0u8; 32];
        expected[0] = 0x7f;
        expected[1] = 0xff;
        expected[2] = 0xff;
        assert_eq!(target_of(0x207f_ffff).unwrap(), expected);
    }

    #[test]
    fn mainnet_limit() {
        // 0x1d00ffff: 0xffff followed by 26 zero bytes, below four zero bytes.
        let mut expected = [0u8; 32];
        expected[4] = 0xff;
        expected[5] = 0xff;
        assert_eq!(target_of(0x1d00_ffff).unwrap(), expected);
    }

    #[test]
    fn small_exponents_shift_right() {
        let mut expected = [0u8; 32];
        expected[31] = 0x12;
        assert_eq!(target_of(0x0112_3456).unwrap(), expected);
        expected[30] = 0x12;
        expected[31] = 0x34;
        assert_eq!(target_of(0x0212_3456).unwrap(), expected);
    }

    #[test]
    fn refuses_what_bitcoin_refuses() {
        assert!(target_of(0x0480_0001).is_err(), "negative");
        assert!(target_of(0x0000_0000).is_err(), "zero");
        assert!(target_of(0x0100_0012).is_err(), "shifted out to zero");
        assert!(target_of(0x2301_0000).is_err(), "past 256 bits");
        assert!(target_of(0x2100_ffff).is_ok(), "exactly 256 bits");
    }

    #[test]
    fn a_varint_in_a_longer_form_is_refused() {
        // One input written with 0xfd and two bytes.
        let mut raw = vec![2, 0, 0, 0, 0xfd, 1, 0];
        raw.extend([0u8; 36]);
        raw.extend([0, 0xff, 0xff, 0xff, 0xff, 1]);
        raw.extend([0u8; 8]);
        raw.extend([1, 0x6a, 0, 0, 0, 0]);
        assert!(Tx::parse(&raw).unwrap_err().0.contains("shortest form"));
        raw.splice(4..7, [1]);
        let tx = Tx::parse(&raw).unwrap();
        assert_eq!(tx.inputs.len(), 1);
        assert_eq!(tx.outputs[0].script, vec![0x6a]);
    }

    #[test]
    fn merkle_proof_must_use_up_the_index() {
        let a = [1u8; 32];
        let b = [2u8; 32];
        let mut pair = [0u8; 64];
        pair[..32].copy_from_slice(&a);
        pair[32..].copy_from_slice(&b);
        let root = sha256d(&pair);
        assert_eq!(merkle_root(&a, 0, &[b]).unwrap(), root);
        assert_eq!(merkle_root(&b, 1, &[a]).unwrap(), root);
        assert!(merkle_root(&b, 3, &[a]).is_err());
    }
}
