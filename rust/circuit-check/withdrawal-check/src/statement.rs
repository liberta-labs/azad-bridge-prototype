//! The statement the program proves, check by check.

use crate::bitcoin::{merkle_root, Header, Tx};
use crate::ethereum::{
    array_items, check_finality, created_by, field, hash_two_lists, inner_mapping_slot, mapping_slot, slot_plus,
    word_of_address, word_of_u64, State,
};
use crate::input::{EarlierMatch, Inclusion, Input, MatchEnd};
use crate::settings::*;
use crate::{ensure, refuse, Refusal};
use alloy_primitives::{keccak256, U256};
use sha2::{Digest, Sha256};

/// The stage 2 contracts the program reads, worked out from the deployer and its count of
/// transactions at the circuit check, in the order the deploy script creates them.
pub struct Deployment {
    pub circuit_check: [u8; 20],
    pub headers: [u8; 20],
    pub challenge_set: [u8; 20],
    pub portal: [u8; 20],
    pub desk: [u8; 20],
}

impl Deployment {
    pub fn of(deployer: [u8; 20], circuit_check_nonce: u64) -> Result<Deployment, Refusal> {
        let Some(headers) = circuit_check_nonce.checked_sub(HEADERS_BEFORE_CIRCUIT_CHECK) else {
            refuse!("no deployment has its circuit check this early in its deployer's transactions")
        };
        Ok(Deployment {
            circuit_check: created_by(deployer, circuit_check_nonce),
            headers: created_by(deployer, headers),
            challenge_set: created_by(deployer, circuit_check_nonce + CHALLENGE_SET_AFTER_CIRCUIT_CHECK),
            portal: created_by(deployer, circuit_check_nonce + PORTAL_AFTER_CIRCUIT_CHECK),
            desk: created_by(deployer, circuit_check_nonce + DESK_AFTER_CIRCUIT_CHECK),
        })
    }
}

