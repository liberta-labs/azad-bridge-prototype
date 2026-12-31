// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IEpochController} from "./interfaces/IEpochController.sol";
import {IOperatorRegister} from "./interfaces/IOperatorRegister.sol";
import {ISelection} from "./interfaces/ISelection.sol";
import {BlockHeaderLib} from "./libraries/BlockHeaderLib.sol";
import {DifficultyLib} from "./libraries/DifficultyLib.sol";
import {DrawLib} from "./libraries/DrawLib.sol";
import {KeyListLib} from "./libraries/KeyListLib.sol";
import {PuzzleLib} from "./libraries/PuzzleLib.sol";
import {Secp256k1Lib} from "./libraries/Secp256k1Lib.sol";

/// @title Selection
/// @notice Mines each epoch's ranking of signers and its list of operator places, keeps the credit
///         they earn, draws each epoch's committee from the signers' credit, and picks operators for
///         a bridge's requests from the operators' (SPEC.md section 8, settled). Miners claim puzzle
///         solutions and then reveal them, each with a signing key, and the lowest hashes take the
///         places.
/// @dev Mining never stops. While one epoch is being signed, the next epoch's ranking is being
///      mined, so two epochs are live at once: `miningEpoch` and the one before it. Each epoch has
///      state of its own, in storage that an epoch long past has left.
///
///      The controller, which is the contract that runs the signing ceremony, decides when an epoch
///      ends. This contract asks it, through IEpochController, each time it needs to know whether
///      mining has closed. The cutoff is that end, or the minimum epoch time after mining opened
///      if that is later. The controller then calls `advance`, which finalizes the ranking and
///      opens mining for the epoch after it. Mining closes at the cutoff, and reveals end
///      REVEAL_WINDOW after that, by the clock and not when `advance` happens to be called, so no
///      caller chooses the instant a ranking is frozen.
///
///      A ranking must be full before it can be finalized. If it is still short at the cutoff,
///      mining stays open until it fills and then closes at the next tick after the cutoff.
///
///      The puzzle names a payout address, the address a solution is mined for, and not the miner
///      (SPEC.md section 8, settled). It has no say in a place of the ranking, whose miner signs for
///      it and takes its reward; an operator's solution has to be mined for the operator's own
///      address. A miner first claims a solution with its `PuzzleLib.claimHash`, which names the
///      miner and shows nothing of the solution. Each claim of an epoch gets the next number, from
///      one. In a later block the miner reveals the solution from the address the claim names,
///      naming the claim's number, and the solution is ranked. The earliest claim of a solution
///      holds its places: when a solution is revealed under an earlier claim than the one whose
///      entry holds it, that entry loses every place it holds. A miner that reveals once its claim
///      is in a block shows the solution only then, so any copier's claim is later than its own, and
///      a copy never keeps a place. One call claims, or reveals, as many solutions as its sender has.
///
///      Claims are taken while mining is open, and reveals until REVEAL_WINDOW after it closes, so
///      a solution claimed just before the close can still be shown. The ranking is full when
///      mining closes, so a reveal in the window can only push a worse solution out.
///
///      An epoch's seed is made from the hash of its seed block, which is the block its mining
///      opened in: the block of `start` for the first epoch, and after that the block of the
///      `advance` that finalized the ranking before it. That hash does not exist while the block
///      is being built, so nobody can mine before mining opens. The seed is fixed afterwards, by
///      the first claim or by anyone calling `fixSeed`. Miners need not wait for that: they read
///      the seed block's hash from the chain and compute the same seed themselves.
///
///      A contract reads the hashes of the most recent 256 blocks itself, and asks the chain's
///      block-hash history contract for those of the blocks before them that it still serves
///      (`BlockHeaderLib.blockHash`). If the seed has not been fixed while the seed block's hash
///      can be read either way, `moveSeedBlock` makes the current block the seed block, and work
///      done on the old seed no longer counts. Fixing the seed and moving its block read the hash
///      the same way, so no seed that can still be fixed can have its block moved. A claimed
///      solution keeps its seed, because the claim fixed it.
///
///      The operator list is mined with the same puzzle and the same hashes, by solutions mined
///      for the operator's own address. A miner that reveals as an operator stands for an
///      operator place as well, which takes a registered operator that can back a request when it
///      reveals: its solution competes for the
///      list if it is under the operators' target, and for the ranking too if it is under the
///      signers'. The operators'
///      target is never the stricter of the two, so a solution between the two takes an
///      operator place and no seat. No address but the one it was mined for can use such a
///      solution, so it needs no claim: its miner reveals it in one call while mining is open. The
///      list keeps the lowest such hashes, has no
///      standby places, and never holds mining open: it is taken as it stands when the ranking is
///      finalized. Its difficulty adjusts like the ranking's, from its own fill times. A list that
///      did not fill counts with the places it did fill over the whole time mining was open,
///      which eases the difficulty.
///
///      Credit. A ranking has RANKED_PLACES places, a setting apart from the seats and standbys,
///      and each place of a finalized ranking is a credit: its miner owns it. A credit counts in
///      the CREDIT_WINDOW draws after its ranking's, and in no other, and signs in each with a key
///      of its own (SPEC.md rule 9): the reveal registers the root of a list of keys, one for each
///      of those draws in order (KeyListLib), and a check-in shows the draw's key with its path to
///      the root. Nothing stores a key. `advance` finalizes a ranking and, in the same call, names
///      the seed block of the next epoch's draw SEED_DISTANCE blocks ahead, so a credit counts only
///      in draws whose seed nobody knew when the credit was earned. Once that block is past, anyone
///      stores the draw's seed from the block's header (`fixDrawSeed`).
///
///      The seed makes SIGNER_PICKS picks (SPEC.md section 8, settled), each a place of one of the
///      rankings whose credit counts in the draw, every place with the same chance. They are known
///      to everyone from then on. For CHECK_IN_WINDOW the owner of a picked credit can check in
///      (`checkIn`), with the credit's key for the draw. The first picks checked in for, in the order
///      of the picks, take the epoch's seats and then its standby places, and the next `advance`
///      hands the controller those places as the committee. Any pick may be checked in for during the
///      whole of that time: one that comes after as many others as there are places holds none, and
///      moves up when one before it leaves the draw. A pick on a cancelled credit is wasted, and so
///      is one on a credit that an earlier pick landed on, which counts once, at its first pick.
///
///      Whoever keeps the check-ins of others out fills the places with its own picks alone: with
///      fewer of those than the seats, the epoch has no committee.
///
///      No deposits are taken while the epoch is within the first CREDIT_WINDOW, when less than a
///      window of credit is live (SPEC.md section 8, settled). The draws of those epochs pick from
///      the rankings there are.
///
///      A cancelled credit counts in no later draw. A fault of the place it held in a ceremony
///      cancels it (SPEC.md section 8, settled), at the opening that follows the fault's proof. That
///      opening also takes the credit's pick out of the draw of the epoch it opens. Rewards its
///      places have earned stay payable.
///
///      Two picks of a draw may show one key (SPEC.md rule 9). The key then holds both their places,
///      and whoever showed it signs for each.
///
///      Each place of a finalized operator list is an operator credit, live for the same window and
///      apart from the signers' credit. It takes part in no draw of its own and its owner checks in
///      for nothing (SPEC.md section 8, settled): whoever opens a batch asks for picks of it
///      (`operatorPicks`), each a live operator credit with the same chance, and reads who mined it.
///      A place of the list therefore keeps its operator's position in the bridge's register.
///
///      A draw stays tied to the block first named for it. Its seed is the random value of that
///      block alone, and once nobody can prove that block's header any more the draw is void and
///      its epoch has no committee. Naming another block would let whoever keeps the header out
///      draw again.
///
///      What is stored for them:
///
///      - An entry is one word: a digest of its fields and its epoch, the number of its claim, and
///        a prefix that keeps the lists in order: which target its solution is under, and the bits
///        of its solution hash after the leading ones that target makes zero (`_word`, `_prefixOf`). The
///        fields themselves are only in the reveal's event. Whatever needs them later is handed the
///        entry by its caller and checks it against the word: a check-in here (`checkIn`), and the
///        ceremony through `checkKey`, for the key of a committee member.
///      - The words of a list's entries sit in a pool of as many words as the list has places, the
///        ranking's pool apart from the operator list's (`_words`). An entry that makes its list
///        longer takes the pool's next word, and any other takes the word of the entry it
///        displaces or pushes out. So an epoch's reveals are not counted, and no number of them
///        uses anything up. A solution on both lists has its word in each pool.
///      - Everything an epoch stores sits in one of RING_EPOCHS slots, which the epochs take in
///        turn: its settings and progress, the words of its entries, the order of its ranking and
///        operator list, and its draw. Writing over a word costs a fraction of filling a new one. An
///        epoch takes a slot over once every draw that counts the old credit is over and the last
///        committee drawn from it can be shown no more faults, and from then on nothing of the old
///        epoch can be read here (`Selection__Expired`). What an earlier epoch left in a slot is
///        never taken for a later one's: each epoch's counts start from zero, a digest covers the
///        epoch it was made in, so an entry of an earlier epoch never matches a later one's word,
///        each word of an operator list carries a tag that says which of the slot's epochs wrote it
///        (`_tagOf`), and a draw names the epoch it is for.
///      - A draw is two words: its seed, and a word with whose it is, its seed block, the time its
///        seed was stored, how many places it has, and a bit for each pick checked in for.
///      - A check-in sets its pick's bit and writes one word, the credit and its miner. The picks
///        have an order already, so the bits alone say which of them hold the places, and a place's
///        miner is read by its rank (`minerAt`), with no entry handed in.
///      - The word of an entry also marks whether the credit it earned is cancelled.
///      - A claim is one word in a list each epoch starts over at number one, so most claims of a
///        later epoch write over an earlier epoch's.
///
///      This contract holds nothing specific to a bridge version. It knows about puzzle solutions
///      and signing keys, and nothing about Bitcoin transactions, bonds or circuits. It asks
///      `OPERATOR_REGISTER` whether a miner that stands for an operator place can back a request,
///      and for its position there, and leaves it to whoever asks for picks whether the operator
///      can still serve by then.
contract Selection is ISelection {
    // -------------------- Types --------------------
    /// @dev The work and the time of each of the last POWER_WINDOW epochs, as two rings, with the
    ///      sum of each and the oldest one's place.
    struct History {
        uint256[] work;
        uint64[] time;
        uint256 workSum;
        uint256 timeSum;
        uint256 next;
    }

    /// @dev An epoch's draw as it is stored, in two words, of which `seed` is the second.
    /// @param epoch The epoch the draw is for. The slot of an epoch that has no draw holds the one of
    ///        an earlier epoch, or nothing
    /// @param seedBlock The block whose random value seeds the draw
    /// @param seededAt When the seed was stored; zero until then
    /// @param places How many places the draw has
    /// @param present The picks checked in for and not taken out again, a bit for each
    /// @param seed The draw's seed. An earlier draw's stays here until this one's is stored
    struct DrawRecord {
        uint40 epoch;
        uint40 seedBlock;
        uint40 seededAt;
        uint16 places;
        uint120 present;
        bytes32 seed;
    }

    /// @dev A solution of a reveal call, with what its puzzle hash comes to.
    /// @param solutionHash The puzzle hash
    /// @param prefix The bits of the puzzle hash an entry's word keeps
    /// @param forSigners Whether the puzzle hash is under the signers' target
    /// @param operator For a miner that stands for an operator place, its position in the register
    ///        plus one
    struct Reveal {
        uint256 nonce;
        address payout;
        bytes32 keyRoot;
        bytes32 solutionHash;
        uint256 prefix;
        uint32 claimNumber;
        bool forSigners;
        uint256 operator;
    }

    // -------------------- Constants --------------------
    /// @dev The most places one ranking or operator list can have.
    uint256 internal constant MAX_PLACES = 512;
    /// @dev The most picks a draw can make: `DrawRecord.present` has a bit for each.
    uint256 internal constant MAX_PICKS = 120;
    /// @dev What a rank or a place reads as for a solution that takes none.
    uint256 internal constant NOT_RANKED = type(uint256).max;
    /// @dev The fewest blocks after an opening a draw's seed block may be.
    uint16 internal constant MIN_SEED_DISTANCE = 2;
    /// @dev How many low bits of an entry's word hold its digest, and how many above them its claim
    ///      number. The rest holds its prefix (`_prefixOf`).
    uint256 internal constant DIGEST_BITS = 184;
    uint256 internal constant CLAIM_BITS = 32;
    uint256 internal constant DIGEST_MASK = (uint256(1) << DIGEST_BITS) - 1;
    /// @dev How many bits of its solution hash an entry's prefix holds. The one bit of the prefix
    ///      above them says which target the solution is under.
    uint256 internal constant HASH_BITS = 256 - DIGEST_BITS - CLAIM_BITS - 1;
    /// @dev The top bit of an entry's claim number, which no claim's number reaches: whether the
    ///      credit the entry earned is cancelled.
    uint256 internal constant CANCELLED = uint256(1) << (DIGEST_BITS + CLAIM_BITS - 1);
    uint256 internal constant MAX_CLAIMS = (uint256(1) << (CLAIM_BITS - 1)) - 1;
    /// @dev How many low bits of a claim's word hold the claim hash, and how many above them the
    ///      block it was made in. The rest holds its epoch.
    uint256 internal constant CLAIM_HASH_BITS = 168;
    uint256 internal constant CLAIM_BLOCK_BITS = 40;
    uint256 internal constant CLAIM_HASH_MASK = (uint256(1) << CLAIM_HASH_BITS) - 1;
    /// @dev How many places of an operator list one word holds, and how many bits each takes: 16 for
    ///      its entry's number in `_words`, and above them 32 for its operator's position in the
    ///      register plus one. The word's bits from TAG_SHIFT on are the tag of the epoch that wrote it.
    uint256 internal constant PLACES_PER_WORD = 5;
    uint256 internal constant PLACE_BITS = 48;
    uint256 internal constant TAG_SHIFT = 240;
    /// @dev How many low bits of a check-in's word hold the miner. The credit is above them.
    uint256 internal constant MINER_BITS = 160;

    // -------------------- Immutables --------------------
    address public immutable CONTROLLER;
    uint64 public immutable MIN_EPOCH_TIME;
    uint64 internal immutable FILL_GOAL;
    uint64 internal immutable LATE_FILL_TICK;
    /// @notice How long, in seconds, reveals are still taken after mining for an epoch closes.
    uint64 public immutable REVEAL_WINDOW;
    uint16 internal immutable POWER_WINDOW;
    uint16 internal immutable MAX_STEP_BPS;
    uint256 internal immutable INITIAL_DIFFICULTY;
    /// @notice The register a miner must be in to take an operator place. Zero for a deployment
    ///         with no operator list.
    IOperatorRegister public immutable OPERATOR_REGISTER;
    /// @notice The number of places on each epoch's mined operator list, each an operator credit.
    ///         Zero for no operator list.
    uint16 public immutable OPERATOR_PLACES;
    uint256 internal immutable INITIAL_OPERATOR_DIFFICULTY;
    /// @notice How many draws a ranking's credit counts in, from the draw after it.
    uint32 public immutable CREDIT_WINDOW;
    /// @notice How many blocks after an epoch's opening the seed block of the next draw is.
    uint16 public immutable SEED_DISTANCE;
    /// @notice How many picks each epoch's draw makes, each of them a place of one of the rankings of
    ///         the credit window.
    uint16 public immutable SIGNER_PICKS;
    /// @notice How long, in seconds, picks can be checked in for once a draw's seed is stored.
    uint64 public immutable CHECK_IN_WINDOW;
    /// @notice How many epochs the storage of epochs holds, at least the credit window and three:
    ///         the draws that count a ranking's credit, the ceremony of the last of them, and the
    ///         epoch after it, when that ceremony's posts can still be accused if it failed.
    uint32 public immutable RING_EPOCHS;
    /// @notice How many levels the tree over a list of keys has: enough for a key for each draw
    ///         of the credit window.
    uint256 internal immutable KEY_DEPTH;
    /// @notice How many places each epoch's ranking has, each of them a credit.
    uint16 public immutable RANKED_PLACES;

    // -------------------- State --------------------
    /// @notice The epoch whose ranking is being mined. Zero before `start`.
    uint64 public miningEpoch;
    /// @notice The number of claims the epoch being mined has taken, which is the number of the
    ///         latest one.
    uint32 public claimCount;

    /// @dev Each epoch's settings and progress, at the slot it has taken (`_slotOf`).
    mapping(uint256 slot => Epoch) internal _epochs;
    /// @dev The claims of the epoch being mined, by their number in it, as `_claimWord` packs them.
    ///      A word left by an earlier epoch carries that epoch.
    mapping(uint256 number => bytes32) internal _claimWords;
    /// @dev The words of the entries on an epoch's ranking and on its operator list, at the slot the
    ///      epoch has taken (`_slotOf`), each under a number. A ranking that holds n entries has
    ///      them under the numbers 0 to n - 1, and an operator list that holds n under MAX_PLACES to
    ///      MAX_PLACES + n - 1, so each list writes as many words as it has places and no more. An
    ///      entry that makes its list longer takes the next number, and any other takes the number
    ///      of the entry it displaces or pushes out. Where the operator list loses a place, the
    ///      entry with its highest number moves to the number that came free. `_order` and
    ///      `_operatorOrder` say which number holds which place, and a word under a number that
    ///      holds none is a stale one.
    mapping(uint256 slot => mapping(uint256 id => bytes32)) internal _words;
    /// @dev The numbers of the ranking's entries in `_words`, sorted by solution hash, lowest
    ///      first. Only the first `ranked` of an epoch's are its ranking.
    mapping(uint256 slot => uint16[MAX_PLACES]) internal _order;

    /// @dev The ranking's history the difficulty is set from. An epoch's work is difficulty *
    ///      places, the hashes its ranking takes to fill on average.
    History internal _history;

    mapping(uint256 slot => OperatorEpoch) internal _operatorEpochs;
    /// @dev The places of an epoch's operator list, sorted by solution hash, lowest first,
    ///      PLACES_PER_WORD to a word from its low bits, under the numbers `_listAt` gives. A list
    ///      that does not fill leaves places empty, whose word an earlier epoch may have written: the
    ///      word's tag tells.
    mapping(uint256 at => uint256) internal _operatorOrder;

    /// @dev The same history for the operator list. An epoch's work is its operators' difficulty
    ///      times the places its list filled, and its time is how long the list took to fill, or
    ///      how long mining was open when it did not.
    History internal _operatorHistory;

    /// @dev Each epoch's draw, at the slot it has taken.
    mapping(uint256 slot => DrawRecord) internal _draws;
    /// @dev What each check-in left, under the number `_checkInAt` gives its draw and its pick: the
    ///      credit, and its miner in the low MINER_BITS. A word whose pick has no bit in its draw's
    ///      `present` is an earlier draw's, or that of a pick taken out.
    mapping(uint256 at => uint256) internal _checkIns;

    // -------------------- Modifiers --------------------
    modifier onlyController() {
        _onlyController();
        _;
    }

    // -------------------- Constructor --------------------
    /// @param controller The only address allowed to start and advance epochs, and the contract
    ///        asked when an epoch ends
    /// @param params Timing, difficulty and credit settings, with the length of the rankings'
    ///        storage
    /// @param operatorParams The operator list's settings, all zero for a deployment with none
    constructor(address controller, Params memory params, OperatorParams memory operatorParams) {
        if (
            controller == address(0) || params.fillGoal == 0 || params.lateFillTick == 0 || params.revealWindow == 0
                || params.powerWindow == 0 || params.maxStepBps == 0 || params.maxStepBps >= DifficultyLib.BPS
                || params.initialDifficulty == 0 || params.initialDifficulty > DifficultyLib.MAX_DIFFICULTY
                || params.creditWindow == 0 || params.seedDistance < MIN_SEED_DISTANCE || params.signerPicks == 0
                || params.signerPicks > MAX_PICKS || params.checkInWindow == 0
                || uint256(params.ringEpochs) < uint256(params.creditWindow) + 3 || params.rankedPlaces == 0
                || params.rankedPlaces > MAX_PLACES
        ) revert Selection__InvalidParams();
        if (operatorParams.places == 0) {
            if (address(operatorParams.register) != address(0) || operatorParams.initialDifficulty != 0) {
                revert Selection__InvalidParams();
            }
        } else if (
            address(operatorParams.register) == address(0) || operatorParams.places > MAX_PLACES
                || operatorParams.initialDifficulty == 0 || operatorParams.initialDifficulty > params.initialDifficulty
        ) {
            revert Selection__InvalidParams();
        }
        CONTROLLER = controller;
        MIN_EPOCH_TIME = params.minEpochTime;
        FILL_GOAL = params.fillGoal;
        LATE_FILL_TICK = params.lateFillTick;
        REVEAL_WINDOW = params.revealWindow;
        POWER_WINDOW = params.powerWindow;
        MAX_STEP_BPS = params.maxStepBps;
        INITIAL_DIFFICULTY = params.initialDifficulty;
        OPERATOR_REGISTER = operatorParams.register;
        OPERATOR_PLACES = operatorParams.places;
        INITIAL_OPERATOR_DIFFICULTY = operatorParams.initialDifficulty;
        CREDIT_WINDOW = params.creditWindow;
        SEED_DISTANCE = params.seedDistance;
        SIGNER_PICKS = params.signerPicks;
        CHECK_IN_WINDOW = params.checkInWindow;
        RING_EPOCHS = params.ringEpochs;
        KEY_DEPTH = KeyListLib.depthOf(params.creditWindow);
        RANKED_PLACES = params.rankedPlaces;
    }

    // -------------------- Controller functions --------------------

    /// @notice Opens mining for the first epoch.
    /// @param seats The number of committee seats in the first epoch
    /// @param standbys The number of standby places in the first epoch
    function start(uint16 seats, uint16 standbys) external onlyController {
        if (miningEpoch != 0) revert Selection__AlreadyStarted();
        _placesOf(seats, standbys);
        _openMining(1, seats, standbys, INITIAL_DIFFICULTY, INITIAL_OPERATOR_DIFFICULTY);
    }

    /// @notice Finalizes the current mining epoch's ranking and opens mining for the next epoch,
    ///         and says which places sign for the epoch whose ranking it finalized.
    /// @dev Requires the end of the epoch being signed to be known, a full ranking, the reveal
    ///      window after mining closed to have ended, and the epoch's draw to be over. Opening the
    ///      next epoch gives it the slot of the epoch RING_EPOCHS before it, whose credit no draw
    ///      counts and no accusation names any more.
    /// @param seats The number of committee seats in the next epoch
    /// @param standbys The number of standby places in the next epoch
    /// @param faults The places of the epoch before this one whose signers the controller removed
    ///        for a fault, as a bitmap over its places
    /// @param lateFaults The same for the epoch before that one, some of whose faults the
    ///        controller may have been shown after the call that took them. One named again changes
    ///        nothing
    /// @return available The places of the epoch's draw that a credit holds, as a bitmap: the first
    ///         ones, as many as were checked in for. A cancelled credit holds none
    /// @return deposits Whether the epoch takes deposits: from the first epoch after the first
    ///         CREDIT_WINDOW
    function advance(uint16 seats, uint16 standbys, uint256 faults, uint256 lateFaults)
        external
        onlyController
        returns (uint256 available, bool deposits)
    {
        uint64 epoch = miningEpoch;
        if (epoch == 0) revert Selection__NotStarted();
        Epoch storage e = _epochs[_slotOf(epoch)];
        uint64 closesAt = _finalize(epoch, e);
        (available, deposits) = _signingPlaces(epoch, faults, lateFaults, _placesOf(seats, standbys));

        uint256 desired = DifficultyLib.desired(_history.workSum, _history.timeSum, RANKED_PLACES, FILL_GOAL);
        uint256 difficulty = DifficultyLib.next(e.difficulty, desired, MAX_STEP_BPS);
        _openMining(
            epoch + 1,
            seats,
            standbys,
            difficulty,
            _nextOperatorDifficulty(epoch, e.miningOpenedAt, closesAt, difficulty)
        );
    }

    // -------------------- Seed functions --------------------

    /// @notice Fixes the seed of the epoch being mined, from the hash of its seed block.
    /// @dev Anyone may call it, from the block after the seed block onwards. The first claim fixes
    ///      the seed too, so this is only needed to fix it before the seed block's hash goes out
    ///      of reach.
    function fixSeed() external {
        (uint64 epoch, Epoch storage e) = _unseededMiningEpoch();
        _fixSeed(epoch, e);
    }

    /// @notice Makes the current block the seed block of the epoch being mined, when the seed was
    ///         never fixed and the hash of the present seed block can no longer be read.
    /// @dev Anyone may call it. The epoch's opening time does not move, so the wait counts
    ///      towards the time its ranking took to fill. The hash is read as `_fixSeed` reads it, so
    ///      the block moves only when the seed cannot be fixed: were this reach the shorter one,
    ///      whoever acted first could choose between the old seed and a new one.
    function moveSeedBlock() external {
        (uint64 epoch, Epoch storage e) = _unseededMiningEpoch();
        uint64 seedBlock = e.seedBlock;
        if (block.number == seedBlock || BlockHeaderLib.blockHash(seedBlock) != 0) {
            revert Selection__SeedBlockInReach(seedBlock);
        }
        e.seedBlock = uint64(block.number);
        emit SeedBlockMoved(epoch, uint64(block.number));
    }

    /// @notice Stores the seed of the draw that picks the committee of the epoch being mined, from
    ///         its seed block's header, and opens the draw's check-ins for CHECK_IN_WINDOW.
    /// @dev Anyone may call it, once the seed block is past and while the chain can still prove its
    ///      hash. The header must hash to the block's hash, so nobody chooses the value. The seed
    ///      is the block's random value, the field Ethereum names prevRandao.
    /// @param header The seed block's header, RLP-encoded
    function fixDrawSeed(bytes calldata header) external {
        uint64 epoch = miningEpoch;
        DrawRecord storage d = _draws[_slotOf(epoch)];
        uint64 seedBlock = d.seedBlock;
        if (seedBlock == 0) revert Selection__NoDraw(epoch);
        if (d.seededAt != 0) revert Selection__SeedAlreadyFixed(epoch);
        if (block.number <= seedBlock) revert Selection__SeedNotReady(seedBlock);
        (uint256 number, bytes32 random) = BlockHeaderLib.numberAndRandom(header);
        bytes32 expected = BlockHeaderLib.blockHash(seedBlock);
        if (expected == 0) revert Selection__SeedBlockOutOfReach(seedBlock);
        if (number != seedBlock || keccak256(header) != expected) revert Selection__BadHeader();
        bytes32 seed = DrawLib.seed(random, epoch, address(this));
        d.seed = seed;
        // A timestamp fits 40 bits for 34,000 years.
        // forge-lint: disable-next-line(unsafe-typecast)
        d.seededAt = uint40(block.timestamp);
        emit DrawSeeded(epoch, seed);
    }

    // -------------------- Miner functions --------------------

    /// @notice Claims solutions for the epoch being mined without showing them. The event of each
    ///         gives its claim a number, which its reveal names.
    /// @dev A claim is the solution's `PuzzleLib.claimHash`. A claim cannot be checked before
    ///      its reveal, so anyone may post any hash, at the sender's own cost. A copy of a claim
    ///      names the same miner, so posting one helps nobody but that miner, who may reveal under
    ///      either number. The first claim of an epoch fixes its seed.
    /// @param epoch The epoch the solutions were mined for
    /// @param claimHashes The claim hash of each solution
    function claim(uint64 epoch, bytes32[] calldata claimHashes) external {
        _requireMining(epoch);
        Epoch storage e = _epochs[_slotOf(epoch)];
        if (_closedFor(e, 0)) revert Selection__MiningClosed(epoch);
        if (!e.seeded) _fixSeed(epoch, e);
        uint32 number = claimCount;
        if (number + claimHashes.length > MAX_CLAIMS) revert Selection__TooManyEntries();
        for (uint256 i = 0; i < claimHashes.length; i++) {
            _claimWords[++number] = _claimWord(epoch, claimHashes[i]);
            emit SolutionClaimed(epoch, claimHashes[i], number);
        }
        claimCount = number;
    }

    /// @notice Reveals the caller's solutions for the epoch being mined, each with the root of the
    ///         list of keys its credit signs with, and stands for an operator place with each of
    ///         them when `asOperator` is true.
    /// @dev The caller must be the miner each claim names, and each claim must be from an earlier
    ///      block. Where an entry from a later claim holds a solution, this one takes its rank,
    ///      and that entry also loses its operator place if it has one. A solution held by an
    ///      entry from the same or an earlier claim reverts the call, and so does one over the
    ///      target, or one under the signers' target with a root of zero. A solution that takes no
    ///      place, because the lists it competes for are full of better ones, is passed over without
    ///      an event, so one pushed out while the call waited takes none of the others with it. The
    ///      call reverts when none of its solutions takes a place.
    ///
    ///      A solution that stands for an operator place must be mined for the caller's own address
    ///      and be under the operators' target. It competes for the operator list, and for the
    ///      ranking too if it is under the signers' target. It cannot leave the ranking out: the
    ///      reveal shows the solution, so whoever claimed it next would take the place it left.
    ///      Where an entry from a later claim holds it, on either list, it takes the place there, and
    ///      that entry loses every place it holds. One that is not under the signers' target needs
    ///      no root of keys, and may come with no claim, as number zero, for as long as claims are
    ///      taken; the epoch's first such reveal fixes its seed. A caller that is not in the register,
    ///      or that the register says cannot back a request, takes no operator place, and the call
    ///      reverts.
    /// @param epoch The epoch the solutions were mined for
    /// @param solutions The solutions
    /// @param asOperator Whether they stand for operator places
    function reveal(uint64 epoch, Solution[] calldata solutions, bool asOperator) external {
        _requireMining(epoch);
        Epoch storage e = _epochs[_slotOf(epoch)];
        if (_closedFor(e, REVEAL_WINDOW)) revert Selection__RevealsClosed(epoch);
        if (!e.seeded) _fixSeed(epoch, e);
        bool entered;
        for (uint256 i = 0; i < solutions.length; i++) {
            if (_reveal(epoch, e, solutions[i], asOperator)) entered = true;
        }
        if (!entered) revert Selection__NotRanked();
    }

    /// @notice Checks the caller in for picks of the draw that picks the committee of the epoch being
    ///         mined. Of all the picks checked in for, the first ones take the epoch's places, its
    ///         seats and then its standby places.
    /// @dev Open for CHECK_IN_WINDOW from when the draw's seed is stored, to the owner of each pick's
    ///      credit: the miner that claimed and revealed its solution. The seed says which credit a
    ///      pick lands on. A credit counts at the first pick that lands on it, and not at all once a
    ///      fault cancelled it. A pick where it does not count reverts the whole call, and so does an
    ///      entry that is not the one the credit's place holds. A pick already checked in for is passed
    ///      over.
    ///
    ///      Each credit shows its key for the draw: the key at the draw's place in the list its
    ///      reveal registered, the first for the draw after its ranking, with the key's path to
    ///      the list's root. The key's y coordinate comes with it, so that checking that the key is a
    ///      point takes no square root. A key that is no point with that y, or that the path does not
    ///      take to the root, reverts the whole call. The event holds the key and its path, for
    ///      whoever hands them in to the ceremony.
    /// @param epoch The epoch being mined, whose draw made the picks
    /// @param checkIns The picks, each with its credit's entry, its key and the key's y coordinate
    function checkIn(uint64 epoch, CheckIn[] calldata checkIns) external {
        DrawRecord storage d = _draws[_slotOf(epoch)];
        if (d.epoch != epoch) revert Selection__NotMining(epoch);
        // An epoch opens only after its check-ins have closed, so one with open check-ins is the one
        // being mined.
        (uint256 seededAt, uint256 present) = (d.seededAt, d.present);
        if (seededAt == 0 || block.timestamp >= seededAt + CHECK_IN_WINDOW) revert Selection__CheckInsClosed(epoch);
        bytes32 seed = d.seed;
        for (uint256 i = 0; i < checkIns.length; i++) {
            CheckIn calldata c = checkIns[i];
            uint256 pick = c.pick;
            if (pick >= SIGNER_PICKS) revert Selection__NoPick(pick);
            if ((present >> pick) & 1 == 1) continue;
            (uint64 credit, bool first) = _creditAt(epoch, seed, pick);
            if (!first) revert Selection__PickedBefore(credit);
            _requireOwnCredit(credit, c.entry);
            if (!Secp256k1Lib.isCompressedFormOf(c.key.prefix, c.key.x, c.y)) revert Selection__WrongKey(credit);
            _requireKey(epoch, credit, c.entry, c.key);
            present |= uint256(1) << pick;
            _checkIns[_checkInAt(epoch, pick)] = (uint256(credit) << MINER_BITS) | uint160(msg.sender);
            emit CheckedIn(epoch, msg.sender, credit, c.key.prefix, c.key.x, c.key.proof);
        }
        _storePresent(d, present);
    }

    // -------------------- Views --------------------

    /// @notice The miner that holds place `rank` of an epoch's draw, which signs for it and is paid for
    ///         it. Reverts when no credit holds the place, and once the epoch's storage belongs to a
    ///         later epoch.
    function minerAt(uint64 epoch, uint256 rank) external view returns (address) {
        return _minerOf(epoch, _pickHolding(epoch, rank));
    }

    /// @notice The miners of the places of an epoch's draw that `members` names, a bitmap over its
    ///         places, in order of place. Reverts as `minerAt` does for any of them.
    function minersOf(uint64 epoch, uint256 members) external view returns (address[] memory miners) {
        DrawRecord storage d = _drawOf(epoch);
        (uint256 present, uint256 places) = (d.present, d.places);
        miners = new address[](_countOf(members));
        uint256 count = 0;
        uint256 rank = 0;
        for (uint256 pick = 0; members >> rank != 0; pick++) {
            if (present >> pick == 0 || rank == places) {
                while ((members >> rank) & 1 == 0) rank++;
                revert Selection__NoPlace(epoch, rank);
            }
            if ((present >> pick) & 1 == 0) continue;
            if ((members >> rank) & 1 == 1) miners[count++] = _minerOf(epoch, pick);
            rank++;
        }
    }

    /// @notice Reverts unless `entry` is the entry behind place `rank` of an epoch's committee, the one
    ///         that earned the credit holding the place, and `key` is the credit's key for that epoch,
    ///         the one its check-in showed. Reverts too when no credit holds the place, and once the
    ///         epoch's storage, or that of the ranking that earned the credit, belongs to a later
    ///         epoch.
    function checkKey(uint64 epoch, uint256 rank, Entry calldata entry, Key calldata key) external view {
        _checkEntryAndKey(epoch, _pickHolding(epoch, rank), entry, key);
    }

    /// @notice The words of an epoch's ranking, or of its operator list when `operators` is true,
    ///         by place, best first. A client rebuilds the entries from the reveals' events and
    ///         finds each place's by its word. Reverts once the epoch's storage belongs to a later
    ///         epoch.
    function wordsOf(uint64 epoch, bool operators) external view returns (bytes32[] memory words) {
        if (!_opened(epoch)) return words;
        uint256 slot = _slotOf(epoch);
        uint256[] memory listed = operators ? _operatorPlaces(epoch) : new uint256[](0);
        words = new bytes32[](operators ? listed.length : _epochs[slot].ranked);
        for (uint256 place = 0; place < words.length; place++) {
            // The low 16 bits of an operator's place are its entry's number.
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes32 word = _words[slot][operators ? uint16(listed[place]) : _order[slot][place]];
            // As its reveal left it: `creditCancelled` says whether the credit was cancelled.
            words[place] = word & ~bytes32(CANCELLED);
        }
    }

    /// @notice Whether a fault cancelled a credit, named as `DrawLib.credit` names it.
    ///         Reverts once the storage of the ranking that earned it belongs to a later epoch, when it
    ///         counts in no draw any more.
    function creditCancelled(uint64 credit) external view returns (bool) {
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        if (!_opened(from) || !_epochs[_slotOf(from)].finalized || place >= RANKED_PLACES) return false;
        return uint256(_words[_slotOf(from)][_order[_slotOf(from)][place]]) & CANCELLED != 0;
    }

    /// @notice The word a claim of the epoch being mined is kept as, by its number, or what an
    ///         earlier epoch left there.
    function claimWord(uint256 number) external view returns (bytes32) {
        return _claimWords[number];
    }

    /// @notice The stored settings and progress of an epoch: all zero for one whose mining has not
    ///         opened. This view and those after it revert once the epoch's storage belongs to a later
    ///         epoch.
    function epochInfo(uint64 epoch) external view returns (Epoch memory e) {
        if (!_opened(epoch)) return e;
        e = _epochs[_slotOf(epoch)];
        // Until the seed is fixed its word holds an earlier epoch's.
        if (!e.seeded) e.seed = 0;
    }

    /// @notice The value a solution's hash must be below in this epoch.
    function target(uint64 epoch) external view returns (uint256) {
        if (!_opened(epoch)) revert Selection__NotMining(epoch);
        return DifficultyLib.target(_epochs[_slotOf(epoch)].difficulty);
    }

    /// @notice Whether every place of an epoch's ranking has a solution.
    function isFull(uint64 epoch) external view returns (bool) {
        return _opened(epoch) && _epochs[_slotOf(epoch)].filledAt != 0;
    }

    /// @notice When mining for the epoch being mined is due to close, provided its ranking is full
    ///         by then. Zero before `start`, and while the controller does not know when the epoch
    ///         being signed ends.
    function miningCutoff() external view returns (uint64) {
        uint64 epoch = miningEpoch;
        if (epoch == 0) return 0;
        (bool known, uint64 cutoff) = _cutoff(_epochs[_slotOf(epoch)]);
        return known ? cutoff : 0;
    }

    /// @notice When mining for an epoch closes, and with it the taking of claims. Zero while that
    ///         is not yet known: the ranking has not filled, or the controller does not know when
    ///         the epoch being signed ends.
    function miningClosesAt(uint64 epoch) public view returns (uint64) {
        Epoch storage e = _epochs[_slotOf(epoch)];
        if (!_opened(epoch) || e.filledAt == 0) return 0;
        if (e.finalized) return _closesAt(e.filledAt, e.cutoff);
        // A full ranking that is not finalized is the one being mined.
        (bool known, uint64 cutoff) = _cutoff(e);
        return known ? _closesAt(e.filledAt, cutoff) : 0;
    }

    /// @notice When reveals for an epoch end, REVEAL_WINDOW after its mining closes. The ranking
    ///         can be finalized from then. Zero while that is not yet known, as for
    ///         `miningClosesAt`.
    function revealsCloseAt(uint64 epoch) external view returns (uint64) {
        uint64 closesAt = miningClosesAt(epoch);
        return closesAt == 0 ? 0 : closesAt + REVEAL_WINDOW;
    }

    /// @notice The mining power, in hashes per second, over the last POWER_WINDOW epochs: their
    ///         total work over their total fill time. Zero before any ranking has been finalized.
    function averagePower() public view returns (uint256) {
        return _history.timeSum == 0 ? 0 : _history.workSum / _history.timeSum;
    }

    /// @notice The stored settings and progress of an epoch's operator list.
    function operatorEpochInfo(uint64 epoch) external view returns (OperatorEpoch memory o) {
        if (_opened(epoch)) o = _operatorEpochs[_slotOf(epoch)];
    }

    /// @notice The value a solution's hash must be below to take an operator place in this epoch.
    ///         Reverts for an epoch with no operator list.
    function operatorTarget(uint64 epoch) external view returns (uint256) {
        if (!_opened(epoch)) revert Selection__NotMining(epoch);
        return DifficultyLib.target(_operatorEpochs[_slotOf(epoch)].difficulty);
    }

    /// @notice Picks of operators for what `epoch` signs, each a live operator credit: a place of one
    ///         of the operator lists of the CREDIT_WINDOW epochs before it, every place with the
    ///         same chance.
    /// @dev The epoch must be past the first CREDIT_WINDOW, when a whole window of lists is there to
    ///      pick from, and its storage must not have gone to a later one yet. Every pick is the same
    ///      for whoever asks with the same seed, so a caller can ask for them a few at a time.
    /// @param epoch The epoch the operators are for
    /// @param seed What the picks are drawn from
    /// @param first The number of the first pick
    /// @param count How many picks to give
    /// @return operators For each pick, its operator's position in the register plus one, or zero
    ///         where it falls on a place its list left empty
    function operatorPicks(uint64 epoch, bytes32 seed, uint256 first, uint256 count)
        external
        view
        returns (uint256[] memory operators)
    {
        operators = new uint256[](count);
        uint256 window = CREDIT_WINDOW;
        uint256 places = OPERATOR_PLACES;
        uint256 oldest = uint256(epoch) - window;
        for (uint256 i = 0; i < count; i++) {
            (uint256 from, uint256 place) = DrawLib.landing(seed, first + i, oldest, window, places);
            // A place and a shift are far too small for these sums and products to overflow.
            unchecked {
                uint256 word = _operatorOrder[_listAt(from) + place / PLACES_PER_WORD];
                if (word >> TAG_SHIFT != _tagOf(from)) continue;
                // forge-lint: disable-next-line(unsafe-typecast)
                operators[i] = uint32(word >> (place % PLACES_PER_WORD * PLACE_BITS + 16));
            }
        }
    }

    /// @notice The mining power that stood for operator places, in hashes per second, over the
    ///         last POWER_WINDOW epochs. Zero before any ranking has been finalized.
    function averageOperatorPower() external view returns (uint256) {
        return _operatorHistory.timeSum == 0 ? 0 : _operatorHistory.workSum / _operatorHistory.timeSum;
    }

    /// @notice The draw that picks an epoch's committee. All zero for an epoch with no draw.
    function drawInfo(uint64 epoch) external view returns (Draw memory info) {
        if (!_hasDraw(epoch)) return info;
        DrawRecord memory d = _draws[_slotOf(epoch)];
        (info.seedBlock, info.seededAt, info.places, info.present) = (d.seedBlock, d.seededAt, d.places, d.present);
        // Until the seed is stored its word holds an earlier draw's.
        if (d.seededAt != 0) info.seed = d.seed;
    }

    /// @notice The credits holding the places of an epoch's draw, in order: its seats and then its
    ///         standby places, as `DrawLib.credit` names them.
    function drawnCredits(uint64 epoch) external view returns (uint64[] memory credits) {
        if (!_hasDraw(epoch)) return credits;
        DrawRecord storage d = _draws[_slotOf(epoch)];
        uint256 present = d.present;
        credits = new uint64[](_placesHeld(present, d.places));
        uint256 rank = 0;
        for (uint256 pick = 0; rank < credits.length; pick++) {
            if ((present >> pick) & 1 == 1) credits[rank++] = _creditOf(epoch, pick);
        }
    }

    // -------------------- Internal --------------------

    function _onlyController() internal view {
        if (msg.sender != CONTROLLER) revert Selection__NotController(msg.sender);
    }

    function _requireMining(uint64 epoch) internal view {
        if (epoch == 0 || epoch != miningEpoch) revert Selection__NotMining(epoch);
    }

    /// @dev The storage slot everything an epoch stores is in, which it has until the epoch
    ///      RING_EPOCHS after it opens.
    function _slotOf(uint64 epoch) internal view returns (uint256) {
        return epoch % RING_EPOCHS;
    }

    /// @dev What the words of an epoch's operator list carry from TAG_SHIFT on: how many times the epochs
    ///      had gone round the slots before it, in 16 bits. It tells the epoch from every other one its
    ///      slot has had, for 2^16 rounds. A word never written reads as an empty one of the first round.
    function _tagOf(uint256 epoch) internal view returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(epoch / RING_EPOCHS);
    }

    /// @dev Reverts when a later epoch has taken the storage of `epoch`.
    function _requireKept(uint64 epoch) internal view {
        if (uint256(epoch) + RING_EPOCHS <= miningEpoch) revert Selection__Expired(epoch);
    }

    /// @dev Whether mining for an epoch has opened, so its slot holds what is its own. Reverts when a
    ///      later epoch has taken its storage.
    function _opened(uint64 epoch) internal view returns (bool) {
        _requireKept(epoch);
        return epoch != 0 && epoch <= miningEpoch;
    }

    /// @dev The places of a draw with these seats and standby places. Reverts for a number of either
    ///      that no epoch can have: each place takes a pick of its own.
    function _placesOf(uint16 seats, uint16 standbys) internal view returns (uint16) {
        uint256 places = uint256(seats) + standbys;
        if (seats < 2 || places > SIGNER_PICKS) revert Selection__InvalidPlaces(seats, standbys);
        // At most SIGNER_PICKS.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(places);
    }

    /// @dev The number of the first word of an epoch's operator list in `_operatorOrder`. The list of
    ///      each slot has room for far more words than the most places take.
    function _listAt(uint256 epoch) internal view returns (uint256) {
        return (epoch % RING_EPOCHS) << 16;
    }

    /// @dev Takes one revealed solution into the lists it competes for. `standing` says its miner
    ///      also stands for an operator place.
    /// @return Whether it took a place
    function _reveal(uint64 epoch, Epoch storage e, Solution calldata solution, bool standing) internal returns (bool) {
        Reveal memory r;
        (r.nonce, r.payout, r.keyRoot, r.claimNumber) =
        (solution.nonce, solution.payout, solution.keyRoot, solution.claimNumber);
        if (standing && r.payout != msg.sender) revert Selection__NotOwnPayout(r.payout);
        r.solutionHash = PuzzleLib.solutionHash(e.seed, epoch, r.payout, r.nonce);
        r.forSigners = PuzzleLib.meetsTarget(r.solutionHash, DifficultyLib.target(e.difficulty));
        r.prefix = _prefixOf(r.solutionHash, r.forSigners, r.forSigners ? e.signerShift : e.operatorShift);
        // A solution that can take an operator place alone needs no claim while claims are taken.
        // Number zero is no claim's, so naming it passes nothing else.
        if (r.claimNumber != 0 || r.forSigners || !standing || _closedFor(e, 0)) _requireClaim(epoch, r);

        uint256 place = NOT_RANKED;
        bool placeHeld;
        if (standing) (place, placeHeld) = _operatorPlace(epoch, r);
        (uint256 rank, bool rankHeld) = _rank(epoch, e, r, standing);
        if (rank == NOT_RANKED && place == NOT_RANKED) return false;
        uint256 slot = _slotOf(epoch);
        if (rankHeld) _displace(epoch, _order[slot][rank], r, !standing);
        // The low 16 bits of an operator's place are its entry's number.
        // forge-lint: disable-next-line(unsafe-typecast)
        else if (placeHeld) _displace(epoch, uint16(_operatorPlaces(epoch)[place]), r, false);

        // The entry's word goes into the pool of each list the solution enters.
        bytes32 word = _entryWord(epoch, r, rank != NOT_RANKED);
        if (rank != NOT_RANKED) _enterRanking(epoch, e, word, rank, rankHeld, r);
        if (place != NOT_RANKED) _enterOperatorList(epoch, word, place, placeHeld, r);
        return true;
    }

    /// @dev Whether a draw picks the committee of `epoch`, which must be one whose mining has opened.
    ///      Reverts when a later epoch has taken its storage.
    function _hasDraw(uint64 epoch) internal view returns (bool) {
        return _opened(epoch) && _draws[_slotOf(epoch)].epoch == epoch;
    }

    /// @dev The draw of `epoch`. Reverts for an epoch that has none, and when a later epoch has taken its
    ///      storage.
    function _drawOf(uint64 epoch) internal view returns (DrawRecord storage d) {
        d = _draws[_slotOf(epoch)];
        if (d.epoch != epoch) {
            _requireKept(epoch);
            revert Selection__NoDraw(epoch);
        }
    }

    /// @dev Where a check-in for pick `pick` of the draw of `epoch` is kept in `_checkIns`.
    function _checkInAt(uint64 epoch, uint256 pick) internal view returns (uint256) {
        return (_slotOf(epoch) << 8) | pick;
    }

    /// @dev The miner that checked in for pick `pick` of the draw of `epoch`.
    function _minerOf(uint64 epoch, uint256 pick) internal view returns (address) {
        // The low bits are the miner's address.
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(_checkIns[_checkInAt(epoch, pick)]));
    }

    /// @dev The credit a check-in for pick `pick` of the draw of `epoch` was made with.
    function _creditOf(uint64 epoch, uint256 pick) internal view returns (uint64) {
        // The credit is all a check-in's word holds above its miner.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(_checkIns[_checkInAt(epoch, pick)] >> MINER_BITS);
    }

    /// @dev Stores which picks of the draw `d` were checked in for and not taken out again.
    function _storePresent(DrawRecord storage d, uint256 present) internal {
        // A pick is below MAX_PICKS.
        // forge-lint: disable-next-line(unsafe-typecast)
        d.present = uint120(present);
    }

    /// @dev The pick that holds place `rank` of the draw of `epoch`: of those checked in for, the one
    ///      with `rank` others before it. Reverts when none holds the place.
    function _pickHolding(uint64 epoch, uint256 rank) internal view returns (uint256) {
        DrawRecord storage d = _drawOf(epoch);
        uint256 present = d.present;
        if (rank >= d.places) revert Selection__NoPlace(epoch, rank);
        // Each step takes away the lowest pick left. Zero stays zero.
        unchecked {
            for (uint256 i = 0; i < rank; i++) {
                present &= present - 1;
            }
            if (present == 0) revert Selection__NoPlace(epoch, rank);
            return Math.log2(present & (~present + 1));
        }
    }

    /// @dev How many of a draw's `places` the picks in `present` hold: the first ones.
    function _placesHeld(uint256 present, uint256 places) internal pure returns (uint256) {
        uint256 count = _countOf(present);
        return count < places ? count : places;
    }

    /// @dev How many bits of `set` are set.
    function _countOf(uint256 set) internal pure returns (uint256 count) {
        // Each step clears the lowest bit set, so there are at most 256.
        unchecked {
            for (; set != 0; set &= set - 1) {
                count++;
            }
        }
    }

    /// @dev The rankings whose credit counts in the draw of `epoch`, as the oldest one and their number:
    ///      those of the CREDIT_WINDOW epochs before it, or all of them while there are fewer.
    function _rankingsFor(uint64 epoch) internal view returns (uint256 oldest, uint256 window) {
        window = epoch > CREDIT_WINDOW ? CREDIT_WINDOW : epoch - 1;
        oldest = epoch - window;
    }

    /// @dev The credit pick `pick` of the draw of `epoch` with seed `seed` lands on, and whether no earlier
    ///      pick does.
    function _creditAt(uint64 epoch, bytes32 seed, uint256 pick) internal view returns (uint64 credit, bool first) {
        (uint256 oldest, uint256 window) = _rankingsFor(epoch);
        (uint256 from, uint256 place) = DrawLib.landing(seed, pick, oldest, window, RANKED_PLACES);
        first = DrawLib.firstOn(seed, pick, oldest, window, RANKED_PLACES, from, place) == pick;
        // It is an epoch before `epoch`.
        // forge-lint: disable-next-line(unsafe-typecast)
        credit = DrawLib.credit(uint64(from), place);
    }

    /// @dev The pick that `credit` counts at in the draw of `epoch` with seed `seed`, the first that lands on
    ///      it, or SIGNER_PICKS when none does.
    function _pickOn(uint64 epoch, bytes32 seed, uint64 credit) internal view returns (uint256) {
        (uint256 oldest, uint256 window) = _rankingsFor(epoch);
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        return DrawLib.firstOn(seed, SIGNER_PICKS, oldest, window, RANKED_PLACES, from, place);
    }

    /// @dev Reverts unless the claim the reveal names is the caller's claim of this solution, made
    ///      in this epoch and in an earlier block. A number the epoch has not given holds a word of
    ///      an earlier epoch or none, and neither carries this epoch.
    function _requireClaim(uint64 epoch, Reveal memory r) internal view {
        bytes32 claimHash = PuzzleLib.claimHash(epoch, r.nonce, r.payout, msg.sender);
        uint256 word = uint256(_claimWords[r.claimNumber]);
        if (
            word >> (CLAIM_HASH_BITS + CLAIM_BLOCK_BITS) != epoch
                || word & CLAIM_HASH_MASK != uint256(claimHash) & CLAIM_HASH_MASK
        ) revert Selection__NotClaimed(claimHash);
        if ((word >> CLAIM_HASH_BITS) & ((uint256(1) << CLAIM_BLOCK_BITS) - 1) >= block.number) {
            revert Selection__RevealTooEarly(claimHash);
        }
    }

    /// @dev Takes every place from entry `old`, whose solution is being revealed under an earlier
    ///      claim. The caller then puts the new entry in its places on the lists it competes for,
    ///      under the numbers the old one had. `dropOperatorPlace` is true when the reveal does not
    ///      stand for an operator place, and the solution then gives up the one it holds, if any,
    ///      which leaves the list a place short. The list's entries keep the first numbers of their
    ///      pool: the one with the highest number moves to the number that came free.
    function _displace(uint64 epoch, uint16 old, Reveal memory r, bool dropOperatorPlace) internal {
        uint256 slot = _slotOf(epoch);
        mapping(uint256 => bytes32) storage words = _words[slot];
        emit SolutionDisplaced(epoch, r.solutionHash, _claimNumberOf(words[old]));
        if (!dropOperatorPlace || OPERATOR_PLACES == 0) return;
        uint256[] memory places = _operatorPlaces(epoch);
        (uint256 place, bool held) = _operatorPosition(words, places, r.prefix);
        if (!held) return;
        uint256 last = places.length - 1;
        // The low 16 bits of an operator's place are its entry's number.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 freed = uint16(places[place]);
        for (uint256 j = place; j < last; j++) {
            places[j] = places[j + 1];
        }
        // The last place is empty now, and keeps no operator.
        places[last] = 0;
        // The list's numbers start at MAX_PLACES, so the highest of them is this one.
        uint256 highest = MAX_PLACES + last;
        if (freed != highest) {
            uint256 moved = 0;
            // forge-lint: disable-next-line(unsafe-typecast)
            while (uint16(places[moved]) != highest) moved++;
            // The number is the low bits of the place, and the one that came free is the lower.
            places[moved] -= highest - freed;
            words[freed] = words[highest];
            if (moved < place) place = moved;
        }
        _storeOperatorPlaces(epoch, places, place);
        _operatorEpochs[slot].listed--;
    }

    /// @dev Puts an accepted solution at `rank` of the epoch's ranking and stores its `word`: in the
    ///      place and under the number of the entry it displaced when `held` is true, and otherwise
    ///      inserted there, under the number `_insert` gives it.
    function _enterRanking(uint64 epoch, Epoch storage e, bytes32 word, uint256 rank, bool held, Reveal memory r)
        internal
    {
        emit SolutionRanked(epoch, msg.sender, r.payout, r.nonce, r.solutionHash, r.keyRoot, r.claimNumber, rank);
        uint256 slot = _slotOf(epoch);
        uint16[MAX_PLACES] storage order = _order[slot];
        uint16 id;
        if (held) {
            id = order[rank];
        } else {
            uint256 places = RANKED_PLACES;
            uint256 length;
            (length, id) = _insert(order, e.ranked, rank, places);
            // A list is no longer than its places, which fit 16 bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            e.ranked = uint16(length);
            if (length == places && e.filledAt == 0) {
                e.filledAt = uint64(block.timestamp);
                emit RankingFilled(epoch, e.filledAt);
            }
        }
        _words[slot][id] = word;
    }

    /// @dev An accepted solution's word. A solution that takes an operator place only signs nothing,
    ///      so its entry has no keys.
    function _entryWord(uint64 epoch, Reveal memory r, bool ranked) internal view returns (bytes32) {
        return _word(
            epoch,
            r.prefix,
            Entry({
                solutionHash: r.solutionHash,
                miner: msg.sender,
                keyRoot: ranked ? r.keyRoot : bytes32(0),
                claimNumber: r.claimNumber
            })
        );
    }

    /// @dev Puts an accepted solution at `place` of the epoch's operator list and stores its `word`:
    ///      in the place and under the number of the entry it displaced when `held` is true, and
    ///      otherwise inserted there. A list that is not yet full grows by one, and the entry takes
    ///      the next number of the list's pool. A full one drops its last, highest-hash solution,
    ///      whose number the entry takes.
    function _enterOperatorList(uint64 epoch, bytes32 word, uint256 place, bool held, Reveal memory r) internal {
        emit OperatorRanked(epoch, msg.sender, r.payout, r.nonce, r.solutionHash, r.claimNumber, place);
        uint256 slot = _slotOf(epoch);
        uint256[] memory places = _operatorPlaces(epoch);
        OperatorEpoch storage o = _operatorEpochs[slot];
        uint256 length = places.length;
        uint256 id;
        // The low 16 bits of an operator's place are its entry's number.
        // forge-lint: disable-start(unsafe-typecast)
        if (held) id = uint16(places[place]);
        else if (length < o.places) id = MAX_PLACES + length++;
        else id = uint16(places[length - 1]);
        // forge-lint: disable-end(unsafe-typecast)
        _words[slot][id] = word;
        uint256 placed = (r.operator << 16) | id;
        if (held) {
            places[place] = placed;
            _storeOperatorPlaces(epoch, places, place);
            return;
        }
        uint256[] memory list = new uint256[](length);
        for (uint256 j = 0; j < length; j++) {
            list[j] = j < place ? places[j] : j == place ? placed : places[j - 1];
        }
        _storeOperatorPlaces(epoch, list, place);
        // A list is no longer than its places, which fit 16 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        o.listed = uint16(length);
        if (length == o.places && o.filledAt == 0) {
            o.filledAt = uint64(block.timestamp);
            emit OperatorListFilled(epoch, o.filledAt);
        }
    }

    /// @dev The places of an epoch's operator list, best first, as `_operatorOrder` packs each.
    function _operatorPlaces(uint64 epoch) internal view returns (uint256[] memory places) {
        places = new uint256[](_operatorEpochs[_slotOf(epoch)].listed);
        uint256 first = _listAt(epoch);
        uint256 word;
        for (uint256 i = 0; i < places.length; i++) {
            if (i % PLACES_PER_WORD == 0) word = _operatorOrder[first + i / PLACES_PER_WORD];
            places[i] = word & ((uint256(1) << PLACE_BITS) - 1);
            word >>= PLACE_BITS;
        }
    }

    /// @dev Writes the words of an epoch's operator list that hold `places` from `from` on.
    function _storeOperatorPlaces(uint64 epoch, uint256[] memory places, uint256 from) internal {
        uint256 first = _listAt(epoch);
        for (uint256 at = from / PLACES_PER_WORD; at * PLACES_PER_WORD < places.length; at++) {
            uint256 word = _tagOf(epoch) << TAG_SHIFT;
            for (uint256 i = 0; i < PLACES_PER_WORD && at * PLACES_PER_WORD + i < places.length; i++) {
                word |= places[at * PLACES_PER_WORD + i] << (i * PLACE_BITS);
            }
            _operatorOrder[first + at] = word;
        }
    }

    /// @dev The rank a solution would take in the ranking, as `_slot` gives it. A solution over
    ///      the signers' target takes none when its miner stands for an operator place, and is
    ///      refused when it does not. One under it is refused with no list of keys.
    function _rank(uint64 epoch, Epoch storage e, Reveal memory r, bool standing)
        internal
        view
        returns (uint256 rank, bool held)
    {
        if (!r.forSigners) {
            if (standing) return (NOT_RANKED, false);
            revert Selection__AboveTarget(r.solutionHash);
        }
        if (r.keyRoot == 0) revert Selection__InvalidKey();
        uint256 slot = _slotOf(epoch);
        return _slot(_words[slot], _order[slot], e.ranked, r, RANKED_PLACES);
    }

    /// @dev The place a solution would take on the operator list, as `_slot` gives it. Reverts when
    ///      the epoch has no operator list, the solution is not under the operators' target, or its
    ///      miner is not in the register or cannot back a request there, and notes the miner's
    ///      position in the register. A place is credit that requests are drawn on, so one mined by
    ///      a miner with nothing to back a request would stand for work alone.
    function _operatorPlace(uint64 epoch, Reveal memory r) internal view returns (uint256 place, bool held) {
        OperatorEpoch storage o = _operatorEpochs[_slotOf(epoch)];
        if (o.places == 0) revert Selection__NoOperatorList();
        if (!PuzzleLib.meetsTarget(r.solutionHash, DifficultyLib.target(o.difficulty))) {
            revert Selection__AboveTarget(r.solutionHash);
        }
        r.operator = OPERATOR_REGISTER.backedSlot(msg.sender);
        if (r.operator == 0) revert Selection__NotRegistered(msg.sender);
        uint256 slot = _slotOf(epoch);
        uint256[] memory places = _operatorPlaces(epoch);
        (place, held) = _operatorPosition(_words[slot], places, r.prefix);
        if (held) {
            // The low 16 bits of an operator's place are its entry's number.
            // forge-lint: disable-next-line(unsafe-typecast)
            _requireLaterClaim(_words[slot][uint16(places[place])], r);
        } else if (place == o.places) {
            place = NOT_RANKED;
        }
    }

    /// @dev Reverts when the entry `word` holds, whose solution is being revealed, is from the same
    ///      claim or an earlier one.
    function _requireLaterClaim(bytes32 word, Reveal memory r) internal pure {
        if (_claimNumberOf(word) <= r.claimNumber) revert Selection__DuplicateSolution(r.solutionHash);
    }

    /// @dev Where a revealed solution goes in a sorted list of `length` solutions and at most
    ///      `places`: its position, or NOT_RANKED when the list is full of lower hashes. `held` is
    ///      true when an entry from a later claim holds the solution at that position. Reverts when
    ///      an entry from the same or an earlier claim holds it.
    function _slot(
        mapping(uint256 => bytes32) storage words,
        uint16[MAX_PLACES] storage order,
        uint256 length,
        Reveal memory r,
        uint256 places
    ) internal view returns (uint256 position, bool held) {
        (position, held) = _position(words, order, length, r.prefix);
        if (held) {
            _requireLaterClaim(words[order[position]], r);
        } else if (position == places) {
            position = NOT_RANKED;
        }
    }

    /// @dev Where a solution belongs in a sorted list of `length`: the number of its solutions with
    ///      a lower prefix. `held` is true when the list holds the solution already, at that
    ///      position. A word keeps which target a solution is under and HASH_BITS bits of its hash
    ///      after the ones that target fixes. However far apart the two difficulties are, no more
    ///      than about one pair in 2^38 of solutions under the signers' target shares a prefix, and
    ///      the search takes such a pair for one solution. The list is searched by halving.
    function _position(
        mapping(uint256 => bytes32) storage words,
        uint16[MAX_PLACES] storage order,
        uint256 length,
        uint256 prefix
    ) internal view returns (uint256 position, bool held) {
        uint256 end = length;
        while (position < end) {
            uint256 middle = (position + end) / 2;
            uint256 other = uint256(words[order[middle]]) >> (DIGEST_BITS + CLAIM_BITS);
            if (prefix == other) return (middle, true);
            if (prefix < other) end = middle;
            else position = middle + 1;
        }
    }

    /// @dev Where a solution belongs on an operator list, as `_position` says it of the ranking.
    function _operatorPosition(mapping(uint256 => bytes32) storage words, uint256[] memory places, uint256 prefix)
        internal
        view
        returns (uint256 position, bool held)
    {
        uint256 end = places.length;
        while (position < end) {
            uint256 middle = (position + end) / 2;
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 other = uint256(words[uint16(places[middle])]) >> (DIGEST_BITS + CLAIM_BITS);
            if (prefix == other) return (middle, true);
            if (prefix < other) end = middle;
            else position = middle + 1;
        }
    }

    /// @dev Puts a new entry at `position` of a sorted list of `length` entries and at most
    ///      `places`. A list that is not yet full grows by one, and the entry takes the next number:
    ///      the numbers in use are the first `length`. A full one drops its last, highest-hash
    ///      solution, whose number the entry takes.
    /// @return grown The list's length afterwards
    /// @return id The entry's number, under which the caller stores its word
    function _insert(uint16[MAX_PLACES] storage order, uint256 length, uint256 position, uint256 places)
        internal
        returns (uint256 grown, uint16 id)
    {
        grown = length;
        if (length < places) {
            // A list is no longer than its places, which fit 16 bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            id = uint16(grown++);
        } else {
            id = order[length - 1];
        }
        for (uint256 j = grown - 1; j > position; j--) {
            order[j] = order[j - 1];
        }
        order[position] = id;
    }

    /// @dev Reverts unless `entry` is the entry of the place that earned `credit`, which a pick of the
    ///      draw under way lands on, the caller owns it, and nothing cancelled it. The draws a credit
    ///      counts in end before its ranking's storage goes to a later epoch, and a finalized ranking
    ///      is full, so the place holds an entry.
    function _requireOwnCredit(uint64 credit, Entry calldata entry) internal view {
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        uint256 word = _wordAt(from, place);
        if (word & CANCELLED != 0) revert Selection__NotLive(credit);
        if (word & DIGEST_MASK != _digest(from, entry)) revert Selection__WrongEntry(credit);
        if (entry.miner != msg.sender) revert Selection__NotOwner(credit);
    }

    /// @dev Reverts unless `entry` is the entry of the place that earned `credit`. An entry of an
    ///      epoch whose storage a later one has taken does not match the later one's word, since the
    ///      digest covers the epoch.
    function _requireHeld(uint64 credit, Entry calldata entry) internal view {
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        if (_wordAt(from, place) & DIGEST_MASK != _digest(from, entry)) revert Selection__WrongEntry(credit);
    }

    /// @dev The word of the entry at `place` of the ranking of epoch `from`.
    function _wordAt(uint64 from, uint256 place) internal view returns (uint256) {
        uint256 slot = _slotOf(from);
        return uint256(_words[slot][_order[slot][place]]);
    }

    /// @dev Reverts unless `key` is the key of `credit`, whose entry is `entry`, for the draw of
    ///      `epoch`: the one at the draw's place in its list, the first for the draw after its
    ///      ranking.
    function _requireKey(uint64 epoch, uint64 credit, Entry calldata entry, Key calldata key) internal view {
        (uint64 from,) = DrawLib.parts(credit);
        if (epoch <= from || !KeyListLib.verify(entry, KEY_DEPTH, epoch - from - 1, key)) {
            revert Selection__WrongKey(credit);
        }
    }

    /// @dev Reverts unless `entry` and `key` are the ones pick `pick` of the draw of `epoch` was checked in
    ///      for with. Returns the credit it was made with.
    function _checkEntryAndKey(uint64 epoch, uint256 pick, Entry calldata entry, Key calldata key)
        internal
        view
        returns (uint64 credit)
    {
        credit = _creditOf(epoch, pick);
        _requireHeld(credit, entry);
        _requireKey(epoch, credit, entry, key);
    }

    /// @dev Finalizes the ranking of the epoch being mined, once it may be, and adds it to the
    ///      history the difficulty is set from.
    /// @return closesAt When mining for the epoch closed
    function _finalize(uint64 epoch, Epoch storage e) internal returns (uint64 closesAt) {
        (bool known, uint64 cutoff) = _cutoff(e);
        if (!known) revert Selection__EpochEndNotKnown();
        if (e.filledAt == 0) revert Selection__RankingNotFull();
        closesAt = _closesAt(e.filledAt, cutoff);
        if (block.timestamp < closesAt) revert Selection__MiningStillOpen(closesAt);
        if (block.timestamp < closesAt + REVEAL_WINDOW) {
            revert Selection__RevealsStillOpen(closesAt + REVEAL_WINDOW);
        }

        e.cutoff = cutoff;
        e.finalized = true;
        uint256 places = RANKED_PLACES;
        uint64 fillTime = e.filledAt - e.miningOpenedAt;
        uint256 miningPower = DifficultyLib.power(e.difficulty, places, fillTime);
        // A ranking can fill in a block with the same timestamp as the one mining opened in.
        _record(_history, e.difficulty * places, fillTime == 0 ? 1 : fillTime);
        emit RankingFinalized(epoch, miningPower, closesAt);
    }

    /// @dev The places that sign for an epoch whose ranking was just finalized, and whether it
    ///      takes deposits, as `advance` returns them. Closes the epoch's draw and names the next
    ///      one's seed block, with how many `places` it has.
    function _signingPlaces(uint64 epoch, uint256 faults, uint256 lateFaults, uint16 places)
        internal
        returns (uint256 available, bool deposits)
    {
        DrawRecord storage d = _draws[_slotOf(epoch)];
        // The first epoch has no draw.
        if (d.epoch == epoch) {
            _requireOver(epoch, d);
            uint256 present = d.present;
            uint256 left = present;
            if (faults != 0) left = _cancel(epoch, epoch - 1, faults, left);
            if (lateFaults != 0) left = _cancel(epoch, epoch - 2, lateFaults, left);
            if (left != present) _storePresent(d, left);
            available = (uint256(1) << _placesHeld(left, d.places)) - 1;
        }
        deposits = epoch > CREDIT_WINDOW;
        uint64 seedBlock = uint64(block.number) + SEED_DISTANCE;
        DrawRecord storage next = _draws[_slotOf(epoch + 1)];
        // Epochs and blocks fit 40 bits for as long as the chain lasts.
        // forge-lint: disable-next-line(unsafe-typecast)
        (next.epoch, next.seedBlock) = (uint40(epoch + 1), uint40(seedBlock));
        (next.seededAt, next.places, next.present) = (0, places, 0);
        emit DrawOpened(epoch + 1, seedBlock);
    }

    /// @dev Reverts unless `d`, the draw of `epoch`, is over. One whose seed was never stored holds the
    ///      opening until its seed block's header can no longer be proven, and is then void: nobody can
    ///      have checked in.
    function _requireOver(uint64 epoch, DrawRecord storage d) internal view {
        uint64 seedBlock = d.seedBlock;
        uint64 seededAt = d.seededAt;
        if (seededAt == 0) {
            if (block.number <= seedBlock || BlockHeaderLib.blockHash(seedBlock) != 0) {
                revert Selection__DrawNotSeeded(epoch);
            }
        } else if (block.timestamp < seededAt + CHECK_IN_WINDOW) {
            revert Selection__CheckInsStillOpen(seededAt + CHECK_IN_WINDOW);
        }
    }

    /// @dev Cancels the credits of the places `faults` names in the draw of an earlier epoch `faulted`,
    ///      and takes their picks out of `present`, the picks checked in for in the draw of `epoch`. A
    ///      credit cancelled here can hold a place in no later draw: the next one's seed block is named
    ///      after this, and its check-ins refuse a cancelled credit.
    /// @return The picks of `present` that are left
    function _cancel(uint64 epoch, uint64 faulted, uint256 faults, uint256 present) internal returns (uint256) {
        if (!_hasDraw(faulted)) return present;
        DrawRecord storage d = _draws[_slotOf(faulted)];
        uint256 before = d.present;
        // A place that no credit held has none to cancel.
        faults &= (uint256(1) << _placesHeld(before, d.places)) - 1;
        bytes32 seed = _draws[_slotOf(epoch)].seed;
        for (uint256 pick = 0; faults != 0; pick++) {
            if ((before >> pick) & 1 == 0) continue;
            if (faults & 1 == 1) {
                uint64 credit = _creditOf(faulted, pick);
                _cancelCredit(credit);
                // While nobody has checked in the seed can be an earlier draw's, and no bit is set.
                if (present != 0) present &= ~(uint256(1) << _pickOn(epoch, seed, credit));
            }
            faults >>= 1;
        }
        return present;
    }

    /// @dev Cancels a credit that is not cancelled yet: no check-in with it is taken from then on.
    function _cancelCredit(uint64 credit) internal {
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        uint256 word = _wordAt(from, place);
        if (word & CANCELLED != 0) return;
        _words[_slotOf(from)][_order[_slotOf(from)][place]] = bytes32(word | CANCELLED);
        // A place is below 2^16.
        // forge-lint: disable-next-line(unsafe-typecast)
        emit CreditCancelled(from, uint16(place));
    }

    /// @dev Adds the operator list of `epoch` to its history and returns the operators'
    ///      difficulty of the epoch after it, held to that epoch's `difficulty` for seats. Zero
    ///      for a deployment with no operator list.
    /// @param openedAt When mining for `epoch` opened
    /// @param closedAt When mining for `epoch` closed
    function _nextOperatorDifficulty(uint64 epoch, uint64 openedAt, uint64 closedAt, uint256 difficulty)
        internal
        returns (uint256 next)
    {
        if (OPERATOR_PLACES == 0) return 0;
        OperatorEpoch storage o = _operatorEpochs[_slotOf(epoch)];
        uint64 time = (o.filledAt == 0 ? closedAt : o.filledAt) - openedAt;
        _record(_operatorHistory, o.difficulty * o.listed, time == 0 ? 1 : time);
        uint256 desired =
            DifficultyLib.desired(_operatorHistory.workSum, _operatorHistory.timeSum, OPERATOR_PLACES, FILL_GOAL);
        next = DifficultyLib.next(o.difficulty, desired, MAX_STEP_BPS);
        if (next > difficulty) next = difficulty;
    }

    /// @dev Whether mining for the epoch closed at least `extra` seconds ago. Mining cannot close
    ///      while the ranking is short or before the minimum epoch time, so the controller is only
    ///      asked once both are behind.
    function _closedFor(Epoch storage e, uint64 extra) internal view returns (bool) {
        if (e.filledAt == 0 || block.timestamp < e.miningOpenedAt + MIN_EPOCH_TIME + extra) return false;
        (bool known, uint64 cutoff) = _cutoff(e);
        return known && block.timestamp >= _closesAt(e.filledAt, cutoff) + extra;
    }

    /// @dev The cutoff of the epoch being mined: the end of the epoch being signed, or the minimum
    ///      epoch time after mining opened if that is later, so every ranking gets a full mining
    ///      period whatever the controller answers.
    /// @return known False while the controller does not know when the epoch being signed ends
    /// @return cutoff When mining is due to close, provided the ranking is full by then
    function _cutoff(Epoch storage e) internal view returns (bool known, uint64 cutoff) {
        (known, cutoff) = IEpochController(CONTROLLER).epochEnd();
        uint64 earliest = e.miningOpenedAt + MIN_EPOCH_TIME;
        if (cutoff < earliest) cutoff = earliest;
    }

    /// @dev When mining closes for a ranking that filled at `filledAt`. One that filled before the
    ///      cutoff closes at the cutoff. One that filled later closes at the next tick after the
    ///      moment it filled, counted from the cutoff.
    function _closesAt(uint64 filledAt, uint64 cutoff) internal view returns (uint64) {
        if (filledAt < cutoff) return cutoff;
        return cutoff + ((filledAt - cutoff) / LATE_FILL_TICK + 1) * LATE_FILL_TICK;
    }

    /// @dev The epoch being mined, which must not have a seed yet.
    function _unseededMiningEpoch() internal view returns (uint64 epoch, Epoch storage e) {
        epoch = miningEpoch;
        if (epoch == 0) revert Selection__NotStarted();
        e = _epochs[_slotOf(epoch)];
        if (e.seeded) revert Selection__SeedAlreadyFixed(epoch);
    }

    /// @dev Reads the hash of the epoch's seed block and stores the seed made from it. The hash
    ///      does not exist in the seed block itself, and reads as zero once the block is older than
    ///      `BlockHeaderLib.blockHash` reaches: 256 blocks, and past them as many as the chain's
    ///      block-hash history contract serves. Only the system writes that contract, so a hash it
    ///      serves is the block's.
    function _fixSeed(uint64 epoch, Epoch storage e) internal returns (bytes32 seed) {
        uint64 seedBlock = e.seedBlock;
        if (block.number == seedBlock) revert Selection__SeedNotReady(seedBlock);
        bytes32 seedBlockHash = BlockHeaderLib.blockHash(seedBlock);
        if (seedBlockHash == 0) revert Selection__SeedBlockOutOfReach(seedBlock);
        seed = PuzzleLib.seed(seedBlockHash, epoch, address(this));
        (e.seed, e.seeded) = (seed, true);
        emit SeedFixed(epoch, seed);
    }

    /// @dev The seed block is the current block. A ranking can only fill in a later block than its
    ///      own seed block, so each epoch's seed block is later than the one before it. Every hash
    ///      under a target starts with as many zero bits as the logarithm of the target's
    ///      difficulty, so each of the two difficulties fixes the bits that the prefixes of the
    ///      solutions under its target leave out (`_prefixOf`).
    function _openMining(uint64 epoch, uint16 seats, uint16 standbys, uint256 difficulty, uint256 operatorDifficulty)
        internal
    {
        uint256 slot = _slotOf(epoch);
        Epoch storage e = _epochs[slot];
        // The seed an earlier epoch left stays in its word until this one's is fixed.
        (e.difficulty, e.seedBlock, e.miningOpenedAt) = (difficulty, uint64(block.number), uint64(block.timestamp));
        (e.cutoff, e.filledAt) = (0, 0);
        (e.finalized, e.seeded) = (false, false);
        e.ranked = 0;
        (e.seats, e.standbys) = (seats, standbys);
        // A difficulty is at most 2^200, so its logarithm fits 8 bits.
        // forge-lint: disable-start(unsafe-typecast)
        e.signerShift = uint8(Math.log2(difficulty));
        e.operatorShift = uint8(Math.log2(OPERATOR_PLACES == 0 ? difficulty : operatorDifficulty));
        // forge-lint: disable-end(unsafe-typecast)
        miningEpoch = epoch;
        claimCount = 0;
        emit MiningOpened(epoch, uint64(block.number), difficulty, seats, standbys);
        if (OPERATOR_PLACES != 0) {
            _operatorEpochs[slot] =
                OperatorEpoch({difficulty: operatorDifficulty, filledAt: 0, places: OPERATOR_PLACES, listed: 0});
            emit OperatorMiningOpened(epoch, operatorDifficulty, OPERATOR_PLACES);
        }
    }

    /// @dev Adds a finalized epoch's work and time to a history's rings, in the place of the oldest
    ///      once they hold POWER_WINDOW epochs.
    function _record(History storage h, uint256 work, uint64 time) internal {
        if (h.work.length < POWER_WINDOW) {
            h.work.push(work);
            h.time.push(time);
        } else {
            uint256 oldest = h.next;
            h.workSum -= h.work[oldest];
            h.timeSum -= h.time[oldest];
            h.work[oldest] = work;
            h.time[oldest] = time;
            h.next = (oldest + 1) % POWER_WINDOW;
        }
        h.workSum += work;
        h.timeSum += time;
    }

    // -------------------- Internal: words --------------------

    /// @dev The prefix of a solution hash, which its word keeps. Its top bit says which target the
    ///      hash is under: zero for the signers', and one for a hash that is under the operators'
    ///      alone. Below it are the HASH_BITS bits of the hash that follow the `shift` leading bits
    ///      that target makes zero, so a signer's prefix keeps as many bits that tell solutions apart
    ///      whatever the operators' difficulty is. Every hash under the signers' target is lower
    ///      than every hash that is not, so two hashes of one epoch compare as their prefixes do,
    ///      but for a pair whose prefixes are equal.
    /// @param solutionHash The solution hash
    /// @param forSigners Whether the hash is under the signers' target
    /// @param shift The epoch's shift for that target: `signerShift`, or `operatorShift` for a hash
    ///        that is not under the signers' target
    /// @return prefix The prefix, which fits the bits of a word above its digest and claim number
    function _prefixOf(bytes32 solutionHash, bool forSigners, uint8 shift) internal pure returns (uint256 prefix) {
        prefix = (uint256(solutionHash) << shift) >> (256 - HASH_BITS);
        if (!forSigners) prefix |= uint256(1) << HASH_BITS;
    }

    /// @dev An entry's word: from the low bits, the digest of its fields and its epoch, the number
    ///      of its claim, and the prefix of its solution hash. The digest is 184 bits long, so
    ///      finding two entries that share a word takes about 2^92 hashes.
    function _word(uint64 epoch, uint256 prefix, Entry memory entry) internal pure returns (bytes32) {
        return bytes32(
            (prefix << (DIGEST_BITS + CLAIM_BITS)) | (uint256(entry.claimNumber) << DIGEST_BITS) | _digest(epoch, entry)
        );
    }

    function _digest(uint64 epoch, Entry memory entry) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(epoch, entry))) & DIGEST_MASK;
    }

    function _claimNumberOf(bytes32 word) internal pure returns (uint64) {
        // The digest's bits are shifted out, and the claim number and the mark of a cancelled credit are
        // the next 32.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(uint32(uint256(word) >> DIGEST_BITS) & MAX_CLAIMS);
    }

    /// @dev A claim's word: from the low bits, the low bits of its hash, the block it was made in,
    ///      and its epoch.
    function _claimWord(uint64 epoch, bytes32 claimHash) internal view returns (bytes32) {
        return bytes32(
            (uint256(epoch) << (CLAIM_HASH_BITS + CLAIM_BLOCK_BITS))
                | (uint256(uint40(block.number)) << CLAIM_HASH_BITS) | (uint256(claimHash) & CLAIM_HASH_MASK)
        );
    }
}
