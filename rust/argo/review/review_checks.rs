//! Checks written for the azad-btc review of this pull request, for its findings 1 to 3.
//! Each prints what it observed instead of asserting it, so the same file runs on the
//! reviewed commit and on a copy with a decoder fix.
#![allow(unused_imports)]

use std::collections::HashMap;

use ark_bn254::{Fq, Fq12, Fr, G1Affine, G2Affine, G2Projective, g2};
use ark_ec::{AffineRepr, CurveGroup, PrimeGroup};
use ark_ff::{AdditiveGroup, Field, UniformRand, Zero};
use ark_serialize::CanonicalSerialize;
use ark_std::rand::{SeedableRng as StdSeedableRng, rngs::StdRng};
use num_bigint::{BigInt as NumBigInt, Sign};
use rand_chacha::ChaCha20Rng;
use rand_core::SeedableRng;

use super::{
    SEED, deserialize, doubling_inputs, evaluate_table, fixture, off_subgroup_twist_point,
    seed_bytes, serialize, with_b, with_c,
};
use crate::{
    garble::{
        Circuit, Nonce,
        bilinear::pairing::GENERATOR_EXPONENT,
        g2_subgroup_check,
        groth16_verifier::{GID, InputMacKey, KAPPA_B, Table},
    },
    mac::{
        MacKey, Random,
        endo::{Endo, EndoMacFq12, EndoMacKey, EndoMacKeyG2, EndoScalar},
    },
    utils::{
        constants::R_MUL_COFACTOR_GENERATOR, error::EvalError, group::checked_multi_pairing,
    },
};

