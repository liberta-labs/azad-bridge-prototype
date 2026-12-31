//! What the program is built with. It cannot read these from the chain: the contracts hold their
//! settings in their code, not in their storage. A deployment that differs in any of them needs a
//! program of its own, and so circuits of their own, since every circuit is built for one program.

use hex_literal::hex;

/// The deposit unit, in satoshis: 0.05 BTC from stage 2 (SPEC.md section 8, settled). A withdrawal
/// pays the user this less the fee its request names.
#[cfg(not(feature = "testnet4-run"))]
pub const DEPOSIT_UNIT: u64 = 5_000_000;

/// The testnet4 run's deposit unit, 0.002 BTC (SPEC.md section 12, stage 2 build order step 7f), as
/// its deployment's settings have it (`_testnet4RunFigures` in
/// `contracts/script/HelperConfigStage2.s.sol`). The settings files of the short runs name the same
/// unit. It is all the feature changes.
#[cfg(feature = "testnet4-run")]
pub const DEPOSIT_UNIT: u64 = 200_000;

/// The blocks a payment's block and those on top of it must number, its own counted: six, the
/// spec's figure for a payment (SPEC.md section 8, settled). A deployment that proves payments on
/// fewer still waits for six before a proof of a claim can be made.
pub const PAYMENT_CONFIRMATIONS: usize = 6;

/// The same for each transaction that shows an earlier match ended: 144, the spec's figure for a
/// failed claim (SPEC.md section 8, settled), so faking one takes about a day of Bitcoin's work.
pub const FAILURE_CONFIRMATIONS: usize = 144;

/// The easiest target, in Bitcoin's compact form, a block's work is checked against: regtest's
/// limit. Every block of regtest, signet and mainnet is under it, so on the testnets the check
/// shows that a header was mined at all and not that its work was costly. Signet's blocks are
/// signed, not mined, so there is no work to check there (SPEC.md section 12, stage 3). A program
/// for real deposits is built with a minimum that costs real work.
pub const MAX_TARGET_BITS: u32 = 0x207f_ffff;

/// STUB: the one key that vouches for Ethereum's state roots, in the place of a proof that the
/// state is final (SPEC.md section 2.7, item 6; section 8, open). Its secret is the SHA-256 of the
/// text "azad-btc/stub-finality", so anyone can sign with it. Every build names it, so a deployment
/// on a local chain or a public testnet needs no build of its own. A proof then shows that the
/// checks passed under a state root that anyone could have signed: it ties a claim to a paid
/// withdrawal for whoever reads the state honestly, and holds nobody back who signs a false one.
pub const FINALITY_SIGNER: [u8; 20] = hex!("0875e3e5e9a4ebb6e618b2aa7d8f16b9fbcb4bd0");

/// What the finality key signs, ahead of the chain ID, the block number and the state root:
/// "azad-btc stub finality", filled out with zeros to 32 bytes.
pub const FINALITY_TAG: [u8; 32] = *b"azad-btc stub finality\0\0\0\0\0\0\0\0\0\0";

/// Where the deploy script creates each contract the program reads, counted from the circuit
/// check in the deployer's transactions (`contracts/script/DeployStage2.s.sol`, and
/// `deployStage2` in `src/stage2Contracts.ts`). The circuit's ID names the circuit check, so the
/// others are the ones its deployer created beside it.
pub const HEADERS_BEFORE_CIRCUIT_CHECK: u64 = 3;
pub const CHALLENGE_SET_AFTER_CIRCUIT_CHECK: u64 = 1;
pub const PORTAL_AFTER_CIRCUIT_CHECK: u64 = 3;
pub const DESK_AFTER_CIRCUIT_CHECK: u64 = 4;

/// The storage slots the program reads, as the compiler lays the contracts out. Each is pinned
/// by `contracts/test/unit/WithdrawalProofTest.t.sol`.
pub mod slots {
    /// `WithdrawalDesk._withdrawals`, a mapping from a withdrawal's number to its record.
    pub const DESK_WITHDRAWALS: u64 = 2;
    /// `ChallengePortal.holdOf`, from a deposit to the withdrawal it is held for.
    pub const PORTAL_HOLDS: u64 = 2;
    /// `ChallengePortal._deposits`, from a deposit to its record.
    pub const PORTAL_DEPOSITS: u64 = 3;
    /// `ChallengePortal.matchHistory`, from a withdrawal to the hash chain of its final matches.
    pub const PORTAL_MATCH_HISTORY: u64 = 4;
    /// `ChallengeSet._batches`, from a batch's first request to the batch: in the low 4 bytes how many
    /// requests it has, and above them the first 28 of its assignment's root.
    pub const SET_BATCHES: u64 = 0;
    /// `ChallengeSet._commits`, from an operator's position to its cleared commits by their place,
    /// each with its number in the low 8 bytes.
    pub const SET_COMMITS: u64 = 2;
    /// `ChallengeSet._operators`, the register.
    pub const SET_OPERATORS: u64 = 4;
    /// `CircuitCheck._commits`, from an operator's address to its commits by their number.
    pub const CHECK_COMMITS: u64 = 4;
    /// Where in a commit of the circuit check the first of the two words of kept copies is.
    pub const COMMIT_KEPT: u64 = 3;
    /// `StubHeaderSource.tipHeight`, in the slot's lowest 8 bytes.
    pub const HEADERS_TIP: u64 = 0;
    /// `StubHeaderSource.hashAt`, from a height to the block the chain has there.
    pub const HEADERS_HASH_AT: u64 = 1;
}

/// What `WithdrawalDesk` tags a payment with, ahead of the chain ID, the desk, the withdrawal and
/// the operator.
pub const TAG_DOMAIN: &[u8] = b"azad-btc/withdrawal/stage2";

/// What `CircuitCheck` hashes ahead of a circuit's place to make its ID: "azad-btc circuit id",
/// filled out with zeros to 32 bytes.
pub const ID_TAG: [u8; 32] = *b"azad-btc circuit id\0\0\0\0\0\0\0\0\0\0\0\0\0";

/// `WithdrawalDesk.Status.Paid`.
pub const STATUS_PAID: u8 = 2;

#[cfg(all(test, feature = "testnet4-run"))]
mod testnet4_run {
    /// The testnet4 run's build takes its deployment's unit, and the finality key every build takes.
    #[test]
    fn takes_the_runs_unit_and_the_same_finality_key() {
        assert_eq!(super::DEPOSIT_UNIT, 200_000);
        assert_eq!(super::FINALITY_SIGNER, hex_literal::hex!("0875e3e5e9a4ebb6e618b2aa7d8f16b9fbcb4bd0"));
    }
}
