//! The checks on two inputs a regtest run gathered (`test/regtest/withdrawal-proof.test.ts`), kept
//! as fixtures, and on copies of them that change one thing. They run on an ordinary machine with
//! no prover and no nodes. The regtest test runs the same and more inside SP1's executor.
//!
//! `paid.json` is a withdrawal paid by its operator and matched to a deposit, and
//! `rematched.json` the same withdrawal matched to a second deposit after the operator's claim on
//! the first was challenged and timed out. Each holds the input and the ID the circuit check gives
//! the operator's circuit for the deposit.
//!
//! The fixtures were gathered for the default build's deposit unit, so they run only in that build,
//! not in the testnet4 run's.
#![cfg(not(feature = "testnet4-run"))]

use k256::ecdsa::SigningKey;
use withdrawal_check::bitcoin::sha256d;
use withdrawal_check::ethereum::{mapping_slot, word_of_u64, words};
use withdrawal_check::input::{Hex, MatchEnd};
use withdrawal_check::settings::{slots, FINALITY_TAG};
use withdrawal_check::{check, Deployment, Input};

fn load(name: &str) -> (Input, [u8; 32]) {
    let path = format!("{}/tests/fixtures/{name}.json", env!("CARGO_MANIFEST_DIR"));
    let fixture: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let input: Input = serde_json::from_value(fixture["input"].clone()).unwrap();
    let id = hex::decode(fixture["id"].as_str().unwrap().trim_start_matches("0x")).unwrap();
    (input, id.try_into().unwrap())
}

fn refusal(input: &Input) -> String {
    check(input).expect_err("the input was taken").0
}

#[test]
fn takes_a_paid_withdrawal() {
    let (input, id) = load("paid");
    assert_eq!(check(&input).unwrap(), id);
}

#[test]
fn takes_a_withdrawal_matched_again() {
    let (input, id) = load("rematched");
    assert_eq!(input.earlier.len(), 1);
    assert_eq!(check(&input).unwrap(), id);
}

#[test]
fn takes_the_same_input_through_sp1s_encoding() {
    // The program reads its input in SP1's encoding, which writes bytes as bytes, not as hex.
    let (input, id) = load("paid");
    let encoded = bincode::serialize(&input).unwrap();
    let decoded: Input = bincode::deserialize(&encoded).unwrap();
    assert_eq!(check(&decoded).unwrap(), id);
}

#[test]
fn refuses_a_state_root_another_key_signed() {
    let (mut input, _) = load("paid");
    let other = SigningKey::from_slice(&[0x42; 32]).unwrap();
    let message = alloy_primitives::keccak256(words(&[
        FINALITY_TAG,
        word_of_u64(input.chain_id),
        word_of_u64(input.finality.block_number),
        input.finality.state_root.0,
    ]));
    let (signature, recovery) = other.sign_prehash_recoverable(message.as_slice()).unwrap();
    input.finality.signature.0[..64].copy_from_slice(&signature.to_bytes());
    input.finality.signature.0[64] = 27 + recovery.to_byte();
    assert!(refusal(&input).contains("not signed by the finality key"));
}

#[test]
fn refuses_the_word_of_the_key_for_another_block() {
    let (mut input, _) = load("paid");
    input.finality.block_number += 1;
    assert!(refusal(&input).contains("not signed by the finality key"));
}

#[test]
fn refuses_a_value_its_proof_does_not_give() {
    let (mut input, _) = load("paid");
    // The withdrawal's record at the desk, the first slot the program reads.
    let desk = Deployment::of(input.deployer.0, input.circuit_check_nonce).unwrap().desk;
    let slot = mapping_slot(word_of_u64(input.withdrawal), slots::DESK_WITHDRAWALS);
    let account = input.accounts.iter_mut().find(|a| a.address.0 == desk).unwrap();
    let record = account.storage.iter_mut().find(|s| s.slot.0 == slot).unwrap();
    record.value.0[31] ^= 1;
    assert!(refusal(&input).contains("slot"));
}

#[test]
fn refuses_an_account_its_proof_does_not_give() {
    let (mut input, _) = load("paid");
    input.accounts[0].storage_root.0[0] ^= 1;
    assert!(refusal(&input).contains("account"));
}

#[test]
fn refuses_contracts_the_deployer_did_not_create_beside_the_circuit_check() {
    let (mut input, _) = load("paid");
    input.circuit_check_nonce += 1;
    assert!(refusal(&input).contains("no proof of account"));
}

#[test]
fn refuses_too_few_blocks_on_the_payment() {
    let (mut input, _) = load("paid");
    input.payment.headers.pop();
    assert!(refusal(&input).contains("where 6 are needed"));
}

#[test]
fn refuses_blocks_that_do_not_follow_one_another() {
    let (mut input, _) = load("paid");
    input.payment.headers.swap(2, 3);
    assert!(refusal(&input).contains("do not follow one another"));
}

#[test]
fn refuses_a_block_that_was_not_mined() {
    let (mut input, _) = load("paid");
    let header = &mut input.payment.headers[0].0;
    for nonce in 0u32.. {
        header[76..80].copy_from_slice(&nonce.to_le_bytes());
        // The hash is a number written least significant byte first.
        if sha256d(header)[31] >= 0x80 {
            break;
        }
    }
    assert!(refusal(&input).contains("was not mined"));
}

#[test]
fn refuses_a_merkle_branch_that_does_not_reach_the_block() {
    let (mut input, _) = load("paid");
    input.payment.siblings[0].0[0] ^= 1;
    assert!(refusal(&input).contains("not in the block"));
}

#[test]
fn refuses_a_match_history_left_out() {
    let (mut input, _) = load("rematched");
    input.earlier.clear();
    assert!(refusal(&input).contains("not the withdrawal's history"));
}

#[test]
fn refuses_an_earlier_deposit_whose_transactions_are_not_its_own() {
    let (mut input, _) = load("rematched");
    input.earlier[0].claim_txids.swap(0, 1);
    assert!(refusal(&input).contains("not the earlier deposit's"));
}

#[test]
fn refuses_a_challenge_given_as_the_end_of_the_failed_claim() {
    let (mut input, _) = load("rematched");
    let MatchEnd::ClaimFailed { challenge, end } = &mut input.earlier[0].end else { panic!("a failed claim") };
    *end = challenge.clone();
    assert!(refusal(&input).contains("neither cancels nor times out"));
}

#[test]
fn refuses_an_end_with_too_few_blocks() {
    let (mut input, _) = load("rematched");
    let MatchEnd::ClaimFailed { end, .. } = &mut input.earlier[0].end else { panic!("a failed claim") };
    end.headers.pop();
    assert!(refusal(&input).contains("where 144 are needed"));
}

#[test]
fn hex_takes_a_prefix_or_none() {
    let with: Hex<[u8; 2]> = serde_json::from_str("\"0xabcd\"").unwrap();
    let without: Hex<[u8; 2]> = serde_json::from_str("\"abcd\"").unwrap();
    assert_eq!(with, without);
    assert!(serde_json::from_str::<Hex<[u8; 2]>>("\"0xabcdef\"").is_err());
}
