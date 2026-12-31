//! Builds a garbled circuit from a seed and evaluates one (SPEC.md section 12, "Stage 2 build
//! order", steps 2 and 3). The `circuit` program offers it to the TypeScript clients as commands:
//! an operator builds its circuits, works out what it commits for each and turns its proof into
//! the labels it reveals, a checker rebuilds an opened copy, and a challenger evaluates a circuit
//! on the labels an operator revealed.
//!
//! A circuit is built for one Groth16 verifying key with every public input of the proof folded
//! into it, so a proof carries no public input of its own and is 2,032 bits (SPEC.md section 8,
//! settled). Argo's code draws the secret, the labels and the tables from the seed in a fixed
//! order, so whoever holds the seed and the key rebuilds the same bytes. The tables are published
//! encrypted, under a key derived from the seed, and the operator reveals that key with its proof.
//!
//! The key a circuit is built for is SP1's, with the inputs of a proof of the claim program for
//! the circuit's ID ([`claim`]). [`rebuild`] is what a proof of a circuit's rebuild shows, and the
//! prover's program in `circuit-check` works it out with this code (build order step 5). The
//! encrypted tables are published on Celestia as the blobs [`blobs`] cuts them into.

pub mod blobs;
pub mod claim;
pub mod entry;
pub mod id;
pub mod json;
pub mod rebuild;
pub mod scripts;
pub mod stand_in;
pub mod tables;

use argo::garble::groth16_verifier::{
    garble, Input, InputBits, InputMac, Label, PublicInput, Secret, Table, VerifierKey,
};
use ark_bn254::{Bn254, Fr};
use ark_groth16::{Proof, VerifyingKey};
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize, Compress, Validate};
use blobs::BLOBS;
use entry::Entry;
use sha2::{Digest, Sha256};

/// The bits of a proof: the eight coordinates of its points A, B and C, of 254 bits each.
pub const PROOF_BITS: usize = InputBits::<0>::LEN;

/// The key a circuit is built for and evaluated against: a Groth16 verifying key with its
/// public inputs folded in.
pub type CircuitKey = VerifierKey<0>;

