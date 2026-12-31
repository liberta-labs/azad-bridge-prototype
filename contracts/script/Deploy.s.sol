// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Script, console} from "forge-std/Script.sol";
import {Ceremony} from "../src/Ceremony.sol";
import {Selection} from "../src/Selection.sol";
import {IOperatorRegister} from "../src/interfaces/IOperatorRegister.sol";
import {ISelection} from "../src/interfaces/ISelection.sol";
import {SignatureChecks} from "../src/SignatureChecks.sol";
import {StubEmitter} from "../src/StubEmitter.sol";
import {StubHeaderSource} from "../src/StubHeaderSource.sol";
import {StubWithdrawalSet} from "../src/StubWithdrawalSet.sol";
import {StubPortal} from "../src/StubPortal.sol";
import {ICeremony} from "../src/interfaces/ICeremony.sol";
import {HelperConfig} from "./HelperConfig.s.sol";

/// @title Deploy
/// @notice Deploys the whole prototype to the chain the script runs on: the selection and
///         ceremony contracts, and the stubs around them. Test chains only.
/// @dev Nothing here holds a key. The broadcaster comes from the command line: a named account
///      in Foundry's encrypted keystore on a public testnet.
///
///      The selection contract and the emitter are built with the ceremony contract's address,
///      and the ceremony contract is built with theirs. So the ceremony's address is worked out
///      from the deployer's nonce before it exists, and checked once it does.
///
///      The script does not start mining. `Ceremony.start` is a call anyone may send, and the
///      helper process sends it.
contract Deploy is Script {
    // -------------------- Errors --------------------
    error Deploy__CeremonyAddressMismatch(address predicted, address actual);

    // -------------------- Types --------------------

    struct Deployment {
        SignatureChecks checks;
        StubWithdrawalSet transactions;
        StubEmitter emitter;
        Selection selection;
        Ceremony ceremony;
        StubHeaderSource headers;
        StubPortal portal;
    }

    // -------------------- Constants --------------------
    /// @dev The ceremony contract is the fifth contract `deploy` creates.
    uint64 internal constant CEREMONY_POSITION = 4;

    // -------------------- Functions --------------------

    /// @notice Deploys with the settings for this chain and records the addresses under
    ///         `deployments/`, in a file named after the chain ID.
    function run() external returns (Deployment memory deployment) {
        HelperConfig.NetworkConfig memory config = new HelperConfig().activeConfig();

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        deployment = deploy(config, deployer);
        vm.stopBroadcast();

        _record(config, deployment);
    }

    /// @notice Deploys every contract.
    /// @param config The settings to deploy with
    /// @param creator The address the contracts are created from: the broadcaster in a script
    ///        run, and this contract when a test calls it directly
    function deploy(HelperConfig.NetworkConfig memory config, address creator)
        public
        returns (Deployment memory deployment)
    {
        address predicted = vm.computeCreateAddress(creator, vm.getNonce(creator) + CEREMONY_POSITION);

        deployment.checks = new SignatureChecks();
        deployment.transactions = new StubWithdrawalSet(
            config.depositUnit,
            config.ticket,
            config.dustLimit,
            config.operatorScripts,
            config.verifierKey,
            config.waitingBlocks
        );
        deployment.emitter = new StubEmitter(predicted);
        deployment.selection =
            new Selection(predicted, config.selection, ISelection.OperatorParams(IOperatorRegister(address(0)), 0, 0));
        deployment.ceremony = new Ceremony(
            ICeremony.Params({
                selection: deployment.selection,
                checks: deployment.checks,
                transactions: deployment.transactions,
                emitter: deployment.emitter,
                seats: config.seats,
                standbys: config.standbys,
                offchainTime: config.offchainTime,
                nonceTime: config.nonceTime,
                signatureTime: config.signatureTime,
                finishTime: config.finishTime,
                batchCap: config.batchCap,
                openGas: config.openGas,
                seatReward: config.seatReward,
                poolReward: config.poolReward,
                standbyReward: config.standbyReward,
                readyPool: config.readyPool,
                keptShareBps: config.keptShareBps,
                recordEpochs: config.recordEpochs,
                // A committee of this bridge version gives no word for a batch.
                wordFirst: false
            })
        );
        if (address(deployment.ceremony) != predicted) {
            revert Deploy__CeremonyAddressMismatch(predicted, address(deployment.ceremony));
        }
        deployment.headers = new StubHeaderSource(config.headerRelayer);
        deployment.portal = new StubPortal(
            deployment.ceremony,
            deployment.headers,
            config.minConfirmations,
            config.operatorAddresses,
            config.reservationTime
        );
    }

    // -------------------- Internal --------------------

    /// @dev Writes the addresses and the current block number, which is where the clients start
    ///      reading event logs from.
    function _record(HelperConfig.NetworkConfig memory config, Deployment memory deployment) internal {
        string memory key = "deployment";
        vm.serializeString(key, "network", config.name);
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeUint(key, "fromBlock", block.number);
        vm.serializeAddress(key, "selection", address(deployment.selection));
        vm.serializeAddress(key, "ceremony", address(deployment.ceremony));
        vm.serializeAddress(key, "signatureChecks", address(deployment.checks));
        vm.serializeAddress(key, "transactionSet", address(deployment.transactions));
        vm.serializeAddress(key, "emitter", address(deployment.emitter));
        vm.serializeAddress(key, "headerSource", address(deployment.headers));
        vm.serializeAddress(key, "portal", address(deployment.portal));
        string memory json = vm.serializeAddress(key, "token", address(deployment.portal.TOKEN()));

        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.createDir("deployments", true);
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);

        console.log("Deployed to", config.name);
        console.log("  Selection:      ", address(deployment.selection));
        console.log("  Ceremony:       ", address(deployment.ceremony));
        console.log("  StubPortal:     ", address(deployment.portal));
        console.log("  StubHeaderSource:", address(deployment.headers));
        console.log("  Test token:     ", address(deployment.portal.TOKEN()));
        console.log("Recorded in", path);
    }
}
