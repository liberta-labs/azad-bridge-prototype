//! SP1's Groth16 verifying key and proofs, read into arkworks types.
//!
//! SP1 makes its final proof with gnark, which writes points its own way: big-endian
//! coordinates, and for a compressed point two flag bits at the top of the first byte. Argo's
//! code takes an arkworks key, so this crate is the converter between the two (SPEC.md
//! section 12, stage 2).
//!
//! An SP1 proof has five public inputs. A circuit folds all five into its key, so the proof
//! itself carries none (SPEC.md section 8, settled).

use ark_bn254::{Bn254, Fq, Fq2, Fr, G1Affine, G2Affine};
use ark_ec::{short_weierstrass::Affine, AffineRepr};
use ark_ff::{BigInteger, PrimeField};
use ark_groth16::{Proof, VerifyingKey};
use sha2::{Digest, Sha256};

/// The top two bits of a compressed point's first byte say how to read it.
const FLAG_MASK: u8 = 0b11 << 6;
const INFINITY: u8 = 0b01 << 6;
const SMALLEST_Y: u8 = 0b10 << 6;
const LARGEST_Y: u8 = 0b11 << 6;

/// A coordinate is 32 bytes.
const FIELD: usize = 32;
/// Where the parts of a key start. The two G1 points between them are not used to verify.
const ALPHA_G1: usize = 0;
const BETA_G2: usize = 64;
const GAMMA_G2: usize = 128;
const DELTA_G2: usize = 224;
const INPUT_COUNT: usize = 288;
const INPUT_POINTS: usize = 292;

/// An SP1 proof as it is posted: four bytes that name the key, then three public inputs, then
/// the proof's points.
pub const PROOF_BYTES: usize = 4 + 3 * FIELD + 8 * FIELD;

/// SP1 6.10.0's Groth16 verifying key, in gnark's encoding. It is the key circuits are built for
/// (SPEC.md section 12, "Stage 2 build order", step 5), so a proof has to be made by a prover of a
/// release that carries this key.
pub const KEY_BYTES: &[u8] = include_bytes!("../fixtures/sp1-v6.10-groth16-vk.bin");

/// The root of SP1 6.10.0's recursion keys, which a proof under [`KEY_BYTES`] carries as its fourth
/// public input. SP1's own verifiers refuse a proof that carries another.
pub const RECURSION_ROOT: [u8; FIELD] = [
    0x00, 0x2f, 0x85, 0x0e, 0xe9, 0x98, 0x97, 0x4d, 0x6c, 0xc0, 0x0e, 0x50, 0xcd, 0x08, 0x14, 0xb0, 0x98, 0xc0, 0x5b,
    0xfa, 0xde, 0x46, 0x6d, 0x28, 0x57, 0x32, 0x40, 0xd0, 0x57, 0xf2, 0x53, 0x52,
];

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The bytes end before the value does.
    TooShort,
    /// A coordinate is not below the field's modulus.
    NotCanonical,
    /// A compressed point has flag bits that mean nothing.
    BadFlag,
    /// The coordinates are not a point of the curve's group.
    NotInGroup,
    /// The proof was made with another key than the one given.
    WrongKey,
}

/// SP1's Groth16 verifying key.
pub fn verifying_key(bytes: &[u8]) -> Result<VerifyingKey<Bn254>, Error> {
    let count = u32::from_be_bytes(take(bytes, INPUT_COUNT)?) as usize;
    let gamma_abc_g1 = (0..count)
        .map(|i| g1_compressed(&take(bytes, INPUT_POINTS + i * FIELD)?))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(VerifyingKey {
        alpha_g1: g1_compressed(&take(bytes, ALPHA_G1)?)?,
        beta_g2: g2_compressed(&take(bytes, BETA_G2)?)?,
        gamma_g2: g2_compressed(&take(bytes, GAMMA_G2)?)?,
        delta_g2: g2_compressed(&take(bytes, DELTA_G2)?)?,
        gamma_abc_g1,
    })
}

/// A posted SP1 proof, taken apart.
pub struct PostedProof {
    pub proof: Proof<Bn254>,
    pub exit_code: [u8; FIELD],
    pub recursion_root: [u8; FIELD],
    pub nonce: [u8; FIELD],
}

/// Reads a posted proof, and refuses one made with another key than `key_bytes`: a proof
/// starts with the first four bytes of its key's SHA-256.
pub fn posted_proof(bytes: &[u8], key_bytes: &[u8]) -> Result<PostedProof, Error> {
    if bytes.len() != PROOF_BYTES {
        return Err(Error::TooShort);
    }
    if bytes[..4] != Sha256::digest(key_bytes)[..4] {
        return Err(Error::WrongKey);
    }
    let points = &bytes[4 + 3 * FIELD..];
    Ok(PostedProof {
        exit_code: take(bytes, 4)?,
        recursion_root: take(bytes, 4 + FIELD)?,
        nonce: take(bytes, 4 + 2 * FIELD)?,
        proof: Proof {
            a: g1(&take(points, 0)?, &take(points, FIELD)?)?,
            // gnark writes the second part of an extension-field coordinate first.
            b: g2(
                Fq2::new(fq(&take(points, 3 * FIELD)?)?, fq(&take(points, 2 * FIELD)?)?),
                Fq2::new(fq(&take(points, 5 * FIELD)?)?, fq(&take(points, 4 * FIELD)?)?),
            )?,
            c: g1(&take(points, 6 * FIELD)?, &take(points, 7 * FIELD)?)?,
        },
    })
}

