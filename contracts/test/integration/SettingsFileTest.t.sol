// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {DeployStage2} from "../../script/DeployStage2.s.sol";
import {HelperConfig} from "../../script/HelperConfig.s.sol";
import {HelperConfigStage2} from "../../script/HelperConfigStage2.s.sol";

/// @dev The settings of both stages, with the settings file named by an environment variable of the
///      harness's own. The environment belongs to the whole process, where tests run side by side, so
///      a test that set the deploy scripts' variable would change the settings other tests read.
contract SettingsFileHarness is HelperConfigStage2 {
    string internal _variable;

    constructor(string memory variable) {
        _variable = variable;
    }

    function _settingsVariable() internal view override returns (string memory) {
        return _variable;
    }

    /// @dev The variable the deploy scripts read.
    function scriptsVariable() external view returns (string memory) {
        return super._settingsVariable();
    }
}

/// @dev Reads settings files the way the deploy scripts do, and checks which settings each changes and
///      which files are refused.
contract SettingsFileTest is Test {
    address internal constant RELAYER = address(0x4E1A7);
    address internal constant CELESTIA_RELAYER = address(0xCE1E57);
    string internal constant FIXTURES = "contracts/test/fixtures/settings-";

    /// @dev Settings with no file, which every test compares with.
    SettingsFileHarness internal plain;

    function setUp() public {
        plain = _withPath("");
    }

    /// @dev The settings with the file at `path`, from the repository's root. Each path has a variable
    ///      of its own, so no test changes what another reads.
    function _withPath(string memory path) internal returns (SettingsFileHarness) {
        string memory variable = string.concat("AZAD_SETTINGS_", vm.toString(keccak256(bytes(path))));
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv(variable, path);
        return new SettingsFileHarness(variable);
    }

    /// @dev The settings with the fixture `settings-<name>.toml`.
    function _withFixture(string memory name) internal returns (SettingsFileHarness) {
        return _withPath(string.concat(FIXTURES, name, ".toml"));
    }

    /// @dev Moves to Hoodi, with the relayers its settings read from the environment.
    function _onHoodi() internal {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("HEADER_RELAYER", vm.toString(RELAYER));
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("CELESTIA_RELAYER", vm.toString(CELESTIA_RELAYER));
        vm.chainId(plain.HOODI_CHAIN_ID());
    }

    /// @dev Deploys with `config` and starts mining, which holds the settings to every check the
    ///      contracts make.
    function _deployAndStart(HelperConfigStage2.Stage2Config memory config)
        internal
        returns (DeployStage2.Deployment memory d)
    {
        DeployStage2 script = new DeployStage2();
        d = script.deploy(config, address(script));
        d.ceremony.start();
        assertEq(d.selection.miningEpoch(), 1);
    }

    function test_settingsVariable_isTheOneTheMakefileSets() public view {
        assertEq(plain.scriptsVariable(), "AZAD_SETTINGS");
    }

    function test_activeConfigs_areTheChainsOwnWithNoFile() public {
        // A variable that is not set and one that is empty both name no file.
        SettingsFileHarness unset = new SettingsFileHarness("AZAD_SETTINGS_NEVER_SET");
        assertEq(abi.encode(plain.activeConfig()), abi.encode(plain.anvilConfig()));
        assertEq(abi.encode(unset.activeConfig()), abi.encode(plain.anvilConfig()));
        assertEq(abi.encode(plain.activeStage2Config()), abi.encode(plain.anvilStage2Config()));
        assertEq(abi.encode(unset.activeStage2Config()), abi.encode(plain.anvilStage2Config()));
        _onHoodi();
        assertEq(abi.encode(plain.activeStage2Config()), abi.encode(plain.hoodiStage2Config()));
        assertEq(abi.encode(plain.activeTestnetRunConfig()), abi.encode(plain.hoodiTestnetRunConfig()));
    }

    function test_activeStage2Config_takesATableWithNoKey() public {
        SettingsFileHarness file = _withFixture("empty-table");
        assertEq(abi.encode(file.activeStage2Config()), abi.encode(plain.anvilStage2Config()));
    }

    function test_activeTestnetRunConfig_takesEveryKeyIntoItsOwnSetting() public {
        _onHoodi();
        HelperConfigStage2.Stage2Config memory expected = plain.activeTestnetRunConfig();
        expected.seats = 6;
        expected.standbys = 4;
        expected.readyPool = 3;
        expected.selection.minEpochTime = 601;
        expected.selection.fillGoal = 361;
        expected.selection.lateFillTick = 37;
        expected.selection.revealWindow = 121;
        expected.selection.powerWindow = 51;
        expected.selection.maxStepBps = 1001;
        expected.selection.initialDifficulty = 40_001;
        expected.selection.creditWindow = 9;
        expected.selection.seedDistance = 3;
        expected.selection.signerPicks = 12;
        expected.selection.checkInWindow = 122;
        expected.selection.ringEpochs = 13;
        expected.selection.rankedPlaces = 7;
        expected.offchainTime = 123;
        expected.nonceTime = 124;
        expected.signatureTime = 125;
        expected.finishTime = 602;
        expected.batchCap = 99;
        expected.openGas = 9_999_999;
        expected.keptShareBps = 4999;
        expected.recordEpochs = 900;
        expected.depositUnit = 200_000;
        // The judge takes the build of the reduced proof program for the file's unit.
        expected.claimProgramKey = plain.activeTestnet4RunConfig().claimProgramKey;
        expected.coinValue = 331;
        expected.challengeBurn = 15_001;
        expected.dustLimit = 547;
        expected.minConfirmations = 3;
        expected.paymentConfirmations = 4;
        expected.failureConfirmations = 7;
        expected.firstWaitBlocks = 8;
        expected.secondWaitBlocks = 9;
        expected.proofDeadlineBlocks = 13;
        expected.reservationBlocks = 10;
        expected.graceBlocks = 5;
        expected.operatorsPerRequest = 4;
        expected.operatorPlaces = 6;
        expected.operatorDifficulty = 20_001;
        expected.circuitLifetime = 35_999;
        expected.maxInFlight = 299;
        expected.copiesPerKept = 4;
        expected.circuitBond = 14_999_999;
        expected.share = 25_001;
        expected.reservationBond = 12_501;
        expected.firstBonds = 17_000_001;
        expected.drawDelay = 63;
        expected.seedWindow = 901;
        expected.disputeWindow = 1801;
        expected.tablesBytes = 18_045_160;
        expected.mintWindow = 604_801;
        expected.checkWindow = 601;
        expected.blobKeptTime = 1_572_865;
        expected.staleTipTime = 3602;
        expected.minReservationTime = 3603;
        // Too large for a TOML number, so the file has them in quotes.
        expected.seatReward = 50 ether + 1;
        expected.poolReward = 11 ether + 1;
        expected.standbyReward = 6 ether + 1;
        assertEq(abi.encode(_withFixture("every-key").activeTestnetRunConfig()), abi.encode(expected));
    }

    function test_activeConfig_takesStage1sKeysAndNoOther() public {
        HelperConfig.NetworkConfig memory expected = plain.anvilConfig();
        HelperConfig.NetworkConfig memory config = _withFixture("every-key").activeConfig();
        assertEq(config.selection.minEpochTime, 601);
        assertEq(config.selection.rankedPlaces, 7);
        expected.selection = config.selection;
        expected.seats = 6;
        expected.standbys = 4;
        expected.readyPool = 3;
        expected.offchainTime = 123;
        expected.nonceTime = 124;
        expected.signatureTime = 125;
        expected.finishTime = 602;
        expected.batchCap = 99;
        expected.openGas = 9_999_999;
        expected.keptShareBps = 4999;
        expected.recordEpochs = 900;
        expected.depositUnit = 200_000;
        expected.dustLimit = 547;
        expected.minConfirmations = 3;
        expected.ticket = 332;
        expected.waitingBlocks = 14;
        expected.reservationTime = 3601;
        expected.seatReward = 50 ether + 1;
        expected.poolReward = 11 ether + 1;
        expected.standbyReward = 6 ether + 1;
        // The operators, their keys and the relayer are not the file's to change.
        assertEq(abi.encode(config), abi.encode(expected));
    }

    function test_activeTestnetRunConfig_worksOutWhatFollowsFromTheFile() public {
        _onHoodi();
        HelperConfigStage2.Stage2Config memory expected = plain.activeTestnetRunConfig();
        HelperConfigStage2.Stage2Config memory config = _withFixture("few-keys").activeTestnetRunConfig();
        // What the file sets.
        expected.selection.minEpochTime = 300;
        expected.selection.revealWindow = 60;
        expected.finishTime = 400;
        expected.depositUnit = 200_000;
        expected.operatorPlaces = 20;
        // The judge takes the build of the reduced proof program for the file's unit.
        expected.claimProgramKey = plain.activeTestnet4RunConfig().claimProgramKey;
        // Three units, a two-hundredth of one and a four-hundredth.
        expected.circuitBond = 600_000;
        expected.share = 1000;
        expected.reservationBond = 500;
        // The epochs of six minutes that fit in seven days, and two more.
        expected.recordEpochs = 1680 + 2;
        // The signers' difficulty, scaled by the ranking's eight places over the list's twenty.
        expected.operatorDifficulty = 16_000;
        // The circuit bond, a full batch's epoch bond and four reservation bonds.
        expected.firstBonds = 600_000 + 100 * 1000 + 4 * 500;
        assertEq(abi.encode(config), abi.encode(expected));
    }

    function test_activeTestnetRunConfig_isUnchangedByTheReferenceFile() public {
        _onHoodi();
        // Sepolia is the chain the file describes.
        vm.chainId(plain.SEPOLIA_CHAIN_ID());
        SettingsFileHarness file = _withPath("settings/testnet-run.toml");
        assertEq(abi.encode(file.activeTestnetRunConfig()), abi.encode(plain.activeTestnetRunConfig()));
    }

    function test_activeTestnetRunConfig_deploysWithTheShortSignetFile() public {
        _onHoodi();
        HelperConfigStage2.Stage2Config memory config = _withPath("settings/short-signet.toml").activeTestnetRunConfig();
        DeployStage2.Deployment memory d = _deployAndStart(config);
        assertEq(d.selection.MIN_EPOCH_TIME(), 180);
        assertEq(d.challengeSet.FIRST_WAIT_BLOCKS(), 2);
        assertEq(d.circuitCheck.DISPUTE_WINDOW(), 50);
        assertEq(d.portal.MINT_WINDOW(), 7 days);
    }

    function test_activeTestnet4RunConfig_deploysWithTheShortTestnet4File() public {
        _onHoodi();
        SettingsFileHarness file = _withPath("settings/short-testnet4.toml");
        HelperConfigStage2.Stage2Config memory config = file.activeTestnet4RunConfig();
        assertEq(config.firstWaitBlocks, 13);
        assertEq(config.depositUnit, 200_000);
        _deployAndStart(config);
    }

    function test_activeTestnet4RunConfig_countsABlockForAnEighth() public {
        _onHoodi();
        // Two blocks of 75 seconds, a quarter of which is 37. The off-chain time and the check window
        // are 180.
        SettingsFileHarness file = _withPath("settings/short-signet.toml");
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 180, 37));
        file.activeTestnet4RunConfig();
    }

    function test_activeTestnetRunConfig_refusesAFileThatOpensMintsLate() public {
        _onHoodi();
        SettingsFileHarness file = _withFixture("late-mints");
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__MintOpensLate.selector, 720, 150));
        file.activeTestnetRunConfig();
    }

    function test_activeStage2Config_holdsAFileToThePublicRulesOnAPublicTestnetAlone() public {
        SettingsFileHarness file = _withFixture("many-picks");
        assertEq(file.activeStage2Config().selection.signerPicks, 40);
        _onHoodi();
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__TooManyPicks.selector, 40, 10));
        file.activeStage2Config();
    }

    function test_activeConfigs_refuseFewerPicksThanPlaces() public {
        SettingsFileHarness file = _withFixture("few-picks");
        vm.expectRevert(abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__TooFewPicks.selector, 9, 10));
        file.activeStage2Config();
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__TooFewPicks.selector, 9, 10));
        file.activeConfig();
    }

    function test_activeConfigs_refuseAFinishWindowThatIsTooLong() public {
        SettingsFileHarness file = _withFixture("long-finish");
        vm.expectRevert(
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__FinishWindowTooLong.selector, 85, 84)
        );
        file.activeStage2Config();
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__FinishWindowTooLong.selector, 85, 84));
        file.activeConfig();
    }

    function test_activeConfigs_refuseADepositUnitWithNoBuildOnAPublicTestnetAlone() public {
        SettingsFileHarness file = _withFixture("other-unit");
        // STUB: a local chain's judge takes no proof of SP1's, so any unit does there.
        assertEq(file.activeStage2Config().depositUnit, 300_000);
        _onHoodi();
        bytes memory noBuild =
            abi.encodeWithSelector(HelperConfigStage2.HelperConfigStage2__NoProgramForUnit.selector, 300_000);
        vm.expectRevert(noBuild);
        file.activeStage2Config();
        vm.expectRevert(noBuild);
        file.activeTestnetRunConfig();
        vm.expectRevert(noBuild);
        file.activeTestnet4RunConfig();
    }

    function test_activeConfigs_refuseANameTheyDoNotKnow() public {
        SettingsFileHarness file = _withFixture("unknown-key");
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__UnknownSetting.selector, "committee.seat"));
        file.activeStage2Config();
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__UnknownSetting.selector, "committee.seat"));
        file.activeConfig();
        file = _withFixture("unknown-table");
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__UnknownSetting.selector, "comittee"));
        file.activeStage2Config();
    }

    function test_activeStage2Config_refusesANumberItsSettingCannotHold() public {
        SettingsFileHarness file = _withFixture("too-large");
        vm.expectRevert(
            abi.encodeWithSelector(
                HelperConfig.HelperConfig__SettingTooLarge.selector, "committee.seats", 65_541, type(uint16).max
            )
        );
        file.activeStage2Config();
    }
}
