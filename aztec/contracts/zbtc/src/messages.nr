// The contents of the messages zBTC exchanges with the portal on L1, the hashes a burn carries for a
// cancel, the public log a burn posts, and the burn's checks. The portal builds the messages' bytes in
// Solidity (`ZbtcMessagesLib`), and zBTC's client reads the log (`aztec/client/burns.ts`), so a change
// here is a change there.

use aztec::{
    hash::compute_secret_hash,
    protocol::{constants::PRIVATE_LOG_CIPHERTEXT_LEN, hash::{poseidon2_hash_with_separator, sha256_to_field}},
};

/// The longest standard output script a burn may name: SegWit version 0 script hash or Taproot.
pub global MAX_SCRIPT_LEN: u32 = 34;

global MINT_TAG_LEN: u32 = 18;
global REFUND_TAG_LEN: u32 = 20;
global BURN_TAG_LEN: u32 = 18;

/// The separator of the cancel key's hash: the bytes "azad-btc/zbtc/cancel" read as one number, apart from
/// Aztec's own separators, so the cancel key is no other hash of the secret.
pub global CANCEL_KEY_SEPARATOR: Field = 0x617a61642d6274632f7a6274632f63616e63656c;

/// The content of the portal's mint message for one unit: the tag "azad-btc/zbtc/mint", then the unit in
/// satoshis as 8 big-endian bytes, hashed with SHA-256 into a field.
///
/// The unit is in the content, so a portal and a token deployed with different units cannot claim each
/// other's messages.
pub fn mint_content(unit: u64) -> Field {
    let tag: [u8; MINT_TAG_LEN] = "azad-btc/zbtc/mint".as_bytes();
    let unit_bytes: [u8; 8] = (unit as Field).to_be_bytes();
    let mut bytes = [0 as u8; MINT_TAG_LEN + 8];
    for i in 0..MINT_TAG_LEN {
        bytes[i] = tag[i];
    }
    for i in 0..8 {
        bytes[MINT_TAG_LEN + i] = unit_bytes[i];
    }
    sha256_to_field(bytes)
}

/// The content of the portal's refund message: the tag "azad-btc/zbtc/refund", then the amount in satoshis
/// as 8 big-endian bytes, hashed with SHA-256 into a field. A refund is the unit of a cancelled withdrawal
/// with the reservation bonds its request collected, or the bonds alone once its payment is proven, so
/// its amount varies and its tag keeps it apart from a mint.
pub fn refund_content(amount: u64) -> Field {
    let tag: [u8; REFUND_TAG_LEN] = "azad-btc/zbtc/refund".as_bytes();
    let amount_bytes: [u8; 8] = (amount as Field).to_be_bytes();
    let mut bytes = [0 as u8; REFUND_TAG_LEN + 8];
    for i in 0..REFUND_TAG_LEN {
        bytes[i] = tag[i];
    }
    for i in 0..8 {
        bytes[REFUND_TAG_LEN + i] = amount_bytes[i];
    }
    sha256_to_field(bytes)
}

/// The cancel key a burn's secret gives: Poseidon2 of the secret under `CANCEL_KEY_SEPARATOR`. A cancel
/// shows it on L1, and it tells nothing of the secret, which alone claims the refund (SPEC.md section 8,
/// settled).
pub fn cancel_key(secret: Field) -> Field {
    poseidon2_hash_with_separator([secret], CANCEL_KEY_SEPARATOR)
}

/// The refund hash a burn's secret gives: SHA-256 of the cancel key as 32 big-endian bytes, which the
/// portal checks at a cancel. It is a full SHA-256, so it is carried as bytes and not as a field.
pub fn refund_hash(secret: Field) -> [u8; 32] {
    let key: [u8; 32] = cancel_key(secret).to_be_bytes();
    sha256::digest(key)
}

/// Aztec's hash of a burn's secret, under which the portal sends the burn's refunds.
pub fn refund_secret_hash(secret: Field) -> Field {
    compute_secret_hash([secret])
}

