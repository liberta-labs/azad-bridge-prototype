// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IEpochController} from "../../src/interfaces/IEpochController.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {BlockHeaderLib} from "../../src/libraries/BlockHeaderLib.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";
import {Selection} from "../../src/Selection.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {noOperatorList} from "../utils/HandRegister.sol";
import {HistoryStandIn} from "../utils/HistoryStandIn.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";
import {PooledSelection} from "./SelectionTest.t.sol";

/// @dev What the credit tests share. The test contract is the controller: it starts and advances
///      epochs, and Selection asks it when the epoch being signed ends. Mining is done in the test
///      itself, at a difficulty low enough that a solution takes a handful of hashes, by four
///      miners in turn. A draw's seed comes from a header built here, whose hash the test gives
///      the chain for the seed block, and so do its picks. They are many for the few credits live
///      here, so most draws land on every one of them.
abstract contract CreditFixture is Test, IEpochController, SelectionBook {
    Selection internal selection;

    function _book() internal view override returns (ISelection) {
        return selection;
    }

    bool internal endKnown;
    uint64 internal endAt;

    uint16 internal constant SEATS = 3;
    uint16 internal constant STANDBYS = 2;
    uint256 internal constant PLACES = 5;
    uint256 internal constant ALL_PLACES = (uint256(1) << PLACES) - 1;
    uint64 internal constant MIN_EPOCH_TIME = 600;
    uint64 internal constant REVEAL_WINDOW = 120;
    uint32 internal constant WINDOW = 3;
    uint16 internal constant DISTANCE = 5;
    uint16 internal constant PICKS = 40;
    uint64 internal constant CHECK_IN_WINDOW = 60;

    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    address internal constant DAVE = address(0xDA7E);

    mapping(address => uint256) internal nextNonce;

    function epochEnd() external view returns (bool known, uint64 end) {
        return (endKnown, endAt);
    }

    function _params(uint32 window) internal pure returns (ISelection.Params memory) {
        return ISelection.Params({
            minEpochTime: MIN_EPOCH_TIME,
            fillGoal: 360,
            lateFillTick: 36,
            revealWindow: REVEAL_WINDOW,
            powerWindow: 50,
            maxStepBps: 1000,
            initialDifficulty: 4,
            creditWindow: window,
            seedDistance: DISTANCE,
            signerPicks: PICKS,
            checkInWindow: CHECK_IN_WINDOW,
            ringEpochs: window + 3,
            rankedPlaces: SEATS + STANDBYS
        });
    }

    function _deploy(uint32 window) internal returns (Selection) {
        return new Selection(address(this), _params(window), noOperatorList());
    }

    function _miners() internal pure returns (address[4] memory) {
        return [ALICE, BOB, CAROL, DAVE];
    }

    // -------------------- mining --------------------

    function _seed(uint64 epoch) internal view returns (bytes32) {
        ISelection.Epoch memory e = selection.epochInfo(epoch);
        if (e.seed != bytes32(0)) return e.seed;
        return keccak256(abi.encode(blockhash(e.seedBlock), epoch, address(selection)));
    }

    /// @dev Mines, claims and reveals `miner`'s next solution, for its own address, into a ranking
    ///      that is not full.
    function _revealNext(address miner, uint64 epoch) internal {
        _revealWith(miner, epoch, _newKeyRoot(miner));
    }

    /// @dev Reveals `miner`'s next solution of `epoch` with the list under `keyRoot`.
    function _revealWith(address miner, uint64 epoch, bytes32 keyRoot) internal {
        bytes32 seed = _seed(epoch);
        uint256 target = selection.target(epoch);
        uint256 nonce = nextNonce[miner];
        while (uint256(keccak256(abi.encode(seed, epoch, miner, nonce))) >= target) nonce++;
        nextNonce[miner] = nonce + 1;
        vm.prank(miner);
        _sendClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
        _noteClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
        vm.roll(vm.getBlockNumber() + 1);
        uint32 number = _numberOf(epoch, nonce, miner, miner);
        vm.prank(miner);
        _sendReveal(epoch, nonce, miner, keyRoot, number, false);
        _noteEntry(epoch, nonce, miner, miner, keyRoot);
    }

    function _fill(uint64 epoch) internal {
        address[4] memory miners = _miners();
        for (uint256 i = 0; !selection.isFull(epoch); i++) {
            _revealNext(miners[i % 4], epoch);
        }
    }

    function _start() internal {
        selection.start(SEATS, STANDBYS);
        vm.roll(vm.getBlockNumber() + 1);
    }

    // -------------------- the draw --------------------

    /// @dev Stores the seed of the current draw from a header for its seed block with the random
    ///      value `random`, once the chain is past that block.
    function _seedDraw(bytes32 random) internal {
        uint64 seedBlock = selection.drawInfo(selection.miningEpoch()).seedBlock;
        if (vm.getBlockNumber() <= seedBlock) vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, random);
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
    }

    /// @dev Every miner checks in for every pick of the current draw that one of its credits counts at,
    ///      all in one call.
    function _checkInAll() internal {
        uint64 epoch = selection.miningEpoch();
        uint64[] memory picked = _picks(epoch);
        address[4] memory miners = _miners();
        for (uint256 i = 0; i < 4; i++) {
            ISelection.CheckIn[] memory own = _checkInsOf(epoch, picked, miners[i]);
            if (own.length == 0) continue;
            vm.prank(miners[i]);
            selection.checkIn(epoch, own);
        }
    }

    /// @dev `owner`'s check-ins in a draw whose picks landed on `picked`: for each of its credits that is
    ///      not cancelled, at the first pick on it, in the order of the picks.
    function _checkInsOf(uint64 epoch, uint64[] memory picked, address owner)
        internal
        view
        returns (ISelection.CheckIn[] memory own)
    {
        own = new ISelection.CheckIn[](picked.length);
        uint256 count = 0;
        for (uint256 pick = 0; pick < picked.length; pick++) {
            if (_firstPick(picked, picked[pick]) != pick || selection.creditCancelled(picked[pick])) continue;
            if (_entryOfCredit(picked[pick], false).miner != owner) continue;
            own[count++] = _checkInFor(epoch, pick, picked[pick]);
        }
        assembly ("memory-safe") {
            mstore(own, count)
        }
    }

    /// @dev Fills the ranking being mined, waits for its reveals and for the draw's check-ins to
    ///      close, and finalizes it, handing over `faults`.
    function _open(uint256 faults) internal returns (uint256 available, bool deposits) {
        uint64 epoch = selection.miningEpoch();
        if (!endKnown) {
            endKnown = true;
            endAt = selection.epochInfo(epoch).miningOpenedAt + MIN_EPOCH_TIME;
        }
        _fill(epoch);
        uint256 at = selection.revealsCloseAt(epoch);
        ISelection.Draw memory d = selection.drawInfo(epoch);
        if (d.seededAt != 0 && d.seededAt + CHECK_IN_WINDOW > at) at = d.seededAt + CHECK_IN_WINDOW;
        if (vm.getBlockTimestamp() < at) vm.warp(at);
        (available, deposits) = selection.advance(SEATS, STANDBYS, faults, 0);
        endKnown = false;
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev One whole epoch change: the current draw seeded from `random` and every pick checked in
    ///      for, when the epoch has a draw, and then the opening.
    function _epoch(bytes32 random, uint256 faults) internal returns (uint256 available, bool deposits) {
        if (selection.drawInfo(selection.miningEpoch()).seedBlock != 0) {
            _seedDraw(random);
            _checkInAll();
        }
        return _open(faults);
    }

    /// @dev Those of `credits` that a draw whose picks landed on `picked` picked, each once, in the order
    ///      of the picks they count at, worked out apart from the contract.
    function _inPickOrder(uint64[] memory picked, uint64[] memory credits)
        internal
        pure
        returns (uint64[] memory ordered)
    {
        ordered = new uint64[](picked.length);
        uint256 count = 0;
        for (uint256 pick = 0; pick < picked.length; pick++) {
            if (_firstPick(picked, picked[pick]) != pick) continue;
            for (uint256 i = 0; i < credits.length; i++) {
                if (credits[i] != picked[pick]) continue;
                ordered[count++] = credits[i];
                break;
            }
        }
        assembly ("memory-safe") {
            mstore(ordered, count)
        }
    }

    /// @dev The draw of `epoch` gives its places to the first of `present`, in that order.
    function _assertPlaces(uint64 epoch, uint64[] memory present) internal view {
        uint64[] memory drawn = selection.drawnCredits(epoch);
        assertEq(drawn.length, present.length < PLACES ? present.length : PLACES);
        for (uint256 rank = 0; rank < drawn.length; rank++) {
            assertEq(drawn[rank], present[rank]);
            assertEq(selection.minerAt(epoch, rank), _entryOfCredit(present[rank], false).miner);
        }
    }

    /// @dev Every credit of the rankings of the first `epochs` epochs.
    function _creditsOfTheFirst(uint64 epochs) internal pure returns (uint64[] memory credits) {
        credits = new uint64[](epochs * PLACES);
        for (uint256 i = 0; i < credits.length; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            credits[i] = DrawLib.credit(uint64(1 + i / PLACES), i % PLACES);
        }
    }

    /// @dev A random value that gives the draw of `epoch` picks on every one of `credits`.
    function _randomPicking(uint64 epoch, uint64[] memory credits) internal view returns (bytes32 random) {
        for (uint256 i = 0;; i++) {
            random = keccak256(abi.encode("a draw that picks them", i));
            uint64[] memory picked = _picksWith(DrawLib.seed(random, epoch, address(selection)), epoch);
            if (_inPickOrder(picked, credits).length == credits.length) return random;
        }
    }

    function _one(uint64 credit) internal pure returns (uint64[] memory one) {
        one = new uint64[](1);
        one[0] = credit;
    }

    function _positionOf(uint64[] memory list, uint64 credit) internal pure returns (uint256) {
        return _firstPick(list, credit);
    }
}

