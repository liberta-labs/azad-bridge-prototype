// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {Verifier} from "sp1-verifier/v6.1.0/Groth16Verifier.sol";
import {SP1Verifier} from "sp1-verifier/v6.1.0/SP1VerifierGroth16.sol";
import {Sp1MismatchJudge} from "../../src/Sp1MismatchJudge.sol";
import {IMismatchJudge} from "../../src/interfaces/IMismatchJudge.sol";
import {IOperatorKeys} from "../../src/interfaces/IOperatorKeys.sol";
import {ISp1Verifier} from "../../src/interfaces/ISp1Verifier.sol";

/// @dev A list of operators' keys the test writes.
contract KeyList is IOperatorKeys {
    mapping(address operator => bytes32) public keyOf;

    function set(address operator, bytes32 key) external {
        keyOf[operator] = key;
    }
}

/// @dev Runs the mismatch judge against SP1's own verifier contract and a proof SP1's prover made
///      of the rebuild program. The fixture is a file as the prover's script writes one: the key of
///      the program that ran, the public values it committed, and the proof. The judge is deployed
///      with the fixture's program key, so the fixture stays usable when the program changes.
contract Sp1JudgesTest is Test {
    /// @dev The eleven words the rebuild program commits, in their order.
    struct RebuildWords {
        bytes32 claimKey;
        bytes32 id;
        bytes32 seed;
        bytes32 operatorKey;
        address operator;
        bytes32 tables;
        bytes32 commitments;
        bytes32[3] proofInputs;
        bytes32 cancel;
    }

    struct Fixture {
        bytes32 programKey;
        bytes publicValues;
        bytes sp1Proof;
    }

    ISp1Verifier internal verifier;
    KeyList internal keys;

    function setUp() public {
        verifier = ISp1Verifier(address(new SP1Verifier()));
        keys = new KeyList();
    }

    function _fixture(string memory name) internal view returns (Fixture memory f) {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(string.concat("test/fixtures/", name, ".json"));
        f.programKey = vm.parseJsonBytes32(json, ".vkey");
        f.publicValues = vm.parseJsonBytes(json, ".publicValues");
        f.sp1Proof = vm.parseJsonBytes(json, ".proof");
    }

    /// @dev A circuit is built for one Groth16 verifying key and one recursion root, which are the
    ///      ones SP1's verifier contract checks a proof against: the key by its SHA-256.
    function test_setUp_deploysTheVerifierOfTheKeyAndRootACircuitIsBuiltFor() public view {
        SP1Verifier sp1 = SP1Verifier(address(verifier));
        assertEq(sp1.VERIFIER_HASH(), 0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696);
        assertEq(sp1.VK_ROOT(), 0x002f850ee998974d6cc00e50cd0814b098c05bfade466d28573240d057f25352);
    }

    function _rebuild() internal returns (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) {
        f = _fixture("sp1-rebuild");
        assertEq(f.publicValues.length, 11 * 32);
        w = abi.decode(f.publicValues, (RebuildWords));
        keys.set(w.operator, w.operatorKey);
        judge = new Sp1MismatchJudge(verifier, f.programKey, w.claimKey, keys);
    }

    function _rebuilt(RebuildWords memory w) internal pure returns (IMismatchJudge.Rebuilt memory r) {
        r.tables = w.tables;
        r.commitments = w.commitments;
        r.proofInputs = w.proofInputs;
        r.cancel = w.cancel;
    }

    /// @dev The statement the fixture was made for, as `rust/circuit-check/fixtures/README.md`
    ///      gives it.
    function test_fixture_isOfTheStatementItsReadmeNames() public {
        (, RebuildWords memory w,) = _rebuild();
        assertEq(w.id, bytes32(0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d));
        assertEq(w.seed, bytes32(0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e));
        assertEq(w.operatorKey, bytes32(0x3333333333333333333333333333333333333333333333333333333333333333));
        assertEq(w.operator, 0x4444444444444444444444444444444444444444);
    }

    function test_rebuilt_takesSp1sProofOfTheRebuildProgram() public {
        (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) = _rebuild();
        IMismatchJudge.Rebuilt memory r = _rebuilt(w);
        IMismatchJudge.Rebuilt memory shown = judge.rebuilt(w.id, w.operator, w.seed, abi.encode(r, f.sp1Proof));
        assertEq(abi.encode(shown), abi.encode(r));
    }

    function test_rebuilt_revertsWhenSp1sProofIsOfAnotherRebuild() public {
        (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) = _rebuild();
        bytes memory proof = abi.encode(_rebuilt(w), f.sp1Proof);

        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(bytes32(uint256(w.id) ^ 1), w.operator, w.seed, proof);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, bytes32(uint256(w.seed) ^ 1), proof);

        // Another operator's key in the reveal scripts.
        address other = makeAddr("other operator");
        keys.set(other, bytes32(uint256(w.operatorKey) ^ 1));
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, other, w.seed, proof);

        // The same key under another address, whose blobs go under another namespace.
        keys.set(other, w.operatorKey);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, other, w.seed, proof);
    }

    function test_rebuilt_revertsWhenTheChallengerStatesOtherResultsThanSp1sProofShows() public {
        (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) = _rebuild();

        IMismatchJudge.Rebuilt memory other = _rebuilt(w);
        other.tables = bytes32(uint256(other.tables) ^ 1);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(other, f.sp1Proof));

        other = _rebuilt(w);
        other.commitments = bytes32(uint256(other.commitments) ^ 1);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(other, f.sp1Proof));

        other = _rebuilt(w);
        other.proofInputs[1] = bytes32(uint256(other.proofInputs[1]) ^ 1);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(other, f.sp1Proof));

        other = _rebuilt(w);
        other.cancel = bytes32(uint256(other.cancel) ^ 1);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(other, f.sp1Proof));
    }

    function test_rebuilt_revertsOnSp1sProofUnderAnotherProgramOrClaimProgram() public {
        (Fixture memory f, RebuildWords memory w,) = _rebuild();
        bytes memory proof = abi.encode(_rebuilt(w), f.sp1Proof);

        // The proof is of the rebuild program: the claim program's key names another program.
        Sp1MismatchJudge judge = new Sp1MismatchJudge(verifier, w.claimKey, w.claimKey, keys);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, proof);

        // And of a circuit built for one claim program.
        judge = new Sp1MismatchJudge(verifier, f.programKey, bytes32(uint256(w.claimKey) ^ 1), keys);
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, proof);
    }

    function test_rebuilt_revertsOnAChangedSp1Proof() public {
        (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) = _rebuild();
        // A bit of the proof's last word.
        bytes memory changed = bytes.concat(f.sp1Proof);
        changed[changed.length - 1] ^= 0x01;
        vm.expectRevert(Verifier.ProofInvalid.selector);
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(_rebuilt(w), changed));
    }

    function test_rebuilt_revertsOnAProofThatNamesAnotherVerifyingKey() public {
        (Fixture memory f, RebuildWords memory w, Sp1MismatchJudge judge) = _rebuild();
        // A proof starts with four bytes of the hash of the Groth16 verifying key it was made with.
        bytes memory other = bytes.concat(f.sp1Proof);
        other[0] ^= 0x01;
        // The casts keep a proof's first four bytes, the ones the verifier compares.
        // forge-lint: disable-next-line(unsafe-typecast)
        (bytes4 named, bytes4 own) = (bytes4(other), bytes4(f.sp1Proof));
        vm.expectRevert(abi.encodeWithSelector(SP1Verifier.WrongVerifierSelector.selector, named, own));
        judge.rebuilt(w.id, w.operator, w.seed, abi.encode(_rebuilt(w), other));
    }
}