/// Checks the statement and gives the ID of the circuit the proof goes through: the circuit the
/// withdrawal's operator holds for the deposit the withdrawal is matched to.
///
/// 1. STUB: the finality key vouches for the state root.
/// 2. Under that root, the desk holds the withdrawal as paid by its operator and matched to a
///    deposit, and the portal holds that match as final and standing.
/// 3. The portal's history of the withdrawal's matches ends in that deposit, and each earlier
///    match ended on Bitcoin without paying the operator.
/// 4. The deposit's transaction names its request, and the request's part of its batch's
///    assignment names the operator at the match's place, with its circuit: a copy its commit kept,
///    which the transaction set and the circuit check say is which.
/// 5. The payment is on Bitcoin under blocks whose work is checked, the last of them on the
///    header source's chain, and pays the user's script the unit less the fee, with the tag.
pub fn check(input: &Input) -> Result<[u8; 32], Refusal> {
    check_finality(input.chain_id, &input.finality)?;
    let d = Deployment::of(input.deployer.0, input.circuit_check_nonce)?;
    let mut state = State::new(input.finality.state_root.0, &input.accounts);
    let id = input.withdrawal;

    // ---- The withdrawal, at the desk ----
    let record = mapping_slot(word_of_u64(id), slots::DESK_WITHDRAWALS);
    let head = state.word(d.desk, record)?;
    ensure!(field(&head, 28, 1)[0] == STATUS_PAID, "withdrawal {id} is not paid");
    let fee = u64::from_be_bytes(field(&head, 20, 8).try_into().unwrap());
    let second = state.word(d.desk, slot_plus(record, 1))?;
    let operator = u32::from_be_bytes(field(&second, 0, 4).try_into().unwrap());
    let deposit = state.word(d.desk, slot_plus(record, 2))?;
    ensure!(deposit != [0u8; 32], "withdrawal {id} names no deposit");
    // A standard output script is at most 34 bytes, and the desk takes no other kind.
    let script = state.bytes(d.desk, slot_plus(record, 3), 34)?;

    // ---- The match, at the portal ----
    let hold = state.word(d.portal, mapping_slot(deposit, slots::PORTAL_HOLDS))?;
    ensure!(field(&hold, 0, 1)[0] == 1, "the deposit is not held for a withdrawal");
    ensure!(field(&hold, 1, 1)[0] == 1, "the deposit's match is not final");
    ensure!(
        u64::from_be_bytes(field(&hold, 3, 8).try_into().unwrap()) == id,
        "the deposit is matched to another withdrawal"
    );
    let place = field(&hold, 2, 1)[0] as usize;

    let mut history = [0u8; 32];
    for earlier in &input.earlier {
        history = keccak256([history, earlier.deposit.0].concat()).0;
    }
    history = keccak256([history, deposit].concat()).0;
    let kept = state.word(d.portal, mapping_slot(word_of_u64(id), slots::PORTAL_MATCH_HISTORY))?;
    ensure!(history == kept, "the earlier matches given are not the withdrawal's history");

    // ---- The circuit: the deposit's request, its batch's assignment and the register ----
    let deposit_tx = Tx::parse(&input.deposit_tx.0)?;
    ensure!(deposit_tx.txid == deposit, "the deposit transaction given is not the matched deposit");
    let request = request_of(&deposit_tx)?;
    let assigned = assigned_at(&mut state, &d, input, request, place)?;
    ensure!(assigned.operator == operator, "the match's place names another operator than the withdrawal's");
    let registered = U256::from_be_bytes(state.word(d.challenge_set, word_of_u64(slots::SET_OPERATORS))?);
    ensure!(registered > U256::from(operator), "operator {operator} is not in the register");
    let entry = slot_plus(array_items(slots::SET_OPERATORS), 4 * operator as u64);
    let account: [u8; 20] = field(&state.word(d.challenge_set, entry)?, 0, 20).try_into().unwrap();
    let (number, position) = circuit_of(&mut state, &d, account, &assigned)?;

    // ---- The payment, on Bitcoin ----
    let payment = buried(&mut state, &d, &input.payment, PAYMENT_CONFIRMATIONS)?;
    let Some(amount) = DEPOSIT_UNIT.checked_sub(fee) else { refuse!("a fee above the deposit unit") };
    ensure!(
        payment.outputs.iter().any(|o| o.script == script && o.value >= amount),
        "the payment does not pay the user's script the unit less the fee"
    );
    let tag = tag_of(input.chain_id, d.desk, id, operator);
    ensure!(
        payment.outputs.iter().any(|o| o.script.len() == 34 && o.script[..2] == [0x6a, 0x20] && o.script[2..] == tag),
        "the payment does not carry the withdrawal's tag for its operator"
    );

    // ---- Every earlier match ended without paying the operator ----
    for earlier in &input.earlier {
        ended(&mut state, &d, operator, earlier)?;
    }

    Ok(circuit_id(input.chain_id, d.circuit_check, account, number, position))
}

/// The ID `CircuitCheck` gives a circuit: the SHA-256 of Solidity's standard encoding of the tag,
/// the chain, the circuit check, the operator's address, the commit number and the position.
pub fn circuit_id(chain_id: u64, circuit_check: [u8; 20], operator: [u8; 20], number: u64, position: u16) -> [u8; 32] {
    let encoded = [
        ID_TAG,
        word_of_u64(chain_id),
        word_of_address(circuit_check),
        word_of_address(operator),
        word_of_u64(number),
        word_of_u64(position as u64),
    ]
    .concat();
    Sha256::digest(encoded).into()
}

/// The 32 bytes `WithdrawalDesk.withdrawalTag` gives a payment of withdrawal `id` by `operator`.
pub fn tag_of(chain_id: u64, desk: [u8; 20], id: u64, operator: u32) -> [u8; 32] {
    let mut packed = TAG_DOMAIN.to_vec();
    packed.extend_from_slice(&word_of_u64(chain_id));
    packed.extend_from_slice(&desk);
    packed.extend_from_slice(&word_of_u64(id));
    packed.extend_from_slice(&operator.to_be_bytes());
    Sha256::digest(packed).into()
}

/// The request a deposit transaction was built for, from its data output: OP_RETURN and a push
/// of 40 bytes, the claim value and the request's ID in 8 bytes (`ChallengeGraph`).
fn request_of(deposit: &Tx) -> Result<u64, Refusal> {
    let Some(data) = deposit.outputs.get(1) else { refuse!("the deposit transaction has no data output") };
    ensure!(
        data.value == 0 && data.script.len() == 42 && data.script[..2] == [0x6a, 0x28],
        "the deposit transaction's second output is not its data output"
    );
    Ok(u64::from_be_bytes(data.script[34..].try_into().unwrap()))
}