contract CreditTest is CreditFixture {
    /// @dev A block header from a local Anvil node, as the node encodes it: the 21 fields of a
    ///      Prague header, which hash to the block's hash.
    bytes internal constant REAL_HEADER =
        hex"f9025da032ca463a39460fc5d8a20151ca598cf2479ae2c1cf13411f4fb5a4de896b7790a01dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347940000000000000000000000000000000000000000a05bee3203f3b196e5132a5f55bc84eb9c7accaaa31e8efd7271b8576b252dc59fa056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421b9010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000808206bf8401c9c38080846b1f4ef780a05d7bedd5fd71025fa1a3fc143b7a7aa4c53b8be30a6aba0132dc78ef34e6173d88000000000000000007a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b4218080a00000000000000000000000000000000000000000000000000000000000000000a0e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    uint64 internal constant REAL_NUMBER = 1727;
    bytes32 internal constant REAL_HASH = 0x6c20eed6575e7d8d65eb7af5c40e618750a7d264321b348ca379cafd1cee8a52;
    bytes32 internal constant REAL_RANDOM = 0x5d7bedd5fd71025fa1a3fc143b7a7aa4c53b8be30a6aba0132dc78ef34e6173d;

    function setUp() public {
        selection = _deploy(WINDOW);
    }

    // -------------------- settings --------------------

    function test_constructor_checksTheCreditSettings() public {
        ISelection.Params memory params = _params(WINDOW);
        params.seedDistance = 0;
        _expectInvalid(params);
        // The block after the opening's has a random value the opening block's proposer knows.
        params.seedDistance = 1;
        _expectInvalid(params);
        params.seedDistance = 2;
        assertEq(new Selection(address(this), params, noOperatorList()).SEED_DISTANCE(), 2);
        params = _params(WINDOW);
        params.checkInWindow = 0;
        _expectInvalid(params);
        // Credit is not optional.
        _expectInvalid(_params(0));
        // The rankings' storage holds the draws that count a ranking's credit, the ceremony of the
        // last of them and the epoch after it.
        params = _params(WINDOW);
        params.ringEpochs = WINDOW + 2;
        _expectInvalid(params);
        params.ringEpochs = WINDOW + 3;
        assertEq(new Selection(address(this), params, noOperatorList()).RING_EPOCHS(), WINDOW + 3);

        assertEq(selection.CREDIT_WINDOW(), WINDOW);
        assertEq(selection.SEED_DISTANCE(), DISTANCE);
        assertEq(selection.SIGNER_PICKS(), PICKS);
        assertEq(selection.CHECK_IN_WINDOW(), CHECK_IN_WINDOW);
    }

    /// @dev A draw keeps a bit for each pick in one word, which has room for 120.
    function test_constructor_takesOneTo120Picks() public {
        ISelection.Params memory params = _params(WINDOW);
        params.signerPicks = 0;
        _expectInvalid(params);
        params.signerPicks = 121;
        _expectInvalid(params);
        params.signerPicks = 120;
        assertEq(new Selection(address(this), params, noOperatorList()).SIGNER_PICKS(), 120);
    }

    function _expectInvalid(ISelection.Params memory params) internal {
        vm.expectRevert(ISelection.Selection__InvalidParams.selector);
        this.build(params);
    }

    /// @dev Deploys in a call of its own, so that a deployment a test expects to fail ends that call alone.
    function build(ISelection.Params memory params) external returns (Selection) {
        return new Selection(address(this), params, noOperatorList());
    }

    /// @dev Each place takes a pick of its own, so a draw with fewer picks than places could never fill.
    function test_start_refusesMorePlacesThanTheDrawHasPicks() public {
        ISelection.Params memory params = _params(WINDOW);
        params.signerPicks = uint16(PLACES);
        selection = new Selection(address(this), params, noOperatorList());
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__InvalidPlaces.selector, SEATS, STANDBYS + 1));
        selection.start(SEATS, STANDBYS + 1);
        _start();
        assertEq(selection.miningEpoch(), 1);
        _fill(1);
        endKnown = true;
        endAt = selection.epochInfo(1).miningOpenedAt + MIN_EPOCH_TIME;
        vm.warp(selection.revealsCloseAt(1));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__InvalidPlaces.selector, SEATS + 1, STANDBYS));
        selection.advance(SEATS + 1, STANDBYS, 0, 0);
        selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(selection.drawInfo(2).places, PLACES);
    }

    // -------------------- the record --------------------

    function test_record_eachPlaceOfAFinalizedRankingIsACreditWithItsOwnerAndKeys() public {
        _start();
        _open(0);
        ISelection.Entry[] memory ranked = _ranking(1);
        assertEq(ranked.length, PLACES);
        for (uint256 place = 0; place < PLACES; place++) {
            assertTrue(ranked[place].miner != address(0));
            assertTrue(ranked[place].keyRoot != bytes32(0));
        }
        // The record lasts until a later epoch takes its storage, RING_EPOCHS after it: through
        // the window, the ceremony of the last draw that counts it and the epoch after.
        for (uint256 i = 0; i < WINDOW + 1; i++) {
            _epoch(keccak256(abi.encode("random", i)), 0);
        }
        assertEq(selection.miningEpoch(), WINDOW + 3);
        ISelection.Entry[] memory later = _ranking(1);
        for (uint256 place = 0; place < PLACES; place++) {
            assertEq(later[place].keyRoot, ranked[place].keyRoot);
            assertEq(later[place].miner, ranked[place].miner);
        }
        _epoch(keccak256("the epoch that takes epoch 1's storage"), 0);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__Expired.selector, uint64(1)));
        selection.wordsOf(1, false);
    }

    // -------------------- keys --------------------

    /// @dev A credit's key for a draw is the one at the draw's place in its list: the first for the
    ///      draw after its ranking. The check-in's event shows the key with its path.
    function test_checkIn_showsTheCreditsKeyForTheDrawWithItsPath() public {
        _start();
        _open(0);
        _seedDraw(keccak256("draw 2"));
        uint64 credit = DrawLib.credit(1, 0);
        uint256 pick = _firstPick(_picks(2), credit);
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, pick, credit);
        ISelection.Key memory key = one[0].key;
        assertEq(key.x, _keyAt(one[0].entry.keyRoot, 0).x);
        vm.expectEmit(address(selection));
        emit ISelection.CheckedIn(2, one[0].entry.miner, credit, key.prefix, key.x, key.proof);
        vm.prank(one[0].entry.miner);
        selection.checkIn(2, one);
        assertEq(selection.drawnCredits(2).length, 1);
        assertEq(selection.drawInfo(2).present, uint256(1) << pick);
        selection.checkKey(2, 0, one[0].entry, key);
    }

    function test_checkIn_refusesAKeyOfAnotherDrawABrokenPathAndNoPoint() public {
        _start();
        _open(0);
        _seedDraw(keccak256("draw 2"));
        uint64 credit = DrawLib.credit(1, 0);
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, _firstPick(_picks(2), credit), credit);
        bytes32 root = one[0].entry.keyRoot;
        vm.startPrank(one[0].entry.miner);
        // The list's second key is for draw 3.
        one[0].key = _keyAt(root, 1);
        one[0].y = _yOf(one[0].key);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, credit));
        selection.checkIn(2, one);
        // The right key with its path cut short.
        one[0].key = _keyAt(root, 0);
        one[0].y = _yOf(one[0].key);
        bytes32[] memory short = new bytes32[](one[0].key.proof.length - 1);
        for (uint256 i = 0; i < short.length; i++) {
            short[i] = one[0].key.proof[i];
        }
        one[0].key.proof = short;
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, credit));
        selection.checkIn(2, one);
        // An x coordinate that is no point.
        one[0].key = _keyAt(root, 0);
        one[0].key.x = bytes32(uint256(5));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, credit));
        selection.checkIn(2, one);
        vm.stopPrank();
        assertEq(selection.drawInfo(2).present, 0);
    }

    /// @dev In its second draw a credit shows the second key of its list: not the first, which was for the
    ///      draw before, and not the third, which is for the next.
    function test_checkIn_refusesTheKeysOfTheDrawsBeforeAndAfter() public {
        _start();
        _open(0);
        _epoch(keccak256("draw 2"), 0);
        uint64 credit = DrawLib.credit(1, 0);
        _seedDraw(_randomPicking(3, _one(credit)));
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(3, _firstPick(_picks(3), credit), credit);
        ISelection.Key memory own = one[0].key;
        vm.startPrank(one[0].entry.miner);
        for (uint256 at = 0; at < WINDOW; at += 2) {
            one[0].key = _keyAt(one[0].entry.keyRoot, at);
            one[0].y = _yOf(one[0].key);
            assertNotEq(one[0].key.x, own.x);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, credit));
            selection.checkIn(3, one);
        }
        (one[0].key, one[0].y) = (own, _yOf(own));
        selection.checkIn(3, one);
        vm.stopPrank();
        _assertPlaces(3, _one(credit));
    }

    /// @dev A miner can register anything in its list. A key that is no point has the right path, and it
    ///      would leave a committee it sat on with no key to sign with, so it cannot be checked in with,
    ///      whatever y coordinate it comes with.
    function testFuzz_checkIn_refusesAKeyRegisteredThatIsNoPoint(uint256 y) public {
        bytes32 noPoint = bytes32(uint256(5));
        ISelection.CheckIn[] memory one = _checkInWithKey(2, noPoint);
        assertEq(one[0].key.x, noPoint);
        uint256[4] memory ys = [y, 0, Secp256k1Lib.GY, Secp256k1Lib.P - Secp256k1Lib.GY];
        for (uint256 i = 0; i < ys.length; i++) {
            one[0].y = ys[i];
            _expectWrongKey(one);
        }
    }

    /// @dev A key's y coordinate comes with it. The right key is taken with its own y alone: not with the
    ///      other point of its x, which has the other parity, nor with any y that is no point's.
    function testFuzz_checkIn_takesAKeyWithItsOwnYAlone(uint256 other) public {
        (uint8 prefix, bytes32 x) = _freshKey();
        ISelection.CheckIn[] memory one = _checkInWithKey(prefix, x);
        uint256 own = one[0].y;
        assertTrue(own != 0 && own & 1 == prefix & 1);
        vm.assume(other != own);
        uint256[4] memory ys = [other, 0, Secp256k1Lib.P - own, own ^ 2];
        for (uint256 i = 0; i < ys.length; i++) {
            one[0].y = ys[i];
            _expectWrongKey(one);
        }
        one[0].y = own;
        vm.prank(ALICE);
        selection.checkIn(2, one);
        assertEq(selection.drawnCredits(2).length, 1);
    }

    /// @dev A list can hold an x coordinate of the curve under a prefix that names no parity. No y makes
    ///      a point of it.
    function test_checkIn_refusesAKeyRegisteredUnderAnotherPrefix() public {
        ISelection.CheckIn[] memory one = _checkInWithKey(4, bytes32(Secp256k1Lib.GX));
        uint256[3] memory ys = [uint256(0), Secp256k1Lib.GY, Secp256k1Lib.P - Secp256k1Lib.GY];
        for (uint256 i = 0; i < ys.length; i++) {
            one[0].y = ys[i];
            _expectWrongKey(one);
        }
    }

    /// @dev Draw 2 with a pick on a credit of Alice's whose list holds the key given at the draw's place,
    ///      and her check-in for it.
    function _checkInWithKey(uint8 prefix, bytes32 x) internal returns (ISelection.CheckIn[] memory one) {
        _start();
        bytes32 root = _keyList(ALICE, WINDOW, 0, prefix, x);
        _revealWith(ALICE, 1, root);
        _open(0);
        uint64 credit = _creditWith(1, root);
        _seedDraw(_randomPicking(2, _one(credit)));
        one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, _firstPick(_picks(2), credit), credit);
    }

    /// @dev Alice's check-in `one` of draw 2 is refused for the key it shows.
    function _expectWrongKey(ISelection.CheckIn[] memory one) internal {
        uint64 credit = _picks(2)[one[0].pick];
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, credit));
        selection.checkIn(2, one);
    }

    /// @dev A miner that registers a root copied from another's reveal can show none of its keys, so
    ///      it cannot put another miner's key at a place of its own.
    function test_checkIn_aRootCopiedFromAnotherMinerShowsNoKey() public {
        _start();
        bytes32 root = _newKeyRoot(ALICE);
        _revealWith(ALICE, 1, root);
        _revealWith(BOB, 1, root);
        _open(0);
        uint64[] memory both = new uint64[](2);
        uint256 count = 0;
        for (uint256 place = 0; place < PLACES; place++) {
            if (_entryAt(1, place).keyRoot == root) both[count++] = DrawLib.credit(1, place);
        }
        assertEq(count, 2);
        _seedDraw(_randomPicking(2, both));
        uint64[] memory picked = _picks(2);
        for (uint256 i = 0; i < 2; i++) {
            ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
            one[0] = _checkInFor(2, _firstPick(picked, both[i]), both[i]);
            vm.prank(one[0].entry.miner);
            if (one[0].entry.miner == BOB) {
                vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, both[i]));
            }
            selection.checkIn(2, one);
        }
        assertEq(selection.drawnCredits(2).length, 1);
        assertEq(_drawnAt(2, 0).miner, ALICE);
    }

    // -------------------- one key shown twice --------------------

    /// @dev Draw 3 with two credits that show one key there: Alice's list of ranking 1 and Bob's of
    ///      ranking 2 hold it at the draw's place. Six credits check in for the draw's five places, and
    ///      these two are among the first five. Returns the picks the two count at, the earlier first,
    ///      and the six credits in the order of their picks.
    function _drawWithAKeyShownTwice() internal returns (uint256 first, uint256 second, uint64[] memory present) {
        _start();
        (uint8 prefix, bytes32 x) = _freshKey();
        bytes32 alicesRoot = _keyList(ALICE, WINDOW, 1, prefix, x);
        bytes32 bobsRoot = _keyList(BOB, WINDOW, 0, prefix, x);
        _revealWith(ALICE, 1, alicesRoot);
        _open(0);
        _epochWithFill(keccak256("draw 2"), BOB, bobsRoot);
        uint64 alices = _creditWith(1, alicesRoot);
        uint64 bobs = _creditWith(2, bobsRoot);
        uint64[] memory six = _sixWith(alices, bobs);
        bytes32 random;
        uint64[] memory picked;
        for (uint256 i = 0;; i++) {
            random = keccak256(abi.encode("one key twice", i));
            picked = _picksWith(DrawLib.seed(random, 3, address(selection)), 3);
            present = _inPickOrder(picked, six);
            if (present.length == 6 && present[5] != alices && present[5] != bobs) break;
        }
        _seedDraw(random);
        for (uint256 i = 0; i < six.length; i++) {
            assertTrue(_checkInCredit(3, six[i]));
        }
        _assertPlaces(3, present);
        (first, second) = (_firstPick(picked, alices), _firstPick(picked, bobs));
        if (first > second) (first, second) = (second, first);
    }

    /// @dev The current draw seeded from `random` and checked in for, a solution of `miner`'s with the
    ///      list under `keyRoot` in the ranking being mined, and the opening.
    function _epochWithFill(bytes32 random, address miner, bytes32 keyRoot) internal {
        _seedDraw(random);
        _checkInAll();
        _revealWith(miner, selection.miningEpoch(), keyRoot);
        _open(0);
    }

    /// @dev `present` without the credit at `at`.
    function _without(uint64[] memory present, uint64 credit) internal pure returns (uint64[] memory left) {
        left = new uint64[](present.length - 1);
        uint256 count = 0;
        for (uint256 i = 0; i < present.length; i++) {
            if (present[i] != credit) left[count++] = present[i];
        }
    }

    /// @dev Both picks that show one key hold their places, and the epoch opens with every place held. Each
    ///      place's key is taken with the place's own entry and path alone, and no credit is cancelled.
    function test_checkIn_twoPicksThatShowOneKeyBothHoldTheirPlaces() public {
        (uint256 first, uint256 second, uint64[] memory present) = _drawWithAKeyShownTwice();
        uint64[] memory picked = _picks(3);
        (uint256 available,) = _open(0);
        assertEq(available, ALL_PLACES);
        _assertPlaces(3, present);
        uint256 a = _positionOf(selection.drawnCredits(3), picked[first]);
        uint256 b = _positionOf(selection.drawnCredits(3), picked[second]);
        (ISelection.Key memory keyOfA, ISelection.Key memory keyOfB) = (_drawnKeyAt(3, a), _drawnKeyAt(3, b));
        assertEq(keyOfA.x, keyOfB.x);
        assertEq(keyOfA.prefix, keyOfB.prefix);
        selection.checkKey(3, a, _drawnAt(3, a), keyOfA);
        selection.checkKey(3, b, _drawnAt(3, b), keyOfB);
        ISelection.Entry memory entryOfB = _drawnAt(3, b);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, picked[first]));
        selection.checkKey(3, a, entryOfB, keyOfB);
        // The two lists hold the key at different positions, so neither's path is good for the other.
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongKey.selector, picked[second]));
        selection.checkKey(3, b, entryOfB, keyOfA);
        assertFalse(selection.creditCancelled(picked[first]));
        assertFalse(selection.creditCancelled(picked[second]));
    }

    /// @dev A fault of one of two places that hold one key cancels the credit behind that place. The other's
    ///      credit stays, and takes its place in the next draw.
    function testFuzz_advance_aFaultOfOneOfTwoPlacesWithOneKeyLeavesTheOther(bool later) public {
        (uint256 first, uint256 second,) = _drawWithAKeyShownTwice();
        uint64[] memory picked = _picks(3);
        (uint64 faulted, uint64 other) = later ? (picked[second], picked[first]) : (picked[first], picked[second]);
        _open(0);
        uint64[] memory both = new uint64[](2);
        (both[0], both[1]) = (faulted, other);
        _seedDraw(_randomPicking(4, both));
        assertTrue(_checkInCredit(4, faulted));
        assertTrue(_checkInCredit(4, other));
        _open(uint256(1) << _positionOf(selection.drawnCredits(3), faulted));
        assertTrue(selection.creditCancelled(faulted));
        assertFalse(selection.creditCancelled(other));
        _assertPlaces(4, _one(other));
    }

    /// @dev Whichever of a draw's picks show one key, each holds its place and its key is taken there.
    function testFuzz_checkIn_everyPickHoldsItsPlaceWhicheverShowOneKey(uint256 sharing) public {
        sharing &= ALL_PLACES;
        _start();
        (uint8 prefix, bytes32 x) = _freshKey();
        address[4] memory miners = _miners();
        uint256 holders = 0;
        for (uint256 i = 0; i < PLACES; i++) {
            address miner = miners[i % 4];
            bool shares = (sharing >> i) & 1 == 1;
            if (shares) holders++;
            _revealWith(miner, 1, shares ? _keyList(miner, WINDOW, 0, prefix, x) : _keyList(miner, WINDOW));
        }
        _open(0);
        _seedDraw(keccak256("draw 2"));
        _checkInAll();
        (uint256 available,) = _open(0);
        assertEq(available, ALL_PLACES);
        assertEq(_creditsShowing(2, x).length, holders);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            selection.checkKey(2, rank, _drawnAt(2, rank), _drawnKeyAt(2, rank));
        }
    }

    /// @dev The credits holding places of the draw of `epoch` that show the key with x coordinate `x`, in
    ///      the places' order.
    function _creditsShowing(uint64 epoch, bytes32 x) internal view returns (uint64[] memory holding) {
        uint64[] memory drawn = selection.drawnCredits(epoch);
        holding = new uint64[](drawn.length);
        uint256 count;
        for (uint256 rank = 0; rank < drawn.length; rank++) {
            if (_drawnKeyAt(epoch, rank).x == x) holding[count++] = drawn[rank];
        }
        assembly ("memory-safe") {
            mstore(holding, count)
        }
    }

    /// @dev A check-in of `credit` in the draw of `epoch` by its owner, for the pick it counts at and with
    ///      its right key, is refused as one of a cancelled credit.
    function _expectNotLive(uint64 epoch, uint64 credit) internal {
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(epoch, _firstPick(_picks(epoch), credit), credit);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotLive.selector, credit));
        selection.checkIn(epoch, one);
    }

    /// @dev The credit of the place of ranking `from` whose list has the root `keyRoot`.
    function _creditWith(uint64 from, bytes32 keyRoot) internal view returns (uint64) {
        ISelection.Entry[] memory ranked = _ranking(from);
        for (uint256 place = 0; place < ranked.length; place++) {
            if (ranked[place].keyRoot == keyRoot) return DrawLib.credit(from, place);
        }
        revert("no place holds the list");
    }

    /// @dev `a` and `b` and four other credits live in draw 3.
    function _sixWith(uint64 a, uint64 b) internal pure returns (uint64[] memory six) {
        six = new uint64[](6);
        (six[0], six[1]) = (a, b);
        uint256 count = 2;
        for (uint64 from = 1; from <= 2 && count < 6; from++) {
            for (uint256 place = 0; place < PLACES && count < 6; place++) {
                uint64 credit = DrawLib.credit(from, place);
                if (credit != a && credit != b) six[count++] = credit;
            }
        }
    }

    // -------------------- naming the seed block --------------------

    function test_advance_namesTheNextDrawsSeedBlockAheadAndTheFirstEpochHasNone() public {
        _start();
        assertEq(selection.drawInfo(1).seedBlock, 0);
        uint64 epoch = selection.miningEpoch();
        endKnown = true;
        endAt = selection.epochInfo(epoch).miningOpenedAt + MIN_EPOCH_TIME;
        _fill(epoch);
        vm.warp(selection.revealsCloseAt(epoch));
        uint64 expected = uint64(vm.getBlockNumber()) + DISTANCE;
        vm.recordLogs();
        (uint256 available, bool deposits) = selection.advance(SEATS, STANDBYS, 0, 0);
        // The finalization comes first, so ranking 1's credit was earned before the seed block of
        // draw 2 was named.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 finalized = type(uint256).max;
        uint256 named = type(uint256).max;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == ISelection.RankingFinalized.selector) finalized = i;
            if (logs[i].topics[0] == ISelection.DrawOpened.selector) {
                named = i;
                assertEq(uint256(logs[i].topics[1]), 2);
                assertEq(abi.decode(logs[i].data, (uint64)), expected);
            }
        }
        assertLt(finalized, named);
        assertEq(available, 0);
        assertFalse(deposits);
        ISelection.Draw memory d = selection.drawInfo(2);
        assertEq(d.seedBlock, expected);
        assertEq(d.seededAt, 0);
        assertEq(d.places, PLACES);
        assertEq(d.present, 0);
        assertEq(d.seed, 0);
    }

    /// @dev Epoch 1 has no draw, and the one after the epoch being mined has none yet.
    function test_draw_ofAnEpochWithoutOneIsEmptyAndHasNoPlaces() public {
        _start();
        _open(0);
        uint64[2] memory without = [uint64(1), 3];
        for (uint256 i = 0; i < 2; i++) {
            assertEq(selection.drawInfo(without[i]).places, 0);
            assertEq(selection.drawnCredits(without[i]).length, 0);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoDraw.selector, without[i]));
            selection.minerAt(without[i], 0);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoDraw.selector, without[i]));
            selection.minersOf(without[i], 1);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, without[i]));
            selection.checkIn(without[i], new ISelection.CheckIn[](0));
        }
    }

    // -------------------- the seed --------------------

    /// @dev The seed comes from a header a node encoded, and is the random value of that block.
    function test_fixDrawSeed_storesTheRandomValueOfARealHeader() public {
        _start();
        // The opening lands DISTANCE blocks before the real header's block, so that block is the
        // seed block it names.
        endKnown = true;
        endAt = selection.epochInfo(1).miningOpenedAt + MIN_EPOCH_TIME;
        _fill(1);
        vm.warp(selection.revealsCloseAt(1));
        vm.roll(REAL_NUMBER - DISTANCE);
        selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(selection.drawInfo(2).seedBlock, REAL_NUMBER);
        vm.roll(REAL_NUMBER + 1);
        vm.setBlockhash(REAL_NUMBER, REAL_HASH);
        assertEq(keccak256(REAL_HEADER), REAL_HASH);
        bytes32 expected = DrawLib.seed(REAL_RANDOM, 2, address(selection));
        vm.expectEmit();
        emit ISelection.DrawSeeded(2, expected);
        selection.fixDrawSeed(REAL_HEADER);
        ISelection.Draw memory d = selection.drawInfo(2);
        assertEq(d.seed, expected);
        assertEq(d.seededAt, vm.getBlockTimestamp());
    }

    function test_fixDrawSeed_refusesAWrongHeader() public {
        _start();
        _open(0);
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        vm.roll(seedBlock + 1);
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("random"));
        vm.setBlockhash(seedBlock, keccak256(header));
        // Another random value in an otherwise equal header does not hash to the block's hash.
        vm.expectRevert(ISelection.Selection__BadHeader.selector);
        selection.fixDrawSeed(BlockHeaders.header(seedBlock, keccak256("another random value")));
        // Another block's header, even with the hash the chain gives the seed block, names
        // another number.
        bytes memory other = BlockHeaders.header(seedBlock - 1, keccak256("random"));
        vm.setBlockhash(seedBlock, keccak256(other));
        vm.expectRevert(ISelection.Selection__BadHeader.selector);
        selection.fixDrawSeed(other);
        // Bytes that are no header.
        vm.expectRevert(BlockHeaderLib.BlockHeaderLib__BadHeader.selector);
        selection.fixDrawSeed(hex"8180");
    }

    function test_fixDrawSeed_waitsForTheSeedBlockAndTakesOneSeed() public {
        _start();
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoDraw.selector, 1));
        selection.fixDrawSeed(BlockHeaders.header(1, keccak256("random")));
        _open(0);
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("random"));
        vm.roll(seedBlock);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedNotReady.selector, seedBlock));
        selection.fixDrawSeed(header);
        vm.roll(seedBlock + 1);
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedAlreadyFixed.selector, 2));
        selection.fixDrawSeed(header);
    }

    /// @dev A header with a field after the random value that holds a list, as a later fork could add
    ///      one, seeds a draw as any other header does.
    function test_fixDrawSeed_takesAHeaderWithAListFieldAfterTheRandomValue() public {
        _start();
        _open(0);
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        bytes memory header = BlockHeaders.headerWithAListField(seedBlock, keccak256("random"));
        vm.roll(seedBlock + 1);
        vm.setBlockhash(seedBlock, keccak256(header));
        selection.fixDrawSeed(header);
        assertEq(selection.drawInfo(2).seed, DrawLib.seed(keccak256("random"), 2, address(selection)));
    }

    /// @dev Past 256 blocks the contract asks Ethereum's history contract, which serves 8,191.
    function test_fixDrawSeed_readsTheHistoryContractPast256Blocks() public {
        _start();
        _open(0);
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("random"));
        vm.etch(BlockHeaderLib.HISTORY, address(new HistoryStandIn()).code);
        HistoryStandIn(payable(BlockHeaderLib.HISTORY)).set(seedBlock, keccak256(header));
        vm.roll(seedBlock + 1000);
        assertEq(blockhash(seedBlock), bytes32(0));
        selection.fixDrawSeed(header);
        assertEq(selection.drawInfo(2).seed, DrawLib.seed(keccak256("random"), 2, address(selection)));
    }

    function test_fixDrawSeed_refusesASeedBlockOutOfReach() public {
        _start();
        _open(0);
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        bytes memory header = BlockHeaders.header(seedBlock, keccak256("random"));
        // A chain with no history contract proves 256 blocks back and no further.
        vm.roll(seedBlock + 257);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockOutOfReach.selector, seedBlock));
        selection.fixDrawSeed(header);
        // With one, 8,191 blocks.
        vm.etch(BlockHeaderLib.HISTORY, address(new HistoryStandIn()).code);
        HistoryStandIn(payable(BlockHeaderLib.HISTORY)).set(seedBlock, keccak256(header));
        vm.roll(seedBlock + BlockHeaderLib.HISTORY_BLOCKS + 1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__SeedBlockOutOfReach.selector, seedBlock));
        selection.fixDrawSeed(header);
    }

    // -------------------- check-ins --------------------

    /// @dev Five miners' credits are live and every one is picked. Whatever order the owners come in, the
    ///      places go to the credits in the order of the picks.
    function test_checkIn_thePicksCheckedInForTakeThePlacesInTheirOrder() public {
        _start();
        _open(0);
        _seedDraw(keccak256("draw 2"));
        uint64[] memory picked = _picks(2);
        uint64[] memory present = new uint64[](PLACES);
        address[4] memory miners = _miners();
        uint256 count = 0;
        // The last miner comes first.
        for (uint256 i = 4; i > 0; i--) {
            ISelection.CheckIn[] memory own = _checkInsOf(2, picked, miners[i - 1]);
            for (uint256 j = 0; j < own.length; j++) {
                present[count++] = picked[own[j].pick];
                ISelection.Key memory key = own[j].key;
                vm.expectEmit();
                emit ISelection.CheckedIn(2, miners[i - 1], picked[own[j].pick], key.prefix, key.x, key.proof);
            }
            vm.prank(miners[i - 1]);
            selection.checkIn(2, own);
        }
        assertEq(count, PLACES);
        uint64[] memory expected = _inPickOrder(picked, present);
        assertEq(expected.length, PLACES);
        _assertPlaces(2, expected);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            (uint64 from, uint256 place) = DrawLib.parts(expected[rank]);
            ISelection.Entry memory entry = _drawnAt(2, rank);
            assertEq(entry.keyRoot, _entryAt(from, place).keyRoot);
            assertEq(entry.miner, _entryAt(from, place).miner);
        }
    }

    function test_checkIn_refusesACreditOfAnotherOwnerAndAnotherCreditsEntry() public {
        _start();
        _open(0);
        _seedDraw(keccak256("random"));
        uint64[] memory picked = _picks(2);
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, 0, picked[0]);
        address owner = one[0].entry.miner;
        vm.prank(owner == ALICE ? BOB : ALICE);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotOwner.selector, picked[0]));
        selection.checkIn(2, one);
        // The seed alone says which credit a pick lands on.
        uint64 other = picked[0] == DrawLib.credit(1, 0) ? DrawLib.credit(1, 1) : DrawLib.credit(1, 0);
        one[0] = _checkInFor(2, 0, other);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, picked[0]));
        selection.checkIn(2, one);
    }

    function test_checkIn_isOpenForItsWindowFromTheSeed() public {
        _start();
        _open(0);
        // Before the seed is stored nothing is picked, and whatever is handed in is refused.
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__CheckInsClosed.selector, 2));
        selection.checkIn(2, one);
        _seedDraw(keccak256("random"));
        one[0] = _checkInFor(2, 0, _picks(2)[0]);
        vm.warp(vm.getBlockTimestamp() + CHECK_IN_WINDOW);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__CheckInsClosed.selector, 2));
        selection.checkIn(2, one);
        vm.warp(vm.getBlockTimestamp() - 1);
        vm.prank(one[0].entry.miner);
        selection.checkIn(2, one);
        assertEq(selection.drawnCredits(2).length, 1);
        // Only the draw of the epoch being mined takes check-ins.
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotMining.selector, 3));
        selection.checkIn(3, one);
        _open(0);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__CheckInsClosed.selector, 2));
        selection.checkIn(2, one);
    }

    function test_checkIn_passesOverAPickCheckedInForAlready() public {
        _start();
        _open(0);
        _seedDraw(keccak256("random"));
        ISelection.CheckIn[] memory twice = new ISelection.CheckIn[](2);
        twice[0] = _checkInFor(2, 0, _picks(2)[0]);
        twice[1] = twice[0];
        vm.recordLogs();
        vm.prank(twice[0].entry.miner);
        selection.checkIn(2, twice);
        vm.prank(twice[0].entry.miner);
        selection.checkIn(2, twice);
        assertEq(vm.getRecordedLogs().length, 1);
        assertEq(selection.drawInfo(2).present, 1);
        assertEq(selection.drawnCredits(2).length, 1);
    }

    /// @dev A credit picked twice counts once, at its first pick: its owner cannot check in for a later
    ///      one, whether or not it did for the first.
    function test_checkIn_countsACreditAtItsFirstPickAlone() public {
        _start();
        _open(0);
        _seedDraw(keccak256("random"));
        uint64[] memory picked = _picks(2);
        uint256 again = 1;
        while (picked[again] != picked[0]) again++;
        uint64 credit = picked[0];
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        for (uint256 i = 0; i < 2; i++) {
            one[0] = _checkInFor(2, again, credit);
            vm.prank(one[0].entry.miner);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__PickedBefore.selector, credit));
            selection.checkIn(2, one);
            if (i == 0) _checkInCredit(2, credit);
        }
        _assertPlaces(2, _one(credit));
    }

    function test_checkIn_refusesAPickTheDrawDoesNotMake() public {
        _start();
        _open(0);
        _seedDraw(keccak256("random"));
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, PICKS, DrawLib.credit(1, 0));
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoPick.selector, uint256(PICKS)));
        selection.checkIn(2, one);
    }

    /// @dev A credit first counts in the draw whose seed block was named after its ranking was
    ///      finalized, which is the next epoch's: no pick of draw 2 lands on ranking 2, whose entries it
    ///      takes for none. Draw 3 picks from both rankings.
    function test_checkIn_aCreditCountsFromTheDrawAfterItsRanking() public {
        _start();
        _epoch(keccak256("1"), 0);
        _fill(2);
        _seedDraw(keccak256("2"));
        uint64[] memory picked = _picks(2);
        for (uint256 pick = 0; pick < PICKS; pick++) {
            (uint64 from,) = DrawLib.parts(picked[pick]);
            assertEq(from, 1);
        }
        uint64 credit = DrawLib.credit(2, 0);
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2, 0, credit);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, picked[0]));
        selection.checkIn(2, one);
        _checkInAll();
        _open(0);
        _seedDraw(_randomPicking(3, _one(credit)));
        assertTrue(_checkInCredit(3, credit));
        _assertPlaces(3, _one(credit));
    }

    function test_checkIn_aCreditExpiresAfterTheWindow() public {
        _start();
        // Ranking 1's credit counts in draws 2 to 1 + WINDOW.
        for (uint256 i = 0; i < WINDOW; i++) {
            _epoch(keccak256(abi.encode(i)), 0);
        }
        uint64 credit = DrawLib.credit(1, 0);
        assertEq(selection.miningEpoch(), 1 + WINDOW);
        _seedDraw(_randomPicking(1 + WINDOW, _one(credit)));
        assertTrue(_checkInCredit(1 + WINDOW, credit));
        _open(0);
        _seedDraw(keccak256("past"));
        uint64[] memory picked = _picks(2 + WINDOW);
        for (uint256 pick = 0; pick < PICKS; pick++) {
            (uint64 from,) = DrawLib.parts(picked[pick]);
            assertGt(from, 1);
        }
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(2 + WINDOW, 0, picked[0]);
        one[0].entry = _entryOfCredit(credit, false);
        vm.prank(one[0].entry.miner);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, picked[0]));
        selection.checkIn(2 + WINDOW, one);
    }

    // -------------------- numbers used again --------------------

    /// @dev Mines, claims and reveals `miner`'s next solution of `epoch` whose hash is below `bound`, with
    ///      a list of keys of its own, and returns its entry.
    function _revealBelow(address miner, uint64 epoch, bytes32 bound) internal returns (ISelection.Entry memory) {
        uint256 nonce = nextNonce[miner];
        // Each block's values go once it is over, so the function compiles without the IR too.
        {
            bytes32 seed = _seed(epoch);
            while (keccak256(abi.encode(seed, epoch, miner, nonce)) >= bound) {
                nonce++;
            }
        }
        nextNonce[miner] = nonce + 1;
        {
            bytes32 claimHash = keccak256(abi.encode(epoch, nonce, miner, miner));
            vm.prank(miner);
            _sendClaim(epoch, claimHash);
            _noteClaim(epoch, claimHash);
        }
        vm.roll(vm.getBlockNumber() + 1);
        bytes32 keyRoot = _newKeyRoot(miner);
        uint32 number = _numberOf(epoch, nonce, miner, miner);
        vm.prank(miner);
        _sendReveal(epoch, nonce, miner, keyRoot, number, false);
        return _noteEntry(epoch, nonce, miner, miner, keyRoot);
    }

    /// @dev Fills ranking 1 of a selection whose stored entries the test can look into, and then has three
    ///      solutions come in turn, each better than every one before it. Each takes the best place and
    ///      the number of the last entry, which it pushes out of the full ranking. Returns, for each of
    ///      the first three places, the entry that holds it and the one that held its number before.
    function _rankingWithNumbersUsedAgain()
        internal
        returns (ISelection.Entry[] memory holding, ISelection.Entry[] memory before)
    {
        PooledSelection pooled = new PooledSelection(_params(WINDOW), noOperatorList());
        selection = pooled;
        _start();
        _fill(1);
        ISelection.Entry[] memory filled = _ranking(1);
        address[4] memory miners = _miners();
        holding = new ISelection.Entry[](3);
        before = new ISelection.Entry[](3);
        for (uint256 i = 0; i < 3; i++) {
            uint256 last = pooled.numberAt(1, false, PLACES - 1);
            holding[2 - i] = _revealBelow(miners[i], 1, _ranking(1)[0].solutionHash);
            before[2 - i] = filled[PLACES - 1 - i];
            assertEq(pooled.numberAt(1, false, 0), last);
        }
        ISelection.Entry[] memory ranked = _ranking(1);
        for (uint256 place = 0; place < PLACES; place++) {
            bytes32 expected = place < 3 ? holding[place].solutionHash : filled[place - 3].solutionHash;
            assertEq(ranked[place].solutionHash, expected);
        }
        // No word was ever written under a number past the ranking's places.
        assertEq(pooled.wordUnder(1, PLACES), bytes32(0));
    }

    /// @dev Once ranking 1 is finalized, its first three places hold their words under numbers that the
    ///      entries it pushed out held before (`_rankingWithNumbersUsedAgain`), and the draw after it
    ///      picks their credits. A check-in of each and `checkKey` for the place each then holds take the
    ///      entry that holds the credit's place and refuse the one that held its number before, and a
    ///      fault of one of those places cancels that place's credit alone.
    function test_checkIn_readsTheEntryOfAPlaceWhoseNumberWasUsedBefore() public {
        (ISelection.Entry[] memory holding, ISelection.Entry[] memory before) = _rankingWithNumbersUsedAgain();
        _open(0);
        uint64[] memory credits = new uint64[](3);
        for (uint256 place = 0; place < 3; place++) {
            credits[place] = DrawLib.credit(1, place);
        }
        _seedDraw(_randomPicking(2, credits));
        uint64[] memory picked = _picks(2);
        for (uint256 place = 0; place < 3; place++) {
            ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
            one[0] = _checkInFor(2, _firstPick(picked, credits[place]), credits[place]);
            assertEq(abi.encode(one[0].entry), abi.encode(holding[place]));
            one[0].entry = before[place];
            vm.prank(holding[place].miner);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, credits[place]));
            selection.checkIn(2, one);
            one[0].entry = holding[place];
            vm.prank(holding[place].miner);
            selection.checkIn(2, one);
        }
        (uint256 available,) = _open(0);
        assertEq(available, 7);

        uint64[] memory drawn = selection.drawnCredits(2);
        assertEq(drawn.length, 3);
        for (uint256 rank = 0; rank < drawn.length; rank++) {
            (, uint256 place) = DrawLib.parts(drawn[rank]);
            ISelection.Key memory key = _keyOfCredit(drawn[rank], holding[place], 2);
            selection.checkKey(2, rank, holding[place], key);
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__WrongEntry.selector, drawn[rank]));
            selection.checkKey(2, rank, before[place], key);
        }

        // A fault of the place the best of them held cancels that credit and no other, and its owner can
        // check in with it no more.
        _epoch(keccak256("draw 3"), uint256(1) << _positionOf(drawn, credits[0]));
        for (uint256 place = 0; place < PLACES; place++) {
            assertEq(selection.creditCancelled(DrawLib.credit(1, place)), place == 0);
        }
        _seedDraw(_randomPicking(4, _one(credits[0])));
        _expectNotLive(4, credits[0]);
    }

    // -------------------- the opening --------------------

    function test_advance_waitsForTheCheckInsToClose() public {
        _start();
        _open(0);
        _fill(2);
        endKnown = true;
        endAt = selection.epochInfo(2).miningOpenedAt + MIN_EPOCH_TIME;
        vm.warp(selection.revealsCloseAt(2));
        _seedDraw(keccak256("random"));
        uint64 closesAt = uint64(vm.getBlockTimestamp()) + CHECK_IN_WINDOW;
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__CheckInsStillOpen.selector, closesAt));
        selection.advance(SEATS, STANDBYS, 0, 0);
        vm.warp(closesAt);
        selection.advance(SEATS, STANDBYS, 0, 0);
    }

    /// @dev A draw stays tied to its seed block: while that block's header can be proven the
    ///      opening waits for it, and once it cannot the draw is void and nothing else is drawn.
    function test_advance_waitsForTheSeedAndThenVoidsTheDraw() public {
        _start();
        _open(0);
        _fill(2);
        endKnown = true;
        endAt = selection.epochInfo(2).miningOpenedAt + MIN_EPOCH_TIME;
        vm.warp(selection.revealsCloseAt(2));
        uint64 seedBlock = selection.drawInfo(2).seedBlock;
        // In the seed block itself the chain gives no hash for it yet, as it gives none for one long past.
        vm.roll(seedBlock);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DrawNotSeeded.selector, 2));
        selection.advance(SEATS, STANDBYS, 0, 0);
        vm.roll(seedBlock + 200);
        vm.setBlockhash(seedBlock, keccak256("the seed block"));
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__DrawNotSeeded.selector, 2));
        selection.advance(SEATS, STANDBYS, 0, 0);
        vm.roll(seedBlock + 257);
        (uint256 available, bool deposits) = selection.advance(SEATS, STANDBYS, 0, 0);
        assertEq(available, 0);
        assertFalse(deposits);
        assertEq(selection.drawnCredits(2).length, 0);
        // The void draw got no new seed block, and the next draw's is named as usual.
        assertEq(selection.drawInfo(2).seedBlock, seedBlock);
        assertEq(selection.drawInfo(3).seedBlock, vm.getBlockNumber() + DISTANCE);
    }

    function test_advance_takesNoDepositsInTheFirstWindow() public {
        _start();
        for (uint64 epoch = 1; epoch <= WINDOW + 2; epoch++) {
            (uint256 available, bool deposits) = _epoch(keccak256(abi.encode(epoch)), 0);
            assertEq(deposits, epoch > WINDOW);
            // Every owner checked in: the first epoch has no draw, and each later one's fills.
            assertEq(available, epoch == 1 ? 0 : ALL_PLACES);
        }
    }

    /// @dev An epoch takes the storage of the one RING_EPOCHS before it, and here every draw before had all
    ///      its picks checked in for. The new draw starts with none of them: where nobody checks in nobody
    ///      holds a place, and where one credit is checked in with, it holds the only one.
    function test_advance_aDrawStartsEmptyInTheStorageOfAnEarlierOne() public {
        _start();
        uint64 late = 2 + uint64(selection.RING_EPOCHS());
        while (selection.miningEpoch() < late) {
            _epoch(keccak256(abi.encode("slots", selection.miningEpoch())), 0);
        }
        ISelection.Draw memory d = selection.drawInfo(late);
        assertEq(d.present, 0);
        assertEq(d.seededAt, 0);
        assertEq(d.seed, bytes32(0));
        _seedDraw(keccak256("nobody checks in"));
        (uint256 available,) = _open(0);
        assertEq(available, 0);
        assertEq(selection.drawnCredits(late).length, 0);

        uint64 credit = DrawLib.credit(late, 0);
        _seedDraw(_randomPicking(late + 1, _one(credit)));
        assertTrue(_checkInCredit(late + 1, credit));
        (available,) = _open(0);
        assertEq(available, 1);
        _assertPlaces(late + 1, _one(credit));
    }

    /// @dev Owners of more picks than there are places can check in. The first ones hold the places, and
    ///      the opening hands over no more.
    function test_advance_handsOverNoMorePlacesThanTheEpochHas() public {
        _start();
        _epoch(keccak256("1"), 0);
        _epoch(keccak256("2"), 0);
        uint64[] memory all = _creditsOfTheFirst(2);
        _seedDraw(_randomPicking(3, all));
        _checkInAll();
        uint64[] memory present = _inPickOrder(_picks(3), all);
        assertEq(present.length, 2 * PLACES);
        (uint256 available,) = _open(0);
        assertEq(available, ALL_PLACES);
        _assertPlaces(3, present);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoPlace.selector, uint64(3), PLACES));
        selection.minerAt(3, PLACES);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoPlace.selector, uint64(3), PLACES));
        selection.minersOf(3, uint256(1) << PLACES);
    }

    /// @dev Epoch 2's place 1 had a fault. The credit that held it is checked in for in draw 3 as well, at
    ///      one of the first five picks. The opening cancels it and takes it out, the picks after it move
    ///      up, and the sixth, which held no place, takes the last.
    function test_advance_aFaultCancelsItsCreditAndTheNextPickTakesThePlaceItHeld() public {
        _start();
        _epoch(keccak256("1"), 0);
        _epoch(keccak256("2"), 0);
        uint64 faulted = selection.drawnCredits(2)[1];
        uint64[] memory six = _sixWith(faulted, DrawLib.credit(2, 0));
        uint64[] memory present;
        bytes32 random;
        for (uint256 i = 0;; i++) {
            random = keccak256(abi.encode("fault draw", i));
            present = _inPickOrder(_picksWith(DrawLib.seed(random, 3, address(selection)), 3), six);
            if (present.length == 6 && present[5] != faulted) break;
        }
        _seedDraw(random);
        for (uint256 i = 0; i < six.length; i++) {
            _checkInCredit(3, six[i]);
        }
        _assertPlaces(3, present);
        (uint64 from, uint256 place) = DrawLib.parts(faulted);
        endKnown = true;
        endAt = selection.epochInfo(3).miningOpenedAt + MIN_EPOCH_TIME;
        _fill(3);
        vm.warp(selection.drawInfo(3).seededAt + CHECK_IN_WINDOW + REVEAL_WINDOW + MIN_EPOCH_TIME);
        vm.expectEmit();
        // forge-lint: disable-next-line(unsafe-typecast)
        emit ISelection.CreditCancelled(from, uint16(place));
        (uint256 available,) = selection.advance(SEATS, STANDBYS, uint256(1) << 1, 0);
        endKnown = false;
        vm.roll(vm.getBlockNumber() + 1);
        assertTrue(selection.creditCancelled(faulted));
        assertEq(available, ALL_PLACES);
        _assertPlaces(3, _without(present, faulted));
        // Its owner can check in with it no more.
        _seedDraw(_randomPicking(4, _one(faulted)));
        _expectNotLive(4, faulted);
    }

    function test_advance_aFaultOnAnEmptyPlaceCancelsNothing() public {
        _start();
        _epoch(keccak256("1"), 0);
        _epoch(keccak256("2"), 0);
        // Draw 2 held every place, and the faults name only places past them.
        (uint256 available,) = _epoch(keccak256("3"), ~uint256(0) << PLACES);
        assertEq(available, ALL_PLACES);
        uint64[] memory before = selection.drawnCredits(2);
        for (uint256 rank = 0; rank < before.length; rank++) {
            assertFalse(selection.creditCancelled(before[rank]));
        }
    }

    /// @dev Draw 3 has ten credits checked in for and five places, so a pick that holds no place comes
    ///      after the last of them. Faults that name only places past the five cancel none of the ten.
    function test_advance_aFaultPastThePlacesCancelsNothing() public {
        _start();
        _epoch(keccak256("1"), 0);
        _epoch(keccak256("2"), 0);
        uint64[] memory all = _creditsOfTheFirst(2);
        _seedDraw(_randomPicking(3, all));
        _checkInAll();
        assertEq(_inPickOrder(_picks(3), all).length, 2 * PLACES);
        _open(0);
        _epoch(keccak256("4"), ~uint256(0) << PLACES);
        for (uint256 i = 0; i < all.length; i++) {
            assertFalse(selection.creditCancelled(all[i]));
        }
    }
}

