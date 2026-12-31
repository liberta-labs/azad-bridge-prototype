// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {WithdrawalDesk} from "../../src/WithdrawalDesk.sol";
import {IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ICircuitStock} from "../../src/interfaces/ICircuitStock.sol";
import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {ISignatureChecks} from "../../src/interfaces/ISignatureChecks.sol";
import {ITransactionSet} from "../../src/interfaces/ITransactionSet.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {BitcoinBlocks} from "./BitcoinBlocks.sol";
import {BlobBook} from "./BlobBook.sol";
import {MockAztecInbox, MockAztecOutbox, MockAztecRollup} from "./MockAztecMessages.sol";

/// @dev A circuit check the test fills by hand. A commit it is given clears at once, and goes to the
///      register as one the real check clears does.
contract HandStock is ICircuitStock {
    uint256 public constant COPIES_PER_KEPT = 3;
    mapping(address operator => mapping(uint64 number => Stock)) internal _stock;

    function addCleared(IOperatorRegister register, address operator, uint64 number, Stock memory s, uint64 drawBlock)
        external
    {
        _stock[operator][number] = s;
        uint256 kept;
        for (uint256 p = 0; p < 512; p++) {
            kept += (s.kept[p >> 8] >> (p & 255)) & 1;
        }
        register.addCommit(operator, number, kept, drawBlock);
    }

    function stockOf(address operator, uint64 number) external view returns (Stock memory) {
        return _stock[operator][number];
    }
}

/// @dev The part of the selection contract the transaction set uses, in the test's hands: the epoch
///      being mined, and the operators of an epoch's picks. By default the picks go through a list
///      of operators in order, over and over. `setCredits` makes them land on a list of credits by
///      chance, as the selection contract's do.
contract HandList {
    uint64 public miningEpoch;
    uint256[] internal _order;
    mapping(uint64 epoch => uint256[]) internal _credits;

    function setMiningEpoch(uint64 epoch) external {
        miningEpoch = epoch;
    }

    /// @dev The operators the picks of every epoch go through, each by its position in the register
    ///      plus one, or zero for a place no credit holds.
    function setOrder(uint256[] memory slots) external {
        _order = slots;
    }

    /// @dev The operators behind the live credits of `epoch`'s picks, named the same way.
    function setCredits(uint64 epoch, uint256[] memory slots) external {
        _credits[epoch] = slots;
    }

    function operatorPicks(uint64 epoch, bytes32 seed, uint256 first, uint256 count)
        external
        view
        returns (uint256[] memory operators)
    {
        uint256[] memory credits = _credits[epoch];
        uint256[] memory order = _order;
        operators = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            operators[i] = credits.length == 0
                ? order[(first + i) % order.length]
                : credits[DrawLib.pick(seed, first + i) % credits.length];
        }
    }
}