/// The content of a burn's message to the portal: the tag "azad-btc/zbtc/burn", the operator's fee in
/// satoshis as 8 big-endian bytes, the script's length as one byte, the script padded with zeros to
/// `MAX_SCRIPT_LEN` bytes, the refund hash, and Aztec's hash of the secret as 32 big-endian bytes, hashed
/// with SHA-256 into a field.
///
/// The message names no caller on L1, so anyone may bring it to the portal (SPEC.md section 2.3).
pub fn burn_content(
    fee: u64,
    script: [u8; MAX_SCRIPT_LEN],
    script_len: u32,
    refund_hash: [u8; 32],
    secret_hash: Field,
) -> Field {
    let tag: [u8; BURN_TAG_LEN] = "azad-btc/zbtc/burn".as_bytes();
    let fee_bytes: [u8; 8] = (fee as Field).to_be_bytes();
    let secret_hash_bytes: [u8; 32] = secret_hash.to_be_bytes();
    let mut bytes = [0 as u8; BURN_TAG_LEN + 8 + 1 + MAX_SCRIPT_LEN + 32 + 32];
    for i in 0..BURN_TAG_LEN {
        bytes[i] = tag[i];
    }
    for i in 0..8 {
        bytes[BURN_TAG_LEN + i] = fee_bytes[i];
    }
    bytes[BURN_TAG_LEN + 8] = script_len as u8;
    for i in 0..MAX_SCRIPT_LEN {
        bytes[BURN_TAG_LEN + 9 + i] = script[i];
    }
    for i in 0..32 {
        bytes[BURN_TAG_LEN + 9 + MAX_SCRIPT_LEN + i] = refund_hash[i];
        bytes[BURN_TAG_LEN + 9 + MAX_SCRIPT_LEN + 32 + i] = secret_hash_bytes[i];
    }
    sha256_to_field(bytes)
}

/// The tag of a burn's public log: the bytes "azad-btc/zbtc/burn" read as one number. Aztec mixes the
/// posting contract's address into a private log's tag before the log is published, so every burn's log
/// appears under one tag that no other contract can post under. zBTC's other logs deliver notes, under
/// tags that are hashes worked out in the circuit, and none of those can be steered to this number.
pub global BURN_LOG_TAG: Field = 0x617a61642d6274632f7a6274632f6275726e;

/// A burn's public log: the values its message's content is made of, in the clear, so that anyone can
/// find the burn on Aztec and bring it to the portal without hearing from the burner (SPEC.md section 8).
/// In order: the fee, the script's length, the script padded with zeros to `MAX_SCRIPT_LEN` bytes as two
/// 17-byte big-endian numbers, the refund hash as two 16-byte big-endian numbers, since a whole SHA-256
/// does not fit a field, and Aztec's hash of the secret.
///
/// It shows what the portal shows once the burn is brought, and nothing of the burner's account.
pub fn burn_log(
    fee: u64,
    script: [u8; MAX_SCRIPT_LEN],
    script_len: u32,
    refund_hash: [u8; 32],
    secret_hash: Field,
) -> BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN> {
    let (script_high, script_low) = script_halves(script);
    let mut refund_high: Field = 0;
    let mut refund_low: Field = 0;
    for i in 0..16 {
        refund_high = refund_high * 256 + refund_hash[i] as Field;
        refund_low = refund_low * 256 + refund_hash[16 + i] as Field;
    }
    let mut log = BoundedVec::new();
    log.extend_from_array(
        [fee as Field, script_len as Field, script_high, script_low, refund_high, refund_low, secret_hash],
    );
    log
}

/// The script, padded with zeros to `MAX_SCRIPT_LEN` bytes, as two 17-byte big-endian numbers: the first
/// bytes, then the rest. A field holds fewer than 32 bytes, so the script takes two.
pub fn script_halves(script: [u8; MAX_SCRIPT_LEN]) -> (Field, Field) {
    let mut high: Field = 0;
    let mut low: Field = 0;
    for i in 0..17 {
        high = high * 256 + script[i] as Field;
        low = low * 256 + script[17 + i] as Field;
    }
    (high, low)
}

/// Whether `script`, read to `script_len` bytes, is one of the output scripts the withdrawal desk accepts:
/// key hash, script hash, SegWit version 0 key hash or script hash, or Taproot. The bytes past
/// `script_len` must be zero, because the portal pads the script with zeros when it rebuilds the
/// message's content: any other padding would give a message the portal can never take.
pub fn is_standard_script(script: [u8; MAX_SCRIPT_LEN], script_len: u32) -> bool {
    let mut padded_with_zeros = true;
    for i in 0..MAX_SCRIPT_LEN {
        if (i >= script_len) & (script[i] != 0) {
            padded_with_zeros = false;
        }
    }
    let key_hash = (script_len == 25)
        & (script[0] == 0x76)
        & (script[1] == 0xa9)
        & (script[2] == 0x14)
        & (script[23] == 0x88)
        & (script[24] == 0xac);
    let script_hash = (script_len == 23) & (script[0] == 0xa9) & (script[1] == 0x14) & (script[22] == 0x87);
    let segwit_key_hash = (script_len == 22) & (script[0] == 0x00) & (script[1] == 0x14);
    let segwit_script_hash_or_taproot =
        (script_len == 34) & ((script[0] == 0x00) | (script[0] == 0x51)) & (script[1] == 0x20);
    padded_with_zeros & (key_hash | script_hash | segwit_key_hash | segwit_script_hash_or_taproot)
}

