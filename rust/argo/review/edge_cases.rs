//! T1 of the azad-btc review of this pull request: badly formed and edge-case proofs,
//! including values only the builder knows, against honestly built circuits. Every invalid
//! proof must give up exactly the committed secret and every valid proof nothing, and no
//! case may fail or panic. Circuits come from seeded 32-byte seeds, with 0, 1 and 2 garbled
//! public inputs, and are evaluated after a round trip through serialization.
#![allow(unused_imports)]

use std::panic::{AssertUnwindSafe, catch_unwind};

use ark_bn254::{Bn254, Fq, Fq2, Fq12, Fr, G1Affine, G2Affine, G2Projective, g2};
use ark_ec::{AffineRepr, CurveGroup, PrimeGroup};
use ark_ff::{AdditiveGroup, BigInt, BigInteger, Field, PrimeField, UniformRand, Zero};
use ark_groth16::{Groth16, Proof, ProvingKey};
use ark_serialize::CanonicalDeserialize;
use ark_snark::SNARK;
use ark_std::rand::{Rng, SeedableRng as StdSeedableRng, rngs::StdRng};
use num_bigint::BigInt as NumBigInt;
use rand_chacha::ChaCha20Rng;
use rand_core::{RngCore, SeedableRng};
use rayon::prelude::*;

use super::{
    GarblerKeys, MulAdd, Multiply, assert_replayed_keys, doubling_inputs, evaluate_raw,
    off_subgroup_twist_point, proof_input, serialize, with_a, with_b, with_c, with_component,
};
use crate::{
    garble::{
        bilinear::pairing::GENERATOR_EXPONENT,
        bivariate,
        groth16_verifier::{
            COMPONENT_BITS, GID, Input, InputBits, InputMacKey, KAPPA_B, PublicInput, Table,
            VerifierKey, garble,
        },
        keys::{a_ec_mac_key, b_mac_key},
    },
    mac::{
        MacKey, Random, RandomFromPhi,
        endo::{Endo, EndoMacKeyG1, EndoScalar},
    },
    utils::{constants::R_MUL_COFACTOR_GENERATOR, error::EvalError},
};

const T1_SEED: u64 = 0x7e57;

#[derive(Clone, Copy, PartialEq)]
enum Expect {
    Nothing,
    Secret,
}

type Case<const N: usize> = (String, Expect, InputBits<N>);

/// Everything the builder of one circuit knows, replayed from its seed in the order `garble`
/// draws it: the masks of A, B and C, the DDH secret x, and the r_i.
fn replay<const N: usize>(seed: [u8; 32]) -> (GarblerKeys, Fr, [Fr; KAPPA_B]) {
    let mut rng = ChaCha20Rng::from_seed(seed);
    while Fq::rand(&mut rng).is_zero() {}
    InputMacKey::<N>::random_key(&mut rng);
    GID::random(&mut rng);
    let rs: [Fr; KAPPA_B] = std::array::from_fn(|_| Fr::rand(&mut rng));
    let x = Fr::rand(&mut rng);
    let a = a_ec_mac_key(&mut rng, x).to_vec();
    let (ddh, b) = b_mac_key(&mut rng, x, rs);
    let c = ddh
        .phis
        .iter()
        .map(|phi| EndoMacKeyG1::random_from_phi(&mut rng, &phi.clone().into()))
        .collect();
    (
        GarblerKeys {
            a,
            b: b.to_vec(),
            c,
        },
        x,
        rs,
    )
}

/// The point P with phi(P) = target, for a multiplier that is a unit.
fn preimage(phi: &EndoScalar<g2::Config>, target: G2Affine) -> Option<G2Affine> {
    EndoScalar::<g2::Config>::iter()
        .into_iter()
        .take(6)
        .map(|psi| psi.endo(target))
        .find(|point| phi.endo(*point) == target)
}

/// 3^i times the fixed cofactor point, the offset the i-th B mask carries.
fn cofactor_offset(i: usize) -> G2Affine {
    R_MUL_COFACTOR_GENERATOR
        .mul_bigint(
            NumBigInt::from(GENERATOR_EXPONENT)
                .pow(i as u32)
                .to_u64_digits()
                .1,
        )
        .into_affine()
}

