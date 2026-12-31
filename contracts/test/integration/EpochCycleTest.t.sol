// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {StubEpochController} from "../../src/StubEpochController.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

/// @dev Runs Selection through the stub controller the way the off-chain clients drive it: mining
///      for the next epoch goes on while the current epoch's ceremony is under way. Nobody checks in
///      for the draws: each is left until its seed block's header can no longer be proven, which
///      voids it.
contract EpochCycleTest is Test, SelectionBook {
    StubEpochController internal controller;
    ISelection internal selection;

    uint16 internal constant SEATS = 5;
    uint16 internal constant STANDBYS = 2;
    uint256 internal constant PLACES = 7;
    uint64 internal constant MIN_EPOCH_TIME = 600;
    uint64 internal constant REVEAL_WINDOW = 120;

    address internal constant MINER_ONE = address(0x1111);
    address internal constant MINER_TWO = address(0x2222);

    mapping(address => uint256) internal nextNonce;

    function setUp() public {
        controller = new StubEpochController(
            SEATS,
            STANDBYS,
            ISelection.Params({
                minEpochTime: MIN_EPOCH_TIME,
                fillGoal: 360,
                lateFillTick: 36,
                revealWindow: REVEAL_WINDOW,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 8,
                creditWindow: 1,
                seedDistance: 2,
                signerPicks: 40,
                checkInWindow: 60,
                ringEpochs: 4,
                rankedPlaces: SEATS + STANDBYS
            })
        );
        selection = controller.SELECTION();
    }

    function _book() internal view override returns (ISelection) {
        return selection;
    }

    /// @dev Opens mining for epoch 1 and moves to the next block, where its seed can be read.
    function _start() internal {
        controller.start();
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev Finalizes the ranking being mined and moves to the next block, where the seed of the
    ///      epoch after it can be read. The epoch's draw is first left out of reach, which voids it.
    function _advance() internal {
        ISelection.Draw memory d = selection.drawInfo(selection.miningEpoch());
        if (d.seedBlock != 0 && d.seededAt == 0 && vm.getBlockNumber() <= uint256(d.seedBlock) + 256) {
            vm.roll(uint256(d.seedBlock) + 257);
        }
        controller.advance();
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev The seed a miner works with: the fixed one, or before that the one it computes itself
    ///      from the hash of the seed block.
    function _seed(uint64 epoch) internal view returns (bytes32) {
        ISelection.Epoch memory e = selection.epochInfo(epoch);
        if (e.seed != bytes32(0)) return e.seed;
        return keccak256(abi.encode(blockhash(e.seedBlock), epoch, address(selection)));
    }

    /// @dev Mines a solution for the miner's own address, claims it, and reveals it a block later.
    function _mineNext(address miner, uint64 epoch) internal {
        bytes32 seed = _seed(epoch);
        uint256 target = selection.target(epoch);
        uint256 nonce = nextNonce[miner];
        while (uint256(keccak256(abi.encode(seed, epoch, miner, nonce))) >= target) nonce++;
        nextNonce[miner] = nonce + 1;
        _sendClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
        _noteClaim(epoch, keccak256(abi.encode(epoch, nonce, miner, miner)));
        vm.roll(vm.getBlockNumber() + 1);
        bytes32 keyRoot = _newKeyRoot(miner);
        uint32 claimNumber1 = _numberOf(epoch, nonce, miner, miner);
        vm.prank(miner);
        _sendReveal(epoch, nonce, miner, keyRoot, claimNumber1, false);
        _noteEntry(epoch, nonce, miner, miner, keyRoot);
    }

    function _fill(uint64 epoch) internal {
        for (uint256 i = 0; !selection.isFull(epoch); i++) {
            _mineNext(i % 2 == 0 ? MINER_ONE : MINER_TWO, epoch);
        }
    }

    function test_selectionIsControlledByTheStub() public view {
        assertEq(selection.CONTROLLER(), address(controller));
        assertEq(selection.miningEpoch(), 0);
    }

    function test_firstEpoch_minesForTheMinimumTimeWithNoCeremonyBeforeIt() public {
        _start();
        uint64 opened = uint64(vm.getBlockTimestamp());
        assertEq(selection.miningEpoch(), 1);
        assertEq(selection.miningCutoff(), opened + MIN_EPOCH_TIME);

        vm.expectRevert(StubEpochController.StubEpochController__AlreadyStarted.selector);
        controller.start();

        _fill(1);
        vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__MiningStillOpen.selector, opened + MIN_EPOCH_TIME));
        controller.advance();

        // Mining has closed, and reveals go on for the window after it.
        vm.warp(opened + MIN_EPOCH_TIME);
        vm.expectRevert(
            abi.encodeWithSelector(
                ISelection.Selection__RevealsStillOpen.selector, opened + MIN_EPOCH_TIME + REVEAL_WINDOW
            )
        );
        controller.advance();

        vm.warp(opened + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _advance();
        assertEq(selection.miningEpoch(), 2);
        assertTrue(selection.epochInfo(1).finalized);
    }

    function test_cycle_nextEpochIsMinedWhileTheCurrentOneIsSigned() public {
        _start();
        _fill(1);
        vm.warp(vm.getBlockTimestamp() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _advance();

        // Epoch 1 is now in its ceremony. Mining for epoch 2 is already open, with no cutoff yet.
        uint64 opened2 = uint64(vm.getBlockTimestamp());
        assertEq(selection.miningCutoff(), 0);
        _mineNext(MINER_ONE, 2);
        _mineNext(MINER_TWO, 2);
        assertEq(_ranking(2).length, 2);

        // The ceremony cannot be skipped: while it runs the epoch has no end, so no advance.
        vm.expectRevert(ISelection.Selection__EpochEndNotKnown.selector);
        controller.advance();

        // The ceremony finishes early, 200 seconds in. Mining still runs to the minimum.
        vm.warp(opened2 + 200);
        controller.completeCeremony();
        assertEq(selection.miningCutoff(), opened2 + MIN_EPOCH_TIME);
        vm.expectRevert(StubEpochController.StubEpochController__AlreadyComplete.selector);
        controller.completeCeremony();

        _fill(2);
        vm.warp(opened2 + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _advance();

        assertEq(selection.miningEpoch(), 3);
        assertEq(_ranking(1).length, PLACES);
        assertEq(_ranking(2).length, PLACES);
        // Each epoch's seed block is the block the ranking before it was finalized in.
        assertGt(selection.epochInfo(2).seedBlock, selection.epochInfo(1).seedBlock);
        assertGt(selection.epochInfo(3).seedBlock, selection.epochInfo(2).seedBlock);
        // No list of keys appears in both rankings.
        ISelection.Entry[] memory first = _ranking(1);
        ISelection.Entry[] memory second = _ranking(2);
        for (uint256 i = 0; i < PLACES; i++) {
            for (uint256 j = 0; j < PLACES; j++) {
                assertTrue(first[i].keyRoot != second[j].keyRoot);
            }
        }
    }

    function test_cycle_aLongCeremonyEndsMiningWhenItCompletes() public {
        _start();
        _fill(1);
        vm.warp(vm.getBlockTimestamp() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        _advance();

        // The ceremony runs well past the minimum, and the next ranking filled long ago.
        uint64 opened2 = uint64(vm.getBlockTimestamp());
        _fill(2);
        vm.warp(opened2 + MIN_EPOCH_TIME + 500);
        controller.completeCeremony();
        // The epoch ends in the second after the call that completed its ceremony.
        assertEq(selection.miningCutoff(), opened2 + MIN_EPOCH_TIME + 501);
        vm.expectRevert(
            abi.encodeWithSelector(ISelection.Selection__MiningStillOpen.selector, opened2 + MIN_EPOCH_TIME + 501)
        );
        controller.advance();

        vm.warp(opened2 + MIN_EPOCH_TIME + 501 + REVEAL_WINDOW);
        _advance();
        assertEq(selection.miningEpoch(), 3);
        assertEq(selection.epochInfo(2).cutoff, opened2 + MIN_EPOCH_TIME + 501);
    }
}
