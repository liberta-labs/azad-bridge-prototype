// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {AztecGate} from "./AztecGate.sol";
import {ChallengeSet} from "./ChallengeSet.sol";
import {Reserve} from "./Reserve.sol";
import {StubBridgedToken} from "./StubBridgedToken.sol";
import {IBitcoinHeaders} from "./interfaces/IBitcoinHeaders.sol";
import {ICeremony} from "./interfaces/ICeremony.sol";
import {ISelection} from "./interfaces/ISelection.sol";
import {ISignatureChecks} from "./interfaces/ISignatureChecks.sol";
import {BitcoinMerkleLib} from "./libraries/BitcoinMerkleLib.sol";
import {BitcoinTxLib} from "./libraries/BitcoinTxLib.sol";
import {MerkleLib} from "./libraries/MerkleLib.sol";

/// @title ChallengePortal
/// @notice Stage 2's portal for deposits (SPEC.md section 8, settled; section 12, stage 2). It
///         holds the operators' epoch bonds, mints a token once a deposit a committee signed for
///         has confirmed on Bitcoin, and settles what happens to a deposit afterwards: a payout, a
///         theft, or an operator's claim that failed. Withdrawals are run by the withdrawal desk,
///         which holds and matches deposits here.
/// @dev A public request's deposit mints the public test token to the address the request names.
///      A private request's deposit mints zBTC on Aztec: the portal sends a mint message through
///      `AZTEC` under the request's claim hash, and whoever knows the secret behind it claims the
///      unit there. Bitcoin headers come from the header source, which is a stub until stage 4.
///
///      What a deposit mints on is its request's record (`Record`): the claim it mints to, its
///      transaction, its operators, its other transactions and the committee's signatures. There are
///      two ways to know that a record is right (SPEC.md section 8, settled):
///      - the committee's word. Its epoch ended on one signature by the whole committee over the
///        root of the batch's records (Ceremony.completeBatch), and a mint proves the record against
///        that root. The epoch's mints wait until `CHECK_WINDOW` after it ended;
///      - this contract's own work (`check`). It works the deposit out again from the request and
///        the circuits' entries, checks every one of its signatures, and keeps the record it finds.
///        From then on that record alone can mint. It is the only way for an epoch that ended with
///        every signature checked by the ceremony contract, whose mints wait for nothing.
///
///      So while an epoch's mints wait, anyone who finds a record of it wrong can have the deposit
///      worked out here, and the wrong one never mints. Where the signatures themselves are wrong,
///      there is no right record to find, and showing one bad signature in the epoch's blob refuses
///      the request for good (`refuse`). Neither touches any other request, and neither keeps a
///      deposit that is right from minting: the one finds its record again, though perhaps with
///      another valid set of the committee's signatures (`check`), and the other needs a signature
///      that fails the check.
///
///      The epoch bond:
///      - each operator posts shares of it, and one share is behind each request it is drawn for
///        until the request lapses or its deposit is settled. The transaction set keeps count of the
///        free shares, those behind nothing, since its openings draw operators by them and put
///        them behind requests (ChallengeSet.Backing). This contract holds the tokens, and says there
///        when a share comes free;
///      - an operator takes shares out in two calls. `retireShares` takes them out of the draws
///        from the opening after the next one on, and `withdrawBond` pays out those that are still
///        free once no draw counts them;
///      - a request that has not minted by its deadline, one that was refused among them, frees its
///        shares (`releaseLapsed`), and its mint is refused from then on;
///      - the share of an operator whose claim on a minted deposit failed is forfeited to the
///        address its challenge named, or to the reserve when it names none. An operator whose
///        payment of a withdrawal was proven for the deposit before its claim was shown keeps its
///        share, and its challenger is paid nothing;
///      - once a payout of a minted deposit is proven, the share of the operator it paid is freed,
///        and with it the share of every operator nobody has shown a claim of. The share of an
///        operator whose claim was shown waits until the claim is proven failed, which settles it
///        as above, or until no failure of it can still be proven (`releaseShares`).
///
///      A claim is a Bitcoin transaction, which this contract sees only when someone shows it
///      (`showClaim`). An operator whose claim on a deposit has been shown can no longer have the
///      deposit held for a withdrawal. So a claim with nothing behind it stays that way: its
///      operator cannot wait to be challenged, serve a withdrawal from the deposit then, and
///      answer with a valid proof at the challenger's cost. A hold made before the claim was shown
///      stands, and ends like any other. Showing a claim also keeps its operator's share locked
///      past the deposit's spend, so a challenger shows a claim before it pays for a challenge.
///
///      A paid withdrawal has one claim. When it fails, the deposit is free for its other operators,
///      and the operator that paid gets no other deposit for the payment unless the first is stolen
///      (`WithdrawalDesk.matchDeposit`). So an operator answers a challenge of an honest claim with
///      its proof. If it could walk away and claim another deposit it would do so whenever that is
///      cheaper than the proof, and each time leave a deposit that one operator fewer can claim.
///
///      A deposit's deadline is `MINT_WINDOW` after the end of the epoch that signed it. That one
///      date frees the bond, closes the mint, and tells challengers when they may drop the
///      circuits of a request that never minted (SPEC.md section 8, settled).
///
///      A minted deposit keeps a hash of its claims' and proof transactions' IDs. Every later proof
///      about it hands those IDs back, and the payouts, which follow from them, are worked out by
///      the transaction set. Bitcoin transactions are recognised by the coins they spend, since a
///      challenge, a cancel and a timeout each take coins of whoever sends them and their IDs are
///      not known in advance.
contract ChallengePortal {
    // -------------------- Errors --------------------
    error ChallengePortal__InvalidSettings();
    error ChallengePortal__NotDesk(address caller);
    error ChallengePortal__NotOperator(address caller);
    error ChallengePortal__BondTooLarge(uint256 shares);
    error ChallengePortal__WrongRequest();
    error ChallengePortal__NotSigned(uint256 id, uint64 epoch);
    error ChallengePortal__MintClosed(uint256 id, uint64 deadline);
    error ChallengePortal__MintOpen(uint256 id, uint64 deadline);
    error ChallengePortal__MintNotOpen(uint256 id, uint64 from);
    error ChallengePortal__RequestSettled(uint256 id);
    error ChallengePortal__WrongRecord(uint256 id);
    error ChallengePortal__AlreadyChecked(uint256 id);
    error ChallengePortal__NotOnItsWord(uint64 epoch);
    error ChallengePortal__NotInBlob();
    error ChallengePortal__SignatureHolds(uint256 index);
    error ChallengePortal__AlreadyMinted(bytes32 depositTxid);
    error ChallengePortal__TooFewConfirmations(uint256 have, uint256 needed);
    error ChallengePortal__NotInBlock();
    error ChallengePortal__BadAssignment();
    error ChallengePortal__NotMinted(bytes32 depositTxid);
    error ChallengePortal__BadTransactions();
    error ChallengePortal__NotASpend();
    error ChallengePortal__NotAChallenge();
    error ChallengePortal__NotAFailure();
    error ChallengePortal__AlreadyFailed(bytes32 depositTxid, uint256 place);
    error ChallengePortal__NoSuchPlace(uint256 place);
    error ChallengePortal__NothingDue(uint256 operator);
    error ChallengePortal__CannotHold(bytes32 depositTxid);
    error ChallengePortal__MatchIsFinal(bytes32 depositTxid, uint256 withdrawalId);
    error ChallengePortal__TransferFailed();
    error ChallengePortal__NotSpent(bytes32 depositTxid);
    error ChallengePortal__ShareFreed(bytes32 depositTxid, uint256 place);
    error ChallengePortal__NothingToFree(bytes32 depositTxid);
    error ChallengePortal__ClaimAlreadyShown(bytes32 depositTxid, uint256 place);
    error ChallengePortal__FailuresStillOpen(bytes32 depositTxid, uint256 until);
    error ChallengePortal__PlacePaidOut(bytes32 depositTxid, uint256 place);
    error ChallengePortal__ChallengeAfterSpend(bytes32 depositTxid, uint256 place);

    // -------------------- Events --------------------
    /// @notice A deposit minted. `recipient` is the public token's recipient, or zero for a private
    ///         request's deposit, whose unit went to Aztec as a mint message.
    event Minted(uint256 indexed id, bytes32 indexed depositTxid, address indexed recipient, uint256 amount);
    /// @notice The committee's signatures over a minted deposit's messages, r and s of each, in the
    ///         order of the messages. Its operators claim and are paid with them.
    event DepositSigned(uint256 indexed id, bytes signatures);
    /// @notice This contract worked a request's deposit out and checked its signatures. Only this record
    ///         can mint it, with these signatures, r and s of each in the order of the messages.
    event DepositChecked(uint256 indexed id, Record record, bytes signatures);
    /// @notice A signature the committee gave its word for failed the check, the one for message
    ///         `index` of the request. The request can never mint.
    event DepositRefused(uint256 indexed id, uint256 index);
    /// @notice A request passed its deadline without minting, and its operators' shares are free.
    event LapsedReleased(uint256 indexed id);
    event BondPosted(uint256 indexed operator, uint256 amount);
    event BondWithdrawn(uint256 indexed operator, uint256 amount);
    /// @notice An operator asked for `shares` free shares of its epoch bond.
    event SharesRetired(uint256 indexed operator, uint256 shares);
    /// @notice A payout of the deposit that the portal allows was proven.
    event DepositSpent(bytes32 indexed depositTxid, bytes32 spendTxid);
    /// @notice A spend of the deposit other than the payout the portal allows was proven.
    event DepositStolen(bytes32 indexed depositTxid, bytes32 spendTxid);
    /// @notice The share of an operator the deposit did not pay was freed: the deposit was spent, or
    ///         the operator's claim on it failed and the operator keeps its share.
    event ShareReleased(bytes32 indexed depositTxid, uint256 indexed operator);
    /// @notice An operator's claim on a deposit was shown to be on Bitcoin.
    event ClaimShown(bytes32 indexed depositTxid, uint256 indexed operator);
    /// @notice An operator's claim on the deposit failed, and its share went to `payee`. Where that
    ///         is zero it went to the reserve, unless a `ShareReleased` of the operator comes with it.
    event ClaimFailed(bytes32 indexed depositTxid, uint256 indexed operator, address payee);
    event DepositHeld(bytes32 indexed depositTxid, uint256 indexed withdrawalId, uint256 operator);
    event DepositReleased(bytes32 indexed depositTxid);
    event MatchFinal(bytes32 indexed depositTxid, uint256 indexed withdrawalId);

    // -------------------- Types --------------------

    /// @notice A deposit request and the epoch that signed for it.
    /// @param id The request's ID: its position in the ceremony contract's queue
    /// @param epoch The epoch that completed with the request in its batch
    /// @param depositor The address that posted the request
    /// @param claim The request's claim value: the recipient's address as a 32-byte word
    /// @param request The request's data
    struct Deposit {
        uint256 id;
        uint64 epoch;
        address depositor;
        bytes32 claim;
        bytes request;
    }

    /// @notice What a mint needs to know of a request and its deposit.
    /// @param claim The request's claim value: the recipient's address as a 32-byte word, or for a
    ///        private request its claim hash on Aztec
    /// @param isPrivate Whether the deposit mints the private token
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param operators The request's operators by position in the transaction set's register, four
    ///        bytes each, in the request's order
    /// @param transactions The hash of the deposit's `Transactions`
    /// @param signatures The hash of the committee's signatures over the request's messages, r and s
    ///        of each, in the order of the messages
    struct Record {
        bytes32 claim;
        bool isPrivate;
        bytes32 depositTxid;
        bytes28 operators;
        bytes32 transactions;
        bytes32 signatures;
    }

    /// @dev Where a request stands.
    enum RequestState {
        Open,
        Minted,
        Lapsed,
        Refused
    }

    /// @notice Where a transaction is on Bitcoin.
    /// @param blockHash The hash of the block it is in, in the byte order Bitcoin hashes it in
    /// @param index Its position in that block, from zero
    /// @param proof The Merkle sibling at every level, from the transaction up to below the root
    struct Inclusion {
        bytes32 blockHash;
        uint256 index;
        bytes32[] proof;
    }

    /// @notice A minted deposit's claims and proof transactions, in its operators' order, by their
    ///         IDs in the byte order a transaction uses inside an input.
    struct Transactions {
        bytes32[] claimTxids;
        bytes32[] proofTxids;
    }

    /// @notice What shows that a claim can no longer pay on Bitcoin.
    /// @param challenge The challenge, serialized without witnesses
    /// @param challengeAt Where the challenge is on Bitcoin
    /// @param end The cancel or the timeout, serialized without witnesses
    /// @param endAt Where it is on Bitcoin
    struct Failure {
        bytes challenge;
        Inclusion challengeAt;
        bytes end;
        Inclusion endAt;
    }

    enum DepositStatus {
        None,
        Minted,
        Spent,
        Stolen
    }

    /// @notice A minted deposit as the portal keeps it.
    /// @param status Where it stands
    /// @param failed The places, in its operators' order, whose claim on it failed, as a bitmap
    /// @param operators Its operators by position in the transaction set's register, four bytes
    ///        each
    /// @param paid The places whose paid withdrawal was matched to it before a claim of theirs on it
    ///        was shown, as a bitmap. It fills the word above, and holds a place for each of the
    ///        operators `operators` has room for
    /// @param transactions The hash of its `Transactions`
    /// @param spentHeight Once a spend of it is proven, the height of the spend's block
    /// @param payer Once a spend of it is proven, the place whose payout it is, or `NO_PLACE`. Zero
    ///        before, when it names no place
    /// @param claimed The places whose claim on it was shown to be on Bitcoin, as a bitmap
    /// @param freed The places, other than the payer's and those in `failed`, whose share was freed
    ///        after a spend of it was proven, as a bitmap
    struct DepositRecord {
        DepositStatus status;
        uint16 failed;
        bytes28 operators;
        uint8 paid;
        bytes32 transactions;
        uint64 spentHeight;
        uint8 payer;
        uint16 claimed;
        uint16 freed;
    }

    /// @notice The withdrawal a deposit is held for.
    /// @param held Whether it is held
    /// @param last Whether the match is final: the withdrawal is paid
    /// @param place The place of the withdrawal's operator among the deposit's operators
    /// @param withdrawal The withdrawal's number at the desk
    struct Hold {
        bool held;
        bool last;
        uint8 place;
        uint64 withdrawal;
    }

    /// @notice The contract's settings, fixed at deployment.
    /// @param ceremony The ceremony contract, whose transaction set must be a ChallengeSet with
    ///        this contract as its epoch bond
    /// @param headers The source of Bitcoin block headers
    /// @param desk The withdrawal desk, the only contract that holds and matches deposits
    /// @param minConfirmations The confirmations a deposit or a payout needs before it counts
    /// @param failureConfirmations The confirmations a challenge and a cancel or timeout need
    ///        before a failed claim counts
    /// @param mintWindow Seconds from the end of the epoch that signed a request to its deadline
    /// @param checkWindow Seconds from the end of an epoch that ended on its committee's word until
    ///        its deposits mint, in which anyone may have one of them worked out again
    /// @param share The share of an operator's epoch bond behind each deposit it serves
    /// @param firstBonds STUB. What the test token's stand-in mint gives an address once, for an
    ///        operator's first bonds, in the token's units. Zero for a deployment without it
    /// @param aztec The gate to zBTC on Aztec, or zero for a deployment with no private token. It is
    ///        deployed after the portal, and checks that the portal names it
    struct Settings {
        ICeremony ceremony;
        IBitcoinHeaders headers;
        address desk;
        uint256 minConfirmations;
        uint256 failureConfirmations;
        uint64 mintWindow;
        uint64 checkWindow;
        uint256 share;
        uint256 firstBonds;
        AztecGate aztec;
    }

    // -------------------- Constants --------------------
    /// @dev A final signature as `check` takes it: its message, r, s, and the y coordinate of R.
    uint256 internal constant ITEM_SIZE = 128;
    /// @dev A final signature as a record and an epoch's blob hold it: its r and s.
    uint256 internal constant SIGNATURE_SIZE = 64;
    /// @dev How many bits a request's state takes, and how many requests' states a word holds.
    uint256 internal constant STATE_BITS = 2;
    uint256 internal constant STATES_PER_WORD = 128;
    /// @dev The most shares an operator's bond may hold, so that one that comes free again always fits
    ///      the transaction set's count of them.
    uint256 internal constant MAX_SHARES = type(uint24).max;
    /// @dev One operator's place in a batch's assignment (ChallengeSet).
    uint256 internal constant PLACE_BYTES = 9;
    /// @dev The bytes of a place that name its operator, and the bits a deposit's record gives
    ///      each of its operators.
    uint256 internal constant OPERATOR_BYTES = 4;
    uint256 internal constant OPERATOR_BITS = 32;
    /// @dev A data output naming 20 bytes: OP_RETURN, then a push of 20.
    bytes2 internal constant PAYEE_PREFIX = 0x6a14;
    /// @dev What `_payerOf` gives for a spend that is none of the deposit's payouts, such as one
    ///      the committee's keys made.
    uint256 internal constant NO_PAYER = type(uint256).max;
    /// @dev `NO_PAYER` as a deposit's record keeps it.
    uint8 internal constant NO_PLACE = type(uint8).max;

    // -------------------- Immutables --------------------
    ICeremony public immutable CEREMONY;
    ChallengeSet public immutable CHALLENGES;
    ISignatureChecks public immutable CHECKS;
    IBitcoinHeaders public immutable HEADERS;
    StubBridgedToken public immutable TOKEN;
    Reserve public immutable RESERVE;
    address public immutable DESK;
    /// @notice The gate to zBTC on Aztec, or zero when this deployment has no private token.
    AztecGate public immutable AZTEC;
    uint256 public immutable MIN_CONFIRMATIONS;
    uint256 public immutable FAILURE_CONFIRMATIONS;
    uint64 public immutable MINT_WINDOW;
    uint64 public immutable CHECK_WINDOW;
    /// @notice The share of an operator's epoch bond behind each deposit it serves, in the
    ///         token's units.
    uint256 public immutable SHARE;
    /// @notice What one deposit mints, in satoshis, the token's smallest unit.
    uint256 public immutable DEPOSIT_UNIT;
    uint256 public immutable OPERATORS_PER_REQUEST;
    /// @notice Bitcoin blocks after a deposit's spend until the share of a place whose claim was
    ///         shown can be freed: the claims' timeout, then twice the confirmations a failure
    ///         needs, once to mine the timeout and bring its proof and once for the confirmations
    ///         themselves. A claim mined no later than the spend has its failure proven within that
    ///         time, or it answered its challenge.
    uint256 public immutable FAILURE_WINDOW;

    // -------------------- State --------------------
    /// @notice Each operator's epoch bond, in the token's units, by its position in the transaction
    ///         set's register. It is a whole number of shares.
    mapping(uint256 operator => uint256) public bondOf;
    /// @dev Where each request stands, STATES_PER_WORD to a word (`requestState`).
    mapping(uint256 at => uint256) internal _requestStates;
    /// @notice The withdrawal each deposit is held for.
    mapping(bytes32 depositTxid => Hold) public holdOf;
    mapping(bytes32 depositTxid => DepositRecord) internal _deposits;
    /// @notice Every deposit each withdrawal's match was ever final with, in order, as a hash
    ///         chain: zero before the first, then `keccak256(abi.encode(previous, depositTxid))`
    ///         at each. The proof an operator makes when its claim is challenged reads it, and
    ///         shows on Bitcoin that each earlier match ended without paying that operator, so one
    ///         paid withdrawal never clears two claims (SPEC.md section 12, stage 3).
    mapping(uint256 withdrawalId => bytes32) public matchHistory;
    /// @notice The hash of the one record a request's deposit can mint on, once `check` has worked it
    ///         out: `keccak256(abi.encode(id, record))`. Zero before.
    mapping(uint256 id => bytes32) public checkedRecord;

    // -------------------- Constructor --------------------
    /// @param s The settings. The token and the reserve are deployed here, so the token knows its
    ///        one minter and the reserve the one contract that reports thefts
    constructor(Settings memory s) {
        CHALLENGES = ChallengeSet(address(s.ceremony.TRANSACTIONS()));
        if (
            CHALLENGES.BOND() != address(this) || address(s.headers) == address(0) || s.desk == address(0)
                || s.minConfirmations == 0 || s.failureConfirmations == 0 || s.share == 0 || s.checkWindow == 0
                || s.mintWindow <= s.checkWindow
        ) revert ChallengePortal__InvalidSettings();
        CEREMONY = s.ceremony;
        CHECKS = s.ceremony.CHECKS();
        HEADERS = s.headers;
        DESK = s.desk;
        AZTEC = s.aztec;
        MIN_CONFIRMATIONS = s.minConfirmations;
        FAILURE_CONFIRMATIONS = s.failureConfirmations;
        MINT_WINDOW = s.mintWindow;
        CHECK_WINDOW = s.checkWindow;
        SHARE = s.share;
        DEPOSIT_UNIT = CHALLENGES.DEPOSIT_UNIT();
        OPERATORS_PER_REQUEST = CHALLENGES.OPERATORS_PER_REQUEST();
        FAILURE_WINDOW = uint256(CHALLENGES.GRAPH().TIMEOUT_BLOCKS()) + 2 * s.failureConfirmations;
        // What an epoch signed has to be there for as long as its deposits may mint. Its records last
        // until the epoch RECORD_EPOCHS after it opens. The next one opens after it has ended, and every
        // opening after that takes a whole mining period.
        ISelection selection = s.ceremony.SELECTION();
        uint256 period = uint256(selection.MIN_EPOCH_TIME()) + selection.REVEAL_WINDOW();
        if ((uint256(s.ceremony.RECORD_EPOCHS()) - 1) * period < s.mintWindow) {
            revert ChallengePortal__InvalidSettings();
        }
        TOKEN = new StubBridgedToken(address(this), s.firstBonds);
        RESERVE = new Reserve(TOKEN, address(this));
    }

    // -------------------- Epoch bond --------------------

    /// @notice Adds `shares` shares to the caller's epoch bond, which can back requests from the
    ///         opening after the next one on. The caller must be a registered operator, and have
    ///         approved the shares' worth.
    /// @param shares How many shares to add
    function postBond(uint256 shares) external {
        uint256 operator = _operatorOf(msg.sender);
        uint256 amount = shares * SHARE;
        uint256 bond = bondOf[operator] + amount;
        if (bond > MAX_SHARES * SHARE) revert ChallengePortal__BondTooLarge(bond / SHARE);
        bondOf[operator] = bond;
        CHALLENGES.addShares(operator, shares);
        if (!TOKEN.transferFrom(msg.sender, address(this), amount)) revert ChallengePortal__TransferFailed();
        emit BondPosted(operator, amount);
    }

    /// @notice Asks for `shares` of the caller's free shares. They back requests through the next
    ///         opening, which the operators of its batch are drawn at, and none after it, when
    ///         `withdrawBond` pays them out. Shares asked for earlier that are due are paid out here
    ///         first.
    /// @param shares How many shares to take out
    function retireShares(uint256 shares) external {
        uint256 operator = _operatorOf(msg.sender);
        _withdrawDue(operator);
        CHALLENGES.retireShares(operator, shares);
        emit SharesRetired(operator, shares);
    }

    /// @notice Pays the caller the shares it retired, once no draw counts them. Those the last
    ///         opening that counted them put behind a request stay in the bond.
    function withdrawBond() external {
        uint256 operator = _operatorOf(msg.sender);
        if (_withdrawDue(operator) == 0) revert ChallengePortal__NothingDue(operator);
    }

    /// @notice How many shares of an operator's epoch bond are behind no request or deposit, those it
    ///         retired and has not withdrawn among them.
    /// @param operator The operator's position in the transaction set's register
    function freeShares(uint256 operator) public view returns (uint256) {
        (,,,,, uint24 shares,,,,) = CHALLENGES.backingOf(operator);
        return shares;
    }

    /// @notice The part of an operator's epoch bond behind requests and deposits, in the token's
    ///         units.
    /// @param operator The operator's position in the transaction set's register
    function lockedOf(uint256 operator) external view returns (uint256) {
        return bondOf[operator] - freeShares(operator) * SHARE;
    }

    // -------------------- Deposits --------------------

    /// @notice Mints one deposit unit once a request's deposit has confirmed on Bitcoin, up to the
    ///         request's deadline: the test token to the recipient a public request names, or a
    ///         mint message to Aztec under a private request's claim hash.
    /// @dev Anyone may call it. The unit always goes to the record's claim, whoever calls. The record
    ///      is the one `check` found for the request, or else one the committee gave its word for,
    ///      and none of an epoch that ended on that word mints before its `CHECK_WINDOW` is over.
    ///
    ///      The committee's signatures come with the call and are logged, so the request's operators
    ///      find them here for as long as the deposit lasts, whoever mints it. A record names them by
    ///      their hash.
    /// @param id The request's ID
    /// @param epoch The epoch that completed with the request in its batch
    /// @param record The request's record
    /// @param signatures The committee's signatures over the request's messages, r and s of each, in
    ///        the order of the messages
    /// @param proof The record's proof against the root its epoch ended on: that `abi.encode(id,
    ///        record)` is the item at the request's place in the batch. Ignored, and may be empty, for
    ///        a request that was checked
    /// @param inclusion Where the deposit transaction is on Bitcoin
    function mint(
        uint256 id,
        uint64 epoch,
        Record calldata record,
        bytes calldata signatures,
        bytes32[] calldata proof,
        Inclusion calldata inclusion
    ) external {
        if (requestState(id) != RequestState.Open) revert ChallengePortal__RequestSettled(id);
        _requireRecord(id, epoch, record, proof);
        if (keccak256(signatures) != record.signatures) revert ChallengePortal__WrongRecord(id);
        _checkInclusion(record.depositTxid, inclusion, MIN_CONFIRMATIONS);

        _setRequestState(id, RequestState.Minted);
        DepositRecord storage r = _deposits[record.depositTxid];
        if (r.status != DepositStatus.None) revert ChallengePortal__AlreadyMinted(record.depositTxid);
        (r.status, r.operators, r.transactions) = (DepositStatus.Minted, record.operators, record.transactions);

        emit DepositSigned(id, signatures);
        if (record.isPrivate) {
            AZTEC.sendMint(record.claim);
            emit Minted(id, record.depositTxid, address(0), DEPOSIT_UNIT);
        } else {
            // The transaction set only accepts a public claim value that is a non-zero address.
            address recipient = address(uint160(uint256(record.claim)));
            TOKEN.mint(recipient, DEPOSIT_UNIT);
            emit Minted(id, record.depositTxid, recipient, DEPOSIT_UNIT);
        }
    }

    /// @notice Works a request's deposit out again in full: its transactions and messages, from the
    ///         request and its circuits' entries, and whether the committee signed each message. The
    ///         record it finds is the only one the request can mint on from then on.
    /// @dev Anyone may call it once the request's epoch has completed, until the request is settled. It
    ///      takes no word for anything. A request is checked once: the signatures it was checked with
    ///      are logged with the record, and they are the ones its mint takes.
    ///
    ///      Everything in the record but its signatures follows from the request, the epoch that signed
    ///      for it and its circuits' entries. The signatures are the ones handed in, and any set the
    ///      committee's key verifies passes, which need not be the set the committee's word named: a
    ///      member can make another set by itself where it kept back its partial signatures of an
    ///      attempt in which the rest of the committee gave theirs. So a check of a deposit whose record
    ///      under the epoch's root was right can store one that differs from it in its signatures
    ///      alone, and from then on the root's record does not mint. The deposit still mints, to the
    ///      same claim, on the record the `DepositChecked` log holds.
    /// @param deposit The request and the epoch that signed for it
    /// @param context The request's context for the transaction set (ChallengeSet.Context)
    /// @param items The committee's signature for each of the request's messages, in the order of
    ///        those messages: the message, r, s, and the even y coordinate of the point with x
    ///        coordinate r, 32 bytes each
    /// @return record The request's record
    function check(Deposit calldata deposit, bytes calldata context, bytes calldata items)
        external
        returns (Record memory record)
    {
        bytes32 outputKeyX = _checkable(deposit).outputKeyX;
        ChallengeSet.Description memory d =
            CHALLENGES.describe(outputKeyX, deposit.id, deposit.claim, deposit.request, context);
        bytes memory signatures = _signaturesOf(outputKeyX, d.messages, items, deposit.id, deposit.epoch);
        for (uint256 i = 0; i < d.operators.length; i++) {
            record.operators |= bytes28(bytes4(d.operators[i])) >> (OPERATOR_BITS * i);
        }
        record.claim = deposit.claim;
        // The ceremony took the request's data only in its canonical encoding, so the head's
        // fourth word, the private flag, is 0 or 1.
        record.isPrivate = uint256(bytes32(deposit.request[96:128])) != 0;
        record.depositTxid = d.depositTxid;
        record.transactions = keccak256(abi.encode(d.claimTxids, d.proofTxids));
        record.signatures = keccak256(signatures);
        checkedRecord[deposit.id] = keccak256(abi.encode(deposit.id, record));
        emit DepositChecked(deposit.id, record, signatures);
    }

    /// @notice Refuses a request whose epoch ended on its committee's word for a signature that does
    ///         not hold: the one for message `index` of the request, in the blob the committee named.
    ///         The request can never mint.
    /// @dev Anyone may call it, until the request is settled or checked. It reverts when the signature
    ///      holds, and when the call cannot show that the blob has it, so no deposit can be refused
    ///      whose signatures are right. The message is worked out here from the request and its
    ///      circuits' entries.
    /// @param deposit The request and the epoch that signed for it
    /// @param context The request's context for the transaction set (ChallengeSet.Context)
    /// @param index Which of the request's messages the signature is for
    /// @param r The first half of the signature in the blob
    /// @param s The second half of it
    /// @param opening KZG openings that show r and s are where the blob has the message's signature,
    ///        as ISignatureChecks.isInBlob takes them
    function refuse(
        Deposit calldata deposit,
        bytes calldata context,
        uint256 index,
        bytes32 r,
        bytes32 s,
        bytes calldata opening
    ) external {
        ICeremony.SignedBatch memory batch = _checkable(deposit);
        if (batch.root == 0) revert ChallengePortal__NotOnItsWord(deposit.epoch);
        bytes32 m = CHALLENGES.message(batch.outputKeyX, deposit.id, deposit.claim, deposit.request, context, index);
        uint256 at = (deposit.id - batch.first) * CHALLENGES.signaturesPerRequest() + index;
        if (!CHECKS.isInBlob(batch.blobHash, abi.encodePacked(r, s), at * SIGNATURE_SIZE, opening)) {
            revert ChallengePortal__NotInBlob();
        }
        if (CHECKS.isValidFinal(batch.outputKeyX, m, r, s)) revert ChallengePortal__SignatureHolds(index);
        _setRequestState(deposit.id, RequestState.Refused);
        emit DepositRefused(deposit.id, index);
    }

    /// @notice Frees the shares behind a request that has passed its deadline without minting, a
    ///         refused one among them. Its mint is refused from then on. Anyone may call it, at any time
    ///         after: the ceremony contract keeps an epoch's records for little longer than the
    ///         deadline, and a later epoch then shows that it has passed.
    /// @param id The request's ID
    /// @param epoch The epoch that completed with the request in its batch, or any later one that opened
    ///        more than `MINT_WINDOW` ago with later requests
    /// @param first The ID of the first request of the request's batch
    /// @param assignment The request's part of the batch's assignment (ChallengeSet)
    /// @param proof That part's proof against the batch's root
    function releaseLapsed(uint256 id, uint64 epoch, uint256 first, bytes calldata assignment, bytes32[] calldata proof)
        external
    {
        RequestState state = requestState(id);
        if (state == RequestState.Minted || state == RequestState.Lapsed) revert ChallengePortal__RequestSettled(id);
        uint64 deadline = _lapsesAt(id, epoch);
        if (block.timestamp <= deadline) revert ChallengePortal__MintOpen(id, deadline);
        if (id < first || !CHALLENGES.isAssigned(first, id - first, assignment, proof)) {
            revert ChallengePortal__BadAssignment();
        }
        _setRequestState(id, RequestState.Lapsed);
        for (uint256 i = 0; i < OPERATORS_PER_REQUEST; i++) {
            uint256 at = i * PLACE_BYTES;
            CHALLENGES.addShares(uint32(bytes4(assignment[at:at + OPERATOR_BYTES])), 1);
        }
        emit LapsedReleased(id);
    }

    /// @notice Settles a confirmed spend of a minted deposit. The payout of the operator whose
    ///         paid withdrawal is matched to the deposit is allowed: that operator's share is
    ///         freed. Any other spend is a theft: the share of an operator whose payout it is goes
    ///         to the reserve. The theft is reported to the reserve unless another operator's
    ///         payout took a deposit a paid withdrawal is matched to (SPEC.md section 8,
    ///         settled). The share of every other operator is freed as well, unless a claim of its
    ///         on the deposit was shown: that share stays locked, so that the claim can still be
    ///         proven failed, until `releaseShares`. Anyone may call it.
    /// @dev A paid withdrawal's tokens are burned when its payment is proven. When another
    ///      operator's payout takes the deposit it is matched to, one unit of tokens and one
    ///      deposit have both left the bridge, which is still fully backed, so the reserve burns
    ///      nothing. The matched operator could have challenged that claim, so its match stands
    ///      and it is not repaid from another deposit. Any other theft leaves tokens with no
    ///      bitcoin behind them, which the reserve burns. A match that the committee's own keys
    ///      took is dropped, since no challenge could have stopped them, so its operator can
    ///      match the withdrawal to another deposit.
    ///
    ///      Each operator signs a claim of its own on each deposit it serves, so several may claim
    ///      at once, and only one payout can spend the deposit. A claim and a spend each need
    ///      `MIN_CONFIRMATIONS` here, so a claim mined in an earlier block than the spend can be
    ///      shown before the spend can be proven. One that nobody has shown by then can no longer
    ///      take anything.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param transactions The deposit's claims and proof transactions
    /// @param spend The spending transaction, serialized without witnesses
    /// @param inclusion Where the spending transaction is on Bitcoin
    function proveSpend(
        bytes32 depositTxid,
        Transactions calldata transactions,
        bytes calldata spend,
        Inclusion calldata inclusion
    ) external {
        DepositRecord storage r = _minted(depositTxid, transactions);
        if (!BitcoinTxLib.spends(spend, depositTxid, 0)) revert ChallengePortal__NotASpend();
        bytes32 spendTxid = BitcoinTxLib.txid(spend);
        uint256 confirmations = _checkInclusion(spendTxid, inclusion, MIN_CONFIRMATIONS);
        (uint64 tipHeight,) = HEADERS.tip();
        // The spend's block is the tip when it has one confirmation, so its height is at most the
        // tip's, which fits 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        r.spentHeight = uint64(uint256(tipHeight) + 1 - confirmations);

        uint256 payer = _payerOf(depositTxid, r, transactions, spendTxid);
        Hold memory h = holdOf[depositTxid];
        bool matched = h.held && h.last;
        bool allowed = matched && payer == h.place;
        r.status = allowed ? DepositStatus.Spent : DepositStatus.Stolen;
        // A place is below `OPERATORS_PER_REQUEST`, which fits eight bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        r.payer = payer == NO_PAYER ? NO_PLACE : uint8(payer);
        if (payer != NO_PAYER && (r.failed >> payer) & 1 == 0) {
            uint256 operator = _operatorAt(r, payer);
            if (allowed) CHALLENGES.addShares(operator, 1);
            else _forfeitShare(operator, address(RESERVE));
        }
        _freeShares(depositTxid, r, uint256(r.failed) | r.claimed);
        if (allowed) {
            emit DepositSpent(depositTxid, spendTxid);
            return;
        }
        if (!matched || payer == NO_PAYER) {
            if (matched) delete holdOf[depositTxid];
            RESERVE.reportTheft(depositTxid, DEPOSIT_UNIT);
        }
        emit DepositStolen(depositTxid, spendTxid);
    }

    /// @notice Settles a claim that can no longer pay on Bitcoin: its challenge, and then its
    ///         cancel or its timeout, each with `FAILURE_CONFIRMATIONS`. The operator's share of
    ///         the deposit goes to the address the challenge names, or to the reserve, unless its
    ///         payment of a withdrawal was proven for the deposit before its claim was shown: it
    ///         then keeps its share. A deposit still minted is freed for another operator. Once a
    ///         spend of the deposit is proven, only a claim shown before that can be proven failed,
    ///         by a challenge mined no later than the spend, until `releaseShares` frees its
    ///         operator's share, and never the claim the spend paid. Anyone may call it.
    /// @dev A claim nobody challenged takes the quick payout and leaves its proof coins, which
    ///      anyone may spend by their timeout path once the deadline has passed. So a timeout
    ///      alone would make a claim that paid look failed, and the challenge is required.
    ///
    ///      An operator that paid and gave no proof has lost the deposit, since its payment gets no
    ///      other unless the first is stolen (`WithdrawalDesk.matchDeposit`). Were its share the
    ///      challenger's as well, a challenge of an honest claim could earn more than it burns. A
    ///      claim shown before its operator's payment was proven had no paid withdrawal behind it,
    ///      so its challenger is paid.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param place The claiming operator's place among the deposit's operators
    /// @param transactions The deposit's claims and proof transactions
    /// @param failure The claim's challenge, and its cancel or timeout
    function proveFailedClaim(
        bytes32 depositTxid,
        uint256 place,
        Transactions calldata transactions,
        Failure calldata failure
    ) external {
        DepositRecord storage r = _recorded(depositTxid, transactions);
        if (place >= OPERATORS_PER_REQUEST) revert ChallengePortal__NoSuchPlace(place);
        if ((r.failed >> place) & 1 == 1) revert ChallengePortal__AlreadyFailed(depositTxid, place);
        if (r.status != DepositStatus.Minted) {
            if ((r.freed >> place) & 1 == 1) revert ChallengePortal__ShareFreed(depositTxid, place);
            if (place == r.payer) revert ChallengePortal__PlacePaidOut(depositTxid, place);
        }
        uint256 operator = _operatorAt(r, place);
        (address payee, uint256 challengeConfirmations) = _checkFailure(
            depositTxid, operator, transactions.claimTxids[place], transactions.proofTxids[place], failure
        );
        if (r.status != DepositStatus.Minted) {
            // A challenge mined after the spend stopped nothing, so it wins nothing.
            (uint64 tipHeight,) = HEADERS.tip();
            if (uint256(tipHeight) + 1 - challengeConfirmations > r.spentHeight) {
                revert ChallengePortal__ChallengeAfterSpend(depositTxid, place);
            }
        }

        // forge-lint: disable-next-line(unsafe-typecast)
        r.failed |= uint16(uint256(1) << place);
        if ((r.paid >> place) & 1 == 1) {
            payee = address(0);
            CHALLENGES.addShares(operator, 1);
            emit ShareReleased(depositTxid, operator);
        } else {
            _forfeitShare(operator, payee == address(0) ? address(RESERVE) : payee);
        }
        Hold memory h = holdOf[depositTxid];
        if (r.status == DepositStatus.Minted && h.held && h.place == place) {
            delete holdOf[depositTxid];
            emit DepositReleased(depositTxid);
        }
        emit ClaimFailed(depositTxid, operator, payee);
    }

    /// @notice Shows that an operator's claim on a minted deposit is on Bitcoin. From then on the
    ///         deposit is held for no new withdrawal of that operator, and if anything but its own
    ///         payout spends the deposit, its share stays locked until the claim is proven failed or
    ///         `releaseShares` frees it. It can be done until a spend of the deposit is proven. Anyone
    ///         may call it.
    /// @dev A challenger shows a claim before it challenges it, so that the claim cannot be made good
    ///      afterwards, and so that the share its reward comes from is still there: a spend of the
    ///      deposit no longer frees it, and a payment proven later no longer keeps it for the operator.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param place The claiming operator's place among the deposit's operators
    /// @param transactions The deposit's claims and proof transactions
    /// @param inclusion Where the claim is on Bitcoin
    function showClaim(
        bytes32 depositTxid,
        uint256 place,
        Transactions calldata transactions,
        Inclusion calldata inclusion
    ) external {
        DepositRecord storage r = _minted(depositTxid, transactions);
        if (place >= OPERATORS_PER_REQUEST) revert ChallengePortal__NoSuchPlace(place);
        if ((r.claimed >> place) & 1 == 1) revert ChallengePortal__ClaimAlreadyShown(depositTxid, place);
        _checkInclusion(transactions.claimTxids[place], inclusion, MIN_CONFIRMATIONS);
        // A place is below `OPERATORS_PER_REQUEST`, which is at most sixteen.
        // forge-lint: disable-next-line(unsafe-typecast)
        r.claimed |= uint16(uint256(1) << place);
        emit ClaimShown(depositTxid, _operatorAt(r, place));
    }

    /// @notice Frees the shares that claims shown on a spent deposit still hold, `FAILURE_WINDOW`
    ///         blocks after the spend's block, when none of those claims can still be proven
    ///         failed. An operator whose failed claim was proven has no share left to free. Anyone
    ///         may call it.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    function releaseShares(bytes32 depositTxid) external {
        DepositRecord storage r = _deposits[depositTxid];
        if (r.status != DepositStatus.Spent && r.status != DepositStatus.Stolen) {
            revert ChallengePortal__NotSpent(depositTxid);
        }
        uint256 until = uint256(r.spentHeight) + FAILURE_WINDOW;
        (uint64 tipHeight,) = HEADERS.tip();
        if (tipHeight < until) revert ChallengePortal__FailuresStillOpen(depositTxid, until);
        if (_freeShares(depositTxid, r, r.failed) == 0) revert ChallengePortal__NothingToFree(depositTxid);
    }

    // -------------------- Desk functions --------------------

    /// @notice Holds a minted deposit for a withdrawal an operator serves. Only the desk may. The
    ///         deposit must be free, and one this operator serves, has no failed claim on and has
    ///         not been shown to have claimed.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param operator The operator, by position in the transaction set's register
    /// @param withdrawalId The withdrawal's number at the desk
    function hold(bytes32 depositTxid, uint256 operator, uint256 withdrawalId) external {
        if (msg.sender != DESK) revert ChallengePortal__NotDesk(msg.sender);
        DepositRecord storage r = _deposits[depositTxid];
        if (r.status != DepositStatus.Minted || holdOf[depositTxid].held) {
            revert ChallengePortal__CannotHold(depositTxid);
        }
        uint256 place = type(uint256).max;
        for (uint256 i = 0; i < OPERATORS_PER_REQUEST; i++) {
            if (_operatorAt(r, i) == operator) place = i;
        }
        if (place == type(uint256).max || ((r.failed | r.claimed) >> place) & 1 == 1) {
            revert ChallengePortal__CannotHold(depositTxid);
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        holdOf[depositTxid] = Hold({held: true, last: false, place: uint8(place), withdrawal: uint64(withdrawalId)});
        emit DepositHeld(depositTxid, withdrawalId, operator);
    }

    /// @notice Frees a deposit a reservation held, before its withdrawal was paid. Only the desk may.
    /// @dev Does nothing when the deposit is no longer held for the withdrawal. A failed claim of
    ///      the reserving operator frees the deposit while the reservation still names it
    ///      (`proveFailedClaim`), and another withdrawal may have held it since. The desk frees an
    ///      abandoned reservation before the withdrawal can be reserved again, cancelled or proven
    ///      paid, so a revert here would leave the withdrawal stuck.
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param withdrawalId The withdrawal it was held for
    function release(bytes32 depositTxid, uint256 withdrawalId) external {
        if (msg.sender != DESK) revert ChallengePortal__NotDesk(msg.sender);
        Hold memory h = holdOf[depositTxid];
        if (!h.held || h.withdrawal != withdrawalId) return;
        if (h.last) revert ChallengePortal__MatchIsFinal(depositTxid, withdrawalId);
        delete holdOf[depositTxid];
        emit DepositReleased(depositTxid);
    }

    /// @notice Makes a deposit's match with its paid withdrawal final, and adds the deposit to the
    ///         withdrawal's `matchHistory`. Only the desk may.
    /// @dev Does nothing when the deposit is no longer held for the withdrawal, as in `release`: the
    ///      operator's claim on it failed before its payment was proven. The withdrawal is then paid
    ///      with no match, and nothing repays the payment unless the deposit is stolen
    ///      (`WithdrawalDesk.matchDeposit`).
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param withdrawalId The paid withdrawal it is held for
    function finalize(bytes32 depositTxid, uint256 withdrawalId) external {
        if (msg.sender != DESK) revert ChallengePortal__NotDesk(msg.sender);
        Hold storage h = holdOf[depositTxid];
        if (!h.held || h.withdrawal != withdrawalId) return;
        // A deposit that someone else took while a reservation held it was reported to the reserve,
        // and repays nothing. The hold is dropped, so the withdrawal can be matched to another
        // deposit. One that the reserving operator's own payout took has repaid it, so the match is
        // final with that deposit and one payment never backs two. The theft stays on record: the
        // operator has lost its share, and what the reserve burned is not returned.
        DepositRecord storage r = _deposits[depositTxid];
        if (r.status == DepositStatus.Stolen && r.payer != h.place) {
            delete holdOf[depositTxid];
            emit DepositReleased(depositTxid);
            return;
        }
        h.last = true;
        if ((r.claimed >> h.place) & 1 == 0) {
            // A place is below `OPERATORS_PER_REQUEST`, and `operators` has room for seven.
            // forge-lint: disable-next-line(unsafe-typecast)
            r.paid |= uint8(uint256(1) << h.place);
        }
        matchHistory[withdrawalId] = keccak256(abi.encode(matchHistory[withdrawalId], depositTxid));
        emit MatchFinal(depositTxid, withdrawalId);
    }

    // -------------------- Views --------------------

    /// @notice A minted deposit as the portal keeps it.
    function depositOf(bytes32 depositTxid) external view returns (DepositRecord memory) {
        return _deposits[depositTxid];
    }

    /// @notice Whether a paid withdrawal's final match with a deposit still stands: no claim of
    ///         its operator on the deposit failed, and the committee's keys did not take the
    ///         deposit. A match stands when another operator's payout took the deposit, since
    ///         its operator could have challenged that claim (`proveSpend`).
    /// @param depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    /// @param withdrawalId The withdrawal's number at the desk
    function matchStands(bytes32 depositTxid, uint256 withdrawalId) external view returns (bool) {
        Hold memory h = holdOf[depositTxid];
        return h.held && h.last && h.withdrawal == withdrawalId;
    }

    /// @notice An operator's position in the transaction set's register. Reverts for an address
    ///         that has not registered.
    function operatorOf(address account) external view returns (uint256) {
        return _operatorOf(account);
    }

    /// @notice The last moment a request's deposit may mint: `MINT_WINDOW` after the end of the
    ///         epoch that signed it.
    /// @param id The request's ID
    /// @param epoch The epoch that completed with the request in its batch
    function deadlineOf(uint256 id, uint64 epoch) public view returns (uint64 deadline) {
        return _batchOf(id, epoch).end + MINT_WINDOW;
    }

    /// @notice The first moment a request's deposit may mint: `CHECK_WINDOW` after the end of an epoch
    ///         that ended on its committee's word, and at once for any other.
    /// @param id The request's ID
    /// @param epoch The epoch that completed with the request in its batch
    function opensAt(uint256 id, uint64 epoch) external view returns (uint64) {
        return _opensAt(_batchOf(id, epoch));
    }

    /// @notice Whether a request has minted, lapsed or been refused.
    /// @param id The request's ID
    function requestState(uint256 id) public view returns (RequestState) {
        uint256 word = _requestStates[id / STATES_PER_WORD];
        // Two bits are one of the four states.
        return RequestState((word >> (id % STATES_PER_WORD * STATE_BITS)) & 3);
    }

    // -------------------- Internal --------------------

    /// @dev Pays the caller, the operator at `operator`, the shares it retired that are due, and
    ///      returns how much they were worth.
    function _withdrawDue(uint256 operator) internal returns (uint256 amount) {
        amount = CHALLENGES.takeShares(operator) * SHARE;
        if (amount == 0) return 0;
        bondOf[operator] -= amount;
        _send(msg.sender, amount);
        emit BondWithdrawn(operator, amount);
    }

    /// @dev Takes the share behind a deposit out of an operator's bond and sends it to `to`. The share
    ///      was not free, so the free ones stay as many as they were.
    function _forfeitShare(uint256 operator, address to) internal {
        bondOf[operator] -= SHARE;
        _send(to, SHARE);
    }

    function _operatorOf(address account) internal view returns (uint256) {
        uint256 slot = CHALLENGES.operatorSlot(account);
        if (slot == 0) revert ChallengePortal__NotOperator(account);
        return slot - 1;
    }

    function _operatorAt(DepositRecord storage r, uint256 place) internal view returns (uint256) {
        return uint32(bytes4(r.operators << (OPERATOR_BITS * place)));
    }

    function _setRequestState(uint256 id, RequestState state) internal {
        uint256 at = id / STATES_PER_WORD;
        uint256 shift = id % STATES_PER_WORD * STATE_BITS;
        _requestStates[at] = (_requestStates[at] & ~(uint256(3) << shift)) | (uint256(state) << shift);
    }

    /// @dev The batch `epoch` signed. Reverts unless the epoch completed with the request in it.
    ///
    ///      Only a completed epoch counts. A committee whose epoch failed may have signed too, and its
    ///      batch then went to another committee with another key.
    function _batchOf(uint256 id, uint64 epoch) internal view returns (ICeremony.SignedBatch memory batch) {
        batch = CEREMONY.signedBatch(epoch);
        if (id < batch.first || id >= batch.first + batch.count) revert ChallengePortal__NotSigned(id, epoch);
    }

    /// @dev The first moment a deposit of `batch` may mint.
    function _opensAt(ICeremony.SignedBatch memory batch) internal view returns (uint64) {
        return batch.root == 0 ? batch.end : batch.end + CHECK_WINDOW;
    }

    /// @dev The batch that holds a request this contract may still work out: one that is not settled
    ///      and was not checked before. Reverts unless the request is the one the ceremony contract
    ///      holds.
    function _checkable(Deposit calldata deposit) internal view returns (ICeremony.SignedBatch memory batch) {
        if (requestState(deposit.id) != RequestState.Open) revert ChallengePortal__RequestSettled(deposit.id);
        if (checkedRecord[deposit.id] != 0) revert ChallengePortal__AlreadyChecked(deposit.id);
        // The epoch is checked first: the ceremony contract finds a request by its epoch's batch.
        batch = _batchOf(deposit.id, deposit.epoch);
        bytes32 held = keccak256(abi.encode(deposit.depositor, deposit.claim, keccak256(deposit.request)));
        if (CEREMONY.requestHash(deposit.epoch, deposit.id) != held) revert ChallengePortal__WrongRequest();
    }

    /// @dev The r and s of each of `items`, back to back. Reverts unless the items are the committee's
    ///      signatures, one over each of `messages`, in order.
    function _signaturesOf(
        bytes32 outputKeyX,
        bytes32[] memory messages,
        bytes calldata items,
        uint256 id,
        uint64 epoch
    ) internal view returns (bytes memory signatures) {
        uint256 count = messages.length;
        if (items.length != count * ITEM_SIZE) revert ChallengePortal__NotSigned(id, epoch);
        signatures = new bytes(count * SIGNATURE_SIZE);
        for (uint256 i = 0; i < count; i++) {
            if (bytes32(items[i * ITEM_SIZE:i * ITEM_SIZE + 32]) != messages[i]) {
                revert ChallengePortal__NotSigned(id, epoch);
            }
            assembly ("memory-safe") {
                // r and s are the item's second and third words.
                calldatacopy(
                    add(add(signatures, 0x20), mul(i, SIGNATURE_SIZE)),
                    add(add(items.offset, mul(i, ITEM_SIZE)), 0x20),
                    SIGNATURE_SIZE
                )
            }
        }
        if (CHECKS.firstInvalidFinal(outputKeyX, items) != count) revert ChallengePortal__NotSigned(id, epoch);
    }

    /// @dev A minted deposit not yet spent, given its transactions, which must be the ones it
    ///      minted with.
    function _minted(bytes32 depositTxid, Transactions calldata transactions)
        internal
        view
        returns (DepositRecord storage r)
    {
        r = _recorded(depositTxid, transactions);
        if (r.status != DepositStatus.Minted) revert ChallengePortal__NotMinted(depositTxid);
    }

    /// @dev A deposit that minted, spent or not, given its transactions, which must be the ones
    ///      it minted with.
    function _recorded(bytes32 depositTxid, Transactions calldata transactions)
        internal
        view
        returns (DepositRecord storage r)
    {
        r = _deposits[depositTxid];
        if (r.status == DepositStatus.None) revert ChallengePortal__NotMinted(depositTxid);
        if (
            transactions.claimTxids.length != OPERATORS_PER_REQUEST
                || keccak256(abi.encode(transactions.claimTxids, transactions.proofTxids)) != r.transactions
        ) revert ChallengePortal__BadTransactions();
    }

    /// @dev Reverts unless `txid` is in a block the header source counts at least `needed`
    ///      confirmations for. Returns the confirmations it has.
    function _checkInclusion(bytes32 txid, Inclusion calldata inclusion, uint256 needed)
        internal
        view
        returns (uint256 have)
    {
        have = HEADERS.confirmations(inclusion.blockHash);
        if (have < needed) revert ChallengePortal__TooFewConfirmations(have, needed);
        if (!BitcoinMerkleLib.verify(HEADERS.merkleRoot(inclusion.blockHash), txid, inclusion.index, inclusion.proof)) {
            revert ChallengePortal__NotInBlock();
        }
    }

    /// @dev Reverts unless the request may mint on `record` now: its epoch completed with the request in
    ///      its batch, its mint is open, and the record is the one `check` found or, where none was
    ///      checked, one the epoch's committee gave its word for.
    function _requireRecord(uint256 id, uint64 epoch, Record calldata record, bytes32[] calldata proof) internal view {
        ICeremony.SignedBatch memory batch = _batchOf(id, epoch);
        uint64 deadline = batch.end + MINT_WINDOW;
        if (block.timestamp > deadline) revert ChallengePortal__MintClosed(id, deadline);
        uint64 opens = _opensAt(batch);
        if (block.timestamp < opens) revert ChallengePortal__MintNotOpen(id, opens);
        bytes memory item = abi.encode(id, record);
        bytes32 checked = checkedRecord[id];
        bool holds = checked != 0
            ? keccak256(item) == checked
            : batch.root != 0 && MerkleLib.verify(batch.root, item, id - batch.first, batch.count, proof);
        if (!holds) revert ChallengePortal__WrongRecord(id);
    }

    /// @dev The last moment a request can mint as far as `epoch` shows it, which is never before its
    ///      deadline. Requests get their IDs in the order their batches open, and a batch goes from
    ///      epoch to epoch until one of them completes. So once an epoch has opened with later requests,
    ///      or with none after them, the epoch that signed for this one has ended.
    function _lapsesAt(uint256 id, uint64 epoch) internal view returns (uint64) {
        ICeremony.State memory state = CEREMONY.stateOf(epoch);
        return id < state.batchStart ? state.openedAt + MINT_WINDOW : deadlineOf(id, epoch);
    }

    /// @dev Frees the shares behind a spent deposit, apart from its payer's, those freed before and
    ///      those of the places in `kept`, a bitmap. Returns how many it freed.
    function _freeShares(bytes32 depositTxid, DepositRecord storage r, uint256 kept) internal returns (uint256 count) {
        uint256 freed = r.freed;
        for (uint256 place = 0; place < OPERATORS_PER_REQUEST; place++) {
            if (place == r.payer || ((kept | freed) >> place) & 1 == 1) continue;
            freed |= uint256(1) << place;
            count++;
            uint256 operator = _operatorAt(r, place);
            CHALLENGES.addShares(operator, 1);
            emit ShareReleased(depositTxid, operator);
        }
        // Places are below `OPERATORS_PER_REQUEST`, which is at most sixteen.
        // forge-lint: disable-next-line(unsafe-typecast)
        r.freed = uint16(freed);
    }

    /// @dev The place among a deposit's operators whose quick or slow payout `spendTxid` is, or
    ///      `NO_PAYER` when it is none of theirs.
    function _payerOf(
        bytes32 depositTxid,
        DepositRecord storage r,
        Transactions calldata transactions,
        bytes32 spendTxid
    ) internal view returns (uint256 payer) {
        payer = NO_PAYER;
        for (uint256 place = 0; place < OPERATORS_PER_REQUEST; place++) {
            (bytes32 quick, bytes32 slow) = CHALLENGES.payoutTransactionIds(
                depositTxid, _operatorAt(r, place), transactions.claimTxids[place], transactions.proofTxids[place]
            );
            if (spendTxid == quick || spendTxid == slow) payer = place;
        }
    }

    /// @dev Reverts unless `failure` shows that the operator's claim can no longer pay, its
    ///      challenge and its end each with `FAILURE_CONFIRMATIONS`. Returns the address the
    ///      challenge names.
    function _checkFailure(
        bytes32 depositTxid,
        uint256 operator,
        bytes32 claimTxid,
        bytes32 proofTxid,
        Failure calldata failure
    ) internal view returns (address payee, uint256 challengeConfirmations) {
        (bytes32 quick, bytes32 slow) = CHALLENGES.payoutTransactionIds(depositTxid, operator, claimTxid, proofTxid);
        // The claim connector, spent by something other than the quick payout.
        bytes32 challengeTxid = BitcoinTxLib.txid(failure.challenge);
        if (!BitcoinTxLib.spends(failure.challenge, claimTxid, 0) || challengeTxid == quick) {
            revert ChallengePortal__NotAChallenge();
        }
        challengeConfirmations = _checkInclusion(challengeTxid, failure.challengeAt, FAILURE_CONFIRMATIONS);
        _checkEnd(failure.end, failure.endAt, claimTxid, proofTxid, slow);
        payee = _payeeOf(failure.challenge);
    }

    /// @dev Reverts unless `end` spends the proof connector by something other than the slow
    ///      payout, which is a cancel, or a proof coin by something other than the proof
    ///      transaction, which is a timeout, with `FAILURE_CONFIRMATIONS`.
    function _checkEnd(bytes calldata end, Inclusion calldata endAt, bytes32 claimTxid, bytes32 proofTxid, bytes32 slow)
        internal
        view
    {
        bytes32 endTxid = BitcoinTxLib.txid(end);
        bool cancel = endTxid != slow && BitcoinTxLib.spends(end, proofTxid, 0);
        // The proof coins are the claim's outputs 1 to 3.
        bool timeout = endTxid != proofTxid
            && (BitcoinTxLib.spends(end, claimTxid, 1)
                || BitcoinTxLib.spends(end, claimTxid, 2)
                || BitcoinTxLib.spends(end, claimTxid, 3));
        if (!cancel && !timeout) revert ChallengePortal__NotAFailure();
        _checkInclusion(endTxid, endAt, FAILURE_CONFIRMATIONS);
    }

    /// @dev The address a challenge names: its first output that is OP_RETURN and a push of 20
    ///      bytes. Zero when it names none. The outputs are read in one pass: the committee's
    ///      signature covers only the challenge's first input and first output, so whoever sends
    ///      it adds any outputs it likes, and a read whose cost grew faster than the transaction
    ///      could be pushed past what one Ethereum transaction may spend.
    function _payeeOf(bytes calldata challenge) internal pure returns (address) {
        (bool found, bytes calldata script) = BitcoinTxLib.firstScriptWith(challenge, PAYEE_PREFIX, 22);
        return found ? address(bytes20(script[2:22])) : address(0);
    }

    function _send(address to, uint256 amount) internal {
        // Tokens this contract deployed itself, so the transfer cannot call into another contract.
        if (!TOKEN.transfer(to, amount)) revert ChallengePortal__TransferFailed();
    }
}