/// For every B replica with a unit multiplier, its index and the B in G2 that cancels the G2
/// part of that replica's MAC: the mask's G2 part is -x r_j H, so phi_j(B) = x r_j H.
fn b_cancelling_g2_part(keys: &GarblerKeys, x: Fr, rs: &[Fr; KAPPA_B]) -> Vec<(usize, G2Affine)> {
    keys.b
        .iter()
        .enumerate()
        .filter(|(_, key)| !matches!(key.phi, EndoScalar::NegInf(_)))
        .map(|(j, key)| {
            let target = (G2Projective::generator() * (x * rs[j])).into_affine();
            let B = preimage(&key.phi, target).unwrap();
            assert!(B.is_in_correct_subgroup_assuming_on_curve());
            assert_eq!(*key.encode(&B), cofactor_offset(j));
            (j, B)
        })
        .collect()
}

fn case<const N: usize>(name: String, expect: Expect, input: &Input<N>) -> Case<N> {
    (name, expect, InputBits::from(input))
}

/// Every case for one circuit, built from its first valid proof and its builder's keys.
fn cases_for<const N: usize>(
    valid: &[Input<N>],
    keys: &GarblerKeys,
    x: Fr,
    rs: &[Fr; KAPPA_B],
    rng: &mut StdRng,
) -> Vec<Case<N>> {
    use Expect::{Nothing, Secret};
    let v = valid[0];
    let (A, B, C): (G1Affine, G2Affine, G1Affine) = (v.A.into(), v.B.into(), v.C.into());
    let mut cases = Vec::new();

    // Valid proofs, including one changed in a way that keeps it valid.
    for (n, input) in valid.iter().enumerate() {
        cases.push(case(format!("valid proof {n}"), Nothing, input));
    }
    cases.push(case(
        "valid proof with A and B negated".into(),
        Nothing,
        &with_b(&with_a(&v, -A), -B),
    ));

    // Ordinary invalid proofs.
    cases.push(case(
        "C + G".into(),
        Secret,
        &with_c(&v, (C + G1Affine::generator()).into_affine()),
    ));
    cases.push(case("A doubled".into(), Secret, &with_a(&v, (A + A).into_affine())));
    cases.push(case("B negated".into(), Secret, &with_b(&v, -B)));
    for l in 0..N {
        for (name, value) in [
            ("+ 1", v.x[l] + Fr::ONE),
            ("= 0", Fr::ZERO),
            ("= r - 1", -Fr::ONE),
        ] {
            if value == v.x[l] {
                continue;
            }
            let mut input = v;
            input.x[l] = value;
            cases.push(case(format!("x{l} {name}"), Secret, &input));
        }
    }

    // Components at or above their modulus, on the raw bits.
    let bits = InputBits::from(&v);
    for index in 0..8 + N {
        let modulus = if index < 8 { Fq::MODULUS } else { Fr::MODULUS };
        let mut plus_one = modulus;
        plus_one.add_with_carry(&BigInt::one());
        let mut values = vec![
            ("modulus", modulus),
            ("modulus + 1", plus_one),
            ("all ones", BigInt::from_bits_le(&[true; COMPONENT_BITS])),
        ];
        let component = &bits.bits()[index * COMPONENT_BITS..(index + 1) * COMPONENT_BITS];
        let mut shifted = BigInt::<4>::from_bits_le(component);
        shifted.add_with_carry(&modulus);
        if shifted.num_bits() as usize <= COMPONENT_BITS {
            values.push(("valid value + modulus", shifted));
        }
        for (name, value) in values {
            cases.push((
                format!("component {index} {name}"),
                Secret,
                with_component(&bits, index, value),
            ));
        }
    }

    // Points off their curve, and the encoding of the identity.
    let zero_g1 = bivariate::Input {
        x: Fq::ZERO,
        y: Fq::ZERO,
    };
    let zero_g2 = bivariate::Input {
        x: Fq2::ZERO,
        y: Fq2::ZERO,
    };
    for (name, input) in [
        (
            "A off its curve",
            Input {
                A: bivariate::Input {
                    x: v.A.x,
                    y: v.A.y + Fq::ONE,
                },
                ..v
            },
        ),
        (
            "B off its curve",
            Input {
                B: bivariate::Input {
                    x: v.B.x,
                    y: v.B.y + Fq2::ONE,
                },
                ..v
            },
        ),
        (
            "C off its curve",
            Input {
                C: bivariate::Input {
                    x: v.C.x,
                    y: v.C.y + Fq::ONE,
                },
                ..v
            },
        ),
        ("A = (0, 0)", Input { A: zero_g1, ..v }),
        ("B = (0, 0)", Input { B: zero_g2, ..v }),
        ("C = (0, 0)", Input { C: zero_g1, ..v }),
    ] {
        cases.push(case(name.into(), Secret, &input));
    }

    // B on the twist but outside G2.
    let cofactor_point: G2Affine = *R_MUL_COFACTOR_GENERATOR;
    for (name, point) in [
        ("B a random twist point outside G2", off_subgroup_twist_point(rng)),
        ("B a bare cofactor point", cofactor_point),
        (
            "B the valid B plus a cofactor point",
            (B + cofactor_point).into_affine(),
        ),
    ] {
        cases.push(case(name.into(), Secret, &with_b(&v, point)));
    }

    // Doubling and cancellation inputs at every replica, which only the builder can make.
    let a_inputs = doubling_inputs(&keys.a);
    let b_inputs = doubling_inputs(&keys.b);
    let c_inputs = doubling_inputs(&keys.c);
    for &(i, a) in &a_inputs {
        cases.push(case(format!("A doubling at {i}"), Secret, &with_a(&v, a)));
        cases.push(case(format!("A cancellation at {i}"), Secret, &with_a(&v, -a)));
    }
    for &(i, b) in &b_inputs {
        cases.push(case(format!("B doubling at {i}"), Secret, &with_b(&v, b)));
        cases.push(case(format!("B cancellation at {i}"), Secret, &with_b(&v, -b)));
    }
    for &(i, c) in &c_inputs {
        cases.push(case(format!("C doubling at {i}"), Secret, &with_c(&v, c)));
        cases.push(case(format!("C cancellation at {i}"), Secret, &with_c(&v, -c)));
    }
    let b_in_g2 = b_cancelling_g2_part(keys, x, rs);
    for &(j, b) in &b_in_g2 {
        cases.push(case(
            format!("B in G2 cancelling its G2 part at {j}"),
            Secret,
            &with_b(&v, b),
        ));
    }

    // C cancellation, which uses up the decoder's repair, with a second exceptional input:
    // every B in G2 that cancels its G2 part at another replica, and sampled A and B cases.
    for &(i, c) in &c_inputs {
        let cancelled = with_c(&v, -c);
        for &(j, b) in &b_in_g2 {
            if j != i {
                cases.push(case(
                    format!("C cancellation at {i}, B in G2 cancelling at {j}"),
                    Secret,
                    &with_b(&cancelled, b),
                ));
            }
        }
        let (ja, a) = a_inputs[rng.gen_range(0..a_inputs.len())];
        let (jb, b) = b_inputs[rng.gen_range(0..b_inputs.len())];
        for (name, input) in [
            (format!("A doubling at {ja}"), with_a(&cancelled, a)),
            (format!("A cancellation at {ja}"), with_a(&cancelled, -a)),
            (format!("B doubling at {jb}"), with_b(&cancelled, b)),
            (format!("B cancellation at {jb}"), with_b(&cancelled, -b)),
        ] {
            cases.push(case(
                format!("C cancellation at {i}, {name}"),
                Secret,
                &input,
            ));
        }
        let mut input = cancelled;
        if let Some(x0) = input.x.first_mut()
            && *x0 != Fr::ZERO
        {
            *x0 = Fr::ZERO;
            cases.push(case(format!("C cancellation at {i}, x0 = 0"), Secret, &input));
        }
    }
    cases
}