/// @dev The parts of the ceremony contract the portal reads, set by the test: which requests are
///      queued, and what each completed epoch signed.
contract FakeCeremony {
    // Named as the ceremony contract's getter, which the portal calls.
    // forge-lint: disable-next-line(mixed-case-variable)
    ITransactionSet public TRANSACTIONS;
    ISignatureChecks public immutable CHECKS;
    /// @dev How long the records of an epoch last, and the shortest an epoch can be, which the portal
    ///      asks the selection contract for. This contract stands in for that one too.
    // forge-lint: disable-next-line(mixed-case-variable)
    uint32 public RECORD_EPOCHS = 842;
    uint64 public constant MIN_EPOCH_TIME = 600;
    uint64 public constant REVEAL_WINDOW = 120;
    mapping(uint256 id => bytes32) internal _requestHashes;
    mapping(uint64 epoch => ICeremony.SignedBatch) internal _batches;
    mapping(uint64 epoch => ICeremony.State) internal _opened;

    constructor(ISignatureChecks checks) {
        CHECKS = checks;
    }

    function setTransactions(ITransactionSet t) external {
        TRANSACTIONS = t;
    }

    function setRecordEpochs(uint32 epochs) external {
        RECORD_EPOCHS = epochs;
    }

    function setRequest(uint256 id, address depositor, bytes32 claim, bytes calldata request) external {
        _requestHashes[id] = keccak256(abi.encode(depositor, claim, keccak256(request)));
    }

    /// @dev Named as the ceremony contract's view, which the portal calls. The fake keeps each
    ///      request by its ID alone, so the epoch is not read.
    function requestHash(uint64, uint256 id) external view returns (bytes32) {
        return _requestHashes[id];
    }

    /// @dev The epoch completes, its phase's deadline at `phaseEnd`, with every signature checked by the
    ///      ceremony contract.
    function complete(uint64 epoch, uint40 start, uint32 count, uint64 phaseEnd, bytes32 outputKeyX) external {
        _batches[epoch] = ICeremony.SignedBatch({
            first: start, count: count, end: phaseEnd + 1, outputKeyX: outputKeyX, root: 0, blobHash: 0
        });
    }

    /// @dev Makes the epoch one that ended on its committee's word for `root` and the blob.
    function giveWord(uint64 epoch, bytes32 root, bytes32 blobHash) external {
        (_batches[epoch].root, _batches[epoch].blobHash) = (root, blobHash);
    }

    function open(uint64 epoch, uint256 first, uint256 maxCount) external returns (uint256) {
        return TRANSACTIONS.openBatch(epoch, first, maxCount);
    }

    /// @dev Has `epoch` open at `openedAt` with a batch from request `first` on.
    function openEpoch(uint64 epoch, uint64 openedAt, uint40 first) external {
        (_opened[epoch].openedAt, _opened[epoch].batchStart) = (openedAt, first);
    }

    function SELECTION() external view returns (address) {
        return address(this);
    }

    function stateOf(uint64 epoch) external view returns (ICeremony.State memory) {
        return _opened[epoch];
    }

    function signedBatch(uint64 epoch) external view returns (ICeremony.SignedBatch memory batch) {
        batch = _batches[epoch];
        if (batch.end == 0) revert ICeremony.Ceremony__NotComplete(epoch);
    }
}

