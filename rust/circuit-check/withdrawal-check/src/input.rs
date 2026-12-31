//! What the program is given. Everything here is untrusted: the program checks each part against
//! the Ethereum state root its STUB finality key vouches for, or against Bitcoin's blocks.
//!
//! The same types are read as JSON on an ordinary machine, with bytes as hex, and by SP1's program
//! in SP1's own encoding, with bytes as bytes.

use serde::{Deserialize, Serialize};

/// Bytes that serde writes as hex where a format is meant for people (JSON) and as bytes elsewhere.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hex<T>(pub T);

impl<T: AsRef<[u8]>> Serialize for Hex<T> {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        if s.is_human_readable() {
            s.serialize_str(&hex::encode(self.0.as_ref()))
        } else {
            s.serialize_bytes(self.0.as_ref())
        }
    }
}

impl<'de, T: TryFrom<Vec<u8>>> Deserialize<'de> for Hex<T> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let bytes = if d.is_human_readable() {
            let text = String::deserialize(d)?;
            hex::decode(text.strip_prefix("0x").unwrap_or(&text)).map_err(D::Error::custom)?
        } else {
            // SP1's encoding writes bytes as a length and the bytes, as it writes a list of u8.
            Vec::<u8>::deserialize(d)?
        };
        let length = bytes.len();
        T::try_from(bytes).map(Hex).map_err(|_| D::Error::custom(format!("{length} bytes is the wrong length here")))
    }
}

pub type Bytes = Hex<Vec<u8>>;
pub type Bytes32 = Hex<[u8; 32]>;
pub type Address = Hex<[u8; 20]>;

/// Everything the program reads.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    /// The chain the stage 2 contracts are on, by its chain ID.
    pub chain_id: u64,
    /// The account that created the stage 2 contracts.
    pub deployer: Address,
    /// The deployer's count of transactions when it created the circuit check. The other
    /// contracts follow from it, in the order the deploy script creates them.
    pub circuit_check_nonce: u64,
    /// STUB: the state root, and the trusted key's word for it.
    pub finality: Finality,
    /// Proofs of the accounts and storage slots the program reads, under the state root.
    pub accounts: Vec<AccountProof>,
    /// The withdrawal's number at the desk.
    pub withdrawal: u64,
    /// The deposit the withdrawal is matched to now, serialized without witnesses. Its data
    /// output names its request.
    pub deposit_tx: Bytes,
    /// The first request of the deposit's batch.
    pub batch_first: u64,
    /// The request's part of its batch's assignment: for each of its operators, the operator's
    /// position in 4 bytes, the place of its circuit's commit in its stock in 3, and the circuit's
    /// place among that commit's kept copies in 2.
    pub assignment: Bytes,
    /// That part's proof against the batch's root.
    pub assignment_proof: Vec<Bytes32>,
    /// The operator's payment of the withdrawal, and where it is on Bitcoin.
    pub payment: Inclusion,
    /// Every match of the withdrawal before the one that stands, oldest first, with what ended it.
    pub earlier: Vec<EarlierMatch>,
}

/// STUB: a state root and the signature of the one key that vouches for it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finality {
    pub block_number: u64,
    pub state_root: Bytes32,
    /// 65 bytes: r, s, and the recovery byte.
    pub signature: Hex<[u8; 65]>,
}

/// An account as `eth_getProof` gives it, with the slots of its storage the program reads.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProof {
    pub address: Address,
    pub nonce: u64,
    /// Big-endian.
    pub balance: Bytes32,
    pub storage_root: Bytes32,
    pub code_hash: Bytes32,
    /// The trie's nodes from the state root down to the account, each RLP-encoded.
    pub proof: Vec<Bytes>,
    pub storage: Vec<SlotProof>,
}

/// One storage slot and its value, as `eth_getProof` gives it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotProof {
    pub slot: Bytes32,
    /// Big-endian. Zero for a slot never written, which the proof then shows is absent.
    pub value: Bytes32,
    pub proof: Vec<Bytes>,
}

/// A Bitcoin transaction, the block it is in, and the blocks on top of it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Inclusion {
    /// The transaction, serialized without witnesses.
    pub tx: Bytes,
    /// Its position in the block.
    pub index: u32,
    /// The Merkle sibling at every level, from the transaction up to below the root.
    pub siblings: Vec<Bytes32>,
    /// The height of its block.
    pub height: u64,
    /// Its block's header, then each header on top of it in order.
    pub headers: Vec<Hex<[u8; 80]>>,
}

/// An earlier match of the withdrawal, and the proof on Bitcoin that it can never pay the
/// withdrawal's operator.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierMatch {
    /// The deposit, by its transaction ID in the byte order Bitcoin hashes it in.
    pub deposit: Bytes32,
    /// The deposit's claims and proof transactions, in its operators' order, as the portal
    /// keeps their hash.
    pub claim_txids: Vec<Bytes32>,
    pub proof_txids: Vec<Bytes32>,
    pub end: MatchEnd,
}

/// What ended an earlier match.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchEnd {
    /// The operator's claim on the deposit failed: it was challenged, then cancelled or timed out.
    ClaimFailed { challenge: Inclusion, end: Inclusion },
    /// The deposit was spent by a transaction that pays nothing to the operator's payout script,
    /// so neither of the operator's payouts can ever spend it.
    DepositSpent { spend: Inclusion },
}
