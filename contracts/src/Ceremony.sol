// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ICeremony} from "./interfaces/ICeremony.sol";
import {IEmitter} from "./interfaces/IEmitter.sol";
import {ISelection} from "./interfaces/ISelection.sol";
import {ISignatureChecks} from "./interfaces/ISignatureChecks.sol";
import {ITransactionSet} from "./interfaces/ITransactionSet.sol";
import {MuSig2Lib} from "./libraries/MuSig2Lib.sol";

/// @title Ceremony
/// @notice Runs each epoch's signing ceremony: it queues deposit requests, takes the signers'
///         posts, judges faults, records the result, and decides when the epoch ends. It is the
///         controller of the Selection contract.
/// @dev An epoch's committee signs one message for each signature of each request in its batch,
///      or a single heartbeat message when the batch is empty.
///
///      An epoch ends on its committee's word, and anyone may send it (SPEC.md section 8, settled):
///
///      - With deposits, the whole committee makes one more signature, once each member has
///        checked every signature of the batch: over a root of the batch's records, one for each
///        request, and the blob that holds the batch's signatures (`completeBatch`). It signs that
///        one under its key before the Taproot tweak, which is in no Bitcoin output and signs
///        nothing else, so its word is never taken for a signature of the batch. This contract
///        checks that one signature. What a record says is the bridge version's.
///      - Without deposits, each member's miner signs the heartbeat with its Ethereum address
///        (`completeIdle`).
///
///      Either takes every member. Where one will not give its word, or a miner has no key to sign
///      with, anyone can still post the committee's signatures in full, which this contract then
///      checks one by one (`submitFinal`). Where committees give their word for a batch
///      (WORD_FIRST), a batch's signatures are taken that way only once the word has had its time:
///      after the signature phase and the first quarter of a finish window, and in the last
///      quarter of the off-chain attempt. Whoever holds the signatures could otherwise complete
///      the epoch before its committee has checked them and given its word, and leave it with no
///      root over its records.
///
///      Signing is tried off-chain first, by the seats among themselves. If the epoch has not
///      ended by the off-chain deadline, an on-chain round runs. It has three phases, each with a
///      deadline:
///
///      - Nonce phase. The seats and the first READY_POOL standbys, the ready pool, post nonces.
///        At the deadline whoever was asked and did not post is out, and the committee is the
///        best-ranked signers who posted. When too few posted to fill it, another nonce phase
///        calls more standbys, as many as are missing and READY_POOL more, until the
///        committee is full or the standbys run out. No committee was complete before, so the
///        nonces already posted have signed nothing and still count.
///      - Signature phase. Committee members post partial signatures. A member who has not posted
///        by the deadline is out.
///      - Finish window. Opens when every member has posted, and waits for what their posts lead
///        to: the committee's word or its signatures, which complete the epoch, or an accusation that
///        holds, which starts the next round. Either ends the window at once, so it can be long: a
///        backstop that takes far more than a few blocks bought or filled to keep a call out of.
///        If it runs out, the epoch fails.
///
///      When a member is removed after the committee was fixed, the round is void and a new one
///      starts: at once in the finish window, and at the deadline of the signature phase, so that
///      every bad post of the round can be accused there and several cost one new round. In the
///      new nonce phase the members of the voided committee post again, because they may have
///      signed with their old nonces. A standby who posted and has never been on a committee has
///      never signed, so its nonce is still good. The phase also calls more standbys, as many as
///      it takes to fill the committee and leave READY_POOL of them ready besides.
///
///      A standby outside the ready pool posts nothing unless it is called, and standbys are
///      called in rank order. A standby that is never called is paid after an on-chain round as
///      it is after an epoch signed off-chain.
///
///      A signer is removed only for what this contract checks itself: a missed deadline, a nonce
///      that is not two curve points, or a partial signature that fails the BIP-327 check. An
///      accusation that does not hold reverts and changes nothing. Anyone may accuse. After an
///      epoch failed, its last round's posts can be accused for FINISH_TIME more, so a signer that
///      kept every accusation out until the epoch failed still loses its credit.
///
///      Phases move by the clock, and only the finish window also ends by a call. Nothing is
///      stored when a deadline passes; the stored state is brought up to date at the start of the
///      next call, which also logs each deadline it passes, and `stateOf` shows the result without
///      storing it.
///
///      A completed or failed ceremony never runs again, so `epochEnd` works out the end of the
///      epoch from the stored state and the time. The selection contract reads it to close mining
///      for the next ranking, and `advance` is the one call that moves on to the next epoch,
///      whether this one completed or failed.
///
///      The contract stores no nonce or partial signature. A signer posts them in a blob (EIP-4844),
///      and the contract keeps the blob's versioned hash. An accusation proves the items it needs
///      with KZG openings of the blob.
///
///      An epoch's places are the ones the selection contract hands over when it opens: its
///      draw's, from the credit of the rankings before it (SPEC.md section 8, settled). A rank is
///      a place in that order, seats first. A place that no credit holds starts out removed and is
///      never called. An epoch whose credits hold fewer places than it has seats has no committee
///      and fails as it opens. Every
///      removal for a fault is handed to the selection contract when the next epoch opens, and one
///      proven after that at the opening that follows, and cancels the credit that held the place
///      (SPEC.md section 8, settled).
///
///      Rewards go only to the places of a completed epoch, through `claimRewards`, in three
///      grades: a committee member, a standby in a place of the ready pool, and a later standby
///      (SPEC.md section 8, settled). The calls that move an epoch forward (`advance`,
///      `aggregateKey`, those that complete it and the accusations) earn nothing: what pays whoever
///      sends them is open (SPEC.md section 8).
///
///      Requests wait in two queues, and the transaction set says which one each joins: the kept
///      queue, which has KEPT_SHARE_BPS of every batch's places kept for it, or the open queue.
///      Each queue takes the places the other leaves empty. A request's ID is given when its
///      batch opens, so each batch's requests have consecutive IDs, the kept queue's first, and
///      everything downstream sees one run of IDs per batch.
///
///      What the contract keeps of an epoch sits in one of RECORD_EPOCHS slots, which the epochs take
///      in turn, so a new epoch writes over an old one's words in place of filling new ones. From the
///      moment a later epoch takes its slot nothing of the old epoch can be read here
///      (`Ceremony__NoRecord`), its rewards that nobody claimed among it. The event log keeps what each
///      epoch signed and who signed it. Whoever deploys the portal that mints on these records checks
///      that they last as long as a deposit may mint.
///
///      What only an accusation reads is kept for POST_EPOCHS epochs alone: the hashes of the blobs a
///      round's signers posted in, and the key stored to judge a partial signature by. An accusation is
///      taken of the epoch whose ceremony runs and, while its removals can still be handed on, of the
///      failed one before it, and of no earlier epoch whatever the clock says. So a round's posts write
///      over those of the round three epochs before, which nothing can read any more.
///
///      It holds nothing specific to a bridge version. What a request means, which queue it
///      joins, how many requests a new batch holds, and which messages a request's signatures
///      sign come from the ITransactionSet contract.
contract Ceremony is ICeremony {
    // -------------------- Types --------------------
    /// @dev The requests of one batch, as its first epoch opened it: a run of IDs, and where each
    ///      queue's part of it starts.
    struct Batch {
        uint40 batchStart;
        uint32 batchCount;
        uint40 keptFirst;
        uint32 keptCount;
        uint40 openFirst;
    }

    /// @dev What a completed epoch was signed with, as `SignedBatch` describes it.
    struct Result {
        bytes32 outputKeyX;
        bytes32 root;
        bytes32 blobHash;
    }

    // -------------------- Constants --------------------
    /// @notice The largest number of seats plus standbys: what one word holds a bit for beside the
    ///         epoch it belongs to (`_claimed`).
    uint256 public constant MAX_PLACES = 192;
    /// @dev The fewest epochs the records may be kept: the one whose ceremony runs, the one before it,
    ///      which can still be accused, and the one before that, whose faults an opening hands on.
    uint256 internal constant MIN_RECORD_EPOCHS = 3;
    /// @dev How many epochs the posts of an epoch's rounds and the key stored for it are kept: the epoch
    ///      whose ceremony runs, the one before it, which can still be accused, and one more.
    uint256 internal constant POST_EPOCHS = 3;
    /// @dev A public nonce is two compressed points.
    uint256 internal constant NONCE_SIZE = 66;
    uint256 internal constant PARTIAL_SIZE = 32;
    /// @dev A final signature arrives as its message, r, s, and the y coordinate of R.
    uint256 internal constant FINAL_ITEM_SIZE = 128;
    /// @dev The most bytes a full batch's final signatures may come to as they arrive, so that one
    ///      transaction can carry them (`submitFinal`). Nodes relay no transaction above 128 KiB, and
    ///      this leaves room for the rest of the call once the committee's key is stored
    ///      (`aggregateKey`).
    uint256 internal constant FINAL_BYTES_MAX = 120_000;
    /// @dev A final signature in the blob of a batch: its r and s.
    uint256 internal constant SIGNATURE_SIZE = 64;
    /// @dev The leaf of a record in that blob, after the signatures.
    uint256 internal constant LEAF_SIZE = 32;
    uint256 internal constant KEY_SIZE = 33;
    /// @dev The data one blob carries: 4096 field elements of 31 data bytes each, as
    ///      SignatureChecks reads them.
    uint256 internal constant BLOB_DATA_BYTES = 126_976;
    /// @dev The version byte of a versioned hash made from a KZG commitment, the only kind the
    ///      point evaluation precompile opens (EIP-4844).
    uint256 internal constant KZG_HASH_VERSION = 0x01;
    /// @notice The most seats a committee may have. An accusation of a partial signature opens every
    ///         member's nonce in its blob, up to four field elements each, and with more seats it
    ///         would not fit in one transaction under EIP-7825's gas cap.
    uint256 public constant MAX_SEATS = 48;
    uint256 internal constant BPS = 10_000;
    /// @notice The bit a queue ID carries for the kept queue. A queue ID is a request's position
    ///         in its queue, with this bit set for the kept queue.
    uint256 public constant KEPT_QUEUE = 1 << 63;
    /// @dev SHA-256 of the tag "azad-btc/heartbeat/v1".
    bytes32 internal constant HEARTBEAT_TAG = 0x9e8f7e7bef099f2b17f0ad3ff6595abf17925b88a5689d8fcbe70e4ab6a8820c;
    /// @dev SHA-256 of the tag "azad-btc/batch/v1".
    bytes32 internal constant BATCH_TAG = 0xc8643b4157f694698c8000d057b425268a4d073c775a494d1128dab6277ee43e;

    // -------------------- Immutables --------------------
    ISelection public immutable SELECTION;
    ISignatureChecks public immutable CHECKS;
    ITransactionSet public immutable TRANSACTIONS;
    IEmitter public immutable EMITTER;
    uint16 public immutable SEATS;
    uint16 public immutable STANDBYS;
    uint64 public immutable OFFCHAIN_TIME;
    uint64 public immutable NONCE_TIME;
    uint64 public immutable SIGNATURE_TIME;
    uint64 public immutable FINISH_TIME;
    uint32 public immutable BATCH_CAP;
    /// @notice The gas the transaction set is given to open a batch.
    uint64 public immutable OPEN_GAS;
    uint256 public immutable SIGNATURES_PER_REQUEST;
    uint256 public immutable SEAT_REWARD;
    uint256 public immutable POOL_REWARD;
    uint256 public immutable STANDBY_REWARD;
    /// @notice How many standbys after the seats an on-chain round's first nonce phase asks to
    ///         post, and how many a later phase calls beyond those the committee is short: the
    ///         ready pool. At most STANDBYS, which asks every standby at once.
    uint16 public immutable READY_POOL;
    /// @notice The share of each batch's places kept for the kept queue, in basis points, rounded
    ///         up to a whole place.
    uint16 public immutable KEPT_SHARE_BPS;
    /// @notice How many epochs the records of an epoch are kept.
    uint32 public immutable RECORD_EPOCHS;
    /// @notice Whether `submitFinal` leaves an epoch with deposits to its committee's word for a
    ///         time before it takes the batch's signatures. Set where the bridge version's committees
    ///         give their word for a batch (`completeBatch`).
    bool public immutable WORD_FIRST;

    // -------------------- State --------------------
    /// @notice True once `start` has opened mining for the first epoch.
    bool public started;
    /// @notice The epoch whose ceremony is running or was the last to run. Zero until the first
    ///         ranking is finalized.
    uint64 public ceremonyEpoch;
    /// @notice The ID the next batched request gets.
    uint64 public nextRequest;
    /// @notice The position of each queue's first request that is in no batch yet.
    uint64 public nextOpen;
    uint64 public nextKept;

    /// @dev Each queue's requests in order, as the hash of their depositor, claim value and data.
    bytes32[] internal _open;
    bytes32[] internal _kept;
    /// @dev Each epoch's ceremony, at the slot it has taken (`_slotOf`). The other records below are
    ///      at the same slot.
    mapping(uint256 slot => State) internal _states;
    /// @dev What each completed epoch with deposits was signed with. One an earlier epoch left stays
    ///      until this one completes.
    mapping(uint256 slot => Result) internal _results;
    /// @dev The versioned hash of the blob each signer last posted its nonces in, and its partial
    ///      signatures, at the slot the epoch has among the posts (`_postSlotOf`). Those of this epoch
    ///      are the ones its state names the signers of.
    mapping(uint256 postSlot => mapping(uint256 rank => bytes32)) internal _nonceBlobs;
    mapping(uint256 postSlot => mapping(uint256 rank => bytes32)) internal _signatureBlobs;
    /// @dev The last key stored to judge partial signatures by, the epoch that stored it, and the
    ///      committee it belongs to, at the same slot.
    mapping(uint256 postSlot => MuSig2Lib.KeyAgg) internal _keys;
    mapping(uint256 postSlot => uint256) internal _keyEpoch;
    mapping(uint256 postSlot => uint256) internal _keyMembers;
    /// @dev The ranks whose reward has been paid, as a bitmap in the low MAX_PLACES bits, and above
    ///      them the epoch they were paid for.
    mapping(uint256 slot => uint256) internal _claimed;
    /// @dev Committee keys, by x-only output key, whose final signatures completed an epoch through
    ///      `submitFinal`.
    mapping(bytes32 outputKeyX => bool) internal _signedKeys;

    // -------------------- Constructor --------------------
    /// @param params The contracts this one works with, the committee size, the phase lengths,
    ///        the batch cap, the rewards, the ready pool's size, the kept queue's share, how long the
    ///        records are kept, and whether the committee's word comes first
    constructor(Params memory params) {
        if (
            params.seats < 2 || params.seats > MAX_SEATS || uint256(params.seats) + params.standbys > MAX_PLACES
                || params.offchainTime == 0 || params.nonceTime == 0 || params.signatureTime == 0
                || params.finishTime == 0 || params.batchCap == 0 || params.openGas == 0 || params.keptShareBps > BPS
                || params.recordEpochs < MIN_RECORD_EPOCHS
        ) revert Ceremony__InvalidParams();
        if (params.selection.CONTROLLER() != address(this)) revert Ceremony__NotController();
        // A failed epoch's posts can be accused for the length of a finish window, and only until the
        // second epoch after it opens (`_requireAccusable`). The selection contract opens that one no
        // sooner than two reveal windows and its minimum epoch time after the failed epoch ended: the
        // reveals of the ranking then being mined, and the whole mining and the reveals of the next.
        // A finish window of at most that length leaves a bad post its whole time to be proven.
        uint256 minEpochTime = params.selection.MIN_EPOCH_TIME();
        uint256 revealWindow = params.selection.REVEAL_WINDOW();
        if (params.finishTime > minEpochTime + 2 * revealWindow) revert Ceremony__InvalidParams();
        uint256 signaturesPerRequest = params.transactions.signaturesPerRequest();
        // Each blob has to hold its part of a full batch: one signer's nonces, which are larger than its
        // partial signatures, or the final signatures with the records' leaves after them. The final
        // signatures also have to fit one transaction as `submitFinal` takes them, which is the
        // tightest of the three at these item sizes.
        uint256 messages = params.batchCap * signaturesPerRequest;
        if (
            messages == 0 || messages * NONCE_SIZE > BLOB_DATA_BYTES
                || messages * SIGNATURE_SIZE + params.batchCap * LEAF_SIZE > BLOB_DATA_BYTES
                || messages * FINAL_ITEM_SIZE > FINAL_BYTES_MAX
        ) revert Ceremony__InvalidParams();

        SELECTION = params.selection;
        CHECKS = params.checks;
        TRANSACTIONS = params.transactions;
        EMITTER = params.emitter;
        SEATS = params.seats;
        STANDBYS = params.standbys;
        OFFCHAIN_TIME = params.offchainTime;
        NONCE_TIME = params.nonceTime;
        SIGNATURE_TIME = params.signatureTime;
        FINISH_TIME = params.finishTime;
        BATCH_CAP = params.batchCap;
        OPEN_GAS = params.openGas;
        SIGNATURES_PER_REQUEST = signaturesPerRequest;
        SEAT_REWARD = params.seatReward;
        POOL_REWARD = params.poolReward;
        STANDBY_REWARD = params.standbyReward;
        // A pool set above the standbys asks every standby, as a pool of their number does.
        READY_POOL = params.readyPool < params.standbys ? params.readyPool : params.standbys;
        KEPT_SHARE_BPS = params.keptShareBps;
        RECORD_EPOCHS = params.recordEpochs;
        WORD_FIRST = params.wordFirst;
    }

    // -------------------- Epoch functions --------------------

    /// @notice Opens mining for the first epoch. No ceremony runs before it, so nothing holds the
    ///         epoch open and its mining period is the selection contract's minimum epoch time.
    function start() external {
        if (started) revert Ceremony__AlreadyStarted();
        started = true;
        SELECTION.start(SEATS, STANDBYS);
    }

    /// @notice Ends the current epoch, whether its ceremony completed or failed: finalizes the
    ///         ranking that was being mined, opens that epoch's ceremony with the places the
    ///         selection contract hands over, and takes its batch from the front of the two
    ///         queues.
    /// @dev The selection contract only allows this once mining for that ranking has closed,
    ///      which it works out from `epochEnd`, and once the epoch's draw is over. A failure is
    ///      logged here. The ending epoch's removals are handed over with the call, so the credits
    ///      behind them are cancelled before the new epoch's places are read. So are those of the
    ///      epoch before it when that one failed, since a fault of it can have been proven since.
    ///
    ///      The batch of a failed epoch goes whole to the epoch that opens here, as it was opened,
    ///      since the transaction set may have fixed what each of its requests is signed with.
    ///      Otherwise the transaction set is asked how many of the waiting requests the new batch
    ///      holds, up to the batch cap, and the two queues share them out (`_takeBatch`). An
    ///      epoch in the first window of credit takes no deposits (SPEC.md section 8, settled),
    ///      and neither does one with no committee: each opens with an empty batch and leaves the
    ///      requests in their queues.
    ///
    ///      With fewer places than seats the epoch fails as it opens. Its end is the second after,
    ///      so mining for the next ranking closes after its minimum time.
    function advance() external {
        uint64 ending = ceremonyEpoch;
        Batch memory carried;
        uint256 faults;
        uint256 lateFaults;
        if (ending != 0) {
            State memory ended = _sync(ending);
            if (ended.status == Status.Failed) {
                emit CeremonyFailed(ending, ended.round, ended.phaseEnd + 1);
                carried = Batch({
                    batchStart: ended.batchStart,
                    batchCount: ended.batchCount,
                    keptFirst: ended.keptFirst,
                    keptCount: ended.keptCount,
                    openFirst: ended.openFirst
                });
            } else if (ended.status != Status.Complete) {
                revert Ceremony__CeremonyRunning(ending);
            }
            faults = ended.removed;
            State storage earlier = _states[(ending - 1) % RECORD_EPOCHS];
            if (ending != 1 && earlier.status == Status.Failed) lateFaults = earlier.removed;
        }
        (uint256 available, bool deposits) = SELECTION.advance(SEATS, STANDBYS, faults, lateFaults);

        uint64 epoch = ending + 1;
        // Every field is set here, so nothing an earlier epoch left in the slot is this one's.
        State storage state = _states[epoch % RECORD_EPOCHS];
        uint256 places = _places();
        // The off-chain attempt is made by the seats alone: the best-ranked places that may sign.
        uint256 seats = _bestRanked(available & places);
        if (carried.batchCount != 0) {
            state.batchStart = carried.batchStart;
            state.batchCount = carried.batchCount;
            state.keptFirst = carried.keptFirst;
            state.keptCount = carried.keptCount;
            state.openFirst = carried.openFirst;
        } else {
            _takeBatch(epoch, state, deposits && seats != 0);
        }
        ceremonyEpoch = epoch;
        state.openedAt = uint64(block.timestamp);
        state.phaseEnd = uint64(block.timestamp) + (seats == 0 ? 0 : OFFCHAIN_TIME);
        state.status = seats == 0 ? Status.Failed : Status.Offchain;
        (state.round, state.roundVoid) = (0, false);
        // A place that may not sign counts as called and removed, so no phase asks it for nonces
        // and it earns nothing.
        uint256 absent = places & ~available;
        (state.removed, state.called) = (absent, absent);
        (state.members, state.nonces, state.signed) = (seats, 0, 0);

        emit EpochOpened(epoch, state.batchStart, state.batchCount, state.keptFirst, state.keptCount, state.openFirst);
    }

    // -------------------- Depositor functions --------------------

    /// @notice Queues a deposit request, in the queue the bridge version's ITransactionSet names.
    ///         It joins the batch of the next epoch that has room for it.
    /// @param claim The request's claim value, which decides who receives the tokens minted for
    ///        the deposit. The bridge version's ITransactionSet says what it must be
    /// @param data The request, in the form the bridge version's ITransactionSet accepts
    /// @return queueId The request's position in its queue, with KEPT_QUEUE set for the kept queue
    function request(bytes32 claim, bytes calldata data) external returns (uint256 queueId) {
        bool kept = TRANSACTIONS.validate(claim, data);
        bytes32 hash = _requestHash(msg.sender, claim, data);
        if (kept) {
            queueId = KEPT_QUEUE | _kept.length;
            _kept.push(hash);
        } else {
            queueId = _open.length;
            _open.push(hash);
        }
        emit DepositRequested(queueId, msg.sender, claim, data);
    }

    // -------------------- Signer functions --------------------

    /// @notice Posts a signer's nonces for every message of the batch in the transaction's first
    ///         blob: one 66-byte public nonce per message, in message order, from the start of
    ///         the blob's data as SignatureChecks reads it. Data after them is not part of the
    ///         post.
    /// @dev Open to the signers the current nonce phase asks: the seats and the ready pool in a
    ///      round's first, the standbys called to fill the committee in a phase that follows it,
    ///      and the members of a voided committee with the standbys called beside them in a later
    ///      round's. One post per signer per phase.
    ///
    ///      The contract cannot read a blob, so it keeps the blob's versioned hash, and
    ///      `accuseNonce` and `accusePartialSignature` open the nonces they need from it.
    /// @param epoch The epoch whose ceremony is running
    /// @param round The on-chain round the post is for
    /// @param rank The signer's rank; the caller must be its miner, the owner of the credit that
    ///        holds the place (ISelection.minerAt)
    /// @param blobHash The versioned hash of the blob, which must be the transaction's first. The
    ///        miner's call names it, so whoever sends a call the miner authorized cannot put
    ///        another blob in its place
    function postNonces(uint64 epoch, uint16 round, uint16 rank, bytes32 blobHash) external {
        State memory state = _syncCurrent(epoch);
        if (state.status != Status.Nonce || round != state.round) {
            revert Ceremony__WrongPhase(state.status, state.round);
        }
        uint256 bit = _bit(rank);
        if (state.members & bit == 0 || state.removed & bit != 0 || state.nonces & bit != 0) {
            revert Ceremony__NotExpected(rank);
        }
        _requireSigner(epoch, rank);
        _requireBlob(blobHash);
        _states[_slotOf(epoch)].nonces = state.nonces | bit;
        _nonceBlobs[_postSlotOf(epoch)][rank] = blobHash;
        emit NoncesPosted(epoch, round, rank, blobHash);
    }

    /// @notice Posts a committee member's partial signatures for every message of the batch in
    ///         the transaction's first blob: one 32-byte partial signature per message, in
    ///         message order, from the start of the blob's data as SignatureChecks reads it.
    ///         Data after them is not part of the post.
    /// @dev One post per member per round. The contract keeps the blob's versioned hash, and
    ///      `accusePartialSignature` opens the partial signature it needs from it.
    /// @param epoch The epoch whose ceremony is running
    /// @param round The on-chain round the post is for
    /// @param rank The member's rank; the caller must be its miner, as in `postNonces`
    /// @param blobHash The versioned hash of the blob, which must be the transaction's first, as
    ///        in `postNonces`
    function postPartialSignatures(uint64 epoch, uint16 round, uint16 rank, bytes32 blobHash) external {
        State memory state = _syncCurrent(epoch);
        if (state.status != Status.Signature || round != state.round) {
            revert Ceremony__WrongPhase(state.status, state.round);
        }
        uint256 bit = _bit(rank);
        if (state.members & bit == 0 || state.removed & bit != 0 || state.signed & bit != 0) {
            revert Ceremony__NotExpected(rank);
        }
        _requireSigner(epoch, rank);
        _requireBlob(blobHash);
        _states[_slotOf(epoch)].signed = state.signed | bit;
        _signatureBlobs[_postSlotOf(epoch)][rank] = blobHash;
        emit PartialSignaturesPosted(epoch, round, rank, blobHash);
    }

    /// @notice Aggregates the current committee's key and stores it, which an accusation of a
    ///         partial signature needs.
    /// @dev Anyone may call it once the committee is known: during the off-chain attempt, when
    ///      the committee is the seats, from the signature phase of an on-chain round, and while a
    ///      failed epoch's posts can still be accused. The calls that complete an epoch do not need
    ///      it: they can aggregate the key themselves.
    ///
    ///      A failed epoch's key serves only to judge a partial signature of its last round, so it is
    ///      stored only where a member posted one. Where none did, the epoch may have failed in a
    ///      nonce phase, and its `members` are then the signers that phase asked and no committee.
    /// @param epoch The epoch whose ceremony is running, or that failed at most FINISH_TIME ago
    /// @param committee The committee's ranks in key order, the hints, and each rank's entry and
    ///        key, which are aggregated once the selection contract has checked them
    function aggregateKey(uint64 epoch, CommitteeKeys calldata committee) external {
        State memory state = _sync(epoch);
        if (state.status != Status.Offchain) _requireAccusable(epoch, state);
        if (state.status == Status.Failed && state.signed == 0) revert Ceremony__WrongPhase(state.status, state.round);
        if (_hasKey(epoch, state.members)) revert Ceremony__KeyAlreadyAggregated();
        MuSig2Lib.KeyAgg memory key = _aggregate(epoch, state.members, committee);
        uint256 slot = _postSlotOf(epoch);
        _keys[slot] = key;
        (_keyEpoch[slot], _keyMembers[slot]) = (epoch, state.members);
        emit CommitteeKeyAggregated(epoch, state.members, key.outputKeyX, key.internalKeyX);
    }

    /// @notice Completes an epoch with no deposits on its committee's word: each member's miner has
    ///         signed the heartbeat with its Ethereum address.
    /// @dev Anyone may call it, whenever `submitFinal` would take the committee's signatures. A
    ///      signature is over the heartbeat message itself. That is a SHA-256 hash under a tag of its
    ///      own, so it is the hash of no Ethereum transaction or message. A miner that is a contract
    ///      has no key to sign with, and its epoch completes through `submitFinal`.
    /// @param epoch The epoch whose ceremony is running
    /// @param signatures For each member, in rank order, its miner's signature in EIP-2098's short
    ///        form: r, then s with the parity of R's y in its top bit
    function completeIdle(uint64 epoch, bytes32[2][] calldata signatures) external {
        State memory state = _completable(epoch);
        if (state.batchCount != 0) revert Ceremony__WrongMessage();
        address[] memory miners = SELECTION.minersOf(epoch, state.members);
        if (signatures.length != miners.length) revert Ceremony__BadLength();
        bytes32 message = heartbeatMessage(epoch);
        for (uint256 i = 0; i < miners.length; i++) {
            uint256 vs = uint256(signatures[i][1]);
            // The top bit is the parity, 0 or 1, and the bits below it are s.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8 v = 27 + uint8(vs >> 255);
            address found = ecrecover(message, v, signatures[i][0], bytes32(vs & (type(uint256).max >> 1)));
            if (found == address(0) || found != miners[i]) revert Ceremony__BadFinalSignature(i);
        }
        _complete(epoch, state, 0);
    }

    /// @notice Completes an epoch with deposits on its committee's word: one signature by the whole
    ///         committee, under its key before the Taproot tweak, over the root of the batch's records
    ///         and the blob that holds its signatures.
    /// @dev Anyone may call it while the committee can complete the epoch: in the off-chain attempt,
    ///      and in the signature phase or finish window of a round no accusation has voided. The
    ///      transaction's first blob must be the one the committee signed for. The signature needs every
    ///      member, and a member signs only once it has checked each record and each signature itself,
    ///      so one honest member is enough for the batch to be what the records say. The deposits rest
    ///      on the same: taking one needs a signature by every member's key.
    ///
    ///      The word is checked under the committee's internal key: the aggregate of its members' keys
    ///      with no tweak. The batch's signatures are under the output key, which the deposits pay to
    ///      and `submitFinal` checks its items under. A BIP-340 signature commits to the key it is made
    ///      under, so one made under either key fails under the other. `submitFinal` cannot tell which
    ///      request an item is for, and takes any signature under the output key: a word under that key
    ///      could be posted there in the place of one request's signature, and one under the internal
    ///      key cannot. The epoch's result and its events name the output key all the same.
    ///
    ///      The message names the chain, this contract and the epoch, so what the committee of another
    ///      epoch signed, one that failed among them, completes nothing here.
    ///
    ///      The blob's data, as SignatureChecks reads it, is the r and s of every message's signature,
    ///      in message order, then the leaf of each request's record, in the batch's order. The root is
    ///      MerkleLib's over those leaves. This contract checks neither: whoever relies on a record
    ///      proves it against the root.
    /// @param epoch The epoch whose ceremony is running
    /// @param root The root over the batch's records. Never zero
    /// @param blobHash The versioned hash of the blob
    /// @param signature The committee's signature of `batchMessage` under its internal key: r, s, and
    ///        the even y coordinate of the point with x coordinate r
    /// @param committee The committee's ranks in key order, the hints, and each rank's entry and key.
    ///        Ignored, and may be empty, when the committee's key is stored
    function completeBatch(
        uint64 epoch,
        bytes32 root,
        bytes32 blobHash,
        bytes32[3] calldata signature,
        CommitteeKeys calldata committee
    ) external {
        State memory state = _completable(epoch);
        if (state.batchCount == 0 || root == 0) revert Ceremony__WrongMessage();
        _requireBlob(blobHash);
        (bytes32 outputKeyX, bytes32 internalKeyX) = _keysOf(epoch, state.members, committee);
        bytes memory item = abi.encode(batchMessage(epoch, root, blobHash), signature);
        if (CHECKS.firstInvalidFinal(internalKeyX, item) != 1) revert Ceremony__BadFinalSignature(0);
        _results[_slotOf(epoch)] = Result({outputKeyX: outputKeyX, root: root, blobHash: blobHash});
        emit BatchSigned(epoch, root, blobHash);
        _complete(epoch, state, outputKeyX);
    }

    /// @notice Posts the committee's final signatures, one per message. If every one verifies,
    ///         the ceremony is complete.
    /// @dev Anyone may call it: before the off-chain deadline for the seats' signatures, and in
    ///      the signature phase or finish window of an on-chain round for that round's
    ///      committee. Completing fixes the end of the epoch, which `epochEnd` then reports: the
    ///      second after the call in the finish window, which the call ends, and the second after
    ///      the phase's deadline before it.
    ///
    ///      Where committees give their word for a batch (WORD_FIRST), a batch's signatures wait for
    ///      it: this call is refused through the signature phase and the first quarter of a finish
    ///      window, and until the last quarter of the off-chain attempt. The partial signatures of an
    ///      on-chain round are public, so anyone can add them up, and sooner than the members can
    ///      check the batch and sign once more. Taken here first, the signatures would complete the
    ///      epoch with no root over its records, and leave the word nothing to complete. A heartbeat's
    ///      signature waits for nothing.
    ///
    ///      A heartbeat's one message is checked against the contract's own. A batch's messages
    ///      are not worked out here, so this call cannot tell which request a signature is for,
    ///      and a position in `items` means nothing. The items must instead be in strictly
    ///      increasing order of message. That leaves one way to post a set of signatures and no
    ///      way to post one twice, so nobody can complete the epoch with the committee's
    ///      signatures rearranged, or with one left out and another repeated.
    ///
    ///      What that proves: the items are as many valid signatures by the committee's key as the
    ///      batch has messages, no two over the same message, and that key completed no epoch here
    ///      before. The key needs every member. ITransactionSet gives every request its own
    ///      messages, so the items are the batch's signatures, each once, unless every member
    ///      signed other messages with the same key. The committee's word for the batch is no such
    ///      message: it is signed under the key before the tweak (`completeBatch`), and does not
    ///      verify here. Each member signs with its credit's key for this epoch alone (SPEC.md
    ///      rule 9), so no two epochs' committees share a key. A key that completed an epoch here
    ///      is refused all the same. Whoever relies on a request's signatures works out its
    ///      messages and looks for them in the `FinalSignatures` event, which is the only place
    ///      the items are kept.
    /// @param epoch The epoch whose ceremony is running
    /// @param items For each signature: its message, its r and s, and the even y coordinate of
    ///        the point with x coordinate r, 32 bytes each. A batch's are in strictly increasing
    ///        order of message
    /// @param committee The committee's ranks in key order, the hints, and each rank's entry and key.
    ///        Ignored, and may be empty, when the committee's key is stored
    function submitFinal(uint64 epoch, bytes calldata items, CommitteeKeys calldata committee) external {
        State memory state = _completable(epoch);
        uint256 count = _messageCount(state);
        if (items.length != FINAL_ITEM_SIZE * count) revert Ceremony__BadLength();
        if (state.batchCount == 0) {
            if (bytes32(items[0:32]) != heartbeatMessage(epoch)) revert Ceremony__WrongMessage();
        } else {
            if (WORD_FIRST) _requireWordWaited(state);
            _requireAscending(items, count);
        }

        (bytes32 outputKeyX,) = _keysOf(epoch, state.members, committee);
        if (_signedKeys[outputKeyX]) revert Ceremony__KeySignedBefore();
        uint256 firstInvalid = CHECKS.firstInvalidFinal(outputKeyX, items);
        if (firstInvalid != count) revert Ceremony__BadFinalSignature(firstInvalid);

        _signedKeys[outputKeyX] = true;
        _results[_slotOf(epoch)] = Result({outputKeyX: outputKeyX, root: 0, blobHash: 0});
        emit FinalSignatures(epoch, items);
        _complete(epoch, state, outputKeyX);
    }

    /// @notice Accuses a signer of having posted a nonce that is not two curve points. If the
    ///         contract's own check agrees, the signer is removed.
    /// @dev Reverts when the nonce is valid, so a false accusation changes nothing.
    /// @param epoch The epoch whose ceremony is running, or that failed at most FINISH_TIME ago
    /// @param accusation The accused nonce and the proof that the signer posted it
    function accuseNonce(uint64 epoch, NonceAccusation calldata accusation) external {
        State memory state = _sync(epoch);
        if (state.status != Status.Nonce) _requireAccusable(epoch, state);
        uint16 rank = accusation.rank;
        uint256 bit = _bit(rank);
        if (state.nonces & bit == 0 || state.removed & bit != 0) revert Ceremony__NotExpected(rank);
        if (!_inBlob(
                _nonceBlobs[_postSlotOf(epoch)][rank],
                accusation.nonce,
                NONCE_SIZE,
                accusation.index,
                _messageCount(state),
                accusation.opening
            )) revert Ceremony__BadProof();
        if (CHECKS.isValidNonce(accusation.nonce)) revert Ceremony__AccusationFailed();
        _remove(epoch, state, rank, Fault.InvalidNonce);
    }

    /// @notice Accuses a committee member of having posted an invalid partial signature. The
    ///         contract runs the BIP-327 check itself and removes the member if it fails.
    /// @dev Reverts when the partial signature is valid, so a false accusation changes nothing.
    ///      It also reverts when one of the nonces is not two curve points: that is a different
    ///      fault, with `accuseNonce` as its accusation. The message is never taken from the
    ///      caller. It is the heartbeat, or what ITransactionSet derives from the request.
    /// @param epoch The epoch whose ceremony is running, or that failed at most FINISH_TIME ago
    /// @param accusation The accused partial signature and the data the check needs
    function accusePartialSignature(uint64 epoch, PartialAccusation calldata accusation) external {
        State memory state = _sync(epoch);
        _requireAccusable(epoch, state);
        if (!_hasKey(epoch, state.members)) revert Ceremony__KeyNotAggregated();
        uint256 bit = _bit(accusation.rank);
        if (state.members & bit == 0 || state.removed & bit != 0 || state.signed & bit == 0) {
            revert Ceremony__NotExpected(accusation.rank);
        }
        uint256 count = _messageCount(state);
        if (!_inBlob(
                _signatureBlobs[_postSlotOf(epoch)][accusation.rank],
                abi.encodePacked(accusation.s),
                PARTIAL_SIZE,
                accusation.index,
                count,
                accusation.signatureOpening
            )) revert Ceremony__BadProof();

        uint256 signerIndex = _checkNonces(epoch, state.members, accusation, count);
        bytes32 m = _messageFor(epoch, state, accusation);
        SELECTION.checkKey(epoch, accusation.rank, accusation.signer, accusation.key);
        if (CHECKS.verifyPartialSignature(
                _keys[_postSlotOf(epoch)],
                accusation.nonces,
                signerIndex,
                accusation.key.prefix,
                accusation.key.x,
                accusation.s,
                m
            )) revert Ceremony__AccusationFailed();
        _remove(epoch, state, accusation.rank, Fault.InvalidPartialSignature);
    }

    /// @notice Pays the rewards of a completed epoch for the given ranks, each whole to the rank's
    ///         miner, which signs for it (SPEC.md section 8, settled). The address the solution behind
    ///         it was mined for earns nothing. Anyone may call it; a rank already paid is skipped.
    /// @dev A reward can be claimed for as long as the epoch's records are kept here and its draw in the
    ///      selection contract.
    /// @param epoch The completed epoch
    /// @param ranks The ranks to pay, as a bitmap. A rank no credit held earned nothing, and is skipped
    function claimRewards(uint64 epoch, uint256 ranks) external {
        uint256 slot = _slotOf(epoch);
        State memory state = _states[slot];
        if (state.status != Status.Complete) revert Ceremony__NotComplete(epoch);
        uint256 claimed = _claimedOf(epoch);
        // A signer that was removed earns nothing, and a place no credit held counts as removed.
        uint256 due = ranks & _places() & ~claimed & ~state.removed;
        _claimed[slot] = (uint256(epoch) << MAX_PLACES) | claimed | due;
        address[] memory miners = SELECTION.minersOf(epoch, due);
        uint256 paid = 0;
        for (uint256 rank = 0; due >> rank != 0; rank++) {
            uint256 bit = uint256(1) << rank;
            if (due & bit == 0) continue;
            address miner = miners[paid++];
            uint256 amount = _reward(state, bit);
            if (amount == 0) continue;
            EMITTER.reward(miner, amount);
            // A rank is below MAX_PLACES, so it fits 16 bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            emit RewardPaid(epoch, uint16(rank), miner, amount);
        }
    }

    // -------------------- Views --------------------

    /// @notice The number of deposit requests ever queued in each queue.
    function queueLengths() external view returns (uint256 open, uint256 kept) {
        return (_open.length, _kept.length);
    }

    /// @notice The hash kept for a queued request: of its depositor, claim value, and the hash of
    ///         its data.
    function queuedRequestHash(uint256 queueId) external view returns (bytes32) {
        return queueId & KEPT_QUEUE != 0 ? _kept[queueId ^ KEPT_QUEUE] : _open[queueId];
    }

    /// @notice The hash kept for request `id` of an epoch's batch: of its depositor, claim value,
    ///         and the hash of its data.
    function requestHash(uint64 epoch, uint256 id) external view returns (bytes32) {
        return _requestOf(_states[_slotOf(epoch)], id);
    }

    /// @notice The versioned hash of the blob a signer last posted its nonces of an epoch in. Zero where
    ///         it holds no nonce that has never signed, and once the epoch's posts are gone, which is
    ///         sooner than its other records.
    function nonceBlob(uint64 epoch, uint256 rank) external view returns (bytes32) {
        return _blobOf(_nonceBlobs, epoch, _states[_slotOf(epoch)].nonces, rank);
    }

    /// @notice The same for the partial signatures a committee member posted in the epoch's current
    ///         round. Zero before it has.
    function signatureBlob(uint64 epoch, uint256 rank) external view returns (bytes32) {
        return _blobOf(_signatureBlobs, epoch, _states[_slotOf(epoch)].signed, rank);
    }

    /// @notice An epoch's ceremony as it stands by the clock now, which can be ahead of what is
    ///         stored. All zero for an epoch that has not opened. Reverts once the epoch's records are
    ///         gone, as every view of an epoch does.
    function stateOf(uint64 epoch) external view returns (State memory state) {
        if (epoch > ceremonyEpoch || epoch == 0) return state;
        state = _states[_slotOf(epoch)];
        _step(state);
    }

    /// @notice Whether the end of the current epoch is known, and when it is.
    /// @dev The end is the second after the deadline of the phase the ceremony completed or
    ///      failed in, or after the call that ended its finish window. A phase's deadline is the last
    ///      second a post is accepted in, so the second after it is the first moment a failure
    ///      exists, and the end is always later than the call that completed a ceremony.
    ///
    ///      Before the first ceremony nothing holds the epoch open. The selection contract then
    ///      applies its minimum epoch time alone.
    /// @return known False while the current ceremony is still running
    /// @return end The timestamp the epoch ends at; zero before the first ceremony
    function epochEnd() external view returns (bool known, uint64 end) {
        uint64 epoch = ceremonyEpoch;
        if (epoch == 0) return (true, 0);
        State memory state = _states[_slotOf(epoch)];
        _step(state);
        if (state.status != Status.Complete && state.status != Status.Failed) return (false, 0);
        return (true, state.phaseEnd + 1);
    }

    /// @notice The number of messages an epoch's committee signs.
    function messageCount(uint64 epoch) external view returns (uint256) {
        return _messageCount(_states[_slotOf(epoch)]);
    }

    /// @notice The message an epoch's committee signs when its batch is empty.
    /// @dev A tagged hash of the chain, this contract and the epoch. A Bitcoin signature hash is
    ///      a tagged hash under another tag, so a heartbeat signature never fits a transaction.
    function heartbeatMessage(uint64 epoch) public view returns (bytes32) {
        return sha256(abi.encodePacked(HEARTBEAT_TAG, HEARTBEAT_TAG, block.chainid, address(this), epoch));
    }

    /// @notice The message an epoch's committee signs when it gives its word for the batch: for the
    ///         root over its records and the blob that holds its signatures (`completeBatch`).
    /// @dev A tagged hash of the chain, this contract, the epoch and both. Its tag is its own, so it is
    ///      no heartbeat and no Bitcoin signature hash.
    function batchMessage(uint64 epoch, bytes32 root, bytes32 blobHash) public view returns (bytes32) {
        return sha256(abi.encodePacked(BATCH_TAG, BATCH_TAG, block.chainid, address(this), epoch, root, blobHash));
    }

    /// @notice What a completed epoch signed, and how this contract knows it. Reverts for an epoch that
    ///         has not completed.
    function signedBatch(uint64 epoch) external view returns (SignedBatch memory) {
        if (epoch > ceremonyEpoch) revert Ceremony__NotComplete(epoch);
        uint256 slot = _slotOf(epoch);
        State storage state = _states[slot];
        if (state.status != Status.Complete) revert Ceremony__NotComplete(epoch);
        // An epoch with no deposits stores none, and leaves what an earlier one did.
        Result memory result;
        if (state.batchCount != 0) result = _results[slot];
        return SignedBatch({
            first: state.batchStart,
            count: state.batchCount,
            end: state.phaseEnd + 1,
            outputKeyX: result.outputKeyX,
            root: result.root,
            blobHash: result.blobHash
        });
    }

    /// @notice The last key an epoch stored (`aggregateKey`) and the committee it was aggregated for. It
    ///         is the current committee's key only when `members` equals the state's `members`. Empty
    ///         once another epoch's key has its place.
    function committeeKey(uint64 epoch) external view returns (MuSig2Lib.KeyAgg memory key, uint256 members) {
        _slotOf(epoch);
        uint256 slot = _postSlotOf(epoch);
        if (_keyEpoch[slot] == epoch) (key, members) = (_keys[slot], _keyMembers[slot]);
    }

    /// @notice What a rank earns in a completed epoch, and whether it has been paid.
    function rewardOf(uint64 epoch, uint16 rank) external view returns (uint256 amount, bool claimed) {
        State memory state = _states[_slotOf(epoch)];
        if (state.status != Status.Complete) return (0, false);
        uint256 bit = _bit(rank);
        return (_reward(state, bit), _claimedOf(epoch) & bit != 0);
    }

    // -------------------- Internal: phases --------------------

    /// @dev Brings an epoch's stored state up to date with the clock and returns it. Each deadline
    ///      that passed is logged here, when it is stored: the phase it led to, and every signer
    ///      it removed. A call that reverts later stores nothing, so it logs nothing either, and
    ///      the next call that succeeds logs those deadlines instead.
    function _sync(uint64 epoch) internal returns (State memory state) {
        uint256 slot = _slotOf(epoch);
        state = _states[slot];
        bool changed;
        while (true) {
            uint16 round = state.round;
            Status phase = state.status;
            uint256 removedBefore = state.removed;
            if (!_stepOnce(state)) break;
            changed = true;
            _logMissed(epoch, round, phase, state.removed & ~removedBefore);
            emit PhaseEntered(epoch, state.round, state.status, state.phaseEnd, state.members);
        }
        if (changed) _states[slot] = state;
    }

    function _syncCurrent(uint64 epoch) internal returns (State memory) {
        if (epoch == 0 || epoch != ceremonyEpoch) revert Ceremony__NotCurrentEpoch(epoch);
        return _sync(epoch);
    }

    /// @dev Moves `state` through every phase whose deadline has passed.
    function _step(State memory state) internal view {
        while (_stepOnce(state)) {}
    }

    /// @dev Moves `state` past the deadline of its current phase, when that deadline has passed.
    ///      A completed or failed ceremony has no deadline left.
    /// @return moved Whether `state` was modified
    function _stepOnce(State memory state) internal view returns (bool moved) {
        if (block.timestamp <= state.phaseEnd) return false;
        if (state.status == Status.Offchain) {
            // The on-chain round starts. The seats and the ready pool are asked for nonces.
            state.status = Status.Nonce;
            state.round = 1;
            state.phaseEnd += NONCE_TIME;
            state.members = _callNext(state, uint256(SEATS) + READY_POOL);
        } else if (state.status == Status.Nonce) {
            // Whoever was asked to post and did not is out. The committee is the best-ranked
            // signers holding a nonce that has never signed.
            state.removed |= state.members & ~state.nonces;
            uint256 ready = state.nonces & ~state.removed;
            uint256 committee = _bestRanked(ready);
            if (committee != 0) {
                state.status = Status.Signature;
                state.phaseEnd += SIGNATURE_TIME;
                state.members = committee;
                state.signed = 0;
            } else {
                // Too few posted to fill the committee, so more standbys are called, as many
                // as are missing and the pool's size more. The round stays the same: the nonces
                // already posted have signed nothing.
                uint256 called = _callNext(state, uint256(SEATS) - _count(ready) + READY_POOL);
                if (called == 0) {
                    state.status = Status.Failed;
                } else {
                    state.phaseEnd += NONCE_TIME;
                    state.members = called;
                }
            }
        } else if (state.status == Status.Signature) {
            if (!state.roundVoid && state.signed == state.members) {
                state.status = Status.Finish;
                state.phaseEnd += FINISH_TIME;
            } else {
                // In a round an accusation already voided, a member who stopped posting is
                // not at fault.
                if (!state.roundVoid) state.removed |= state.members & ~state.signed;
                _restart(state);
            }
        } else if (state.status == Status.Finish) {
            state.status = Status.Failed;
        } else {
            return false;
        }
        return true;
    }

    /// @dev Logs the removal of every signer in `missed`, the set a deadline of the phase
    ///      `phase` removed. Only the nonce and signature deadlines remove anyone.
    function _logMissed(uint64 epoch, uint16 round, Status phase, uint256 missed) internal {
        Fault fault = phase == Status.Nonce ? Fault.MissedNonce : Fault.MissedSignature;
        for (uint256 rank = 0; missed != 0; rank++) {
            uint256 bit = uint256(1) << rank;
            if (missed & bit == 0) continue;
            missed ^= bit;
            // A rank is below MAX_PLACES, so it fits 16 bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            emit SignerRemoved(epoch, round, uint16(rank), fault);
        }
    }

    /// @dev Starts the next round after a member was removed, or fails the epoch when too few
    ///      signers are left to fill the committee, counting the standbys not yet called. The new
    ///      nonce phase asks the voided committee's members still in, and calls more standbys, as
    ///      many as the committee and the ready pool are short of.
    function _restart(State memory state) internal view {
        uint256 survivors = state.members & ~state.removed;
        // Every member of the voided committee may have signed with its nonce.
        state.nonces &= ~state.members;
        uint256 have = _count(survivors | (state.nonces & ~state.removed));
        uint256 wanted = uint256(SEATS) + READY_POOL;
        if (have + _count(_places() & ~state.called) < SEATS) {
            state.status = Status.Failed;
            return;
        }
        state.status = Status.Nonce;
        state.round += 1;
        state.phaseEnd += NONCE_TIME;
        state.members = survivors | _callNext(state, wanted > have ? wanted - have : 0);
        state.signed = 0;
        state.roundVoid = false;
    }

    /// @dev Calls up to `wanted` ranks never called before, in rank order, and returns them.
    ///      Returns the empty set when every rank has been called.
    function _callNext(State memory state, uint256 wanted) internal view returns (uint256 picked) {
        picked = _best(_places() & ~state.called, wanted);
        state.called |= picked;
    }

    /// @dev Removes a signer on a proven accusation. Removing a committee member voids the round: in
    ///      the signature phase its deadline starts the next one, and in the finish window the next
    ///      one starts here. The removals of a failed epoch are handed to the selection contract at
    ///      the next opening and at the one after it (`advance`), which cancels the credits behind
    ///      them.
    function _remove(uint64 epoch, State memory state, uint16 rank, Fault fault) internal {
        uint256 bit = _bit(rank);
        bool member = state.members & bit != 0;
        state.removed |= bit;
        emit SignerRemoved(epoch, state.round, rank, fault);
        if (state.status == Status.Signature) {
            if (member) state.roundVoid = true;
        } else if (state.status == Status.Finish && member) {
            state.phaseEnd = uint64(block.timestamp);
            _restart(state);
            emit PhaseEntered(epoch, state.round, state.status, state.phaseEnd, state.members);
        }
        _states[_slotOf(epoch)] = state;
    }

    /// @dev Reverts unless a committee's posts can be accused: in the signature phase, in the
    ///      finish window, and for FINISH_TIME after the epoch failed, while an opening is still to
    ///      come that hands its removals over. The rankings behind its committee keep their storage
    ///      until then.
    function _requireAccusable(uint64 epoch, State memory state) internal view {
        if (state.status == Status.Signature || state.status == Status.Finish) return;
        if (
            state.status != Status.Failed || block.timestamp > state.phaseEnd + FINISH_TIME
                || uint256(epoch) + 1 < ceremonyEpoch
        ) revert Ceremony__WrongPhase(state.status, state.round);
    }

    // -------------------- Internal: checks --------------------

    /// @dev Brings the current epoch up to date, and reverts unless its committee can complete it now:
    ///      in the off-chain attempt, or in the signature phase or finish window of a round no
    ///      accusation has voided.
    function _completable(uint64 epoch) internal returns (State memory state) {
        state = _syncCurrent(epoch);
        if (
            (state.status != Status.Offchain && state.status != Status.Signature && state.status != Status.Finish)
                || state.roundVoid
        ) revert Ceremony__WrongPhase(state.status, state.round);
    }

    /// @dev Reverts while a batch's final signatures wait for its committee's word: through the
    ///      signature phase, and until no more than three quarters of a finish window, or a quarter of
    ///      the off-chain attempt, are left. `state` is one `_completable` returned, so its deadline has
    ///      not passed.
    function _requireWordWaited(State memory state) internal view {
        uint256 left = state.status == Status.Offchain ? uint256(OFFCHAIN_TIME) / 4 : (uint256(FINISH_TIME) * 3) / 4;
        if (state.status == Status.Signature || block.timestamp + left < state.phaseEnd) {
            revert Ceremony__WaitsForWord();
        }
    }

    /// @dev Ends the epoch as completed. In the finish window that ends the window too.
    function _complete(uint64 epoch, State memory state, bytes32 outputKeyX) internal {
        State storage stored = _states[_slotOf(epoch)];
        if (state.status == Status.Finish) stored.phaseEnd = state.phaseEnd = uint64(block.timestamp);
        stored.status = Status.Complete;
        emit CeremonyCompleted(epoch, state.round, state.members, outputKeyX, state.phaseEnd + 1);
    }

    /// @dev The keys of the committee `members`, as stored for it or else aggregated from `committee`:
    ///      its output key, and its internal key, which is the aggregate before the Taproot tweak.
    function _keysOf(uint64 epoch, uint256 members, CommitteeKeys calldata committee)
        internal
        view
        returns (bytes32 outputKeyX, bytes32 internalKeyX)
    {
        if (_hasKey(epoch, members)) {
            MuSig2Lib.KeyAgg storage stored = _keys[_postSlotOf(epoch)];
            return (stored.outputKeyX, stored.internalKeyX);
        }
        MuSig2Lib.KeyAgg memory key = _aggregate(epoch, members, committee);
        return (key.outputKeyX, key.internalKeyX);
    }

    /// @dev Aggregates the key of the committee `members`, which is SEATS ranks wherever this is
    ///      called: the seats, the committee of an on-chain round, or that of a failed epoch's last
    ///      round. The committee's sorted ranks must name exactly those members, each once, in the
    ///      order BIP-327 KeySort gives their keys. Members that hold one key may come in either
    ///      order, which makes the same list of keys.
    function _aggregate(uint64 epoch, uint256 members, CommitteeKeys calldata committee)
        internal
        view
        returns (MuSig2Lib.KeyAgg memory)
    {
        uint16[] calldata sortedRanks = committee.sortedRanks;
        ISelection.Entry[] calldata signers = committee.signers;
        ISelection.Key[] calldata keys = committee.keys;
        if (sortedRanks.length != SEATS || signers.length != SEATS || keys.length != SEATS) {
            revert Ceremony__BadCommittee();
        }

        bytes memory list = new bytes(KEY_SIZE * sortedRanks.length);
        uint256 seen;
        for (uint256 i = 0; i < sortedRanks.length; i++) {
            uint256 bit = _bit(sortedRanks[i]);
            if (members & bit == 0 || seen & bit != 0) revert Ceremony__BadCommittee();
            seen |= bit;
            SELECTION.checkKey(epoch, sortedRanks[i], signers[i], keys[i]);
            _appendKey(list, i, keys[i].prefix, keys[i].x);
        }
        return CHECKS.aggregateKey(list, committee.hints);
    }

    /// @dev Writes the `i`th of a committee's keys into `keys`, after checking that it is not below
    ///      the one before it, so the keys come in the order BIP-327 KeySort gives. Two members may
    ///      hold one key, which the list then names twice.
    function _appendKey(bytes memory keys, uint256 i, uint8 prefix, bytes32 x) internal pure {
        uint256 at;
        assembly ("memory-safe") {
            at := add(add(keys, 0x20), mul(i, 33))
        }
        if (i != 0) {
            uint256 lastPrefix;
            bytes32 lastX;
            assembly ("memory-safe") {
                lastPrefix := byte(0, mload(sub(at, 33)))
                lastX := mload(sub(at, 32))
            }
            if (prefix < lastPrefix || (prefix == lastPrefix && x < lastX)) revert Ceremony__BadCommittee();
        }
        assembly ("memory-safe") {
            mstore8(at, prefix)
            mstore(add(at, 1), x)
        }
    }

    /// @dev Reverts unless the caller is the miner of `rank` in the epoch's draw.
    function _requireSigner(uint64 epoch, uint16 rank) internal view {
        if (SELECTION.minerAt(epoch, rank) != msg.sender) revert Ceremony__NotSigner(msg.sender);
    }

    /// @dev Whether the key stored last in the epoch's slot among the posts is the epoch's own, for the
    ///      committee `members`.
    function _hasKey(uint64 epoch, uint256 members) internal view returns (bool) {
        uint256 slot = _postSlotOf(epoch);
        return _keyEpoch[slot] == epoch && _keyMembers[slot] == members;
    }

    /// @dev Reverts unless the transaction's first blob is the one with versioned hash `blobHash`, made
    ///      from a KZG commitment. A post under any other version could never be opened, so it could
    ///      never be accused.
    function _requireBlob(bytes32 blobHash) internal view {
        if (uint256(blobHash) >> 248 != KZG_HASH_VERSION || blobhash(0) != blobHash) revert Ceremony__WrongBlob();
    }

    /// @dev Whether `item` is item `index` of the `count` items of `itemSize` bytes at the start
    ///      of the blob with versioned hash `blobHash`. The blob's data past those items is not
    ///      part of the post, so an index past them proves nothing.
    function _inBlob(
        bytes32 blobHash,
        bytes memory item,
        uint256 itemSize,
        uint256 index,
        uint256 count,
        bytes calldata opening
    ) internal view returns (bool) {
        return item.length == itemSize && index < count && CHECKS.isInBlob(blobHash, item, index * itemSize, opening);
    }

    /// @dev Checks every committee member's nonce for one message against what that member
    ///      posted. Returns the position of the accused member's nonce among them.
    function _checkNonces(uint64 epoch, uint256 members, PartialAccusation calldata accusation, uint256 count)
        internal
        view
        returns (uint256 signerIndex)
    {
        if (accusation.nonces.length != NONCE_SIZE * SEATS || accusation.nonceOpenings.length != SEATS) {
            revert Ceremony__BadLength();
        }
        uint256 position = 0;
        for (uint256 rank = 0; members != 0; rank++) {
            uint256 bit = uint256(1) << rank;
            if (members & bit == 0) continue;
            members ^= bit;
            if (!_inBlob(
                    _nonceBlobs[_postSlotOf(epoch)][rank],
                    accusation.nonces[position * NONCE_SIZE:(position + 1) * NONCE_SIZE],
                    NONCE_SIZE,
                    accusation.index,
                    count,
                    accusation.nonceOpenings[position]
                )) revert Ceremony__BadProof();
            if (rank == accusation.rank) signerIndex = position;
            position++;
        }
    }

    /// @dev The message an accused partial signature must sign.
    function _messageFor(uint64 epoch, State memory state, PartialAccusation calldata accusation)
        internal
        view
        returns (bytes32)
    {
        if (state.batchCount == 0) return heartbeatMessage(epoch);
        uint256 requestId = state.batchStart + accusation.index / SIGNATURES_PER_REQUEST;
        if (_requestOf(state, requestId) != _requestHash(accusation.depositor, accusation.claim, accusation.request)) {
            revert Ceremony__WrongRequest();
        }
        return TRANSACTIONS.message(
            _keys[_postSlotOf(epoch)].outputKeyX,
            requestId,
            accusation.claim,
            accusation.request,
            accusation.context,
            accusation.index % SIGNATURES_PER_REQUEST
        );
    }

    /// @dev How many of the waiting requests, from `first`, the transaction set takes into a new
    ///      batch. The call gets a fixed amount of gas whatever the caller sends, and cannot start
    ///      with less than it is given, since EIP-150 keeps back a 64th. A revert, running out of
    ///      that gas, a reply that is not one word, or a count above what was offered opens an
    ///      empty batch. Only one word of the reply is ever copied, so a long reply cannot cost
    ///      this call its remaining gas.
    function _openBatch(uint64 epoch, uint64 first, uint256 waiting) internal returns (uint32) {
        if (waiting == 0) return 0;
        uint256 maxCount = waiting > BATCH_CAP ? BATCH_CAP : waiting;
        if (gasleft() < (uint256(OPEN_GAS) * 64) / 63 + 100_000) revert Ceremony__NotEnoughGas();
        bytes memory data = abi.encodeCall(ITransactionSet.openBatch, (epoch, first, maxCount));
        address target = address(TRANSACTIONS);
        uint256 gasGiven = OPEN_GAS;
        bool ok;
        uint256 size;
        uint256 count;
        assembly ("memory-safe") {
            ok := call(gasGiven, target, 0, add(data, 32), mload(data), 0, 0)
            size := returndatasize()
            if and(ok, eq(size, 32)) {
                returndatacopy(0, 0, 32)
                count := mload(0)
            }
        }
        if (!ok || size != 32 || count > maxCount) return 0;
        // The count is at most the batch cap, which fits 32 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(count);
    }

    /// @dev Reverts unless the messages of `count` final-signature items, which the caller has
    ///      checked `items` holds, are in strictly increasing order.
    function _requireAscending(bytes calldata items, uint256 count) internal pure {
        bytes32 last;
        for (uint256 i = 0; i < count; i++) {
            bytes32 m;
            assembly ("memory-safe") {
                m := calldataload(add(items.offset, mul(i, 128)))
            }
            if (i != 0 && m <= last) revert Ceremony__UnorderedMessages(i);
            last = m;
        }
    }

    // -------------------- Internal: helpers --------------------

    /// @dev The storage slot of the records of an epoch that has opened, which it has until the epoch
    ///      RECORD_EPOCHS after it opens. Reverts for any other epoch.
    function _slotOf(uint64 epoch) internal view returns (uint256) {
        uint256 current = ceremonyEpoch;
        if (epoch == 0 || epoch > current || uint256(epoch) + RECORD_EPOCHS <= current) {
            revert Ceremony__NoRecord(epoch);
        }
        return epoch % RECORD_EPOCHS;
    }

    /// @dev The storage slot of the posts of an epoch's rounds and of the key stored for it, which the
    ///      epoch POST_EPOCHS after it takes. Every call that writes or reads there is for the epoch whose
    ///      ceremony runs or the one before it: the posts and the calls that complete an epoch for the
    ///      first, and an accusation and the key stored for it for either (`_requireAccusable`).
    function _postSlotOf(uint64 epoch) internal pure returns (uint256) {
        return epoch % POST_EPOCHS;
    }

    /// @dev The hash kept in `blobs` for `rank` of an epoch whose state names the ranks in `posted`: zero
    ///      for a rank that is not among them, and once a later epoch may have taken the epoch's place.
    function _blobOf(
        mapping(uint256 => mapping(uint256 => bytes32)) storage blobs,
        uint64 epoch,
        uint256 posted,
        uint256 rank
    ) internal view returns (bytes32) {
        if ((posted >> rank) & 1 == 0 || uint256(epoch) + POST_EPOCHS <= ceremonyEpoch) return 0;
        return blobs[_postSlotOf(epoch)][rank];
    }

    /// @dev The ranks of an epoch that have been paid.
    function _claimedOf(uint64 epoch) internal view returns (uint256) {
        uint256 word = _claimed[_slotOf(epoch)];
        return word >> MAX_PLACES == epoch ? word & _lowestRanks(MAX_PLACES) : 0;
    }

    /// @dev Opens a new batch of the requests waiting in the two queues. The transaction set says
    ///      how many it holds, and the queues share them out: the kept queue takes its share of
    ///      the places, or more when the open queue cannot fill the rest, and the open queue takes
    ///      the rest.
    /// @param epoch The epoch the batch opens in
    /// @param state That epoch's state, where the batch is recorded
    /// @param take False for an epoch that signs no deposits, whose batch is empty and records
    ///        where the queues stand, as one opened while nothing waits does
    function _takeBatch(uint64 epoch, State storage state, bool take) internal {
        uint64 first = nextRequest;
        uint64 keptFirst = nextKept;
        uint64 openFirst = nextOpen;
        uint256 kept = _kept.length - keptFirst;
        uint256 open = _open.length - openFirst;
        uint32 count = take ? _openBatch(epoch, first, kept + open) : 0;
        uint256 share = (uint256(count) * KEPT_SHARE_BPS + BPS - 1) / BPS;
        uint256 leftByOpen = count > open ? count - open : 0;
        uint256 keptCount = share > leftByOpen ? share : leftByOpen;
        if (keptCount > kept) keptCount = kept;
        nextRequest = first + count;
        // `keptCount` is at most `count`, which fits 32 bits, and so is `count - keptCount`.
        // forge-lint: disable-next-line(unsafe-typecast)
        nextKept = keptFirst + uint64(keptCount);
        // forge-lint: disable-next-line(unsafe-typecast)
        nextOpen = openFirst + uint64(count - keptCount);
        // A request ID or queue position fits 40 bits for as long as the queues can grow.
        // forge-lint: disable-next-line(unsafe-typecast)
        state.batchStart = uint40(first);
        state.batchCount = count;
        // forge-lint: disable-next-line(unsafe-typecast)
        state.keptFirst = uint40(keptFirst);
        // forge-lint: disable-next-line(unsafe-typecast)
        state.keptCount = uint32(keptCount);
        // forge-lint: disable-next-line(unsafe-typecast)
        state.openFirst = uint40(openFirst);
    }

    /// @dev The hash kept for request `id` of the batch `state` describes. Reverts unless the
    ///      batch holds it.
    function _requestOf(State memory state, uint256 id) internal view returns (bytes32) {
        if (id < state.batchStart || id - state.batchStart >= state.batchCount) revert Ceremony__NotInBatch(id);
        uint256 i = id - state.batchStart;
        return i < state.keptCount ? _kept[state.keptFirst + i] : _open[state.openFirst + i - state.keptCount];
    }

    function _requestHash(address depositor, bytes32 claim, bytes calldata data) internal pure returns (bytes32) {
        return keccak256(abi.encode(depositor, claim, keccak256(data)));
    }

    function _messageCount(State memory state) internal view returns (uint256) {
        return state.batchCount == 0 ? 1 : uint256(state.batchCount) * SIGNATURES_PER_REQUEST;
    }

    /// @dev A committee member earns the seat reward. Any other signer earns a standby's reward
    ///      unless it was removed, which a signer asked for nonces that posted none was at the
    ///      deadline: the pool reward in a place of the ready pool, the first READY_POOL places
    ///      after the seats, and the standby reward in a later one. A standby that was never asked
    ///      for nonces is paid, whether the epoch was signed off-chain or ran an on-chain round.
    function _reward(State memory state, uint256 bit) internal view returns (uint256) {
        if (state.members & bit != 0) return SEAT_REWARD;
        if (state.removed & bit != 0) return 0;
        return bit < uint256(1) << (uint256(SEATS) + READY_POOL) ? POOL_REWARD : STANDBY_REWARD;
    }

    function _bit(uint16 rank) internal view returns (uint256) {
        if (rank >= uint256(SEATS) + STANDBYS) revert Ceremony__NotExpected(rank);
        return uint256(1) << rank;
    }

    /// @dev The set of the `count` best ranks.
    function _lowestRanks(uint256 count) internal pure returns (uint256) {
        return (uint256(1) << count) - 1;
    }

    /// @dev Every ranked place of an epoch, seats and standbys.
    function _places() internal view returns (uint256) {
        return _lowestRanks(uint256(SEATS) + STANDBYS);
    }

    /// @dev The `count` best-ranked members of `set`, or all of them when it has fewer.
    function _best(uint256 set, uint256 count) internal pure returns (uint256 picked) {
        for (; set != 0 && count != 0; count--) {
            uint256 lowest = set & (~set + 1);
            picked |= lowest;
            set ^= lowest;
        }
    }

    /// @dev The `SEATS` best-ranked signers of `set`, or the empty set when it has fewer.
    function _bestRanked(uint256 set) internal view returns (uint256 picked) {
        uint256 wanted = SEATS;
        for (uint256 rank = 0; wanted != 0; rank++) {
            if (set >> rank == 0) return 0;
            uint256 bit = uint256(1) << rank;
            if (set & bit != 0) {
                picked |= bit;
                wanted--;
            }
        }
    }

    function _count(uint256 set) internal pure returns (uint256 count) {
        for (; set != 0; set &= set - 1) {
            count++;
        }
    }
}