fn outcome(result: Result<Option<Fq>, EvalError>, secret: Fq) -> String {
    match result {
        Ok(Some(value)) if value == secret => "gives up the secret".to_owned(),
        Ok(Some(_)) => "gives up a WRONG value".to_owned(),
        Ok(None) => "gives up nothing".to_owned(),
        Err(error) => format!("fails with {error:?}"),
    }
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

/// A copy of the fixture's table whose conditional reveal has replica `j` of its
/// MAC of one changed, so that replica `j` matches no candidate. It stands in for
/// any second lost replica.
fn table_losing_replica(j: usize) -> Table {
    let f = fixture();
    let mut table = deserialize(&serialize(&f.garbling.table));
    let one = *table.conditional_reveal.one_mac.value[j];
    table.conditional_reveal.one_mac.value[j] = EndoMacFq12::from(one.double());
    table
}

#[test]
fn review_finding_1_free_drop_in_final_check() {
    let f = fixture();
    let secret = f.garbling.secret;
    let C: G1Affine = f.proof.C.into();
    let ordinary_invalid = with_c(&f.proof, (C + G1Affine::generator()).into_affine());
    println!(
        "finding 1: ordinary invalid proof, untouched table: {}",
        outcome(
            evaluate_table(
                &f.verifier_key,
                &f.garbling.table,
                &f.garbling.input_mac_key,
                &ordinary_invalid
            ),
            secret
        )
    );
    for &(i, c) in doubling_inputs(&f.keys.c).iter().take(2) {
        let cancelled = with_c(&f.proof, -c);
        println!(
            "finding 1: C cancellation at replica {i}, untouched table: {}",
            outcome(
                evaluate_table(
                    &f.verifier_key,
                    &f.garbling.table,
                    &f.garbling.input_mac_key,
                    &cancelled
                ),
                secret
            )
        );
        for j in [(i + 1) % KAPPA_B, (i + 23) % KAPPA_B, KAPPA_B - 1] {
            if j == i {
                continue;
            }
            let table = table_losing_replica(j);
            let lost_only = evaluate_table(
                &f.verifier_key,
                &table,
                &f.garbling.input_mac_key,
                &ordinary_invalid,
            );
            let both = evaluate_table(&f.verifier_key, &table, &f.garbling.input_mac_key, &cancelled);
            println!(
                "finding 1:   replica {j} lost, ordinary invalid proof: {}",
                outcome(lost_only, secret)
            );
            println!(
                "finding 1:   replica {j} lost, C cancellation at {i}: {}",
                outcome(both, secret)
            );
        }
    }
}

#[test]
fn review_finding_1_free_drop_in_subgroup_check() {
    let mut rng = StdRng::seed_from_u64(1);
    let secret = Fq::rand(&mut rng);

    // Checksummed multipliers and masks with the verifier's cofactor offsets.
    let phis = EndoScalar::<g2::Config>::sample_endoscalars_with_checksum::<KAPPA_B>(&mut rng);
    let keys: Vec<EndoMacKeyG2> = phis
        .into_iter()
        .enumerate()
        .map(|(i, phi)| EndoMacKey {
            phi,
            k_scalar: None,
            k: (G2Affine::rand(&mut rng) + cofactor_offset(i)).into_affine(),
        })
        .collect();
    let keys: [EndoMacKeyG2; KAPPA_B] = keys.try_into().unwrap_or_else(|_| panic!());
    let table = g2_subgroup_check::Table::garble(&mut Nonce::new(), &mut rng, Some(secret), &keys)
        .unwrap()
        .0;
    let evaluate = |table: &g2_subgroup_check::Table, B: G2Affine| {
        let mac = keys.encode(&B);
        table
            .evaluate(&mut Nonce::new(), &B, &mac)
            .map(|(value, _)| Some(value))
    };

    let ordinary = off_subgroup_twist_point(&mut rng);
    let (i, cancelled) = keys
        .iter()
        .enumerate()
        .find_map(|(i, key)| preimage(&key.phi, -key.k).map(|B| (i, B)))
        .unwrap();
    println!(
        "finding 1: subgroup check, ordinary B outside G2: {}",
        outcome(evaluate(&table, ordinary), secret)
    );
    println!(
        "finding 1: subgroup check, B cancellation at replica {i}: {}",
        outcome(evaluate(&table, cancelled), secret)
    );
    for j in [(i + 1) % KAPPA_B, (i + 23) % KAPPA_B, KAPPA_B - 1] {
        if j == i {
            continue;
        }
        let mut lossy = g2_subgroup_check::Table {
            enc_s: table.enc_s,
            r_ks: table.r_ks.clone(),
        };
        lossy.r_ks[j] = (lossy.r_ks[j] + lossy.r_ks[j]).into_affine();
        println!(
            "finding 1:   subgroup replica {j} lost, ordinary B: {}",
            outcome(evaluate(&lossy, ordinary), secret)
        );
        println!(
            "finding 1:   subgroup replica {j} lost, B cancellation at {i}: {}",
            outcome(evaluate(&lossy, cancelled), secret)
        );
    }
}

/// The DDH secret x and the r_i of the fixture's garbling, replayed from its seed.
fn ddh_secret_and_rs() -> (Fr, [Fr; KAPPA_B]) {
    let mut rng = ChaCha20Rng::from_seed(seed_bytes(SEED));
    while Fq::rand(&mut rng).is_zero() {}
    InputMacKey::<1>::random_key(&mut rng);
    GID::random(&mut rng);
    let rs: [Fr; KAPPA_B] = std::array::from_fn(|_| Fr::rand(&mut rng));
    let x = Fr::rand(&mut rng);
    (x, rs)
}

#[test]
fn review_finding_2_b_that_cancels_its_g2_part() {
    let f = fixture();
    let secret = f.garbling.secret;
    let (x, rs) = ddh_secret_and_rs();

    for (j, key) in f
        .keys
        .b
        .iter()
        .enumerate()
        .filter(|(_, key)| !matches!(key.phi, EndoScalar::NegInf(_)))
        .take(3)
    {
        // The G2 part of the j-th B mask is -x r_j H, so phi_j(B) = x r_j H cancels it.
        let target = (G2Projective::generator() * (x * rs[j])).into_affine();
        let B = preimage(&key.phi, target).unwrap();
        let offset = cofactor_offset(j);
        println!(
            "finding 2: replica {j}: B in G2 {}, its MAC there is the bare offset {}",
            B.is_on_curve() && B.is_in_correct_subgroup_assuming_on_curve(),
            *key.encode(&B) == offset
        );
        let with_new_b = with_b(&f.proof, B);
        println!(
            "finding 2:   that B alone: {}",
            outcome(
                evaluate_table(
                    &f.verifier_key,
                    &f.garbling.table,
                    &f.garbling.input_mac_key,
                    &with_new_b
                ),
                secret
            )
        );
        let (i, c) = doubling_inputs(&f.keys.c)
            .into_iter()
            .find(|(i, _)| *i != j)
            .unwrap();
        println!(
            "finding 2:   that B with C cancellation at replica {i}: {}",
            outcome(
                evaluate_table(
                    &f.verifier_key,
                    &f.garbling.table,
                    &f.garbling.input_mac_key,
                    &with_c(&with_new_b, -c)
                ),
                secret
            )
        );

        // The wrong-sign candidate at replica j is the bare cofactor point -2 offset.
        let wrong = (-(offset + offset)).into_affine();
        let mut rng = StdRng::seed_from_u64(j as u64);
        let proof_a: G1Affine = f.proof.A.into();
        for (name, A) in [
            ("the proof's A", proof_a),
            ("a random A", G1Affine::rand(&mut rng)),
        ] {
            let value = match checked_multi_pairing([A], [wrong]) {
                Ok(value) if value == Fq12::ONE => "one".to_owned(),
                Ok(_) => "a value other than one".to_owned(),
                Err(error) => format!("error {error:?}"),
            };
            println!("finding 2:   pairing of {name} with -2 offset: {value}");
        }
    }
}

#[test]
fn review_finding_3_subgroup_offsets() {
    let primes = [
        NumBigInt::from(10069u32),
        NumBigInt::from(5864401u32),
        NumBigInt::new(Sign::Plus, vec![3119415213, 436]),
        NumBigInt::new(
            Sign::Plus,
            vec![
                2383251789, 2607680309, 252471992, 3923425572, 1462367600, 135217,
            ],
        ),
    ];
    let phis = EndoScalar::<g2::Config>::iter();

    // values[k][m * 49 + c]: (phi_a + phi_b)(3^m g_k) for c = 7a + b, or None if zero.
    let mut values: Vec<Vec<Option<Vec<u8>>>> = Vec::new();
    for k in 0..primes.len() {
        let cofactor: NumBigInt = primes
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != k)
            .map(|(_, p)| p.clone())
            .product();
        let g = R_MUL_COFACTOR_GENERATOR
            .mul_bigint(cofactor.to_u64_digits().1)
            .into_affine();
        let order_divides = g.mul_bigint(primes[k].to_u64_digits().1).is_zero();
        println!(
            "finding 3: component {k}, prime {}: nonzero {}, order divides the prime {}",
            primes[k],
            !g.is_zero(),
            order_divides
        );

        let mut row = Vec::with_capacity(KAPPA_B * 49);
        for m in 0..KAPPA_B {
            let base = g
                .mul_bigint(
                    NumBigInt::from(GENERATOR_EXPONENT)
                        .pow(m as u32)
                        .to_u64_digits()
                        .1,
                )
                .into_affine();
            let images: Vec<G2Affine> = phis.iter().map(|phi| phi.endo(base)).collect();
            for a in 0..7 {
                for b in 0..7 {
                    let sum = (images[a] + images[b]).into_affine();
                    row.push(if sum.is_zero() {
                        None
                    } else {
                        let mut bytes = Vec::new();
                        sum.serialize_compressed(&mut bytes).unwrap();
                        Some(bytes)
                    });
                }
            }
        }
        values.push(row);
    }

    // A coincidence between two different offsets on one component is what the
    // existing test_generator asserts never happens, on every component.
    for (k, row) in values.iter().enumerate() {
        let mut buckets: HashMap<&Vec<u8>, Vec<usize>> = HashMap::new();
        for (index, value) in row.iter().enumerate() {
            if let Some(bytes) = value {
                buckets.entry(bytes).or_default().push(index / 49);
            }
        }
        let coincidences: usize = buckets
            .values()
            .map(|offsets| {
                let mut count = 0;
                for (x, m1) in offsets.iter().enumerate() {
                    for m2 in &offsets[x + 1..] {
                        if m1 != m2 {
                            count += 1;
                        }
                    }
                }
                count
            })
            .sum();
        println!("finding 3: component {k}: coincidences between different offsets: {coincidences}");
    }

    // Two replicas can be ambiguous together only if the same coincidence holds on
    // all four components at once, each value nonzero.
    let mut combined: HashMap<Vec<u8>, Vec<usize>> = HashMap::new();
    for index in 0..KAPPA_B * 49 {
        if values.iter().all(|row| row[index].is_some()) {
            let key: Vec<u8> = values
                .iter()
                .flat_map(|row| row[index].clone().unwrap())
                .collect();
            combined.entry(key).or_default().push(index / 49);
        }
    }
    let dangerous: usize = combined
        .values()
        .map(|offsets| {
            offsets
                .iter()
                .enumerate()
                .map(|(x, m1)| offsets[x + 1..].iter().filter(|m2| *m2 != m1).count())
                .sum::<usize>()
        })
        .sum();
    println!("finding 3: coincidences on all four components at once: {dangerous}");
}
