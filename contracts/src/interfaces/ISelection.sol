// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.16;

import {IOperatorRegister} from "./IOperatorRegister.sol";

/// @title ISelection
/// @notice The external interface of Selection, the contract that mines each epoch's ranking of
///         signers and its list of operator places, keeps the credit they earn, draws each epoch's
///         committee from the signers' credit, and picks operators from the operators'.
/// @dev Declares every function, event and error in Selection's ABI.
interface ISelection {
    // -------------------- Types --------------------

    /// @param minEpochTime The shortest time, in seconds, mining for one epoch stays open
    /// @param fillGoal The time, in seconds, a ranking should take to fill
    /// @param lateFillTick When a ranking fills after its cutoff, mining closes at the next multiple
    ///        of this many seconds past the cutoff
    /// @param revealWindow How long, in seconds, reveals are still taken after mining for an epoch
    ///        closes, so that a solution claimed just before the close can still be shown
    /// @param powerWindow The number of past epochs the mining power is measured over
    /// @param maxStepBps The largest difficulty change per epoch, in basis points
    /// @param initialDifficulty The difficulty of the first epoch
    /// @param creditWindow How many draws a finalized ranking's credit counts in, from the draw
    ///        after it (SPEC.md section 8, settled); at least one
    /// @param seedDistance How many blocks after an epoch's opening the seed block of the next
    ///        draw is, at least two
    /// @param signerPicks How many picks each epoch's draw makes, each of them a place of one of the
    ///        rankings of the credit window; at least the epoch's seats and standby places, and at most
    ///        MAX_PICKS. The picks past the places make up for wasted ones and for owners that stay
    ///        away: an epoch has a committee when at least as many picks as it has seats were checked
    ///        in for and are still in its draw when it opens
    /// @param checkInWindow How long, in seconds, picks can be checked in for after a draw's seed is
    ///        stored
    /// @param ringEpochs How many epochs the storage of epochs holds before one writes over an
    ///        earlier one's, at least the credit window and three: the draws that count a ranking's
    ///        credit, the ceremony of the last of them, and the epoch after it, when that ceremony's
    ///        posts can still be accused if it failed. Who holds the places of an epoch's draw can be
    ///        read, for their rewards among other things, until the epoch this many after it opens
    /// @param rankedPlaces How many places each epoch's ranking has, each of them a credit; from
    ///        one to MAX_PLACES. It is apart from the seats and standbys, the places of each draw,
    ///        which the credit of a window of rankings fills
    struct Params {
        uint64 minEpochTime;
        uint64 fillGoal;
        uint64 lateFillTick;
        uint64 revealWindow;
        uint16 powerWindow;
        uint16 maxStepBps;
        uint256 initialDifficulty;
        uint32 creditWindow;
        uint16 seedDistance;
        uint16 signerPicks;
        uint64 checkInWindow;
        uint32 ringEpochs;
        uint16 rankedPlaces;
    }

    /// @param register The register of operators a miner must be in to take an operator place; zero for
    ///        a deployment with no operator list
    /// @param places The number of places on each epoch's operator list, each of which is an
    ///        operator credit; zero for no operator list
    /// @param initialDifficulty The operators' difficulty in the first epoch, which is never above
    ///        the signers'
    struct OperatorParams {
        IOperatorRegister register;
        uint16 places;
        uint256 initialDifficulty;
    }

    /// @param seed The value mixed into every puzzle hash of this epoch; zero until it is fixed
    /// @param difficulty The expected number of hashes per solution
    /// @param seedBlock The block whose hash the seed is made from: the block mining for this
    ///        epoch opened in, unless the seed block was moved
    /// @param miningOpenedAt When mining for this epoch opened
    /// @param cutoff When mining was due to close, provided the ranking was full by then; zero until
    ///        the ranking is finalized
    /// @param filledAt When the ranking first became full; zero until it does
    /// @param seats The number of committee seats, the first places of the epoch's draw
    /// @param standbys The number of standby places of the epoch's draw, after the seats
    /// @param finalized True once the ranking can no longer change
    /// @param seeded Whether `seed` is fixed
    /// @param signerShift The logarithm to base two of the signers' difficulty, rounded down: how
    ///        many leading bits of every solution hash under the signers' target are certain to be
    ///        zero. The word of an entry under that target keeps the bits after them
    /// @param operatorShift The same for the operators' difficulty, for the word of an entry that is
    ///        under the operators' target alone. Equal to `signerShift` where there is no operator
    ///        list
    /// @param ranked How many places of its ranking hold a solution
    struct Epoch {
        bytes32 seed;
        uint256 difficulty;
        uint64 seedBlock;
        uint64 miningOpenedAt;
        uint64 cutoff;
        uint64 filledAt;
        uint16 seats;
        uint16 standbys;
        bool finalized;
        bool seeded;
        uint8 signerShift;
        uint8 operatorShift;
        uint16 ranked;
    }