/// A circuit's secret in arkworks' canonical form: 32 bytes, least significant first.
pub type SecretBytes = [u8; 32];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The Groth16 key and the public inputs do not make a circuit key.
    Key(String),
    /// Argo's code could not garble the key.
    Build(String),
    /// Bits or labels that are not one for each bit of a proof.
    Count { expected: usize, actual: usize },
    /// A file or value that is not in the form the program reads.
    Form(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Key(reason) => write!(f, "no circuit key from this key and these inputs: {reason}"),
            Error::Build(reason) => write!(f, "the circuit could not be built: {reason}"),
            Error::Count { expected, actual } => write!(f, "a proof has {expected} bits, and {actual} were given"),
            Error::Form(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for Error {}

/// The circuit key for `key` with `inputs`, every one of the key's public inputs in its order.
pub fn circuit_key(key: &VerifyingKey<Bn254>, inputs: &[Fr]) -> Result<CircuitKey, Error> {
    let inputs: Vec<_> = inputs.iter().map(|x| PublicInput::Constant(*x)).collect();
    VerifierKey::from_groth16(key, &inputs).map_err(|e| Error::Key(e.to_string()))
}

/// What building a circuit gives: the encrypted tables, which are published, and what only the
/// builder knows.
pub struct Circuit {
    /// The tables in Argo's compressed serialization, encrypted under `tables_key`.
    pub tables: Vec<u8>,
    /// The key the operator reveals with its proof.
    pub tables_key: [u8; 32],
    /// What the circuit gives up on an invalid proof. It is never zero.
    pub secret: SecretBytes,
    /// The label of 0 and the label of 1 for every bit of a proof, in [`proof_bits`] order.
    pub labels: Vec<[Label; 2]>,
}

/// Builds the circuit that `seed` gives for `key`, and encrypts its tables.
pub fn build(key: &CircuitKey, seed: [u8; 32]) -> Result<Circuit, Error> {
    let garbling = garble(key, seed).map_err(|e| Error::Build(e.to_string()))?;
    let mut table = Vec::with_capacity(Table::<0>::garbled_size(Compress::Yes));
    garbling.table.serialize_compressed(&mut table).expect("a table serializes into memory");
    let tables_key = tables::tables_key(&seed);
    tables::apply_stream(&tables_key, &mut table);
    Ok(Circuit {
        tables: table,
        tables_key,
        secret: secret_bytes(&garbling.secret),
        labels: garbling.input_mac_key.label_pairs(),
    })
}

/// What Bitcoin's scripts hold for a circuit, and the reveal scripts made from it.
pub struct Locks {
    /// SHA-256 of the label of 0 and of the label of 1 for every bit of a proof.
    pub label_hashes: Vec<[[u8; 32]; 2]>,
    /// SHA-256 of the tables' key, which the first proof coin's script checks.
    pub key_hash: [u8; 32],
    /// SHA-256 of the secret, which the cancel's script locks on.
    pub cancel_hash: [u8; 32],
    /// The reveal script of each proof coin.
    pub scripts: [Vec<u8>; scripts::PROOF_COINS],
}

impl Locks {
    /// The leaf hash of each proof coin's reveal script, which an entry holds.
    pub fn proof_inputs(&self) -> [[u8; 32]; scripts::PROOF_COINS] {
        self.scripts.each_ref().map(|script| scripts::leaf_hash(script))
    }
}

/// The locks of `circuit` for the operator whose x-only key is `operator_key`.
pub fn locks(circuit: &Circuit, operator_key: &[u8; 32]) -> Locks {
    let label_hashes: Vec<[[u8; 32]; 2]> =
        circuit.labels.iter().map(|[zero, one]| [Sha256::digest(zero).into(), Sha256::digest(one).into()]).collect();
    let key_hash: [u8; 32] = Sha256::digest(circuit.tables_key).into();
    let cancel_hash: [u8; 32] = Sha256::digest(circuit.secret).into();
    let scripts = scripts::reveal_scripts(&label_hashes, &key_hash, operator_key);
    Locks { label_hashes, key_hash, cancel_hash, scripts }
}

/// What an operator commits for a circuit: its entry, and the hashes and scripts the entry is
/// made from. Bitcoin's scripts hold the label hashes, the key hash and the cancel hash.
pub struct Committed {
    /// SHA-256 of the label of 0 and of the label of 1 for every bit of a proof.
    pub label_hashes: Vec<[[u8; 32]; 2]>,
    /// SHA-256 of the tables' key, which the first proof coin's script checks.
    pub key_hash: [u8; 32],
    /// SHA-256 of the secret, which the cancel's script locks on.
    pub cancel_hash: [u8; 32],
    /// The reveal script of each proof coin.
    pub scripts: [Vec<u8>; scripts::PROOF_COINS],
    /// Celestia's commitment to each blob the encrypted tables are published as.
    pub blob_commitments: [[u8; 32]; BLOBS],
    pub entry: Entry,
}

/// What the operator whose x-only key is `operator_key` and whose address is `operator` commits for
/// `circuit`, built from `seed`.
pub fn committed(circuit: &Circuit, seed: &[u8; 32], operator_key: &[u8; 32], operator: &[u8; 20]) -> Result<Committed, Error> {
    let locks = locks(circuit, operator_key);
    let blob_commitments = blobs::commitments(&circuit.tables, operator)?;
    let entry = Entry {
        seed: Sha256::digest(seed).into(),
        tables: Sha256::digest(&circuit.tables).into(),
        commitments: blobs::commitments_hash(&blob_commitments),
        proof_inputs: locks.proof_inputs(),
        cancel: locks.cancel_hash,
    };
    let Locks { label_hashes, key_hash, cancel_hash, scripts } = locks;
    Ok(Committed { label_hashes, key_hash, cancel_hash, scripts, blob_commitments, entry })
}

/// A proof's bits in the order of a circuit's labels: A.x, A.y, B.x.c0, B.x.c1, B.y.c0, B.y.c1,
/// C.x, C.y, each coordinate least significant bit first. The point at infinity has no
/// coordinates and is written as (0, 0), which is on neither curve, so a circuit gives up its
/// secret on it.
pub fn proof_bits(proof: &Proof<Bn254>) -> Vec<bool> {
    let input = Input::<0> { A: proof.a.into(), B: proof.b.into(), C: proof.c.into(), x: [] };
    InputBits::from(&input).bits().to_vec()
}

/// A proof as an operator reveals it: each of its bits, and the label of that bit's value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revealed {
    pub bits: Vec<bool>,
    pub labels: Vec<Label>,
}

/// What an operator reveals for `bits`: for each bit, the one of its two labels that stands for
/// the bit's value. The bits need not spell a well-formed proof.
pub fn reveal(labels: &[[Label; 2]], bits: &[bool]) -> Result<Revealed, Error> {
    one_per_bit(labels.len())?;
    one_per_bit(bits.len())?;
    let revealed = labels.iter().zip(bits).map(|(pair, &bit)| pair[usize::from(bit)]).collect();
    Ok(Revealed { bits: bits.to_vec(), labels: revealed })
}

/// What evaluating a circuit on a revealed proof shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The proof is valid, and the circuit gave nothing.
    Valid,
    /// The proof is invalid, and the circuit gave up this secret.
    Invalid(SecretBytes),
    /// The evaluation gave neither, for the reason given. A challenger treats this as an alarm,
    /// never as a valid proof (SPEC.md section 12, stage 2).
    Failed(String),
}

