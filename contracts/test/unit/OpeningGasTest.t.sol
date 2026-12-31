// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test, Vm} from "forge-std/Test.sol";
import {AztecGate} from "../../src/AztecGate.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {Selection} from "../../src/Selection.sol";
import {SignatureChecks} from "../../src/SignatureChecks.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubHeaderSource} from "../../src/StubHeaderSource.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ICircuitStock} from "../../src/interfaces/ICircuitStock.sol";
import {IOperatorRegister} from "../../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {FakeCeremony, HandStock} from "../utils/ChallengeFixture.sol";

/// @dev The selection contract with operator lists the test writes down, in place of a window of
///      mined ones. What a pick reads of it is the real contract's.
contract ListedSelection is Selection {
    constructor(ISelection.Params memory params, ISelection.OperatorParams memory operators)
        Selection(msg.sender, params, operators)
    {}

    /// @dev Makes `slots`, each an operator's position in the register plus one, the operator list of
    ///      `epoch`.
    function list(uint64 epoch, uint256[] calldata slots) external {
        uint256[] memory places = new uint256[](slots.length);
        for (uint256 i = 0; i < slots.length; i++) {
            places[i] = slots[i] << 16;
        }
        _storeOperatorPlaces(epoch, places, 0);
    }

    function setMiningEpoch(uint64 epoch) external {
        miningEpoch = epoch;
    }
}