/// How many bytes one operator's place takes in an assignment (`ChallengeSet.PLACE_BYTES`).
const PLACE_BYTES: usize = 9;

/// An operator's place in a request's part of its batch's assignment.
struct Assigned {
    /// The operator's position in the register.
    operator: u32,
    /// The place of its circuit's commit among the commits of its that cleared.
    commit: u32,
    /// The circuit's place among that commit's kept copies.
    copy: u16,
}

/// The operator at `place` of the request's part of its batch's assignment, checked against what the
/// transaction set keeps of the batch as `ChallengeSet` checks it.
fn assigned_at(state: &mut State, d: &Deployment, input: &Input, request: u64, place: usize) -> Result<Assigned, Refusal> {
    let batch = state.word(d.challenge_set, mapping_slot(word_of_u64(input.batch_first), slots::SET_BATCHES))?;
    let count = u32::from_be_bytes(field(&batch, 0, 4).try_into().unwrap()) as u64;
    ensure!(
        count > 0 && request >= input.batch_first && request - input.batch_first < count,
        "request {request} is not in the batch from {}",
        input.batch_first
    );
    let a = &input.assignment.0;
    ensure!(
        !a.is_empty() && a.len() % PLACE_BYTES == 0 && a.len() <= 7 * PLACE_BYTES,
        "an assignment part of a length no request has"
    );
    let proof: Vec<[u8; 32]> = input.assignment_proof.iter().map(|p| p.0).collect();
    ensure!(
        merkle_lib_root(a, request - input.batch_first, count, &proof).is_some_and(|root| root[..28] == batch[..28]),
        "the assignment part given is not the request's"
    );
    ensure!(place < a.len() / PLACE_BYTES, "the match's place is past the request's operators");
    let at = &a[PLACE_BYTES * place..PLACE_BYTES * (place + 1)];
    Ok(Assigned {
        operator: u32::from_be_bytes(at[..4].try_into().unwrap()),
        commit: u32::from_be_bytes([0, at[4], at[5], at[6]]),
        copy: u16::from_be_bytes(at[7..].try_into().unwrap()),
    })
}

/// The commit number and the position of an assigned circuit: the transaction set names the commit at
/// its place in the operator's stock, and the circuit check the copies that commit kept.
fn circuit_of(state: &mut State, d: &Deployment, account: [u8; 20], a: &Assigned) -> Result<(u64, u16), Refusal> {
    let stock = mapping_slot(word_of_u64(a.operator as u64), slots::SET_COMMITS);
    let cleared = state.word(d.challenge_set, inner_mapping_slot(word_of_u64(a.commit as u64), stock))?;
    let number = u64::from_be_bytes(field(&cleared, 0, 8).try_into().unwrap());
    ensure!(number != 0, "the operator has no cleared commit at the place the assignment names");
    let commits = mapping_slot(word_of_address(account), slots::CHECK_COMMITS);
    let kept = slot_plus(inner_mapping_slot(word_of_u64(number), commits), slots::COMMIT_KEPT);
    let mut before = a.copy as u32;
    for i in 0..2u16 {
        let word = U256::from_be_bytes(state.word(d.circuit_check, slot_plus(kept, i as u64))?);
        match nth_one(word, before) {
            Ok(bit) => return Ok((number, 256 * i + bit)),
            Err(ones) => before -= ones,
        }
    }
    refuse!("the operator's commit keeps no copy at the place the assignment names")
}

/// The set bit of `word` with `before` set bits below it, or how many the word has when they are no
/// more than `before`.
fn nth_one(word: U256, before: u32) -> Result<u16, u32> {
    let mut seen = 0;
    for bit in 0..256usize {
        if word.bit(bit) {
            if seen == before {
                return Ok(bit as u16);
            }
            seen += 1;
        }
    }
    Err(seen)
}