mod test {
    use super::{burn_content, burn_log, is_standard_script, MAX_SCRIPT_LEN, mint_content, refund_content};

    // The values the portal's `ZbtcMessagesLib` gives for the same fields.
    #[test]
    fn contents_match_the_portals() {
        assert_eq(mint_content(5_000_000), 0x00004718ac60b11e8dfc2e8b682172e4d790de399b6e0f61d7d517e8ec1b383c);
        assert_eq(refund_content(5_012_500), 0x008bfb6dcba824ffe7e604e3cf9402abc96632101a1ef6ab9669025da00ebc9e);

        let mut script = [0 as u8; MAX_SCRIPT_LEN];
        script[1] = 0x14;
        for i in 2..22 {
            script[i] = 0x11;
        }
        let mut refund_hash = [0 as u8; 32];
        refund_hash[30] = 0xaa;
        refund_hash[31] = 0xaa;
        assert_eq(
            burn_content(10_000, script, 22, refund_hash, 0xbbbb),
            0x00c287cb7bae087e469f342f227f81e563906191f0f74dbfc45eed2ce89c3a9d,
        );
    }

    // The fields zBTC's client decodes (`aztec/client/burns.ts`), with both halves of the script and of the
    // refund hash in use.
    #[test]
    fn burn_log_holds_the_values_in_order() {
        let mut script = [0 as u8; MAX_SCRIPT_LEN];
        script[1] = 0x14;
        for i in 2..22 {
            script[i] = 0x11;
        }
        let mut refund_hash = [0 as u8; 32];
        refund_hash[0] = 0xcc;
        refund_hash[30] = 0xaa;
        refund_hash[31] = 0xaa;
        let log = burn_log(10_000, script, 22, refund_hash, 0xbbbb);
        assert_eq(log.len(), 7);
        assert_eq(log.get(0), 10_000);
        assert_eq(log.get(1), 22);
        assert_eq(log.get(2), 0x0014111111111111111111111111111111);
        assert_eq(log.get(3), 0x1111111111000000000000000000000000);
        assert_eq(log.get(4), 0xcc000000000000000000000000000000);
        assert_eq(log.get(5), 0xaaaa);
        assert_eq(log.get(6), 0xbbbb);
    }

    fn script_of<let N: u32>(bytes: [u8; N]) -> ([u8; MAX_SCRIPT_LEN], u32) {
        let mut script = [0 as u8; MAX_SCRIPT_LEN];
        for i in 0..N {
            script[i] = bytes[i];
        }
        (script, N)
    }

    #[test]
    fn takes_each_standard_shape() {
        let mut key_hash = [0 as u8; 25];
        key_hash[0] = 0x76;
        key_hash[1] = 0xa9;
        key_hash[2] = 0x14;
        key_hash[23] = 0x88;
        key_hash[24] = 0xac;
        let (s, n) = script_of(key_hash);
        assert(is_standard_script(s, n));

        let mut script_hash = [0 as u8; 23];
        script_hash[0] = 0xa9;
        script_hash[1] = 0x14;
        script_hash[22] = 0x87;
        let (s, n) = script_of(script_hash);
        assert(is_standard_script(s, n));

        let mut segwit = [0 as u8; 22];
        segwit[1] = 0x14;
        let (s, n) = script_of(segwit);
        assert(is_standard_script(s, n));

        let mut taproot = [0 as u8; 34];
        taproot[0] = 0x51;
        taproot[1] = 0x20;
        let (s, n) = script_of(taproot);
        assert(is_standard_script(s, n));
    }

    #[test]
    fn refuses_other_shapes_and_dirty_padding() {
        let mut segwit = [0 as u8; 22];
        segwit[1] = 0x14;
        let (mut s, n) = script_of(segwit);
        s[30] = 1;
        assert(!is_standard_script(s, n));

        let mut witness_v1_short = [0 as u8; 22];
        witness_v1_short[0] = 0x51;
        witness_v1_short[1] = 0x14;
        let (s, n) = script_of(witness_v1_short);
        assert(!is_standard_script(s, n));

        let (s, _) = script_of(segwit);
        assert(!is_standard_script(s, 21));
        assert(!is_standard_script(s, 0));
    }
}