/// @dev Fuzz tests on a selection that has run past its first window, so draw 5 has three
///      finalized rankings of live credit and one that has expired.
contract CreditDrawFuzzTest is CreditFixture {
    uint64 internal constant DRAW = WINDOW + 2;

    function setUp() public {
        selection = _deploy(WINDOW);
        _start();
        for (uint256 i = 1; i < DRAW; i++) {
            _epoch(keccak256(abi.encode("setup", i)), 0);
        }
        _fill(DRAW);
        assertEq(selection.miningEpoch(), DRAW);
    }

    /// @dev Whatever the random value, and whichever picks are checked in for in whatever order, the
    ///      places go to the first of them, in the order of the picks, and the opening hands over as many.
    function testFuzz_draw_theFirstPicksCheckedInForTakeThePlaces(bytes32 random, uint256 subset, uint256 shuffle)
        public
    {
        _seedDraw(random);
        assertEq(selection.drawInfo(DRAW).seed, DrawLib.seed(random, DRAW, address(selection)));
        uint64[] memory picked = _picks(DRAW);
        uint256[] memory order = new uint256[](PICKS);
        for (uint256 i = 0; i < PICKS; i++) {
            order[i] = i;
        }
        uint256 present = 0;
        for (uint256 i = 0; i < PICKS; i++) {
            uint256 j = i + uint256(keccak256(abi.encode(shuffle, i))) % (PICKS - i);
            (order[i], order[j]) = (order[j], order[i]);
            uint256 pick = order[i];
            if ((subset >> pick) & 1 == 0 || _firstPick(picked, picked[pick]) != pick) continue;
            _checkInCredit(DRAW, picked[pick]);
            present |= uint256(1) << pick;
        }
        assertEq(selection.drawInfo(DRAW).present, present);
        uint64[] memory expected = new uint64[](PICKS);
        uint256 count = 0;
        for (uint256 pick = 0; pick < PICKS; pick++) {
            if ((present >> pick) & 1 == 1) expected[count++] = picked[pick];
        }
        assembly ("memory-safe") {
            mstore(expected, count)
        }
        _assertPlaces(DRAW, expected);
        (uint256 available,) = _open(0);
        assertEq(available, count < PLACES ? (uint256(1) << count) - 1 : ALL_PLACES);
        _assertPlaces(DRAW, expected);
    }

    /// @dev A check-in is taken exactly where the draw has the pick and no earlier pick landed on its
    ///      credit, which is one of the three rankings' before the draw.
    function testFuzz_checkIn_isTakenExactlyForTheFirstPickOnACredit(bytes32 random, uint256 pick) public {
        pick = bound(pick, 0, PICKS + 4);
        _seedDraw(random);
        uint64[] memory picked = _picks(DRAW);
        uint64 credit = pick < PICKS ? picked[pick] : picked[0];
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        assertTrue(from < DRAW && from + WINDOW >= DRAW && place < PLACES);
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(DRAW, pick, credit);
        bool taken = pick < PICKS && _firstPick(picked, credit) == pick;
        vm.prank(one[0].entry.miner);
        if (pick >= PICKS) {
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NoPick.selector, pick));
        } else if (!taken) {
            vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__PickedBefore.selector, credit));
        }
        selection.checkIn(DRAW, one);
        assertEq(selection.drawInfo(DRAW).present, taken ? uint256(1) << pick : 0);
    }

    /// @dev Whatever the faults, every faulted place's credit is cancelled, its pick leaves the next draw,
    ///      and the places there go to the first of the picks left.
    function testFuzz_faults_cancelTheirCreditsAndTakeOutTheirPicks(bytes32 random, uint8 faults) public {
        uint256 bits = uint256(faults) & ALL_PLACES;
        _seedDraw(random);
        _checkInAll();
        uint64[] memory before = selection.drawnCredits(DRAW - 1);
        uint64[] memory picked = _picks(DRAW);
        uint256 present = selection.drawInfo(DRAW).present;
        (uint256 available,) = _open(bits);
        for (uint256 rank = 0; rank < before.length; rank++) {
            bool faulted = (bits >> rank) & 1 == 1;
            assertEq(selection.creditCancelled(before[rank]), faulted);
            uint256 pick = _firstPick(picked, before[rank]);
            if (faulted && pick != NOT_PICKED) present &= ~(uint256(1) << pick);
        }
        assertEq(selection.drawInfo(DRAW).present, present);
        uint64[] memory expected = new uint64[](PICKS);
        uint256 count = 0;
        for (uint256 pick = 0; pick < PICKS; pick++) {
            if ((present >> pick) & 1 == 1) expected[count++] = picked[pick];
        }
        assembly ("memory-safe") {
            mstore(expected, count)
        }
        _assertPlaces(DRAW, expected);
        assertEq(available, count < PLACES ? (uint256(1) << count) - 1 : ALL_PLACES);
    }
}
