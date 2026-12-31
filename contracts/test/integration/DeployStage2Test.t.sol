// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {ChallengePortal} from "../../src/ChallengePortal.sol";
import {ChallengeSet} from "../../src/ChallengeSet.sol";
import {Sp1MismatchJudge} from "../../src/Sp1MismatchJudge.sol";
import {StubBridgedToken} from "../../src/StubBridgedToken.sol";
import {StubMismatchJudge} from "../../src/StubMismatchJudge.sol";
import {DeployStage2} from "../../script/DeployStage2.s.sol";
import {Secp256k1Lib} from "../../src/libraries/Secp256k1Lib.sol";
import {HelperConfig} from "../../script/HelperConfig.s.sol";
import {HelperConfigStage2} from "../../script/HelperConfigStage2.s.sol";
import {IAztecRollup} from "../../src/interfaces/IAztecMessages.sol";
import {MockAztecInbox, MockAztecOutbox, MockAztecRollup} from "../utils/MockAztecMessages.sol";

/// @dev The stage 2 settings with their checks, the testnet4 run's figures and the program keys they
///      pin in a test's reach. The checks count each block of a wait at Bitcoin's average block time.
contract Stage2SettingsHarness is HelperConfigStage2 {
    function checkFigures(Stage2Config memory config) external pure {
        _checkFigures(config, BITCOIN_BLOCK_TIME);
    }

    function checkPublicFigures(Stage2Config memory config) external pure {
        _checkPublicFigures(config, BITCOIN_BLOCK_TIME);
    }

    /// @dev The testnet4 run's figures made from the testnet run's figures `run`, and checked, as the
    ///      deploy makes and checks them.
    function runOnTestnet4(Stage2Config memory run) external pure returns (Stage2Config memory) {
        return _testnet4RunFigures(run);
    }

    /// @dev The settings `config` with the reduced proof program's key for their deposit unit.
    function pinProgram(Stage2Config memory config) external pure returns (Stage2Config memory) {
        _pinProgram(config);
        return config;
    }

    function pinnedKeys() external pure returns (bytes32 rebuild, bytes32 withdrawal, bytes32 testnet4Withdrawal) {
        return (REBUILD_PROGRAM_KEY, WITHDRAWAL_PROGRAM_KEY, TESTNET4_WITHDRAWAL_PROGRAM_KEY);
    }
}