/// The root `MerkleLib.rootFrom` gives: a leaf is the Keccak-256 of an item, a parent that of its two
/// children, and the last node of an odd level moves up unchanged. None where the proof does not fit a
/// list of `count` items.
fn merkle_lib_root(item: &[u8], mut index: u64, mut count: u64, proof: &[[u8; 32]]) -> Option<[u8; 32]> {
    if index >= count || item.len() == 64 {
        return None;
    }
    let mut node = keccak256(item).0;
    let mut used = 0;
    while count > 1 {
        if index != count - 1 || count % 2 == 0 {
            let sibling = proof.get(used)?;
            used += 1;
            node = if index % 2 == 0 { keccak256([node, *sibling].concat()).0 } else { keccak256([*sibling, node].concat()).0 };
        }
        index /= 2;
        count = count.div_ceil(2);
    }
    (used == proof.len()).then_some(node)
}

/// A transaction in a block under at least `confirmations` blocks, its own counted: the block's
/// Merkle root covers it, each header's work is checked and follows the one before, and the last
/// is the block the header source has at its height, at or below its tip.
fn buried(state: &mut State, d: &Deployment, inc: &Inclusion, confirmations: usize) -> Result<Tx, Refusal> {
    let tx = Tx::parse(&inc.tx.0)?;
    ensure!(inc.headers.len() >= confirmations, "{} blocks where {confirmations} are needed", inc.headers.len());
    let siblings: Vec<[u8; 32]> = inc.siblings.iter().map(|s| s.0).collect();
    let first = Header(&inc.headers[0].0);
    ensure!(
        merkle_root(&tx.txid, inc.index, &siblings)? == first.merkle_root(),
        "the transaction is not in the block given"
    );
    let mut previous: Option<[u8; 32]> = None;
    for h in &inc.headers {
        let header = Header(&h.0);
        header.check_work(MAX_TARGET_BITS)?;
        if let Some(p) = previous {
            ensure!(header.previous() == p, "the blocks given do not follow one another");
        }
        previous = Some(header.hash());
    }
    let Some(last) = inc.height.checked_add(inc.headers.len() as u64 - 1) else { refuse!("a height past any chain") };
    let tip = u64::from_be_bytes(field(&state.word(d.headers, word_of_u64(slots::HEADERS_TIP))?, 0, 8).try_into().unwrap());
    ensure!(last <= tip, "the last block given is above the header source's tip");
    let at = state.word(d.headers, mapping_slot(word_of_u64(last), slots::HEADERS_HASH_AT))?;
    ensure!(Some(at) == previous, "the last block given is not the header source's block at its height");
    Ok(tx)
}

