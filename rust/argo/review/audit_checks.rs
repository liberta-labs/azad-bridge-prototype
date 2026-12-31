//! Computations for the azad-btc audit of failed evaluations
//! (rust/argo/failed-evaluation-audit.md in that project). They use public constants only, and settle
//! two things for a correctly built table: that no pairing the evaluator computes can report a
//! degenerate value, and that one input can make at most one replica of the subgroup check
//! ambiguous. Add this file as a module of `e2e_tests`, beside the review's checks.
#![allow(unused_imports)]

use ark_bn254::{Config, Fq, Fq2, Fr, G1Affine, G2Affine, G2Projective, g1, g2};
use ark_ec::{
    AffineRepr, CurveGroup, PrimeGroup,
    bn::{BnConfig, G2Prepared},
    short_weierstrass::{Affine, SWCurveConfig},
};
use ark_ff::{AdditiveGroup, BigInteger, Field, PrimeField, UniformRand, Zero};
use ark_std::rand::{SeedableRng as StdSeedableRng, rngs::StdRng};
use num_bigint::BigUint;

use crate::{
    garble::{bilinear::pairing::GENERATOR_EXPONENT, groth16_verifier::KAPPA_B},
    mac::endo::{Endo, EndoScalar},
    utils::{constants::R_MUL_COFACTOR_GENERATOR, group::checked_multi_pairing},
};

/// The prime factors of the cofactor of G2 in E'(Fp2), which is 2p - r.
const COFACTOR_FACTORS: [&str; 4] = [
    "10069",
    "5864401",
    "1875725156269",
    "197620364512881247228717050342013327560683201906968909",
];

fn big(n: u64) -> BigUint {
    BigUint::from(n)
}

fn mul(point: &G2Affine, k: &BigUint) -> G2Affine {
    point.mul_bigint(k.to_u64_digits()).into_affine()
}

/// The endomorphism the Miller loop's last two steps use: Frobenius, carried to the twist.
fn psi(q: G2Affine) -> G2Affine {
    let (mut x, mut y) = (q.x, q.y);
    x.frobenius_map_in_place(1);
    x *= Config::TWIST_MUL_BY_Q_X;
    y.frobenius_map_in_place(1);
    y *= Config::TWIST_MUL_BY_Q_Y;
    G2Affine::new_unchecked(x, y)
}

/// Miller-Rabin with twelve fixed bases.
fn is_probable_prime(n: &BigUint) -> bool {
    let (zero, one, two) = (big(0), big(1), big(2));
    let bases = [2u64, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37];
    if n < &two {
        return false;
    }
    for base in bases {
        if n == &big(base) {
            return true;
        }
        if n % big(base) == zero {
            return false;
        }
    }
    let n1 = n - &one;
    let mut d = n1.clone();
    let mut s = 0;
    while &d % &two == zero {
        d /= &two;
        s += 1;
    }
    'base: for base in bases {
        let mut x = big(base).modpow(&d, n);
        if x == one || x == n1 {
            continue;
        }
        for _ in 1..s {
            x = x.modpow(&two, n);
            if x == n1 {
                continue 'base;
            }
        }
        return false;
    }
    true
}

struct Setting {
    p: BigUint,
    r: BigUint,
    /// The order of the cofactor group, with its prime factors, smallest first.
    cofactor: BigUint,
    factors: Vec<BigUint>,
    /// The Miller loop's count, 6x + 2.
    loop_count: BigUint,
    /// The point every B mask's cofactor offset is a multiple of.
    offset: G2Affine,
}

fn setting() -> Setting {
    let p = BigUint::from_bytes_le(&Fq::MODULUS.to_bytes_le());
    let r = BigUint::from_bytes_le(&Fr::MODULUS.to_bytes_le());
    let cofactor = &p + &p - &r;
    let factors: Vec<BigUint> = COFACTOR_FACTORS.iter().map(|f| f.parse().unwrap()).collect();
    assert_eq!(factors.iter().fold(big(1), |product, f| product * f), cofactor);
    assert!(factors.iter().all(is_probable_prime));
    // Neither 2 nor 3 divides the cofactor, so multiplying by 2 or 3 moves no cofactor point
    // to the identity, and no endomorphism of norm 1, 3 or 4 does either.
    assert!(&cofactor % big(2) != big(0) && &cofactor % big(3) != big(0));

    let mut loop_count = big(0);
    let mut negative = big(0);
    for (i, digit) in Config::ATE_LOOP_COUNT.iter().enumerate() {
        match digit {
            1 => loop_count += big(1) << i,
            -1 => negative += big(1) << i,
            _ => {}
        }
    }
    loop_count -= negative;
    assert_eq!(loop_count, big(Config::X[0]) * big(6) + big(2));
    assert!(!Config::X_IS_NEGATIVE);

    let offset = *R_MUL_COFACTOR_GENERATOR;
    assert!(offset.is_on_curve() && !offset.is_zero());
    assert!(mul(&offset, &cofactor).is_zero());
    Setting { p, r, cofactor, factors, loop_count, offset }
}