/// The cases one run evaluates. With `REVIEW_T1_SHARD` set to `i/n`, a run keeps every n-th case
/// from the i-th on, so n runs with i from 0 to n - 1 evaluate every case exactly once between
/// them. Without it, a run evaluates them all.
fn shard<const N: usize>(cases: Vec<Case<N>>) -> Vec<Case<N>> {
    let Ok(setting) = std::env::var("REVIEW_T1_SHARD") else {
        return cases;
    };
    let (index, count) = setting
        .split_once('/')
        .and_then(|(i, n)| Some((i.parse::<usize>().ok()?, n.parse::<usize>().ok()?)))
        .filter(|(i, n)| i < n)
        .expect("REVIEW_T1_SHARD is i/n with i below n");
    cases
        .into_iter()
        .enumerate()
        .filter(|(at, _)| at % count == index)
        .map(|(_, case)| case)
        .collect()
}

type Outcome = std::thread::Result<Result<Option<Fq>, EvalError>>;

fn describe(outcome: &Outcome, secret: Fq) -> String {
    match outcome {
        Err(_) => "panicked".into(),
        Ok(Err(error)) => format!("failed with {error:?}"),
        Ok(Ok(None)) => "gave up nothing".into(),
        Ok(Ok(Some(value))) if *value == secret => "gave up the secret".into(),
        Ok(Ok(Some(_))) => "gave up a wrong value".into(),
    }
}

