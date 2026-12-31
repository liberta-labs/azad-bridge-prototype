// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {StubEmitter} from "../../src/StubEmitter.sol";

/// @dev The test contract plays the ceremony contract, the only address allowed to direct rewards.
contract StubEmitterTest is Test {
    StubEmitter internal emitter;
    address internal miner = makeAddr("miner");
    address internal buyer = makeAddr("buyer");

    function setUp() public {
        emitter = new StubEmitter(address(this));
    }

    function test_token_isTAZADWith18Decimals() public view {
        assertEq(emitter.name(), "tAZAD");
        assertEq(emitter.symbol(), "tAZAD");
        assertEq(emitter.decimals(), 18);
    }

    function test_reward_mintsTAZADAndRecordsWhatWasEarned() public {
        vm.expectEmit(address(emitter));
        emit StubEmitter.Rewarded(miner, 100 ether);
        emitter.reward(miner, 100 ether);
        emitter.reward(miner, 10 ether);

        assertEq(emitter.balanceOf(miner), 110 ether);
        assertEq(emitter.earned(miner), 110 ether);
        assertEq(emitter.totalSupply(), 110 ether);
    }

    function test_reward_earnedIsUnchangedByATransfer() public {
        emitter.reward(miner, 100 ether);
        vm.prank(miner);
        assertTrue(emitter.transfer(buyer, 40 ether));

        assertEq(emitter.balanceOf(miner), 60 ether);
        assertEq(emitter.balanceOf(buyer), 40 ether);
        assertEq(emitter.earned(miner), 100 ether);
        assertEq(emitter.earned(buyer), 0);
    }

    function test_reward_revertsForAnyOtherCaller() public {
        vm.prank(miner);
        vm.expectRevert(abi.encodeWithSelector(StubEmitter.StubEmitter__NotActivity.selector, miner));
        emitter.reward(miner, 100 ether);
    }
}