    /// @notice The draw that picks an epoch's committee from the live credit.
    /// @param seedBlock The block whose random value seeds the draw, named when the epoch before
    ///        opened; zero for an epoch with no draw
    /// @param seededAt When the seed was stored, which opens the check-ins; zero until then
    /// @param places How many places the draw has: the epoch's seats and standby places
    /// @param present The picks checked in for and not taken out again, as a bitmap over the picks'
    ///        numbers. The first `places` of them hold the places, in their order
    /// @param seed The draw's seed, as `DrawLib.seed` makes it; zero until it is stored
    struct Draw {
        uint64 seedBlock;
        uint64 seededAt;
        uint16 places;
        uint256 present;
        bytes32 seed;
    }

    /// @param difficulty The expected number of hashes per solution that may take an operator
    ///        place, which is never above the epoch's difficulty for seats
    /// @param filledAt When the operator list first became full; zero until it does
    /// @param places The number of places on the operator list
    /// @param listed How many of them hold a solution
    struct OperatorEpoch {
        uint256 difficulty;
        uint64 filledAt;
        uint16 places;
        uint16 listed;
    }

    /// @notice A ranked solution as its reveal shows it. The contract keeps a word for it
    ///         (`wordsOf`), and whoever needs its fields later hands them in to be checked
    ///         against that word.
    /// @param solutionHash The puzzle hash; lower ranks higher
    /// @param miner The address that claimed and revealed the solution. It owns the place's
    ///        credit, checks in for the picks that land on it, and signs for every place they take
    /// @param keyRoot The root of the list of signing keys the reveal registered, one for each
    ///        draw the credit counts in (KeyListLib); zero for a solution that entered the operator
    ///        list only
    /// @param claimNumber The number of the claim the solution was revealed under, in its epoch;
    ///        zero for an operator's solution revealed with no claim
    struct Entry {
        bytes32 solutionHash;
        address miner;
        bytes32 keyRoot;
        uint64 claimNumber;
    }

    /// @notice A solution as its miner reveals it.
    /// @param nonce The nonce that makes the puzzle hash fall below the target
    /// @param payout The address the solution was mined for
    /// @param keyRoot The root of the list of signing keys the solution's credit signs with, one for
    ///        each draw it counts in, as KeyListLib makes it; zero for an operator's solution that
    ///        is not under the signers' target, which earns no credit that signs
    /// @param claimNumber The number SolutionClaimed gave the miner's claim of the solution; zero
    ///        for an operator's solution that is not under the signers' target, which needs no claim
    struct Solution {
        uint256 nonce;
        address payout;
        bytes32 keyRoot;
        uint32 claimNumber;
    }

    /// @notice One signing key of a credit's list, shown with its path to the list's root.
    /// @param prefix The first byte of the compressed key, 0x02 or 0x03
    /// @param x The key's x coordinate
    /// @param proof The path from the key's leaf to the root, the leaf's sibling first
    struct Key {
        uint8 prefix;
        bytes32 x;
        bytes32[] proof;
    }

    /// @notice A check-in for one pick of a draw, by the owner of the credit it lands on.
    /// @param pick The number of the pick, from zero
    /// @param entry The entry that earned the credit, as its reveal's event shows it
    /// @param key The credit's key for the draw, with its path
    /// @param y The key's y coordinate, whose parity the key's prefix names
    struct CheckIn {
        uint8 pick;
        Entry entry;
        Key key;
        uint256 y;
    }

    // -------------------- Events --------------------

