// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Reserve} from "../../src/Reserve.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {IBurnableToken} from "../../src/interfaces/IBurnableToken.sol";

/// @dev The test contract mints, as the token's portal. The reserve's portal, the only one that
///      reports thefts, is another address.
contract ReserveTest is Test {
    bytes32 internal constant DEPOSIT = keccak256("a deposit");

    StubBridgedToken internal token;
    Reserve internal reserve;
    address internal portal = makeAddr("portal");

    function setUp() public {
        token = new StubBridgedToken(address(this), 0);
        reserve = new Reserve(token, portal);
    }

    /// @dev A bond forfeited to the reserve.
    function _forfeit(uint256 amount) internal {
        token.mint(address(reserve), amount);
    }

    function _reportTheft(bytes32 deposit, uint256 amount) internal {
        vm.prank(portal);
        reserve.reportTheft(deposit, amount);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(IBurnableToken burned, address payer) external {
        new Reserve(burned, payer);
    }

    function test_constructor_refusesAMissingTokenOrPortal() public {
        vm.expectRevert(Reserve.Reserve__BadSettings.selector);
        this.build(IBurnableToken(address(0)), portal);
        vm.expectRevert(Reserve.Reserve__BadSettings.selector);
        this.build(token, address(0));
    }

    function test_reportTheft_burnsWhatTheDepositHeld() public {
        _forfeit(10);
        vm.expectEmit(address(reserve));
        emit Reserve.TheftReported(DEPOSIT, 4);
        vm.expectEmit(address(reserve));
        emit Reserve.Burned(4, 0);
        _reportTheft(DEPOSIT, 4);
        assertEq(token.balanceOf(address(reserve)), 6);
        assertEq(token.totalSupply(), 6);
        assertEq(reserve.owed(), 0);
        assertTrue(reserve.stolen(DEPOSIT));
    }

    function test_reportTheft_keepsWhatTheReserveLacksOwedAndBurnsLaterBondsAgainstIt() public {
        _forfeit(3);
        _reportTheft(DEPOSIT, 5);
        assertEq(token.balanceOf(address(reserve)), 0);
        assertEq(reserve.owed(), 2);
        _forfeit(10);
        vm.prank(makeAddr("anyone"));
        reserve.burnOwed();
        assertEq(token.balanceOf(address(reserve)), 8);
        assertEq(token.totalSupply(), 8);
        assertEq(reserve.owed(), 0);
    }

    function test_reportTheft_refusesAnyoneButThePortal() public {
        vm.expectRevert(abi.encodeWithSelector(Reserve.Reserve__NotPortal.selector, address(this)));
        reserve.reportTheft(DEPOSIT, 1);
    }

    function test_reportTheft_takesEachDepositOnce() public {
        _reportTheft(DEPOSIT, 1);
        vm.prank(portal);
        vm.expectRevert(abi.encodeWithSelector(Reserve.Reserve__TheftReported.selector, DEPOSIT));
        reserve.reportTheft(DEPOSIT, 1);
        _reportTheft(keccak256("another deposit"), 1);
        assertEq(reserve.owed(), 2);
    }

    function test_burnOwed_burnsNothingWhenNothingIsOwed() public {
        _forfeit(7);
        reserve.burnOwed();
        assertEq(token.balanceOf(address(reserve)), 7);
        assertEq(token.totalSupply(), 7);
    }

    function test_burn_takesOnlyTheCallersOwnTokens() public {
        address holder = makeAddr("holder");
        token.mint(holder, 5);
        vm.prank(holder);
        token.burn(2);
        assertEq(token.balanceOf(holder), 3);
        address other = makeAddr("other");
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, other, 0, 1));
        token.burn(1);
    }

    function testFuzz_reportTheft_burnsTheSmallerOfWhatIsHeldAndWhatIsOwed(uint128 held, uint128 amount) public {
        _forfeit(held);
        _reportTheft(DEPOSIT, amount);
        uint256 burned = held < amount ? held : amount;
        assertEq(token.totalSupply(), uint256(held) - burned);
        assertEq(reserve.owed(), uint256(amount) - burned);
    }
}
