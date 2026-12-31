// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Script, console} from "forge-std/Script.sol";
import {AztecGate} from "../src/AztecGate.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SP1Verifier} from "sp1-verifier/v6.1.0/SP1VerifierGroth16.sol";
import {Ceremony} from "../src/Ceremony.sol";
import {ChallengePortal} from "../src/ChallengePortal.sol";
import {ChallengeSet} from "../src/ChallengeSet.sol";
import {CircuitCheck} from "../src/CircuitCheck.sol";
import {Reserve} from "../src/Reserve.sol";
import {Selection} from "../src/Selection.sol";
import {ISelection} from "../src/interfaces/ISelection.sol";
import {SignatureChecks} from "../src/SignatureChecks.sol";
import {Sp1MismatchJudge} from "../src/Sp1MismatchJudge.sol";
import {StubBlobstream} from "../src/StubBlobstream.sol";
import {StubBridgedToken} from "../src/StubBridgedToken.sol";
import {StubEmitter} from "../src/StubEmitter.sol";
import {StubHeaderSource} from "../src/StubHeaderSource.sol";
import {StubMismatchJudge} from "../src/StubMismatchJudge.sol";
import {WithdrawalDesk} from "../src/WithdrawalDesk.sol";
import {ICeremony} from "../src/interfaces/ICeremony.sol";
import {IMismatchJudge} from "../src/interfaces/IMismatchJudge.sol";
import {IOperatorKeys} from "../src/interfaces/IOperatorKeys.sol";
import {IOperatorRegister} from "../src/interfaces/IOperatorRegister.sol";
import {ISp1Verifier} from "../src/interfaces/ISp1Verifier.sol";
import {HelperConfigStage2} from "./HelperConfigStage2.s.sol";

