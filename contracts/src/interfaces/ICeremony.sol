// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

import {IEmitter} from "./IEmitter.sol";
import {IEpochController} from "./IEpochController.sol";
import {ISelection} from "./ISelection.sol";
import {ISignatureChecks} from "./ISignatureChecks.sol";
import {ITransactionSet} from "./ITransactionSet.sol";
import {MuSig2Lib} from "../libraries/MuSig2Lib.sol";

/// @title ICeremony
/// @notice The external interface of Ceremony, the contract that runs each epoch's signing
///         ceremony and decides when an epoch ends.
/// @dev Declares every function, event and error in Ceremony's ABI. `epochEnd`, which the
///      selection contract reads, comes from IEpochController.
interface ICeremony is IEpochController {
    // -------------------- Types --------------------

    /// @notice Where an epoch's ceremony stands.
    /// @dev Offchain: the seats are signing among themselves. Nonce, Signature and Finish are the
    ///      three phases of an on-chain round. Complete and Failed are final.
    enum Status {
        None,
        Offchain,
        Nonce,
        Signature,
        Finish,
        Complete,
        Failed
    }

    /// @notice Why a signer was removed: an accusation the contract upheld, or a deadline the
    ///         signer was due to post by and did not.
    enum Fault {
        InvalidNonce,
        InvalidPartialSignature,
        MissedNonce,
        MissedSignature
    }

    /// @param selection The selection contract this ceremony controls
    /// @param checks The contract that verifies Bitcoin signatures
    /// @param transactions The bridge version's description of what a committee signs
    /// @param emitter The contract that pays rewards
    /// @param seats The number of committee seats in every epoch
    /// @param standbys The number of standby places in every epoch
    /// @param offchainTime How long, in seconds, the seats have to sign off-chain
    /// @param nonceTime The length of a nonce phase, in seconds
    /// @param signatureTime The length of a signature phase, in seconds
    /// @param finishTime The length of a finish window, in seconds. At most the selection contract's
    ///        minimum epoch time and two of its reveal windows, so that a failed epoch's posts can be
    ///        accused for as long
    /// @param batchCap The most deposit requests one epoch signs for. Their final signatures, 128
    ///        bytes each as `submitFinal` takes them, must fit one transaction
    /// @param openGas The gas the transaction set is given to open a batch
    /// @param seatReward The reward of a committee member in a completed epoch
    /// @param poolReward The reward of a standby in a place of the ready pool, the first
    ///        `readyPool` places after the seats, in a completed epoch
    /// @param standbyReward The reward of a standby in a later place, in a completed epoch
    /// @param readyPool How many standbys, after the seats, an on-chain round's first nonce phase
    ///        asks to post nonces: the ready pool (SPEC.md section 8, settled). A number at or
    ///        above `standbys` asks every standby, and is taken as `standbys`
    /// @param keptShareBps The share of each batch's places kept for the kept queue's requests, in
    ///        basis points, rounded up to a whole place. The open queue's requests take the rest,
    ///        and each queue takes the places the other leaves
    /// @param recordEpochs How many epochs the contract keeps the records of before one writes over an
    ///        earlier one's, at least three. An epoch's ceremony, what it signed and who has been paid
    ///        for it can be read until the epoch this many after it opens
    /// @param wordFirst Whether `submitFinal` leaves an epoch with deposits to its committee's word
    ///        for a time: through the signature phase and the first quarter of a finish window, and
    ///        until the last quarter of the off-chain attempt. True for a bridge version whose
    ///        committees give their word for a batch (`completeBatch`), false for one whose
    ///        committees give none
    struct Params {
        ISelection selection;
        ISignatureChecks checks;
        ITransactionSet transactions;
        IEmitter emitter;
        uint16 seats;
        uint16 standbys;
        uint64 offchainTime;
        uint64 nonceTime;
        uint64 signatureTime;
        uint64 finishTime;
        uint32 batchCap;
        uint64 openGas;
        uint256 seatReward;
        uint256 poolReward;
        uint256 standbyReward;
        uint16 readyPool;
        uint16 keptShareBps;
        uint32 recordEpochs;
        bool wordFirst;
    }