/// @dev The gas of an opening at the design's sizes: a week of operator lists of five places each, and
///      five operators to a request. The transaction set, the selection contract it picks from and
///      the portal that posts the bonds are real. The ceremony is the test, and the circuit check is
///      a stand-in an opening does not touch. Each figure is one call with the storage of every
///      contract it reaches cold, as at the start of a transaction; `forge test -vv` prints them.
abstract contract OpeningGasFixture is Test {
    /// @dev The operator lists whose credit is live: a week of twelve-minute epochs.
    uint32 internal constant WINDOW = 840;
    uint16 internal constant PLACES = 5;
    uint64 internal constant LIFETIME = 36_000;
    uint256 internal constant SHARE = 25_000;
    /// @dev The epoch whose batch is measured, with the whole window of lists before it.
    uint64 internal constant EPOCH = 2000;
    bytes32 internal constant TWEAK_TAG = 0xe80fe1639c9ca050e3af1b39c143c63e429cbceb15d940fbb5c5a1f4af57c5e9;
    bytes32 internal constant LEAF_TAG = 0xaeea8fdc4208983105734b58081d1e2638d35f1cb54008d4d357ca03be78e9ee;
    uint256 internal constant UNSPENDABLE_X = 0x50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0;

    ListedSelection internal selection;
    ChallengeSet internal set;
    ChallengePortal internal portal;
    HandStock internal stock;
    StubBridgedToken internal token;

    function _deploy(uint8 perRequest) internal {
        stock = new HandStock();
        StubHeaderSource headers = new StubHeaderSource(address(this));
        FakeCeremony ceremony = new FakeCeremony(new SignatureChecks());
        // The selection contract names the set as its register, the set names the portal, and the
        // portal finds the set through the ceremony: each address is worked out first.
        uint256 nonce = vm.getNonce(address(this));
        address setAt = vm.computeCreateAddress(address(this), nonce + 1);
        address portalAt = vm.computeCreateAddress(address(this), nonce + 2);
        selection = new ListedSelection(
            ISelection.Params({
                minEpochTime: 600,
                fillGoal: 360,
                lateFillTick: 36,
                revealWindow: 120,
                powerWindow: 50,
                maxStepBps: 1000,
                initialDifficulty: 64,
                creditWindow: WINDOW,
                seedDistance: 5,
                signerPicks: 40,
                checkInWindow: 120,
                ringEpochs: WINDOW + 3,
                rankedPlaces: 10
            }),
            ISelection.OperatorParams({register: IOperatorRegister(setAt), places: PLACES, initialDifficulty: 1})
        );
        set = new ChallengeSet(
            ChallengeSet.Settings({
                ceremony: address(this),
                selection: selection,
                stock: stock,
                bond: portalAt,
                depositUnit: 5_000_000,
                coinValue: 330,
                dustLimit: 546,
                challengeBurn: 15_000,
                firstWaitBlocks: 288,
                secondWaitBlocks: 1008,
                proofDeadlineBlocks: 2016,
                circuitLifetime: LIFETIME,
                operatorsPerRequest: perRequest,
                privateToken: false
            })
        );
        ceremony.setTransactions(set);
        portal = new ChallengePortal(
            ChallengePortal.Settings({
                ceremony: ICeremony(address(ceremony)),
                headers: headers,
                desk: address(0xDE5C),
                minConfirmations: 6,
                failureConfirmations: 144,
                mintWindow: 7 days,
                checkWindow: 1 hours,
                share: SHARE,
                firstBonds: 0,
                aztec: AztecGate(address(0))
            })
        );
        assertEq(address(set), setAt);
        assertEq(address(portal), portalAt);
        token = portal.TOKEN();
        selection.setMiningEpoch(EPOCH - 1);
    }

    /// @dev Writes the window's operator lists: each place is one of `operators` operators by chance,
    ///      or where there are as many as credits, each place another one.
    function _writeLists(uint256 operators) internal {
        uint256 credits = uint256(WINDOW) * PLACES;
        uint256 credit;
        for (uint64 epoch = EPOCH - WINDOW; epoch < EPOCH; epoch++) {
            uint256[] memory slots = new uint256[](PLACES);
            for (uint256 p = 0; p < PLACES; p++) {
                slots[p] = 1 + (operators < credits ? uint256(keccak256(abi.encode(epoch, p))) % operators : credit++);
            }
            selection.list(epoch, slots);
        }
    }

    /// @dev Registers operator `i`, whose position the register has reached.
    function _register(uint256 i) internal returns (address account) {
        Vm.Wallet memory w = vm.createWallet(1000 + i);
        account = w.addr;
        bytes32 key = bytes32(w.publicKeyX);
        bytes memory leaf = abi.encodePacked(bytes1(0x51), bytes3(0xb27520), key, bytes1(0xac));
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes32 leafHash = sha256(abi.encodePacked(LEAF_TAG, LEAF_TAG, bytes1(0xc0), uint8(leaf.length), leaf));
        uint256 tweak = uint256(sha256(abi.encodePacked(TWEAK_TAG, TWEAK_TAG, UNSPENDABLE_X, leafHash)));
        Vm.Wallet memory product = vm.createWallet(tweak);
        vm.prank(account);
        set.register(key, abi.encodePacked(bytes2(0x5120), key), [product.publicKeyX, product.publicKeyY]);
    }

    /// @dev Gives `account` a cleared commit that keeps `kept` copies, drawn at `drawBlock`.
    function _clear(address account, uint64 number, uint256 kept, uint64 drawBlock) internal {
        uint256[2] memory bits;
        for (uint256 k = 0; k < kept; k++) {
            bits[(3 * k) >> 8] |= uint256(1) << ((3 * k) & 255);
        }
        stock.addCleared(
            set,
            account,
            number,
            // forge-lint: disable-next-line(unsafe-typecast)
            ICircuitStock.Stock({root: bytes32(0), kept: bits, copies: uint16(3 * kept)}),
            drawBlock
        );
    }

    function _bond(address account, uint256 shares) internal {
        deal(address(token), account, token.balanceOf(account) + shares * SHARE, true);
        vm.startPrank(account);
        token.approve(address(portal), type(uint256).max);
        portal.postBond(shares);
        vm.stopPrank();
    }

    function _now() internal view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(vm.getBlockNumber());
    }

    /// @dev The gas of opening EPOCH's batch with up to `maxCount` requests, and how many it took.
    function _measure(uint256 maxCount) internal returns (uint256 used, uint256 count) {
        vm.cool(address(selection));
        vm.cool(address(set));
        vm.cool(address(portal));
        vm.cool(address(stock));
        vm.cool(address(token));
        vm.prevrandao(keccak256("the opening's random value"));
        count = set.openBatch(EPOCH, 0, maxCount);
        used = vm.lastCallGas().gasTotalUsed;
    }
}