    event MiningOpened(uint64 indexed epoch, uint64 seedBlock, uint256 difficulty, uint16 seats, uint16 standbys);
    event SeedFixed(uint64 indexed epoch, bytes32 seed);
    event SeedBlockMoved(uint64 indexed epoch, uint64 seedBlock);
    /// @notice A claim was taken. `number` is its place in the order the epoch's claims came in,
    ///         from one, which its reveal names.
    event SolutionClaimed(uint64 indexed epoch, bytes32 indexed claimHash, uint64 number);
    /// @notice A solution entered the ranking at `rank`. Its fields here are the entry whose word
    ///         the contract keeps.
    event SolutionRanked(
        uint64 indexed epoch,
        address indexed miner,
        address indexed payout,
        uint256 nonce,
        bytes32 solutionHash,
        bytes32 keyRoot,
        uint64 claimNumber,
        uint256 rank
    );
    /// @notice A solution was revealed under an earlier claim than the one whose entry held it,
    ///         and that entry lost every place it held. `claimNumber` is the losing entry's, which
    ///         its own SolutionRanked or OperatorRanked event names with its miner. The reveal's own
    ///         event follows.
    event SolutionDisplaced(uint64 indexed epoch, bytes32 solutionHash, uint64 claimNumber);
    event RankingFilled(uint64 indexed epoch, uint64 filledAt);
    event RankingFinalized(uint64 indexed epoch, uint256 miningPower, uint64 closedAt);
    /// @notice The seed block of the draw that picks `epoch`'s committee was named.
    event DrawOpened(uint64 indexed epoch, uint64 seedBlock);
    /// @notice The seed of `epoch`'s draw was stored, and its check-ins opened.
    event DrawSeeded(uint64 indexed epoch, bytes32 seed);
    /// @notice `owner` checked in for the pick of `epoch`'s draw that `credit` counts at. The pick takes
    ///         a place unless as many picks before it as there are places are checked in for. The key
    ///         and its path are the credit's key for the epoch, which the place signs with and anyone
    ///         hands in where the ceremony needs it.
    event CheckedIn(
        uint64 indexed epoch, address indexed owner, uint64 credit, uint8 keyPrefix, bytes32 keyX, bytes32[] keyProof
    );
    /// @notice A fault cancelled a credit: the place `place` of the ranking of `epoch`.
    event CreditCancelled(uint64 indexed epoch, uint16 place);
    event OperatorMiningOpened(uint64 indexed epoch, uint256 difficulty, uint16 places);
    /// @notice A solution entered the operator list at `place`. Its entry's key is zero unless
    ///         the same reveal's SolutionRanked event shows one.
    event OperatorRanked(
        uint64 indexed epoch,
        address indexed miner,
        address indexed payout,
        uint256 nonce,
        bytes32 solutionHash,
        uint64 claimNumber,
        uint256 place
    );
    event OperatorListFilled(uint64 indexed epoch, uint64 filledAt);

    // -------------------- Errors --------------------

    error Selection__NotController(address caller);
    error Selection__InvalidParams();
    error Selection__InvalidPlaces(uint16 seats, uint16 standbys);
    error Selection__AlreadyStarted();
    error Selection__NotStarted();
    error Selection__NotMining(uint64 epoch);
    error Selection__MiningClosed(uint64 epoch);
    error Selection__RevealsClosed(uint64 epoch);
    error Selection__NotClaimed(bytes32 claimHash);
    error Selection__RevealTooEarly(bytes32 claimHash);
    error Selection__AboveTarget(bytes32 solutionHash);
    error Selection__DuplicateSolution(bytes32 solutionHash);
    /// @notice No solution of the reveal took a place.
    error Selection__NotRanked();
    error Selection__InvalidKey();
    /// @notice The key shown for `credit` is not its list's key for the draw, or no point with the y
    ///         coordinate handed in.
    error Selection__WrongKey(uint64 credit);
    error Selection__TooManyEntries();
    error Selection__EpochEndNotKnown();
    error Selection__RankingNotFull();
    error Selection__MiningStillOpen(uint64 closesAt);
    error Selection__RevealsStillOpen(uint64 revealsCloseAt);
    error Selection__SeedAlreadyFixed(uint64 epoch);
    error Selection__SeedNotReady(uint64 seedBlock);
    error Selection__SeedBlockOutOfReach(uint64 seedBlock);
    error Selection__SeedBlockInReach(uint64 seedBlock);
    error Selection__NoOperatorList();
    error Selection__NotOwnPayout(address payout);
    /// @notice The miner stands for an operator place and is not in the register of operators, or
    ///         the register says it cannot back a request (`IOperatorRegister.backedSlot`).
    error Selection__NotRegistered(address miner);
    error Selection__NoDraw(uint64 epoch);
    error Selection__BadHeader();
    error Selection__CheckInsClosed(uint64 epoch);
    /// @notice A draw makes no pick of this number.
    error Selection__NoPick(uint256 pick);
    /// @notice An earlier pick of the draw landed on `credit`, which counts at its first pick alone.
    error Selection__PickedBefore(uint64 credit);
    /// @notice A fault cancelled `credit`.
    error Selection__NotLive(uint64 credit);
    error Selection__NotOwner(uint64 credit);
    error Selection__DrawNotSeeded(uint64 epoch);
    error Selection__CheckInsStillOpen(uint64 closesAt);
    /// @notice The entry handed in is not the one the place of `credit` holds.
    error Selection__WrongEntry(uint64 credit);
    /// @notice The storage the epoch had belongs to a later epoch now.
    error Selection__Expired(uint64 epoch);
    /// @notice No credit holds place `rank` of the epoch's draw.
    error Selection__NoPlace(uint64 epoch, uint256 rank);