/// Refuses unless an earlier match of the withdrawal can never pay `operator`: its claim on the
/// deposit failed, or the deposit was spent by a transaction that pays nothing to its payout
/// script. Either way neither of its payouts of the deposit can be mined.
fn ended(state: &mut State, d: &Deployment, operator: u32, e: &EarlierMatch) -> Result<(), Refusal> {
    let deposit = e.deposit.0;
    let record = mapping_slot(deposit, slots::PORTAL_DEPOSITS);
    let head = state.word(d.portal, record)?;
    let claims: Vec<[u8; 32]> = e.claim_txids.iter().map(|t| t.0).collect();
    let proofs: Vec<[u8; 32]> = e.proof_txids.iter().map(|t| t.0).collect();
    let k = claims.len();
    ensure!((1..=7).contains(&k) && proofs.len() == k, "an earlier deposit's transactions of a length no request has");
    ensure!(
        hash_two_lists(&claims, &proofs) == state.word(d.portal, slot_plus(record, 1))?,
        "the transactions given are not the earlier deposit's"
    );
    let operators = field(&head, 3, 28);
    let Some(place) = (0..k).find(|i| u32::from_be_bytes(operators[4 * i..4 * i + 4].try_into().unwrap()) == operator) else {
        refuse!("the operator does not serve an earlier deposit")
    };
    let (claim, proof) = (claims[place], proofs[place]);
    match &e.end {
        MatchEnd::ClaimFailed { challenge, end } => {
            // A challenge spends the claim connector; the quick payout spends it with the deposit.
            let challenge = buried(state, d, challenge, FAILURE_CONFIRMATIONS)?;
            ensure!(
                challenge.spends(&claim, 0) && !challenge.spends(&deposit, 0),
                "the challenge given does not challenge the operator's claim"
            );
            // A cancel spends the proof connector without the deposit, which the slow payout
            // spends with it. A timeout spends a proof coin and is not the proof transaction.
            let end = buried(state, d, end, FAILURE_CONFIRMATIONS)?;
            let cancel = end.spends(&proof, 0) && !end.spends(&deposit, 0);
            let timeout = end.txid != proof && (1..=3).any(|vout| end.spends(&claim, vout));
            ensure!(cancel || timeout, "the end given neither cancels nor times out the operator's claim");
        }
        MatchEnd::DepositSpent { spend } => {
            let spend = buried(state, d, spend, FAILURE_CONFIRMATIONS)?;
            ensure!(spend.spends(&deposit, 0), "the spend given does not spend the earlier deposit");
            let entry = slot_plus(array_items(slots::SET_OPERATORS), 4 * operator as u64);
            let payout = state.bytes(d.challenge_set, slot_plus(entry, 3), 34)?;
            ensure!(
                spend.outputs.iter().all(|o| o.script != payout),
                "the spend of the earlier deposit pays the operator"
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn circuit_id_is_the_contracts() {
        // The vector `CircuitCheckTest` and `rust/circuit` check: chain 31337, contract 0x11..,
        // operator 0x22.., commit 5, position 2.
        assert_eq!(
            circuit_id(31337, [0x11; 20], [0x22; 20], 5, 2),
            hex_literal::hex!("45e6af0381e5d5c59233867ec07416a38812a94a008b5848f908b7aa48c3703c")
        );
    }

    #[test]
    fn merkle_lib_moves_an_odd_last_node_up() {
        let items: Vec<[u8; PLACE_BYTES]> = (0..3u8).map(|i| [i; PLACE_BYTES]).collect();
        let leaf = |i: usize| keccak256(items[i]).0;
        let parent = |a: [u8; 32], b: [u8; 32]| keccak256([a, b].concat()).0;
        let root = Some(parent(parent(leaf(0), leaf(1)), leaf(2)));
        assert_eq!(merkle_lib_root(&items[2], 2, 3, &[parent(leaf(0), leaf(1))]), root);
        assert_eq!(merkle_lib_root(&items[0], 0, 3, &[leaf(1), leaf(2)]), root);
        assert_ne!(merkle_lib_root(&items[0], 1, 3, &[leaf(1), leaf(2)]), root, "another index");
        assert_eq!(merkle_lib_root(&items[2], 2, 3, &[parent(leaf(0), leaf(1)), [0; 32]]), None, "a sibling too many");
        assert_eq!(merkle_lib_root(&items[0], 0, 3, &[leaf(1)]), None, "a sibling too few");
        assert_eq!(merkle_lib_root(&items[2], 3, 3, &[]), None, "past the list");
    }

    #[test]
    fn nth_one_finds_a_kept_copys_position() {
        let word = (U256::from(1u8) << 3) | (U256::from(1u8) << 200) | (U256::from(1u8) << 255);
        assert_eq!(nth_one(word, 0), Ok(3));
        assert_eq!(nth_one(word, 1), Ok(200));
        assert_eq!(nth_one(word, 2), Ok(255));
        assert_eq!(nth_one(word, 3), Err(3));
        assert_eq!(nth_one(U256::ZERO, 0), Err(0));
    }

    #[test]
    fn deployment_follows_the_deploy_script() {
        // Anvil's first account deploying stage 2 from its first transaction: the circuit check is
        // its seventh contract.
        let deployer = hex_literal::hex!("f39fd6e51aad88f6f4ce6ab8827279cfffb92266");
        let d = Deployment::of(deployer, 6).unwrap();
        assert_eq!(d.circuit_check, created_by(deployer, 6));
        assert_eq!(d.headers, created_by(deployer, 3));
        assert_eq!(d.challenge_set, created_by(deployer, 7));
        assert_eq!(d.portal, created_by(deployer, 9));
        assert_eq!(d.desk, created_by(deployer, 10));
        assert!(Deployment::of(deployer, 2).is_err());
    }
}
