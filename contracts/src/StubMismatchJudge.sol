// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IMismatchJudge} from "./interfaces/IMismatchJudge.sol";

/// @title StubMismatchJudge
/// @notice STUB. Stands in for the proof of a circuit's rebuild (SPEC.md section 12, build order
///         step 4). One trusted key, the relayer, vouches for what each rebuild gives, so this must
///         never be used where a bond has value: a relayer that vouches for false values can take
///         an honest operator's bond.
/// @dev `Sp1MismatchJudge` is the judge the design calls for: it checks the prover's proofs of the
///      rebuild, behind the same interface (SPEC.md section 12, build order step 5).
contract StubMismatchJudge is IMismatchJudge {
    // -------------------- Errors --------------------
    error StubMismatchJudge__NotRelayer(address caller);
    error StubMismatchJudge__NotVouchedFor(bytes32 id, bytes32 seed);

    // -------------------- Events --------------------
    event RebuildVouched(bytes32 indexed id, bytes32 seed);

    // -------------------- Immutables --------------------
    /// @notice The only address allowed to vouch for rebuilds.
    address public immutable RELAYER;

    // -------------------- State --------------------
    mapping(bytes32 key => Rebuilt) internal _rebuilt;
    mapping(bytes32 key => bool) internal _vouched;

    // -------------------- Constructor --------------------
    /// @param relayer The address allowed to vouch for rebuilds
    constructor(address relayer) {
        RELAYER = relayer;
    }

    // -------------------- Functions --------------------

    /// @notice Vouches that the copy with circuit ID `id`, built from `seed`, holds `values`.
    /// @param id The copy's circuit ID
    /// @param seed The copy's seed
    /// @param values What the rebuild gives
    function vouch(bytes32 id, bytes32 seed, Rebuilt calldata values) external {
        if (msg.sender != RELAYER) revert StubMismatchJudge__NotRelayer(msg.sender);
        bytes32 key = keccak256(abi.encode(id, seed));
        _rebuilt[key] = values;
        _vouched[key] = true;
        emit RebuildVouched(id, seed);
    }

    /// @inheritdoc IMismatchJudge
    /// @dev Neither the operator nor the proof is read: the relayer's word stands in for both.
    function rebuilt(bytes32 id, address, bytes32 seed, bytes calldata) external view returns (Rebuilt memory) {
        bytes32 key = keccak256(abi.encode(id, seed));
        if (!_vouched[key]) revert StubMismatchJudge__NotVouchedFor(id, seed);
        return _rebuilt[key];
    }
}