/// Garbles one circuit from `seed`, checks the replayed keys against it, round-trips its table
/// through serialization, and runs every case in parallel. Returns the number of cases and
/// the failures.
fn run<const N: usize>(
    name: &str,
    verifier_key: VerifierKey<N>,
    valid: Vec<Input<N>>,
    extra: Vec<(String, Expect, Input<N>)>,
    seed: [u8; 32],
    rng: &mut StdRng,
) -> (usize, Vec<String>) {
    for input in &valid {
        assert_eq!(verifier_key.pairing(input).unwrap(), Fq12::ONE);
    }
    let garbling = garble(&verifier_key, seed).unwrap();
    let (keys, x, rs) = replay::<N>(seed);
    assert_replayed_keys(&garbling, &keys, &valid[0]);
    for (j, key) in keys.b.iter().enumerate() {
        let g2_part = (key.k.into_group() - cofactor_offset(j).into_group()).into_affine();
        assert_eq!(
            g2_part,
            (G2Projective::generator() * -(x * rs[j])).into_affine()
        );
    }
    let table = Table::<N>::deserialize_compressed(&serialize(&garbling.table)[..]).unwrap();
    assert!(table.has_garbled_shape());

    let mut cases = cases_for(&valid, &keys, x, &rs, rng);
    cases.extend(
        extra
            .into_iter()
            .map(|(name, expect, input)| case(name, expect, &input)),
    );
    let cases = shard(cases);

    let secret = garbling.secret;
    let input_mac_key = &garbling.input_mac_key;
    let table = &table;
    let verifier_key = &verifier_key;
    let failures: Vec<String> = cases
        .par_iter()
        .filter_map(|(case_name, expect, bits)| {
            let outcome: Outcome = catch_unwind(AssertUnwindSafe(|| {
                evaluate_raw(verifier_key, table, input_mac_key, bits)
            }));
            let passed = match (expect, &outcome) {
                (Expect::Nothing, Ok(Ok(None))) => true,
                (Expect::Secret, Ok(Ok(Some(value)))) => *value == secret,
                _ => false,
            };
            (!passed).then(|| format!("{name}: {case_name}: {}", describe(&outcome, secret)))
        })
        .collect();
    println!(
        "T1 {name}: {} cases, {} failures",
        cases.len(),
        failures.len()
    );
    (cases.len(), failures)
}

fn prove_multiply(pk: &ProvingKey<Bn254>, rng: &mut StdRng, a: u64, b: u64) -> Proof<Bn254> {
    let circuit = Multiply {
        a: Some(Fr::from(a)),
        b: Some(Fr::from(b)),
    };
    Groth16::<Bn254>::prove(pk, circuit, rng).unwrap()
}

fn prove_mul_add(pk: &ProvingKey<Bn254>, rng: &mut StdRng, a: u64, b: u64) -> Proof<Bn254> {
    let circuit = MulAdd {
        a: Some(Fr::from(a)),
        b: Some(Fr::from(b)),
    };
    Groth16::<Bn254>::prove(pk, circuit, rng).unwrap()
}

