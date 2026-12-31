// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IEpochController} from "../../src/interfaces/IEpochController.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {Selection} from "../../src/Selection.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {HandRegister, noOperatorList} from "../utils/HandRegister.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

/// @dev The gas of a view call to `target` with `data`: the called contract's own work, with nothing
///      copied back. The caller pays to decode the result on top, which depends on how much memory
///      it already uses, so a test that has filled its memory would see a larger figure.
function viewGas(address target, bytes memory data) view returns (uint256 used) {
    assembly ("memory-safe") {
        let left := gas()
        let ok := staticcall(gas(), target, add(data, 32), mload(data), 0, 0)
        used := sub(left, gas())
        if iszero(ok) { revert(0, 0) }
    }
}

/// @dev The gas of the calls credit adds, for 20 seats and 10 standbys drawn with 40 picks, with
///      rankings of 40 places and a window of three epochs here. Each test measures one call with the
///      contract's storage cold, as at the start of a transaction. The figures are the call's own
///      execution, without the transaction's base cost or its calldata; `forge test -vv` prints them.
contract CreditGasTest is Test, IEpochController, SelectionBook {
    uint16 internal constant SEATS = 20;
    uint16 internal constant STANDBYS = 10;
    uint256 internal constant PLACES = 30;
    uint16 internal constant RANKED = 40;
    uint32 internal constant WINDOW = 3;
    uint16 internal constant DISTANCE = 5;
    uint16 internal constant PICKS = 40;
    uint64 internal constant CHECK_IN_WINDOW = 600;
    /// @dev One miner for each ranked place, so each owns one credit of every ranking.
    uint256 internal constant MINERS = 40;

    Selection internal selection;

    function _book() internal view override returns (ISelection) {
        return selection;
    }
    bool internal endKnown;
    uint64 internal endAt;

    function epochEnd() external view returns (bool, uint64) {
        return (endKnown, endAt);
    }

    function _miner(uint256 i) internal pure returns (address) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return address(uint160(0x5EED0000 + i));
    }

    /// @dev Each miner reveals one solution, so the ranking holds one place of each.
    function _fill(uint64 epoch) internal {
        bytes32 seed = selection.epochInfo(epoch).seed;
        if (seed == 0) {
            selection.fixSeed();
            seed = selection.epochInfo(epoch).seed;
        }
        uint256 target = selection.target(epoch);
        uint256[] memory nonces = new uint256[](MINERS);
        for (uint256 i = 0; i < MINERS; i++) {
            address miner = _miner(i);
            uint256 nonce = 0;
            while (uint256(keccak256(abi.encode(seed, epoch, miner, nonce))) >= target) nonce++;
            nonces[i] = nonce;
            _sendClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
            _noteClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
        }
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 i = 0; i < MINERS; i++) {
            bytes32 keyRoot = _newKeyRoot(_miner(i));
            vm.prank(_miner(i));
            _sendReveal(epoch, nonces[i], _miner(i), keyRoot, _numberOf(epoch, nonces[i], _miner(i), _miner(i)), false);
            _noteEntry(epoch, nonces[i], _miner(i), _miner(i), keyRoot);
        }
    }

    function _seed(bytes32 random) internal {
        uint64 seedBlock = selection.drawInfo(selection.miningEpoch()).seedBlock;
        if (vm.getBlockNumber() <= seedBlock) vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, random);
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
    }

    /// @dev Every pick of the current draw that a credit counts at is checked in for, a call each.
    function _checkInAll() internal {
        uint64 epoch = selection.miningEpoch();
        uint64[] memory picked = _picks(epoch);
        for (uint256 pick = 0; pick < PICKS; pick++) {
            if (_firstPick(picked, picked[pick]) == pick) _checkInCredit(epoch, picked[pick]);
        }
    }

    /// @dev The three live credits of `owner` in the draw of epoch 4.
    function _creditsOf(address owner) internal view returns (uint64[] memory credits) {
        credits = new uint64[](WINDOW);
        for (uint64 from = 1; from <= WINDOW; from++) {
            ISelection.Entry[] memory ranked = _ranking(from);
            for (uint256 place = 0; place < ranked.length; place++) {
                if (ranked[place].miner == owner) credits[from - 1] = DrawLib.credit(from, place);
            }
        }
    }

    function _open() internal {
        uint64 epoch = selection.miningEpoch();
        endKnown = true;
        endAt = selection.epochInfo(epoch).miningOpenedAt + 600;
        _fill(epoch);
        uint256 at = selection.revealsCloseAt(epoch);
        ISelection.Draw memory d = selection.drawInfo(epoch);
        if (d.seededAt != 0 && d.seededAt + CHECK_IN_WINDOW > at) at = d.seededAt + CHECK_IN_WINDOW;
        if (vm.getBlockTimestamp() < at) vm.warp(at);
        selection.advance(SEATS, STANDBYS, 0, 0);
        endKnown = false;
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Runs past the first window: epoch 4 is being mined, its draw picks from three rankings of
    ///      live credit, 120 credits for 30 places, and the ranking of epoch 4 is full.
    function setUp() public {
        selection = new Selection(
            address(this),
            ISelection.Params({
                minEpochTime: 600,
                fillGoal: 360,
                lateFillTick: 36,
                revealWindow: 120,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 2,
                creditWindow: WINDOW,
                seedDistance: DISTANCE,
                signerPicks: PICKS,
                checkInWindow: CHECK_IN_WINDOW,
                ringEpochs: WINDOW + 3,
                rankedPlaces: RANKED
            }),
            noOperatorList()
        );
        selection.start(SEATS, STANDBYS);
        vm.roll(vm.getBlockNumber() + 1);
        _open();
        for (uint256 e = 2; e <= 3; e++) {
            _seed(keccak256(abi.encode("setup", e)));
            _checkInAll();
            _open();
        }
        _fill(4);
    }

    function test_gas_reveal() public {
        // A fifth ranking's first reveal, after the claim a block earlier.
        endKnown = true;
        endAt = selection.epochInfo(4).miningOpenedAt + 600;
        _seed(keccak256("draw 4"));
        _checkInAll();
        _warpToTheOpeningOfEpochFour();
        selection.advance(SEATS, STANDBYS, 0, 0);
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
        bytes32 seed = selection.epochInfo(5).seed;
        uint256 target = selection.target(5);
        uint256 nonce = 0;
        while (uint256(keccak256(abi.encode(seed, uint64(5), _miner(0), nonce))) >= target) nonce++;
        _sendClaim(5, keccak256(abi.encode(uint64(5), nonce, _miner(0), _miner(0))));
        _noteClaim(5, keccak256(abi.encode(uint64(5), nonce, _miner(0), _miner(0))));
        vm.roll(vm.getBlockNumber() + 1);
        bytes32 keyRoot = _newKeyRoot(_miner(0));
        vm.prank(_miner(0));
        vm.cool(address(selection));
        _sendReveal(5, nonce, _miner(0), keyRoot, _numberOf(5, nonce, _miner(0), _miner(0)), false);
        emit log_named_uint("gas: a reveal that enters the ranking", vm.lastCallGas().gasTotalUsed);
    }

    function test_gas_fixDrawSeed() public {
        uint64 seedBlock = selection.drawInfo(4).seedBlock;
        vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("draw 4"));
        vm.setBlockhash(seedBlock, keccak256(header));
        vm.cool(address(selection));
        selection.fixDrawSeed(header);
        emit log_named_uint(
            "gas: the header post that stores a draw's seed, within 256 blocks", vm.lastCallGas().gasTotalUsed
        );
    }

    function _warpToTheOpeningOfEpochFour() internal {
        uint256 at = selection.revealsCloseAt(4);
        uint256 closed = selection.drawInfo(4).seededAt + CHECK_IN_WINDOW;
        vm.warp(closed > at ? closed : at);
    }

    /// @dev Seeds draw 4 with a random value whose picks land on every one of `credits`.
    function _seedPicking(uint64[] memory credits) internal {
        for (uint256 i = 0;; i++) {
            bytes32 random = keccak256(abi.encode("draw 4", i));
            uint64[] memory picked = _picksWith(DrawLib.seed(random, 4, address(selection)), 4);
            uint256 found = 0;
            while (found < credits.length && _firstPick(picked, credits[found]) != NOT_PICKED) found++;
            if (found == credits.length) return _seed(random);
        }
    }

    /// @dev A check-in looks at every pick before its own, so the last pick's is the dearest.
    function test_gas_checkInForTheFirstPickAndForTheLast() public {
        _seed(keccak256("draw 4"));
        uint64[] memory picked = _picks(4);
        uint256 last = PICKS - 1;
        while (_firstPick(picked, picked[last]) != last) last--;
        uint256[2] memory picks = [0, last];
        for (uint256 i = 0; i < 2; i++) {
            ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
            one[0] = _checkInFor(4, picks[i], picked[picks[i]]);
            vm.prank(one[0].entry.miner);
            vm.cool(address(selection));
            selection.checkIn(4, one);
            emit log_named_uint(
                string.concat("gas: a check-in for pick ", vm.toString(picks[i])), vm.lastCallGas().gasTotalUsed
            );
        }
        assertEq(selection.drawnCredits(4).length, 2);
    }

    function test_gas_checkInForSeveralPicks() public {
        uint64[] memory three = _creditsOf(_miner(7));
        _seedPicking(three);
        uint64[] memory picked = _picks(4);
        ISelection.CheckIn[] memory own = new ISelection.CheckIn[](3);
        for (uint256 i = 0; i < 3; i++) {
            own[i] = _checkInFor(4, _firstPick(picked, three[i]), three[i]);
        }
        vm.prank(_miner(7));
        vm.cool(address(selection));
        selection.checkIn(4, own);
        emit log_named_uint("gas: check-ins for three picks in one call", vm.lastCallGas().gasTotalUsed);
        assertEq(selection.drawnCredits(4).length, 3);
    }

    /// @dev The selection contract's part of an opening whose draw filled every place, and of one that
    ///      takes the credits of five faults out of it as well.
    function test_gas_openingWithEveryPlaceHeld() public {
        _seed(keccak256("draw 4"));
        _checkInAll();
        endKnown = true;
        endAt = selection.epochInfo(4).miningOpenedAt + 600;
        _warpToTheOpeningOfEpochFour();
        uint256 snapshot = vm.snapshotState();
        vm.cool(address(selection));
        (uint256 available,) = selection.advance(SEATS, STANDBYS, 0, 0);
        emit log_named_uint(
            "gas: the selection's part of an opening, with every place held", vm.lastCallGas().gasTotalUsed
        );
        assertEq(available, (uint256(1) << PLACES) - 1);
        vm.revertToState(snapshot);
        vm.cool(address(selection));
        selection.advance(SEATS, STANDBYS, 0x1f, 0);
        emit log_named_uint("gas: the same, with five faults handed over", vm.lastCallGas().gasTotalUsed);
    }
}