/// @dev Stage 2's deposit side as the fixture `challengeset.json` describes it: its three
///      operators, its one request, the committee's signatures over the request's messages, and
///      the spends of its deposit. The ceremony is a stand-in, and its epoch ends on the committee's
///      word for the request's record; everything else is real. A test that
///      sets `operatorCount` to five and `fixtureFile` to `challengeset5.json` before `_deployAll`
///      gets the same with five operators to the request.
abstract contract ChallengeFixture is Test, BitcoinBlocks {
    using stdJson for string;

    uint64 internal constant EPOCH = 1;
    uint64 internal constant LIFETIME = 86_400;
    uint256 internal constant SHARE = 25_000;
    uint64 internal constant MINT_WINDOW = 7 days;
    uint64 internal constant CHECK_WINDOW = 1 hours;
    uint256 internal constant MIN_CONFIRMATIONS = 6;
    uint256 internal constant FAILURE_CONFIRMATIONS = 144;
    uint256 internal constant RESERVATION_BOND = 12_500;
    uint256 internal constant FIRST_BONDS = 1_000_000;
    address internal constant DEPOSITOR = address(0xD0);
    bytes32 internal constant ZBTC = bytes32(uint256(0x2b7c));
    uint256 internal constant ROLLUP_VERSION = 7;

    string internal json;
    HandStock internal stock;
    HandList internal list;
    FakeCeremony internal ceremony;
    BlobBook internal checks;
    StubHeaderSource internal headers;
    ChallengeSet internal set;
    ChallengePortal internal portal;
    WithdrawalDesk internal desk;
    StubBridgedToken internal token;
    /// @dev Whether `_deployAll` gives the bridge a gate to zBTC, on mock Aztec contracts.
    bool internal withAztec;
    AztecGate internal gate;
    MockAztecInbox internal inbox;
    MockAztecOutbox internal outbox;
    uint64 internal height = 1000;
    /// @dev How many operators each request has, which is how many the fixture describes.
    uint8 internal operatorCount = 3;
    string internal fixtureFile = "test/fixtures/challengeset.json";
    /// @dev The record of the request `_openAndSign` opened, and the committee's signatures over its
    ///      messages, r and s of each.
    ChallengePortal.Record internal record;
    bytes internal signatures;

    // -------------------- Deployment --------------------

    function _deployAll() internal {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(fixtureFile);
        headers = new StubHeaderSource(address(this));
        stock = new HandStock();
        list = new HandList();
        checks = new BlobBook();
        ceremony = new FakeCeremony(checks);
        MockAztecRollup rollup;
        if (withAztec) {
            inbox = new MockAztecInbox();
            outbox = new MockAztecOutbox();
            rollup = new MockAztecRollup(inbox, outbox, ROLLUP_VERSION);
        }
        // The set names the portal, which names the desk, and both name the gate: each address is
        // worked out first.
        uint256 nonce = vm.getNonce(address(this));
        address portalAt = vm.computeCreateAddress(address(this), nonce + 1);
        address deskAt = vm.computeCreateAddress(address(this), nonce + 2);
        address gateAt = withAztec ? vm.computeCreateAddress(address(this), nonce + 3) : address(0);
        set = new ChallengeSet(_setSettings(portalAt));
        ceremony.setTransactions(set);
        portal = new ChallengePortal(
            ChallengePortal.Settings({
                ceremony: ICeremony(address(ceremony)),
                headers: headers,
                desk: deskAt,
                minConfirmations: MIN_CONFIRMATIONS,
                failureConfirmations: FAILURE_CONFIRMATIONS,
                mintWindow: MINT_WINDOW,
                checkWindow: CHECK_WINDOW,
                share: SHARE,
                firstBonds: FIRST_BONDS,
                aztec: AztecGate(gateAt)
            })
        );
        desk = new WithdrawalDesk(
            WithdrawalDesk.Settings({
                portal: portal,
                reservationBond: RESERVATION_BOND,
                staleTipTime: 1 hours,
                reservationBlocks: 12,
                graceBlocks: 6,
                minReservationTime: 1 hours,
                paymentConfirmations: MIN_CONFIRMATIONS,
                aztec: AztecGate(gateAt)
            })
        );
        if (withAztec) {
            gate = new AztecGate(
                AztecGate.Settings({
                    rollup: IAztecRollup(address(rollup)), zbtc: ZBTC, portal: address(portal), desk: address(desk)
                })
            );
            assertEq(address(gate), gateAt);
        }
        assertEq(address(portal), portalAt);
        assertEq(address(desk), deskAt);
        token = portal.TOKEN();
        _registerOperators();
        // The header source's tip starts at the test's clock.
        _mineEmpty(1);
    }

    /// @dev Registers the fixture's operators, in its order, and has every epoch's picks go through
    ///      them in that order too.
    function _registerOperators() internal {
        uint256[] memory slots = new uint256[](operatorCount);
        for (uint256 i = 0; i < operatorCount; i++) {
            slots[i] = i + 1;
            bytes32 key = json.readBytes32(_at(".operators", i, ".key"));
            bytes memory script = json.readBytes(_at(".operators", i, ".script"));
            uint256[2] memory hint = _hint(_at(".operators", i, ".ticketHint"));
            vm.prank(_account(i));
            set.register(key, script, hint);
        }
        list.setOrder(slots);
    }

    function _setSettings(address bond) internal view returns (ChallengeSet.Settings memory s) {
        s.ceremony = address(ceremony);
        s.selection = ISelection(address(list));
        s.stock = stock;
        s.bond = bond;
        s.depositUnit = uint64(json.readUint(".config.depositUnit"));
        s.coinValue = uint64(json.readUint(".config.coinValue"));
        s.dustLimit = uint64(json.readUint(".config.dustLimit"));
        s.challengeBurn = uint64(json.readUint(".config.challengeBurn"));
        s.firstWaitBlocks = uint16(json.readUint(".config.firstWaitBlocks"));
        s.secondWaitBlocks = uint16(json.readUint(".config.secondWaitBlocks"));
        s.proofDeadlineBlocks = uint16(json.readUint(".config.proofDeadlineBlocks"));
        s.circuitLifetime = LIFETIME;
        s.operatorsPerRequest = operatorCount;
        s.privateToken = withAztec;
    }

    // -------------------- Fixture access --------------------

    function _at(string memory base, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(base, "[", vm.toString(i), "]", field);
    }

    function _hint(string memory path) internal view returns (uint256[2] memory h) {
        uint256[] memory both = json.readUintArray(path);
        h = [both[0], both[1]];
    }

    function _account(uint256 i) internal view returns (address) {
        return json.readAddress(_at(".operators", i, ".account"));
    }

    function _id() internal view returns (uint256) {
        return json.readUint(".id");
    }

    function _depositTxid() internal view returns (bytes32) {
        return json.readBytes32(".depositTxid");
    }

    function _recipient() internal view returns (address) {
        return address(uint160(uint256(json.readBytes32(".claim"))));
    }

    function _deposit() internal view returns (ChallengePortal.Deposit memory d) {
        d.id = _id();
        d.epoch = EPOCH;
        d.depositor = DEPOSITOR;
        d.claim = json.readBytes32(".claim");
        d.request = json.readBytes(".request");
    }

    function _transactions() internal view returns (ChallengePortal.Transactions memory t) {
        t.claimTxids = json.readBytes32Array(".claimTxids");
        t.proofTxids = json.readBytes32Array(".proofTxids");
    }

    /// @dev The request's context: its batch is itself alone, so its part has no proof.
    function _context() internal view returns (ChallengeSet.Context memory ctx) {
        ctx.first = _id();
        ctx.circuits = new ChallengeSet.CircuitProof[](operatorCount);
        for (uint256 i = 0; i < operatorCount; i++) {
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

    // -------------------- Flows --------------------

    /// @dev Gives each operator its one commit and an epoch bond of `shares` shares.
    function _stockAndBonds(uint256 shares) internal {
        for (uint256 i = 0; i < operatorCount; i++) {
            uint256 position = json.readUint(_at(".circuits", i, ".position"));
            stock.addCleared(
                set,
                _account(i),
                1,
                ICircuitStock.Stock({
                    root: json.readBytes32(_at(".circuits", i, ".root")),
                    kept: [uint256(1) << position, 0],
                    // forge-lint: disable-next-line(unsafe-typecast)
                    copies: uint16(json.readUint(_at(".circuits", i, ".copies")))
                }),
                // forge-lint: disable-next-line(unsafe-typecast)
                uint64(vm.getBlockNumber())
            );
            _fund(_account(i), shares * SHARE + RESERVATION_BOND * 4);
            vm.startPrank(_account(i));
            token.approve(address(portal), type(uint256).max);
            token.approve(address(desk), type(uint256).max);
            portal.postBond(shares);
            vm.stopPrank();
        }
    }

    function _fund(address who, uint256 amount) internal {
        deal(address(token), who, token.balanceOf(who) + amount, true);
    }

    /// @dev Opens the request's batch and has the epoch complete with the fixture's committee, on its
    ///      word for the request's record. The clock then stands where the epoch's deposits mint.
    function _openAndSign() internal {
        _openAndSign(_deposit(), json.readBytes(".finalSignatures"));
    }

    /// @dev The same, with the batch's request `d` and the committee's signatures `items`.
    function _openAndSign(ChallengePortal.Deposit memory d, bytes memory items) internal {
        assertEq(ceremony.open(EPOCH, _id(), 1), 1);
        ceremony.setRequest(_id(), d.depositor, d.claim, d.request);
        // forge-lint: disable-next-line(unsafe-typecast)
        ceremony.complete(EPOCH, uint40(_id()), 1, uint64(vm.getBlockTimestamp()), json.readBytes32(".outputKey"));
        signatures = _bare(items);
        record = _recordOf(d, signatures);
        bytes32 leaf = keccak256(abi.encode(_id(), record));
        ceremony.giveWord(EPOCH, leaf, checks.write(bytes.concat(signatures, leaf)));
        vm.warp(portal.opensAt(_id(), EPOCH));
    }

    /// @dev The r and s of each final signature of `items`, which also hold its message and the y
    ///      coordinate of R.
    function _bare(bytes memory items) internal pure returns (bytes memory bare) {
        bare = new bytes(items.length / 2);
        for (uint256 i = 0; i < items.length / 128; i++) {
            for (uint256 b = 0; b < 64; b++) {
                bare[i * 64 + b] = items[i * 128 + 32 + b];
            }
        }
    }

    /// @dev The record of request `d`, from its transactions as the set describes them.
    function _recordOf(ChallengePortal.Deposit memory d, bytes memory bare)
        internal
        view
        returns (ChallengePortal.Record memory r)
    {
        ChallengeSet.Description memory x =
            set.describe(json.readBytes32(".outputKey"), d.id, d.claim, d.request, abi.encode(_context()));
        r.claim = d.claim;
        r.isPrivate = uint256(d.claim) >> 160 != 0;
        r.depositTxid = x.depositTxid;
        for (uint256 i = 0; i < x.operators.length; i++) {
            r.operators |= bytes28(bytes4(x.operators[i])) >> (32 * i);
        }
        r.transactions = keccak256(abi.encode(x.claimTxids, x.proofTxids));
        r.signatures = keccak256(bare);
    }

    /// @dev Mints the request `_openAndSign` opened, whose deposit is at `at`. It calls nothing but the
    ///      portal, so a test can expect what that call does.
    function _mint(ChallengePortal.Inclusion memory at) internal {
        portal.mint(_id(), EPOCH, record, signatures, new bytes32[](0), at);
    }

    /// @dev Stock, bonds, the batch, the signing, and the mint of the fixture's deposit.
    function _minted() internal {
        _stockAndBonds(10);
        _openAndSign();
        _mint(_confirm(_depositTxid(), MIN_CONFIRMATIONS));
    }

    /// @dev A spend of the deposit that is none of its payouts, as the committee's keys could make.
    function _spendByTheKeys() internal view returns (bytes memory) {
        return _spendOf(_depositTxid());
    }

    /// @dev A spend of the first output of the transaction `txid`, with one output, to a key's hash.
    function _spendOf(bytes32 txid) internal pure returns (bytes memory) {
        return abi.encodePacked(
            // Version 2 and one input.
            hex"0200000001",
            txid,
            hex"0000000000ffffffff",
            hex"011027000000000000160014",
            bytes20(uint160(0xc0de)),
            hex"00000000"
        );
    }

    // -------------------- Bitcoin blocks --------------------

    /// @dev A header with a chosen Merkle root and time.
    function _timedHeader(bytes32 root, uint32 time) internal pure returns (bytes memory) {
        // A header holds its time little-endian.
        uint32 le = ((time & 0xff) << 24) | (((time >> 8) & 0xff) << 16) | (((time >> 16) & 0xff) << 8) | (time >> 24);
        return abi.encodePacked(bytes4(0x00000020), bytes32(0), root, bytes4(le), bytes4(0xffff7f20), bytes4(0));
    }

    /// @dev Puts `txid` alone in a new block on the tip, then mines blocks on it until it has
    ///      `confirmations`.
    function _confirm(bytes32 txid, uint256 confirmations) internal returns (ChallengePortal.Inclusion memory at) {
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory header = _timedHeader(txid, uint32(vm.getBlockTimestamp()));
        height++;
        headers.vouch(header, height);
        at.blockHash = _blockHash(header);
        at.index = 0;
        at.proof = new bytes32[](0);
        _mineEmpty(confirmations - 1);
    }

    function _mineEmpty(uint256 blocks) internal {
        for (uint256 i = 0; i < blocks; i++) {
            height++;
            // forge-lint: disable-next-line(unsafe-typecast)
            headers.vouch(
                _timedHeader(keccak256(abi.encode("empty block", height)), uint32(vm.getBlockTimestamp())), height
            );
        }
    }

    function _txid(bytes memory raw) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(raw)));
    }
}