/// @dev Runs the stage 2 deploy script's own deployment and checks the contracts are wired to each
///      other, that an operator's ticket is the one the clients build, and the settings.
contract DeployStage2Test is Test {
    using stdJson for string;

    DeployStage2 internal script;
    HelperConfigStage2 internal helper;
    Stage2SettingsHarness internal settings;

    address internal constant RELAYER = address(0x4E1A7);
    address internal constant CELESTIA_RELAYER = address(0xCE1E57);
    /// @dev The stand-in operators of a local run, as the TypeScript clients derive them.
    string internal constant STUB_OPERATORS_FILE = "test/fixtures/stage2-operators.json";
    /// @dev The pinned program keys, each with the sources its program is built from.
    string internal constant PROGRAM_PINS_FILE = "script/config/program-pins.json";

    bytes32 internal constant LEAF_TAG = sha256("TapLeaf");
    bytes32 internal constant TWEAK_TAG = sha256("TapTweak");
    /// @dev The x coordinate of the point BIP-341 suggests as a Taproot internal key nobody can
    ///      spend with. The transaction set builds every ticket on it.
    uint256 internal constant UNSPENDABLE_X = 0x50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0;

    /// @dev The keys `rust/scripts/build-programs.sh` prints for the rebuild and claim programs.
    bytes32 internal constant REBUILD_PROGRAM_KEY = 0x00edb213c168b7c671d34f56b43c1b7556aa52b83501ad2b5f6a8c3a05dfe1d3;
    bytes32 internal constant CLAIM_PROGRAM_KEY = 0x0074b602daaea662ba7f795ab4b22d7520da3fae2d2cc5238dc707b279f2d699;
    /// @dev The SHA-256 of the Groth16 verifying key every circuit is built for, which SP1's
    ///      verifier contract names.
    bytes32 internal constant SP1_VERIFIER_HASH = 0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696;

    function setUp() public {
        script = new DeployStage2();
        helper = new HelperConfigStage2();
        settings = new Stage2SettingsHarness();
    }

    function _deployed()
        internal
        returns (HelperConfigStage2.Stage2Config memory config, DeployStage2.Deployment memory d)
    {
        config = helper.anvilStage2Config();
        d = script.deploy(config, address(script));
    }

    /// @dev Hoodi's settings.
    function _hoodiConfig() internal returns (HelperConfigStage2.Stage2Config memory) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("HEADER_RELAYER", vm.toString(RELAYER));
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("CELESTIA_RELAYER", vm.toString(CELESTIA_RELAYER));
        vm.chainId(helper.HOODI_CHAIN_ID());
        return helper.activeStage2Config();
    }

    /// @dev The product of an operator's ticket tweak and the generator, as a client works it
    ///      out. The ticket is a Taproot output on the unspendable internal key with one leaf: a
    ///      wait of one block, then the operator's key.
    function _ticketHint(bytes32 key) internal view returns (uint256[2] memory hint) {
        // OP_1, OP_CHECKSEQUENCEVERIFY, OP_DROP, a push of 32 bytes, the key, OP_CHECKSIG.
        bytes memory leaf = abi.encodePacked(bytes4(0x51b27520), key, bytes1(0xac));
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes32 leafHash = sha256(abi.encodePacked(LEAF_TAG, LEAF_TAG, bytes1(0xc0), uint8(leaf.length), leaf));
        uint256 tweak = uint256(sha256(abi.encodePacked(TWEAK_TAG, TWEAK_TAG, UNSPENDABLE_X, leafHash)));
        (, uint256 x, uint256 y) = Secp256k1Lib.toAffine(Secp256k1Lib.mul(Secp256k1Lib.GX, Secp256k1Lib.GY, tweak));
        hint = [x, y];
    }

    /// @dev Registers the stand-in operators with a deployment's transaction set, in the file's
    ///      order, and returns their addresses.
    function _registerStandIns(DeployStage2.Deployment memory d) internal returns (address[] memory accounts) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(STUB_OPERATORS_FILE);
        accounts = json.readAddressArray(".operatorAddresses");
        bytes32[] memory keys = json.readBytes32Array(".operatorKeys");
        bytes[] memory scripts = json.readBytesArray(".operatorScripts");
        for (uint256 i = 0; i < accounts.length; i++) {
            uint256[2] memory hint = _ticketHint(keys[i]);
            vm.prank(accounts[i]);
            d.challengeSet.register(keys[i], scripts[i], hint);
        }
    }

    /// @dev The deployment's judge checks SP1's proofs of the programs anyone can build again, with
    ///      the copy of SP1's verifier the script created, and its circuits are built for the program
    ///      with the key `claimKey`.
    function _assertSp1Judge(DeployStage2.Deployment memory d, bytes32 claimKey) internal view {
        assertEq(d.sp1Verifier.VERIFIER_HASH(), SP1_VERIFIER_HASH);
        Sp1MismatchJudge mismatch = Sp1MismatchJudge(address(d.mismatchJudge));
        assertEq(address(d.circuitCheck.JUDGE()), address(mismatch));
        assertEq(address(mismatch.VERIFIER()), address(d.sp1Verifier));
        assertEq(mismatch.PROGRAM_KEY(), REBUILD_PROGRAM_KEY);
        assertEq(mismatch.CLAIM_KEY(), claimKey);
        assertEq(address(mismatch.KEYS()), address(d.challengeSet));
    }

    function test_deploy_wiresTheContractsTogether() public {
        (HelperConfigStage2.Stage2Config memory config, DeployStage2.Deployment memory d) = _deployed();

        // The selection contract, the emitter and the transaction set were given the ceremony's
        // address before it existed.
        assertEq(d.selection.CONTROLLER(), address(d.ceremony));
        assertEq(d.emitter.ACTIVITY(), address(d.ceremony));
        assertEq(d.challengeSet.CEREMONY(), address(d.ceremony));
        assertEq(address(d.ceremony.SELECTION()), address(d.selection));
        // The selection contract tells the transaction set of each miner that takes an operator
        // place, the set draws from the selection contract's lists, and the portal reads the
        // epoch being mined from it. Each was given the other's address.
        assertEq(address(d.selection.OPERATOR_REGISTER()), address(d.challengeSet));
        assertEq(d.selection.OPERATOR_PLACES(), config.operatorPlaces);
        assertEq(d.selection.SIGNER_PICKS(), config.selection.signerPicks);
        assertEq(d.selection.CHECK_IN_WINDOW(), config.selection.checkInWindow);
        assertEq(address(d.challengeSet.SELECTION()), address(d.selection));
        assertEq(address(d.ceremony.CHECKS()), address(d.checks));
        assertEq(address(d.ceremony.TRANSACTIONS()), address(d.challengeSet));
        assertEq(address(d.ceremony.EMITTER()), address(d.emitter));

        // The transaction set was given the portal as its epoch bond before the portal existed.
        assertEq(address(d.challengeSet.STOCK()), address(d.circuitCheck));
        assertEq(address(d.circuitCheck.REGISTER()), address(d.challengeSet));
        assertEq(d.challengeSet.BOND(), address(d.portal));

        // The circuit check was given the token and the reserve before the portal created them.
        assertEq(address(d.circuitCheck.BOND_TOKEN()), address(d.token));
        assertEq(d.circuitCheck.RESERVE(), address(d.reserve));
        assertEq(address(d.circuitCheck.JUDGE()), address(d.mismatchJudge));
        assertEq(address(d.circuitCheck.LIGHT_CLIENT()), address(d.lightClient));

        // The portal was given the desk before the desk existed.
        assertEq(address(d.portal.CEREMONY()), address(d.ceremony));
        assertEq(address(d.portal.CHALLENGES()), address(d.challengeSet));
        assertEq(address(d.portal.CHECKS()), address(d.checks));
        assertEq(address(d.portal.HEADERS()), address(d.headers));
        assertEq(d.portal.DESK(), address(d.desk));
        assertEq(address(d.portal.TOKEN()), address(d.token));
        assertEq(address(d.portal.RESERVE()), address(d.reserve));
        assertEq(d.token.PORTAL(), address(d.portal));
        assertEq(address(d.reserve.TOKEN()), address(d.token));
        assertEq(d.reserve.PORTAL(), address(d.portal));

        assertEq(address(d.desk.PORTAL()), address(d.portal));
        assertEq(address(d.desk.CHALLENGES()), address(d.challengeSet));
        assertEq(address(d.desk.HEADERS()), address(d.headers));
        assertEq(address(d.desk.TOKEN()), address(d.token));

        // On a local chain one relayer stands behind the three stubs that trust a key. A local
        // chain's judge is the stand-in, so no copy of SP1's verifier was created.
        assertEq(config.celestiaRelayer, config.relayer);
        assertEq(d.headers.RELAYER(), config.relayer);
        assertEq(StubMismatchJudge(address(d.mismatchJudge)).RELAYER(), config.relayer);
        assertEq(d.lightClient.RELAYER(), config.celestiaRelayer);
        assertEq(address(d.sp1Verifier), address(0));
        // The light client holds no data roots until the relayer posts a range.
        assertEq(d.lightClient.latestBlock(), 0);
    }

    function test_deploy_putsTheSp1JudgeInWithAVerifierOfItsOwn() public {
        HelperConfigStage2.Stage2Config memory config = helper.anvilStage2Config();
        // A local chain's judge is the stand-in unless a run asks for SP1's.
        assertFalse(config.sp1Judge);
        config.sp1Judge = true;
        config.rebuildProgramKey = keccak256("rebuild program");
        config.claimProgramKey = keccak256("claim program");
        // The verifier is created before the addresses are worked out, so the contracts built with
        // others' addresses still find them.
        DeployStage2.Deployment memory d = script.deploy(config, address(script));

        // A copy of SP1's verifier for the circuit version every circuit is built for.
        assertEq(d.sp1Verifier.VERSION(), "v6.1.0");
        assertEq(d.sp1Verifier.VERIFIER_HASH(), SP1_VERIFIER_HASH);
        Sp1MismatchJudge mismatch = Sp1MismatchJudge(address(d.mismatchJudge));
        assertEq(address(d.circuitCheck.JUDGE()), address(mismatch));
        assertEq(address(mismatch.VERIFIER()), address(d.sp1Verifier));
        assertEq(mismatch.PROGRAM_KEY(), config.rebuildProgramKey);
        assertEq(mismatch.CLAIM_KEY(), config.claimProgramKey);
        // The judge was given the transaction set, where it reads operators' keys, before the set
        // existed.
        assertEq(address(mismatch.KEYS()), address(d.challengeSet));
    }

    /// @dev A local chain's settings with an Aztec side on mock Aztec contracts.
    function _withAztec() internal returns (HelperConfigStage2.Stage2Config memory config) {
        config = helper.anvilStage2Config();
        config.aztecRollup = IAztecRollup(address(new MockAztecRollup(new MockAztecInbox(), new MockAztecOutbox(), 7)));
        config.zbtc = bytes32(uint256(0x2b7c));
    }

    function test_deploy_putsTheGateInLastWhereTheSettingsNameAnAztecRollup() public {
        HelperConfigStage2.Stage2Config memory config = _withAztec();
        // The gate comes twelfth among the contracts the deploy creates.
        address expected = vm.computeCreateAddress(address(script), vm.getNonce(address(script)) + 11);
        config.expectedGate = expected;
        DeployStage2.Deployment memory d = script.deploy(config, address(script));
        assertEq(address(d.gate), expected);
        assertEq(address(d.portal.AZTEC()), expected);
        assertEq(address(d.desk.AZTEC()), expected);
        assertEq(d.gate.PORTAL(), address(d.portal));
        assertEq(d.gate.DESK(), address(d.desk));
        assertEq(d.gate.ZBTC(), config.zbtc);
        assertEq(d.gate.ROLLUP_VERSION(), 7);
        assertEq(d.gate.DEPOSIT_UNIT(), config.depositUnit);
    }

    function test_deploy_refusesAGateThatMoved() public {
        HelperConfigStage2.Stage2Config memory config = _withAztec();
        address predicted = vm.computeCreateAddress(address(script), vm.getNonce(address(script)) + 11);
        config.expectedGate = address(0xBAD);
        vm.expectRevert(
            abi.encodeWithSelector(DeployStage2.DeployStage2__GateMoved.selector, address(0xBAD), predicted)
        );
        script.deploy(config, address(script));
    }

    function test_deploy_makesNoGateWithoutAnAztecRollup() public {
        (, DeployStage2.Deployment memory d) = _deployed();
        assertEq(address(d.gate), address(0));
        assertEq(address(d.portal.AZTEC()), address(0));
        assertEq(address(d.desk.AZTEC()), address(0));
    }

    function test_register_givesAnOperatorTheTicketTheClientsBuild() public {
        (, DeployStage2.Deployment memory d) = _deployed();
        // Nobody is an operator until it registers.
        assertEq(d.challengeSet.operatorCount(), 0);
        address[] memory accounts = _registerStandIns(d);

        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(STUB_OPERATORS_FILE);
        bytes32[] memory keys = json.readBytes32Array(".operatorKeys");
        bytes[] memory scripts = json.readBytesArray(".operatorScripts");
        bytes32[] memory ticketKeys = json.readBytes32Array(".ticketKeys");

        // More operators than a request draws, so the draw has a choice.
        assertEq(accounts.length, 4);
        assertEq(d.challengeSet.operatorCount(), accounts.length);
        for (uint256 i = 0; i < accounts.length; i++) {
            ChallengeSet.Operator memory o = d.challengeSet.operatorAt(i);
            assertEq(o.account, accounts[i]);
            assertEq(o.key, keys[i]);
            assertEq(o.script, scripts[i]);
            // The contract works the ticket's key out from the hint the operator gave it.
            assertEq(o.ticketKey, ticketKeys[i]);
            assertEq(d.challengeSet.keyOf(accounts[i]), keys[i]);
        }

        // The first operators are stage 1's stand-ins on a local chain.
        HelperConfig.NetworkConfig memory stage1 = helper.anvilConfig();
        for (uint256 i = 0; i < stage1.operatorAddresses.length; i++) {
            assertEq(accounts[i], stage1.operatorAddresses[i]);
            assertEq(scripts[i], stage1.operatorScripts[i]);
        }
    }

    function test_deploy_letsAnOperatorTakeItsFirstBondsAndPostThem() public {
        (HelperConfigStage2.Stage2Config memory config, DeployStage2.Deployment memory d) = _deployed();
        address[] memory accounts = _registerStandIns(d);
        assertEq(d.token.FIRST_BONDS(), config.firstBonds);
        assertGe(config.firstBonds, config.circuitBond + config.share);
        for (uint256 i = 0; i < accounts.length; i++) {
            address operator = accounts[i];
            vm.startPrank(operator);
            // STUB: the token's stand-in mint, in place of the ETH bonds.
            d.token.mintFirstBonds();
            d.token.approve(address(d.circuitCheck), config.circuitBond);
            d.circuitCheck.postBond();
            d.token.approve(address(d.portal), config.share);
            d.portal.postBond(1);
            vm.stopPrank();
            assertEq(d.token.balanceOf(operator), config.firstBonds - config.circuitBond - config.share);
            assertEq(d.circuitCheck.bondOf(operator), config.circuitBond);
            assertEq(d.portal.freeShares(i), 1);
            // Both bonds are posted, but it has no checked circuit yet, so it can back no request.
            assertEq(d.challengeSet.capacityOf(i, 10), 0);
        }
        // The circuit check holds its bonds in the token the portal created.
        assertEq(d.token.balanceOf(address(d.circuitCheck)), config.circuitBond * accounts.length);

        // The mint gives an address its first bonds once.
        vm.prank(accounts[0]);
        vm.expectRevert(
            abi.encodeWithSelector(StubBridgedToken.StubBridgedToken__FirstBondsTaken.selector, accounts[0])
        );
        d.token.mintFirstBonds();

        // The portal takes an epoch bond from registered operators only.
        vm.expectRevert(abi.encodeWithSelector(ChallengePortal.ChallengePortal__NotOperator.selector, address(this)));
        d.portal.postBond(1);
    }

    function test_deploy_usesTheSettingsOfTheChain() public {
        (HelperConfigStage2.Stage2Config memory config, DeployStage2.Deployment memory d) = _deployed();

        // The committee, the selection settings and the ceremony's times are stage 1's.
        HelperConfig.NetworkConfig memory stage1 = helper.anvilConfig();
        assertEq(config.name, stage1.name);
        assertEq(config.seats, stage1.seats);
        assertEq(config.standbys, stage1.standbys);
        assertEq(config.selection.minEpochTime, stage1.selection.minEpochTime);
        assertEq(config.selection.initialDifficulty, stage1.selection.initialDifficulty);
        assertEq(config.offchainTime, stage1.offchainTime);
        assertEq(config.batchCap, stage1.batchCap);
        assertEq(config.relayer, stage1.headerRelayer);

        assertEq(d.ceremony.SEATS(), config.seats);
        assertEq(d.ceremony.STANDBYS(), config.standbys);
        assertEq(d.ceremony.OFFCHAIN_TIME(), config.offchainTime);
        assertEq(d.ceremony.NONCE_TIME(), config.nonceTime);
        assertEq(d.ceremony.SIGNATURE_TIME(), config.signatureTime);
        assertEq(d.ceremony.FINISH_TIME(), config.finishTime);
        assertEq(d.ceremony.BATCH_CAP(), config.batchCap);
        assertEq(d.ceremony.OPEN_GAS(), config.openGas);
        assertEq(d.ceremony.SEAT_REWARD(), config.seatReward);
        assertEq(d.ceremony.POOL_REWARD(), config.poolReward);
        assertEq(d.ceremony.STANDBY_REWARD(), config.standbyReward);
        assertEq(d.ceremony.READY_POOL(), config.readyPool);
        assertEq(d.ceremony.KEPT_SHARE_BPS(), config.keptShareBps);
        // A committee of this bridge version gives its word for a batch, so a batch's signatures wait for it.
        assertTrue(d.ceremony.WORD_FIRST());
        // Three messages for each of a request's three operators.
        assertEq(d.ceremony.SIGNATURES_PER_REQUEST(), 9);
        assertEq(d.selection.MIN_EPOCH_TIME(), config.selection.minEpochTime);

        assertEq(d.challengeSet.DEPOSIT_UNIT(), config.depositUnit);
        assertEq(d.challengeSet.COIN_VALUE(), config.coinValue);
        assertEq(d.challengeSet.TICKET(), config.coinValue * 4);
        assertEq(d.challengeSet.DUST_LIMIT(), config.dustLimit);
        assertEq(d.challengeSet.CHALLENGE_BURN(), config.challengeBurn);
        assertEq(d.challengeSet.FIRST_WAIT_BLOCKS(), config.firstWaitBlocks);
        assertEq(d.challengeSet.SECOND_WAIT_BLOCKS(), config.secondWaitBlocks);
        assertEq(d.challengeSet.TIMEOUT_BLOCKS(), uint256(config.firstWaitBlocks) + config.proofDeadlineBlocks);
        assertEq(d.challengeSet.CIRCUIT_LIFETIME(), config.circuitLifetime);
        assertEq(d.challengeSet.OPERATORS_PER_REQUEST(), config.operatorsPerRequest);

        assertEq(d.circuitCheck.CIRCUIT_BOND(), config.circuitBond);
        assertEq(d.circuitCheck.MAX_IN_FLIGHT(), config.maxInFlight);
        assertEq(d.circuitCheck.COPIES_PER_KEPT(), config.copiesPerKept);
        assertEq(d.circuitCheck.DRAW_DELAY(), config.drawDelay);
        assertEq(d.circuitCheck.SEED_WINDOW(), config.seedWindow);
        assertEq(d.circuitCheck.DISPUTE_WINDOW(), config.disputeWindow);
        assertEq(d.circuitCheck.TABLES_BYTES(), config.tablesBytes);

        assertEq(d.portal.MIN_CONFIRMATIONS(), config.minConfirmations);
        assertEq(d.portal.FAILURE_CONFIRMATIONS(), config.failureConfirmations);
        assertEq(d.portal.MINT_WINDOW(), config.mintWindow);
        assertEq(d.portal.CHECK_WINDOW(), config.checkWindow);
        assertEq(d.portal.SHARE(), config.share);
        assertEq(d.portal.DEPOSIT_UNIT(), config.depositUnit);
        assertEq(d.portal.OPERATORS_PER_REQUEST(), config.operatorsPerRequest);

        assertEq(d.desk.RESERVATION_BOND(), config.reservationBond);
        assertEq(d.desk.STALE_TIP_TIME(), config.staleTipTime);
        assertEq(d.desk.RESERVATION_BLOCKS(), config.reservationBlocks);
        assertEq(d.desk.GRACE_BLOCKS(), config.graceBlocks);
        assertEq(d.desk.MIN_RESERVATION_TIME(), config.minReservationTime);
        assertEq(d.desk.PAYMENT_CONFIRMATIONS(), config.paymentConfirmations);
        assertEq(d.desk.DEPOSIT_UNIT(), config.depositUnit);
        assertEq(d.desk.DUST_LIMIT(), config.dustLimit);

        // A local chain waits a few blocks at each step, so a run on regtest takes minutes.
        assertEq(config.firstWaitBlocks, 3);
        assertEq(config.secondWaitBlocks, 4);
        assertEq(config.proofDeadlineBlocks, 5);
        assertEq(config.drawDelay, 2);
        assertEq(config.seedWindow, 64);
        assertEq(config.disputeWindow, 4);
        assertEq(config.minConfirmations, 2);
    }

    function test_deploy_leavesMiningForSomeoneToStart() public {
        (, DeployStage2.Deployment memory d) = _deployed();
        assertFalse(d.ceremony.started());
        // Anyone can start it.
        vm.prank(address(0xA11CE));
        d.ceremony.start();
        assertEq(d.selection.miningEpoch(), 1);
    }

    function test_config_hoodiUsesTheSpecsStartingFigures() public {
        HelperConfigStage2.Stage2Config memory config = _hoodiConfig();
        assertEq(config.name, "hoodi");
        // Stage 1's committee, times and batch cap on Hoodi.
        assertEq(config.seats, 5);
        assertEq(config.standbys, 5);
        assertEq(config.readyPool, 2);
        assertEq(config.selection.minEpochTime, 600);
        assertEq(config.offchainTime, 120);
        assertEq(config.nonceTime, 120);
        // Ten of the chain's blocks.
        assertEq(config.signatureTime, 120);
        assertEq(config.finishTime, 600);
        assertEq(config.batchCap, 100);
        assertEq(config.relayer, RELAYER);
        // The Celestia relayer sends from a key of its own.
        assertEq(config.celestiaRelayer, CELESTIA_RELAYER);

        assertEq(config.depositUnit, 5_000_000);
        assertEq(config.coinValue, 330);
        assertEq(config.dustLimit, 546);
        assertEq(config.challengeBurn, 15_000);
        assertEq(config.firstWaitBlocks, 288);
        assertEq(config.secondWaitBlocks, 1008);
        assertEq(config.proofDeadlineBlocks, 2016);
        assertEq(config.operatorsPerRequest, 3);
        // Five days, and 24 hours twice, of 12-second blocks.
        assertEq(config.circuitLifetime, 36_000);
        assertEq(config.seedWindow, 7200);
        assertEq(config.disputeWindow, 7200);
        assertEq(config.drawDelay, 64);
        assertEq(config.copiesPerKept, 3);
        assertEq(config.maxInFlight, 300);
        assertEq(config.tablesBytes, 18_045_159);
        assertEq(config.minConfirmations, 6);
        assertEq(config.paymentConfirmations, 6);
        assertEq(config.failureConfirmations, 144);
        assertEq(config.mintWindow, 7 days);
        assertEq(config.checkWindow, 1 hours);
        // 4,096 of the chain's own epochs, of 32 slots of 12 seconds each.
        assertEq(config.blobKeptTime, 1_572_864);
        assertEq(config.share, 25_000);
        assertEq(config.reservationBond, 12_500);
        assertEq(config.reservationBlocks, 12);
        assertEq(config.graceBlocks, 6);
        assertEq(config.staleTipTime, 1 hours);
        assertEq(config.minReservationTime, 1 hours);
        // Three deposits of 0.05 BTC.
        assertEq(config.circuitBond, 15_000_000);
        assertEq(config.openGas, 10_000_000);
        // The design's operator list of five places, over a credit window of eight epochs, in the
        // fewest epochs of storage that takes. The list is shorter than the ranking, so its first
        // difficulty is half the signers', where half of its solutions are an operator's alone. A
        // draw makes two picks for each of the five seats.
        assertEq(config.operatorPlaces, 5);
        assertEq(config.selection.creditWindow, 8);
        assertEq(config.selection.signerPicks, 10);
        assertEq(config.selection.ringEpochs, 11);
        assertEq(config.selection.rankedPlaces, 8);
        assertEq(config.operatorDifficulty, config.selection.initialDifficulty / 2);
        // STUB: the circuit bond, a full batch's epoch bond and four reservation bonds.
        assertEq(config.firstBonds, 15_000_000 + 100 * 25_000 + 4 * 12_500);
        // The judge checks SP1's proofs of the programs anyone can build again: the rebuild program,
        // and the reduced proof program built for the design's deposit unit.
        assertTrue(config.sp1Judge);
        assertEq(config.rebuildProgramKey, REBUILD_PROGRAM_KEY);
        (, bytes32 withdrawal,) = settings.pinnedKeys();
        assertEq(config.claimProgramKey, withdrawal);
    }

    function test_deploy_takesHoodisSettings() public {
        HelperConfigStage2.Stage2Config memory config = _hoodiConfig();
        DeployStage2.Deployment memory d = script.deploy(config, address(script));
        // A proof coin's timeout opens two days and two weeks after its claim confirms.
        assertEq(d.challengeSet.TIMEOUT_BLOCKS(), 288 + 2016);
        assertEq(d.circuitCheck.SEED_WINDOW(), config.seedWindow);
        assertEq(d.portal.SHARE(), config.share);
        assertEq(d.desk.RESERVATION_BOND(), config.reservationBond);
        assertEq(d.selection.OPERATOR_PLACES(), 5);
        assertEq(d.selection.CREDIT_WINDOW(), 8);
        assertEq(d.selection.RING_EPOCHS(), 11);
        assertEq(d.selection.SIGNER_PICKS(), 10);
        assertEq(d.ceremony.SIGNATURE_TIME(), 120);
        assertEq(d.token.FIRST_BONDS(), config.firstBonds);
        _assertSp1Judge(d, config.claimProgramKey);
        // Ten picks are a pick for each of the five seats and the five standby places, so mining
        // starts.
        d.ceremony.start();
        assertEq(d.selection.miningEpoch(), 1);
    }

    function test_config_testnetRunChangesOnlyItsWaitsAndWindows() public {
        HelperConfigStage2.Stage2Config memory starting = _hoodiConfig();
        HelperConfigStage2.Stage2Config memory run = helper.activeTestnetRunConfig();

        // An hour, an hour and two hours of signet blocks.
        assertEq(run.firstWaitBlocks, 6);
        assertEq(run.secondWaitBlocks, 6);
        assertEq(run.proofDeadlineBlocks, 12);
        assertEq(run.minConfirmations, 2);
        assertEq(run.paymentConfirmations, 2);
        assertEq(run.failureConfirmations, 6);
        assertEq(run.reservationBlocks, 8);
        // Three hours and six of 12-second blocks.
        assertEq(run.seedWindow, 900);
        assertEq(run.disputeWindow, 1800);
        // Mints open ten minutes after an epoch that ended on its committee's word, where the
        // starting figures have an hour, which is the whole of the run's first wait.
        assertEq(starting.checkWindow, 1 hours);
        assertEq(run.checkWindow, 10 minutes);

        // Every other setting is Hoodi's.
        starting.checkWindow = run.checkWindow;
        starting.firstWaitBlocks = run.firstWaitBlocks;
        starting.secondWaitBlocks = run.secondWaitBlocks;
        starting.proofDeadlineBlocks = run.proofDeadlineBlocks;
        starting.minConfirmations = run.minConfirmations;
        starting.paymentConfirmations = run.paymentConfirmations;
        starting.failureConfirmations = run.failureConfirmations;
        starting.reservationBlocks = run.reservationBlocks;
        starting.seedWindow = run.seedWindow;
        starting.disputeWindow = run.disputeWindow;
        assertEq(abi.encode(run), abi.encode(starting));
    }

    function test_config_testnet4RunShrinksTheDepositAndStretchesItsBitcoinWindows() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory run = helper.activeTestnetRunConfig();
        HelperConfigStage2.Stage2Config memory t4 = helper.activeTestnet4RunConfig();

        // 0.002 BTC, and the amounts sized against it.
        assertEq(t4.depositUnit, 200_000);
        assertEq(t4.share, 1_000);
        assertEq(t4.reservationBond, 500);
        assertEq(t4.circuitBond, 600_000);
        assertEq(t4.firstBonds, t4.circuitBond + uint256(t4.batchCap) * t4.share + 4 * t4.reservationBond);
        // Every window counted in Bitcoin blocks is eight times the testnet run's.
        assertEq(t4.firstWaitBlocks, 8 * run.firstWaitBlocks);
        assertEq(t4.secondWaitBlocks, 8 * run.secondWaitBlocks);
        assertEq(t4.proofDeadlineBlocks, 8 * run.proofDeadlineBlocks);
        assertEq(t4.reservationBlocks, 8 * run.reservationBlocks);
        assertEq(t4.graceBlocks, 8 * run.graceBlocks);
        // Ten minutes of Ethereum blocks for a dispute: no commit of the run is meant to fail.
        assertEq(t4.disputeWindow, 50);

        // Every other setting is the testnet run's: its confirmations and its seed window.
        run.depositUnit = t4.depositUnit;
        run.share = t4.share;
        run.reservationBond = t4.reservationBond;
        run.circuitBond = t4.circuitBond;
        run.firstBonds = t4.firstBonds;
        run.firstWaitBlocks = t4.firstWaitBlocks;
        run.secondWaitBlocks = t4.secondWaitBlocks;
        run.proofDeadlineBlocks = t4.proofDeadlineBlocks;
        run.reservationBlocks = t4.reservationBlocks;
        run.graceBlocks = t4.graceBlocks;
        run.disputeWindow = t4.disputeWindow;
        // The judge takes the build of the reduced proof program for the smaller unit.
        (, bytes32 withdrawal, bytes32 testnet4Withdrawal) = settings.pinnedKeys();
        assertEq(run.claimProgramKey, withdrawal);
        assertEq(t4.claimProgramKey, testnet4Withdrawal);
        run.claimProgramKey = t4.claimProgramKey;
        assertEq(abi.encode(t4), abi.encode(run));
    }

    function test_config_aPublicTestnetsJudgeTakesTheReducedProofProgramOfItsDepositUnit() public {
        (, bytes32 withdrawal, bytes32 testnet4Withdrawal) = settings.pinnedKeys();
        // Both builds are pinned, each under a key of its own, and neither is the STUB claim program.
        assertTrue(withdrawal != bytes32(0) && testnet4Withdrawal != bytes32(0));
        assertTrue(withdrawal != testnet4Withdrawal);
        assertTrue(withdrawal != CLAIM_PROGRAM_KEY && testnet4Withdrawal != CLAIM_PROGRAM_KEY);

        _hoodiConfig();
        assertEq(helper.activeStage2Config().claimProgramKey, withdrawal);
        assertEq(helper.activeTestnetRunConfig().claimProgramKey, withdrawal);
        assertEq(helper.activeTestnet4RunConfig().claimProgramKey, testnet4Withdrawal);
        vm.chainId(11_155_111);
        assertEq(helper.activeStage2Config().claimProgramKey, withdrawal);
        assertEq(helper.activeTestnet4RunConfig().claimProgramKey, testnet4Withdrawal);
        // STUB: a local chain's judge is the stand-in, whose circuits are built for no program of SP1's.
        vm.chainId(31_337);
        assertFalse(helper.activeStage2Config().sp1Judge);
        assertEq(helper.activeStage2Config().claimProgramKey, bytes32(0));
    }

    function test_config_refusesADepositUnitTheReducedProofProgramHasNoBuildFor() public {
        HelperConfigStage2.Stage2Config memory config = _hoodiConfig();
        config.depositUnit = 300_000;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__NoProgramForUnit.selector, 300_000)
        );
        settings.pinProgram(config);
        // The two units it has builds for, and a judge that takes no proof of SP1's.
        config.depositUnit = 200_000;
        (, bytes32 withdrawal, bytes32 testnet4Withdrawal) = settings.pinnedKeys();
        assertEq(settings.pinProgram(config).claimProgramKey, testnet4Withdrawal);
        config.depositUnit = 5_000_000;
        assertEq(settings.pinProgram(config).claimProgramKey, withdrawal);
        config.depositUnit = 300_000;
        config.sp1Judge = false;
        assertEq(settings.pinProgram(config).claimProgramKey, withdrawal);
    }

    function test_config_pinsTheKeysTheProgramPinsFileLists() public view {
        (bytes32 rebuild, bytes32 withdrawal, bytes32 testnet4Withdrawal) = settings.pinnedKeys();
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(PROGRAM_PINS_FILE);
        // The file names the sources each key's program was built from, with a fingerprint of them.
        assertEq(json.readBytes32(".programs.rebuild.key"), rebuild);
        assertEq(json.readBytes32(".programs.withdrawal.key"), withdrawal);
        assertEq(json.readBytes32(".programs.withdrawalTestnet4.key"), testnet4Withdrawal);
        // The rebuild program's is the key the build script prints for it. STUB: the file also pins the
        // claim program, which no settings give to a judge.
        assertEq(rebuild, REBUILD_PROGRAM_KEY);
        assertEq(json.readBytes32(".programs.claim.key"), CLAIM_PROGRAM_KEY);
    }

    function test_config_refusesMintsThatOpenLateInAClaimsFirstWait() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory run = helper.activeTestnetRunConfig();
        // The run's first wait is six Bitcoin blocks, an hour, and a quarter of it is 900 seconds.
        // Two minutes of off-chain signing and a check window of ten are 720.
        assertEq(run.firstWaitBlocks, 6);
        assertEq(run.offchainTime + run.checkWindow, 720);
        settings.checkFigures(run);
        run.checkWindow = 900 - 120;
        settings.checkFigures(run);
        run.checkWindow = 900 - 120 + 1;
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 901, 900));
        settings.checkFigures(run);
        // The starting figures' hour would use up the whole of the run's first wait. A public
        // testnet's check holds its figures to the same rule.
        run.checkWindow = 1 hours;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 3720, 900)
        );
        settings.checkFigures(run);
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 3720, 900)
        );
        settings.checkPublicFigures(run);
        // A longer first wait takes it: the starting figures' two days.
        run.firstWaitBlocks = 288;
        settings.checkPublicFigures(run);
    }

    function test_config_refusesMintsThatOpenLateAfterAnOnChainRound() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory run = helper.activeTestnetRunConfig();
        // The run's first wait is six Bitcoin blocks, an hour, and half of it is 1,800 seconds. Two
        // minutes each of off-chain signing, a nonce phase and a signature phase, a finish window of
        // ten and a check window of ten are 1,560.
        assertEq(run.firstWaitBlocks, 6);
        assertEq(run.offchainTime + run.nonceTime + run.signatureTime + run.finishTime + run.checkWindow, 1560);
        settings.checkFigures(run);
        // A longer finish window moves the end of an on-chain round alone. An epoch signed off-chain
        // still has its mints open 720 seconds in, within the quarter of the first wait.
        assertEq(run.offchainTime + run.checkWindow, 720);
        run.finishTime = 840 - 1;
        settings.checkFigures(run);
        run.finishTime = 840;
        settings.checkFigures(run);
        run.finishTime = 840 + 1;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 1801, 1800)
        );
        settings.checkFigures(run);
        // A public testnet's check holds its figures to the same rule.
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 1801, 1800)
        );
        settings.checkPublicFigures(run);
        // A longer first wait takes it: the starting figures' two days.
        run.firstWaitBlocks = 288;
        settings.checkPublicFigures(run);
    }

    /// @dev The testnet4 run's first wait is 48 blocks, eight for each of the signet run's six, and
    ///      stands for the same hour. Its mints are held to the signet run's quarter and half of that
    ///      hour, 900 and 1,800 seconds, and not to the 7,200 and 14,400 of 48 signet blocks.
    function test_config_holdsTheTestnet4RunsMintsToTheSignetRunsFirstWait() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory run = helper.activeTestnetRunConfig();
        HelperConfigStage2.Stage2Config memory t4 = settings.runOnTestnet4(run);
        assertEq(abi.encode(t4), abi.encode(helper.activeTestnet4RunConfig()));
        assertEq(t4.firstWaitBlocks, 48);
        // Two minutes of off-chain signing and a check window of thirteen are 900.
        run.checkWindow = 900 - 120;
        settings.runOnTestnet4(run);
        run.checkWindow = 900 - 120 + 1;
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 901, 900));
        settings.runOnTestnet4(run);
        // One on-chain round more, with a finish window of fourteen minutes, comes to 1,800.
        run.checkWindow = 10 minutes;
        run.finishTime = 840;
        settings.runOnTestnet4(run);
        run.finishTime = 840 + 1;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 1801, 1800)
        );
        settings.runOnTestnet4(run);
    }

    /// @dev A word's blob comes with the call that completes its epoch, which can be made from the start
    ///      of the off-chain attempt or of a signature phase, and the mint window counts from the end of
    ///      the one it completes. The mint window and the longer of the two together have to be shorter
    ///      than the time nodes keep the blob.
    function test_config_refusesAMintWindowThatOutlastsTheWordsBlob() public {
        HelperConfigStage2.Stage2Config memory config = helper.anvilStage2Config();
        assertLt(config.mintWindow, config.blobKeptTime);
        // A local run's off-chain attempt is the longer of its two.
        assertEq(config.offchainTime, 20);
        assertEq(config.signatureTime, 12);
        config.mintWindow = config.blobKeptTime - 20 - 1;
        settings.checkFigures(config);
        config.mintWindow = config.blobKeptTime - 20;
        vm.expectRevert(
            abi.encodeWithSelector(
                HelperConfigStage2.HelperConfigStage2__MintOutlastsBlobs.selector, 1_572_864, 1_572_864
            )
        );
        settings.checkFigures(config);
        // A signature phase longer than the off-chain attempt moves the edge with it.
        config.signatureTime = 30;
        config.mintWindow = config.blobKeptTime - 30 - 1;
        settings.checkFigures(config);
        config.mintWindow = config.blobKeptTime - 30;
        vm.expectRevert(
            abi.encodeWithSelector(
                HelperConfigStage2.HelperConfigStage2__MintOutlastsBlobs.selector, 1_572_864, 1_572_864
            )
        );
        settings.checkFigures(config);
    }

    function test_config_refusesMoreThanTwoPicksASeatOnAPublicTestnet() public {
        HelperConfigStage2.Stage2Config memory config = _hoodiConfig();
        assertEq(config.seats, 5);
        settings.checkPublicFigures(config);
        config.selection.signerPicks = 11;
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__TooManyPicks.selector, 11, 10));
        settings.checkPublicFigures(config);
        // A sixth seat allows two picks more.
        config.seats = 6;
        settings.checkPublicFigures(config);
    }

    function test_config_refusesASignaturePhaseUnderTenBlocksOnAPublicTestnet() public {
        HelperConfigStage2.Stage2Config memory config = _hoodiConfig();
        config.signatureTime = 119;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__SignaturePhaseTooShort.selector, 119, 120)
        );
        settings.checkPublicFigures(config);
        config.signatureTime = 120;
        settings.checkPublicFigures(config);
    }

    function test_config_holdsALocalChainToNoneOfAPublicTestnetsRules() public {
        HelperConfigStage2.Stage2Config memory config = helper.anvilStage2Config();
        // The picks that fill ten places from a local run's sixteen live credits, and the short
        // phases of a chain that makes a block a second.
        assertEq(config.selection.signerPicks, 40);
        assertEq(config.signatureTime, 12);
        assertEq(config.checkWindow, 30);
        // Twenty seconds of off-chain signing and the check window, within a quarter of the three
        // Bitcoin blocks of a local run's first wait.
        assertEq(config.firstWaitBlocks, 3);
        assertEq(config.offchainTime + config.checkWindow, 50);
        settings.checkFigures(config);
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__TooManyPicks.selector, 40, 10));
        settings.checkPublicFigures(config);
        config.selection.signerPicks = 10;
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__SignaturePhaseTooShort.selector, 12, 120)
        );
        settings.checkPublicFigures(config);
    }

    function test_deploy_takesTheTestnet4RunsSettings() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory config = helper.activeTestnet4RunConfig();
        DeployStage2.Deployment memory d = script.deploy(config, address(script));
        assertEq(d.challengeSet.DEPOSIT_UNIT(), 200_000);
        assertEq(d.challengeSet.FIRST_WAIT_BLOCKS(), config.firstWaitBlocks);
        assertEq(d.desk.RESERVATION_BLOCKS(), config.reservationBlocks);
        assertEq(d.desk.GRACE_BLOCKS(), config.graceBlocks);
        assertEq(d.circuitCheck.DISPUTE_WINDOW(), 50);
        (,, bytes32 testnet4Withdrawal) = settings.pinnedKeys();
        _assertSp1Judge(d, testnet4Withdrawal);
    }

    function test_deploy_takesTheTestnetRunsSettings() public {
        _hoodiConfig();
        HelperConfigStage2.Stage2Config memory config = helper.activeTestnetRunConfig();
        DeployStage2.Deployment memory d = script.deploy(config, address(script));
        // A proof coin's timeout opens three hours of signet blocks after its claim confirms.
        assertEq(d.challengeSet.FIRST_WAIT_BLOCKS(), 6);
        assertEq(d.challengeSet.SECOND_WAIT_BLOCKS(), 6);
        assertEq(d.challengeSet.TIMEOUT_BLOCKS(), 6 + 12);
        assertEq(d.circuitCheck.SEED_WINDOW(), 900);
        assertEq(d.circuitCheck.DISPUTE_WINDOW(), 1800);
        assertEq(d.portal.MIN_CONFIRMATIONS(), 2);
        assertEq(d.portal.FAILURE_CONFIRMATIONS(), 6);
        assertEq(d.portal.CHECK_WINDOW(), 10 minutes);
        assertEq(d.desk.RESERVATION_BLOCKS(), 8);
        assertEq(d.desk.PAYMENT_CONFIRMATIONS(), 2);
        (, bytes32 withdrawal,) = settings.pinnedKeys();
        _assertSp1Judge(d, withdrawal);
    }

    function test_config_refusesAChainThatIsNotATestChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__ChainNotSupported.selector, 1));
        helper.activeStage2Config();
    }

    function test_config_sepoliaHasHoodisSettings() public {
        HelperConfigStage2.Stage2Config memory hoodi = _hoodiConfig();
        HelperConfigStage2.Stage2Config memory hoodiRun = helper.activeTestnetRunConfig();
        vm.chainId(helper.SEPOLIA_CHAIN_ID());
        HelperConfigStage2.Stage2Config memory sepolia = helper.activeStage2Config();
        HelperConfigStage2.Stage2Config memory sepoliaRun = helper.activeTestnetRunConfig();
        assertEq(sepolia.name, "sepolia");
        assertEq(sepoliaRun.name, "sepolia");
        sepolia.name = hoodi.name;
        sepoliaRun.name = hoodiRun.name;
        assertEq(abi.encode(sepolia), abi.encode(hoodi));
        assertEq(abi.encode(sepoliaRun), abi.encode(hoodiRun));
    }

    function test_config_hasTheTestnetRunOnPublicTestnetsAlone() public {
        vm.chainId(helper.ANVIL_CHAIN_ID());
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__ChainNotSupported.selector, block.chainid)
        );
        helper.activeTestnetRunConfig();
    }
}
