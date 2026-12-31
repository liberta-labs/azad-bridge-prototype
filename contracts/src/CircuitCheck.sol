// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DataRootTuple} from "blobstream-contracts/DataRootTuple.sol";
import {BinaryMerkleProof} from "blobstream-contracts/lib/tree/binary/BinaryMerkleProof.sol";
import {ICelestiaRoots} from "./interfaces/ICelestiaRoots.sol";
import {ICircuitStock} from "./interfaces/ICircuitStock.sol";
import {IMismatchJudge} from "./interfaces/IMismatchJudge.sol";
import {IOperatorRegister} from "./interfaces/IOperatorRegister.sol";
import {BlockHeaderLib} from "./libraries/BlockHeaderLib.sol";
import {CelestiaLib} from "./libraries/CelestiaLib.sol";
import {MerkleLib} from "./libraries/MerkleLib.sol";

/// @title CircuitCheck
/// @notice The cut-and-choose check of the operators' garbled circuits (SPEC.md section 8,
///         settled; section 12, stage 2). An operator commits to copies by posting their
///         entries. A later block's random value draws the copies to open. The operator posts
///         their seeds, publishes the kept copies' encrypted tables on Celestia, three blobs a
///         copy, and reports where each blob landed and the commitment that names it. Anyone may
///         then prove a fault, and once the time for that has passed the kept copies become the
///         operator's stock, which the operators' register keeps. Only an operator whose Bitcoin key
///         is registered can commit, since a copy's reveal scripts end in that key and a rebuild of
///         the copy needs it.
/// @dev A commit stores only the root over its entries, the root over its posted seeds and the
///      hash of its report. A dispute brings back the entry and the posted data with
///      their proofs, so the operator never has to answer one.
///
///      Each posting call logs the bytes it hashed in its event, which is where checkers read
///      them. The transaction's input would not always hold them: a call that comes through
///      another contract leaves its data only in the execution, and getting it back means
///      replaying the transaction, which an ordinary full node can do only for recent blocks.
///
///      A report is checked when it is posted: every place names a block whose data root the
///      light client already holds, and a share where Celestia's rules could start a blob of its
///      size. A blob Celestia placed otherwise cannot be reported, and its commit lapses at no
///      cost, so an honest operator never loses its bond to a place this contract would judge
///      wrongly. A report cannot be taken back: a cheating operator would take back a false one
///      as soon as it saw a challenge coming. The report names each blob by its commitment as
///      well, since an entry holds only the hash of its copy's three, and a challenger who never
///      saw a blob could not otherwise know what its place must hold.
///
///      An operator posts its commits' seeds in the order it made the commits. A commit can
///      therefore clear only once every earlier one has shown its opened copies, with a whole
///      dispute window after it in which a fault in them voids this commit too. Without that
///      order an operator could hold back the seeds of the commits whose bad copies were drawn
///      until the others had cleared, all behind one bond.
///
///      A fault forfeits the operator's circuit bond and voids every commit of its that has not
///      cleared, and no commit made before it can be disputed from then on. A fault is a
///      mismatch, a seed that does not match its entry, or a report that does not give the blobs
///      the entry commits to, because it names them by other commitments, or the data at a place
///      makes another commitment, or the place lies outside its block. A third of the bond goes
///      to the address the dispute names and the rest to the reserve, which burns what it holds
///      to make up for deposits proven stolen (SPEC.md section 8, settled). A seed missing at
///      the deadline, or a draw unrecorded by then, forfeits the bond wholly to the reserve. A
///      report missing at the deadline voids the commit at no cost. A commit voided that way
///      stays open to disputes, its places included, until its dispute window ends, and the
///      bond cannot be withdrawn until then.
contract CircuitCheck is ICircuitStock {
    using SafeERC20 for IERC20;

    // -------------------- Errors --------------------
    error CircuitCheck__BadSettings();
    error CircuitCheck__BondPosted(address operator);
    error CircuitCheck__NoBond(address operator);
    error CircuitCheck__CommitsInFlight(address operator);
    error CircuitCheck__NumberUsed(address operator, uint64 number);
    error CircuitCheck__BadEntries(uint256 length);
    error CircuitCheck__NotPending(address operator, uint64 number);
    error CircuitCheck__TooEarly();
    error CircuitCheck__TooLate();
    error CircuitCheck__DrawRecorded();
    error CircuitCheck__DrawNotRecorded();
    error CircuitCheck__BadHeader();
    error CircuitCheck__SeedsPosted();
    error CircuitCheck__BadSeeds(uint256 length);
    error CircuitCheck__Reported();
    error CircuitCheck__BadPlaces(uint256 length);
    error CircuitCheck__BadPlace(uint256 index);
    error CircuitCheck__NotKept(uint32 position);
    error CircuitCheck__NotOpened(uint32 position);
    error CircuitCheck__NotABlob(uint8 blob);
    error CircuitCheck__NotInCommit();
    error CircuitCheck__NotPosted();
    error CircuitCheck__NotTheDataRoot();
    error CircuitCheck__NoPayee();
    error CircuitCheck__NoFault();
    error CircuitCheck__NothingToSettle();
    error CircuitCheck__NoKey(address operator);
    error CircuitCheck__BondLocked(address operator, uint256 until);
    error CircuitCheck__VoidedByFault(address operator, uint64 number);
    error CircuitCheck__EarlierSeedsMissing(address operator, uint64 number);

    // -------------------- Events --------------------
    event BondPosted(address indexed operator, uint256 amount);
    event BondWithdrawn(address indexed operator, uint256 amount);
    event BondForfeited(address indexed operator, address indexed payee, uint256 toPayee, uint256 toReserve);
    /// @notice An operator committed to `copies` copies, whose entries are `entries`.
    event Committed(
        address indexed operator, uint64 indexed number, bytes32 root, uint256 copies, uint64 drawBlock, bytes entries
    );
    event DrawRecorded(address indexed operator, uint64 indexed number, bytes32 random);
    /// @notice An operator posted `seeds`: each opened copy's seed, in increasing order of position.
    event SeedsPosted(address indexed operator, uint64 indexed number, bytes32 seedsRoot, bytes seeds);
    /// @notice An operator reported `places`: where each blob of each kept copy was published, and
    ///         the commitment that names it.
    event PlacesReported(address indexed operator, uint64 indexed number, bytes places);
    event CommitCleared(address indexed operator, uint64 indexed number);
    event CommitVoided(address indexed operator, uint64 indexed number);
    event CommitFailed(address indexed operator, uint64 indexed number);

    // -------------------- Types --------------------
    enum Status {
        None,
        Pending,
        Cleared,
        Void,
        Failed
    }

    /// @param root The root over the copies' entries
    /// @param random The commit's draw: the hash of its draw block's random value, its operator and
    ///        its number
    /// @param seedsRoot The root over the posted seeds, in increasing order of position
    /// @param kept A bitmap over positions of the copies the draw keeps
    /// @param committedBlock The block of the commit
    /// @param drawBlock The block whose random value draws the copies to open
    /// @param seedsBlock The block the seeds were posted in, or zero
    /// @param reportBlock The block the places were reported in, or zero
    /// @param copies How many copies the commit holds
    /// @param reported Whether the places are reported
    /// @param drawn Whether the draw is recorded
    /// @param previous The number of the operator's commit before this one, plus one, or zero for
    ///        its first
    struct Commit {
        bytes32 root;
        bytes32 random;
        bytes32 seedsRoot;
        uint256[2] kept;
        uint64 committedBlock;
        uint64 drawBlock;
        uint64 seedsBlock;
        uint64 reportBlock;
        uint16 copies;
        bool reported;
        bool drawn;
        Status status;
        uint128 previous;
    }

    /// @notice An opened copy as a dispute brings it back.
    /// @param position The copy's position in its commit
    /// @param entry The copy's entry
    /// @param entryProof The entry's proof against the commit's root
    /// @param seed The copy's posted seed
    /// @param seedProof The seed's proof against the posted seeds' root
    struct OpenedCopy {
        uint32 position;
        bytes entry;
        bytes32[] entryProof;
        bytes32 seed;
        bytes32[] seedProof;
    }

    /// @notice A challenge of the place of one of a kept copy's blobs.
    /// @param position The kept copy's position in its commit
    /// @param blob Which of the copy's blobs, from zero
    /// @param entry The copy's entry
    /// @param entryProof The entry's proof against the commit's root
    /// @param places The commit's report, as posted
    /// @param nonce The nonce of the light client's range that holds the place's block
    /// @param dataRoot The data root of the place's block
    /// @param tupleProof The path of the block's height and data root to the range's root
    /// @param proof What the block holds at the place, with its paths to the data root
    struct PlaceChallenge {
        uint32 position;
        uint8 blob;
        bytes entry;
        bytes32[] entryProof;
        bytes places;
        uint256 nonce;
        bytes32 dataRoot;
        BinaryMerkleProof tupleProof;
        CelestiaLib.PlaceProof proof;
    }

    /// @notice The contract's settings, fixed at deployment.
    /// @param bondToken The token bonds are held in
    /// @param circuitBond The circuit bond, in the token's units
    /// @param maxInFlight The most commits of one operator that have not cleared
    /// @param copiesPerKept The copies committed for each one kept, at least two
    /// @param drawDelay Blocks from a commit to the block that draws it
    /// @param seedWindow Blocks from the draw's block to the seed deadline, at most the 8,191 for
    ///        which a block's hash can be read
    /// @param disputeWindow Blocks after the last posting during which a fault can be proven
    /// @param reserve Where a forfeited bond goes when no challenger is paid, and the part of one
    ///        that does not pay the challenger
    /// @param judge What a copy's rebuild gives
    /// @param lightClient The light client that holds Celestia's data roots
    /// @param tablesBytes The length of a circuit's encrypted tables, which the circuit code fixes.
    ///        Cut into `BLOBS` pieces, the last of which must hold a byte.
    /// @param register The register of operators, where an operator's Bitcoin key is read and which
    ///        is handed every commit that clears
    struct Settings {
        IERC20 bondToken;
        uint256 circuitBond;
        uint256 maxInFlight;
        uint256 copiesPerKept;
        uint64 drawDelay;
        uint64 seedWindow;
        uint64 disputeWindow;
        address reserve;
        IMismatchJudge judge;
        ICelestiaRoots lightClient;
        uint256 tablesBytes;
        IOperatorRegister register;
    }

    // -------------------- Constants --------------------
    /// @notice An entry: seven hashes (SPEC.md section 8, settled).
    uint256 public constant ENTRY_BYTES = 224;
    /// @notice An opened copy's posted data: its seed.
    uint256 public constant SEED_BYTES = 32;
    /// @notice The blobs a copy's encrypted tables are cut into. A Celestia transaction holds at
    ///         most 8 MiB (CIP-38), and a circuit's tables take three.
    uint256 public constant BLOBS = 3;
    /// @notice A blob as a report gives it: the height of its Celestia block in eight bytes and the
    ///         index of its first share in that block's original square in four, most significant
    ///         first, then Celestia's commitment to the blob.
    uint256 public constant PLACE_BYTES = 44;
    /// @notice The most copies one commit holds. The kept bitmap covers them.
    uint256 public constant MAX_COPIES = 512;
    /// @notice The first word of a circuit ID's preimage.
    bytes32 public constant ID_TAG = "azad-btc circuit id";
    /// @notice The address a dispute names is paid one part in this many of the forfeited bond, and
    ///         the reserve takes the rest. An operator whose bad copy is drawn can prove the fault
    ///         itself and name an address of its own, so this part is what it takes back: the
    ///         smaller it is, the more a caught cheat loses and the less an honest challenger
    ///         earns (SPEC.md section 8, settled).
    uint256 public constant PAYEE_DIVISOR = 3;

    // -------------------- Immutables --------------------
    IERC20 public immutable BOND_TOKEN;
    /// @notice The circuit bond each operator posts.
    uint256 public immutable CIRCUIT_BOND;
    /// @notice The most commits of one operator that have not cleared.
    uint256 public immutable MAX_IN_FLIGHT;
    /// @notice The copies committed for each one kept: the draw keeps this share, rounded down.
    uint256 public immutable COPIES_PER_KEPT;
    /// @notice Blocks from a commit to the block whose random value draws it.
    uint64 public immutable DRAW_DELAY;
    /// @notice Blocks from the draw's block to the deadline for the seeds, the report and the
    ///         draw's own record.
    uint64 public immutable SEED_WINDOW;
    /// @notice Blocks after the seeds or the report, whichever came later, during which a fault
    ///         can be proven.
    uint64 public immutable DISPUTE_WINDOW;
    /// @notice Where a forfeited bond goes when no challenger is paid, and the part of one that does
    ///         not pay the challenger.
    address public immutable RESERVE;
    IMismatchJudge public immutable JUDGE;
    /// @notice The light client that holds Celestia's data roots. Places are checked against it
    ///         and nothing else.
    ICelestiaRoots public immutable LIGHT_CLIENT;
    /// @notice The length of a circuit's encrypted tables.
    uint256 public immutable TABLES_BYTES;
    /// @notice The register of operators. It holds each operator's Bitcoin key, without which it
    ///         cannot commit, and is handed every commit that clears.
    IOperatorRegister public immutable REGISTER;

    // -------------------- State --------------------
    mapping(address operator => uint256) public bondOf;
    /// @notice An operator's commits that are pending.
    mapping(address operator => uint256) public inFlight;
    /// @notice The block of an operator's last fault. Commits made before it that had not cleared
    ///         are void, and none made before it can be disputed.
    mapping(address operator => uint64) public lastFault;
    /// @notice The last block in which a fault can still be proven on a commit of the operator's
    ///         that was voided for a missing report. Its bond cannot be withdrawn before the block
    ///         after it.
    mapping(address operator => uint64) public bondLockedUntil;
    mapping(address operator => mapping(uint64 number => Commit)) internal _commits;
    /// @dev The number of an operator's latest commit, plus one, or zero while it has made none.
    mapping(address operator => uint128) internal _lastCommit;
    /// @notice The keccak256 of a commit's reported places.
    mapping(address operator => mapping(uint64 number => bytes32)) public placesHash;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        // The draw's block hash has to stay readable until the seed deadline, since a draw can be
        // recorded up to it (SPEC.md section 8, settled).
        if (
            address(s.bondToken) == address(0) || s.circuitBond == 0 || s.maxInFlight == 0 || s.copiesPerKept < 2
                || s.drawDelay == 0 || s.seedWindow == 0 || s.seedWindow > BlockHeaderLib.HISTORY_BLOCKS
                || s.disputeWindow == 0 || s.reserve == address(0) || address(s.judge) == address(0)
                || address(s.lightClient) == address(0) || address(s.register) == address(0)
                || (BLOBS - 1) * Math.ceilDiv(s.tablesBytes, BLOBS) >= s.tablesBytes
        ) revert CircuitCheck__BadSettings();
        BOND_TOKEN = s.bondToken;
        CIRCUIT_BOND = s.circuitBond;
        MAX_IN_FLIGHT = s.maxInFlight;
        COPIES_PER_KEPT = s.copiesPerKept;
        DRAW_DELAY = s.drawDelay;
        SEED_WINDOW = s.seedWindow;
        DISPUTE_WINDOW = s.disputeWindow;
        RESERVE = s.reserve;
        JUDGE = s.judge;
        LIGHT_CLIENT = s.lightClient;
        TABLES_BYTES = s.tablesBytes;
        REGISTER = s.register;
    }

    // -------------------- Bonds --------------------

    /// @notice Posts the caller's circuit bond, which backs its commits.
    function postBond() external {
        if (bondOf[msg.sender] != 0) revert CircuitCheck__BondPosted(msg.sender);
        bondOf[msg.sender] = CIRCUIT_BOND;
        BOND_TOKEN.safeTransferFrom(msg.sender, address(this), CIRCUIT_BOND);
        emit BondPosted(msg.sender, CIRCUIT_BOND);
    }

    /// @notice Returns the caller's circuit bond. No commit of its may be pending, and no commit
    ///         of its voided for a missing report may still be open to disputes.
    function withdrawBond() external {
        uint256 amount = bondOf[msg.sender];
        if (amount == 0) revert CircuitCheck__NoBond(msg.sender);
        if (inFlight[msg.sender] != 0) revert CircuitCheck__CommitsInFlight(msg.sender);
        uint256 until = bondLockedUntil[msg.sender];
        if (block.number <= until) revert CircuitCheck__BondLocked(msg.sender, until);
        bondOf[msg.sender] = 0;
        BOND_TOKEN.safeTransfer(msg.sender, amount);
        emit BondWithdrawn(msg.sender, amount);
    }

    // -------------------- The check --------------------

    /// @notice Commits the caller to the copies whose entries are `entries`. The caller's Bitcoin
    ///         key must be registered.
    /// @param number A number the caller has not used for a commit before
    /// @param entries The copies' entries, back to back, in the order of their positions
    function commit(uint64 number, bytes calldata entries) external {
        if (bondOf[msg.sender] == 0) revert CircuitCheck__NoBond(msg.sender);
        if (REGISTER.keyOf(msg.sender) == bytes32(0)) revert CircuitCheck__NoKey(msg.sender);
        if (inFlight[msg.sender] >= MAX_IN_FLIGHT) revert CircuitCheck__CommitsInFlight(msg.sender);
        Commit storage c = _commits[msg.sender][number];
        if (c.status != Status.None) revert CircuitCheck__NumberUsed(msg.sender, number);
        uint256 copies = entries.length / ENTRY_BYTES;
        if (entries.length % ENTRY_BYTES != 0 || copies < COPIES_PER_KEPT || copies > MAX_COPIES) {
            revert CircuitCheck__BadEntries(entries.length);
        }
        c.root = MerkleLib.root(entries, ENTRY_BYTES);
        c.committedBlock = uint64(block.number);
        c.drawBlock = uint64(block.number) + DRAW_DELAY;
        // Copies are at most MAX_COPIES, so they fit 16 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        c.copies = uint16(copies);
        c.status = Status.Pending;
        c.previous = _lastCommit[msg.sender];
        _lastCommit[msg.sender] = uint128(number) + 1;
        inFlight[msg.sender]++;
        emit Committed(msg.sender, number, c.root, copies, c.drawBlock, entries);
    }

    /// @notice Records the draw of a commit from its draw block's header. Anyone may.
    /// @dev The draw hashes the block's random value with the operator and the commit's number, so
    ///      commits made in one block keep positions independently of each other.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param header The draw block's header, RLP-encoded
    function recordDraw(address operator, uint64 number, bytes calldata header) external {
        Commit storage c = _pending(operator, number);
        if (c.drawn) revert CircuitCheck__DrawRecorded();
        if (block.number <= c.drawBlock) revert CircuitCheck__TooEarly();
        if (block.number > _deadline(c)) revert CircuitCheck__TooLate();
        (uint256 headerNumber, bytes32 random) = BlockHeaderLib.numberAndRandom(header);
        bytes32 expected = BlockHeaderLib.blockHash(c.drawBlock);
        if (headerNumber != c.drawBlock || expected == bytes32(0) || keccak256(header) != expected) {
            revert CircuitCheck__BadHeader();
        }
        bytes32 drawn = keccak256(abi.encode(random, operator, number));
        c.random = drawn;
        c.kept = keptBitmap(drawn, c.copies, c.copies / COPIES_PER_KEPT);
        c.drawn = true;
        emit DrawRecorded(operator, number, drawn);
    }

    /// @notice Posts the seeds of a commit's opened copies. The seeds of every earlier commit of
    ///         the caller's that is still pending must be posted first.
    /// @dev Only the commit just before this one is checked: it could not post its seeds before the
    ///      ones ahead of it either. One that settled holds nothing back. If it settled for missing
    ///      seeds, that fault voided this commit as well, unless this one was made after it.
    /// @param number The commit's number
    /// @param seeds Each opened copy's seed, `SEED_BYTES` each, in increasing order of position
    function postSeeds(uint64 number, bytes calldata seeds) external {
        Commit storage c = _pending(msg.sender, number);
        if (!c.drawn) revert CircuitCheck__DrawNotRecorded();
        if (c.seedsBlock != 0) revert CircuitCheck__SeedsPosted();
        if (block.number > _deadline(c)) revert CircuitCheck__TooLate();
        if (c.previous != 0) {
            // It was stored as a 64-bit number plus one.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 before = uint64(c.previous - 1);
            Commit storage p = _commits[msg.sender][before];
            if (p.status == Status.Pending && p.seedsBlock == 0 && !_voidedByFault(msg.sender, p)) {
                revert CircuitCheck__EarlierSeedsMissing(msg.sender, before);
            }
        }
        if (seeds.length != _opened(c) * SEED_BYTES) revert CircuitCheck__BadSeeds(seeds.length);
        c.seedsRoot = MerkleLib.root(seeds, SEED_BYTES);
        c.seedsBlock = uint64(block.number);
        emit SeedsPosted(msg.sender, number, c.seedsRoot, seeds);
    }

    /// @notice Reports where a commit's kept copies were published on Celestia, and the commitments
    ///         that name their blobs (SPEC.md section 8, settled). Each place must name a block
    ///         whose data root the light client holds, and a share at a multiple of its blob's
    ///         subtree width, where Celestia's rules start a blob of that size.
    /// @param number The commit's number
    /// @param places Each blob of each kept copy, `PLACE_BYTES` each: the kept copies in increasing
    ///        order of position, and each copy's blobs in order
    function reportPlaces(uint64 number, bytes calldata places) external {
        Commit storage c = _pending(msg.sender, number);
        if (!c.drawn) revert CircuitCheck__DrawNotRecorded();
        if (c.reported) revert CircuitCheck__Reported();
        if (block.number > _deadline(c)) revert CircuitCheck__TooLate();
        if (places.length != _kept(c) * BLOBS * PLACE_BYTES) revert CircuitCheck__BadPlaces(places.length);
        _checkPlaces(places);
        placesHash[msg.sender][number] = keccak256(places);
        c.reported = true;
        c.reportBlock = uint64(block.number);
        emit PlacesReported(msg.sender, number, places);
    }

    /// @notice Settles a commit whose seed deadline has passed without everything posted. Anyone
    ///         may. A missing seed or an unrecorded draw forfeits the bond wholly to the reserve; a
    ///         missing report voids the commit at no cost, and keeps the bond until the commit's
    ///         dispute window ends.
    /// @param operator The committing operator
    /// @param number The commit's number
    function settleDeadline(address operator, uint64 number) external {
        Commit storage c = _pending(operator, number);
        if (_voidedByFault(operator, c)) return _settle(operator, number, c, Status.Void);
        if (block.number <= _deadline(c)) revert CircuitCheck__TooEarly();
        if (!c.drawn || c.seedsBlock == 0) {
            _forfeit(operator, address(0));
            _settle(operator, number, c, Status.Failed);
        } else if (!c.reported) {
            // The opened copies' seeds are posted, and a fault in them can still be proven.
            uint64 end = uint64(_disputeEnd(c));
            if (end > bondLockedUntil[operator]) bondLockedUntil[operator] = end;
            _settle(operator, number, c, Status.Void);
        } else {
            revert CircuitCheck__NothingToSettle();
        }
    }

    /// @notice Clears a commit once every fault could have been proven: its kept copies join the
    ///         operator's stock, at its end. Anyone may. A commit made before the operator's last
    ///         fault is voided instead.
    /// @param operator The committing operator
    /// @param number The commit's number
    function clear(address operator, uint64 number) external {
        Commit storage c = _pending(operator, number);
        if (_voidedByFault(operator, c)) return _settle(operator, number, c, Status.Void);
        if (c.seedsBlock == 0 || !c.reported) revert CircuitCheck__NotPosted();
        if (block.number <= _disputeEnd(c)) revert CircuitCheck__TooEarly();
        _settle(operator, number, c, Status.Cleared);
        REGISTER.addCommit(operator, number, _kept(c), c.drawBlock);
    }

    // -------------------- Disputes --------------------

    /// @notice Proves that an opened copy's posted seed is not the one its entry commits to.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param copy The opened copy, with its proofs
    /// @param payee Who is paid the challenger's part of the forfeited bond
    function disputeSeed(address operator, uint64 number, OpenedCopy calldata copy, address payee) external {
        Commit storage c = _disputable(operator, number, payee);
        _checkOpened(c, copy);
        if (sha256(abi.encodePacked(copy.seed)) == bytes32(copy.entry[0:32])) revert CircuitCheck__NoFault();
        _fault(operator, number, c, payee);
    }

    /// @notice Proves, with the judge, that an opened copy's rebuild from its posted seed does not
    ///         give what its entry holds.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param copy The opened copy, with its proofs
    /// @param proof The proof of the rebuild, for the judge
    /// @param payee Who is paid the challenger's part of the forfeited bond
    function proveMismatch(
        address operator,
        uint64 number,
        OpenedCopy calldata copy,
        bytes calldata proof,
        address payee
    ) external {
        Commit storage c = _disputable(operator, number, payee);
        _checkOpened(c, copy);
        IMismatchJudge.Rebuilt memory r =
            JUDGE.rebuilt(circuitId(operator, number, copy.position), operator, copy.seed, proof);
        if (_agrees(r, copy.entry)) revert CircuitCheck__NoFault();
        _fault(operator, number, c, payee);
    }

    /// @notice Proves that a report is false for a kept copy: the commitments it names the copy's
    ///         blobs by are not the ones the copy's entry holds the hash of, or one blob's place
    ///         holds subtrees that make another commitment, or that place lies outside its block's
    ///         original square. Each forfeits the bond (SPEC.md section 8, settled).
    /// @dev The report names every blob by its commitment, so a challenger knows what a place must
    ///      hold even when the blob was never published. Once those commitments match the entry,
    ///      the light client says which data root the place's block has, Celestia's Merkle trees
    ///      tie the place's subtree roots to it, and the commitment they make is compared with the
    ///      report's. A place's block is one the light client already held when the place was
    ///      reported, so the challenge can always be made. Commitments that do not match the entry
    ///      need no paths: the challenge's light client and block fields are then not read.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param challenge The blob, the copy's entry, the report, and the block's paths
    /// @param payee Who is paid the challenger's part of the forfeited bond
    function challengePlace(address operator, uint64 number, PlaceChallenge calldata challenge, address payee)
        external
    {
        Commit storage c = _disputable(operator, number, payee);
        if (!_isKept(c, challenge.position)) revert CircuitCheck__NotKept(challenge.position);
        if (challenge.blob >= BLOBS) revert CircuitCheck__NotABlob(challenge.blob);
        if (!c.reported || placesHash[operator][number] != keccak256(challenge.places)) {
            revert CircuitCheck__NotPosted();
        }
        _checkEntry(c, challenge.position, challenge.entry, challenge.entryProof);
        uint256 first = _keptBefore(c, challenge.position) * BLOBS;
        if (_commitmentsHash(challenge.places, first) == bytes32(challenge.entry[64:96])) {
            (uint64 height, uint32 start) = _place(challenge.places, first + challenge.blob);
            if (!LIGHT_CLIENT.verifyAttestation(
                    challenge.nonce, DataRootTuple({height: height, dataRoot: challenge.dataRoot}), challenge.tupleProof
                )) revert CircuitCheck__NotTheDataRoot();
            (bool inside, bytes32 found) =
                CelestiaLib.commitmentAt(challenge.dataRoot, challenge.proof, start, _blobShares(challenge.blob));
            if (inside && found == _commitment(challenge.places, first + challenge.blob)) {
                revert CircuitCheck__NoFault();
            }
        }
        _fault(operator, number, c, payee);
    }

    // -------------------- Views --------------------

    /// @notice A commit as stored.
    /// @param operator The committing operator
    /// @param number The commit's number
    function commitOf(address operator, uint64 number) external view returns (Commit memory) {
        return _commits[operator][number];
    }

    /// @inheritdoc ICircuitStock
    function stockOf(address operator, uint64 number) external view returns (Stock memory) {
        Commit storage c = _commits[operator][number];
        return Stock({root: c.root, kept: c.kept, copies: c.copies});
    }

    /// @notice Whether the draw keeps the copy at `position` of a commit.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param position The copy's position
    function isKept(address operator, uint64 number, uint32 position) external view returns (bool) {
        return _isKept(_commits[operator][number], position);
    }

    /// @notice The circuit ID of the copy at `position` of an operator's commit `number` (SPEC.md
    ///         section 8, settled): the SHA-256 of Solidity's standard encoding of the tag, the
    ///         chain's ID, this contract's address, the operator, the number and the position.
    /// @param operator The committing operator
    /// @param number The commit's number
    /// @param position The copy's position
    function circuitId(address operator, uint64 number, uint32 position) public view returns (bytes32) {
        return sha256(abi.encode(ID_TAG, block.chainid, address(this), operator, number, position));
    }

    /// @notice The copies a draw keeps, as a bitmap over positions. The copies are shuffled
    ///         (Fisher-Yates, from the last position down, swapping position i with position
    ///         `keccak256(abi.encode(random, i)) mod (i + 1)`) and the first `kept` are kept.
    /// @param random The draw's random value
    /// @param copies The commit's copies, at most `MAX_COPIES`
    /// @param kept How many to keep
    function keptBitmap(bytes32 random, uint256 copies, uint256 kept) public pure returns (uint256[2] memory bits) {
        uint256[] memory order = new uint256[](copies);
        for (uint256 i = 0; i < copies; i++) {
            order[i] = i;
        }
        for (uint256 i = copies - 1; i > 0; i--) {
            uint256 j = uint256(keccak256(abi.encode(random, i))) % (i + 1);
            (order[i], order[j]) = (order[j], order[i]);
        }
        for (uint256 k = 0; k < kept; k++) {
            bits[order[k] >> 8] |= uint256(1) << (order[k] & 255);
        }
    }

    // -------------------- Internal --------------------

    function _pending(address operator, uint64 number) internal view returns (Commit storage c) {
        c = _commits[operator][number];
        if (c.status != Status.Pending) revert CircuitCheck__NotPending(operator, number);
    }

    /// @dev A commit open to disputes: pending or void, with its seeds posted, made after the
    ///      operator's last fault, and the dispute window not over. A commit voided for a missing
    ///      report can still be proven to have bad opened copies and places. A commit made before a
    ///      fault was voided by it and is never disputed: the fault already took the bond that
    ///      backed it.
    function _disputable(address operator, uint64 number, address payee) internal view returns (Commit storage c) {
        if (payee == address(0)) revert CircuitCheck__NoPayee();
        c = _commits[operator][number];
        if (c.status != Status.Pending && c.status != Status.Void) revert CircuitCheck__NotPending(operator, number);
        if (_voidedByFault(operator, c)) revert CircuitCheck__VoidedByFault(operator, number);
        if (c.seedsBlock == 0) revert CircuitCheck__NotPosted();
        if (block.number > _disputeEnd(c)) revert CircuitCheck__TooLate();
    }

    /// @dev Checks that the copy was opened, that its entry is in the commit, and that its seed is
    ///      the one posted for its position.
    function _checkOpened(Commit storage c, OpenedCopy calldata copy) internal view {
        if (copy.position >= c.copies || _isKept(c, copy.position)) revert CircuitCheck__NotOpened(copy.position);
        _checkEntry(c, copy.position, copy.entry, copy.entryProof);
        if (!MerkleLib.verify(
                c.seedsRoot,
                abi.encodePacked(copy.seed),
                copy.position - _keptBefore(c, copy.position),
                _opened(c),
                copy.seedProof
            )) revert CircuitCheck__NotInCommit();
    }

    function _checkEntry(Commit storage c, uint32 position, bytes calldata entry, bytes32[] calldata entryProof)
        internal
        view
    {
        if (entry.length != ENTRY_BYTES || !MerkleLib.verify(c.root, entry, position, c.copies, entryProof)) {
            revert CircuitCheck__NotInCommit();
        }
    }

    /// @dev Checks every place of a report: its block's data root is one the light client holds,
    ///      and its first share is a multiple of its blob's subtree width. The commitments are
    ///      checked only by a challenge, since checking them here would take every kept copy's
    ///      entry and its path to the commit's root.
    function _checkPlaces(bytes calldata places) internal view {
        uint256 first = LIGHT_CLIENT.firstBlock();
        uint256 latest = LIGHT_CLIENT.latestBlock();
        uint256[BLOBS] memory widths;
        for (uint256 b = 0; b < BLOBS; b++) {
            widths[b] = CelestiaLib.subtreeWidth(_blobShares(b));
        }
        for (uint256 i = 0; i < places.length / PLACE_BYTES; i++) {
            (uint64 height, uint32 start) = _place(places, i);
            if (height < first || height >= latest || start % widths[i % BLOBS] != 0) revert CircuitCheck__BadPlace(i);
        }
    }

    /// @dev The place of the blob at `index` of a report: its block's height and its first
    ///      share's index.
    function _place(bytes calldata places, uint256 index) internal pure returns (uint64 height, uint32 start) {
        uint256 at = index * PLACE_BYTES;
        height = uint64(bytes8(places[at:at + 8]));
        start = uint32(bytes4(places[at + 8:at + 12]));
    }

    /// @dev The commitment a report names the blob at `index` by.
    function _commitment(bytes calldata places, uint256 index) internal pure returns (bytes32) {
        uint256 at = index * PLACE_BYTES;
        return bytes32(places[at + 12:at + PLACE_BYTES]);
    }

    /// @dev The SHA-256 of the commitments a report names one copy's blobs by, from the blob at
    ///      `first` on. A true report gives the hash the copy's entry holds.
    function _commitmentsHash(bytes calldata places, uint256 first) internal pure returns (bytes32) {
        bytes32[BLOBS] memory commitments;
        for (uint256 b = 0; b < BLOBS; b++) {
            commitments[b] = _commitment(places, first + b);
        }
        return sha256(abi.encodePacked(commitments));
    }

    /// @dev The shares blob `blob` of a copy's tables takes. The tables are cut into pieces of
    ///      their length over `BLOBS`, rounded up, and the last piece takes what is left.
    function _blobShares(uint256 blob) internal view returns (uint256) {
        uint256 piece = Math.ceilDiv(TABLES_BYTES, BLOBS);
        return CelestiaLib.shareCount(blob == BLOBS - 1 ? TABLES_BYTES - (BLOBS - 1) * piece : piece);
    }

    /// @dev Whether a rebuild gives the hashes the copy's entry holds besides its seed's.
    function _agrees(IMismatchJudge.Rebuilt memory r, bytes calldata entry) internal pure returns (bool) {
        return r.tables == bytes32(entry[32:64]) && r.commitments == bytes32(entry[64:96])
            && r.proofInputs[0] == bytes32(entry[96:128]) && r.proofInputs[1] == bytes32(entry[128:160])
            && r.proofInputs[2] == bytes32(entry[160:192]) && r.cancel == bytes32(entry[192:224]);
    }

    /// @dev Forfeits the bond for a fault someone proved and fails the commit.
    function _fault(address operator, uint64 number, Commit storage c, address payee) internal {
        _forfeit(operator, payee);
        // A commit voided for a missing report stays void: it was no longer in flight.
        if (c.status == Status.Pending) _settle(operator, number, c, Status.Failed);
    }

    /// @dev Takes the operator's bond: one part in `PAYEE_DIVISOR` to `payee` and the rest to the
    ///      reserve, or all of it to the reserve when nobody is to be paid. Every commit of the
    ///      operator that has not cleared is void from now on, and none of them can be disputed, so
    ///      nothing keeps a bond posted later.
    function _forfeit(address operator, address payee) internal {
        lastFault[operator] = uint64(block.number);
        delete bondLockedUntil[operator];
        uint256 amount = bondOf[operator];
        bondOf[operator] = 0;
        uint256 toPayee = payee == address(0) ? 0 : amount / PAYEE_DIVISOR;
        if (toPayee != 0) BOND_TOKEN.safeTransfer(payee, toPayee);
        if (amount - toPayee != 0) BOND_TOKEN.safeTransfer(RESERVE, amount - toPayee);
        emit BondForfeited(operator, payee, toPayee, amount - toPayee);
    }

    function _settle(address operator, uint64 number, Commit storage c, Status status) internal {
        c.status = status;
        inFlight[operator]--;
        if (status == Status.Cleared) emit CommitCleared(operator, number);
        else if (status == Status.Void) emit CommitVoided(operator, number);
        else emit CommitFailed(operator, number);
    }

    function _voidedByFault(address operator, Commit storage c) internal view returns (bool) {
        return c.committedBlock <= lastFault[operator];
    }

    function _deadline(Commit storage c) internal view returns (uint256) {
        return uint256(c.drawBlock) + SEED_WINDOW;
    }

    /// @dev The last block in which a fault can be proven: the dispute window after the later of
    ///      the seeds and the report.
    function _disputeEnd(Commit storage c) internal view returns (uint256) {
        uint256 last = c.seedsBlock > c.reportBlock ? c.seedsBlock : c.reportBlock;
        return last + DISPUTE_WINDOW;
    }

    function _kept(Commit storage c) internal view returns (uint256) {
        return c.copies / COPIES_PER_KEPT;
    }

    function _opened(Commit storage c) internal view returns (uint256) {
        return c.copies - _kept(c);
    }

    function _isKept(Commit storage c, uint256 position) internal view returns (bool) {
        return position < c.copies && (c.kept[position >> 8] >> (position & 255)) & 1 == 1;
    }

    /// @dev The kept copies at positions below `position`. That is a kept copy's place among the
    ///      kept copies, and an opened copy's place among the opened ones is its position less it.
    function _keptBefore(Commit storage c, uint256 position) internal view returns (uint256 keptBefore) {
        for (uint256 word = 0; word <= position >> 8; word++) {
            uint256 bits = c.kept[word];
            if (word == position >> 8) bits &= (uint256(1) << (position & 255)) - 1;
            keptBefore += _popcount(bits);
        }
    }

    function _popcount(uint256 x) internal pure returns (uint256 count) {
        while (x != 0) {
            x &= x - 1;
            count++;
        }
    }
}