    /// @notice One epoch's ceremony. The six sets are bitmaps over ranks: bit r is the signer of
    ///         the epoch's place r, where rank 0 is the best. The places are the epoch's draw.
    /// @param openedAt When the epoch opened
    /// @param phaseEnd The deadline of the current phase. For a final status, the deadline of the
    ///        phase the ceremony completed or failed in, or the time of the call that ended its
    ///        finish window
    /// @param batchStart The ID of the batch's first request. A batch's requests have consecutive
    ///        IDs, given when it opens: the kept queue's first, then the open queue's
    /// @param batchCount The number of requests in the batch; zero means a heartbeat is signed
    /// @param keptFirst The position in the kept queue of the batch's first kept request
    /// @param keptCount How many of the batch's requests come from the kept queue
    /// @param openFirst The position in the open queue of the batch's first open request
    /// @param round Zero during the off-chain attempt, then the number of the on-chain round
    /// @param status Where the ceremony stands
    /// @param roundVoid True once an accusation in the signature phase has removed a member of the
    ///        round's committee, so the round cannot complete
    /// @param removed Signers who take no further part in the epoch, and the places that no credit
    ///        holds, which may not sign
    /// @param nonces Signers with a posted nonce that has never signed
    /// @param members In a nonce phase, the signers it asks to post nonces. In every other status,
    ///        the committee
    /// @param signed Committee members who have posted partial signatures in this round
    /// @param called Signers asked to post nonces in any of the epoch's on-chain rounds, and the
    ///        places that may not sign, which are never asked. Holds only those places during the
    ///        off-chain attempt
    struct State {
        uint64 openedAt;
        uint64 phaseEnd;
        uint40 batchStart;
        uint32 batchCount;
        uint16 round;
        Status status;
        bool roundVoid;
        uint40 keptFirst;
        uint32 keptCount;
        uint40 openFirst;
        uint256 removed;
        uint256 nonces;
        uint256 members;
        uint256 signed;
        uint256 called;
    }

    /// @notice What a completed epoch signed, and how the contract knows it.
    /// @param first The ID of its batch's first request
    /// @param count How many requests the batch has. Zero for an epoch that signed no deposits
    /// @param end When the epoch ended
    /// @param outputKeyX The x-only key of the committee's Taproot output. Zero for an epoch that
    ///        signed no deposits
    /// @param root The root over the batch's records the committee gave its word for
    ///        (`completeBatch`). Zero when the contract checked every signature itself
    /// @param blobHash The versioned hash of the blob that holds the batch's signatures and its
    ///        records' leaves. Zero where `root` is
    struct SignedBatch {
        uint256 first;
        uint256 count;
        uint64 end;
        bytes32 outputKeyX;
        bytes32 root;
        bytes32 blobHash;
    }

    /// @notice What aggregating a committee's key takes: its ranks, ordered so their keys are in
    ///         BIP-327 sorted order, the hints, and each rank's entry and key for the epoch.
    /// @param sortedRanks The committee's ranks in key order
    /// @param hints For each key in that order, the x and y of the key times its BIP-327
    ///        coefficient, then the x and y of the Taproot tweak times the generator
    /// @param signers The entry of each rank of `sortedRanks`, in the same order, as its reveal's
    ///        event shows it
    /// @param keys The key of each rank of `sortedRanks` for the epoch, in the same order, with its
    ///        path in its credit's list, as its check-in showed it
    struct CommitteeKeys {
        uint16[] sortedRanks;
        uint256[] hints;
        ISelection.Entry[] signers;
        ISelection.Key[] keys;
    }

    /// @notice An accusation that one nonce is not two curve points.
    /// @param rank The accused signer
    /// @param index Which of the batch's messages the nonce is for
    /// @param nonce The 66 bytes the signer posted for that message
    /// @param opening KZG openings that show `nonce` is at `index` in the blob the signer posted, as
    ///        ISignatureChecks.isInBlob takes them
    struct NonceAccusation {
        uint16 rank;
        uint256 index;
        bytes nonce;
        bytes opening;
    }

    /// @notice An accusation that one partial signature is invalid.
    /// @param rank The accused committee member
    /// @param index Which of the batch's messages the partial signature is for
    /// @param s The accused partial signature
    /// @param signatureOpening KZG openings that show `s` is at `index` in the blob the member
    ///        posted, as ISignatureChecks.isInBlob takes them
    /// @param nonces Every committee member's nonce for the message, 66 bytes each, in rank order
    /// @param nonceOpenings For each of those nonces, KZG openings that show it is at `index` in
    ///        the blob its member posted
    /// @param depositor The address that posted the deposit request the message belongs to;
    ///        unused for a heartbeat
    /// @param claim That request's claim value; unused for a heartbeat
    /// @param request That request's data; unused for a heartbeat
    /// @param context What the bridge version needs besides the request to work the message out,
    ///        which it checks itself (ITransactionSet); unused for a heartbeat
    /// @param signer The accused member's entry, as its reveal's event shows it
    /// @param key The accused member's key for this epoch, with its path in its credit's list, as
    ///        its check-in showed it, which the partial signature is checked against
    struct PartialAccusation {
        uint16 rank;
        uint256 index;
        bytes32 s;
        bytes signatureOpening;
        bytes nonces;
        bytes[] nonceOpenings;
        address depositor;
        bytes32 claim;
        bytes request;
        bytes context;
        ISelection.Entry signer;
        ISelection.Key key;
    }

