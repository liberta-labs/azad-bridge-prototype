// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {HelperConfig} from "../../script/HelperConfig.s.sol";

/// @dev Runs the deploy script's own deployment and checks the contracts are wired to each other.
contract DeployTest is Test {
    Deploy internal script;
    HelperConfig internal helper;

    address internal constant RELAYER = address(0x4E1A7);

    function setUp() public {
        script = new Deploy();
        helper = new HelperConfig();
    }

    function _deployed() internal returns (HelperConfig.NetworkConfig memory config, Deploy.Deployment memory d) {
        config = helper.anvilConfig();
        d = script.deploy(config, address(script));
    }

    function test_deploy_wiresTheContractsTogether() public {
        (HelperConfig.NetworkConfig memory config, Deploy.Deployment memory d) = _deployed();

        // The selection contract and the emitter were given the ceremony's address before it existed.
        assertEq(d.selection.CONTROLLER(), address(d.ceremony));
        assertEq(d.emitter.ACTIVITY(), address(d.ceremony));
        assertEq(address(d.ceremony.SELECTION()), address(d.selection));
        assertEq(address(d.ceremony.CHECKS()), address(d.checks));
        assertEq(address(d.ceremony.TRANSACTIONS()), address(d.transactions));
        assertEq(address(d.ceremony.EMITTER()), address(d.emitter));

        assertEq(address(d.portal.CEREMONY()), address(d.ceremony));
        assertEq(address(d.portal.TRANSACTIONS()), address(d.transactions));
        assertEq(address(d.portal.HEADERS()), address(d.headers));
        assertEq(d.portal.TOKEN().PORTAL(), address(d.portal));
        assertEq(d.headers.RELAYER(), config.headerRelayer);

        // The portal's operators are the transaction set's, in the same order.
        assertEq(d.portal.operatorCount(), d.transactions.operatorCount());
        for (uint256 i = 0; i < config.operatorAddresses.length; i++) {
            assertEq(d.portal.operatorAddress(i), config.operatorAddresses[i]);
            assertEq(d.transactions.operatorScript(i), config.operatorScripts[i]);
        }
    }

    function test_deploy_usesTheSettingsOfTheChain() public {
        (HelperConfig.NetworkConfig memory config, Deploy.Deployment memory d) = _deployed();
        assertEq(d.ceremony.SEATS(), config.seats);
        assertEq(d.ceremony.STANDBYS(), config.standbys);
        assertEq(d.ceremony.OFFCHAIN_TIME(), config.offchainTime);
        assertEq(d.ceremony.NONCE_TIME(), config.nonceTime);
        assertEq(d.ceremony.SIGNATURE_TIME(), config.signatureTime);
        assertEq(d.ceremony.FINISH_TIME(), config.finishTime);
        assertEq(d.ceremony.BATCH_CAP(), config.batchCap);
        // A committee of this bridge version gives no word for a batch.
        assertFalse(d.ceremony.WORD_FIRST());
        assertEq(d.selection.MIN_EPOCH_TIME(), config.selection.minEpochTime);
        assertEq(d.transactions.DEPOSIT_UNIT(), config.depositUnit);
        assertEq(d.transactions.TICKET(), config.ticket);
        assertEq(d.transactions.VERIFIER_KEY(), config.verifierKey);
        assertEq(d.transactions.WAITING_BLOCKS(), config.waitingBlocks);
        assertEq(d.transactions.signaturesPerRequest(), config.operatorScripts.length * 3);
        assertEq(d.portal.MIN_CONFIRMATIONS(), config.minConfirmations);
        assertEq(d.portal.DEPOSIT_UNIT(), config.depositUnit);
        assertEq(d.portal.RESERVATION_TIME(), config.reservationTime);
        // A local chain waits two regtest blocks and holds a reservation for two minutes.
        assertEq(config.waitingBlocks, 2);
        assertEq(config.reservationTime, 120);
    }

    function test_deploy_leavesMiningForSomeoneToStart() public {
        (, Deploy.Deployment memory d) = _deployed();
        assertFalse(d.ceremony.started());
        // Anyone can start it.
        vm.prank(address(0xA11CE));
        d.ceremony.start();
        assertEq(d.selection.miningEpoch(), 1);
    }

    function test_config_hoodiUsesTheDefaultTimesAndDepositUnit() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("HEADER_RELAYER", vm.toString(RELAYER));
        // A testnet run's operators come from its own seed phrase. The stand-ins take their place here.
        // forge-lint: disable-next-line(unsafe-cheatcode)
        vm.setEnv("OPERATORS_FILE", "script/config/stub-operators.json");
        vm.chainId(helper.HOODI_CHAIN_ID());
        HelperConfig.NetworkConfig memory config = helper.activeConfig();
        assertEq(config.name, "hoodi");
        assertEq(config.seats, 5);
        assertEq(config.standbys, 5);
        assertEq(config.readyPool, 2);
        assertEq(config.selection.minEpochTime, 600);
        assertEq(config.selection.signerPicks, 40);
        assertEq(config.selection.checkInWindow, 120);
        assertEq(config.offchainTime, 120);
        assertEq(config.nonceTime, 120);
        // The default time: ten of the chain's blocks.
        assertEq(config.signatureTime, 120);
        assertEq(config.finishTime, 600);
        assertEq(config.batchCap, 100);
        assertEq(config.depositUnit, 1_000_000);
        assertEq(config.minConfirmations, 1);
        assertEq(config.headerRelayer, RELAYER);
        assertEq(config.operatorScripts.length, 3);
        assertEq(config.operatorAddresses.length, 3);
        assertEq(config.ticket, 330);
        assertEq(config.waitingBlocks, 3);
        assertEq(config.reservationTime, 1 hours);
    }

    function test_config_refusesAChainThatIsNotATestChain() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(HelperConfig.HelperConfig__ChainNotSupported.selector, 1));
        helper.activeConfig();
    }
}
