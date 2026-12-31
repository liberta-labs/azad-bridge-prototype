// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

/// @title DrawLib
/// @notice The draw of an epoch's committee from credit (SPEC.md section 8, settled): its seed,
///         made from the random value of a block named in advance, and the credits its picks land
///         on. Every live credit has the same chance in every pick. Operators are picked from their
///         credit the same way, from a seed of their own.
/// @dev A credit is named by one number, `credit(epoch, place)`: the epoch whose finalized ranking
///      earned it in the high bits, and its place in that ranking in the low 16. Places are fewer
///      than 2^16, and epochs fewer than 2^48 for as long as the chain lasts.
///
///      Every input is ABI-encoded, so the off-chain tools hash the same bytes, and inputs of
///      different kinds can never share an encoding.
library DrawLib {
    // -------------------- Constants --------------------
    /// @dev How many low bits of a credit's number hold its place.
    uint256 internal constant PLACE_BITS = 16;
    /// @dev Keeps a draw's seed apart from the mining puzzle's seed, which hashes a block hash with
    ///      the same epoch and contract.
    bytes32 internal constant SEED_TAG = keccak256("azad-btc/draw");

    // -------------------- Functions --------------------

    /// @notice The seed of an epoch's draw.
    /// @dev The epoch and the contract are mixed in so that no two draws and no two deployments
    ///      share a seed, though every contract on a chain reads the same random value.
    /// @param random The random value of the draw's seed block, the header field Ethereum names
    ///        prevRandao
    /// @param epoch The epoch whose committee the draw picks
    /// @param selection The contract holding the draw
    function seed(bytes32 random, uint64 epoch, address selection) internal pure returns (bytes32) {
        return keccak256(abi.encode(SEED_TAG, random, epoch, selection));
    }

    /// @notice The random value of pick number `at` drawn from `pickSeed`, which says where it lands:
    ///         keccak256(abi.encode(pickSeed, at)).
    function pick(bytes32 pickSeed, uint256 at) internal pure returns (uint256 random) {
        assembly ("memory-safe") {
            mstore(0x00, pickSeed)
            mstore(0x20, at)
            random := keccak256(0x00, 0x40)
        }
    }

    /// @notice Where pick number `at` drawn from `pickSeed` lands: a place of one of the lists of
    ///         `places` places of `window` epochs in a row, every place with the same chance.
    /// @param pickSeed What the picks are drawn from
    /// @param at The number of the pick
    /// @param oldest The first of the epochs
    /// @param window How many epochs there are
    /// @param places How many places each epoch's list has
    /// @return from The epoch of the list
    /// @return place The place on it
    function landing(bytes32 pickSeed, uint256 at, uint256 oldest, uint256 window, uint256 places)
        internal
        pure
        returns (uint256 from, uint256 place)
    {
        uint256 random = pick(pickSeed, at);
        // The place comes from the value's high half alone, and whatever that is, the low half spreads
        // the epochs evenly. An epoch is far too small for the sum to overflow.
        unchecked {
            from = oldest + random % window;
            place = (random >> 128) % places;
        }
    }

    /// @notice The first of the picks drawn from `pickSeed` that lands on place `place` of the list of
    ///         epoch `from`, as `landing` says it, of those below `end`. Returns `end` when none does.
    /// @dev Every check-in runs this over all the picks before its own. It goes from the last to the first
    ///      and keeps the lowest it finds, which leaves the loop a single number to carry.
    /// @param pickSeed What the picks are drawn from
    /// @param end How many picks to look at
    /// @param oldest The first of the epochs picked from
    /// @param window How many epochs there are, at least one
    /// @param places How many places each epoch's list has, at least one
    /// @param from The epoch of the list asked about. No pick lands on one outside the window
    /// @param place A place of its list
    function firstOn(
        bytes32 pickSeed,
        uint256 end,
        uint256 oldest,
        uint256 window,
        uint256 places,
        uint256 from,
        uint256 place
    ) internal pure returns (uint256 first) {
        first = end;
        assembly ("memory-safe") {
            let offset := sub(from, oldest)
            mstore(0x00, pickSeed)
            for { let at := end } at {} {
                at := sub(at, 1)
                mstore(0x20, at)
                if eq(mod(keccak256(0x00, 0x40), window), offset) {
                    if eq(mod(shr(128, keccak256(0x00, 0x40)), places), place) { first := at }
                }
            }
        }
    }

    /// @notice The number that names the credit of place `place` in the finalized ranking, or
    ///         operator list, of epoch `epoch`.
    function credit(uint64 epoch, uint256 place) internal pure returns (uint64) {
        // A place is below 2^16 and an epoch below 2^48, so the two fit 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64((uint256(epoch) << PLACE_BITS) | place);
    }

    /// @notice The epoch and the place a credit's number names.
    function parts(uint64 creditNumber) internal pure returns (uint64 epoch, uint256 place) {
        epoch = creditNumber >> PLACE_BITS;
        place = creditNumber & ((uint256(1) << PLACE_BITS) - 1);
    }
}
