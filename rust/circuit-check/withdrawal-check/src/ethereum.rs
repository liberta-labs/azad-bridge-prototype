//! Ethereum as far as the program reads it: accounts and storage slots proven against a state
//! root, the slots Solidity lays mappings, arrays and packed fields out in, the addresses a
//! deployer creates contracts at, and the STUB finality key's word for a state root.

use crate::input::{AccountProof, Finality};
use crate::settings::{FINALITY_SIGNER, FINALITY_TAG};
use crate::{ensure, refuse, Refusal};
use alloy_primitives::{keccak256, Address, Bytes, Signature, B256, U256};
use alloy_trie::{proof::verify_proof, Nibbles, TrieAccount};
use std::collections::BTreeMap;

/// STUB: refuses a state root the finality key has not signed. The key signs the Keccak-256 of
/// Solidity's standard encoding of `FINALITY_TAG`, the chain ID, the block number and the state
/// root. This is the place a proof of Ethereum's consensus will take (SPEC.md section 8, open).
pub fn check_finality(chain_id: u64, finality: &Finality) -> Result<(), Refusal> {
    let message = keccak256(words(&[
        FINALITY_TAG,
        word_of_u64(chain_id),
        word_of_u64(finality.block_number),
        finality.state_root.0,
    ]));
    let signature = Signature::from_raw(&finality.signature.0).map_err(|e| Refusal(format!("the finality signature: {e}")))?;
    let signer = signature
        .recover_address_from_prehash(&message)
        .map_err(|e| Refusal(format!("the finality signature: {e}")))?;
    ensure!(signer.0 .0 == FINALITY_SIGNER, "the state root is not signed by the finality key");
    Ok(())
}

/// The address `deployer` creates a contract at when its count of transactions is `nonce`.
pub fn created_by(deployer: [u8; 20], nonce: u64) -> [u8; 20] {
    Address::from(deployer).create(nonce).0 .0
}

/// Storage under a state root, read only through proofs that are checked against it.
pub struct State<'a> {
    root: B256,
    accounts: &'a [AccountProof],
    roots: BTreeMap<[u8; 20], B256>,
}

impl<'a> State<'a> {
    pub fn new(root: [u8; 32], accounts: &'a [AccountProof]) -> Self {
        State { root: B256::from(root), accounts, roots: BTreeMap::new() }
    }

    /// The storage root of a contract's account, from its proof against the state root.
    fn storage_root(&mut self, address: [u8; 20]) -> Result<B256, Refusal> {
        if let Some(root) = self.roots.get(&address) {
            return Ok(*root);
        }
        let Some(a) = self.accounts.iter().find(|a| a.address.0 == address) else {
            refuse!("no proof of account 0x{}", hex::encode(address))
        };
        let account = TrieAccount {
            nonce: a.nonce,
            balance: U256::from_be_bytes(a.balance.0),
            storage_root: B256::from(a.storage_root.0),
            code_hash: B256::from(a.code_hash.0),
        };
        let proof: Vec<Bytes> = a.proof.iter().map(|n| Bytes::from(n.0.clone())).collect();
        verify_proof(
            self.root,
            Nibbles::unpack(keccak256(address)),
            Some(alloy_rlp::encode(account)),
            proof.iter(),
        )
        .map_err(|e| Refusal(format!("account 0x{}: {e}", hex::encode(address))))?;
        self.roots.insert(address, account.storage_root);
        Ok(account.storage_root)
    }