/// @title DeployStage2
/// @notice Deploys stage 2 to the chain the script runs on: the selection and ceremony contracts,
///         the stage 2 transaction set, circuit check, portal and withdrawal desk, the gate to zBTC
///         on Aztec where the settings name a rollup, and the stubs around them. Test chains only.
/// @dev Nothing here holds a key. The broadcaster comes from the command line: a named account
///      in Foundry's encrypted keystore on a public testnet.
///
///      No contract has a function that sets another contract's address (SPEC.md section 8,
///      settled), and several are built with the address of one that does not exist yet:
///      - the emitter, the selection contract and the transaction set name the ceremony, which is
///        built with all three;
///      - the selection contract names the transaction set as the register of operators, and the
///        transaction set is built with the selection contract;
///      - the transaction set names the portal as its epoch bond, and the portal finds the
///        transaction set through the ceremony;
///      - the portal names the withdrawal desk, which is built with the portal;
///      - the portal and the desk name the gate to Aztec, which is built with both. zBTC on Aztec
///        names the gate too, and is deployed before this script runs, with the address
///        `gateAddress` gives;
///      - the circuit check holds its bonds in the token and sends forfeits to the reserve, and
///        the portal deploys both;
///      - the mismatch judge that checks SP1's proofs reads each operator's Bitcoin key from the
///        transaction set, which is built with the circuit check, which is built with the judge.
///        The circuit check hands the transaction set every commit that clears.
///      So those addresses are worked out in advance, from the deployer's count of transactions
///      and then the portal's, and each is checked once its contract exists.
///
///      The header source and the light client of Celestia's data roots are STUB stand-ins on
///      every chain, Hoodi included (SPEC.md section 2.7). Where the settings ask for it, the
///      mismatch judge is the one that checks SP1's proofs, with a copy of SP1's verifier from
///      `lib/sp1-verifier` that the script creates first; neither has an owner (SPEC.md section
///      12, stage 2 build order step 7). Elsewhere the judge is the STUB stand-in.
///
///      The script does not start mining. `Ceremony.start` is a call anyone may send.
contract DeployStage2 is Script {
    // -------------------- Errors --------------------
    error DeployStage2__AddressMismatch(string name, address predicted, address actual);
    /// @notice The gate would land elsewhere than the address zBTC was deployed with: the deployer has
    ///         sent a transaction since `gateAddress` was read.
    error DeployStage2__GateMoved(address expected, address predicted);

    // -------------------- Types --------------------

    /// @notice The deployed contracts. `deploy` creates SP1's verifier where the settings ask for
    ///         SP1's judge, and zero stands in its place elsewhere. It then creates the next eleven
    ///         in this order, and the gate after them where the settings name an Aztec rollup, zero
    ///         standing in its place elsewhere. The portal creates the token and the reserve.
    struct Deployment {
        SP1Verifier sp1Verifier;
        SignatureChecks checks;
        StubEmitter emitter;
        Selection selection;
        StubHeaderSource headers;
        IMismatchJudge mismatchJudge;
        StubBlobstream lightClient;
        CircuitCheck circuitCheck;
        ChallengeSet challengeSet;
        Ceremony ceremony;
        ChallengePortal portal;
        WithdrawalDesk desk;
        AztecGate gate;
        StubBridgedToken token;
        Reserve reserve;
    }

    /// @notice The addresses of the contracts that others are built with before they exist.
    struct Predicted {
        address challengeSet;
        address ceremony;
        address portal;
        address desk;
        address gate;
        address token;
        address reserve;
    }

    // -------------------- Constants --------------------
    /// @dev Where the transaction set, the ceremony, the portal, the desk and the gate come among
    ///      the contracts `deploy` creates after SP1's verifier, counting from zero.
    uint64 internal constant CHALLENGE_SET_POSITION = 7;
    uint64 internal constant CEREMONY_POSITION = 8;
    uint64 internal constant PORTAL_POSITION = 9;
    uint64 internal constant DESK_POSITION = 10;
    uint64 internal constant GATE_POSITION = 11;
    /// @dev The portal's constructor creates the token, then the reserve. A contract's count of
    ///      transactions starts at one (EIP-161).
    uint64 internal constant TOKEN_NONCE = 1;
    uint64 internal constant RESERVE_NONCE = 2;

    // -------------------- Functions --------------------

    /// @notice Deploys with the settings for this chain and records the addresses under
    ///         `deployments/`, in a file named after the chain ID followed by `-stage2`.
    /// @return deployment The deployed contracts
    function run() external returns (Deployment memory deployment) {
        deployment = _deployAndRecord(new HelperConfigStage2().activeStage2Config(), "-stage2");
    }

    /// @notice Deploys with the settings of stage 2's testnet run, which Hoodi and Sepolia have,
    ///         and records the addresses the way `run` does.
    /// @return deployment The deployed contracts
    function runForTestnetRun() external returns (Deployment memory deployment) {
        deployment = _deployAndRecord(new HelperConfigStage2().activeTestnetRunConfig(), "-stage2");
    }

    /// @notice Deploys with the settings of a run on testnet4, whose judge takes the key of the
    ///         reduced proof program's build for the deposit unit, and records the addresses in a file
    ///         named after the chain ID followed by `-stage2-testnet4`, beside the testnet run's
    ///         record.
    /// @return deployment The deployed contracts
    function runForTestnet4Run() external returns (Deployment memory deployment) {
        deployment = _deployAndRecord(new HelperConfigStage2().activeTestnet4RunConfig(), "-stage2-testnet4");
    }

    /// @notice The address the gate to Aztec will have when `run` or `runForTestnetRun` deploys
    ///         from `deployer`, before `deployer` sends anything else: the L1 address zBTC is
    ///         deployed with on Aztec.
    /// @param deployer The broadcaster the deploy will run from
    /// @return gate The gate's address
    function gateAddress(address deployer) external returns (address gate) {
        uint256 first = vm.getNonce(deployer) + (new HelperConfigStage2().activeStage2Config().sp1Judge ? 1 : 0);
        gate = vm.computeCreateAddress(deployer, first + GATE_POSITION);
        console.log("Gate to Aztec:", gate);
    }

    /// @notice Deploys every contract.
    /// @param config The settings to deploy with
    /// @param creator The address the contracts are created from: the broadcaster in a script
    ///        run, and this contract when a test calls it directly
    /// @return deployment The deployed contracts
    function deploy(HelperConfigStage2.Stage2Config memory config, address creator)
        public
        returns (Deployment memory deployment)
    {
        // SP1's verifier comes before the addresses are worked out, so the positions they are
        // worked out from hold with either judge.
        if (config.sp1Judge) deployment.sp1Verifier = new SP1Verifier();
        Predicted memory predicted = _predict(creator, address(config.aztecRollup) != address(0));
        if (config.expectedGate != address(0) && config.expectedGate != predicted.gate) {
            revert DeployStage2__GateMoved(config.expectedGate, predicted.gate);
        }

        deployment.checks = new SignatureChecks();
        deployment.emitter = new StubEmitter(predicted.ceremony);
        // The transaction set is the register a miner must be in to take an operator place. It does
        // not exist yet.
        deployment.selection = new Selection(
            predicted.ceremony,
            config.selection,
            ISelection.OperatorParams({
                register: IOperatorRegister(predicted.challengeSet),
                places: config.operatorPlaces,
                initialDifficulty: config.operatorDifficulty
            })
        );
        deployment.headers = new StubHeaderSource(config.relayer);
        deployment.mismatchJudge = _mismatchJudge(config, deployment.sp1Verifier, predicted);
        deployment.lightClient = new StubBlobstream(config.celestiaRelayer);
        deployment.circuitCheck = new CircuitCheck(_circuitCheckSettings(config, deployment, predicted));
        deployment.challengeSet = new ChallengeSet(_challengeSetSettings(config, deployment, predicted));
        _checkPredicted("challengeSet", predicted.challengeSet, address(deployment.challengeSet));
        deployment.ceremony = new Ceremony(_ceremonyParams(config, deployment));
        _checkPredicted("ceremony", predicted.ceremony, address(deployment.ceremony));
        deployment.portal = new ChallengePortal(_portalSettings(config, deployment, predicted));
        _checkPredicted("portal", predicted.portal, address(deployment.portal));
        deployment.token = deployment.portal.TOKEN();
        _checkPredicted("token", predicted.token, address(deployment.token));
        deployment.reserve = deployment.portal.RESERVE();
        _checkPredicted("reserve", predicted.reserve, address(deployment.reserve));
        deployment.desk = new WithdrawalDesk(_deskSettings(config, deployment, predicted));
        _checkPredicted("desk", predicted.desk, address(deployment.desk));
        if (predicted.gate != address(0)) {
            deployment.gate = new AztecGate(
                AztecGate.Settings({
                    rollup: config.aztecRollup,
                    zbtc: config.zbtc,
                    portal: address(deployment.portal),
                    desk: address(deployment.desk)
                })
            );
            _checkPredicted("gate", predicted.gate, address(deployment.gate));
        }
    }

    // -------------------- Internal --------------------

    /// @dev Deploys from the broadcaster and records the addresses.
    function _deployAndRecord(HelperConfigStage2.Stage2Config memory config, string memory recordName)
        internal
        returns (Deployment memory deployment)
    {
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        deployment = deploy(config, deployer);
        vm.stopBroadcast();

        _record(config, deployment, recordName);
    }

    /// @dev The addresses the transaction set, the ceremony, the portal, the desk and, `withGate`,
    ///      the gate will have when `deploy` creates them from `creator`, and those of the token
    ///      and the reserve the portal creates.
    function _predict(address creator, bool withGate) internal view returns (Predicted memory predicted) {
        uint256 nonce = vm.getNonce(creator);
        predicted.challengeSet = vm.computeCreateAddress(creator, nonce + CHALLENGE_SET_POSITION);
        predicted.ceremony = vm.computeCreateAddress(creator, nonce + CEREMONY_POSITION);
        predicted.portal = vm.computeCreateAddress(creator, nonce + PORTAL_POSITION);
        predicted.desk = vm.computeCreateAddress(creator, nonce + DESK_POSITION);
        if (withGate) predicted.gate = vm.computeCreateAddress(creator, nonce + GATE_POSITION);
        predicted.token = vm.computeCreateAddress(predicted.portal, TOKEN_NONCE);
        predicted.reserve = vm.computeCreateAddress(predicted.portal, RESERVE_NONCE);
    }

    function _checkPredicted(string memory name, address predicted, address actual) internal pure {
        if (actual != predicted) revert DeployStage2__AddressMismatch(name, predicted, actual);
    }

    /// @dev The judge of a circuit's rebuild: the one that checks SP1's proofs with `verifier` where
    ///      the settings ask for it, and the STUB stand-in elsewhere. The first reads operators'
    ///      keys from the transaction set, which does not exist yet.
    function _mismatchJudge(
        HelperConfigStage2.Stage2Config memory config,
        SP1Verifier verifier,
        Predicted memory predicted
    ) internal returns (IMismatchJudge) {
        if (!config.sp1Judge) return new StubMismatchJudge(config.relayer);
        return new Sp1MismatchJudge(
            ISp1Verifier(address(verifier)),
            config.rebuildProgramKey,
            config.claimProgramKey,
            IOperatorKeys(predicted.challengeSet)
        );
    }

    /// @dev The circuit check holds its bonds in the token the portal will deploy, sends what it
    ///      forfeits to the portal's reserve, and reads operators' keys from the transaction set,
    ///      which it hands the commits that clear. None of them exists yet.
    function _circuitCheckSettings(
        HelperConfigStage2.Stage2Config memory config,
        Deployment memory deployment,
        Predicted memory predicted
    ) internal pure returns (CircuitCheck.Settings memory s) {
        s.bondToken = IERC20(predicted.token);
        s.circuitBond = config.circuitBond;
        s.maxInFlight = config.maxInFlight;
        s.copiesPerKept = config.copiesPerKept;
        s.drawDelay = config.drawDelay;
        s.seedWindow = config.seedWindow;
        s.disputeWindow = config.disputeWindow;
        s.register = IOperatorRegister(predicted.challengeSet);
        s.reserve = predicted.reserve;
        s.judge = deployment.mismatchJudge;
        s.lightClient = deployment.lightClient;
        s.tablesBytes = config.tablesBytes;
    }

    /// @dev The transaction set opens batches for the ceremony alone, and is told of the epoch bond's
    ///      shares by the portal. Neither exists yet. It draws from the selection contract's
    ///      operator credit.
    function _challengeSetSettings(
        HelperConfigStage2.Stage2Config memory config,
        Deployment memory deployment,
        Predicted memory predicted
    ) internal pure returns (ChallengeSet.Settings memory s) {
        s.ceremony = predicted.ceremony;
        s.selection = deployment.selection;
        s.stock = deployment.circuitCheck;
        s.bond = predicted.portal;
        s.depositUnit = config.depositUnit;
        s.coinValue = config.coinValue;
        s.dustLimit = config.dustLimit;
        s.challengeBurn = config.challengeBurn;
        s.firstWaitBlocks = config.firstWaitBlocks;
        s.secondWaitBlocks = config.secondWaitBlocks;
        s.proofDeadlineBlocks = config.proofDeadlineBlocks;
        s.circuitLifetime = config.circuitLifetime;
        s.operatorsPerRequest = config.operatorsPerRequest;
        s.privateToken = address(config.aztecRollup) != address(0);
    }

    function _ceremonyParams(HelperConfigStage2.Stage2Config memory config, Deployment memory deployment)
        internal
        pure
        returns (ICeremony.Params memory p)
    {
        p.selection = deployment.selection;
        p.checks = deployment.checks;
        p.transactions = deployment.challengeSet;
        p.emitter = deployment.emitter;
        p.seats = config.seats;
        p.standbys = config.standbys;
        p.offchainTime = config.offchainTime;
        p.nonceTime = config.nonceTime;
        p.signatureTime = config.signatureTime;
        p.finishTime = config.finishTime;
        p.batchCap = config.batchCap;
        p.openGas = config.openGas;
        p.seatReward = config.seatReward;
        p.poolReward = config.poolReward;
        p.standbyReward = config.standbyReward;
        p.readyPool = config.readyPool;
        p.keptShareBps = config.keptShareBps;
        p.recordEpochs = config.recordEpochs;
        // A committee of this bridge version gives its word for a batch, so a batch's signatures wait for it.
        p.wordFirst = true;
    }

    /// @dev The portal names the desk and the gate, which do not exist yet.
    function _portalSettings(
        HelperConfigStage2.Stage2Config memory config,
        Deployment memory deployment,
        Predicted memory predicted
    ) internal pure returns (ChallengePortal.Settings memory s) {
        s.ceremony = deployment.ceremony;
        s.headers = deployment.headers;
        s.desk = predicted.desk;
        s.minConfirmations = config.minConfirmations;
        s.failureConfirmations = config.failureConfirmations;
        s.mintWindow = config.mintWindow;
        s.checkWindow = config.checkWindow;
        s.share = config.share;
        s.firstBonds = config.firstBonds;
        s.aztec = AztecGate(predicted.gate);
    }

    /// @dev The desk names the gate, which does not exist yet.
    function _deskSettings(
        HelperConfigStage2.Stage2Config memory config,
        Deployment memory deployment,
        Predicted memory predicted
    ) internal pure returns (WithdrawalDesk.Settings memory s) {
        s.portal = deployment.portal;
        s.reservationBond = config.reservationBond;
        s.staleTipTime = config.staleTipTime;
        s.reservationBlocks = config.reservationBlocks;
        s.graceBlocks = config.graceBlocks;
        s.minReservationTime = config.minReservationTime;
        s.paymentConfirmations = config.paymentConfirmations;
        s.aztec = AztecGate(predicted.gate);
    }

    /// @dev Writes the addresses and the current block number, which is where the clients start
    ///      reading event logs from.
    function _record(
        HelperConfigStage2.Stage2Config memory config,
        Deployment memory deployment,
        string memory recordName
    ) internal {
        string memory key = "deployment";
        vm.serializeString(key, "network", config.name);
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeUint(key, "fromBlock", block.number);
        vm.serializeAddress(key, "sp1Verifier", address(deployment.sp1Verifier));
        vm.serializeAddress(key, "checks", address(deployment.checks));
        vm.serializeAddress(key, "emitter", address(deployment.emitter));
        vm.serializeAddress(key, "selection", address(deployment.selection));
        vm.serializeAddress(key, "headers", address(deployment.headers));
        vm.serializeAddress(key, "mismatchJudge", address(deployment.mismatchJudge));
        vm.serializeAddress(key, "lightClient", address(deployment.lightClient));
        vm.serializeAddress(key, "circuitCheck", address(deployment.circuitCheck));
        vm.serializeAddress(key, "challengeSet", address(deployment.challengeSet));
        vm.serializeAddress(key, "ceremony", address(deployment.ceremony));
        vm.serializeAddress(key, "portal", address(deployment.portal));
        vm.serializeAddress(key, "desk", address(deployment.desk));
        vm.serializeAddress(key, "gate", address(deployment.gate));
        vm.serializeAddress(key, "token", address(deployment.token));
        string memory json = vm.serializeAddress(key, "reserve", address(deployment.reserve));

        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.createDir("deployments", true);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), recordName, ".json");
        vm.writeJson(json, path);

        console.log("Deployed stage 2 to", config.name);
        console.log("  Ceremony:       ", address(deployment.ceremony));
        console.log("  ChallengeSet:   ", address(deployment.challengeSet));
        console.log("  CircuitCheck:   ", address(deployment.circuitCheck));
        console.log("  Mismatch judge: ", address(deployment.mismatchJudge));
        if (address(deployment.sp1Verifier) != address(0)) {
            console.log("  SP1 verifier:   ", address(deployment.sp1Verifier));
        }
        console.log("  ChallengePortal:", address(deployment.portal));
        console.log("  WithdrawalDesk: ", address(deployment.desk));
        if (address(deployment.gate) != address(0)) {
            console.log("  AztecGate:      ", address(deployment.gate));
        }
        console.log("  Test token:     ", address(deployment.token));
        console.log("  Reserve:        ", address(deployment.reserve));
        console.log("Recorded in", path);
    }
}