#[test]
fn review_t1_edge_cases() {
    use Expect::{Nothing, Secret};
    let mut seeds = ChaCha20Rng::seed_from_u64(T1_SEED);
    let mut next_seed = move || {
        let mut seed = [0u8; 32];
        seeds.fill_bytes(&mut seed);
        seed
    };
    let mut rng = StdRng::seed_from_u64(T1_SEED);
    let mut total = 0;
    let mut failures = Vec::new();
    let mut record = |(count, found): (usize, Vec<String>)| {
        total += count;
        failures.extend(found);
    };

    // N = 0: a * b = x1, a + b = x2, both folded into the key as constants.
    let (pk, vk) =
        Groth16::<Bn254>::circuit_specific_setup(MulAdd { a: None, b: None }, &mut rng).unwrap();
    let (other_pk, _) =
        Groth16::<Bn254>::circuit_specific_setup(MulAdd { a: None, b: None }, &mut rng).unwrap();
    let constants = [Fr::from(33u64), Fr::from(14u64)].map(PublicInput::Constant);
    let key0 = VerifierKey::<0>::from_groth16(&vk, &constants).unwrap();
    for round in 0..2 {
        let valid = vec![
            proof_input(&prove_mul_add(&pk, &mut rng, 3, 11), []),
            proof_input(&prove_mul_add(&pk, &mut rng, 3, 11), []),
        ];
        let extra = vec![
            (
                "a valid proof of another statement".to_owned(),
                Secret,
                proof_input(&prove_mul_add(&pk, &mut rng, 5, 7), []),
            ),
            (
                "a proof under another key".to_owned(),
                Secret,
                proof_input(&prove_mul_add(&other_pk, &mut rng, 3, 11), []),
            ),
        ];
        record(run(
            &format!("N = 0, circuit {round}"),
            key0,
            valid,
            extra,
            next_seed(),
            &mut rng,
        ));
    }

    // N = 1: a * b = x, with x garbled.
    let (pk, vk) =
        Groth16::<Bn254>::circuit_specific_setup(Multiply { a: None, b: None }, &mut rng).unwrap();
    let (other_pk, _) =
        Groth16::<Bn254>::circuit_specific_setup(Multiply { a: None, b: None }, &mut rng).unwrap();
    let key1 = VerifierKey::<1>::from_groth16(&vk, &[PublicInput::Garbled]).unwrap();
    let x33 = [Fr::from(33u64)];
    for round in 0..2 {
        let valid = vec![
            proof_input(&prove_multiply(&pk, &mut rng, 3, 11), x33),
            proof_input(&prove_multiply(&pk, &mut rng, 3, 11), x33),
        ];
        let other = prove_multiply(&pk, &mut rng, 5, 7);
        let extra = vec![
            (
                "a proof of 35 with x = 33".to_owned(),
                Secret,
                proof_input(&other, x33),
            ),
            (
                "a proof of 35 with x = 35, valid for another statement".to_owned(),
                Nothing,
                proof_input(&other, [Fr::from(35u64)]),
            ),
            (
                "a proof under another key".to_owned(),
                Secret,
                proof_input(&prove_multiply(&other_pk, &mut rng, 3, 11), x33),
            ),
        ];
        record(run(
            &format!("N = 1, circuit {round}"),
            key1,
            valid,
            extra,
            next_seed(),
            &mut rng,
        ));
    }

    // N = 2: a * b = x1, a + b = x2, both garbled.
    let (pk, vk) =
        Groth16::<Bn254>::circuit_specific_setup(MulAdd { a: None, b: None }, &mut rng).unwrap();
    let key2 =
        VerifierKey::<2>::from_groth16(&vk, &[PublicInput::Garbled, PublicInput::Garbled]).unwrap();
    let inputs = [Fr::from(33u64), Fr::from(14u64)];
    let valid = vec![
        proof_input(&prove_mul_add(&pk, &mut rng, 3, 11), inputs),
        proof_input(&prove_mul_add(&pk, &mut rng, 3, 11), inputs),
    ];
    let other = prove_mul_add(&pk, &mut rng, 5, 7);
    let extra = vec![
        (
            "a proof of 35, 12 with x = 33, 14".to_owned(),
            Secret,
            proof_input(&other, inputs),
        ),
        (
            "a proof of 35, 12 with its own inputs, valid for another statement".to_owned(),
            Nothing,
            proof_input(&other, [Fr::from(35u64), Fr::from(12u64)]),
        ),
    ];
    record(run("N = 2, circuit 0", key2, valid, extra, next_seed(), &mut rng));

    println!("T1: {total} cases, {} failures", failures.len());
    for failure in failures.iter().take(40) {
        println!("T1 failure: {failure}");
    }
    assert!(failures.is_empty(), "{} of {total} cases failed", failures.len());
}
