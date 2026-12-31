// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BinaryMerkleProof} from "blobstream-contracts/lib/tree/binary/BinaryMerkleProof.sol";
import {CircuitCheck} from "../../src/CircuitCheck.sol";
import {StubBlobstream} from "../../src/StubBlobstream.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubMismatchJudge} from "../../src/StubMismatchJudge.sol";
import {ICelestiaRoots} from "../../src/interfaces/ICelestiaRoots.sol";
import {IMismatchJudge} from "../../src/interfaces/IMismatchJudge.sol";
import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {CelestiaLib} from "../../src/libraries/CelestiaLib.sol";
import {BlockHeaders} from "../utils/BlockHeaders.sol";
import {HandRegister} from "../utils/HandRegister.sol";

/// @dev A commit of six copies whose entries the test makes up. The draw from the fixture's random
///      value keeps copies 1 and 5.
///
///      The first blob of copy 1 is a real one: the operator's first table blob in the Celestia
///      block of `celestia-block.json`, which Celestia's own Go libraries built. The fixture holds
///      its commitment, its place, the paths from that place to the block's data root, and the
///      block's path to the root of a range of five blocks, which the light client is given. A
///      blob's commitment binds the namespace it was published under, and that namespace comes
///      from the operator's address, so the operator here is the one the fixture's blob names.
contract CircuitCheckTest is Test {
    using stdJson for string;

    uint256 internal constant BOND = 1_000_000;
    uint64 internal constant DRAW_DELAY = 64;
    uint64 internal constant SEED_WINDOW = 7200;
    uint64 internal constant DISPUTE_WINDOW = 7200;
    uint64 internal constant NUMBER = 5;
    uint256 internal constant COPIES = 6;
    /// @dev What the circuit code gives: three blobs of 6,015,053 bytes, 12,480 shares each.
    uint256 internal constant TABLES_BYTES = 18_045_159;
    /// @dev The draw block's random value. Commit NUMBER's draw from it keeps copies 1 and 5, which
    ///      the fixture's Celestia block holds.
    bytes32 internal constant RANDOM = 0x0a9602625628d17a1f4e0e659c525ca10bc139059e030f5643565991c62691a0;
    /// @dev A draw that another computation of the shuffle was checked against.
    bytes32 internal constant SHUFFLED = 0xac16766c7c2f389171593b70c52e62e70e1ee4082f4ead390ba7d5817a9474d2;
    string internal constant BLOCK_FILE = "test/fixtures/celestia-block.json";

    StubBridgedToken internal token;
    StubMismatchJudge internal judge;
    StubBlobstream internal lightClient;
    HandRegister internal register;
    CircuitCheck internal check;
    address internal operator = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal reserve = makeAddr("reserve");
    address internal payee = makeAddr("payee");

    bytes[] internal entries;
    bytes32[] internal seeds;
    bytes32[3][] internal commitments;

    // The fixture's block and range.
    bytes32 internal blobCommitment;
    bytes32 internal dataRoot;
    uint64 internal height;
    uint32 internal start;
    uint32 internal outsideStart;
    uint256 internal squareSize;
    uint256 internal tupleKey;
    uint256 internal tupleLeaves;
    bytes32[] internal tupleSideNodes;

    function setUp() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(BLOCK_FILE);
        blobCommitment = json.readBytes32(".commitment");
        dataRoot = json.readBytes32(".dataRoot");
        height = uint64(json.readUint(".height"));
        start = uint32(json.readUint(".place.start"));
        outsideStart = uint32(json.readUint(".outside.start"));
        squareSize = json.readUint(".squareSize");
        tupleKey = json.readUint(".tupleKey");
        tupleLeaves = json.readUint(".tupleLeaves");
        bytes32[] memory sides = json.readBytes32Array(".tupleSideNodes");
        for (uint256 i = 0; i < sides.length; i++) {
            tupleSideNodes.push(sides[i]);
        }

        token = new StubBridgedToken(address(this), 0);
        judge = new StubMismatchJudge(address(this));
        lightClient = new StubBlobstream(address(this));
        lightClient.postRange(
            uint64(json.readUint(".firstBlock")), uint64(json.readUint(".endBlock")), json.readBytes32(".tupleRoot")
        );
        register = new HandRegister();
        register.add(operator, bytes32(uint256(0x0b1e)));
        check = _deploy(_settings(SEED_WINDOW));
        _makeCopies();
        token.mint(operator, 10 * BOND);
        vm.roll(1000);
    }

    function _settings(uint64 seedWindow) internal view returns (CircuitCheck.Settings memory) {
        return CircuitCheck.Settings({
            bondToken: IERC20(address(token)),
            circuitBond: BOND,
            maxInFlight: 300,
            copiesPerKept: 3,
            drawDelay: DRAW_DELAY,
            seedWindow: seedWindow,
            disputeWindow: DISPUTE_WINDOW,
            reserve: reserve,
            judge: judge,
            lightClient: lightClient,
            tablesBytes: TABLES_BYTES,
            register: register
        });
    }

    function _deploy(CircuitCheck.Settings memory s) internal returns (CircuitCheck deployed) {
        deployed = new CircuitCheck(s);
        vm.prank(operator);
        token.approve(address(deployed), type(uint256).max);
    }

    // -------------------- Helpers --------------------

    /// @dev Each copy's seed, Celestia commitments and entry. Copy 1's first commitment is the
    ///      fixture blob's.
    function _makeCopies() internal {
        for (uint256 p = 0; p < COPIES; p++) {
            bytes32 seed = keccak256(abi.encode("seed", p));
            bytes32[3] memory c = [
                keccak256(abi.encode("commitment", p, 0)),
                keccak256(abi.encode("commitment", p, 1)),
                keccak256(abi.encode("commitment", p, 2))
            ];
            if (p == 1) c[0] = blobCommitment;
            seeds.push(seed);
            commitments.push(c);
            entries.push(
                abi.encodePacked(
                    sha256(abi.encodePacked(seed)),
                    keccak256(abi.encode("tables", p)),
                    sha256(abi.encodePacked(c)),
                    keccak256(abi.encode("proof input", p, 0)),
                    keccak256(abi.encode("proof input", p, 1)),
                    keccak256(abi.encode("proof input", p, 2)),
                    keccak256(abi.encode("cancel", p))
                )
            );
        }
    }

    function _entries() internal view returns (bytes memory all) {
        for (uint256 i = 0; i < COPIES; i++) {
            all = bytes.concat(all, entries[i]);
        }
    }

    function _seeds() internal view returns (bytes32[] memory all) {
        all = new bytes32[](COPIES);
        for (uint256 i = 0; i < COPIES; i++) {
            all[i] = seeds[i];
        }
    }

    /// @dev The seeds with copy `position`'s changed.
    function _tampered(uint32 position) internal view returns (bytes32[] memory all) {
        all = _seeds();
        all[position] = bytes32(uint256(all[position]) ^ 1);
    }

    function _commit() internal {
        vm.startPrank(operator);
        if (check.bondOf(operator) == 0) check.postBond();
        check.commit(NUMBER, _entries());
        vm.stopPrank();
    }

    function _draw() internal {
        _drawOf(NUMBER);
    }

    /// @dev Every commit the tests draw has its draw block's random value `RANDOM`, and draws from it
    ///      with its operator and number.
    function _drawOf(uint64 number) internal {
        uint64 drawBlock = check.commitOf(operator, number).drawBlock;
        vm.roll(drawBlock + 1);
        bytes memory header = BlockHeaders.header(drawBlock, RANDOM);
        vm.setBlockhash(drawBlock, keccak256(header));
        check.recordDraw(operator, number, header);
    }

    /// @dev The opened copies' seeds out of `all`, in increasing order of position.
    function _openedSeeds(bytes32[] memory all) internal view returns (bytes memory posted) {
        for (uint32 p = 0; p < COPIES; p++) {
            if (!check.isKept(operator, NUMBER, p)) posted = bytes.concat(posted, all[p]);
        }
    }

    function _postSeeds(bytes32[] memory all) internal {
        // The seeds are read first: a call in the arguments would take the prank.
        bytes memory posted = _openedSeeds(all);
        vm.prank(operator);
        check.postSeeds(NUMBER, posted);
    }

    /// @dev A blob as a report gives it: the block's height in eight bytes, the first share's index
    ///      in four, then the blob's commitment.
    function _place(uint64 blockHeight, uint32 firstShare, bytes32 commitment) internal pure returns (bytes memory) {
        return abi.encodePacked(blockHeight, firstShare, commitment);
    }

    /// @dev The report of the kept copies' blobs, copy 1's then copy 5's, each named by its own
    ///      commitment. Copy 1's first blob is at the fixture's place, and copy 5's first blob at the
    ///      place given. The rest name other blocks of the range at shares where a blob of the
    ///      tables' size may start.
    function _places(uint64 copy5Height, uint32 copy5Start) internal view returns (bytes memory) {
        return bytes.concat(
            _place(height, start, commitments[1][0]),
            _place(1003, 0, commitments[1][1]),
            _place(1004, 128, commitments[1][2]),
            _place(copy5Height, copy5Start, commitments[5][0]),
            _place(1001, 384, commitments[5][1]),
            _place(1003, 512, commitments[5][2])
        );
    }

    function _honestPlaces() internal view returns (bytes memory) {
        return _places(1000, 256);
    }

    function _report(bytes memory places) internal {
        vm.prank(operator);
        check.reportPlaces(NUMBER, places);
    }

    /// @dev Everything posted, with `places` reported.
    function _everythingWith(bytes memory places) internal {
        _commit();
        _draw();
        _postSeeds(_seeds());
        _report(places);
    }

    function _everything() internal {
        _everythingWith(_honestPlaces());
    }

    function _opened(uint32 position, bytes32[] memory all) internal view returns (CircuitCheck.OpenedCopy memory) {
        uint256 rank = 0;
        for (uint32 p = 0; p < position; p++) {
            if (!check.isKept(operator, NUMBER, p)) rank++;
        }
        return CircuitCheck.OpenedCopy({
            position: position,
            entry: entries[position],
            entryProof: _proof(_entries(), 224, position),
            seed: all[position],
            seedProof: _proof(_openedSeeds(all), 32, rank)
        });
    }

    /// @dev What the fixture's block holds at the fixture's place, with its paths.
    function _insideProof() internal view returns (CelestiaLib.PlaceProof memory) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(BLOCK_FILE);
        return CelestiaLib.PlaceProof({
            squareSize: squareSize,
            rowRoots: _join(json.readBytesArray(".place.rowRoots")),
            rowSideNodes: json.readBytes32Array(".place.rowSideNodes"),
            subtreeRoots: _join(json.readBytesArray(".place.subtreeRoots")),
            subtreeSideNodes: _join(json.readBytesArray(".place.subtreeSideNodes"))
        });
    }

    /// @dev The fixture's proof that a place at its outside start does not fit the block's square:
    ///      row 0's root and its path.
    function _outsideProof() internal view returns (CelestiaLib.PlaceProof memory) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(BLOCK_FILE);
        return CelestiaLib.PlaceProof({
            squareSize: squareSize,
            rowRoots: _join(json.readBytesArray(".outside.rowRoots")),
            rowSideNodes: json.readBytes32Array(".outside.rowSideNodes"),
            subtreeRoots: "",
            subtreeSideNodes: ""
        });
    }

    /// @dev A challenge of blob `blob` of the kept copy at `position`, with the block's tuple path
    ///      and `proof`.
    function _challenge(uint32 position, uint8 blob, bytes memory places, CelestiaLib.PlaceProof memory proof)
        internal
        view
        returns (CircuitCheck.PlaceChallenge memory)
    {
        return CircuitCheck.PlaceChallenge({
            position: position,
            blob: blob,
            entry: entries[position],
            entryProof: _proof(_entries(), 224, position),
            places: places,
            nonce: 1,
            dataRoot: dataRoot,
            tupleProof: BinaryMerkleProof({sideNodes: tupleSideNodes, key: tupleKey, numLeaves: tupleLeaves}),
            proof: proof
        });
    }

    function _status() internal view returns (CircuitCheck.Status) {
        return check.commitOf(operator, NUMBER).status;
    }

    function _assertForfeitedToPayee() internal view {
        assertEq(token.balanceOf(payee), BOND / 3);
        assertEq(token.balanceOf(reserve), BOND - BOND / 3);
        assertEq(check.bondOf(operator), 0);
    }

    /// @dev The data of the one event with signature `selector` that the contract logged since
    ///      logs started being recorded.
    function _loggedData(bytes32 selector) internal returns (bytes memory data) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 found = 0;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(check) && logs[i].topics[0] == selector) {
                data = logs[i].data;
                found++;
            }
        }
        assertEq(found, 1);
    }

    function _slice(bytes memory data, uint256 from, uint256 size) internal pure returns (bytes memory out) {
        out = new bytes(size);
        for (uint256 i = 0; i < size; i++) {
            out[i] = data[from + i];
        }
    }

    /// @dev The items back to back.
    function _join(bytes[] memory items) internal pure returns (bytes memory out) {
        uint256 total = 0;
        for (uint256 i = 0; i < items.length; i++) {
            total += items[i].length;
        }
        out = new bytes(total);
        uint256 at = 0;
        for (uint256 i = 0; i < items.length; i++) {
            bytes memory item = items[i];
            assembly ("memory-safe") {
                mcopy(add(add(out, 0x20), at), add(item, 0x20), mload(item))
            }
            at += item.length;
        }
    }

    /// @dev The proof that item `index` is in `data`, a list of items of `itemSize` bytes.
    function _proof(bytes memory data, uint256 itemSize, uint256 index) internal pure returns (bytes32[] memory proof) {
        uint256 count = data.length / itemSize;
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            level[i] = keccak256(_slice(data, i * itemSize, itemSize));
        }
        bytes32[] memory full = new bytes32[](256);
        uint256 used = 0;
        while (count > 1) {
            if ((index ^ 1) < count) full[used++] = level[index ^ 1];
            uint256 parents = (count + 1) / 2;
            for (uint256 i = 0; i < parents; i++) {
                level[i] = 2 * i + 1 < count ? keccak256(abi.encode(level[2 * i], level[2 * i + 1])) : level[2 * i];
            }
            index /= 2;
            count = parents;
        }
        proof = new bytes32[](used);
        for (uint256 i = 0; i < used; i++) {
            proof[i] = full[i];
        }
    }

    // -------------------- Settings --------------------

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(CircuitCheck.Settings memory s) external returns (CircuitCheck) {
        return new CircuitCheck(s);
    }

    function test_constructor_refusesASeedWindowLongerThanBlockHashesLast() public {
        vm.expectRevert(CircuitCheck.CircuitCheck__BadSettings.selector);
        this.build(_settings(8192));
        assertEq(this.build(_settings(8191)).SEED_WINDOW(), 8191);
    }

    function test_constructor_refusesNoLightClient() public {
        CircuitCheck.Settings memory s = _settings(SEED_WINDOW);
        s.lightClient = ICelestiaRoots(address(0));
        vm.expectRevert(CircuitCheck.CircuitCheck__BadSettings.selector);
        this.build(s);
    }

    function test_constructor_refusesNoRegister() public {
        CircuitCheck.Settings memory s = _settings(SEED_WINDOW);
        s.register = IOperatorRegister(address(0));
        vm.expectRevert(CircuitCheck.CircuitCheck__BadSettings.selector);
        this.build(s);
    }

    /// @dev The tables are cut into three pieces of a third of their length, rounded up, and the
    ///      last takes the rest, which must be a byte at least.
    function test_constructor_refusesTablesThatLeaveTheLastBlobEmpty() public {
        CircuitCheck.Settings memory s = _settings(SEED_WINDOW);
        uint256[3] memory refused = [uint256(0), 1, 4];
        for (uint256 i = 0; i < refused.length; i++) {
            s.tablesBytes = refused[i];
            vm.expectRevert(CircuitCheck.CircuitCheck__BadSettings.selector);
            this.build(s);
        }
        s.tablesBytes = 3;
        this.build(s);
        s.tablesBytes = 5;
        this.build(s);
    }

    // -------------------- Commit and draw --------------------

    function test_commit_needsABond() public {
        bytes memory all = _entries();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NoBond.selector, operator));
        check.commit(NUMBER, all);
    }

    /// @dev A copy's reveal scripts end in the operator's key, and the judge rebuilds a copy only
    ///      for an operator whose key it can read. A commit without one could never be proven bad.
    function test_commit_needsARegisteredKey() public {
        register.setKey(operator, bytes32(0));
        bytes memory all = _entries();
        vm.startPrank(operator);
        check.postBond();
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NoKey.selector, operator));
        check.commit(NUMBER, all);
        vm.stopPrank();
        register.setKey(operator, bytes32(uint256(0x0b1e)));
        vm.prank(operator);
        check.commit(NUMBER, all);
        assertEq(check.inFlight(operator), 1);
    }

    function test_commit_refusesAUsedNumberAndBadEntries() public {
        _commit();
        bytes memory all = _entries();
        bytes memory twoEntries = bytes.concat(entries[0], entries[1]);
        bytes memory unaligned = bytes.concat(all, hex"00");
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NumberUsed.selector, operator, NUMBER));
        check.commit(NUMBER, all);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadEntries.selector, twoEntries.length));
        check.commit(NUMBER + 1, twoEntries);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadEntries.selector, unaligned.length));
        check.commit(NUMBER + 1, unaligned);
        vm.stopPrank();
    }

    function test_commit_logsTheEntriesItHashed() public {
        vm.recordLogs();
        _commit();
        (bytes32 root, uint256 copies, uint64 drawBlock, bytes memory logged) =
            abi.decode(_loggedData(CircuitCheck.Committed.selector), (bytes32, uint256, uint64, bytes));
        assertEq(logged, _entries());
        assertEq(root, check.commitOf(operator, NUMBER).root);
        assertEq(copies, COPIES);
        assertEq(drawBlock, 1000 + DRAW_DELAY);
    }

    function test_commit_drawsFromABlockTwoEpochsLater() public {
        _commit();
        CircuitCheck.Commit memory c = check.commitOf(operator, NUMBER);
        assertEq(c.drawBlock, 1000 + DRAW_DELAY);
        assertEq(c.copies, COPIES);
        assertEq(check.inFlight(operator), 1);
        assertEq(token.balanceOf(address(check)), BOND);
    }

    function test_recordDraw_keepsAThirdOfTheCopies() public {
        _commit();
        _draw();
        for (uint32 p = 0; p < COPIES; p++) {
            assertEq(check.isKept(operator, NUMBER, p), p == 1 || p == 5);
        }
        assertEq(check.commitOf(operator, NUMBER).random, keccak256(abi.encode(RANDOM, operator, NUMBER)));
    }

    /// @dev Commits made in one block share their draw block, and each draws on its own: with one
    ///      draw for all, one bad copy at the same position in each would be kept in all of them
    ///      together, or opened in all of them together.
    function test_recordDraw_drawsEachCommitOfABlockOnItsOwn() public {
        _commit();
        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        address other = makeAddr("another operator");
        register.add(other, bytes32(uint256(2)));
        token.mint(other, BOND);
        vm.startPrank(other);
        token.approve(address(check), BOND);
        check.postBond();
        check.commit(NUMBER, _entries());
        vm.stopPrank();
        uint64 drawBlock = check.commitOf(operator, NUMBER).drawBlock;
        assertEq(check.commitOf(other, NUMBER).drawBlock, drawBlock);
        _draw();
        _drawOf(NUMBER + 1);
        check.recordDraw(other, NUMBER, BlockHeaders.header(drawBlock, RANDOM));

        CircuitCheck.Commit memory first = check.commitOf(operator, NUMBER);
        CircuitCheck.Commit memory second = check.commitOf(operator, NUMBER + 1);
        CircuitCheck.Commit memory others = check.commitOf(other, NUMBER);
        assertEq(second.random, keccak256(abi.encode(RANDOM, operator, NUMBER + 1)));
        assertEq(others.random, keccak256(abi.encode(RANDOM, other, NUMBER)));
        uint256[2] memory bits = check.keptBitmap(second.random, COPIES, COPIES / 3);
        assertEq(second.kept[0], bits[0]);
        // The same block, and other copies kept: 1 and 5 for the first, 4 and 5 for the second.
        assertTrue(first.kept[0] != second.kept[0]);
        assertTrue(first.random != others.random);
    }

    function test_recordDraw_refusesTheDrawBlockBeforeItIsPast() public {
        _commit();
        uint64 drawBlock = check.commitOf(operator, NUMBER).drawBlock;
        vm.roll(drawBlock);
        bytes memory header = BlockHeaders.header(drawBlock, RANDOM);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooEarly.selector);
        check.recordDraw(operator, NUMBER, header);
    }

    function test_recordDraw_refusesAHeaderThatIsNotTheBlocks() public {
        _commit();
        uint64 drawBlock = check.commitOf(operator, NUMBER).drawBlock;
        vm.roll(drawBlock + 1);
        bytes memory header = BlockHeaders.header(drawBlock, RANDOM);
        vm.setBlockhash(drawBlock, keccak256(header));
        vm.expectRevert(CircuitCheck.CircuitCheck__BadHeader.selector);
        check.recordDraw(operator, NUMBER, BlockHeaders.header(drawBlock, keccak256("another random value")));
        bytes memory otherBlock = BlockHeaders.header(drawBlock - 1, RANDOM);
        vm.setBlockhash(drawBlock, keccak256(otherBlock));
        vm.expectRevert(CircuitCheck.CircuitCheck__BadHeader.selector);
        check.recordDraw(operator, NUMBER, otherBlock);
    }

    function test_recordDraw_refusesAfterTheSeedDeadline() public {
        _commit();
        uint64 drawBlock = check.commitOf(operator, NUMBER).drawBlock;
        vm.roll(drawBlock + SEED_WINDOW + 1);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooLate.selector);
        check.recordDraw(operator, NUMBER, BlockHeaders.header(drawBlock, RANDOM));
    }

    /// @dev The reduced proof program reads a commit's kept copies from the contract's storage
    ///      (rust/circuit-check/withdrawal-check/src/settings.rs), so the compiler has to keep laying
    ///      them out there.
    function test_slots_ofACommitsKeptCopies() public {
        _commit();
        _draw();
        bytes32 commits = keccak256(abi.encode(operator, uint256(4)));
        uint256 commit = uint256(keccak256(abi.encode(uint256(NUMBER), commits)));
        uint256[2] memory kept = check.commitOf(operator, NUMBER).kept;
        assertGt(kept[0], 0);
        assertEq(uint256(vm.load(address(check), bytes32(commit + 3))), kept[0]);
        assertEq(uint256(vm.load(address(check), bytes32(commit + 4))), kept[1]);
    }

    function test_keptBitmap_keepsWhatAComputationApartFromTheContractKeeps() public view {
        uint256[2] memory bits = check.keptBitmap(SHUFFLED, 300, 100);
        uint16[10] memory firstKept = [uint16(1), 3, 6, 9, 12, 17, 25, 31, 36, 37];
        uint256 found = 0;
        uint256 total = 0;
        for (uint256 p = 0; p < 300; p++) {
            if ((bits[p >> 8] >> (p & 255)) & 1 == 1) {
                if (found < 10) assertEq(p, firstKept[found++]);
                total++;
            }
        }
        assertEq(total, 100);
    }

    // -------------------- Seeds --------------------

    function test_postSeeds_needsTheDraw() public {
        _commit();
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__DrawNotRecorded.selector);
        check.postSeeds(NUMBER, abi.encodePacked(seeds[0], seeds[2], seeds[3], seeds[4]));
    }

    function test_postSeeds_takesOneSeedForEachOpenedCopy() public {
        _commit();
        _draw();
        bytes memory three = abi.encodePacked(seeds[0], seeds[2], seeds[3]);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadSeeds.selector, three.length));
        check.postSeeds(NUMBER, three);
        _postSeeds(_seeds());
        assertEq(check.commitOf(operator, NUMBER).seedsBlock, vm.getBlockNumber());
    }

    function test_postSeeds_logsTheSeedsItHashed() public {
        _commit();
        _draw();
        vm.recordLogs();
        _postSeeds(_seeds());
        (bytes32 seedsRoot, bytes memory logged) =
            abi.decode(_loggedData(CircuitCheck.SeedsPosted.selector), (bytes32, bytes));
        assertEq(logged, abi.encodePacked(seeds[0], seeds[2], seeds[3], seeds[4]));
        assertEq(seedsRoot, check.commitOf(operator, NUMBER).seedsRoot);
    }

    function test_postSeeds_refusesASecondPostingAndOneAfterTheDeadline() public {
        _commit();
        _draw();
        _postSeeds(_seeds());
        bytes memory posted = _openedSeeds(_seeds());
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__SeedsPosted.selector);
        check.postSeeds(NUMBER, posted);

        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        uint64 drawBlock = check.commitOf(operator, NUMBER + 1).drawBlock;
        vm.roll(drawBlock + 1);
        bytes memory header = BlockHeaders.header(drawBlock, RANDOM);
        vm.setBlockhash(drawBlock, keccak256(header));
        check.recordDraw(operator, NUMBER + 1, header);
        vm.roll(drawBlock + SEED_WINDOW + 1);
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooLate.selector);
        check.postSeeds(NUMBER + 1, posted);
    }

    // -------------------- Places --------------------

    function test_reportPlaces_takesThreePlacesForEachKeptCopyOnceTheDrawIsRecorded() public {
        bytes memory places = _honestPlaces();
        _commit();
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__DrawNotRecorded.selector);
        check.reportPlaces(NUMBER, places);
        _draw();

        bytes memory short = _slice(places, 0, places.length - check.PLACE_BYTES());
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadPlaces.selector, short.length));
        check.reportPlaces(NUMBER, short);

        _report(places);
        assertEq(check.placesHash(operator, NUMBER), keccak256(places));
        CircuitCheck.Commit memory c = check.commitOf(operator, NUMBER);
        assertTrue(c.reported);
        assertEq(c.reportBlock, vm.getBlockNumber());
        // A report cannot be taken back.
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__Reported.selector);
        check.reportPlaces(NUMBER, places);
    }

    function test_reportPlaces_refusesABlockTheLightClientDoesNotHold() public {
        _commit();
        _draw();
        // The range ends before 1005.
        bytes memory late = _places(1005, 256);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadPlace.selector, uint256(3)));
        check.reportPlaces(NUMBER, late);
        bytes memory early = _places(999, 256);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadPlace.selector, uint256(3)));
        check.reportPlaces(NUMBER, early);
    }

    function test_reportPlaces_refusesEveryPlaceBeforeTheLightClientHoldsARange() public {
        CircuitCheck.Settings memory s = _settings(SEED_WINDOW);
        s.lightClient = new StubBlobstream(address(this));
        check = _deploy(s);
        _commit();
        _draw();
        bytes memory places = _honestPlaces();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadPlace.selector, uint256(0)));
        check.reportPlaces(NUMBER, places);
    }

    /// @dev A blob of the tables' size takes 12,480 shares, so Celestia starts it at a multiple of
    ///      128.
    function test_reportPlaces_refusesAShareWhereCelestiaStartsNoBlobOfItsSize() public {
        _commit();
        _draw();
        bytes memory places = _places(1000, 192);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BadPlace.selector, uint256(3)));
        check.reportPlaces(NUMBER, places);
    }

    function test_reportPlaces_refusesAfterTheDeadline() public {
        bytes memory places = _honestPlaces();
        _commit();
        _draw();
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        vm.prank(operator);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooLate.selector);
        check.reportPlaces(NUMBER, places);
    }

    function test_reportPlaces_logsThePlacesInFull() public {
        bytes memory places = _honestPlaces();
        _commit();
        _draw();
        vm.expectEmit(address(check));
        emit CircuitCheck.PlacesReported(operator, NUMBER, places);
        _report(places);
    }

    /// @dev A commit of 300 copies keeps 100, whose 300 places are each checked as they are posted.
    function test_reportPlaces_checksEveryPlaceOfALargeCommit() public {
        uint256 copies = 300;
        vm.startPrank(operator);
        check.postBond();
        check.commit(NUMBER, new bytes(copies * 224));
        vm.stopPrank();
        _draw();
        uint256 kept = copies / 3;
        uint256 count = kept * 3;
        bytes memory places = new bytes(count * 44);
        for (uint256 i = 0; i < count; i++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes memory one = _place(height, uint32(i * 128), keccak256(abi.encode("commitment", i)));
            for (uint256 j = 0; j < 44; j++) {
                places[i * 44 + j] = one[j];
            }
        }
        _report(places);
        assertTrue(check.commitOf(operator, NUMBER).reported);
    }

    // -------------------- Clearing and deadlines --------------------

    function test_clear_makesTheKeptCopiesStockOnceTheDisputeWindowIsOver() public {
        _everything();
        vm.expectRevert(CircuitCheck.CircuitCheck__TooEarly.selector);
        check.clear(operator, NUMBER);
        vm.roll(vm.getBlockNumber() + DISPUTE_WINDOW + 1);
        assertEq(register.added().length, 0);
        check.clear(operator, NUMBER);
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Cleared));
        // The register is handed the commit, with the two copies its draw keeps.
        HandRegister.Added[] memory added = register.added();
        assertEq(added.length, 1);
        assertEq(added[0].operator, operator);
        assertEq(added[0].number, NUMBER);
        assertEq(added[0].kept, COPIES / 3);
        assertEq(added[0].drawBlock, check.commitOf(operator, NUMBER).drawBlock);
        assertEq(check.inFlight(operator), 0);
        vm.prank(operator);
        check.withdrawBond();
        assertEq(token.balanceOf(operator), 10 * BOND);
    }

    function test_clear_waitsForTheDisputeWindowAfterTheLaterPosting() public {
        _commit();
        _draw();
        _postSeeds(_seeds());
        vm.expectRevert(CircuitCheck.CircuitCheck__NotPosted.selector);
        check.clear(operator, NUMBER);
        vm.roll(vm.getBlockNumber() + 100);
        _report(_honestPlaces());
        vm.roll(vm.getBlockNumber() + DISPUTE_WINDOW);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooEarly.selector);
        check.clear(operator, NUMBER);
        vm.roll(vm.getBlockNumber() + 1);
        check.clear(operator, NUMBER);
    }

    function test_settleDeadline_forfeitsTheBondWhollyToTheReserveForMissingSeeds() public {
        _commit();
        _draw();
        _report(_honestPlaces());
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
        assertEq(token.balanceOf(reserve), BOND);
        assertEq(check.bondOf(operator), 0);
    }

    function test_settleDeadline_forfeitsTheBondForADrawNobodyRecorded() public {
        _commit();
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        assertEq(token.balanceOf(reserve), BOND);
    }

    function test_settleDeadline_voidsTheCommitAtNoCostForAMissingReport() public {
        _commit();
        _draw();
        _postSeeds(_seeds());
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Void));
        assertEq(check.bondOf(operator), BOND);
        assertEq(check.inFlight(operator), 0);
    }

    function test_settleDeadline_leavesACommitWithEverythingPosted() public {
        _everything();
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        vm.expectRevert(CircuitCheck.CircuitCheck__NothingToSettle.selector);
        check.settleDeadline(operator, NUMBER);
    }

    function test_withdrawBond_waitsForEveryCommitInFlight() public {
        _commit();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__CommitsInFlight.selector, operator));
        check.withdrawBond();
    }

    /// @dev A commit voided for a missing report is out of flight, but its opened copies can still
    ///      be proven bad, so the bond stays until that can no longer happen.
    function test_withdrawBond_waitsForTheDisputeWindowOfACommitVoidedForAMissingReport() public {
        _commit();
        _draw();
        _postSeeds(_seeds());
        uint256 until = vm.getBlockNumber() + DISPUTE_WINDOW;
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        assertEq(check.inFlight(operator), 0);
        assertEq(check.bondLockedUntil(operator), until);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BondLocked.selector, operator, until));
        check.withdrawBond();
        vm.roll(until);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__BondLocked.selector, operator, until));
        check.withdrawBond();
        vm.roll(until + 1);
        vm.prank(operator);
        check.withdrawBond();
        assertEq(token.balanceOf(operator), 10 * BOND);
    }

    // -------------------- Seed disputes --------------------

    function test_disputeSeed_findsNoFaultInHonestSeeds() public {
        _everything();
        uint32[4] memory opened = [uint32(0), 2, 3, 4];
        for (uint256 i = 0; i < 4; i++) {
            CircuitCheck.OpenedCopy memory copy = _opened(opened[i], _seeds());
            vm.expectRevert(CircuitCheck.CircuitCheck__NoFault.selector);
            check.disputeSeed(operator, NUMBER, copy, payee);
        }
    }

    function test_disputeSeed_forfeitsTheBondForASeedThatIsNotTheEntrys() public {
        bytes32[] memory posted = _tampered(3);
        _commit();
        _draw();
        _postSeeds(posted);
        check.disputeSeed(operator, NUMBER, _opened(3, posted), payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
        assertEq(check.inFlight(operator), 0);
    }

    function test_disputeSeed_refusesAKeptCopyAndASeedFromElsewhere() public {
        _everything();
        CircuitCheck.OpenedCopy memory kept = _opened(1, _seeds());
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NotOpened.selector, uint32(1)));
        check.disputeSeed(operator, NUMBER, kept, payee);
        CircuitCheck.OpenedCopy memory copy = _opened(0, _seeds());
        copy.seed = seeds[2];
        vm.expectRevert(CircuitCheck.CircuitCheck__NotInCommit.selector);
        check.disputeSeed(operator, NUMBER, copy, payee);
    }

    function test_disputeSeed_needsAPayeeAndTheSeeds() public {
        _commit();
        _draw();
        CircuitCheck.OpenedCopy memory copy = _opened(0, _seeds());
        vm.expectRevert(CircuitCheck.CircuitCheck__NotPosted.selector);
        check.disputeSeed(operator, NUMBER, copy, payee);
        vm.expectRevert(CircuitCheck.CircuitCheck__NoPayee.selector);
        check.disputeSeed(operator, NUMBER, copy, address(0));
    }

    function test_disputeSeed_refusesAfterTheDisputeWindow() public {
        bytes32[] memory posted = _tampered(3);
        _commit();
        _draw();
        _postSeeds(posted);
        _report(_honestPlaces());
        CircuitCheck.OpenedCopy memory copy = _opened(3, posted);
        vm.roll(vm.getBlockNumber() + DISPUTE_WINDOW + 1);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooLate.selector);
        check.disputeSeed(operator, NUMBER, copy, payee);
    }

    function test_disputeSeed_stillForfeitsTheBondOnACommitVoidedForAMissingReport() public {
        bytes32[] memory posted = _tampered(3);
        _commit();
        _draw();
        _postSeeds(posted);
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        check.disputeSeed(operator, NUMBER, _opened(3, posted), payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Void));
    }

    // -------------------- Mismatches --------------------

    function _rebuiltAsCommitted(uint32 position) internal view returns (IMismatchJudge.Rebuilt memory r) {
        bytes memory entry = entries[position];
        r.tables = bytes32(_slice(entry, 32, 32));
        r.commitments = bytes32(_slice(entry, 64, 32));
        r.proofInputs =
            [bytes32(_slice(entry, 96, 32)), bytes32(_slice(entry, 128, 32)), bytes32(_slice(entry, 160, 32))];
        r.cancel = bytes32(_slice(entry, 192, 32));
    }

    function test_proveMismatch_forfeitsTheBondWhenTheRebuildDiffers() public {
        _everything();
        CircuitCheck.OpenedCopy memory copy = _opened(4, _seeds());
        IMismatchJudge.Rebuilt memory rebuilt = _rebuiltAsCommitted(4);
        rebuilt.commitments = keccak256("the commitments of other blobs");
        judge.vouch(check.circuitId(operator, NUMBER, 4), seeds[4], rebuilt);
        check.proveMismatch(operator, NUMBER, copy, "", payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
    }

    function test_proveMismatch_findsNoFaultWhenTheRebuildAgrees() public {
        _everything();
        CircuitCheck.OpenedCopy memory copy = _opened(4, _seeds());
        judge.vouch(check.circuitId(operator, NUMBER, 4), seeds[4], _rebuiltAsCommitted(4));
        vm.expectRevert(CircuitCheck.CircuitCheck__NoFault.selector);
        check.proveMismatch(operator, NUMBER, copy, "", payee);
    }

    /// @dev The judge is asked about the copy's circuit ID and its posted seed.
    function test_proveMismatch_asksTheJudgeAboutTheCopysIdAndSeed() public {
        _everything();
        CircuitCheck.OpenedCopy memory copy = _opened(2, _seeds());
        bytes32 id = check.circuitId(operator, NUMBER, 2);
        judge.vouch(id, seeds[3], _rebuiltAsCommitted(2));
        judge.vouch(check.circuitId(operator, NUMBER, 3), seeds[2], _rebuiltAsCommitted(2));
        vm.expectRevert(
            abi.encodeWithSelector(StubMismatchJudge.StubMismatchJudge__NotVouchedFor.selector, id, seeds[2])
        );
        check.proveMismatch(operator, NUMBER, copy, "", payee);
    }

    // -------------------- Places disputed --------------------

    function test_challengePlace_findsNoFaultAtAnHonestPlace() public {
        _everything();
        CircuitCheck.PlaceChallenge memory challenge = _challenge(1, 0, _honestPlaces(), _insideProof());
        vm.expectRevert(CircuitCheck.CircuitCheck__NoFault.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    /// @dev Copy 5's first blob is reported at the place of copy 1's, whose blob makes another
    ///      commitment than copy 5's entry holds.
    function test_challengePlace_forfeitsTheBondForAPlaceThatHoldsAnotherBlob() public {
        bytes memory places = _places(height, start);
        _everythingWith(places);
        check.challengePlace(operator, NUMBER, _challenge(5, 0, places, _insideProof()), payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
        assertEq(check.inFlight(operator), 0);
    }

    /// @dev Copy 5's first blob is reported where a blob of its size would run past the end of
    ///      the block's square.
    function test_challengePlace_forfeitsTheBondForAPlaceOutsideItsBlock() public {
        bytes memory places = _places(height, outsideStart);
        _everythingWith(places);
        check.challengePlace(operator, NUMBER, _challenge(5, 0, places, _outsideProof()), payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
    }

    /// @dev A challenger cannot make an honest place look false: every path is checked against the
    ///      data root the light client holds.
    function test_challengePlace_refusesPathsThatDoNotCheck() public {
        _everything();
        bytes memory places = _honestPlaces();

        CircuitCheck.PlaceChallenge memory challenge = _challenge(1, 0, places, _insideProof());
        // The last byte of the first subtree root's digest.
        challenge.proof.subtreeRoots[89] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadSubtree.selector, uint256(0)));
        check.challengePlace(operator, NUMBER, challenge, payee);

        challenge = _challenge(1, 0, places, _insideProof());
        // The last byte of the first row root's digest. The place starts in row 1.
        challenge.proof.rowRoots[89] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadRow.selector, uint256(1)));
        check.challengePlace(operator, NUMBER, challenge, payee);

        challenge = _challenge(1, 0, places, _insideProof());
        challenge.proof.subtreeSideNodes[89] ^= 0x01;
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadSubtree.selector, uint256(0)));
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    /// @dev Row 0's root and its path in a square of 128 shown as a square of 64, in which a blob of
    ///      12,480 shares would not fit. The data root's tree has four leaves for each share of the
    ///      square's width, so the path is one level short and does not check.
    function test_challengePlace_refusesASmallerSquareThanTheBlocks() public {
        _everything();
        CelestiaLib.PlaceProof memory proof = _outsideProof();
        proof.squareSize = squareSize / 2;
        bytes32[] memory shorter = new bytes32[](proof.rowSideNodes.length - 1);
        for (uint256 i = 0; i < shorter.length; i++) {
            shorter[i] = proof.rowSideNodes[i];
        }
        proof.rowSideNodes = shorter;
        CircuitCheck.PlaceChallenge memory challenge = _challenge(1, 0, _honestPlaces(), proof);
        vm.expectRevert(abi.encodeWithSelector(CelestiaLib.CelestiaLib__BadRow.selector, uint256(0)));
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    function test_challengePlace_refusesAnotherDataRootOrRange() public {
        _everything();
        CircuitCheck.PlaceChallenge memory challenge = _challenge(1, 0, _honestPlaces(), _insideProof());
        challenge.dataRoot = keccak256("another data root");
        vm.expectRevert(CircuitCheck.CircuitCheck__NotTheDataRoot.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);

        challenge = _challenge(1, 0, _honestPlaces(), _insideProof());
        challenge.nonce = 2;
        vm.expectRevert(CircuitCheck.CircuitCheck__NotTheDataRoot.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    /// @dev The report names copy 5's second blob by another commitment than the one copy 5's
    ///      entry holds the hash of. The challenge needs no paths: none of them is read.
    function test_challengePlace_forfeitsTheBondForAReportThatNamesABlobByAnotherCommitment() public {
        bytes memory places = _honestPlaces();
        // The last byte of the fifth blob's commitment.
        places[5 * 44 - 1] ^= 0x01;
        _everythingWith(places);
        CelestiaLib.PlaceProof memory none;
        CircuitCheck.PlaceChallenge memory challenge = _challenge(5, 2, places, none);
        challenge.nonce = 0;
        challenge.dataRoot = bytes32(0);
        challenge.tupleProof = BinaryMerkleProof({sideNodes: new bytes32[](0), key: 0, numLeaves: 0});
        check.challengePlace(operator, NUMBER, challenge, payee);
        _assertForfeitedToPayee();
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Failed));
    }

    function test_challengePlace_refusesPlacesOtherThanTheReported() public {
        _everything();
        CircuitCheck.PlaceChallenge memory challenge = _challenge(5, 0, _places(height, start), _insideProof());
        vm.expectRevert(CircuitCheck.CircuitCheck__NotPosted.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    function test_challengePlace_refusesAnOpenedCopyABlobPastTheLastAndAnUnreportedCommit() public {
        bytes memory places = _honestPlaces();
        _commit();
        _draw();
        _postSeeds(_seeds());
        CircuitCheck.PlaceChallenge memory challenge = _challenge(1, 0, places, _insideProof());
        vm.expectRevert(CircuitCheck.CircuitCheck__NotPosted.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);

        _report(places);
        challenge.position = 0;
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NotKept.selector, uint32(0)));
        check.challengePlace(operator, NUMBER, challenge, payee);
        challenge.position = 1;
        challenge.blob = 3;
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__NotABlob.selector, uint8(3)));
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    function test_challengePlace_refusesAfterTheDisputeWindow() public {
        bytes memory places = _places(height, start);
        _everythingWith(places);
        CircuitCheck.PlaceChallenge memory challenge = _challenge(5, 0, places, _insideProof());
        vm.roll(vm.getBlockNumber() + DISPUTE_WINDOW + 1);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooLate.selector);
        check.challengePlace(operator, NUMBER, challenge, payee);
    }

    // -------------------- Faults --------------------

    function test_fault_voidsTheOperatorsOtherCommitsThatHaveNotCleared() public {
        _commit();
        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        _draw();
        bytes32[] memory posted = _tampered(0);
        _postSeeds(posted);
        check.disputeSeed(operator, NUMBER, _opened(0, posted), payee);
        check.clear(operator, NUMBER + 1);
        assertEq(uint256(check.commitOf(operator, NUMBER + 1).status), uint256(CircuitCheck.Status.Void));
        assertEq(check.inFlight(operator), 0);
    }

    /// @dev One fault takes one bond. A commit made before it, even one voided earlier for a
    ///      missing report, cannot be disputed again to take a bond posted after it.
    function test_fault_leavesNoCommitMadeBeforeItToDispute() public {
        bytes32[] memory posted = _tampered(3);
        _commit();
        _draw();
        _postSeeds(posted);
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        assertGt(check.bondLockedUntil(operator), 0);

        // A fault proven on another copy of the void commit takes the bond and lifts the lock.
        CircuitCheck.OpenedCopy memory copy = _opened(3, posted);
        check.disputeSeed(operator, NUMBER, copy, payee);
        _assertForfeitedToPayee();
        assertEq(check.bondLockedUntil(operator), 0);

        // A new bond is not taken by the same fault proven again.
        vm.prank(operator);
        check.postBond();
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__VoidedByFault.selector, operator, NUMBER));
        check.disputeSeed(operator, NUMBER, copy, payee);
        assertEq(check.bondOf(operator), BOND);
        vm.prank(operator);
        check.withdrawBond();
    }

    /// @dev A commit still pending when a fault lands is void, and nobody can dispute it either.
    function test_fault_leavesAPendingCommitMadeBeforeItUndisputable() public {
        _commit();
        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        _draw();
        bytes32[] memory posted = _tampered(0);
        _postSeeds(posted);
        _report(_honestPlaces());
        // Commit NUMBER + 1's draw is never recorded, which forfeits the bond at its deadline.
        vm.roll(check.commitOf(operator, NUMBER + 1).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER + 1);
        assertEq(check.lastFault(operator), vm.getBlockNumber());
        CircuitCheck.OpenedCopy memory copy = _opened(0, posted);
        vm.expectRevert(abi.encodeWithSelector(CircuitCheck.CircuitCheck__VoidedByFault.selector, operator, NUMBER));
        check.disputeSeed(operator, NUMBER, copy, payee);
        check.clear(operator, NUMBER);
        assertEq(uint256(_status()), uint256(CircuitCheck.Status.Void));
    }

    // -------------------- The order of the seeds --------------------

    function test_postSeeds_waitsForEveryEarlierCommitsSeeds() public {
        _commit();
        vm.startPrank(operator);
        check.commit(NUMBER + 1, _entries());
        // Numbers need not count up: the order is the one the commits were made in.
        check.commit(NUMBER - 1, _entries());
        vm.stopPrank();
        _draw();
        _drawOf(NUMBER + 1);
        _drawOf(NUMBER - 1);
        bytes memory posted = _openedSeeds(_seeds());

        vm.startPrank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(CircuitCheck.CircuitCheck__EarlierSeedsMissing.selector, operator, NUMBER)
        );
        check.postSeeds(NUMBER + 1, posted);
        vm.expectRevert(
            abi.encodeWithSelector(CircuitCheck.CircuitCheck__EarlierSeedsMissing.selector, operator, NUMBER + 1)
        );
        check.postSeeds(NUMBER - 1, posted);
        check.postSeeds(NUMBER, posted);
        check.postSeeds(NUMBER + 1, posted);
        check.postSeeds(NUMBER - 1, posted);
        vm.stopPrank();
        assertEq(check.commitOf(operator, NUMBER - 1).seedsBlock, vm.getBlockNumber());
    }

    /// @dev The operator holds back the seeds of the commit whose bad copy was drawn for as long as
    ///      it can, and hurries the other. A fault proven in the last block before the other may
    ///      clear still voids it.
    function test_clear_waitsForTheFaultsOfEveryEarlierCommit() public {
        _commit();
        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        _draw();
        _drawOf(NUMBER + 1);
        bytes memory places = _honestPlaces();
        vm.prank(operator);
        check.reportPlaces(NUMBER + 1, places);

        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW);
        bytes32[] memory bad = _tampered(0);
        _postSeeds(bad);
        bytes memory good = _openedSeeds(_seeds());
        vm.prank(operator);
        check.postSeeds(NUMBER + 1, good);

        vm.roll(vm.getBlockNumber() + DISPUTE_WINDOW);
        vm.expectRevert(CircuitCheck.CircuitCheck__TooEarly.selector);
        check.clear(operator, NUMBER + 1);
        check.disputeSeed(operator, NUMBER, _opened(0, bad), payee);
        vm.roll(vm.getBlockNumber() + 1);
        check.clear(operator, NUMBER + 1);
        assertEq(uint256(check.commitOf(operator, NUMBER + 1).status), uint256(CircuitCheck.Status.Void));
        assertEq(register.added().length, 0);
    }

    /// @dev A commit that a fault voided never posts its seeds, and holds back none made after it.
    function test_postSeeds_isNotHeldBackByACommitAFaultVoided() public {
        _commit();
        vm.prank(operator);
        check.commit(NUMBER + 1, _entries());
        vm.roll(check.commitOf(operator, NUMBER).drawBlock + SEED_WINDOW + 1);
        check.settleDeadline(operator, NUMBER);
        // Commit NUMBER + 1 is void, though nobody has settled it.
        assertEq(uint256(check.commitOf(operator, NUMBER + 1).status), uint256(CircuitCheck.Status.Pending));

        vm.roll(vm.getBlockNumber() + 1);
        vm.startPrank(operator);
        check.postBond();
        check.commit(NUMBER + 2, _entries());
        vm.stopPrank();
        _drawOf(NUMBER + 2);
        // NUMBER was never drawn, so the opened copies are read from this commit.
        bytes memory posted;
        for (uint32 p = 0; p < COPIES; p++) {
            if (!check.isKept(operator, NUMBER + 2, p)) posted = bytes.concat(posted, seeds[p]);
        }
        vm.prank(operator);
        check.postSeeds(NUMBER + 2, posted);
        assertEq(check.commitOf(operator, NUMBER + 2).seedsBlock, vm.getBlockNumber());
    }

    // -------------------- The circuit ID --------------------

    /// @dev The vector `rust/circuit`'s tests check its own circuit ID against, for the chain
    ///      31337, the contract 0x11.., the operator 0x22.., commit 5 and position 2.
    function test_circuitId_isTheOneTheRustProgramWorksOut() public {
        vm.chainId(31337);
        address at = address(0x1111111111111111111111111111111111111111);
        deployCodeTo("CircuitCheck.sol", abi.encode(_settings(SEED_WINDOW)), at);
        address otherOperator = address(0x2222222222222222222222222222222222222222);
        assertEq(
            CircuitCheck(at).circuitId(otherOperator, 5, 2),
            0x45e6af0381e5d5c59233867ec07416a38812a94a008b5848f908b7aa48c3703c
        );
    }
}