    // -------------------- Controller functions --------------------

    function start(uint16 seats, uint16 standbys) external;
    function advance(uint16 seats, uint16 standbys, uint256 faults, uint256 lateFaults)
        external
        returns (uint256 available, bool deposits);

    // -------------------- Seed functions --------------------

    function fixSeed() external;
    function moveSeedBlock() external;
    function fixDrawSeed(bytes calldata header) external;

    // -------------------- Miner functions --------------------

    function claim(uint64 epoch, bytes32[] calldata claimHashes) external;
    function reveal(uint64 epoch, Solution[] calldata solutions, bool asOperator) external;
    function checkIn(uint64 epoch, CheckIn[] calldata checkIns) external;

    // -------------------- Views --------------------

    function minerAt(uint64 epoch, uint256 rank) external view returns (address);
    function minersOf(uint64 epoch, uint256 members) external view returns (address[] memory);
    function checkKey(uint64 epoch, uint256 rank, Entry calldata entry, Key calldata key) external view;
    function wordsOf(uint64 epoch, bool operators) external view returns (bytes32[] memory);
    function claimWord(uint256 number) external view returns (bytes32);
    function CONTROLLER() external view returns (address);
    function MIN_EPOCH_TIME() external view returns (uint64);
    function REVEAL_WINDOW() external view returns (uint64);
    function OPERATOR_REGISTER() external view returns (IOperatorRegister);
    function OPERATOR_PLACES() external view returns (uint16);
    function CREDIT_WINDOW() external view returns (uint32);
    function SEED_DISTANCE() external view returns (uint16);
    function SIGNER_PICKS() external view returns (uint16);
    function CHECK_IN_WINDOW() external view returns (uint64);
    function RING_EPOCHS() external view returns (uint32);
    function RANKED_PLACES() external view returns (uint16);
    function miningEpoch() external view returns (uint64);
    function claimCount() external view returns (uint32);
    function creditCancelled(uint64 credit) external view returns (bool);
    function epochInfo(uint64 epoch) external view returns (Epoch memory);
    function target(uint64 epoch) external view returns (uint256);
    function isFull(uint64 epoch) external view returns (bool);
    function miningCutoff() external view returns (uint64);
    function miningClosesAt(uint64 epoch) external view returns (uint64);
    function revealsCloseAt(uint64 epoch) external view returns (uint64);
    function averagePower() external view returns (uint256);
    function operatorEpochInfo(uint64 epoch) external view returns (OperatorEpoch memory);
    function operatorTarget(uint64 epoch) external view returns (uint256);
    function operatorPicks(uint64 epoch, bytes32 seed, uint256 first, uint256 count)
        external
        view
        returns (uint256[] memory operators);
    function averageOperatorPower() external view returns (uint256);
    function drawInfo(uint64 epoch) external view returns (Draw memory);
    function drawnCredits(uint64 epoch) external view returns (uint64[] memory);
}