/// @dev The gas of mining one epoch's operator list: each place is a solution over the signers'
///      target, revealed in one call with no claim. Each call runs as a transaction of its own, so
///      its figure is a whole transaction's gas, the base cost and the calldata in it. The epoch is
///      the first, so every word it writes is fresh. The list of 5 places is the design's and the
///      list of 100 the testnets'.
contract OperatorMiningGasTest is Test, IEpochController, SelectionBook {
    /// @dev The selection contract the latest list was mined on.
    ISelection internal mined;

    function _book() internal view override returns (ISelection) {
        return mined;
    }

    function epochEnd() external pure returns (bool, uint64) {
        return (false, 0);
    }

    /// @dev Mines every place of a fresh operator list of `places`, one operator a place, and adds
    ///      up the calls' gas.
    function _mineList(uint16 places) internal returns (uint256 total) {
        HandRegister register = new HandRegister();
        Selection selection = new Selection(
            address(this),
            ISelection.Params({
                minEpochTime: 600,
                fillGoal: 360,
                lateFillTick: 36,
                revealWindow: 120,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 64,
                creditWindow: 1,
                seedDistance: 5,
                signerPicks: 40,
                checkInWindow: 600,
                ringEpochs: 4,
                rankedPlaces: 40
            }),
            ISelection.OperatorParams({register: register, places: places, initialDifficulty: 1})
        );
        mined = selection;
        selection.start(20, 20);
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
        bytes32 seed = selection.epochInfo(1).seed;
        uint256 operatorTarget = selection.operatorTarget(1);
        uint256 target = selection.target(1);
        for (uint256 i = 0; i < places; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            address op = address(uint160(0x0BE60000 + i));
            register.add(op, bytes32(i + 1));
            uint256 nonce = 0;
            while (true) {
                uint256 hash = uint256(keccak256(abi.encode(seed, uint64(1), op, nonce)));
                if (hash < operatorTarget && hash >= target) break;
                nonce++;
            }
            vm.prank(op);
            _sendReveal(1, nonce, op, bytes32(0), 0, true);
            total += vm.lastCallGas().gasTotalUsed;
            _noteEntry(1, nonce, op, op, bytes32(0));
        }
        assertEq(_operatorList(1).length, places);
    }

    /// forge-config: default.isolate = true
    function test_gas_anEpochOfOperatorMiningAtFiveAndAHundredPlaces() public {
        uint256 five = _mineList(5);
        uint256 hundred = _mineList(100);
        emit log_named_uint("gas: mining an operator list of 5 places", five);
        emit log_named_uint("gas: the same, for each place of 5", five / 5);
        emit log_named_uint("gas: mining an operator list of 100 places", hundred);
        emit log_named_uint("gas: the same, for each place of 100", hundred / 100);
    }
}