/// The five public inputs of an SP1 proof, in the key's order: the program's key, the hash of
/// what the program committed, the exit code, the root of SP1's recursion keys, and the nonce.
pub fn public_inputs(program_key: &[u8; FIELD], committed: &[u8], posted: &PostedProof) -> [Fr; 5] {
    [
        Fr::from_be_bytes_mod_order(program_key),
        Fr::from_be_bytes_mod_order(&committed_digest(committed)),
        Fr::from_be_bytes_mod_order(&posted.exit_code),
        Fr::from_be_bytes_mod_order(&posted.recursion_root),
        Fr::from_be_bytes_mod_order(&posted.nonce),
    ]
}

/// The five public inputs a circuit folds into its key (SPEC.md section 8, settled): those of a
/// proof under [`KEY_BYTES`] that the program with `program_key` ran to its end, with an exit code
/// of zero, and committed `committed`. The nonce is zero, which is what SP1's GPU prover puts in
/// every proof it makes.
pub fn folded_inputs(program_key: &[u8; FIELD], committed: &[u8]) -> [Fr; 5] {
    [
        Fr::from_be_bytes_mod_order(program_key),
        Fr::from_be_bytes_mod_order(&committed_digest(committed)),
        Fr::from(0u64),
        Fr::from_be_bytes_mod_order(&RECURSION_ROOT),
        Fr::from(0u64),
    ]
}

impl PostedProof {
    /// Whether the three public inputs the proof carries are the ones [`folded_inputs`] folds into
    /// a circuit. A circuit takes a proof that carries any other as invalid.
    pub fn carries_the_folded_inputs(&self) -> bool {
        self.exit_code == [0; FIELD] && self.recursion_root == RECURSION_ROOT && self.nonce == [0; FIELD]
    }
}

/// SHA-256 of what a program committed, with its top three bits cleared so it fits the field.
pub fn committed_digest(committed: &[u8]) -> [u8; FIELD] {
    let mut digest: [u8; FIELD] = Sha256::digest(committed).into();
    digest[0] &= 0b0001_1111;
    digest
}

fn take<const N: usize>(bytes: &[u8], at: usize) -> Result<[u8; N], Error> {
    bytes.get(at..at + N).and_then(|slice| slice.try_into().ok()).ok_or(Error::TooShort)
}

/// A big-endian coordinate, which has to be below the modulus.
fn fq(bytes: &[u8; FIELD]) -> Result<Fq, Error> {
    let value = Fq::from_be_bytes_mod_order(bytes);
    if value.into_bigint().to_bytes_be() != bytes {
        return Err(Error::NotCanonical);
    }
    Ok(value)
}

fn g1(x: &[u8; FIELD], y: &[u8; FIELD]) -> Result<G1Affine, Error> {
    in_group(G1Affine::new_unchecked(fq(x)?, fq(y)?))
}

fn g2(x: Fq2, y: Fq2) -> Result<G2Affine, Error> {
    in_group(G2Affine::new_unchecked(x, y))
}

fn in_group<P: ark_ec::short_weierstrass::SWCurveConfig>(point: Affine<P>) -> Result<Affine<P>, Error> {
    if point.is_on_curve() && point.is_in_correct_subgroup_assuming_on_curve() {
        Ok(point)
    } else {
        Err(Error::NotInGroup)
    }
}

/// A compressed G1 point: its x coordinate, and in the flag bits which of the two y it has.
fn g1_compressed(bytes: &[u8; FIELD]) -> Result<G1Affine, Error> {
    let mut x = *bytes;
    x[0] &= !FLAG_MASK;
    match bytes[0] & FLAG_MASK {
        INFINITY => Ok(G1Affine::zero()),
        flag @ (SMALLEST_Y | LARGEST_Y) => G1Affine::get_point_from_x_unchecked(fq(&x)?, flag == LARGEST_Y)
            .ok_or(Error::NotInGroup)
            .and_then(in_group),
        _ => Err(Error::BadFlag),
    }
}

/// A compressed G2 point. The second part of its x coordinate comes first and carries the flag.
fn g2_compressed(bytes: &[u8; 2 * FIELD]) -> Result<G2Affine, Error> {
    let mut c1: [u8; FIELD] = take(bytes, 0)?;
    let c0: [u8; FIELD] = take(bytes, FIELD)?;
    let flag = c1[0] & FLAG_MASK;
    c1[0] &= !FLAG_MASK;
    match flag {
        INFINITY => Ok(G2Affine::zero()),
        SMALLEST_Y | LARGEST_Y => G2Affine::get_point_from_x_unchecked(Fq2::new(fq(&c0)?, fq(&c1)?), flag == LARGEST_Y)
            .ok_or(Error::NotInGroup)
            .and_then(in_group),
        _ => Err(Error::BadFlag),
    }
}