    /// One 32-byte word of a contract's storage, from its proof against the account's storage
    /// root. A slot never written reads as zero, which its proof shows by the slot's absence.
    pub fn word(&mut self, address: [u8; 20], slot: [u8; 32]) -> Result<[u8; 32], Refusal> {
        let root = self.storage_root(address)?;
        let account = self.accounts.iter().find(|a| a.address.0 == address).expect("its root was proven");
        let Some(s) = account.storage.iter().find(|s| s.slot.0 == slot) else {
            refuse!("no proof of slot 0x{} of 0x{}", hex::encode(slot), hex::encode(address))
        };
        let value = U256::from_be_bytes(s.value.0);
        let expected = if value.is_zero() { None } else { Some(alloy_rlp::encode(value)) };
        let proof: Vec<Bytes> = s.proof.iter().map(|n| Bytes::from(n.0.clone())).collect();
        verify_proof(root, Nibbles::unpack(keccak256(slot)), expected, proof.iter())
            .map_err(|e| Refusal(format!("slot 0x{} of 0x{}: {e}", hex::encode(slot), hex::encode(address))))?;
        Ok(s.value.0)
    }

    /// A `bytes` value of a contract's storage: kept in its slot when shorter than 32 bytes, and
    /// otherwise from the slot the hash of its slot names. Refuses one longer than `max`.
    pub fn bytes(&mut self, address: [u8; 20], slot: [u8; 32], max: usize) -> Result<Vec<u8>, Refusal> {
        let head = self.word(address, slot)?;
        if head[31] & 1 == 0 {
            let length = (head[31] / 2) as usize;
            ensure!(length < 32 && head[length..31].iter().all(|b| *b == 0), "a short bytes value laid out wrongly");
            ensure!(length <= max, "a bytes value longer than {max}");
            return Ok(head[..length].to_vec());
        }
        let length = (U256::from_be_bytes(head) - U256::from(1u8)) / U256::from(2u8);
        ensure!(length >= U256::from(32u8) && length <= U256::from(max), "a bytes value of a length the program takes no further");
        let length = length.to::<usize>();
        let first = keccak256(slot).0;
        let mut data = Vec::with_capacity(length.div_ceil(32) * 32);
        for i in 0..length.div_ceil(32) {
            data.extend_from_slice(&self.word(address, slot_plus(first, i as u64))?);
        }
        data.truncate(length);
        Ok(data)
    }
}

/// The slot of a mapping's value under `key`, for a mapping at `slot`.
pub fn mapping_slot(key: [u8; 32], slot: u64) -> [u8; 32] {
    inner_mapping_slot(key, word_of_u64(slot))
}

/// The same for a mapping that is itself a mapping's value, at `slot`.
pub fn inner_mapping_slot(key: [u8; 32], slot: [u8; 32]) -> [u8; 32] {
    keccak256(words(&[key, slot])).0
}

/// The slot `n` after `slot`.
pub fn slot_plus(slot: [u8; 32], n: u64) -> [u8; 32] {
    (U256::from_be_bytes(slot).wrapping_add(U256::from(n))).to_be_bytes()
}

/// The first slot of a dynamic array's items, for an array whose length is at `slot`.
pub fn array_items(slot: u64) -> [u8; 32] {
    keccak256(word_of_u64(slot)).0
}

/// A field packed into a storage word: `size` bytes at `offset` bytes from the word's least
/// significant end, as the compiler packs them, most significant byte first.
pub fn field(word: &[u8; 32], offset: usize, size: usize) -> &[u8] {
    &word[32 - offset - size..32 - offset]
}

pub fn word_of_u64(n: u64) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[24..].copy_from_slice(&n.to_be_bytes());
    w
}

pub fn word_of_address(a: [u8; 20]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(&a);
    w
}

/// Words back to back, as Solidity's standard encoding writes values of fixed size.
pub fn words(items: &[[u8; 32]]) -> Vec<u8> {
    items.concat()
}

