// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {BitcoinBlocks} from "../utils/BitcoinBlocks.sol";

contract StubHeaderSourceTest is Test, BitcoinBlocks {
    StubHeaderSource internal headers;

    address internal constant RELAYER = address(0x4E1A7);

    function setUp() public {
        headers = new StubHeaderSource(RELAYER);
    }

    function _vouch(bytes memory header, uint64 height) internal returns (bytes32 blockHash) {
        vm.prank(RELAYER);
        headers.vouch(header, height);
        return _blockHash(header);
    }

    function test_vouch_readsTheHashAndMerkleRootOfARealHeader() public {
        bytes32 realHash = _reverse(REAL_HASH_SHOWN);
        bytes32 realRoot = _reverse(REAL_ROOT_SHOWN);
        vm.expectEmit(address(headers));
        emit StubHeaderSource.HeaderVouched(REAL_HEIGHT, realHash, realRoot);
        _vouch(REAL_HEADER, REAL_HEIGHT);

        assertEq(headers.hashAt(REAL_HEIGHT), realHash);
        assertEq(headers.merkleRoot(realHash), realRoot);
        assertEq(headers.tipHeight(), REAL_HEIGHT);
        assertEq(headers.confirmations(realHash), 1);
    }

    function test_vouch_isForTheRelayerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(StubHeaderSource.StubHeaderSource__NotRelayer.selector, address(this)));
        headers.vouch(REAL_HEADER, REAL_HEIGHT);
    }

    function test_vouch_rejectsBytesThatAreNotAHeader() public {
        vm.startPrank(RELAYER);
        vm.expectRevert(StubHeaderSource.StubHeaderSource__BadHeader.selector);
        headers.vouch(hex"", 1);
        vm.expectRevert(StubHeaderSource.StubHeaderSource__BadHeader.selector);
        headers.vouch(bytes.concat(REAL_HEADER, hex"00"), 1);
        vm.stopPrank();
    }

    function test_confirmations_countFromTheTip() public {
        bytes32 first = _vouch(_header(keccak256("root 1"), 1), 10);
        assertEq(headers.confirmations(first), 1);
        bytes32 second = _vouch(_header(keccak256("root 2"), 2), 11);
        bytes32 third = _vouch(_header(keccak256("root 3"), 3), 12);
        assertEq(headers.confirmations(first), 3);
        assertEq(headers.confirmations(second), 2);
        assertEq(headers.confirmations(third), 1);
    }

    function test_confirmations_areZeroForABlockNobodyVouchedFor() public {
        _vouch(_header(keccak256("root"), 1), 0);
        assertEq(headers.confirmations(bytes32(0)), 0);
        assertEq(headers.confirmations(keccak256("an unknown block")), 0);
        assertEq(headers.merkleRoot(keccak256("an unknown block")), bytes32(0));
    }

    /// @dev The relayer reports a reorganization by vouching again from the height where the
    ///      chains part.
    function test_confirmations_areZeroForAReplacedBlock() public {
        bytes32 kept = _vouch(_header(keccak256("root 1"), 1), 10);
        bytes32 replaced = _vouch(_header(keccak256("root 2"), 2), 11);
        bytes32 above = _vouch(_header(keccak256("root 3"), 3), 12);
        assertEq(headers.confirmations(replaced), 2);

        bytes32 other = _vouch(_header(keccak256("another root 2"), 4), 11);
        assertEq(headers.tipHeight(), 11);
        assertEq(headers.confirmations(kept), 2);
        assertEq(headers.confirmations(other), 1);
        assertEq(headers.confirmations(replaced), 0);
        // The old block above the new tip is on no chain the relayer has reported.
        assertEq(headers.confirmations(above), 0);

        _vouch(_header(keccak256("another root 3"), 5), 12);
        assertEq(headers.confirmations(other), 2);
        assertEq(headers.confirmations(above), 0);
        assertEq(headers.confirmations(replaced), 0);
    }
}
