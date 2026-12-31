// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ITransactionSet} from "./interfaces/ITransactionSet.sol";
import {Secp256k1Lib} from "./libraries/Secp256k1Lib.sol";

/// @title StubWithdrawalSet
/// @notice STUB withdrawal path. Describes, for each deposit request, what a committee signs for
///         each operator: a delayed payout of the deposit to that operator, and a cancel of that
///         operator's claim that the stub verifier must also sign. The stub verifier stands in for
///         the real fraud proof, so this must never be used where coins have value.
/// @dev The ceremony contract asks this contract what message a committee's signature must sign,
///      and this contract derives it from the request, its ID and the committee's output key
///      alone (SPEC.md section 5.3).
///
///      A request's data is `abi.encode(FundingInput[] inputs, bytes changeScript, uint64
///      depositFee, bool isPrivate)`, the shape stage 2's requests have, where `isPrivate` must
///      be false: this set mints no private token. Its deposit transaction spends those inputs and pays, in order: one deposit
///      unit to the committee's Taproot output, a data output carrying the request's claim value
///      and its ID, one ticket to each operator's script, then any change. Every funding input
///      must be SegWit, so signing the deposit does not change its transaction ID.
///
///      A request this contract accepts is queued, and a batch that fails goes whole to the next
///      epoch. So every request it accepts must be one the signers' transaction builder builds,
///      or the request fails every later epoch: the data is in its canonical encoding, every
///      Taproot key is a curve point, the change script is a standard output, and the amounts
///      stay within Bitcoin's money supply.
///
///      The claim value in the deposit transaction means two requests that name the same coins
///      under different claim values describe different transactions. In this bridge version the
///      claim value is the Ethereum address that receives the test token, as a 32-byte word.
///
///      The ID in the deposit transaction means no two requests describe the same transaction,
///      even when one copies the other's coins and claim value. Every later transaction spends
///      the deposit transaction or a claim that does, so no two requests share a message, which
///      the ceremony contract relies on (ITransactionSet), and a confirmed deposit belongs to
///      one request only.
///
///      For each operator, in operator order:
///      - its claim spends its ticket into a connector of the same value and an empty
///        pay-to-anchor output. The operator signs it, but its ID does not depend on the signature;
///      - its payout spends the deposit and that connector, after the waiting period, and pays
///        both to the operator, with an empty pay-to-anchor output;
///      - its cancel spends the connector into a pay-to-anchor output that keeps its value, and an
///        OP_RETURN output.
///      None of them pays a fee: whoever broadcasts one pays for it through the anchor.
///
///      The connector is a Taproot output with no key path. Its two script paths each name the
///      committee's output key: the payout path after the waiting period, and the cancel path
///      together with the stub verifier's key. Every signature the committee makes therefore
///      verifies against that one key.
///
///      The committee signs three messages per operator: the payout's deposit input, the payout's
///      connector input, and the cancel. Message `index` belongs to operator `index / 3`.
///
///      Working out the connector's output key takes one multiplication by the generator, which
///      the contract does not do itself. Anyone can show it the product once per committee key,
///      through `registerConnector`, and it checks the product before keeping the key.
contract StubWithdrawalSet is ITransactionSet {
    // -------------------- Errors --------------------
    error StubWithdrawalSet__InvalidParams();
    error StubWithdrawalSet__BadClaim(bytes32 claim);
    error StubWithdrawalSet__BadRequestId(uint256 id);
    error StubWithdrawalSet__BadInputCount(uint256 count);
    error StubWithdrawalSet__InputNotSegWit(uint256 index);
    error StubWithdrawalSet__InputsTooSmall(uint256 total, uint256 needed);
    error StubWithdrawalSet__ChangeBelowDust(uint256 change);
    error StubWithdrawalSet__BadChangeScript();
    error StubWithdrawalSet__NotCanonical();
    error StubWithdrawalSet__NoPrivateToken();
    error StubWithdrawalSet__AmountTooLarge(uint256 total);
    error StubWithdrawalSet__NoSuchOperator(uint256 index);
    error StubWithdrawalSet__ConnectorNotRegistered(bytes32 outputKeyX);
    error StubWithdrawalSet__BadHint();
    error StubWithdrawalSet__UnexpectedContext();

    // -------------------- Events --------------------
    event ConnectorRegistered(bytes32 indexed outputKeyX, bytes32 connectorKeyX);

    // -------------------- Types --------------------

    /// @param txid The transaction ID of the coin, in the byte order block explorers show
    /// @param vout The coin's output number in that transaction
    /// @param amount The coin's value in satoshis
    /// @param script The coin's output script
    struct FundingInput {
        bytes32 txid;
        uint32 vout;
        uint64 amount;
        bytes script;
    }

    // -------------------- Constants --------------------
    uint256 public constant MAX_INPUTS = 16;
    /// @notice The most operators a set may have. The deposit transaction pays the deposit, the
    ///         data output, a ticket to each operator and the change, and that count must fit in
    ///         the one byte `depositTransactionId` writes it in.
    uint256 public constant MAX_OPERATORS = 249;
    /// @notice The messages the committee signs for each operator.
    uint256 public constant SIGNATURES_PER_OPERATOR = 3;
    /// @notice The smallest Taproot output Bitcoin nodes relay, in satoshis.
    uint64 public constant MIN_TICKET = 330;
    /// @dev A script this long or shorter has a one-byte length prefix in a transaction.
    uint256 internal constant MAX_SCRIPT_SIZE = 252;
    /// @dev Bitcoin's money supply in satoshis: 21 million bitcoin. No transaction can spend more.
    uint256 internal constant MAX_MONEY = 2_100_000_000_000_000;
    /// @dev The output of the deposit transaction that carries the claim value and the request's
    ///      ID. Tickets follow it.
    uint256 internal constant DATA_VOUT = 1;
    /// @dev SHA-256 of the tags "TapSighash", "TapLeaf", "TapBranch" and "TapTweak".
    bytes32 internal constant SIGHASH_TAG = 0xf40a48df4b2a70c8b4924bf2654661ed3d95fd66a313eb87237597c628e4a031;
    bytes32 internal constant LEAF_TAG = 0xaeea8fdc4208983105734b58081d1e2638d35f1cb54008d4d357ca03be78e9ee;
    bytes32 internal constant BRANCH_TAG = 0x1941a1f2e56eb95fa2a9f194be5c01f7216f33ed82b091463490d05bf516a015;
    bytes32 internal constant TWEAK_TAG = 0xe80fe1639c9ca050e3af1b39c143c63e429cbceb15d940fbb5c5a1f4af57c5e9;
    /// @dev The x coordinate of the point BIP-341 suggests as a Taproot internal key nobody can
    ///      spend with: its discrete logarithm is not known.
    uint256 internal constant UNSPENDABLE_X = 0x50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0;
    bytes4 internal constant VERSION_2 = 0x02000000;
    /// @dev Version 3 (BIP-431): nodes relay such a transaction together with a child that pays its fee.
    bytes4 internal constant VERSION_3 = 0x03000000;
    bytes4 internal constant SEQUENCE_FINAL = 0xffffffff;
    /// @dev The script of the data output up to the claim value: its length of 42 bytes, then
    ///      OP_RETURN, then a push of 40 bytes. Those are the claim value and the request's ID in
    ///      8 bytes, most significant first.
    bytes3 internal constant DATA_SCRIPT_PREFIX = 0x2a6a28;
    /// @dev A pay-to-anchor output script with its length: OP_1, then a push of 0x4e73.
    bytes5 internal constant ANCHOR_SCRIPT = 0x0451024e73;
    /// @dev The length of a Taproot output script, then OP_1 and a push of 32 bytes.
    bytes3 internal constant TAPROOT_SCRIPT_PREFIX = 0x225120;
    /// @dev The cancel's second output script with its length: OP_RETURN alone.
    bytes2 internal constant CANCEL_DATA_SCRIPT = 0x016a;
    /// @dev Tapscript leaf version 0xc0.
    bytes1 internal constant LEAF_VERSION = 0xc0;

    // -------------------- Immutables --------------------
    /// @notice The fixed deposit size, in satoshis.
    uint64 public immutable DEPOSIT_UNIT;
    /// @notice The value of each operator's ticket, and of the connector its claim makes, in satoshis.
    uint64 public immutable TICKET;
    /// @notice The smallest change output a deposit may have, in satoshis.
    uint64 public immutable DUST_LIMIT;
    /// @notice STUB: the stub verifier's x-only key, written into every connector's cancel path.
    bytes32 public immutable VERIFIER_KEY;
    /// @notice How many blocks a connector must wait before the payout may spend it.
    uint16 public immutable WAITING_BLOCKS;

    // -------------------- State --------------------
    /// @notice The connector's x-only output key for a committee output key. Zero until registered.
    mapping(bytes32 outputKeyX => bytes32) public connectorKey;
    /// @dev STUB: the stand-in operators' output scripts, in their fixed order.
    bytes[] internal _operatorScripts;

    // -------------------- Constructor --------------------
    /// @param depositUnit The fixed deposit size, in satoshis
    /// @param ticket The value of each operator's ticket, in satoshis
    /// @param dustLimit The smallest output Bitcoin nodes relay, in satoshis
    /// @param operatorScripts STUB: the stand-in operators' SegWit output scripts, one ticket and
    ///        one payout each
    /// @param verifierKey STUB: the stub verifier's x-only key
    /// @param waitingBlocks How many blocks a connector must wait before the payout may spend it
    constructor(
        uint64 depositUnit,
        uint64 ticket,
        uint64 dustLimit,
        bytes[] memory operatorScripts,
        bytes32 verifierKey,
        uint16 waitingBlocks
    ) {
        if (
            operatorScripts.length == 0 || operatorScripts.length > MAX_OPERATORS || depositUnit < dustLimit
                || ticket < MIN_TICKET || waitingBlocks == 0
        ) {
            revert StubWithdrawalSet__InvalidParams();
        }
        (bool onCurve,) = Secp256k1Lib.decompress(2, uint256(verifierKey));
        if (!onCurve) revert StubWithdrawalSet__InvalidParams();
        for (uint256 i = 0; i < operatorScripts.length; i++) {
            // A claim spends its ticket with an empty signature script, so the claim's ID, which
            // the payout and the cancel spend, does not depend on the operator's signature.
            if (!_isSegWit(operatorScripts[i])) revert StubWithdrawalSet__InvalidParams();
            _operatorScripts.push(operatorScripts[i]);
        }
        DEPOSIT_UNIT = depositUnit;
        TICKET = ticket;
        DUST_LIMIT = dustLimit;
        VERIFIER_KEY = verifierKey;
        WAITING_BLOCKS = waitingBlocks;
    }

    // -------------------- Functions --------------------

    /// @notice Shows the contract a committee's connector key, which it needs to derive the payout
    ///         and cancel messages. Anyone may call it, and calling it again changes nothing.
    /// @dev The connector key is the unspendable internal key plus its Taproot tweak times the
    ///      generator. The caller supplies that product and the contract confirms it.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param hintX The x coordinate of the connector's tweak times the generator
    /// @param hintY The y coordinate of the connector's tweak times the generator
    function registerConnector(bytes32 outputKeyX, uint256 hintX, uint256 hintY) external {
        if (connectorKey[outputKeyX] != 0) return;
        uint256 tweak = _connectorTweak(outputKeyX);
        if (tweak >= Secp256k1Lib.N || !Secp256k1Lib.isProduct(Secp256k1Lib.GX, 0, tweak, hintX, hintY)) {
            revert StubWithdrawalSet__BadHint();
        }
        (, uint256 internalY) = Secp256k1Lib.decompress(2, UNSPENDABLE_X);
        Secp256k1Lib.Jacobian memory sum = Secp256k1Lib.Jacobian({x: UNSPENDABLE_X, y: internalY, z: 1});
        Secp256k1Lib.addAffine(sum, hintX, hintY);
        (bool isInfinity, uint256 x,) = Secp256k1Lib.toAffine(sum);
        if (isInfinity) revert StubWithdrawalSet__BadHint();
        connectorKey[outputKeyX] = bytes32(x);
        emit ConnectorRegistered(outputKeyX, bytes32(x));
    }

    /// @notice The number of signatures per request: three for each operator.
    function signaturesPerRequest() external view returns (uint256) {
        return _operatorScripts.length * SIGNATURES_PER_OPERATOR;
    }

    /// @notice The number of operators.
    function operatorCount() external view returns (uint256) {
        return _operatorScripts.length;
    }

    /// @notice STUB: a stand-in operator's output script.
    function operatorScript(uint256 index) external view returns (bytes memory) {
        if (index >= _operatorScripts.length) revert StubWithdrawalSet__NoSuchOperator(index);
        return _operatorScripts[index];
    }

    /// @notice Reverts when a request does not describe a deposit transaction this bridge version
    ///         can build.
    /// @param claim The request's claim value, which must be an Ethereum address as a 32-byte word
    /// @param request The request's data, encoded as described on the contract
    /// @return kept Always false: this set mints one public test token, so every request joins
    ///         the open queue
    function validate(bytes32 claim, bytes calldata request) external view returns (bool kept) {
        _checkClaim(claim);
        _change(request);
        return false;
    }

    /// @notice Every waiting request fits a batch, up to the cap the ceremony contract offers: this
    ///         set has no stock or bond to run short of. It records nothing, so the epoch and the
    ///         first request are not read.
    /// @param maxCount The most requests the batch may hold
    /// @return count The batch's size, which is `maxCount`
    function openBatch(uint64, uint256, uint256 maxCount) external pure returns (uint256 count) {
        return maxCount;
    }

    /// @notice The message that signature number `index` of a request signs. Reverts until the
    ///         committee's connector key is registered.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data, encoded as described on the contract
    /// @param context Must be empty: this set works every message out from the request alone
    /// @param index Which of the request's signatures, from zero
    function message(
        bytes32 outputKeyX,
        uint256 id,
        bytes32 claim,
        bytes calldata request,
        bytes calldata context,
        uint256 index
    ) external view returns (bytes32) {
        if (context.length != 0) revert StubWithdrawalSet__UnexpectedContext();
        uint256 operator = index / SIGNATURES_PER_OPERATOR;
        if (operator >= _operatorScripts.length) revert StubWithdrawalSet__NoSuchOperator(operator);
        bytes32 depositTxid = depositTransactionId(outputKeyX, id, claim, request);
        return _message(outputKeyX, _registered(outputKeyX), depositTxid, index);
    }

    /// @notice Every message a request's signatures sign, in order. Reverts until the committee's
    ///         connector key is registered.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data, encoded as described on the contract
    /// @return all The messages, three for each operator in operator order
    function messages(bytes32 outputKeyX, uint256 id, bytes32 claim, bytes calldata request)
        external
        view
        returns (bytes32[] memory all)
    {
        bytes32 depositTxid = depositTransactionId(outputKeyX, id, claim, request);
        bytes32 connector = _registered(outputKeyX);
        all = new bytes32[](_operatorScripts.length * SIGNATURES_PER_OPERATOR);
        for (uint256 i = 0; i < all.length; i++) {
            all[i] = _message(outputKeyX, connector, depositTxid, i);
        }
    }

    /// @notice The ID of a request's deposit transaction, in the byte order a transaction uses
    ///         inside an input. Block explorers show it reversed.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data, encoded as described on the contract
    function depositTransactionId(bytes32 outputKeyX, uint256 id, bytes32 claim, bytes calldata request)
        public
        view
        returns (bytes32)
    {
        _checkClaim(claim);
        // The data output writes the ID in 8 bytes.
        if (id > type(uint64).max) revert StubWithdrawalSet__BadRequestId(id);
        (FundingInput[] memory inputs, bytes memory changeScript,) =
            abi.decode(request, (FundingInput[], bytes, uint64));
        uint256 change = _change(request);
        uint256 operators = _operatorScripts.length;

        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory raw = abi.encodePacked(VERSION_2, uint8(inputs.length));
        for (uint256 i = 0; i < inputs.length; i++) {
            // An empty signature script, since every input is SegWit.
            raw = abi.encodePacked(raw, _reverse(inputs[i].txid), _le32(inputs[i].vout), bytes1(0), SEQUENCE_FINAL);
        }
        // The deposit, the claim value with the ID, one ticket per operator, then any change.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 outputCount = uint8(2 + operators + (change == 0 ? 0 : 1));
        raw = abi.encodePacked(raw, outputCount, _le64(DEPOSIT_UNIT), TAPROOT_SCRIPT_PREFIX, outputKeyX);
        // forge-lint: disable-next-line(unsafe-typecast)
        raw = abi.encodePacked(raw, bytes8(0), DATA_SCRIPT_PREFIX, claim, uint64(id));
        for (uint256 i = 0; i < operators; i++) {
            bytes memory script = _operatorScripts[i];
            // forge-lint: disable-next-line(unsafe-typecast)
            raw = abi.encodePacked(raw, _le64(TICKET), uint8(script.length), script);
        }
        if (change != 0) {
            // `_change` keeps the total within Bitcoin's money supply, so the change fits 64 bits,
            // and the change script within MAX_SCRIPT_SIZE, so its length fits one byte.
            // forge-lint: disable-next-line(unsafe-typecast)
            raw = abi.encodePacked(raw, _le64(uint64(change)), uint8(changeScript.length), changeScript);
        }
        raw = abi.encodePacked(raw, bytes4(0));
        return sha256(abi.encodePacked(sha256(raw)));
    }

    /// @notice The ID of an operator's claim, in the byte order a transaction uses inside an input.
    /// @param depositTxid The deposit transaction's ID, in that byte order
    /// @param operator The operator, by position in the operator list
    /// @param connectorKeyX The x-only key of the connector the claim makes
    function claimTransactionId(bytes32 depositTxid, uint256 operator, bytes32 connectorKeyX)
        external
        view
        returns (bytes32)
    {
        if (operator >= _operatorScripts.length) revert StubWithdrawalSet__NoSuchOperator(operator);
        return _claimTxid(depositTxid, operator, connectorKeyX);
    }

    // -------------------- Internal --------------------

    /// @dev The message of signature `index`, given the deposit's ID and the connector key.
    function _message(bytes32 outputKeyX, bytes32 connector, bytes32 depositTxid, uint256 index)
        internal
        view
        returns (bytes32)
    {
        uint256 operator = index / SIGNATURES_PER_OPERATOR;
        uint256 kind = index % SIGNATURES_PER_OPERATOR;
        bytes32 claimTxid = _claimTxid(depositTxid, operator, connector);
        if (kind == 2) return _cancelSighash(outputKeyX, connector, claimTxid);
        return _payoutSighash(outputKeyX, connector, depositTxid, claimTxid, _operatorScripts[operator], kind);
    }

    /// @dev The claim: one input, the operator's ticket, with an empty signature script; two
    ///      outputs, the connector and an empty anchor.
    function _claimTxid(bytes32 depositTxid, uint256 operator, bytes32 connector) internal view returns (bytes32) {
        bytes memory raw = abi.encodePacked(
            VERSION_3,
            bytes1(0x01),
            depositTxid,
            // forge-lint: disable-next-line(unsafe-typecast)
            _le32(uint32(DATA_VOUT + 1 + operator)),
            bytes1(0),
            SEQUENCE_FINAL
        );
        raw = abi.encodePacked(
            raw, bytes1(0x02), _le64(TICKET), TAPROOT_SCRIPT_PREFIX, connector, bytes8(0), ANCHOR_SCRIPT, bytes4(0)
        );
        return sha256(abi.encodePacked(sha256(raw)));
    }

    /// @dev BIP-341 signature hash of one input of an operator's payout. Input 0 spends the
    ///      deposit by its key path; input 1 spends the connector by its payout path.
    function _payoutSighash(
        bytes32 outputKeyX,
        bytes32 connector,
        bytes32 depositTxid,
        bytes32 claimTxid,
        bytes memory payee,
        uint256 input
    ) internal view returns (bytes32) {
        bytes memory signed = abi.encodePacked(
            // Sighash epoch, SIGHASH_DEFAULT, version 3, lock time 0.
            bytes2(0x0000),
            VERSION_3,
            bytes4(0),
            sha256(abi.encodePacked(depositTxid, bytes4(0), claimTxid, bytes4(0))),
            sha256(abi.encodePacked(_le64(DEPOSIT_UNIT), _le64(TICKET))),
            sha256(abi.encodePacked(TAPROOT_SCRIPT_PREFIX, outputKeyX, TAPROOT_SCRIPT_PREFIX, connector)),
            sha256(abi.encodePacked(SEQUENCE_FINAL, _le32(WAITING_BLOCKS))),
            sha256(
                abi.encodePacked(
                    _le64(DEPOSIT_UNIT + TICKET),
                    // forge-lint: disable-next-line(unsafe-typecast)
                    uint8(payee.length),
                    payee,
                    bytes8(0),
                    ANCHOR_SCRIPT
                )
            )
        );
        if (input == 0) {
            // A key-path spend with no annex, of input 0.
            signed = abi.encodePacked(signed, bytes1(0x00), bytes4(0));
        } else {
            // A script-path spend with no annex, of input 1, then the leaf, key version 0, and no
            // code separator.
            signed = abi.encodePacked(
                signed, bytes1(0x02), _le32(1), _leafHash(_payoutLeaf(outputKeyX)), bytes1(0x00), SEQUENCE_FINAL
            );
        }
        return sha256(abi.encodePacked(SIGHASH_TAG, SIGHASH_TAG, signed));
    }

    /// @dev BIP-341 signature hash of an operator's cancel, which spends the connector by its
    ///      cancel path.
    function _cancelSighash(bytes32 outputKeyX, bytes32 connector, bytes32 claimTxid) internal view returns (bytes32) {
        bytes memory signed = abi.encodePacked(
            bytes2(0x0000),
            VERSION_3,
            bytes4(0),
            sha256(abi.encodePacked(claimTxid, bytes4(0))),
            sha256(abi.encodePacked(_le64(TICKET))),
            sha256(abi.encodePacked(TAPROOT_SCRIPT_PREFIX, connector)),
            sha256(abi.encodePacked(SEQUENCE_FINAL)),
            sha256(abi.encodePacked(_le64(TICKET), ANCHOR_SCRIPT, bytes8(0), CANCEL_DATA_SCRIPT))
        );
        signed = abi.encodePacked(
            signed, bytes1(0x02), bytes4(0), _leafHash(_cancelLeaf(outputKeyX)), bytes1(0x00), SEQUENCE_FINAL
        );
        return sha256(abi.encodePacked(SIGHASH_TAG, SIGHASH_TAG, signed));
    }

    /// @dev The connector's payout path: the waiting period, then the committee's key.
    function _payoutLeaf(bytes32 outputKeyX) internal view returns (bytes memory) {
        // OP_CHECKSEQUENCEVERIFY, OP_DROP, a push of 32 bytes, the key, OP_CHECKSIG.
        return abi.encodePacked(_scriptNumber(WAITING_BLOCKS), bytes3(0xb27520), outputKeyX, bytes1(0xac));
    }

    /// @dev The connector's cancel path: the committee's key, then the stub verifier's key.
    function _cancelLeaf(bytes32 outputKeyX) internal view returns (bytes memory) {
        // A push of 32 bytes, the key, OP_CHECKSIGVERIFY, a push of 32 bytes, the key, OP_CHECKSIG.
        return abi.encodePacked(bytes1(0x20), outputKeyX, bytes2(0xad20), VERIFIER_KEY, bytes1(0xac));
    }

    function _leafHash(bytes memory script) internal pure returns (bytes32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return sha256(abi.encodePacked(LEAF_TAG, LEAF_TAG, LEAF_VERSION, uint8(script.length), script));
    }

    /// @dev The Taproot tweak of the connector's internal key: of that key and the root of the
    ///      tree of its two paths. A branch hashes its two children in byte order.
    function _connectorTweak(bytes32 outputKeyX) internal view returns (uint256) {
        bytes32 a = _leafHash(_payoutLeaf(outputKeyX));
        bytes32 b = _leafHash(_cancelLeaf(outputKeyX));
        bytes32 root = a < b
            ? sha256(abi.encodePacked(BRANCH_TAG, BRANCH_TAG, a, b))
            : sha256(abi.encodePacked(BRANCH_TAG, BRANCH_TAG, b, a));
        return uint256(sha256(abi.encodePacked(TWEAK_TAG, TWEAK_TAG, UNSPENDABLE_X, root)));
    }

    function _registered(bytes32 outputKeyX) internal view returns (bytes32 connector) {
        connector = connectorKey[outputKeyX];
        if (connector == 0) revert StubWithdrawalSet__ConnectorNotRegistered(outputKeyX);
    }

    /// @dev A number as a script pushes it in its shortest form, for 1 to 65535: OP_1 to OP_16,
    ///      or a push of its bytes least significant first, with a zero byte added when the top
    ///      bit would otherwise mark it negative.
    function _scriptNumber(uint16 n) internal pure returns (bytes memory) {
        // forge-lint: disable-next-line(unsafe-typecast)
        if (n <= 16) return abi.encodePacked(bytes1(uint8(0x50 + n)));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (n < 0x80) return abi.encodePacked(bytes1(0x01), uint8(n));
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes2 le = bytes2(uint16((n << 8) | (n >> 8)));
        if (n < 0x8000) return abi.encodePacked(bytes1(0x02), le);
        return abi.encodePacked(bytes1(0x03), le, bytes1(0));
    }

    /// @dev The claim value of this bridge version is an Ethereum address, and not the zero
    ///      address, which no token can be minted to.
    function _checkClaim(bytes32 claim) internal pure {
        if (claim == 0 || uint256(claim) >> 160 != 0) revert StubWithdrawalSet__BadClaim(claim);
    }

    /// @dev Checks a request's data and returns the change its deposit transaction pays back.
    function _change(bytes calldata request) internal view returns (uint256 change) {
        (FundingInput[] memory inputs, bytes memory changeScript, uint64 depositFee, bool isPrivate) =
            abi.decode(request, (FundingInput[], bytes, uint64, bool));
        // `abi.decode` ignores bytes past the encoding and reads non-canonical offsets. An
        // accusation has to repeat a request's data, so data longer than its fields need could
        // make an accusation too large for nodes to relay.
        if (keccak256(abi.encode(inputs, changeScript, depositFee, isPrivate)) != keccak256(request)) {
            revert StubWithdrawalSet__NotCanonical();
        }
        // This set mints one public test token, and has no private one.
        if (isPrivate) revert StubWithdrawalSet__NoPrivateToken();
        if (inputs.length == 0 || inputs.length > MAX_INPUTS) {
            revert StubWithdrawalSet__BadInputCount(inputs.length);
        }
        if (changeScript.length > MAX_SCRIPT_SIZE) revert StubWithdrawalSet__BadChangeScript();

        uint256 total = 0;
        for (uint256 i = 0; i < inputs.length; i++) {
            if (!_isSegWit(inputs[i].script)) revert StubWithdrawalSet__InputNotSegWit(i);
            total += inputs[i].amount;
        }
        // No coins of a larger total can exist. Below it, the change also fits the signed 64-bit
        // amount a transaction writes.
        if (total > MAX_MONEY) revert StubWithdrawalSet__AmountTooLarge(total);
        uint256 needed = uint256(DEPOSIT_UNIT) + uint256(TICKET) * _operatorScripts.length + depositFee;
        if (total < needed) revert StubWithdrawalSet__InputsTooSmall(total, needed);
        change = total - needed;
        if (change != 0) {
            // Change too small to relay is refused, never quietly left to Bitcoin miners.
            if (change < DUST_LIMIT) revert StubWithdrawalSet__ChangeBelowDust(change);
            if (!_isStandardOutput(changeScript)) revert StubWithdrawalSet__BadChangeScript();
        }
    }

    /// @dev A version 0 key hash or script hash, or a version 1 Taproot output whose key is a
    ///      curve point. The signers' builder refuses a Taproot output with any other key, and no
    ///      one could spend it.
    function _isSegWit(bytes memory script) internal view returns (bool) {
        if (script.length == 22) return script[0] == 0x00 && script[1] == 0x14;
        if (script.length != 34 || script[1] != 0x20) return false;
        if (script[0] == 0x00) return true;
        if (script[0] != 0x51) return false;
        bytes32 x;
        assembly ("memory-safe") {
            // The key follows the version byte and the push of 32.
            x := mload(add(script, 34))
        }
        (bool onCurve,) = Secp256k1Lib.decompress(2, uint256(x));
        return onCurve;
    }

    /// @dev A key hash or script hash output, or one `_isSegWit` accepts.
    function _isStandardOutput(bytes memory script) internal view returns (bool) {
        if (script.length == 25) {
            return
                script[0] == 0x76 && script[1] == 0xa9 && script[2] == 0x14 && script[23] == 0x88 && script[24] == 0xac;
        }
        if (script.length == 23) return script[0] == 0xa9 && script[1] == 0x14 && script[22] == 0x87;
        return _isSegWit(script);
    }

    function _reverse(bytes32 value) internal pure returns (bytes32 reversed) {
        for (uint256 i = 0; i < 32; i++) {
            reversed = (reversed << 8) | bytes32(uint256(uint8(value[31 - i])));
        }
    }

    /// @dev Bitcoin writes integers least significant byte first.
    function _le32(uint32 value) internal pure returns (bytes4) {
        return
            bytes4(((value & 0xff) << 24) | ((value & 0xff00) << 8) | ((value >> 8) & 0xff00) | ((value >> 24) & 0xff));
    }

    function _le64(uint64 value) internal pure returns (bytes8) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return bytes8((uint64(uint32(_le32(uint32(value)))) << 32) | uint32(_le32(uint32(value >> 32))));
    }
}
