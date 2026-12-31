// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ChallengeGraph} from "./ChallengeGraph.sol";
import {AztecMessages} from "./interfaces/IAztecMessages.sol";
import {ICircuitStock} from "./interfaces/ICircuitStock.sol";
import {IOperatorKeys} from "./interfaces/IOperatorKeys.sol";
import {IOperatorRegister} from "./interfaces/IOperatorRegister.sol";
import {ISelection} from "./interfaces/ISelection.sol";
import {ITransactionSet} from "./interfaces/ITransactionSet.sol";
import {MerkleLib} from "./libraries/MerkleLib.sol";
import {Secp256k1Lib} from "./libraries/Secp256k1Lib.sol";

/// @title ChallengeSet
/// @notice Stage 2's transaction set (SPEC.md section 8, settled; section 12, stage 2). It hands
///         out each new batch's operators and circuits when an epoch opens, and describes, for
///         each deposit request, the Bitcoin transactions a committee signs: a withdrawal path
///         in which an operator's claim can be challenged, and a false claim is cancelled with the
///         secret its garbled circuit gives up.
/// @dev Anyone becomes an operator by registering (`register`): an address, a Bitcoin key and a
///      payout script, added at the end of the register and never changed. Registering gives no
///      work. An operator is drawn for requests by its operator credit, the places it mined on the
///      operator lists of the last epochs (Selection), and it is in every draw for as long as it can
///      back a request. It claims no place in an epoch and makes no offer (SPEC.md section 8,
///      settled). The selection contract takes a solution for a place only from a miner that can
///      back a request when it reveals the solution (`backedSlot`), so a place stands for a share
///      and a circuit its miner held, and not for work alone.
///
///      An operator can back a request while it holds both of these:
///
///      - A circuit to hand out: a kept copy of a commit that cleared, not handed out before, whose
///        commit's draw block is at most `CIRCUIT_LIFETIME` blocks old. The circuit check hands
///        every commit over as it clears (`addCommit`).
///      - A free share of its epoch bond, one behind no request or deposit. The epoch bond says here
///        when a share comes free and when its operator takes one out (`addShares`,
///        `retireShares`, `takeShares`).
///
///      One word holds both for each operator (`Backing`). It is all an opening reads and writes of
///      an operator, but for the word of the commit it goes on to when the one in hand is used up
///      or too old.
///
///      Whatever puts an operator in a draw or takes it out counts from the opening after the next
///      one: what changes while epoch e is being mined counts from the opening of epoch e + 1 on.
///      An opening draws from its own block's random value, which whoever builds that block knows
///      beforehand, and anyone can clear a commit or free a share at a moment of its choosing. So
///      each such change is fixed a whole opening before the first draw it counts in. An operator
///      that has just registered has no cleared commit, which takes far longer than that.
///
///      Opening a batch (`openBatch`), when the ceremony contract asks:
///
///      - A pick is one live operator credit, each with the same chance, drawn from the opening
///        block's random value. A request takes picks until it has `OPERATORS_PER_REQUEST` different
///        operators that can each back one more request, so an operator is drawn as its share of
///        the credit says.
///      - Each drawn operator hands out the next circuit of its stock, from its commits in the
///        order they cleared and from each commit's kept copies in order of position, and one of
///        its free shares goes behind the request.
///      - Picks are drawn `PICKS` at a time. One that falls on a place of an operator list nobody
///        filled is of no credit, and counts neither way. When fewer than half of the others land on
///        an operator that can back a request, the batch ends before the request being drawn, and is
///        empty when they are the first. With so little of the credit able to serve, its requests
///        would fall to the few operators that still are.
///      - An opening looks at no more than `MAX_LOOKS` picks and commits, so what it costs is
///        bounded however the credit, the stocks and the bonds are spread. A batch ends before the
///        request the looks run out on. The requests after it wait.
///      - The batch's assignment, each request's operators in the order they were drawn with the
///        circuit each hands out, is logged in `BatchOpened` and kept as a Merkle root. Whoever
///        needs a request's part hands it back with a proof.
///
///      A request's data is `abi.encode(ChallengeGraph.FundingInput[] inputs, bytes
///      changeScript, uint64 depositFee, bool isPrivate)`. Every funding input must be SegWit, so
///      signing the deposit does not change its ID. `isPrivate` says which token the deposit
///      mints (SPEC.md section 8, settled): the private one on Aztec, whose request names a claim
///      hash and joins the ceremony's kept queue, or the public one on Ethereum, whose request
///      names an address and joins the open queue.
///
///      A request's transactions and the messages the committee signs for them are worked out by
///      `GRAPH`, a `ChallengeGraph` this contract deploys with its own settings, which describes
///      each transaction. This contract checks what it hands over: the request's data, the
///      request's part of its batch's assignment, and each circuit's entry against its commit's
///      root. The committee signs three messages for each operator, in the request's operator
///      order, so message `index` belongs to the operator at place `index / 3`.
contract ChallengeSet is ITransactionSet, IOperatorRegister {
    // -------------------- Errors --------------------
    error ChallengeSet__InvalidSettings();
    error ChallengeSet__NotCeremony(address caller);
    error ChallengeSet__NotStock(address caller);
    error ChallengeSet__NotBond(address caller);
    error ChallengeSet__TooManyShares(uint256 shares);
    error ChallengeSet__TooFewShares(uint256 held, uint256 asked);
    error ChallengeSet__SharesDue(uint256 operator);
    error ChallengeSet__BadClaim(bytes32 claim);
    error ChallengeSet__NoPrivateToken();
    error ChallengeSet__BadRequestId(uint256 id);
    error ChallengeSet__BadInputCount(uint256 count);
    error ChallengeSet__InputNotSegWit(uint256 index);
    error ChallengeSet__InputsTooSmall(uint256 total, uint256 needed);
    error ChallengeSet__ChangeBelowDust(uint256 change);
    error ChallengeSet__BadChangeScript();
    error ChallengeSet__NotCanonical();
    error ChallengeSet__AmountTooLarge(uint256 total);
    error ChallengeSet__NoSuchOperator(uint256 index);
    error ChallengeSet__BadOperator();
    error ChallengeSet__Registered(address account);
    error ChallengeSet__RegisterFull();
    error ChallengeSet__NotInBatch(uint256 id);
    error ChallengeSet__BadContext();
    error ChallengeSet__BadAssignment();
    error ChallengeSet__BadEntry();
    error ChallengeSet__NoSuchMessage(uint256 index);

    // -------------------- Events --------------------
    /// @notice A batch opened with `count` requests from `first`. `assignment` holds, for each
    ///         request in order, its operators in the order they were drawn, each as 9 bytes: the
    ///         operator's position in the register in 4 bytes, the place of its circuit's commit
    ///         among the operator's cleared commits in 3 bytes, and the circuit's place among that
    ///         commit's kept copies in 2 bytes, each from zero and most significant byte first.
    ///         `root` is the Merkle root over the requests' parts.
    event BatchOpened(uint64 indexed epoch, uint256 indexed first, uint256 count, bytes32 root, bytes assignment);
    /// @notice `account` registered as the operator at position `index` of the register.
    event OperatorRegistered(uint256 indexed index, address indexed account, bytes32 key, bytes script);
    /// @notice Commit `number` of the operator at position `operator` of the register cleared, as the
    ///         one at place `index` of its stock. Its `kept` circuits can be handed out from the
    ///         opening of epoch `from` to block `until`.
    event CommitAdded(
        uint256 indexed operator, uint256 indexed index, uint64 number, uint256 kept, uint256 from, uint256 until
    );

    // -------------------- Types --------------------

    /// @notice The contract's settings, fixed at deployment.
    /// @param ceremony The ceremony contract, the only caller of `openBatch`
    /// @param selection The selection contract, whose operator credit a batch's operators are
    ///        drawn from
    /// @param stock The circuit check, whose cleared commits are the operators' stock, and the only
    ///        caller of `addCommit`
    /// @param bond The epoch bond, the only contract that says which shares of it are free
    /// @param depositUnit The fixed deposit size, in satoshis
    /// @param coinValue The value of the claim connector and of each proof coin, in satoshis
    /// @param dustLimit The smallest change output a deposit may have, in satoshis
    /// @param challengeBurn What a challenge burns, in satoshis
    /// @param firstWaitBlocks How many blocks the claim connector waits before the quick payout
    /// @param secondWaitBlocks How many blocks the proof connector waits before the slow payout
    /// @param proofDeadlineBlocks How many blocks an operator has for its proof once the first
    ///        waiting period is over
    /// @param circuitLifetime How many blocks after its commit's draw block a circuit may still
    ///        be handed out
    /// @param operatorsPerRequest How many operators each request has
    /// @param privateToken Whether the bridge mints the private token, zBTC on Aztec. Without it a
    ///        private request is refused, since its deposit could never mint
    struct Settings {
        address ceremony;
        ISelection selection;
        ICircuitStock stock;
        address bond;
        uint64 depositUnit;
        uint64 coinValue;
        uint64 dustLimit;
        uint64 challengeBurn;
        uint16 firstWaitBlocks;
        uint16 secondWaitBlocks;
        uint16 proofDeadlineBlocks;
        uint64 circuitLifetime;
        uint8 operatorsPerRequest;
        bool privateToken;
    }

    /// @notice An operator as the contract keeps it.
    /// @param account The operator's Ethereum address
    /// @param key The operator's x-only Bitcoin key
    /// @param ticketKey The x-only output key of the operator's ticket
    /// @param script The output script the operator's payouts pay
    struct Operator {
        address account;
        bytes32 key;
        bytes32 ticketKey;
        bytes script;
    }

    /// @notice What an operator can back requests with, and from when each part counts.
    /// @param taken How many circuits of the commit in hand were handed out
    /// @param left How many circuits of it are left
    /// @param until The last block in which they may be handed out
    /// @param reached How many of its cleared commits the operator has come to, the one in hand the
    ///        last of them. Zero before the first
    /// @param cleared How many of its commits have cleared
    /// @param shares Its free shares: those of its epoch bond behind no request or deposit
    /// @param later How many of them count only from the opening of epoch `laterFrom` on
    /// @param laterFrom That epoch
    /// @param leaving How many of them the operator takes out of its bond. They count no more from
    ///        the opening of epoch `leavingFrom` on
    /// @param leavingFrom That epoch
    struct Backing {
        uint16 taken;
        uint16 left;
        uint32 until;
        uint24 reached;
        uint24 cleared;
        uint24 shares;
        uint24 later;
        uint32 laterFrom;
        uint24 leaving;
        uint32 leavingFrom;
    }

    /// @notice A cleared commit of an operator's, as its stock keeps it.
    /// @param number The commit's number
    /// @param kept How many copies its draw kept
    /// @param from The epoch whose opening is the first to hand its circuits out
    /// @param until The last block in which they may be handed out
    struct ClearedCommit {
        uint64 number;
        uint16 kept;
        uint32 from;
        uint32 until;
    }

    /// @notice One operator's circuit for a request, with what its keys need.
    /// @param position The circuit's position in its commit
    /// @param entry The circuit's entry in its commit
    /// @param entryProof The entry's proof against the commit's root
    /// @param claimConnectorHint The claim connector's Taproot tweak times the generator
    /// @param proofCoinHints Each proof coin's Taproot tweak times the generator
    /// @param proofConnectorHint The proof connector's Taproot tweak times the generator
    struct CircuitProof {
        uint16 position;
        bytes entry;
        bytes32[] entryProof;
        uint256[2] claimConnectorHint;
        uint256[2][3] proofCoinHints;
        uint256[2] proofConnectorHint;
    }

    /// @notice What a request's messages need besides the request: the context of `message`,
    ///         as `abi.encode(Context)`.
    /// @param first The ID of the first request of the request's batch
    /// @param assignment The request's part of the batch's assignment
    /// @param assignmentProof That part's proof against the batch's root
    /// @param circuits For each of the request's operators, in its order, its circuit
    struct Context {
        uint256 first;
        bytes assignment;
        bytes32[] assignmentProof;
        CircuitProof[] circuits;
    }

    /// @notice A request's transactions, as the portal needs them.
    /// @param depositTxid The deposit transaction's ID, in the byte order a transaction uses
    ///        inside an input
    /// @param operators The request's operators, by position in the register, in its order
    /// @param claimTxids Each operator's claim ID, in that byte order
    /// @param proofTxids Each operator's proof transaction ID, in that byte order
    /// @param messages Every message the request's signatures sign, in order
    struct Description {
        bytes32 depositTxid;
        uint32[] operators;
        bytes32[] claimTxids;
        bytes32[] proofTxids;
        bytes32[] messages;
    }

    /// @dev An opening's draw.
    /// @param epoch The epoch that opens
    /// @param seed What the picks are drawn from
    /// @param drawn How many picks were drawn
    /// @param looks How many picks and commits the opening has looked at
    /// @param picks The latest picks, each an operator's position in the register plus one. Zero for
    ///        one that lands on no operator, or on one that can back nothing
    /// @param at The next of them to take
    struct Draw {
        uint64 epoch;
        bytes32 seed;
        uint256 drawn;
        uint256 looks;
        uint256[] picks;
        uint256 at;
    }

    // -------------------- Constants --------------------
    /// @notice The coins a proof transaction spends (`ChallengeGraph`).
    uint256 public constant PROOF_COINS = 3;
    /// @notice The messages the committee signs for each operator of a request.
    uint256 public constant SIGNATURES_PER_OPERATOR = 3;
    /// @notice A circuit's entry: seven hashes (SPEC.md section 8, settled).
    uint256 public constant ENTRY_BYTES = 224;
    /// @notice One operator's place in the assignment: its position in the register, a commit's
    ///         place in its stock and a circuit's place among the commit's kept copies.
    uint256 public constant PLACE_BYTES = 9;
    /// @notice How many picks of operators are drawn together. At least half of them must land on an
    ///         operator that can back a request for the batch to go on.
    uint256 public constant PICKS = 32;
    /// @notice The most picks and commits one opening looks at.
    uint256 public constant MAX_LOOKS = 900;
    /// @notice How many commits that grew too old the clearing of a commit passes in its operator's
    ///         stock.
    uint256 public constant PASSED_AT_CLEARING = 2;
    /// @notice The most operators the register holds: a position and one more fit four bytes.
    uint256 public constant MAX_OPERATORS = type(uint32).max;
    /// @notice The most operators one request may have. The portal keeps a deposit's operators
    ///         in one storage slot beside its status, and seven positions fit.
    uint256 public constant MAX_OPERATORS_PER_REQUEST = 7;
    uint256 public constant MAX_INPUTS = 16;
    /// @notice The smallest Taproot output Bitcoin nodes relay, in satoshis.
    uint64 public constant MIN_COIN = 330;
    /// @dev A script this long or shorter has a one-byte length prefix in a transaction.
    uint256 internal constant MAX_SCRIPT_SIZE = 252;
    /// @dev Bitcoin's money supply in satoshis: 21 million bitcoin. No transaction can spend more.
    uint256 internal constant MAX_MONEY = 2_100_000_000_000_000;
    /// @dev A ticket holds the claim connector and the proof coins.
    uint64 internal constant COINS_PER_TICKET = 4;
    /// @dev The proof connector holds what the proof coins held.
    uint64 internal constant PROOF_CONNECTOR_COINS = 3;
    // Where each field of a `Backing` starts in its storage word. An opening reads and changes the
    // words themselves, since a copy of the struct for every pick costs more than reading its word.
    uint256 internal constant LEFT_AT = 16;
    uint256 internal constant UNTIL_AT = 32;
    uint256 internal constant REACHED_AT = 64;
    uint256 internal constant CLEARED_AT = 88;
    uint256 internal constant SHARES_AT = 112;
    uint256 internal constant LATER_AT = 136;
    uint256 internal constant LATER_FROM_AT = 160;
    uint256 internal constant LEAVING_AT = 192;
    uint256 internal constant LEAVING_FROM_AT = 216;
    /// @dev What handing a circuit out takes from the word: one of `left`, one of `shares`, and one
    ///      more in `taken`.
    uint256 internal constant HANDED_OUT = (1 << LEFT_AT) + (1 << SHARES_AT) - 1;

    // -------------------- Immutables --------------------
    /// @notice The contract that works out a request's transactions and messages.
    ChallengeGraph public immutable GRAPH;
    address public immutable CEREMONY;
    ISelection public immutable SELECTION;
    ICircuitStock public immutable STOCK;
    /// @notice The epoch bond, which says which of its shares are free.
    address public immutable BOND;
    /// @notice The fixed deposit size, in satoshis.
    uint64 public immutable DEPOSIT_UNIT;
    /// @notice The value of the claim connector and of each proof coin, in satoshis.
    uint64 public immutable COIN_VALUE;
    /// @notice The value of each ticket: the claim connector and the proof coins, in satoshis.
    uint64 public immutable TICKET;
    /// @notice The value of the proof connector: the three proof coins, in satoshis.
    uint64 public immutable PROOF_CONNECTOR_VALUE;
    /// @notice The smallest change output a deposit may have, in satoshis.
    uint64 public immutable DUST_LIMIT;
    /// @notice What a challenge burns, in satoshis.
    uint64 public immutable CHALLENGE_BURN;
    uint16 public immutable FIRST_WAIT_BLOCKS;
    uint16 public immutable SECOND_WAIT_BLOCKS;
    /// @notice How many blocks after its claim confirms a proof coin's timeout path opens: the
    ///         first waiting period, then the deadline for the proof.
    uint16 public immutable TIMEOUT_BLOCKS;
    /// @notice How many blocks after its commit's draw block a circuit may still be handed out.
    uint64 public immutable CIRCUIT_LIFETIME;
    uint256 public immutable OPERATORS_PER_REQUEST;
    bool internal immutable PRIVATE_TOKEN;

    // -------------------- State --------------------
    /// @dev A batch by its first request's ID, as `_batchWord` packs it. Zero for no batch. What else
    ///      a client needs of a batch is in `BatchOpened`.
    mapping(uint256 first => bytes32) internal _batches;
    /// @notice What each operator can back requests with, by its position in the register.
    mapping(uint256 operator => Backing) public backingOf;
    /// @dev Each operator's cleared commits, in the order they cleared.
    mapping(uint256 operator => mapping(uint256 index => ClearedCommit)) internal _commits;
    /// @inheritdoc IOperatorRegister
    mapping(address account => uint256) public operatorSlot;
    Operator[] internal _operators;
    /// @inheritdoc IOperatorKeys
    mapping(address operator => bytes32) public keyOf;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        if (
            s.ceremony == address(0) || address(s.selection) == address(0) || address(s.stock) == address(0)
                || s.bond == address(0) || s.operatorsPerRequest == 0
                || s.operatorsPerRequest > MAX_OPERATORS_PER_REQUEST || s.depositUnit < s.dustLimit
                || s.coinValue < MIN_COIN || s.firstWaitBlocks == 0 || s.secondWaitBlocks == 0
                || s.proofDeadlineBlocks == 0 || uint256(s.firstWaitBlocks) + s.proofDeadlineBlocks > type(uint16).max
                || s.circuitLifetime == 0 || s.circuitLifetime > type(uint32).max
        ) revert ChallengeSet__InvalidSettings();

        // The sum fits 16 bits, checked above.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 timeoutBlocks = uint16(uint256(s.firstWaitBlocks) + s.proofDeadlineBlocks);
        ChallengeGraph graph = new ChallengeGraph(
            ChallengeGraph.Settings({
                depositUnit: s.depositUnit,
                coinValue: s.coinValue,
                challengeBurn: s.challengeBurn,
                firstWaitBlocks: s.firstWaitBlocks,
                secondWaitBlocks: s.secondWaitBlocks,
                timeoutBlocks: timeoutBlocks
            })
        );

        GRAPH = graph;
        CEREMONY = s.ceremony;
        SELECTION = s.selection;
        STOCK = s.stock;
        BOND = s.bond;
        DEPOSIT_UNIT = s.depositUnit;
        COIN_VALUE = s.coinValue;
        TICKET = s.coinValue * COINS_PER_TICKET;
        PROOF_CONNECTOR_VALUE = s.coinValue * PROOF_CONNECTOR_COINS;
        DUST_LIMIT = s.dustLimit;
        CHALLENGE_BURN = s.challengeBurn;
        FIRST_WAIT_BLOCKS = s.firstWaitBlocks;
        SECOND_WAIT_BLOCKS = s.secondWaitBlocks;
        TIMEOUT_BLOCKS = timeoutBlocks;
        CIRCUIT_LIFETIME = s.circuitLifetime;
        OPERATORS_PER_REQUEST = s.operatorsPerRequest;
        PRIVATE_TOKEN = s.privateToken;
    }

    // -------------------- Operator functions --------------------

    /// @notice Registers the caller as an operator, at the end of the register. An address
    ///         registers once, and its key, its payout script and its position never change.
    /// @dev Registering takes no bond and gives no work: an operator is drawn for requests by the
    ///      places it mines on the operator lists, and only while it can back one.
    /// @param key The operator's x-only Bitcoin key, which signs its claims and payouts
    /// @param script The output script the operator's payouts pay
    /// @param ticketHint The x and y of the ticket's Taproot tweak times the generator
    /// @return index The operator's position in the register
    function register(bytes32 key, bytes calldata script, uint256[2] calldata ticketHint)
        external
        returns (uint256 index)
    {
        if (operatorSlot[msg.sender] != 0) revert ChallengeSet__Registered(msg.sender);
        (bool keyOnCurve,) = Secp256k1Lib.decompress(2, uint256(key));
        if (!keyOnCurve || !_isStandardOutput(script)) revert ChallengeSet__BadOperator();
        index = _operators.length;
        if (index == MAX_OPERATORS) revert ChallengeSet__RegisterFull();
        bytes32 ticketKey = GRAPH.ticketKey(key, ticketHint);
        _operators.push(Operator({account: msg.sender, key: key, ticketKey: ticketKey, script: script}));
        operatorSlot[msg.sender] = index + 1;
        keyOf[msg.sender] = key;
        emit OperatorRegistered(index, msg.sender, key, script);
    }

    // -------------------- Stock functions --------------------

    /// @inheritdoc IOperatorRegister
    /// @dev The circuit check takes commits of registered operators alone, so the operator has a
    ///      position. Commits of its that grew too old while nothing was drawn from them are passed
    ///      here, up to PASSED_AT_CLEARING, so the stock of an operator that goes on committing
    ///      never leaves an opening a long row of them to look at.
    function addCommit(address account, uint64 number, uint256 kept, uint64 drawBlock) external {
        if (msg.sender != address(STOCK)) revert ChallengeSet__NotStock(msg.sender);
        uint256 operator = operatorSlot[account] - 1;
        uint256 mining = SELECTION.miningEpoch();
        uint256 until = uint256(drawBlock) + CIRCUIT_LIFETIME;
        Backing memory b = backingOf[operator];
        uint256 index = b.cleared;
        // A commit keeps at most 256 copies. A block number and an epoch stay below 2^32, and an
        // operator's cleared commits below 2^24, for as long as the chain lasts.
        // forge-lint: disable-start(unsafe-typecast)
        _commits[operator][index] =
            ClearedCommit({number: number, kept: uint16(kept), from: uint32(mining + 1), until: uint32(until)});
        b.cleared = uint24(index + 1);
        // forge-lint: disable-end(unsafe-typecast)
        if (!_isCurrent(b.left, b.until)) _nextCommit(b, operator, mining, PASSED_AT_CLEARING);
        backingOf[operator] = b;
        emit CommitAdded(operator, index, number, kept, mining + 1, until);
    }

    // -------------------- Epoch bond functions --------------------

    /// @notice Adds `count` free shares to what an operator backs requests with: shares it posted, or
    ///         ones a request or a deposit no longer holds. They count from the opening after the
    ///         next one on. Only the epoch bond may call it.
    /// @param operator The operator, by position in the register
    /// @param count How many shares
    function addShares(uint256 operator, uint256 count) external {
        _onlyBond();
        uint256 mining = SELECTION.miningEpoch();
        Backing memory b = backingOf[operator];
        uint256 shares = b.shares + count;
        if (shares > type(uint24).max) revert ChallengeSet__TooManyShares(shares);
        // Those that came free before the latest opening count in the next one already.
        uint256 later = mining < b.laterFrom ? b.later + count : count;
        // Both counts are at most the shares just checked, and an epoch is below 2^32.
        // forge-lint: disable-next-line(unsafe-typecast)
        (b.shares, b.later, b.laterFrom) = (uint24(shares), uint24(later), uint32(mining + 1));
        backingOf[operator] = b;
    }

    /// @notice Takes `count` of an operator's free shares out of the draws from the opening after the
    ///         next one on, for `takeShares` to take them out of its bond. Until then they back
    ///         requests as before, and the next opening can still lock them. Only the epoch bond may
    ///         call it.
    /// @dev Reverts while shares retired earlier are due, since the two would then wait for the later
    ///      epoch together.
    /// @param operator The operator, by position in the register
    /// @param count How many shares
    function retireShares(uint256 operator, uint256 count) external {
        _onlyBond();
        uint256 mining = SELECTION.miningEpoch();
        Backing memory b = backingOf[operator];
        if (b.leaving != 0 && mining >= b.leavingFrom) revert ChallengeSet__SharesDue(operator);
        uint256 leaving = b.leaving + count;
        if (leaving > b.shares) revert ChallengeSet__TooFewShares(b.shares, leaving);
        // What leaves is at most the shares, and an epoch is below 2^32.
        // forge-lint: disable-next-line(unsafe-typecast)
        (b.leaving, b.leavingFrom) = (uint24(leaving), uint32(mining + 1));
        backingOf[operator] = b;
    }

    /// @notice Takes the shares an operator retired away, once no draw counts them, and returns how
    ///         many: all of them, or what is left of its free shares when the last opening that
    ///         counted them locked some. Zero when none are due. Only the epoch bond may call it.
    /// @param operator The operator, by position in the register
    function takeShares(uint256 operator) external returns (uint256 count) {
        _onlyBond();
        Backing memory b = backingOf[operator];
        if (b.leaving == 0 || SELECTION.miningEpoch() < b.leavingFrom) return 0;
        count = b.leaving < b.shares ? b.leaving : b.shares;
        b.leaving = 0;
        // What is taken is at most the shares.
        // forge-lint: disable-next-line(unsafe-typecast)
        b.shares -= uint24(count);
        if (b.later > b.shares) b.later = b.shares;
        backingOf[operator] = b;
    }

    // -------------------- Ceremony functions --------------------

    /// @inheritdoc ITransactionSet
    /// @dev Only the ceremony contract may call it. What the opening found of the operators it met is
    ///      kept even when the batch stays empty, so a later opening goes on from there.
    function openBatch(uint64 epoch, uint256 first, uint256 maxCount) external returns (uint256 count) {
        if (msg.sender != CEREMONY) revert ChallengeSet__NotCeremony(msg.sender);
        bytes memory assignment;
        (count, assignment) = _draw(epoch, maxCount, keccak256(abi.encode(block.prevrandao, epoch, first)));
        if (count == 0) return 0;
        bytes32 root = MerkleLib.rootOf(assignment, PLACE_BYTES * OPERATORS_PER_REQUEST);
        _batches[first] = _batchWord(root, count);
        emit BatchOpened(epoch, first, count, root, assignment);
    }

    // -------------------- Views --------------------

    /// @notice The number of signatures per request: three for each of its operators.
    function signaturesPerRequest() external view returns (uint256) {
        return OPERATORS_PER_REQUEST * SIGNATURES_PER_OPERATOR;
    }

    /// @notice How many requests an operator has both circuits and free shares for now, counted up to
    ///         `limit`, whether they count in the next opening or only from a later one.
    /// @param operator The operator, by position in the register
    /// @param limit Where to stop counting
    function capacityOf(uint256 operator, uint256 limit) external view returns (uint256 count) {
        if (operator >= _operators.length) revert ChallengeSet__NoSuchOperator(operator);
        return _capacityOf(operator, limit);
    }

    /// @inheritdoc IOperatorRegister
    /// @dev The selection contract asks this of a miner that stands for an operator place. A place
    ///      mined while one epoch is being mined is credit from the opening after the next one on,
    ///      which counts no share its operator is taking out of its bond, so those are left out here
    ///      too. A circuit counts whether the next opening can hand it out or only a later one, as in
    ///      `capacityOf`.
    function backedSlot(address account) external view returns (uint256 slot) {
        slot = operatorSlot[account];
        if (slot != 0 && _capacityOf(slot - 1, 1) == 0) slot = 0;
    }

    /// @notice A cleared commit of an operator's, by its place among them in the order they cleared.
    /// @param operator The operator, by position in the register
    /// @param index The commit's place. `backingOf` says how many there are
    function commitAt(uint256 operator, uint256 index) external view returns (ClearedCommit memory) {
        return _commits[operator][index];
    }

    /// @notice How many requests the batch that starts at request `first` holds. Zero when none
    ///         starts there.
    function batchCount(uint256 first) external view returns (uint256) {
        return _countOf(_batches[first]);
    }

    /// @notice Whether `assignment` is the part of the assignment of the request at `index` of the
    ///         batch that starts at request `first`.
    /// @param first The ID of the batch's first request
    /// @param index The request's place in the batch
    /// @param assignment The request's part
    /// @param proof That part's proof against the batch's root
    function isAssigned(uint256 first, uint256 index, bytes calldata assignment, bytes32[] calldata proof)
        external
        view
        returns (bool)
    {
        return _isAssigned(_batches[first], index, assignment, proof);
    }

    /// @notice The number of registered operators.
    function operatorCount() external view returns (uint256) {
        return _operators.length;
    }

    /// @notice An operator, by its position in the register.
    function operatorAt(uint256 index) external view returns (Operator memory) {
        if (index >= _operators.length) revert ChallengeSet__NoSuchOperator(index);
        return _operators[index];
    }

    /// @notice Reverts when a request does not describe a deposit transaction this bridge version
    ///         can build, and puts a private request in the ceremony's kept queue.
    /// @param claim The request's claim value: an Ethereum address as a 32-byte word for the public
    ///        token, or a claim hash on Aztec's field for the private one
    /// @param request The request's data, encoded as described on the contract
    /// @return kept Whether the request is for the private token
    function validate(bytes32 claim, bytes calldata request) external view returns (bool kept) {
        (, kept) = _change(request);
        _checkClaim(claim, kept);
    }

    /// @inheritdoc ITransactionSet
    /// @dev The context is `abi.encode(Context)`. Only the circuit of the operator the message
    ///      belongs to is read, and its products checked.
    function message(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        bytes calldata context,
        uint256 index
    ) external view returns (bytes32) {
        if (index >= OPERATORS_PER_REQUEST * SIGNATURES_PER_OPERATOR) {
            revert ChallengeSet__NoSuchMessage(index);
        }
        Context memory ctx = _context(context);
        (uint32[] memory ops, uint256[] memory circuits) = _placesPacked(ctx, id);
        bytes32 depositTxid = _depositTxid(outputKeyX, id, claim, request, ops);
        uint256 place = index / SIGNATURES_PER_OPERATOR;
        (,, bytes32[3] memory messages) =
            _operatorTransactions(outputKeyX, depositTxid, place, ops[place], ctx.circuits[place], circuits[place]);
        return messages[index % SIGNATURES_PER_OPERATOR];
    }

    /// @notice A request's transactions and every message its signatures sign.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data
    /// @param context `abi.encode(Context)`, with a circuit for each of the request's operators
    /// @return d The request's transactions and messages
    function describe(bytes32 outputKeyX, uint256 id, bytes32 claim, bytes calldata request, bytes calldata context)
        external
        view
        returns (Description memory d)
    {
        Context memory ctx = _context(context);
        uint256[] memory circuits;
        (d.operators, circuits) = _placesPacked(ctx, id);
        d.depositTxid = _depositTxid(outputKeyX, id, claim, request, d.operators);
        uint256 k = OPERATORS_PER_REQUEST;
        d.claimTxids = new bytes32[](k);
        d.proofTxids = new bytes32[](k);
        d.messages = new bytes32[](k * SIGNATURES_PER_OPERATOR);
        for (uint256 j = 0; j < k; j++) {
            bytes32[3] memory messages;
            (d.claimTxids[j], d.proofTxids[j], messages) =
                _operatorTransactions(outputKeyX, d.depositTxid, j, d.operators[j], ctx.circuits[j], circuits[j]);
            for (uint256 m = 0; m < SIGNATURES_PER_OPERATOR; m++) {
                d.messages[j * SIGNATURES_PER_OPERATOR + m] = messages[m];
            }
        }
    }

    /// @notice The IDs of an operator's quick and slow payouts of a deposit, in the byte order a
    ///         transaction uses inside an input.
    /// @param depositTxid The deposit transaction's ID, in that byte order
    /// @param operator The operator, by position in the register
    /// @param claimTxid The operator's claim ID for the deposit, in that byte order
    /// @param proofTxid The operator's proof transaction ID for the deposit, in that byte order
    function payoutTransactionIds(bytes32 depositTxid, uint256 operator, bytes32 claimTxid, bytes32 proofTxid)
        external
        view
        returns (bytes32 quick, bytes32 slow)
    {
        if (operator >= _operators.length) revert ChallengeSet__NoSuchOperator(operator);
        return GRAPH.payoutTransactionIds(depositTxid, _operators[operator].script, claimTxid, proofTxid);
    }

    /// @notice The ID of a request's deposit transaction, in the byte order a transaction uses
    ///         inside an input.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data
    /// @param operators The request's operators, by position in the register, in its order
    function depositTransactionId(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        uint32[] calldata operators
    ) external view returns (bytes32) {
        if (operators.length != OPERATORS_PER_REQUEST) revert ChallengeSet__BadContext();
        return _depositTxid(outputKeyX, id, claim, request, operators);
    }

    // -------------------- Internal: stock --------------------

    function _onlyBond() internal view {
        if (msg.sender != BOND) revert ChallengeSet__NotBond(msg.sender);
    }

    /// @dev Whether a commit in hand has a circuit that may be handed out: `left` of them are left, and
    ///      `until` is the last block in which they may be.
    function _isCurrent(uint256 left, uint256 until) internal view returns (bool) {
        return left != 0 && block.number <= until;
    }

    /// @dev How many requests an operator has both circuits and free shares for, counted up to `limit`:
    ///      the shares it is not taking out of its bond, and the circuits left of the commit in hand
    ///      and of the cleared commits after it that are not too old.
    /// @param operator The operator, by position in the register
    /// @param limit Where to stop counting
    function _capacityOf(uint256 operator, uint256 limit) internal view returns (uint256 count) {
        Backing memory b = backingOf[operator];
        uint256 shares = b.shares > b.leaving ? b.shares - b.leaving : 0;
        if (shares < limit) limit = shares;
        if (_isCurrent(b.left, b.until)) count = b.left;
        for (uint256 index = b.reached; count < limit && index < b.cleared; index++) {
            ClearedCommit memory c = _commits[operator][index];
            if (block.number <= c.until) count += c.kept;
        }
        if (count > limit) count = limit;
    }

    /// @dev Moves an operator on to the next of its cleared commits whose circuits may be handed out,
    ///      past those that grew too old. The commits that count only from an opening after that of
    ///      `epoch` stay where they are. They are the last ones: a commit that clears later counts
    ///      from the same opening or a later one.
    /// @param b The operator's backing, whose commit in hand is used up or too old
    /// @param operator The operator, by position in the register
    /// @param epoch The epoch whose opening the commit is for
    /// @param most The most commits to look at
    /// @return looked How many it looked at
    function _nextCommit(Backing memory b, uint256 operator, uint256 epoch, uint256 most)
        internal
        view
        returns (uint256 looked)
    {
        while (b.reached < b.cleared && looked < most) {
            ClearedCommit memory c = _commits[operator][b.reached];
            looked++;
            if (c.from > epoch) break;
            b.reached++;
            (b.taken, b.left, b.until) = (0, c.kept, c.until);
            if (block.number <= c.until) break;
        }
    }

    // -------------------- Internal: opening --------------------

    /// @dev Draws each request's operators, request by request, and hands each drawn operator its
    ///      next circuit.
    /// @param epoch The epoch that opens
    /// @param maxCount The most requests the batch may hold
    /// @param seed What the picks are drawn from
    /// @return count How many requests got their operators
    /// @return assignment The batch's assignment
    function _draw(uint64 epoch, uint256 maxCount, bytes32 seed)
        internal
        returns (uint256 count, bytes memory assignment)
    {
        uint256 size = PLACE_BYTES * OPERATORS_PER_REQUEST;
        Draw memory d;
        (d.epoch, d.seed, d.at) = (epoch, seed, PICKS);
        // Each place is written as a whole word, so the last one needs room past the end.
        assignment = new bytes(maxCount * size + 32);
        while (count < maxCount) {
            uint256 chosen = _pickRequest(d);
            if (chosen == 0) break;
            _handOut(chosen, assignment, count * size);
            count++;
        }
        uint256 length = count * size;
        assembly ("memory-safe") {
            mstore(assignment, length)
        }
    }

    /// @dev Picks one request's operators.
    /// @return chosen Each operator's position in the register plus one, in 32 bits, the first one's
    ///         in the lowest. Zero when the picks fall short, or the opening has looked at as many
    ///         as it may
    function _pickRequest(Draw memory d) internal returns (uint256 chosen) {
        uint256 end = 32 * OPERATORS_PER_REQUEST;
        for (uint256 at = 0; at < end;) {
            if (d.at == PICKS && !_nextPicks(d)) return 0;
            uint256 slot = d.picks[d.at++];
            // An operator can have handed out its last circuit since the pick was drawn.
            if (slot == 0 || _isAmong(chosen, slot) || !_canServe(d, slot - 1)) continue;
            chosen |= slot << at;
            at += 32;
        }
    }

    /// @dev Whether `slot` is one of those `chosen` holds.
    function _isAmong(uint256 chosen, uint256 slot) internal pure returns (bool) {
        for (; chosen != 0; chosen >>= 32) {
            // forge-lint: disable-next-line(unsafe-typecast)
            if (uint32(chosen) == slot) return true;
        }
        return false;
    }

    /// @dev Draws the next `PICKS` picks. False when fewer than half of those that land on a credit land
    ///      on an operator that can back a request, and when the opening may not look at so many more. With
    ///      few credits on the lists all of them can fall on empty places, which says nothing of who can
    ///      serve, so the picks after them are drawn.
    function _nextPicks(Draw memory d) internal returns (bool) {
        if (d.looks + PICKS > MAX_LOOKS) return false;
        uint256[] memory picks = SELECTION.operatorPicks(d.epoch, d.seed, d.drawn, PICKS);
        (d.picks, d.at, d.drawn, d.looks) = (picks, 0, d.drawn + PICKS, d.looks + PICKS);
        uint256 credits = 0;
        uint256 landed = 0;
        for (uint256 i = 0; i < PICKS; i++) {
            uint256 slot = picks[i];
            if (slot == 0) continue;
            credits++;
            if (_canServe(d, slot - 1)) landed++;
            else picks[i] = 0;
        }
        return landed * 2 >= credits;
    }

    /// @dev Whether an operator can back one more request in this opening. One whose commit in hand is
    ///      used up or too old goes on to its next one.
    function _canServe(Draw memory d, uint256 operator) internal returns (bool) {
        uint256 word = _wordOf(operator);
        if (_sharesIn(word, d.epoch) == 0) return false;
        // forge-lint: disable-next-line(unsafe-typecast)
        if (_isCurrent(uint16(word >> LEFT_AT), uint32(word >> UNTIL_AT))) return true;
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint24(word >> REACHED_AT) < uint24(word >> CLEARED_AT) && _goOn(d, operator);
    }

    /// @dev Moves an operator on to the next of its cleared commits (`_nextCommit`). Where it got to is
    ///      kept however the batch ends. Each commit looked at is one look, and so is keeping a move
    ///      that led to no circuit.
    function _goOn(Draw memory d, uint256 operator) internal returns (bool) {
        Backing memory b = backingOf[operator];
        uint256 reached = b.reached;
        d.looks += _nextCommit(b, operator, d.epoch, d.looks < MAX_LOOKS ? MAX_LOOKS - d.looks : 0);
        if (b.reached == reached) return false;
        backingOf[operator] = b;
        if (_isCurrent(b.left, b.until)) return true;
        d.looks++;
        return false;
    }

    /// @dev Hands each chosen operator its next circuit, with one of its shares behind it, and
    ///      writes the request's part of the assignment at `offset`.
    /// @param chosen The operators, as `_pickRequest` gives them, each with a circuit left and a share
    function _handOut(uint256 chosen, bytes memory assignment, uint256 offset) internal {
        for (; chosen != 0; chosen >>= 32) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 operator = uint32(chosen) - 1;
            uint256 word = _wordOf(operator);
            // The operator's position, the commit in hand, which is the last one it has come to, and
            // the circuit's place in it.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 place = (operator << 40) | (uint256(uint24(word >> REACHED_AT) - 1) << 16) | uint16(word);
            assembly ("memory-safe") {
                mstore(add(add(assignment, 0x20), offset), shl(184, place))
            }
            offset += PLACE_BYTES;
            Backing storage b = backingOf[operator];
            word -= HANDED_OUT;
            assembly ("memory-safe") {
                sstore(b.slot, word)
            }
        }
    }

    /// @dev An operator's `Backing` as its storage word.
    function _wordOf(uint256 operator) internal view returns (uint256 word) {
        Backing storage b = backingOf[operator];
        assembly ("memory-safe") {
            word := sload(b.slot)
        }
    }

    /// @dev The free shares the opening of `epoch` counts in an operator's word: not those that count
    ///      only later, and not those the operator takes out from this opening on.
    function _sharesIn(uint256 word, uint256 epoch) internal pure returns (uint256 shares) {
        // forge-lint: disable-start(unsafe-typecast)
        shares = uint24(word >> SHARES_AT);
        if (epoch < uint32(word >> LATER_FROM_AT)) shares -= uint24(word >> LATER_AT);
        if (epoch >= uint32(word >> LEAVING_FROM_AT)) {
            uint256 leaving = uint24(word >> LEAVING_AT);
            shares = shares > leaving ? shares - leaving : 0;
        }
        // forge-lint: disable-end(unsafe-typecast)
    }

    // -------------------- Internal: batches --------------------

    /// @dev A batch as the contract keeps it: how many requests it holds in the low 32 bits, and above
    ///      them the first 224 bits of the root over their parts. Finding two assignments whose roots
    ///      share those takes about 2^112 hashes.
    function _batchWord(bytes32 root, uint256 count) internal pure returns (bytes32) {
        return (root >> 32 << 32) | bytes32(count);
    }

    function _countOf(bytes32 batch) internal pure returns (uint256) {
        return uint256(batch) & type(uint32).max;
    }

    /// @dev Whether `assignment` is the part of the request at `index` of the batch kept as `batch`.
    function _isAssigned(bytes32 batch, uint256 index, bytes memory assignment, bytes32[] memory proof)
        internal
        view
        returns (bool)
    {
        uint256 count = _countOf(batch);
        if (assignment.length != OPERATORS_PER_REQUEST * PLACE_BYTES) return false;
        (bool fits, bytes32 root) = MerkleLib.rootFrom(assignment, index, count, proof);
        return fits && _batchWord(root, count) == batch;
    }

    // -------------------- Internal: a request's transactions --------------------

    function _context(bytes calldata context) internal view returns (Context memory ctx) {
        ctx = abi.decode(context, (Context));
        if (ctx.circuits.length != OPERATORS_PER_REQUEST) revert ChallengeSet__BadContext();
    }

    /// @dev The request's part of its batch's assignment, checked against the batch's root: each
    ///      operator, and its circuit as `commit << 16 | place`, the commit's place in the operator's
    ///      stock and the circuit's among the commit's kept copies.
    function _placesPacked(Context memory ctx, uint256 id)
        internal
        view
        returns (uint32[] memory ops, uint256[] memory circuits)
    {
        bytes32 batch = _batches[ctx.first];
        if (id < ctx.first || id - ctx.first >= _countOf(batch)) revert ChallengeSet__NotInBatch(id);
        bytes memory a = ctx.assignment;
        if (!_isAssigned(batch, id - ctx.first, a, ctx.assignmentProof)) revert ChallengeSet__BadAssignment();
        uint256 k = OPERATORS_PER_REQUEST;
        ops = new uint32[](k);
        circuits = new uint256[](k);
        for (uint256 j = 0; j < k; j++) {
            uint256 word;
            assembly ("memory-safe") {
                word := shr(184, mload(add(add(a, 0x20), mul(j, 9))))
            }
            // forge-lint: disable-next-line(unsafe-typecast)
            ops[j] = uint32(word >> 40);
            circuits[j] = word & ((uint256(1) << 40) - 1);
        }
    }

    /// @dev One operator's transactions and messages for a request, from the graph, once its
    ///      circuit's entry is checked: that the copy at the position given is the kept one the
    ///      assignment names, and that the entry is the one the commit holds there.
    /// @param circuit The circuit, as `_placesPacked` gives it
    function _operatorTransactions(
        bytes32 outputKeyX,
        bytes32 depositTxid,
        uint256 place,
        uint256 op,
        CircuitProof memory c,
        uint256 circuit
    ) internal view returns (bytes32 claimTxid, bytes32 proofTxid, bytes32[3] memory messages) {
        Operator storage o = _operators[op];
        ICircuitStock.Stock memory s = STOCK.stockOf(o.account, _commits[op][circuit >> 16].number);
        if (
            c.entry.length != ENTRY_BYTES || !_isKeptAt(s.kept, c.position, circuit & 0xffff)
                || !MerkleLib.verify(s.root, c.entry, c.position, s.copies, c.entryProof)
        ) revert ChallengeSet__BadEntry();
        ChallengeGraph.Circuit memory g = ChallengeGraph.Circuit({
            entry: c.entry,
            claimConnectorHint: c.claimConnectorHint,
            proofCoinHints: c.proofCoinHints,
            proofConnectorHint: c.proofConnectorHint
        });
        return GRAPH.operatorTransactions(outputKeyX, depositTxid, place, o.key, o.script, g);
    }

    /// @dev Whether the copy at `position` is kept, with `before` kept copies at lower positions.
    function _isKeptAt(uint256[2] memory kept, uint256 position, uint256 before) internal pure returns (bool) {
        uint256 word = position >> 8;
        if (word > 1) return false;
        uint256 bit = uint256(1) << (position & 0xff);
        if (kept[word] & bit == 0) return false;
        uint256 lower = _ones(kept[word] & (bit - 1));
        if (word == 1) lower += _ones(kept[0]);
        return lower == before;
    }

    function _ones(uint256 x) internal pure returns (uint256 count) {
        for (; x != 0; x &= x - 1) {
            count++;
        }
    }

    /// @dev The deposit transaction's ID, from the graph, once the claim, the ID and the
    ///      request's data are checked.
    function _depositTxid(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        uint32[] memory operators
    ) internal view returns (bytes32) {
        // The data output writes the ID in 8 bytes.
        if (id > type(uint64).max) revert ChallengeSet__BadRequestId(id);
        (uint256 change, bool isPrivate) = _change(request);
        _checkClaim(claim, isPrivate);
        bytes32[] memory ticketKeys = new bytes32[](operators.length);
        for (uint256 j = 0; j < operators.length; j++) {
            if (operators[j] >= _operators.length) revert ChallengeSet__NoSuchOperator(operators[j]);
            ticketKeys[j] = _operators[operators[j]].ticketKey;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        return GRAPH.depositTransactionId(outputKeyX, uint64(id), claim, request, change, ticketKeys);
    }

    // -------------------- Internal: requests --------------------

    /// @dev A public request's claim value is an Ethereum address, and not the zero address, which
    ///      no token can be minted to. A private one's is a claim hash, which the mint message
    ///      carries to Aztec, so it must fit Aztec's field, and the bridge must mint the private
    ///      token.
    function _checkClaim(bytes32 claim, bool isPrivate) internal view {
        if (isPrivate && !PRIVATE_TOKEN) revert ChallengeSet__NoPrivateToken();
        if (claim == 0 || (isPrivate ? uint256(claim) > AztecMessages.MAX_FIELD_VALUE : uint256(claim) >> 160 != 0)) {
            revert ChallengeSet__BadClaim(claim);
        }
    }

    /// @dev Checks a request's data and returns the change its deposit transaction pays back, and
    ///      whether the request is for the private token.
    function _change(bytes calldata request) internal view returns (uint256 change, bool isPrivate) {
        ChallengeGraph.FundingInput[] memory inputs;
        bytes memory changeScript;
        uint64 depositFee;
        (inputs, changeScript, depositFee, isPrivate) =
            abi.decode(request, (ChallengeGraph.FundingInput[], bytes, uint64, bool));
        // `abi.decode` ignores bytes past the encoding and reads non-canonical offsets. An
        // accusation has to repeat a request's data, so data longer than its fields need could
        // make an accusation too large for nodes to relay.
        if (keccak256(abi.encode(inputs, changeScript, depositFee, isPrivate)) != keccak256(request)) {
            revert ChallengeSet__NotCanonical();
        }
        if (inputs.length == 0 || inputs.length > MAX_INPUTS) revert ChallengeSet__BadInputCount(inputs.length);
        if (changeScript.length > MAX_SCRIPT_SIZE) revert ChallengeSet__BadChangeScript();

        uint256 total = 0;
        for (uint256 i = 0; i < inputs.length; i++) {
            if (!_isSegWit(inputs[i].script)) revert ChallengeSet__InputNotSegWit(i);
            total += inputs[i].amount;
        }
        // No coins of a larger total can exist. Below it, the change also fits the signed 64-bit
        // amount a transaction writes.
        if (total > MAX_MONEY) revert ChallengeSet__AmountTooLarge(total);
        uint256 needed = uint256(DEPOSIT_UNIT) + uint256(TICKET) * OPERATORS_PER_REQUEST + depositFee;
        if (total < needed) revert ChallengeSet__InputsTooSmall(total, needed);
        change = total - needed;
        if (change != 0) {
            // Change too small to relay is refused, never quietly left to Bitcoin miners.
            if (change < DUST_LIMIT) revert ChallengeSet__ChangeBelowDust(change);
            if (!_isStandardOutput(changeScript)) revert ChallengeSet__BadChangeScript();
        }
    }

    /// @dev A version 0 key hash or script hash, or a version 1 Taproot output whose key is a
    ///      curve point.
    function _isSegWit(bytes memory script) internal view returns (bool) {
        if (script.length == 22) return script[0] == 0x00 && script[1] == 0x14;
        if (script.length != 34 || script[1] != 0x20) return false;
        if (script[0] == 0x00) return true;
        if (script[0] != 0x51) return false;
        bytes32 x;
        assembly ("memory-safe") {
            // The key follows the version byte and the push of 32.
            x := mload(add(script, 34))
        }
        (bool onCurve,) = Secp256k1Lib.decompress(2, uint256(x));
        return onCurve;
    }

    /// @dev A key hash or script hash output, or one `_isSegWit` accepts.
    function _isStandardOutput(bytes memory script) internal view returns (bool) {
        if (script.length == 25) {
            return
                script[0] == 0x76 && script[1] == 0xa9 && script[2] == 0x14 && script[23] == 0x88 && script[24] == 0xac;
        }
        if (script.length == 23) return script[0] == 0xa9 && script[1] == 0x14 && script[22] == 0x87;
        return _isSegWit(script);
    }
}
