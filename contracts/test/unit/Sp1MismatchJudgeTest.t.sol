// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Sp1MismatchJudge} from "../../src/Sp1MismatchJudge.sol";
import {IMismatchJudge} from "../../src/interfaces/IMismatchJudge.sol";
import {IOperatorKeys} from "../../src/interfaces/IOperatorKeys.sol";
import {ISp1Verifier} from "../../src/interfaces/ISp1Verifier.sol";
import {StandInSp1Verifier} from "../utils/StandInSp1Verifier.sol";

/// @dev A list of operators' keys the test writes.
contract KeyList is IOperatorKeys {
    mapping(address operator => bytes32) public keyOf;

    function set(address operator, bytes32 key) external {
        keyOf[operator] = key;
    }
}

/// @dev The judge is run against a stand-in for SP1's verifier, which takes exactly the proofs the
///      test names. So these tests show which public values the judge asks the verifier about, and
///      not that a real proof checks. The statement and the results are the ones the Rust tests of
///      the rebuild's public values use.
contract Sp1MismatchJudgeTest is Test {
    bytes32 internal constant PROGRAM_KEY = bytes32(uint256(0x9906));
    bytes32 internal constant CLAIM_KEY = 0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a;
    bytes32 internal constant ID = 0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d;
    bytes32 internal constant SEED = 0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e;
    bytes32 internal constant OPERATOR_KEY = 0x3333333333333333333333333333333333333333333333333333333333333333;
    address internal constant OPERATOR = 0x4444444444444444444444444444444444444444;
    bytes internal constant SP1_PROOF = hex"4388a21c0102030405";

    StandInSp1Verifier internal verifier;
    KeyList internal keys;
    Sp1MismatchJudge internal judge;

    function setUp() public {
        verifier = new StandInSp1Verifier();
        keys = new KeyList();
        keys.set(OPERATOR, OPERATOR_KEY);
        judge = new Sp1MismatchJudge(verifier, PROGRAM_KEY, CLAIM_KEY, keys);
    }

    function _rebuilt() internal pure returns (IMismatchJudge.Rebuilt memory r) {
        r.tables = 0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1;
        r.commitments = 0xa2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2;
        r.proofInputs = [
            bytes32(0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1),
            bytes32(0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2),
            bytes32(0xb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3)
        ];
        r.cancel = 0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1;
    }

    /// @dev The eleven words, written out one by one. The operator's address takes the low 20
    ///      bytes of its word.
    function _publicValues(IMismatchJudge.Rebuilt memory r) internal pure returns (bytes memory) {
        return bytes.concat(
            abi.encodePacked(CLAIM_KEY, ID, SEED, OPERATOR_KEY, bytes12(0), OPERATOR, r.tables, r.commitments),
            abi.encodePacked(r.proofInputs[0], r.proofInputs[1], r.proofInputs[2], r.cancel)
        );
    }

    function _proof(IMismatchJudge.Rebuilt memory r) internal pure returns (bytes memory) {
        return abi.encode(r, SP1_PROOF);
    }

    /// @dev Deploys from a call of its own, which a deployment that fails ends in the test's place
    ///      (contracts/README.md, toolchain).
    function build(ISp1Verifier sp1, bytes32 programKey, bytes32 claimKey, IOperatorKeys operators) external {
        new Sp1MismatchJudge(sp1, programKey, claimKey, operators);
    }

    function test_constructor_revertsOnBadSettings() public {
        vm.expectRevert(Sp1MismatchJudge.Sp1MismatchJudge__BadSettings.selector);
        this.build(ISp1Verifier(address(0)), PROGRAM_KEY, CLAIM_KEY, keys);
        vm.expectRevert(Sp1MismatchJudge.Sp1MismatchJudge__BadSettings.selector);
        this.build(verifier, bytes32(0), CLAIM_KEY, keys);
        vm.expectRevert(Sp1MismatchJudge.Sp1MismatchJudge__BadSettings.selector);
        this.build(verifier, PROGRAM_KEY, bytes32(0), keys);
        vm.expectRevert(Sp1MismatchJudge.Sp1MismatchJudge__BadSettings.selector);
        this.build(verifier, PROGRAM_KEY, CLAIM_KEY, IOperatorKeys(address(0)));
    }

    function test_constructor_keepsItsSettings() public view {
        assertEq(address(judge.VERIFIER()), address(verifier));
        assertEq(judge.PROGRAM_KEY(), PROGRAM_KEY);
        assertEq(judge.CLAIM_KEY(), CLAIM_KEY);
        assertEq(address(judge.KEYS()), address(keys));
    }

    function test_rebuilt_asksTheVerifierAboutTheElevenWordsTheProgramCommits() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        bytes memory publicValues = _publicValues(r);
        assertEq(publicValues.length, 11 * 32);
        // The hash of the same eleven words as the rebuild program's own code lays them out.
        assertEq(sha256(publicValues), 0x7322f0b61a92700ebbb1a5b923377cb9392974ea93f57f01e2902d5a0d39680d);

        verifier.show(PROGRAM_KEY, publicValues, SP1_PROOF);
        IMismatchJudge.Rebuilt memory shown = judge.rebuilt(ID, OPERATOR, SEED, _proof(r));
        assertEq(abi.encode(shown), abi.encode(r));
    }

    function test_rebuilt_revertsWhenTheProofIsOfAnotherRebuild() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        verifier.show(PROGRAM_KEY, _publicValues(r), SP1_PROOF);
        bytes memory proof = _proof(r);

        // Another circuit, another seed.
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(bytes32(uint256(ID) ^ 1), OPERATOR, SEED, proof);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, bytes32(uint256(SEED) ^ 1), proof);

        // Another operator's key in the reveal scripts, with the same address.
        keys.set(OPERATOR, bytes32(uint256(OPERATOR_KEY) ^ 1));
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, proof);
        keys.set(OPERATOR, OPERATOR_KEY);

        // Another address with the same key: its blobs are published under another namespace.
        address other = makeAddr("other operator");
        keys.set(other, OPERATOR_KEY);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, other, SEED, proof);
    }

    function test_rebuilt_revertsWhenTheChallengerStatesOtherResults() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        verifier.show(PROGRAM_KEY, _publicValues(r), SP1_PROOF);

        IMismatchJudge.Rebuilt memory other = _rebuilt();
        other.tables = bytes32(uint256(other.tables) ^ 1);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(other));

        other = _rebuilt();
        other.commitments = bytes32(uint256(other.commitments) ^ 1);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(other));

        other = _rebuilt();
        other.proofInputs[2] = bytes32(uint256(other.proofInputs[2]) ^ 1);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(other));

        other = _rebuilt();
        other.cancel = bytes32(uint256(other.cancel) ^ 1);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(other));
    }

    function test_rebuilt_revertsOnAProofOfAnotherProgramOrForAnotherClaimProgram() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        bytes memory publicValues = _publicValues(r);
        // The same public values, proven of another program.
        verifier.show(bytes32(uint256(PROGRAM_KEY) ^ 1), publicValues, SP1_PROOF);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(r));

        // A rebuild of a circuit built for another claim program names that program's key first.
        publicValues[31] ^= 0x01;
        verifier.show(PROGRAM_KEY, publicValues, SP1_PROOF);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, _proof(r));
    }

    function test_rebuilt_revertsOnAnotherSp1Proof() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        verifier.show(PROGRAM_KEY, _publicValues(r), SP1_PROOF);
        vm.expectRevert(StandInSp1Verifier.StandInSp1Verifier__NotShown.selector);
        judge.rebuilt(ID, OPERATOR, SEED, abi.encode(r, bytes.concat(SP1_PROOF, hex"00")));
    }

    function test_rebuilt_revertsForAnAddressWithNoKey() public {
        IMismatchJudge.Rebuilt memory r = _rebuilt();
        verifier.show(PROGRAM_KEY, _publicValues(r), SP1_PROOF);
        address stranger = makeAddr("stranger");
        vm.expectRevert(abi.encodeWithSelector(Sp1MismatchJudge.Sp1MismatchJudge__NoKey.selector, stranger));
        judge.rebuilt(ID, stranger, SEED, _proof(r));
    }

    function test_rebuilt_revertsOnBytesThatAreNotAProof() public {
        vm.expectRevert();
        judge.rebuilt(ID, OPERATOR, SEED, "");
        vm.expectRevert();
        judge.rebuilt(ID, OPERATOR, SEED, hex"0123456789");
    }
}