    // -------------------- Events --------------------

    /// @notice A request joined a queue. `queueId` is its position in its queue, with KEPT_QUEUE
    ///         set for the kept queue. Its batch gives it its ID when it opens.
    event DepositRequested(uint256 indexed queueId, address indexed depositor, bytes32 claim, bytes request);
    /// @notice An epoch opened with its batch: IDs `batchStart` on, `keptCount` of them from the
    ///         kept queue at `keptFirst` and the rest from the open queue at `openFirst`.
    event EpochOpened(
        uint64 indexed epoch,
        uint256 batchStart,
        uint256 batchCount,
        uint256 keptFirst,
        uint256 keptCount,
        uint256 openFirst
    );
    /// @notice A signer posted its nonces in the blob with versioned hash `blobHash`.
    event NoncesPosted(uint64 indexed epoch, uint16 indexed round, uint16 indexed rank, bytes32 blobHash);
    /// @notice A committee member posted its partial signatures in the blob with versioned hash
    ///         `blobHash`.
    event PartialSignaturesPosted(uint64 indexed epoch, uint16 indexed round, uint16 indexed rank, bytes32 blobHash);
    event CommitteeKeyAggregated(uint64 indexed epoch, uint256 members, bytes32 outputKeyX, bytes32 internalKeyX);
    /// @notice A deadline passed and the ceremony moved to `status`. Logged when the state is
    ///         next stored, which can be later than the deadline itself. `phaseEnd` and `members`
    ///         are those of the new status, as `State` describes them.
    event PhaseEntered(uint64 indexed epoch, uint16 round, Status status, uint64 phaseEnd, uint256 members);
    event SignerRemoved(uint64 indexed epoch, uint16 indexed round, uint16 indexed rank, Fault fault);
    /// @notice The final signatures that completed an epoch, as `submitFinal` took them: for each
    ///         one, its message, r, s, and the y coordinate of R, 32 bytes each. A batch's are in
    ///         increasing order of message, so a request's signatures are found by its messages
    ///         and not by position.
    event FinalSignatures(uint64 indexed epoch, bytes items);
    /// @notice The committee gave its word for an epoch's batch: for `root`, over the batch's records,
    ///         and for the blob with versioned hash `blobHash`, which holds its signatures and then the
    ///         records' leaves (`completeBatch`).
    event BatchSigned(uint64 indexed epoch, bytes32 root, bytes32 blobHash);
    /// @notice An epoch's ceremony completed. `members` is its committee, as a bitmap over ranks, and
    ///         `outputKeyX` the committee's key, or zero when the epoch ended on its miners' signatures
    ///         (`completeIdle`). With EpochOpened and BatchSigned it says what an epoch signed, and by
    ///         whom, once the contract's own records of the epoch are gone.
    event CeremonyCompleted(uint64 indexed epoch, uint16 round, uint256 members, bytes32 outputKeyX, uint64 epochEnd);
    event CeremonyFailed(uint64 indexed epoch, uint16 round, uint64 epochEnd);
    /// @notice A rank's reward was paid, to the miner that claimed and revealed its solution.
    event RewardPaid(uint64 indexed epoch, uint16 indexed rank, address indexed miner, uint256 amount);

    // -------------------- Errors --------------------