/// Decrypts `tables` with `tables_key` and evaluates them on a revealed proof, against the
/// evaluator's own `key`. Tables that do not read back as exactly one table of the shape Argo's
/// code garbles fail.
pub fn evaluate(key: &CircuitKey, tables: &[u8], tables_key: &[u8; 32], revealed: &Revealed) -> Result<Outcome, Error> {
    one_per_bit(revealed.bits.len())?;
    one_per_bit(revealed.labels.len())?;
    let bits = InputBits::<0>::new(revealed.bits.clone()).map_err(|e| Error::Form(e.to_string()))?;
    let labels = InputMac::<0>::from_labels(&revealed.labels).map_err(|e| Error::Form(e.to_string()))?;

    let mut plain = tables.to_vec();
    tables::apply_stream(tables_key, &mut plain);
    let mut rest = plain.as_slice();
    let table = match Table::<0>::deserialize_with_mode(&mut rest, Compress::Yes, Validate::Yes) {
        Ok(table) if rest.is_empty() => table,
        Ok(_) => return Ok(Outcome::Failed(format!("the tables have {} bytes past the table", rest.len()))),
        Err(e) => return Ok(Outcome::Failed(format!("the tables do not read back: {e}"))),
    };
    Ok(match table.evaluate_bits(key, &bits, &labels) {
        Ok(None) => Outcome::Valid,
        Ok(Some(secret)) => Outcome::Invalid(secret_bytes(&secret)),
        Err(e) => Outcome::Failed(e.to_string()),
    })
}

/// A tag's text, filled out with zeros to one 32-byte word.
pub(crate) const fn tag(text: &[u8]) -> [u8; 32] {
    let mut word = [0u8; 32];
    let mut i = 0;
    while i < text.len() {
        word[i] = text[i];
        i += 1;
    }
    word
}

fn secret_bytes(secret: &Secret) -> SecretBytes {
    let mut bytes = [0; 32];
    secret.serialize_compressed(&mut bytes[..]).expect("a field element is 32 bytes");
    bytes
}

fn one_per_bit(actual: usize) -> Result<(), Error> {
    if actual == PROOF_BITS {
        Ok(())
    } else {
        Err(Error::Count { expected: PROOF_BITS, actual })
    }
}
