// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test, Vm} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {ChallengeGraph} from "../../src/ChallengeGraph.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {Selection} from "../../src/Selection.sol";
import {ICircuitStock} from "../../src/interfaces/ICircuitStock.sol";
import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {PuzzleLib} from "../../src/libraries/PuzzleLib.sol";
import {HandList, HandStock} from "../utils/ChallengeFixture.sol";
import {SelectionBook} from "../utils/SelectionBook.sol";

contract ChallengeSetTest is Test, SelectionBook {
    using stdJson for string;

    /// @dev The selection contract a wiring test deploys, whose entries the book follows.
    ISelection internal wired;

    function _book() internal view override returns (ISelection) {
        return wired;
    }

    uint64 internal constant LIFETIME = 86_400;
    bytes32 internal constant TWEAK_TAG = 0xe80fe1639c9ca050e3af1b39c143c63e429cbceb15d940fbb5c5a1f4af57c5e9;
    bytes32 internal constant LEAF_TAG = 0xaeea8fdc4208983105734b58081d1e2638d35f1cb54008d4d357ca03be78e9ee;
    uint256 internal constant UNSPENDABLE_X = 0x50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0;

    /// @dev What an operator registers with, and the address it registers from.
    struct Registration {
        address account;
        bytes32 key;
        bytes script;
        uint256[2] ticketHint;
    }

    string internal json;
    HandStock internal stock;
    HandList internal list;
    ChallengeSet internal set;

    function setUp() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile("test/fixtures/challengeset.json");
        stock = new HandStock();
        list = new HandList();
        set = new ChallengeSet(_settings(3));
        Registration[] memory ops = _fixtureOperators();
        for (uint256 i = 0; i < 3; i++) {
            _register(set, ops[i]);
        }
        // Every epoch's picks go through them in the register's order.
        list.setOrder(_slots(3));
    }

    // -------------------- Helpers --------------------

    /// @dev What a selection contract this test controls is told of the epoch being signed: it
    ///      has ended, so mining closes at the minimum epoch time.
    function epochEnd() external pure returns (bool known, uint64 end) {
        return (true, 0);
    }

    /// @dev The first `n` operators of a register as picks name them, each by its position plus one.
    function _slots(uint256 n) internal pure returns (uint256[] memory slots) {
        slots = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            slots[i] = i + 1;
        }
    }

    /// @dev The test contract is the ceremony and the epoch bond of the sets it makes.
    function _settings(uint8 perRequest) internal view returns (ChallengeSet.Settings memory s) {
        s.ceremony = address(this);
        s.selection = ISelection(address(list));
        s.stock = stock;
        s.bond = address(this);
        s.depositUnit = uint64(json.readUint(".config.depositUnit"));
        s.coinValue = uint64(json.readUint(".config.coinValue"));
        s.dustLimit = uint64(json.readUint(".config.dustLimit"));
        s.challengeBurn = uint64(json.readUint(".config.challengeBurn"));
        s.firstWaitBlocks = uint16(json.readUint(".config.firstWaitBlocks"));
        s.secondWaitBlocks = uint16(json.readUint(".config.secondWaitBlocks"));
        s.proofDeadlineBlocks = uint16(json.readUint(".config.proofDeadlineBlocks"));
        s.circuitLifetime = LIFETIME;
        s.operatorsPerRequest = perRequest;
    }

    function _register(ChallengeSet to, Registration memory o) internal returns (uint256) {
        vm.prank(o.account);
        return to.register(o.key, o.script, o.ticketHint);
    }

    function _at(string memory base, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(base, "[", vm.toString(i), "]", field);
    }

    function _hint(string memory path) internal view returns (uint256[2] memory h) {
        uint256[] memory both = json.readUintArray(path);
        h = [both[0], both[1]];
    }

    function _fixtureOperators() internal view returns (Registration[] memory ops) {
        ops = new Registration[](3);
        for (uint256 i = 0; i < 3; i++) {
            ops[i] = Registration({
                account: json.readAddress(_at(".operators", i, ".account")),
                key: json.readBytes32(_at(".operators", i, ".key")),
                script: json.readBytes(_at(".operators", i, ".script")),
                ticketHint: _hint(_at(".operators", i, ".ticketHint"))
            });
        }
    }

    /// @dev An operator made from a number: its key is that number times the generator, and its
    ///      ticket's hint is worked out here the way a client works it out.
    function _operator(uint256 seed) internal returns (Registration memory o) {
        Vm.Wallet memory w = vm.createWallet(seed);
        o.account = w.addr;
        o.key = bytes32(w.publicKeyX);
        o.script = abi.encodePacked(bytes2(0x5120), o.key);
        bytes memory leaf = abi.encodePacked(bytes1(0x51), bytes3(0xb27520), o.key, bytes1(0xac));
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes32 leafHash = sha256(abi.encodePacked(LEAF_TAG, LEAF_TAG, bytes1(0xc0), uint8(leaf.length), leaf));
        uint256 tweak = uint256(sha256(abi.encodePacked(TWEAK_TAG, TWEAK_TAG, UNSPENDABLE_X, leafHash)));
        Vm.Wallet memory product = vm.createWallet(tweak);
        o.ticketHint = [product.publicKeyX, product.publicKeyY];
    }

    /// @dev Gives the fixture's three operators their one commit each, and every operator ten free
    ///      shares.
    function _fixtureStock() internal {
        for (uint256 i = 0; i < 3; i++) {
            uint256 position = json.readUint(_at(".circuits", i, ".position"));
            stock.addCleared(
                set,
                json.readAddress(_at(".operators", i, ".account")),
                1,
                ICircuitStock.Stock({
                    root: json.readBytes32(_at(".circuits", i, ".root")),
                    kept: [uint256(1) << position, 0],
                    // forge-lint: disable-next-line(unsafe-typecast)
                    copies: uint16(json.readUint(_at(".circuits", i, ".copies")))
                }),
                _now()
            );
            set.addShares(i, 10);
        }
    }

    function _now() internal view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(vm.getBlockNumber());
    }

    /// @dev The fixture request's context: its batch is itself alone, so its part has no proof.
    function _fixtureContext() internal view returns (ChallengeSet.Context memory ctx) {
        uint256 id = json.readUint(".id");
        ctx.first = id;
        ctx.circuits = new ChallengeSet.CircuitProof[](3);
        for (uint256 i = 0; i < 3; i++) {
            // Each operator's first commit, and the only copy it keeps.
            // forge-lint: disable-next-line(unsafe-typecast)
            ctx.assignment = bytes.concat(ctx.assignment, abi.encodePacked(uint32(i), uint24(0), uint16(0)));
            ChallengeSet.CircuitProof memory c = ctx.circuits[i];
            // forge-lint: disable-next-line(unsafe-typecast)
            c.position = uint16(json.readUint(_at(".circuits", i, ".position")));
            c.entry = json.readBytes(_at(".circuits", i, ".entry"));
            c.entryProof = json.readBytes32Array(_at(".circuits", i, ".entryProof"));
            c.claimConnectorHint = _hint(_at(".circuits", i, ".claimConnectorHint"));
            for (uint256 j = 0; j < 3; j++) {
                c.proofCoinHints[j] = _hint(_at(".circuits", i, string.concat(".proofCoinHints[", vm.toString(j), "]")));
            }
            c.proofConnectorHint = _hint(_at(".circuits", i, ".proofConnectorHint"));
        }
    }

    /// @dev Opens epoch 1 with the fixture's request, which takes the one circuit each of the
    ///      fixture's three operators has.
    function _openFixtureBatch() internal {
        _fixtureStock();
        assertEq(set.openBatch(1, json.readUint(".id"), 1), 1);
    }

    function _describe(ChallengeSet.Context memory ctx) internal view returns (ChallengeSet.Description memory) {
        return set.describe(
            json.readBytes32(".outputKey"),
            json.readUint(".id"),
            json.readBytes32(".claim"),
            json.readBytes(".request"),
            abi.encode(ctx)
        );
    }

    /// @dev The assignment the last `BatchOpened` in `logs` logged.
    function _assignmentOf(Vm.Log[] memory logs) internal pure returns (uint256 count, bytes memory assignment) {
        bytes32 topic = ChallengeSet.BatchOpened.selector;
        for (uint256 i = logs.length; i > 0; i--) {
            if (logs[i - 1].topics[0] != topic) continue;
            (count,, assignment) = abi.decode(logs[i - 1].data, (uint256, bytes32, bytes));
            return (count, assignment);
        }
        revert("no BatchOpened");
    }

    /// @dev A place of an assignment: the operator, its commit's place in its stock, and the circuit's
    ///      place among that commit's kept copies.
    function _place(bytes memory assignment, uint256 index)
        internal
        pure
        returns (uint256 op, uint256 commit, uint256 circuit)
    {
        uint256 word;
        assembly ("memory-safe") {
            word := shr(184, mload(add(add(assignment, 0x20), mul(index, 9))))
        }
        op = word >> 40;
        commit = (word >> 16) & 0xffffff;
        circuit = word & 0xffff;
    }

    /// @dev Opens `big`'s batch for `epoch`, and gives the assignment it logged.
    function _open(ChallengeSet big, uint64 epoch, uint256 first, uint256 maxCount)
        internal
        returns (uint256 count, bytes memory assignment)
    {
        vm.recordLogs();
        count = big.openBatch(epoch, first, maxCount);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (count == 0) {
            assertEq(logs.length, 0);
            return (0, assignment);
        }
        uint256 logged;
        (logged, assignment) = _assignmentOf(logs);
        assertEq(logged, count);
        assertEq(assignment.length, count * big.OPERATORS_PER_REQUEST() * 9);
        assertEq(big.batchCount(first), count);
    }

    /// @dev A set of `n` made-up operators taking `perRequest` operators a request. Every epoch's
    ///      picks go through them in the register's order.
    function _bigSet(uint256 n, uint8 perRequest) internal returns (ChallengeSet big) {
        big = new ChallengeSet(_settings(perRequest));
        for (uint256 i = 0; i < n; i++) {
            _register(big, _operator(1000 + i));
        }
        list.setOrder(_slots(n));
    }

    /// @dev Gives operator `i` of `big` a commit that keeps `kept` copies, each third of its copies,
    ///      drawn at `drawBlock`.
    function _giveStock(ChallengeSet big, uint256 i, uint64 number, uint256 kept, uint64 drawBlock) internal {
        uint256[2] memory bits;
        for (uint256 k = 0; k < kept; k++) {
            bits[(3 * k) >> 8] |= uint256(1) << ((3 * k) & 255);
        }
        stock.addCleared(
            big,
            big.operatorAt(i).account,
            number,
            // forge-lint: disable-next-line(unsafe-typecast)
            ICircuitStock.Stock({root: bytes32(0), kept: bits, copies: uint16(3 * kept)}),
            drawBlock
        );
    }

    /// @dev Gives each of the first `n` operators of `big` one commit that keeps `circuits` copies,
    ///      drawn now, and `shares` free shares.
    function _giveAll(ChallengeSet big, uint256 n, uint256 circuits, uint256 shares) internal {
        for (uint256 i = 0; i < n; i++) {
            _giveStock(big, i, 1, circuits, _now());
            big.addShares(i, shares);
        }
    }

    /// @dev An operator's `backingOf`. The getter returns the fields in the struct's order, which is how
    ///      the struct itself is encoded.
    function _backing(ChallengeSet big, uint256 operator) internal view returns (ChallengeSet.Backing memory) {
        (bool ok, bytes memory fields) = address(big).staticcall(abi.encodeCall(big.backingOf, (operator)));
        require(ok, "no such getter");
        return abi.decode(fields, (ChallengeSet.Backing));
    }

    // -------------------- Construction --------------------

    function test_constructor_keepsEachOperatorsTicketKey() public {
        assertEq(set.operatorCount(), 3);
        assertEq(set.signaturesPerRequest(), 9);
        assertEq(set.TICKET(), 1320);
        assertEq(set.PROOF_CONNECTOR_VALUE(), 990);
        assertEq(set.TIMEOUT_BLOCKS(), 2304);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(set.operatorAt(i).ticketKey, json.readBytes32(_at(".operators", i, ".ticketKey")));
        }
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NoSuchOperator.selector, 3));
        set.operatorAt(3);
    }

    function test_keyOf_givesEachOperatorsKeyAndZeroForAnyOtherAddress() public {
        for (uint256 i = 0; i < 3; i++) {
            ChallengeSet.Operator memory o = set.operatorAt(i);
            assertTrue(o.key != bytes32(0));
            assertEq(set.keyOf(o.account), o.key);
        }
        assertEq(set.keyOf(address(this)), bytes32(0));
        assertEq(set.keyOf(address(0)), bytes32(0));
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(ChallengeSet.Settings memory s) external {
        new ChallengeSet(s);
    }

    function test_constructor_rejectsBadSettings() public {
        ChallengeSet.Settings memory s = _settings(3);

        s.operatorsPerRequest = 8;
        vm.expectRevert(ChallengeSet.ChallengeSet__InvalidSettings.selector);
        this.build(s);
        s.operatorsPerRequest = 0;
        vm.expectRevert(ChallengeSet.ChallengeSet__InvalidSettings.selector);
        this.build(s);

        s = _settings(3);
        s.coinValue = 329;
        vm.expectRevert(ChallengeSet.ChallengeSet__InvalidSettings.selector);
        this.build(s);

        // The timeout is one relative lock: the first wait and the deadline together fit 16 bits.
        s = _settings(3);
        s.firstWaitBlocks = 65_000;
        s.proofDeadlineBlocks = 600;
        vm.expectRevert(ChallengeSet.ChallengeSet__InvalidSettings.selector);
        this.build(s);

        s = _settings(3);
        s.selection = ISelection(address(0));
        vm.expectRevert(ChallengeSet.ChallengeSet__InvalidSettings.selector);
        this.build(s);
    }

    // -------------------- Registering --------------------

    function test_register_addsTheCallerAtTheEndOfTheRegister() public {
        Registration memory o = _operator(77);
        assertEq(set.operatorSlot(o.account), 0);

        vm.expectEmit();
        emit ChallengeSet.OperatorRegistered(3, o.account, o.key, o.script);
        assertEq(_register(set, o), 3);

        assertEq(set.operatorCount(), 4);
        assertEq(set.operatorSlot(o.account), 4);
        assertEq(set.keyOf(o.account), o.key);
        ChallengeSet.Operator memory kept = set.operatorAt(3);
        assertEq(kept.account, o.account);
        assertEq(kept.key, o.key);
        assertEq(kept.script, o.script);
        assertTrue(kept.ticketKey != bytes32(0));
    }

    function test_register_takesAnAddressOnceAndOnlyWithAKeyAScriptAndAHintThatCheck() public {
        Registration memory o = _operator(77);
        _register(set, o);
        vm.prank(o.account);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__Registered.selector, o.account));
        set.register(o.key, o.script, o.ticketHint);

        // A key that is no point on the curve.
        Registration memory bad = _operator(78);
        vm.prank(bad.account);
        vm.expectRevert(ChallengeSet.ChallengeSet__BadOperator.selector);
        set.register(bytes32(uint256(5)), bad.script, bad.ticketHint);

        // A payout script nodes would not relay.
        vm.prank(bad.account);
        vm.expectRevert(ChallengeSet.ChallengeSet__BadOperator.selector);
        set.register(bad.key, hex"6a", bad.ticketHint);

        // A hint that is not the ticket's tweak times the generator.
        bad.ticketHint[0] ^= 1;
        vm.prank(bad.account);
        vm.expectRevert(ChallengeGraph.ChallengeGraph__BadHint.selector);
        set.register(bad.key, bad.script, bad.ticketHint);
        assertEq(set.operatorSlot(bad.account), 0);
    }

    // -------------------- Stock --------------------

    function test_addCommit_onlyForTheCircuitCheck() public {
        address account = set.operatorAt(0).account;
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NotStock.selector, address(this)));
        set.addCommit(account, 1, 1, _now());
    }

    function test_addCommit_keepsTheCommitAtTheEndOfItsOperatorsStock() public {
        ChallengeSet big = _bigSet(2, 1);
        list.setMiningEpoch(6);
        vm.expectEmit(address(big));
        emit ChallengeSet.CommitAdded(1, 0, 41, 10, 7, _now() + LIFETIME);
        _giveStock(big, 1, 41, 10, _now());
        _giveStock(big, 1, 40, 12, _now() - 1);
        ChallengeSet.ClearedCommit memory c = big.commitAt(1, 0);
        assertEq(c.number, 41);
        assertEq(c.kept, 10);
        assertEq(c.from, 7);
        assertEq(c.until, _now() + LIFETIME);
        c = big.commitAt(1, 1);
        assertEq(c.number, 40);
        assertEq(c.kept, 12);
        assertEq(c.until, _now() - 1 + LIFETIME);
        assertEq(_backing(big, 1).cleared, 2);
        assertEq(_backing(big, 0).cleared, 0);
        // Neither is in hand before it counts.
        assertEq(_backing(big, 1).reached, 0);
    }

    /// @dev A commit that clears while epoch 5 is being mined is in no draw of epoch 5's opening,
    ///      which is the next one, and in every draw from epoch 6's on.
    function test_openBatch_countsACommitFromTheOpeningAfterTheNext() public {
        ChallengeSet big = _bigSet(3, 3);
        list.setMiningEpoch(4);
        for (uint256 i = 0; i < 3; i++) {
            big.addShares(i, 10);
        }
        list.setMiningEpoch(5);
        for (uint256 i = 0; i < 3; i++) {
            _giveStock(big, i, 1, 10, _now());
        }
        (uint256 count,) = _open(big, 5, 0, 1);
        assertEq(count, 0);
        list.setMiningEpoch(6);
        (count,) = _open(big, 6, 0, 1);
        assertEq(count, 1);
    }

    /// @dev One of three operators clears its first commit an epoch after the others. It is drawn an
    ///      epoch after them too, whatever the picks land on.
    function test_openBatch_passesOverAnOperatorWhoseCommitDoesNotCountYet() public {
        ChallengeSet big = _bigSet(3, 1);
        list.setMiningEpoch(4);
        for (uint256 i = 0; i < 3; i++) {
            big.addShares(i, 10);
            if (i != 1) _giveStock(big, i, 1, 10, _now());
        }
        list.setMiningEpoch(5);
        _giveStock(big, 1, 1, 10, _now());
        (uint256 count, bytes memory assignment) = _open(big, 5, 0, 6);
        assertEq(count, 6);
        for (uint256 r = 0; r < 6; r++) {
            (uint256 op,,) = _place(assignment, r);
            assertTrue(op != 1);
        }
        assertEq(_backing(big, 1).reached, 0);
        (count, assignment) = _open(big, 6, 6, 3);
        assertEq(count, 3);
        (uint256 second,,) = _place(assignment, 1);
        assertEq(second, 1);
    }

    /// @dev Clearing a commit passes up to two of the operator's earlier ones that grew too old, and
    ///      takes in hand one that counts in the next opening.
    function test_addCommit_passesCommitsThatGrewTooOld() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(1);
        uint64 start = _now();
        for (uint64 c = 0; c < 4; c++) {
            _giveStock(big, 0, c, 5, start + c);
        }
        assertEq(_backing(big, 0).reached, 0);

        // Nothing is too old: the first is taken in hand once it counts.
        list.setMiningEpoch(2);
        _giveStock(big, 0, 4, 5, start + 4);
        ChallengeSet.Backing memory b = _backing(big, 0);
        assertEq(b.reached, 1);
        assertEq(b.left, 5);
        assertEq(b.until, start + LIFETIME);

        // The first three grow too old. One clearing passes two, so the third is in hand.
        vm.roll(start + LIFETIME + 3);
        _giveStock(big, 0, 5, 5, _now());
        assertEq(_backing(big, 0).reached, 3);
        assertEq(_backing(big, 0).until, start + 2 + LIFETIME);
        // The next goes on to the fourth, which can still be handed out.
        _giveStock(big, 0, 6, 5, _now());
        b = _backing(big, 0);
        assertEq(b.reached, 4);
        assertEq(b.until, start + 3 + LIFETIME);
        assertEq(b.cleared, 7);
        // One in hand that can be handed out stays there.
        _giveStock(big, 0, 7, 5, _now());
        assertEq(_backing(big, 0).reached, 4);
    }

    // -------------------- Shares --------------------

    function test_shares_onlyForTheEpochBond() public {
        bytes memory notBond = abi.encodeWithSelector(ChallengeSet.ChallengeSet__NotBond.selector, address(0xbad));
        vm.startPrank(address(0xbad));
        vm.expectRevert(notBond);
        set.addShares(0, 1);
        vm.expectRevert(notBond);
        set.retireShares(0, 1);
        vm.expectRevert(notBond);
        set.takeShares(0);
        vm.stopPrank();
    }

    /// @dev Shares that come free while epoch 5 is being mined back nothing at epoch 5's opening, and
    ///      those that came free earlier do.
    function test_addShares_countsFromTheOpeningAfterTheNext() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(3);
        _giveStock(big, 0, 1, 50, _now());
        big.addShares(0, 2);
        list.setMiningEpoch(5);
        big.addShares(0, 3);
        big.addShares(0, 1);
        ChallengeSet.Backing memory b = _backing(big, 0);
        assertEq(b.shares, 6);
        assertEq(b.later, 4);
        assertEq(b.laterFrom, 6);
        // The two of epoch 3 back a request each, and the four of epoch 5 none.
        (uint256 count,) = _open(big, 5, 0, 10);
        assertEq(count, 2);
        assertEq(_backing(big, 0).shares, 4);
        (count,) = _open(big, 6, 2, 10);
        assertEq(count, 4);
        assertEq(_backing(big, 0).shares, 0);
    }

    function test_addShares_keepsThoseThatCountAlreadyCounting() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(4);
        _giveStock(big, 0, 1, 50, _now());
        big.addShares(0, 5);
        // More come free an epoch later. The first five count in the next opening, epoch 5's.
        list.setMiningEpoch(5);
        big.addShares(0, 7);
        assertEq(_backing(big, 0).later, 7);
        (uint256 count,) = _open(big, 5, 0, 60);
        assertEq(count, 5);
    }

    function test_addShares_refusesMoreThanItCanCount() public {
        uint256 most = type(uint24).max;
        set.addShares(0, most);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__TooManyShares.selector, most + 1));
        set.addShares(0, 1);
    }

    /// @dev Shares retired while epoch 5 is being mined still back requests at its opening, and none at
    ///      epoch 6's. They can be taken once epoch 5 has opened, less those its batch took.
    function test_retireShares_leavesTheDrawsFromTheOpeningAfterTheNext() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(3);
        _giveStock(big, 0, 1, 50, _now());
        big.addShares(0, 10);
        list.setMiningEpoch(5);
        big.retireShares(0, 8);
        assertEq(big.takeShares(0), 0);
        assertEq(_backing(big, 0).leaving, 8);
        assertEq(big.capacityOf(0, 100), 2);

        // All ten back requests at the next opening, which takes four.
        (uint256 count,) = _open(big, 5, 0, 4);
        assertEq(count, 4);
        list.setMiningEpoch(6);
        // None of the eight backs one after it: six are left, all of them leaving.
        (count,) = _open(big, 6, 4, 4);
        assertEq(count, 0);
        assertEq(big.takeShares(0), 6);
        ChallengeSet.Backing memory b = _backing(big, 0);
        assertEq(b.shares, 0);
        assertEq(b.leaving, 0);
        assertEq(big.takeShares(0), 0);
    }

    function test_retireShares_addsUpWithinAnEpochAndWaitsForThoseThatAreDue() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(3);
        big.addShares(0, 10);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__TooFewShares.selector, 10, 11));
        big.retireShares(0, 11);
        big.retireShares(0, 4);
        big.retireShares(0, 5);
        assertEq(_backing(big, 0).leaving, 9);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__TooFewShares.selector, 10, 11));
        big.retireShares(0, 2);
        // Once they are due, they have to be taken before more are retired.
        list.setMiningEpoch(4);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__SharesDue.selector, 0));
        big.retireShares(0, 1);
        assertEq(big.takeShares(0), 9);
        big.retireShares(0, 1);
        assertEq(_backing(big, 0).shares, 1);
    }

    /// @dev Any run of shares added, retired and taken, and of openings, against a plain count of
    ///      the shares by the epoch each counts from. An opening takes as many requests as the shares
    ///      that count in it, and what is taken out never goes past what was free.
    function testFuzz_shares_countAsTheyWereAddedAndRetired(uint256 seed) public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(1);
        _giveStock(big, 0, 1, 170, _now());
        uint64 epoch = 1;
        // By the model: the shares that count in the next opening, those that count later, and those
        // asked for, with whether they are due.
        uint256 counting;
        uint256 later;
        uint256 asked;
        bool due;
        uint256 first;
        for (uint256 step = 0; step < 24; step++) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            uint256 n = (r >> 8) % 6;
            if (r % 4 == 0) {
                big.addShares(0, n);
                later += n;
            } else if (r % 4 == 1) {
                uint256 free = counting + later;
                if (asked != 0 && due) {
                    vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__SharesDue.selector, 0));
                    big.retireShares(0, n);
                } else if (asked + n > free) {
                    vm.expectRevert(
                        abi.encodeWithSelector(ChallengeSet.ChallengeSet__TooFewShares.selector, free, asked + n)
                    );
                    big.retireShares(0, n);
                } else {
                    big.retireShares(0, n);
                    asked += n;
                    due = false;
                }
            } else if (r % 4 == 2) {
                uint256 taken = big.takeShares(0);
                if (!due || asked == 0) {
                    assertEq(taken, 0);
                } else {
                    uint256 free = counting + later;
                    assertEq(taken, asked < free ? asked : free);
                    // Shares are alike: those that count go first.
                    uint256 fromLater = taken > counting ? taken - counting : 0;
                    counting -= taken - fromLater;
                    later -= fromLater;
                    asked = 0;
                }
            } else {
                // The epoch being mined opens, and mining moves on.
                list.setMiningEpoch(epoch + 1);
                uint256 able = counting;
                if (due) {
                    // Those asked for before the last opening count no more.
                    uint256 free = counting + later;
                    uint256 stay = free > asked ? free - asked : 0;
                    able = stay > later ? stay - later : 0;
                }
                uint256 most = 1 + (r >> 16) % 4;
                uint256 count = big.openBatch(epoch, first, most);
                assertEq(count, able < most ? able : most, "requests backed");
                first += count;
                counting = counting - count + later;
                later = 0;
                if (asked != 0) due = true;
                epoch++;
            }
            assertEq(_backing(big, 0).shares, counting + later, "free shares");
        }
    }

    function test_capacityOf_countsCircuitsAndSharesWhetherTheyCountYetOrNot() public {
        ChallengeSet big = _bigSet(2, 1);
        list.setMiningEpoch(2);
        uint64 start = _now();
        _giveStock(big, 0, 1, 10, start);
        _giveStock(big, 0, 2, 10, start + 5);
        assertEq(big.capacityOf(0, 100), 0);
        big.addShares(0, 30);
        assertEq(big.capacityOf(0, 100), 20);
        assertEq(big.capacityOf(0, 7), 7);
        assertEq(big.capacityOf(0, 0), 0);
        // An opening takes three, all of the first commit, which then grows too old.
        list.setMiningEpoch(3);
        (uint256 count,) = _open(big, 3, 0, 3);
        assertEq(count, 3);
        assertEq(big.capacityOf(0, 100), 17);
        vm.roll(start + LIFETIME + 1);
        assertEq(big.capacityOf(0, 100), 10);
        big.retireShares(0, 24);
        assertEq(big.capacityOf(0, 100), 3);
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NoSuchOperator.selector, 2));
        big.capacityOf(2, 1);
    }

    /// @dev The set names an operator as one that can back a request only while it holds both a share
    ///      it is not taking out of its bond and a circuit. An address that never registered, and one
    ///      that holds a share alone or a circuit alone, read as zero.
    function test_backedSlot_namesAnOperatorWhileItHoldsAShareAndACircuit() public {
        ChallengeSet big = _bigSet(2, 1);
        list.setMiningEpoch(2);
        address first = big.operatorAt(0).account;
        address second = big.operatorAt(1).account;
        assertEq(big.backedSlot(address(0xbad)), 0);
        assertEq(big.operatorSlot(first), 1);
        assertEq(big.backedSlot(first), 0);

        // The first holds a circuit and no share, the second a share and no circuit.
        _giveStock(big, 0, 1, 2, _now());
        big.addShares(1, 1);
        assertEq(big.backedSlot(first), 0);
        assertEq(big.operatorSlot(second), 2);
        assertEq(big.backedSlot(second), 0);

        // With both, each is named by its position plus one, though neither counts in the next
        // opening yet.
        big.addShares(0, 2);
        _giveStock(big, 1, 1, 2, _now());
        assertEq(big.backedSlot(first), 1);
        assertEq(big.backedSlot(second), 2);

        // A share being taken out of the bond backs nothing from the opening after the next one on.
        big.retireShares(0, 1);
        assertEq(big.backedSlot(first), 1);
        big.retireShares(0, 1);
        assertEq(big.backedSlot(first), 0);
        assertEq(big.backedSlot(second), 2);
    }

    /// @dev A circuit backs a request until it is handed out or its commit grows too old.
    function test_backedSlot_countsNoCircuitThatIsHandedOutOrTooOld() public {
        ChallengeSet big = _bigSet(1, 1);
        list.setMiningEpoch(2);
        address operator = big.operatorAt(0).account;
        uint64 start = _now();
        _giveStock(big, 0, 1, 1, start);
        big.addShares(0, 5);
        assertEq(big.backedSlot(operator), 1);

        // The opening of epoch 3 hands out the one circuit, and four shares stay free.
        list.setMiningEpoch(3);
        (uint256 count,) = _open(big, 3, 0, 5);
        assertEq(count, 1);
        assertEq(_backing(big, 0).shares, 4);
        assertEq(big.backedSlot(operator), 0);

        // A second commit clears, and the operator can back a request until that one is too old.
        _giveStock(big, 0, 2, 3, start);
        assertEq(big.backedSlot(operator), 1);
        vm.roll(start + LIFETIME);
        assertEq(big.backedSlot(operator), 1);
        vm.roll(start + LIFETIME + 1);
        assertEq(big.backedSlot(operator), 0);
    }

    // -------------------- The builder's transactions --------------------

    function test_describe_matchesTheTransactionBuilder() public {
        _openFixtureBatch();
        ChallengeSet.Description memory d = _describe(_fixtureContext());

        assertEq(d.depositTxid, json.readBytes32(".depositTxid"));
        bytes32[] memory claims = json.readBytes32Array(".claimTxids");
        bytes32[] memory proofs = json.readBytes32Array(".proofTxids");
        bytes32[] memory quick = json.readBytes32Array(".quickPayoutTxids");
        bytes32[] memory slow = json.readBytes32Array(".slowPayoutTxids");
        for (uint256 i = 0; i < 3; i++) {
            assertEq(d.operators[i], i);
            assertEq(d.claimTxids[i], claims[i]);
            assertEq(d.proofTxids[i], proofs[i]);
            (bytes32 q, bytes32 s) = set.payoutTransactionIds(d.depositTxid, i, claims[i], proofs[i]);
            assertEq(q, quick[i]);
            assertEq(s, slow[i]);
        }
        bytes32[] memory expected = json.readBytes32Array(".messages");
        assertEq(d.messages.length, expected.length);
        for (uint256 m = 0; m < expected.length; m++) {
            assertEq(d.messages[m], expected[m]);
        }

        uint32[] memory ops = new uint32[](3);
        (ops[0], ops[1], ops[2]) = (0, 1, 2);
        assertEq(
            set.depositTransactionId(
                json.readBytes32(".outputKey"),
                json.readUint(".id"),
                json.readBytes32(".claim"),
                json.readBytes(".request"),
                ops
            ),
            d.depositTxid
        );
    }

    function test_message_matchesEachOfDescribe() public {
        _openFixtureBatch();
        bytes memory context = abi.encode(_fixtureContext());
        bytes32[] memory expected = json.readBytes32Array(".messages");
        for (uint256 m = 0; m < expected.length; m++) {
            bytes32 got = set.message(
                json.readBytes32(".outputKey"),
                json.readUint(".id"),
                json.readBytes32(".claim"),
                json.readBytes(".request"),
                context,
                m
            );
            assertEq(got, expected[m]);
        }
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NoSuchMessage.selector, 9));
        set.message(
            json.readBytes32(".outputKey"),
            json.readUint(".id"),
            json.readBytes32(".claim"),
            json.readBytes(".request"),
            context,
            9
        );
    }

    function test_describe_refusesWhatItCannotCheck() public {
        _openFixtureBatch();

        // A circuit's product that is not its tweak times the generator.
        ChallengeSet.Context memory ctx = _fixtureContext();
        ctx.circuits[1].proofCoinHints[2][1] ^= 2;
        vm.expectRevert(ChallengeGraph.ChallengeGraph__BadHint.selector);
        _describe(ctx);

        // An entry that is not in its commit.
        ctx = _fixtureContext();
        ctx.circuits[0].entry[100] ^= 0x01;
        vm.expectRevert(ChallengeSet.ChallengeSet__BadEntry.selector);
        _describe(ctx);

        // Another operator's circuit in a place.
        ctx = _fixtureContext();
        ctx.assignment[12] = 0x02;
        vm.expectRevert(ChallengeSet.ChallengeSet__BadAssignment.selector);
        _describe(ctx);

        // A copy the commit's draw did not keep, and one past the commit's end.
        ctx = _fixtureContext();
        ctx.circuits[0].position ^= 1;
        vm.expectRevert(ChallengeSet.ChallengeSet__BadEntry.selector);
        _describe(ctx);
        ctx.circuits[0].position = 512;
        vm.expectRevert(ChallengeSet.ChallengeSet__BadEntry.selector);
        _describe(ctx);

        // A batch that does not hold the request.
        ctx = _fixtureContext();
        ctx.first = ctx.first + 1;
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NotInBatch.selector, json.readUint(".id")));
        _describe(ctx);

        // A circuit for each of the request's operators, no more and no fewer.
        ctx = _fixtureContext();
        ChallengeSet.CircuitProof[] memory two = new ChallengeSet.CircuitProof[](2);
        (two[0], two[1]) = (ctx.circuits[0], ctx.circuits[1]);
        ctx.circuits = two;
        vm.expectRevert(ChallengeSet.ChallengeSet__BadContext.selector);
        _describe(ctx);
    }

    function test_validate_takesARequestThatPaysEveryTicket() public view {
        set.validate(json.readBytes32(".claim"), json.readBytes(".request"));
    }

    // -------------------- Opening a batch --------------------

    function test_openBatch_onlyForTheCeremony() public {
        vm.prank(address(0xbad));
        vm.expectRevert(abi.encodeWithSelector(ChallengeSet.ChallengeSet__NotCeremony.selector, address(0xbad)));
        set.openBatch(1, 0, 1);
    }

    function test_openBatch_takesACircuitAndAShareOfEachOperatorDrawn() public {
        _openFixtureBatch();
        for (uint256 i = 0; i < 3; i++) {
            ChallengeSet.Backing memory b = _backing(set, i);
            assertEq(b.shares, 9);
            assertEq(b.reached, 1);
            assertEq(b.taken, 1);
            assertEq(b.left, 0);
        }
        uint256 id = json.readUint(".id");
        assertEq(set.batchCount(id), 1);
        assertEq(set.batchCount(id + 1), 0);
    }

    function test_isAssigned_holdsARequestsPartOfItsBatchAlone() public {
        ChallengeSet big = _bigSet(7, 3);
        _giveAll(big, 7, 20, 20);
        (uint256 count, bytes memory assignment) = _open(big, 1, 10, 5);
        assertEq(count, 5);
        bytes[] memory parts = new bytes[](5);
        bytes32[] memory leaves = new bytes32[](5);
        for (uint256 r = 0; r < 5; r++) {
            parts[r] = new bytes(27);
            for (uint256 b = 0; b < 27; b++) {
                parts[r][b] = assignment[27 * r + b];
            }
            leaves[r] = keccak256(parts[r]);
        }
        // The second request's part, with the path of a tree of five.
        bytes32[] memory proof = new bytes32[](3);
        proof[0] = leaves[0];
        proof[1] = keccak256(abi.encode(leaves[2], leaves[3]));
        proof[2] = leaves[4];
        assertTrue(big.isAssigned(10, 1, parts[1], proof));
        assertFalse(big.isAssigned(10, 0, parts[1], proof));
        assertFalse(big.isAssigned(10, 1, parts[2], proof));
        assertFalse(big.isAssigned(11, 1, parts[1], proof));
        assertFalse(big.isAssigned(10, 5, parts[1], proof));
        proof[2] = bytes32(0);
        assertFalse(big.isAssigned(10, 1, parts[1], proof));
        assertFalse(big.isAssigned(10, 1, parts[1], new bytes32[](2)));
        assertFalse(big.isAssigned(10, 1, bytes.concat(parts[1], parts[2]), proof));
    }

    /// @dev The picks go through the operators in order, so each request gets the next ones that are
    ///      not in it yet, and each operator's circuits go out in the order of its stock.
    function test_openBatch_takesTheNextPicksThatCanServe() public {
        ChallengeSet big = _bigSet(4, 3);
        _giveAll(big, 4, 10, 10);
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 4);
        assertEq(count, 4);
        for (uint256 p = 0; p < 12; p++) {
            (uint256 op, uint256 commit, uint256 circuit) = _place(assignment, p);
            assertEq(op, p % 4);
            assertEq(commit, 0);
            assertEq(circuit, p / 4);
        }
    }

    function test_openBatch_opensNothingWithFewerOperatorsThanARequestNeeds() public {
        ChallengeSet big = _bigSet(2, 3);
        _giveAll(big, 2, 10, 10);
        (uint256 count,) = _open(big, 1, 0, 5);
        assertEq(count, 0);
        assertEq(big.batchCount(0), 0);
        // Nothing was taken from either.
        assertEq(_backing(big, 0).shares, 10);
        assertEq(big.capacityOf(1, 100), 10);
    }

    /// @dev An operator serves as many requests as it has both circuits and shares for, and the batch
    ///      ends where too few are left for a request.
    function test_openBatch_endsWhereTheOperatorsRunOut() public {
        ChallengeSet big = _bigSet(4, 3);
        // Five circuits and nine shares, nine and five, and two with plenty of both.
        uint256[4] memory circuits = [uint256(5), 9, 50, 50];
        uint256[4] memory shares = [uint256(9), 5, 50, 50];
        for (uint256 i = 0; i < 4; i++) {
            _giveStock(big, i, 1, circuits[i], _now());
            big.addShares(i, shares[i]);
        }
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 60);
        uint256[4] memory served;
        for (uint256 p = 0; p < 3 * count; p++) {
            (uint256 op,,) = _place(assignment, p);
            served[op]++;
        }
        // Each request has one of the first two at least, which serve five each.
        assertEq(served[0], 5);
        assertEq(served[1], 5);
        assertLe(count, 10);
        assertGe(count, 5);
    }

    function test_openBatch_goesOnWhereTheLastBatchStopped() public {
        ChallengeSet big = _bigSet(3, 3);
        for (uint256 i = 0; i < 3; i++) {
            _giveStock(big, i, 1, 10, _now());
            _giveStock(big, i, 2, 10, _now());
            big.addShares(i, 100);
        }
        (uint256 count,) = _open(big, 1, 0, 4);
        assertEq(count, 4);
        bytes memory assignment;
        (count, assignment) = _open(big, 2, 4, 12);
        assertEq(count, 12);
        // Each operator gave its first four circuits to the first batch.
        (uint256 op, uint256 commit, uint256 circuit) = _place(assignment, 0);
        assertEq(op, 0);
        assertEq(commit, 0);
        assertEq(circuit, 4);
        // The second batch runs into the second commit.
        (, commit, circuit) = _place(assignment, 35);
        assertEq(commit, 1);
        assertEq(circuit, 5);
        ChallengeSet.Backing memory b = _backing(big, 2);
        assertEq(b.reached, 2);
        assertEq(b.taken, 6);
        assertEq(b.left, 4);
        assertEq(b.shares, 84);
    }

    function test_openBatch_handsOutCircuitsFromOneCommitAfterAnother() public {
        ChallengeSet big = _bigSet(3, 3);
        for (uint256 i = 0; i < 3; i++) {
            for (uint64 c = 0; c < 20; c++) {
                _giveStock(big, i, c, 1, _now());
            }
            big.addShares(i, 100);
        }
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 60);
        assertEq(count, 20);
        for (uint256 r = 0; r < 20; r++) {
            (, uint256 commit, uint256 circuit) = _place(assignment, r * 3);
            assertEq(commit, r);
            assertEq(circuit, 0);
        }
        assertEq(_backing(big, 0).reached, 20);
    }

    function test_openBatch_handsOutNoCircuitOfACommitTooOld() public {
        ChallengeSet big = _bigSet(3, 3);
        uint64 start = _now();
        for (uint256 i = 0; i < 3; i++) {
            _giveStock(big, i, 1, 10, start);
            _giveStock(big, i, 2, 10, start + 1);
            _giveStock(big, i, 3, 10, start + 2);
            big.addShares(i, 100);
        }
        // The last block of the first commit's circuits.
        vm.roll(start + LIFETIME);
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 2);
        assertEq(count, 2);
        (, uint256 commit, uint256 circuit) = _place(assignment, 3);
        assertEq(commit, 0);
        assertEq(circuit, 1);
        // Two blocks on, the first two commits are too old, with circuits left in them.
        vm.roll(start + LIFETIME + 2);
        (count, assignment) = _open(big, 2, 2, 2);
        assertEq(count, 2);
        (, commit, circuit) = _place(assignment, 0);
        assertEq(commit, 2);
        assertEq(circuit, 0);
        // Then every one of them is, and nobody can serve.
        vm.roll(start + LIFETIME + 3);
        (count,) = _open(big, 3, 4, 2);
        assertEq(count, 0);
    }

    function test_openBatch_drawsBySetting() public {
        ChallengeSet big = _bigSet(4, 2);
        _giveAll(big, 4, 20, 20);
        assertEq(big.signaturesPerRequest(), 6);
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 20);
        assertEq(count, 20);
        assertEq(assignment.length, 20 * 2 * 9);
    }

    /// @dev Nine credits in ten are the first operator's, and nine requests in ten go to it.
    function test_openBatch_givesAnOperatorAChanceForEachCreditItHolds() public {
        ChallengeSet big = _bigSet(2, 1);
        _giveAll(big, 2, 100, 100);
        uint256[] memory credits = new uint256[](10);
        for (uint256 c = 0; c < 10; c++) {
            credits[c] = c == 4 ? 2 : 1;
        }
        list.setCredits(3, credits);
        vm.prevrandao(bytes32(uint256(0x99)));
        (uint256 count, bytes memory assignment) = _open(big, 3, 0, 100);
        assertEq(count, 100);
        uint256 first;
        for (uint256 r = 0; r < 100; r++) {
            (uint256 op,,) = _place(assignment, r);
            if (op == 0) first++;
        }
        // Nine chances in ten, give or take what a hundred draws vary by.
        assertGt(first, 80);
        assertLt(first, 100);
    }

    // -------------------- One address, one place of a request --------------------

    /// @dev Checks every request of an assignment: its places hold `perRequest` different operators of
    ///      the register's first `n`. Returns how many requests hold operator `watched`.
    function _assertNoOperatorTwice(
        bytes memory assignment,
        uint256 count,
        uint256 perRequest,
        uint256 n,
        uint256 watched
    ) internal pure returns (uint256 holding) {
        for (uint256 r = 0; r < count; r++) {
            uint256 seen;
            for (uint256 j = 0; j < perRequest; j++) {
                (uint256 op,,) = _place(assignment, r * perRequest + j);
                assertLt(op, n);
                assertEq(seen & (uint256(1) << op), 0, "an operator holds two places of one request");
                seen |= uint256(1) << op;
            }
            if (seen & (uint256(1) << watched) != 0) holding++;
        }
    }

    /// @dev One operator holds 59 of 64 credits, with circuits and shares for every request. The picks
    ///      land on it again and again, and it takes one place of each request and never a second: the
    ///      other four are four other addresses of the register (SPEC.md section 8, settled).
    function test_openBatch_givesNoRequestTheSameOperatorTwice() public {
        ChallengeSet big = _bigSet(6, 5);
        _giveAll(big, 6, 60, 60);
        uint256[] memory credits = new uint256[](64);
        for (uint256 c = 0; c < 64; c++) {
            credits[c] = c < 5 ? c + 2 : 1;
        }
        list.setCredits(1, credits);
        bytes32 random = bytes32(uint256(0x1234));
        vm.prevrandao(random);
        // Most of the opening's first picks are the one operator's.
        uint256[] memory picks = list.operatorPicks(1, keccak256(abi.encode(random, uint64(1), uint256(0))), 0, 32);
        uint256 landed;
        for (uint256 i = 0; i < 32; i++) {
            if (picks[i] == 1) landed++;
        }
        assertGt(landed, 24);

        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 60);
        assertGt(count, 4);
        assertEq(_assertNoOperatorTwice(assignment, count, 5, 6, 0), count);
        // It gave one circuit and one share for each request, and no more.
        ChallengeSet.Backing memory b = _backing(big, 0);
        assertEq(b.taken, count);
        assertEq(b.shares, 60 - count);
    }

    /// @dev However the credit is spread and whatever each operator can back, in one opening after
    ///      another, no request holds an operator twice. Every operator has four credits, and one of
    ///      them all the rest.
    function testFuzz_openBatch_givesNoRequestTheSameOperatorTwice(uint256 seed, uint8 perRequest, uint8 operators)
        public
    {
        perRequest = uint8(_bound(perRequest, 2, 7));
        uint256 n = _bound(operators, perRequest, 12);
        ChallengeSet big = _bigSet(n, perRequest);
        for (uint256 i = 0; i < n; i++) {
            _giveStock(big, i, 1, 1 + uint256(keccak256(abi.encode(seed, "circuits", i))) % 60, _now());
            big.addShares(i, 1 + uint256(keccak256(abi.encode(seed, "shares", i))) % 60);
        }
        uint256 heavy = uint256(keccak256(abi.encode(seed, "heavy"))) % n;
        uint256[] memory credits = new uint256[](64);
        for (uint256 c = 0; c < 64; c++) {
            // A place in sixteen of the heavy operator's is one no credit holds.
            credits[c] = c < 4 * n ? c % n + 1 : c % 16 == 15 ? 0 : heavy + 1;
        }
        uint256 first;
        for (uint64 epoch = 1; epoch <= 3; epoch++) {
            list.setCredits(epoch, credits);
            vm.prevrandao(keccak256(abi.encode(seed, epoch)));
            (uint256 count, bytes memory assignment) = _open(big, epoch, first, 60);
            // Every operator can back one request at least, so the first opening fills one.
            if (epoch == 1) assertGt(count, 0);
            _assertNoOperatorTwice(assignment, count, perRequest, n, heavy);
            first += count;
        }
    }

    // -------------------- The share of the credit that can serve --------------------

    /// @dev `able` operators that can serve and `others` that cannot, with one credit each, and
    ///      `empty` places no credit holds, which the picks go through in that order.
    function _ablePicks(uint256 able, uint256 others, uint256 empty) internal returns (ChallengeSet big) {
        big = _bigSet(able + others, 1);
        _giveAll(big, able, 100, 100);
        uint256[] memory order = new uint256[](able + others + empty);
        for (uint256 i = 0; i < able + others; i++) {
            order[i] = i + 1;
        }
        list.setOrder(order);
    }

    function test_openBatch_takesNothingWhenFewerThanHalfThePicksLandOnAnOperatorThatCanServe() public {
        // Sixteen of thirty-two, and fifteen.
        (uint256 count,) = _open(_ablePicks(16, 16, 0), 1, 0, 1);
        assertEq(count, 1);
        (count,) = _open(_ablePicks(15, 17, 0), 1, 0, 1);
        assertEq(count, 0);
    }

    function test_openBatch_countsAnEmptyPlaceNeitherWay() public {
        // Eight of sixteen credits, and half the places with no credit.
        (uint256 count,) = _open(_ablePicks(8, 8, 16), 1, 0, 1);
        assertEq(count, 1);
        (count,) = _open(_ablePicks(7, 9, 16), 1, 0, 1);
        assertEq(count, 0);
    }

    /// @dev Where few operators mine, all of one lot of picks can fall on places nobody filled. The next
    ///      lot is drawn, until the opening has looked at as many as it may.
    function test_openBatch_goesOnPastPicksThatAllLandOnEmptyPlaces() public {
        ChallengeSet big = _bigSet(3, 3);
        _giveAll(big, 3, 10, 10);
        // Three lots of nothing but empty places, and the three operators at the end of the fourth.
        uint256[] memory order = new uint256[](128);
        (order[125], order[126], order[127]) = (1, 2, 3);
        list.setOrder(order);
        (uint256 count,) = _open(big, 1, 0, 10);
        // The 28 lots an opening may look at come round seven times.
        assertEq(count, 7);

        // No credit at all gives nothing, whatever the operators could back.
        list.setOrder(new uint256[](1));
        (count,) = _open(big, 2, 0, 10);
        assertEq(count, 0);
    }

    /// @dev Four operators in five hold little, and the fifth a lot. Once the four have nothing left,
    ///      the batch ends, where every request after would fall to the fifth.
    function test_openBatch_endsOnceTheFewThatCanServeHoldLessThanHalfThePicks() public {
        ChallengeSet big = _bigSet(5, 1);
        for (uint256 i = 0; i < 5; i++) {
            uint256 n = i == 4 ? 100 : 8;
            _giveStock(big, i, 1, n, _now());
            big.addShares(i, n);
        }
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, 100);
        uint256 fifth;
        for (uint256 r = 0; r < count; r++) {
            (uint256 op,,) = _place(assignment, r);
            if (op == 4) fifth++;
        }
        // The 32 requests of the four, and the fifth's fair share of the picks of those sets: a set
        // goes on being used once it is drawn.
        assertEq(count - fifth, 32);
        assertLe(fifth, 13);
        // It had plenty left.
        assertGt(big.capacityOf(4, 100), 80);
    }

    // -------------------- What an opening may look at --------------------

    /// @dev One operator holds nearly every credit. Each request needs two more, so most picks land on
    ///      one it has already, and the batch ends when the opening has looked at as many as it may.
    function test_openBatch_endsWhenItsLooksRunOut() public {
        ChallengeSet big = _bigSet(3, 3);
        _giveAll(big, 3, 150, 150);
        uint256[] memory order = new uint256[](30);
        for (uint256 i = 0; i < 30; i++) {
            order[i] = i == 10 ? 2 : i == 20 ? 3 : 1;
        }
        list.setOrder(order);
        (uint256 count,) = _open(big, 1, 0, 60);
        // Each turn through the thirty picks fills one request at its twenty-first. The looks have room
        // for 28 sets of 32 picks, in which that comes round thirty times.
        assertEq(count, 30);
    }

    /// @dev Every operator has a long row of commits that grew too old in front of one that can still
    ///      be handed out. The first opening runs out of looks before it finds enough operators, and
    ///      keeps how far it came, so the next ones go on from there and one fills the request.
    function test_openBatch_getsPastALongRowOfOldCommitsOverSeveralOpenings() public {
        ChallengeSet big = _bigSet(3, 3);
        uint64 start = _now();
        for (uint256 i = 0; i < 3; i++) {
            for (uint64 c = 0; c < 400; c++) {
                _giveStock(big, i, c, 1, start);
            }
            _giveStock(big, i, 400, 10, start + 1);
            big.addShares(i, 10);
        }
        vm.roll(start + LIFETIME + 1);
        (uint256 count,) = _open(big, 1, 0, 1);
        assertEq(count, 0);
        uint256 reached = _backing(big, 0).reached + _backing(big, 1).reached + _backing(big, 2).reached;
        assertGt(reached, 800);
        (count,) = _open(big, 2, 0, 1);
        assertEq(count, 1);
        assertEq(_backing(big, 2).reached, 401);
    }

    // -------------------- The draw against a plain one --------------------

    /// @dev What `_plainDraw` works from: for each operator the circuits and shares it has that count, and
    ///      how many picks and commits the opening has looked at.
    struct Plain {
        uint256[] circuits;
        uint256[] shares;
        uint256 looks;
    }

    /// @dev Whether an operator can back one more request in the plain draw. Each operator's last commit
    ///      does not count yet, and finding that out, for one with shares whose circuits ran out, is a
    ///      look.
    function _plainServes(Plain memory p, uint256 operator) internal pure returns (bool) {
        if (p.shares[operator] == 0) return false;
        if (p.circuits[operator] != 0) return true;
        if (p.looks < 900) p.looks++;
        return false;
    }

    /// @dev Takes the plain draw's next 32 picks into `picks` from `drawn` on, and marks in `usable` those
    ///      that land on an operator that can back a request. False when the opening may look at no more,
    ///      and when fewer than half of the picks that land on a credit land on such an operator.
    function _plainPicks(
        Plain memory p,
        uint64 epoch,
        bytes32 seed,
        uint256[] memory picks,
        bool[] memory usable,
        uint256 drawn
    ) internal view returns (bool) {
        if (p.looks + 32 > 900) return false;
        uint256[] memory more = list.operatorPicks(epoch, seed, drawn, 32);
        p.looks += 32;
        uint256 landed;
        uint256 credits;
        for (uint256 i = 0; i < 32; i++) {
            picks[drawn + i] = more[i];
            if (more[i] == 0) continue;
            credits++;
            usable[drawn + i] = _plainServes(p, more[i] - 1);
            if (usable[drawn + i]) landed++;
        }
        return landed * 2 >= credits;
    }

    /// @dev The draw written plainly, from the same picks: the operators of each request in order.
    function _plainDraw(ChallengeSet big, Plain memory p, uint64 epoch, uint256 maxCount, bytes32 random)
        internal
        view
        returns (uint256[] memory chosen)
    {
        uint256 k = big.OPERATORS_PER_REQUEST();
        chosen = new uint256[](maxCount * k);
        bytes32 seed = keccak256(abi.encode(random, epoch, uint256(0)));
        uint256[] memory picks = new uint256[](900);
        bool[] memory usable = new bool[](900);
        uint256 drawn;
        uint256 next;
        uint256 filled;
        while (filled < maxCount * k) {
            if (next == drawn) {
                if (!_plainPicks(p, epoch, seed, picks, usable, drawn)) break;
                drawn += 32;
            }
            uint256 slot = picks[next];
            if (!usable[next++]) continue;
            bool taken;
            for (uint256 j = filled - filled % k; j < filled; j++) {
                if (chosen[j] == slot - 1) taken = true;
            }
            if (taken || !_plainServes(p, slot - 1)) continue;
            chosen[filled++] = slot - 1;
            // The last of a request's operators fixes it, and each gives a circuit and a share.
            if (filled % k == 0) {
                for (uint256 j = filled - k; j < filled; j++) {
                    p.circuits[chosen[j]]--;
                    p.shares[chosen[j]]--;
                }
            }
        }
        uint256 length = filled - filled % k;
        assembly ("memory-safe") {
            mstore(chosen, length)
        }
    }

    /// @dev For any credit, circuits and shares, the batch is the one the plain draw gives, and each
    ///      operator hands out its circuits in order and keeps what it did not.
    function testFuzz_openBatch_isThePlainDraw(uint256 seed, uint8 perRequest, uint8 maxCount) public {
        perRequest = uint8(_bound(perRequest, 1, 7));
        maxCount = uint8(_bound(maxCount, 1, 60));
        ChallengeSet big = _bigSet(12, perRequest);
        Plain memory p = Plain({circuits: new uint256[](12), shares: new uint256[](12), looks: 0});
        for (uint256 i = 0; i < 12; i++) {
            // One commit for each operator, so the opening looks at one commit of each it meets.
            p.circuits[i] = uint256(keccak256(abi.encode(seed, "circuits", i))) % 40;
            p.shares[i] = uint256(keccak256(abi.encode(seed, "shares", i))) % 40;
            if (p.circuits[i] != 0) _giveStock(big, i, 1, p.circuits[i], _now());
            if (p.shares[i] != 0) big.addShares(i, p.shares[i]);
        }
        // Each operator goes into the opening with its first commit in hand, and behind it one that
        // clears too late to count.
        list.setMiningEpoch(2);
        vm.roll(vm.getBlockNumber() + 1);
        for (uint256 i = 0; i < 12; i++) {
            _giveStock(big, i, 2, 1, _now());
        }
        uint256[] memory credits = new uint256[](40);
        for (uint256 c = 0; c < 40; c++) {
            // The thirteenth of every slot is a place no credit holds.
            credits[c] = uint256(keccak256(abi.encode(seed, "credit", c))) % 13;
        }
        list.setCredits(1, credits);
        bytes32 random = keccak256(abi.encode(seed));
        vm.prevrandao(random);
        uint256[] memory before = new uint256[](12);
        for (uint256 i = 0; i < 12; i++) {
            before[i] = p.circuits[i];
        }
        uint256[] memory expected = _plainDraw(big, p, 1, maxCount, random);
        (uint256 count, bytes memory assignment) = _open(big, 1, 0, maxCount);
        assertEq(count * perRequest, expected.length);
        for (uint256 i = 0; i < expected.length; i++) {
            (uint256 op, uint256 commit, uint256 circuit) = _place(assignment, i);
            assertEq(op, expected[i]);
            assertEq(commit, 0);
            uint256 earlier;
            for (uint256 j = 0; j < i; j++) {
                if (expected[j] == op) earlier++;
            }
            assertEq(circuit, earlier);
        }
        for (uint256 i = 0; i < 12; i++) {
            ChallengeSet.Backing memory b = _backing(big, i);
            assertEq(b.shares, p.shares[i]);
            if (before[i] != 0) assertEq(b.left, p.circuits[i]);
        }
    }

    // -------------------- With the selection contract --------------------

    /// @dev The selection contract and the transaction set as a deployment wires them: the set is the
    ///      register the operator list is mined from, and the list's places are the credit the set
    ///      draws from (SPEC.md section 8, settled). The test contract is the selection contract's
    ///      controller, and the book follows the selection contract.
    function _wire() internal returns (Selection selection, ChallengeSet drawnSet) {
        address setAt = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        selection = new Selection(
            address(this),
            ISelection.Params({
                minEpochTime: 60,
                fillGoal: 36,
                lateFillTick: 6,
                revealWindow: 12,
                powerWindow: 10,
                maxStepBps: 1000,
                initialDifficulty: 8,
                creditWindow: 1,
                seedDistance: 5,
                signerPicks: 40,
                checkInWindow: 60,
                ringEpochs: 4,
                rankedPlaces: 2
            }),
            ISelection.OperatorParams({register: IOperatorRegister(setAt), places: 4, initialDifficulty: 2})
        );
        wired = selection;
        ChallengeSet.Settings memory s = _settings(3);
        s.selection = selection;
        drawnSet = new ChallengeSet(s);
        assertEq(address(drawnSet), setAt);
    }

    /// @dev `miner` reveals a claimed solution of epoch 1, mined for its own address, standing for an
    ///      operator place, with a list of keys in case it takes a seat too. When `refused` is true
    ///      the selection contract must turn it away as a miner the register does not name.
    function _stand(address miner, uint256 nonce, bool refused) internal {
        uint32 number = _numberOf(1, nonce, miner, miner);
        bytes32 keyRoot = _newKeyRoot(miner);
        vm.prank(miner);
        if (refused) vm.expectRevert(abi.encodeWithSelector(ISelection.Selection__NotRegistered.selector, miner));
        _sendReveal(1, nonce, miner, keyRoot, number, true);
        if (!refused) _noteEntry(1, nonce, miner, miner, keyRoot);
    }

    /// @dev Four operators mine a place each in epoch 1. One of them then takes its only share out of
    ///      its bond, and none of them does anything after. The other three serve epoch 2.
    function test_openBatch_drawsFromTheOperatorsCredit() public {
        (Selection selection, ChallengeSet drawnSet) = _wire();
        Registration[] memory ops = new Registration[](4);
        for (uint256 i = 0; i < 4; i++) {
            ops[i] = _operator(2000 + i);
            _register(drawnSet, ops[i]);
            _giveStock(drawnSet, i, 1, 10, _now());
            drawnSet.addShares(i, i == 3 ? 1 : 10);
        }

        // Epoch 1: each operator mines a place.
        selection.start(2, 0);
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
        uint256 operatorTarget = selection.operatorTarget(1);
        for (uint256 i = 0; i < 4; i++) {
            uint256 nonce = _mineAt(selection, 1, ops[i].account, operatorTarget, 0);
            _claimAt(selection, 1, ops[i].account, nonce);
            _stand(ops[i].account, nonce, false);
        }
        assertEq(_operatorList(1).length, 4);
        // The last operator's share leaves the draws from the opening of epoch 2 on.
        drawnSet.retireShares(3, 1);
        _fillRanking(selection, 1);
        vm.warp(selection.revealsCloseAt(1));
        selection.advance(2, 0, 0, 0);

        // Epoch 2 opens after its draw is void, and takes three operators for each of its requests.
        _fillRanking(selection, 2);
        vm.warp(selection.revealsCloseAt(2));
        vm.roll(uint256(selection.drawInfo(2).seedBlock) + 257);
        selection.advance(2, 0, 0, 0);
        (uint256 count, bytes memory assignment) = _open(drawnSet, 2, 0, 5);
        assertEq(count, 5);
        for (uint256 p = 0; p < 15; p++) {
            (uint256 op,,) = _place(assignment, p);
            assertLt(op, 3);
        }
        for (uint256 i = 0; i < 3; i++) {
            assertEq(_backing(drawnSet, i).shares, 5);
        }
    }

    /// @dev A registered operator stands for a place only while the set says it can back a request.
    ///      With a circuit and no share of its bond, or with a share and no circuit, its reveal is
    ///      turned away as that of a miner in no register. With both it takes a place, and once it is
    ///      taking its share out again it takes no further one.
    function test_reveal_anOperatorStandsOnlyWhileItCanBackARequest() public {
        (Selection selection, ChallengeSet drawnSet) = _wire();
        Registration[] memory ops = new Registration[](2);
        for (uint256 i = 0; i < 2; i++) {
            ops[i] = _operator(2000 + i);
            _register(drawnSet, ops[i]);
        }
        // The first holds a circuit and no share, the second a share and no circuit.
        _giveStock(drawnSet, 0, 1, 10, _now());
        drawnSet.addShares(1, 1);

        selection.start(2, 0);
        vm.roll(vm.getBlockNumber() + 1);
        selection.fixSeed();
        uint256 operatorTarget = selection.operatorTarget(1);
        uint256[] memory nonces = new uint256[](2);
        for (uint256 i = 0; i < 2; i++) {
            nonces[i] = _mineAt(selection, 1, ops[i].account, operatorTarget, 0);
            _claimAt(selection, 1, ops[i].account, nonces[i]);
            assertEq(drawnSet.operatorSlot(ops[i].account), i + 1);
            _stand(ops[i].account, nonces[i], true);
        }
        assertEq(selection.operatorEpochInfo(1).listed, 0);

        // Each gets what it lacked, and stands with the same solution.
        drawnSet.addShares(0, 1);
        _giveStock(drawnSet, 1, 1, 10, _now());
        for (uint256 i = 0; i < 2; i++) {
            _stand(ops[i].account, nonces[i], false);
        }
        ISelection.Entry[] memory listed = _operatorList(1);
        assertEq(listed.length, 2);
        assertTrue(listed[0].miner != listed[1].miner);

        // The first takes its one share out of its bond, and its next solution takes no place.
        drawnSet.retireShares(0, 1);
        uint256 next = _mineAt(selection, 1, ops[0].account, operatorTarget, nonces[0] + 1);
        _claimAt(selection, 1, ops[0].account, next);
        _stand(ops[0].account, next, true);
        assertEq(selection.operatorEpochInfo(1).listed, 2);
    }

    /// @dev The first nonce at or after `from` whose puzzle hash of `epoch` for `miner`'s own
    ///      address is below `target`.
    function _mineAt(Selection selection, uint64 epoch, address miner, uint256 target, uint256 from)
        internal
        view
        returns (uint256 nonce)
    {
        bytes32 seed = selection.epochInfo(epoch).seed;
        for (nonce = from;; nonce++) {
            if (uint256(PuzzleLib.solutionHash(seed, epoch, miner, nonce)) < target) return nonce;
        }
    }

    function _claimAt(Selection selection, uint64 epoch, address miner, uint256 nonce) internal {
        _sendClaim(epoch, PuzzleLib.claimHash(epoch, nonce, miner, miner));
        _noteClaim(epoch, PuzzleLib.claimHash(epoch, nonce, miner, miner));
        vm.roll(vm.getBlockNumber() + 1);
    }

    /// @dev A signer fills what is left of the ranking of `epoch`, each place with a list of keys.
    function _fillRanking(Selection selection, uint64 epoch) internal {
        address signer = address(0xA11CE);
        if (selection.epochInfo(epoch).seed == 0) {
            vm.roll(vm.getBlockNumber() + 1);
            selection.fixSeed();
        }
        uint256 target = selection.target(epoch);
        uint256 next = 0;
        for (uint256 i = 0; !selection.isFull(epoch); i++) {
            next = _mineAt(selection, epoch, signer, target, next);
            _claimAt(selection, epoch, signer, next);
            uint32 number = _numberOf(epoch, next, signer, signer);
            bytes32 keyRoot = _newKeyRoot(signer);
            vm.prank(signer);
            _sendReveal(epoch, next, signer, keyRoot, number, false);
            _noteEntry(epoch, next, signer, signer, keyRoot);
            next++;
        }
    }
}