    error Ceremony__InvalidParams();
    error Ceremony__NotController();
    error Ceremony__AlreadyStarted();
    error Ceremony__CeremonyRunning(uint64 epoch);
    error Ceremony__NotCurrentEpoch(uint64 epoch);
    error Ceremony__WrongPhase(Status status, uint16 round);
    error Ceremony__NotExpected(uint16 rank);
    error Ceremony__NotSigner(address caller);
    error Ceremony__BadLength();
    error Ceremony__BadCommittee();
    error Ceremony__KeyNotAggregated();
    error Ceremony__KeyAlreadyAggregated();
    error Ceremony__WrongMessage();
    error Ceremony__UnorderedMessages(uint256 index);
    error Ceremony__WrongRequest();
    error Ceremony__BadFinalSignature(uint256 index);
    error Ceremony__BadProof();
    error Ceremony__AccusationFailed();
    error Ceremony__NotComplete(uint64 epoch);
    /// @notice The epoch has not opened, or the storage its records had belongs to a later epoch now.
    error Ceremony__NoRecord(uint64 epoch);
    error Ceremony__NotEnoughGas();
    error Ceremony__NotInBatch(uint256 id);
    error Ceremony__WrongBlob();
    error Ceremony__KeySignedBefore();
    /// @notice The batch's final signatures are not taken yet: its committee's word comes first
    ///         (`WORD_FIRST`).
    error Ceremony__WaitsForWord();

    // -------------------- Epoch functions --------------------

    function start() external;
    function advance() external;

    // -------------------- Depositor functions --------------------

    function request(bytes32 claim, bytes calldata data) external returns (uint256 queueId);

    // -------------------- Signer functions --------------------

    function postNonces(uint64 epoch, uint16 round, uint16 rank, bytes32 blobHash) external;
    function postPartialSignatures(uint64 epoch, uint16 round, uint16 rank, bytes32 blobHash) external;
    function aggregateKey(uint64 epoch, CommitteeKeys calldata committee) external;
    function completeIdle(uint64 epoch, bytes32[2][] calldata signatures) external;
    function completeBatch(
        uint64 epoch,
        bytes32 root,
        bytes32 blobHash,
        bytes32[3] calldata signature,
        CommitteeKeys calldata committee
    ) external;
    function submitFinal(uint64 epoch, bytes calldata items, CommitteeKeys calldata committee) external;
    function accuseNonce(uint64 epoch, NonceAccusation calldata accusation) external;
    function accusePartialSignature(uint64 epoch, PartialAccusation calldata accusation) external;
    function claimRewards(uint64 epoch, uint256 ranks) external;

    // -------------------- Views --------------------

    function SELECTION() external view returns (ISelection);
    function CHECKS() external view returns (ISignatureChecks);
    function TRANSACTIONS() external view returns (ITransactionSet);
    function EMITTER() external view returns (IEmitter);
    function SEATS() external view returns (uint16);
    function STANDBYS() external view returns (uint16);
    function OFFCHAIN_TIME() external view returns (uint64);
    function NONCE_TIME() external view returns (uint64);
    function SIGNATURE_TIME() external view returns (uint64);
    function FINISH_TIME() external view returns (uint64);
    function BATCH_CAP() external view returns (uint32);
    function OPEN_GAS() external view returns (uint64);
    function SIGNATURES_PER_REQUEST() external view returns (uint256);
    function SEAT_REWARD() external view returns (uint256);
    function POOL_REWARD() external view returns (uint256);
    function STANDBY_REWARD() external view returns (uint256);
    function READY_POOL() external view returns (uint16);
    function KEPT_SHARE_BPS() external view returns (uint16);
    function RECORD_EPOCHS() external view returns (uint32);
    function WORD_FIRST() external view returns (bool);
    function MAX_PLACES() external view returns (uint256);
    function MAX_SEATS() external view returns (uint256);
    function KEPT_QUEUE() external view returns (uint256);
    function started() external view returns (bool);
    function ceremonyEpoch() external view returns (uint64);
    function nextRequest() external view returns (uint64);
    function nextOpen() external view returns (uint64);
    function nextKept() external view returns (uint64);
    function queueLengths() external view returns (uint256 open, uint256 kept);
    function queuedRequestHash(uint256 queueId) external view returns (bytes32);
    function requestHash(uint64 epoch, uint256 id) external view returns (bytes32);
    function nonceBlob(uint64 epoch, uint256 rank) external view returns (bytes32);
    function signatureBlob(uint64 epoch, uint256 rank) external view returns (bytes32);
    function stateOf(uint64 epoch) external view returns (State memory);
    function messageCount(uint64 epoch) external view returns (uint256);
    function heartbeatMessage(uint64 epoch) external view returns (bytes32);
    function batchMessage(uint64 epoch, bytes32 root, bytes32 blobHash) external view returns (bytes32);
    function signedBatch(uint64 epoch) external view returns (SignedBatch memory);
    function committeeKey(uint64 epoch) external view returns (MuSig2Lib.KeyAgg memory key, uint256 members);
    function rewardOf(uint64 epoch, uint16 rank) external view returns (uint256 amount, bool claimed);
}