/// A pairing reports a degenerate value only when the Miller loop's output is zero. In the
/// locked ark-ec, that takes a line that is zero at the G1 point, which for a G1 point with
/// nonzero coordinates happens only when a step adds a point to itself or to the identity:
///
/// - in the loop, some multiple n of the G2 argument Q with 0 < n <= 6x + 3 is the identity;
/// - at the first of the last two steps, [6x + 2]Q = psi(Q);
/// - at the last step, [6x + 2]Q + psi(Q) + psi^2(Q) is the identity.
///
/// This checks that none of them can happen for the points the evaluator pairs: points of G2,
/// and the wrong-sign candidates of B's MAC, which are a point of G2 plus the fixed cofactor
/// point -2 * 3^i * offset of replica i.
#[test]
fn audit_no_pairing_is_degenerate() {
    let s = setting();
    let Setting { p, r, cofactor, factors, loop_count, offset } = &s;

    // Every G1 point but the identity has nonzero coordinates: y = 0 would be a point of
    // order 2 in a group of odd prime order, and x = 0 needs 3 to be a square.
    assert_eq!(<g1::Config as SWCurveConfig>::COEFF_B, Fq::from(3u64));
    assert!(Fq::from(3u64).legendre().is_qnr());

    // `psi` here is the map the Miller loop uses: on G2 it multiplies by p.
    let h = G2Affine::generator();
    assert_eq!(psi(h), mul(&h, &(p % r)));

    // Points of G2 have order r, far above the loop's count, and psi multiplies them by p.
    assert!(r > &(loop_count + big(1)));
    assert!((loop_count + r - p % r) % r != big(0));
    assert!((loop_count + p + p * p) % r != big(0));

    // The offset's order has the cofactor's large prime factor, far above the loop's count,
    // so no multiple up to 6x + 3 of a point with a cofactor part of that order is the
    // identity.
    let large = &factors[3];
    assert!(large > &(loop_count + big(1)));
    assert!(!mul(offset, &(cofactor / large)).is_zero());
    let components: Vec<bool> = factors.iter().map(|f| !mul(offset, &(cofactor / f)).is_zero()).collect();
    println!("the offset has a part of each prime order of the cofactor: {components:?}");

    // The last two steps, on the cofactor part of each replica's wrong-sign candidate.
    let mut rng = StdRng::seed_from_u64(0xa2ad);
    let mut pairings = 0;
    let mut lines = 0;
    for i in 0..KAPPA_B {
        let multiple = big(2) * big(GENERATOR_EXPONENT as u64).pow(i as u32);
        let c = -mul(offset, &multiple);
        let t1 = mul(&c, loop_count);
        let (q1, q2) = (psi(c), psi(psi(c)));
        assert!(q1.is_on_curve() && q2.is_on_curve());
        assert_ne!(t1, q1, "replica {i}: [6x + 2]Q = psi(Q)");
        assert!(!(t1 + q1 + q2).is_zero(), "replica {i}: the last step adds a point to itself");

        // And directly: the bare cofactor point, and the same with a G2 part, each with the
        // generator of G1 and a random point of it.
        for g in [G2Affine::identity(), G2Affine::rand(&mut rng), G2Affine::rand(&mut rng)] {
            let candidate = (g + c).into_affine();
            // A line is (c0 * y, c1 * x, c2) at the G1 point (x, y). With c0 or c2 nonzero it
            // is nonzero at every G1 point, so the candidate pairs with all of them.
            let prepared = G2Prepared::<Config>::from(candidate);
            assert!(prepared.ell_coeffs.iter().all(|(c0, _, c2)| !c0.is_zero() || !c2.is_zero()));
            lines += prepared.ell_coeffs.len();
            for a in [G1Affine::generator(), G1Affine::rand(&mut rng)] {
                checked_multi_pairing([a], [candidate]).expect("a wrong-sign candidate pairs");
                pairings += 1;
            }
        }
    }
    println!("no degenerate value: {KAPPA_B} replicas, {lines} lines nonzero at every G1 point, {pairings} pairings");
}

/// The subgroup check drops replica i when the wrong sign of B's MAC also decodes, to another
/// multiplier than the right one. That takes (phi + psi)(rB) = -2 * 3^i * (r * offset) for the
/// replica's multiplier phi and another multiplier psi. Two replicas i < j dropped by one B
/// would give (s_j - 3^(j - i) * s_i)(r * offset) = identity for two such sums s_i and s_j,
/// since 2 and 3 are invertible in the cofactor group. This checks that no two sums and no
/// distance do, so one input drops at most one replica, which the checksum repairs.
#[test]
fn audit_subgroup_check_drops_at_most_one_replica() {
    let s = setting();
    let base = mul(&s.offset, &s.r);
    assert!(!base.is_zero());

    let images: Vec<G2Affine> = EndoScalar::<g2::Config>::iter().iter().map(|phi| phi.endo(base)).collect();
    assert_eq!(images.len(), 7);
    let mut sums = Vec::new();
    let mut opposite = 0;
    for a in 0..images.len() {
        for b in a + 1..images.len() {
            // The seven multipliers send a cofactor point to seven different points.
            assert_ne!(images[a], images[b]);
            let sum = (images[a] + images[b]).into_affine();
            if sum.is_zero() {
                opposite += 1;
            } else {
                sums.push(sum);
            }
        }
    }
    // Only a multiplier and its negative add up to nothing: three pairs.
    assert_eq!(opposite, 3);

    let mut compared = 0;
    for distance in 1..KAPPA_B {
        let scale = big(GENERATOR_EXPONENT as u64).pow(distance as u32);
        for s_i in &sums {
            let scaled = mul(s_i, &scale);
            for s_j in &sums {
                assert_ne!(*s_j, scaled, "two replicas {distance} apart can be dropped together");
                compared += 1;
            }
        }
    }
    println!("at most one replica dropped: {} sums, {compared} comparisons", sums.len());
}
