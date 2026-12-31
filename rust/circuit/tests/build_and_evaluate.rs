//! Circuits built for the stand-in statement, and evaluated on what an operator reveals.

use argo::garble::groth16_verifier::{Table, VerifierKey};
use ark_bn254::{Bn254, Fr, G1Affine, G2Affine};
use ark_ec::{pairing::Pairing, AffineRepr};
use ark_serialize::Compress;
use ark_std::UniformRand;
use circuit::{
    build, circuit_key, evaluate, proof_bits, reveal, stand_in, tables, Circuit, CircuitKey, Error, Outcome, Revealed,
    PROOF_BITS,
};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;
use std::sync::OnceLock;

const SEED: [u8; 32] = [7; 32];

/// The public input the shared circuit is built for.
fn x() -> Fr {
    Fr::from(33u64)
}

struct Fixture {
    key: CircuitKey,
    circuit: Circuit,
}

/// One circuit, built once for every test that only evaluates it.
fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        let key = circuit_key(&stand_in::verifying_key(), &[x()]).unwrap();
        let circuit = build(&key, SEED).unwrap();
        Fixture { key, circuit }
    })
}

fn revealed_proof_for(input: Fr) -> Revealed {
    reveal(&fixture().circuit.labels, &proof_bits(&stand_in::prove(input))).unwrap()
}

fn outcome(revealed: &Revealed) -> Outcome {
    let Fixture { key, circuit } = fixture();
    evaluate(key, &circuit.tables, &circuit.tables_key, revealed).unwrap()
}

fn gives_up_the_secret(revealed: &Revealed) -> bool {
    outcome(revealed) == Outcome::Invalid(fixture().circuit.secret)
}

#[test]
fn a_proof_for_the_circuits_input_is_valid() {
    assert_eq!(outcome(&revealed_proof_for(x())), Outcome::Valid);
}

#[test]
fn a_proof_for_another_input_gives_up_the_secret() {
    for other in [x() + Fr::from(1u64), Fr::from(0u64), -x()] {
        assert!(gives_up_the_secret(&revealed_proof_for(other)));
    }
}

#[test]
fn a_proof_with_a_point_off_its_curve_gives_up_the_secret() {
    // The lowest bit of A.y. Changing it moves y by one, and only y and -y lie on the curve with
    // A's x.
    let mut bits = proof_bits(&stand_in::prove(x()));
    bits[254] = !bits[254];
    assert!(gives_up_the_secret(&reveal(&fixture().circuit.labels, &bits).unwrap()));
}

#[test]
fn a_coordinate_not_below_the_modulus_gives_up_the_secret() {
    // C.y with all 254 bits set, which is more than the field's modulus.
    let mut bits = proof_bits(&stand_in::prove(x()));
    bits[7 * 254..].fill(true);
    assert!(gives_up_the_secret(&reveal(&fixture().circuit.labels, &bits).unwrap()));
}

#[test]
fn a_point_at_infinity_gives_up_the_secret() {
    let mut proof = stand_in::prove(x());
    proof.c = G1Affine::zero();
    assert!(gives_up_the_secret(&reveal(&fixture().circuit.labels, &proof_bits(&proof)).unwrap()));
}

#[test]
fn a_circuit_has_two_labels_for_every_bit_and_tables_of_one_size() {
    let circuit = &fixture().circuit;
    assert_eq!(PROOF_BITS, 2_032);
    assert_eq!(circuit.labels.len(), PROOF_BITS);
    assert!(circuit.labels.iter().all(|[zero, one]| zero != one));
    assert_eq!(circuit.tables.len(), Table::<0>::garbled_size(Compress::Yes));
    assert_ne!(circuit.secret, [0; 32]);
}

#[test]
fn one_seed_builds_the_same_circuit_and_another_seed_another() {
    let Fixture { key, circuit } = fixture();
    let again = build(key, SEED).unwrap();
    assert!(again.tables == circuit.tables && again.tables_key == circuit.tables_key);
    assert!(again.secret == circuit.secret && again.labels == circuit.labels);

    let other = build(key, [8; 32]).unwrap();
    assert!(other.tables != circuit.tables && other.secret != circuit.secret && other.tables_key != circuit.tables_key);
    assert!(other.labels.iter().zip(&circuit.labels).all(|(a, b)| a[0] != b[0] && a[1] != b[1]));
}

#[test]
fn tables_that_do_not_read_back_whole_fail() {
    let revealed = revealed_proof_for(x());
    let Fixture { key, circuit } = fixture();
    let longer = [circuit.tables.as_slice(), &[0]].concat();
    let shorter = &circuit.tables[..circuit.tables.len() - 1];
    for tables in [longer.as_slice(), shorter, &[]] {
        assert!(matches!(evaluate(key, tables, &circuit.tables_key, &revealed).unwrap(), Outcome::Failed(_)));
    }
}

#[test]
fn tables_opened_with_another_key_fail() {
    let Fixture { key, circuit } = fixture();
    let outcome = evaluate(key, &circuit.tables, &[0; 32], &revealed_proof_for(x())).unwrap();
    assert!(matches!(outcome, Outcome::Failed(_)));
}

#[test]
fn a_reveal_needs_one_bit_and_one_label_for_every_bit_of_a_proof() {
    let short = Error::Count { expected: PROOF_BITS, actual: PROOF_BITS - 1 };
    let Fixture { key, circuit } = fixture();
    let mut revealed = revealed_proof_for(x());
    revealed.labels.pop();
    assert_eq!(evaluate(key, &circuit.tables, &circuit.tables_key, &revealed), Err(short.clone()));
    revealed.bits.pop();
    assert_eq!(reveal(&circuit.labels, &revealed.bits), Err(short));
}

#[test]
fn a_key_with_the_wrong_number_of_inputs_is_refused() {
    let key = stand_in::verifying_key();
    assert!(matches!(circuit_key(&key, &[]), Err(Error::Key(_))));
    assert!(matches!(circuit_key(&key, &[x(), x()]), Err(Error::Key(_))));
}

/// The instance that `rust/circuit-check` rebuilds inside SP1 for seed 0: a key of random points
/// drawn from the seed's complement, and the hash it commits of the table, the secret and every
/// label pair. SP1's guest, an ordinary build of that program and this crate must all give these
/// bytes. The table is hashed before it is encrypted.
#[test]
fn the_circuit_proven_inside_sp1_comes_out_the_same() {
    let mut rng = ChaCha20Rng::from_seed([!0; 32]);
    let key = VerifierKey::<0> {
        G1: [],
        H1: G2Affine::rand(&mut rng),
        H2: G2Affine::rand(&mut rng),
        c: Bn254::pairing(G1Affine::rand(&mut rng), G2Affine::generator()).0,
    };
    let circuit = build(&key, [0; 32]).unwrap();
    let mut table = circuit.tables.clone();
    tables::apply_stream(&circuit.tables_key, &mut table);
    let mut hasher = blake3::Hasher::new();
    hasher.update(&table).update(&circuit.secret);
    for pair in &circuit.labels {
        hasher.update(pair.as_flattened());
    }
    assert_eq!(hasher.finalize().to_hex().as_str(), "464f6cc0f93d18afc1ec19d84c20e4a41ef8791fe3b369c300a23bcca5ee6d86");
}