/// The Keccak-256 of Solidity's standard encoding of two lists of words, `abi.encode(a, b)`.
pub fn hash_two_lists(a: &[[u8; 32]], b: &[[u8; 32]]) -> [u8; 32] {
    let mut encoded = Vec::with_capacity(32 * (4 + a.len() + b.len()));
    encoded.extend_from_slice(&word_of_u64(0x40));
    encoded.extend_from_slice(&word_of_u64(0x40 + 0x20 * (1 + a.len() as u64)));
    for list in [a, b] {
        encoded.extend_from_slice(&word_of_u64(list.len() as u64));
        for item in list {
            encoded.extend_from_slice(item);
        }
    }
    keccak256(encoded).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::hex;

    #[test]
    fn created_addresses() {
        // The address every Foundry and Anvil user knows: the default account's first contract.
        let deployer: [u8; 20] = hex!("f39fd6e51aad88f6f4ce6ab8827279cfffb92266");
        assert_eq!(created_by(deployer, 0), hex!("5fbdb2315678afecb367f032d93f642f64180aa3"));
        assert_eq!(created_by(deployer, 1), hex!("e7f1725e7734ce288f8367e1bb143e90bb3f0512"));
    }

    #[test]
    fn packed_fields() {
        let mut w = [0u8; 32];
        w[31] = 0xaa;
        w[29] = 0x12;
        w[30] = 0x34;
        assert_eq!(field(&w, 0, 1), &[0xaa]);
        assert_eq!(field(&w, 1, 2), &[0x12, 0x34]);
    }

    #[test]
    fn two_lists_encode_as_solidity_does() {
        // abi.encode([bytes32(1)], [bytes32(2)]): the two offsets, then each list's length and item.
        let mut expected = Vec::new();
        for w in [0x40u64, 0x80, 1, 1, 1, 2] {
            expected.extend_from_slice(&word_of_u64(w));
        }
        assert_eq!(hash_two_lists(&[word_of_u64(1)], &[word_of_u64(2)]), keccak256(expected).0);
    }

    #[test]
    fn the_finality_key_is_the_labels_and_its_word_covers_chain_block_and_root() {
        use crate::input::Hex;
        use k256::ecdsa::SigningKey;
        use sha2::{Digest, Sha256};
        let key = SigningKey::from_slice(&Sha256::digest(b"azad-btc/stub-finality")).unwrap();
        assert_eq!(Address::from_private_key(&key).0 .0, FINALITY_SIGNER);

        let sign = |chain: u64, block: u64, root: [u8; 32]| {
            let message = keccak256(words(&[FINALITY_TAG, word_of_u64(chain), word_of_u64(block), root]));
            let (signature, recovery) = key.sign_prehash_recoverable(message.as_slice()).unwrap();
            let mut raw = [0u8; 65];
            raw[..64].copy_from_slice(&signature.to_bytes());
            raw[64] = 27 + recovery.to_byte();
            Finality { block_number: block, state_root: Hex([7u8; 32]), signature: Hex(raw) }
        };
        check_finality(31337, &sign(31337, 12, [7u8; 32])).unwrap();
        assert!(check_finality(1, &sign(31337, 12, [7u8; 32])).is_err(), "signed for another chain");
        assert!(check_finality(31337, &sign(31337, 13, [7u8; 32]).clone()).is_ok());
        let mut moved = sign(31337, 12, [7u8; 32]);
        moved.block_number = 13;
        assert!(check_finality(31337, &moved).is_err(), "signed for another block");
        assert!(check_finality(31337, &sign(31337, 12, [8u8; 32])).is_err(), "signed for another root");
        let other = SigningKey::from_slice(&[1u8; 32]).unwrap();
        let message = keccak256(words(&[FINALITY_TAG, word_of_u64(31337), word_of_u64(12), [7u8; 32]]));
        let (signature, recovery) = other.sign_prehash_recoverable(message.as_slice()).unwrap();
        let mut raw = [0u8; 65];
        raw[..64].copy_from_slice(&signature.to_bytes());
        raw[64] = 27 + recovery.to_byte();
        let forged = Finality { block_number: 12, state_root: Hex([7u8; 32]), signature: Hex(raw) };
        assert!(check_finality(31337, &forged).unwrap_err().0.contains("not signed by the finality key"));
    }
}