/// @dev A hundred operators share the credit, and each has plenty of circuits and shares. A batch
///      before the measured one has had every operator take its first commit in hand.
contract OpeningGasTest is OpeningGasFixture {
    function setUp() public {
        _deploy(5);
        _writeLists(100);
        for (uint256 i = 0; i < 100; i++) {
            address account = _register(i);
            _clear(account, 1, 37, _now());
            _bond(account, 40);
        }
        selection.setMiningEpoch(EPOCH + 1);
        assertEq(set.openBatch(EPOCH, 100, 60), 60);
    }

    function test_gas_openingOfSixtyRequests() public {
        (uint256 used, uint256 count) = _measure(60);
        assertEq(count, 60);
        emit log_named_uint("gas: opening 60 requests at 5 operators each, 100 operators", used);
    }

    function test_gas_openingOfOneRequest() public {
        (uint256 used, uint256 count) = _measure(1);
        assertEq(count, 1);
        emit log_named_uint("gas: opening one request at 5 operators, 100 operators", used);
    }

    function test_gas_picksOfOperators() public {
        vm.cool(address(selection));
        selection.operatorPicks(EPOCH, keccak256("picks"), 0, 32);
        emit log_named_uint("gas: 32 picks of operators", vm.lastCallGas().gasTotalUsed);
    }

    /// @dev What an operator pays outside the epochs: a commit joining its stock, and its bond.
    function test_gas_anOperatorsStockAndBond() public {
        address account = _register(100);
        vm.cool(address(set));
        vm.cool(address(selection));
        vm.prank(address(stock));
        set.addCommit(account, 1, 37, _now());
        emit log_named_uint("gas: an operator's first commit joins its stock", vm.lastCallGas().gasTotalUsed);
        vm.cool(address(set));
        vm.cool(address(selection));
        vm.prank(address(stock));
        set.addCommit(account, 2, 37, _now());
        emit log_named_uint("gas: a later commit joins its stock", vm.lastCallGas().gasTotalUsed);
        _bond(account, 1);
        deal(address(token), account, 10 * SHARE, true);
        for (uint256 step = 0; step < 3; step++) {
            vm.cool(address(set));
            vm.cool(address(selection));
            vm.cool(address(portal));
            vm.cool(address(token));
            vm.prank(account);
            if (step == 0) {
                portal.postBond(9);
                emit log_named_uint("gas: shares posted", vm.lastCallGas().gasTotalUsed);
            } else if (step == 1) {
                portal.retireShares(5);
                emit log_named_uint("gas: shares retired", vm.lastCallGas().gasTotalUsed);
                selection.setMiningEpoch(EPOCH + 2);
            } else {
                portal.withdrawBond();
                emit log_named_uint("gas: retired shares withdrawn", vm.lastCallGas().gasTotalUsed);
            }
        }
    }
}

/// @dev The dearest openings: every credit is another operator's, so each pick that lands reads a
///      word of its own, and as much of the looks is spent as can be. `OPEN_GAS` has to cover them.
contract DearestOpeningGasTest is OpeningGasFixture {
    /// @dev As many as the window's credits.
    uint256 internal constant OPERATORS = uint256(WINDOW) * PLACES;

    /// @dev Writes what a registered operator would hold straight into the set's storage, since
    ///      registering thousands takes minutes. `backingOf` and `_commits` are the set's second and
    ///      third mappings.
    function _hold(uint256 operator, ChallengeSet.Backing memory b, ChallengeSet.ClearedCommit memory c) internal {
        uint256 word = uint256(b.taken) | (uint256(b.left) << 16) | (uint256(b.until) << 32)
            | (uint256(b.reached) << 64) | (uint256(b.cleared) << 88) | (uint256(b.shares) << 112);
        vm.store(address(set), keccak256(abi.encode(operator, uint256(1))), bytes32(word));
        bytes32 commits = keccak256(abi.encode(operator, uint256(2)));
        uint256 commit =
            uint256(c.number) | (uint256(c.kept) << 64) | (uint256(c.from) << 80) | (uint256(c.until) << 112);
        vm.store(address(set), keccak256(abi.encode(uint256(b.reached), commits)), bytes32(commit));
    }

    /// @dev `able` operators in a hundred, by chance, can serve. Each of them has used up the commit
    ///      in hand, so an opening reads the word of its next one too.
    function _holdings(uint256 able) internal {
        for (uint256 i = 0; i < OPERATORS; i++) {
            ChallengeSet.Backing memory b;
            ChallengeSet.ClearedCommit memory c;
            b.shares = 10;
            (b.taken, b.reached, b.cleared) = (37, 1, 1);
            if (uint256(keccak256(abi.encode("able", i))) % 100 < able) {
                b.cleared = 2;
                // forge-lint: disable-next-line(unsafe-typecast)
                c = ChallengeSet.ClearedCommit({number: 2, kept: 37, from: 1, until: uint32(_now() + LIFETIME)});
            }
            _hold(i, b, c);
        }
    }

    function setUp() public {
        _deploy(5);
        _writeLists(OPERATORS);
        selection.setMiningEpoch(EPOCH + 1);
    }

    function test_gas_dearestOpeningWhereAllCanServe() public {
        _holdings(100);
        (uint256 used, uint256 count) = _measure(60);
        assertEq(count, 60);
        ChallengeSet.Backing memory b;
        (,,,,, b.shares,,,,) = set.backingOf(0);
        emit log_named_uint("gas: opening 60 requests, every credit another operator's", used);
    }

    /// @dev Three in five can serve: enough for every set of picks to go on, and few enough that the
    ///      batch takes most of the looks an opening has.
    function test_gas_dearestOpeningWhereThreeInFiveCanServe() public {
        _holdings(60);
        (uint256 used, uint256 count) = _measure(60);
        assertGt(count, 0);
        emit log_named_uint("gas: the same with three in five able to serve", used);
        emit log_named_uint("the requests it took", count);
    }
}
