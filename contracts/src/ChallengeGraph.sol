// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Secp256k1Lib} from "./libraries/Secp256k1Lib.sol";

/// @title ChallengeGraph
/// @notice The Bitcoin transactions of a stage 2 deposit request and the messages the committee
///         signs for them, worked out from what `ChallengeSet` hands it: the request, its
///         operators' keys and its circuits' entries. It holds no state and checks nothing
///         against the chain. `ChallengeSet` deploys it with its own settings and checks what it
///         hands over first.
/// @dev The transactions live in a contract of their own so that `ChallengeSet` stays under the
///      limit on a contract's code size.
///
///      A request's deposit transaction spends its funding inputs and pays, in order: one deposit
///      unit to the committee's Taproot output, a data output carrying the request's claim value
///      and its ID, a ticket to each of the request's operators in the request's order, then any
///      change.
///
///      A ticket holds four coins: the claim connector and the three proof coins. It is locked to
///      its operator's key behind a wait of one block, so nothing can spend it while the deposit
///      is unconfirmed. The depositor's change is then the only output of an unconfirmed deposit
///      anyone can build on, and the depositor can always replace a stuck deposit with a spend of
///      its own inputs without outpaying a child someone else attached.
///
///      For each operator of a request, as `src/challengeSet.ts` builds them:
///      - its claim spends its ticket into the claim connector, the three proof coins and an
///        empty anchor;
///      - its quick payout spends the deposit and the claim connector, once the connector has
///        waited `FIRST_WAIT_BLOCKS`, and pays both to the operator;
///      - its challenge spends the claim connector by the committee's path and burns
///        `CHALLENGE_BURN`. The committee signs it for that input and output alone, and the
///        challenger adds the rest;
///      - its proof transaction spends the three proof coins into the proof connector;
///      - its slow payout spends the deposit and the proof connector, once that connector has
///        waited `SECOND_WAIT_BLOCKS`, and pays both to the operator.
///      The cancel and the timeout need no signature. Every transaction after the deposit pays no
///      fee and has an empty pay-to-anchor output, except the challenge.
///
///      The committee signs three messages for each operator: the quick payout's deposit input,
///      the challenge, and the slow payout's deposit input.
///
///      The keys of the claim connector, the proof coins and the proof connector each take one
///      multiplication by the generator, which the contract does not do. The caller hands in each
///      product, and the contract confirms it (SPEC.md section 8, settled).
contract ChallengeGraph {
    // -------------------- Errors --------------------
    error ChallengeGraph__BadHint();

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

    /// @notice The settings the transactions are built with. `ChallengeSet` checks them.
    /// @param depositUnit The fixed deposit size, in satoshis
    /// @param coinValue The value of the claim connector and of each proof coin, in satoshis
    /// @param challengeBurn What a challenge burns, in satoshis
    /// @param firstWaitBlocks How many blocks the claim connector waits before the quick payout
    /// @param secondWaitBlocks How many blocks the proof connector waits before the slow payout
    /// @param timeoutBlocks How many blocks after its claim confirms a proof coin's timeout path
    ///        opens
    struct Settings {
        uint64 depositUnit;
        uint64 coinValue;
        uint64 challengeBurn;
        uint16 firstWaitBlocks;
        uint16 secondWaitBlocks;
        uint16 timeoutBlocks;
    }

    /// @notice One operator's circuit for a request, as far as its outputs' keys need it.
    /// @param entry The circuit's entry in its commit
    /// @param claimConnectorHint The claim connector's Taproot tweak times the generator
    /// @param proofCoinHints Each proof coin's Taproot tweak times the generator
    /// @param proofConnectorHint The proof connector's Taproot tweak times the generator
    struct Circuit {
        bytes entry;
        uint256[2] claimConnectorHint;
        uint256[2][3] proofCoinHints;
        uint256[2] proofConnectorHint;
    }

    /// @dev The x-only keys of one operator's outputs for one request.
    struct Keys {
        bytes32 claimConnector;
        bytes32[3] proofCoins;
        bytes32 proofConnector;
    }

    /// @dev A payout of a deposit: the deposit, then a connector after its wait, in; the
    ///      operator's payment and an empty anchor out.
    struct Payout {
        bytes32 depositTxid;
        bytes32 connectorTxid;
        bytes32 connectorKey;
        uint64 connectorValue;
        uint16 wait;
        bytes payee;
    }

    // -------------------- Constants --------------------
    /// @notice The coins a proof transaction spends: one input may put at most 1,000 items on the
    ///         stack, and a proof has 2,032 bits (SPEC.md section 8, settled).
    uint256 public constant PROOF_COINS = 3;
    /// @notice The messages the committee signs for each operator of a request.
    uint256 public constant SIGNATURES_PER_OPERATOR = 3;
    /// @dev A ticket holds the claim connector and the proof coins.
    uint64 internal constant COINS_PER_TICKET = 4;
    /// @dev The proof connector holds what the proof coins held.
    uint64 internal constant PROOF_CONNECTOR_COINS = 3;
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
    /// @dev That point's y coordinate, which is even.
    uint256 internal constant UNSPENDABLE_Y = 0x31d3c6863973926e049e637cb1b5f40a36dac28af1766968c30c2313f3a38904;
    bytes4 internal constant VERSION_2 = 0x02000000;
    /// @dev Version 3 (BIP-431): nodes relay such a transaction together with a child that pays its fee.
    bytes4 internal constant VERSION_3 = 0x03000000;
    bytes4 internal constant SEQUENCE_FINAL = 0xffffffff;
    /// @dev A relative lock of one block, as an input's sequence writes it.
    bytes4 internal constant SEQUENCE_ONE_BLOCK = 0x01000000;
    /// @dev The script of the data output up to the claim value: its length of 42 bytes, then
    ///      OP_RETURN, then a push of 40 bytes. Those are the claim value and the request's ID in
    ///      8 bytes, most significant first.
    bytes3 internal constant DATA_SCRIPT_PREFIX = 0x2a6a28;
    /// @dev A pay-to-anchor output script with its length: OP_1, then a push of 0x4e73.
    bytes5 internal constant ANCHOR_SCRIPT = 0x0451024e73;
    /// @dev The length of a Taproot output script, then OP_1 and a push of 32 bytes.
    bytes3 internal constant TAPROOT_SCRIPT_PREFIX = 0x225120;
    /// @dev The challenge's burn output script with its length: OP_RETURN alone.
    bytes2 internal constant BURN_SCRIPT = 0x016a;
    /// @dev Tapscript leaf version 0xc0.
    bytes1 internal constant LEAF_VERSION = 0xc0;
    /// @dev SIGHASH_SINGLE with SIGHASH_ANYONECANPAY: the challenge's own input and the output
    ///      beside it.
    bytes1 internal constant CHALLENGE_SIGHASH = 0x83;

    // -------------------- Immutables --------------------
    uint64 public immutable DEPOSIT_UNIT;
    uint64 public immutable COIN_VALUE;
    /// @notice The value of each ticket: the claim connector and the proof coins, in satoshis.
    uint64 public immutable TICKET;
    /// @notice The value of the proof connector: the three proof coins, in satoshis.
    uint64 public immutable PROOF_CONNECTOR_VALUE;
    uint64 public immutable CHALLENGE_BURN;
    uint16 public immutable FIRST_WAIT_BLOCKS;
    uint16 public immutable SECOND_WAIT_BLOCKS;
    uint16 public immutable TIMEOUT_BLOCKS;

    // -------------------- Constructor --------------------
    /// @param s The settings
    constructor(Settings memory s) {
        DEPOSIT_UNIT = s.depositUnit;
        COIN_VALUE = s.coinValue;
        TICKET = s.coinValue * COINS_PER_TICKET;
        PROOF_CONNECTOR_VALUE = s.coinValue * PROOF_CONNECTOR_COINS;
        CHALLENGE_BURN = s.challengeBurn;
        FIRST_WAIT_BLOCKS = s.firstWaitBlocks;
        SECOND_WAIT_BLOCKS = s.secondWaitBlocks;
        TIMEOUT_BLOCKS = s.timeoutBlocks;
    }

    // -------------------- Functions --------------------

    /// @notice The x-only output key of an operator's ticket, whose one path is a wait of one
    ///         block and then the operator's key.
    /// @param operatorKey The operator's x-only Bitcoin key
    /// @param hint The ticket's Taproot tweak times the generator, which is confirmed
    function ticketKey(bytes32 operatorKey, uint256[2] calldata hint) external view returns (bytes32) {
        return _tweakedKey(_leafHash(_waitLeaf(1, operatorKey)), hint);
    }

    /// @notice The ID of a request's deposit transaction, in the byte order a transaction uses
    ///         inside an input.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param id The request's ID in the ceremony contract's queue
    /// @param claim The request's claim value
    /// @param request The request's data, which the caller has checked
    /// @param change The change the deposit pays back, which the caller has worked out
    /// @param ticketKeys The output key of each of the request's operators' tickets, in its order
    function depositTransactionId(
        bytes32 outputKeyX,
        uint64 id,
        bytes32 claim,
        bytes calldata request,
        uint256 change,
        bytes32[] calldata ticketKeys
    ) external view returns (bytes32) {
        (bytes memory inputs, bytes memory changeScript) = _depositInputs(request);
        bytes memory outputs = _depositOutputs(outputKeyX, id, claim, ticketKeys, change, changeScript);
        return _hash256(abi.encodePacked(inputs, outputs, bytes4(0)));
    }

    /// @notice One operator's transactions for a request, and the three messages the committee
    ///         signs for it: its quick payout's deposit input, its challenge, and its slow
    ///         payout's deposit input.
    /// @param outputKeyX The x-only key of the committee's Taproot output
    /// @param depositTxid The deposit transaction's ID, in the byte order a transaction uses
    ///        inside an input
    /// @param place The operator's place among the request's operators
    /// @param operatorKey The operator's x-only Bitcoin key
    /// @param payee The output script the operator's payouts pay
    /// @param circuit The operator's circuit for the request, whose entry the caller has checked
    /// @return claimTxid The operator's claim ID, in that byte order
    /// @return proofTxid The operator's proof transaction ID, in that byte order
    /// @return messages The three messages, in that order
    function operatorTransactions(
        bytes32 outputKeyX,
        bytes32 depositTxid,
        uint256 place,
        bytes32 operatorKey,
        bytes calldata payee,
        Circuit calldata circuit
    ) external view returns (bytes32 claimTxid, bytes32 proofTxid, bytes32[3] memory messages) {
        Keys memory keys = _keysOf(outputKeyX, operatorKey, circuit);
        claimTxid = _claimTxid(depositTxid, place, keys);
        proofTxid = _proofTxid(claimTxid, keys.proofConnector);
        messages[0] = _payoutSighash(outputKeyX, _quickPayout(depositTxid, claimTxid, keys.claimConnector, payee));
        messages[1] = _challengeSighash(outputKeyX, claimTxid, keys.claimConnector);
        messages[2] = _payoutSighash(outputKeyX, _slowPayout(depositTxid, proofTxid, keys.proofConnector, payee));
    }

    /// @notice The IDs of an operator's quick and slow payouts of a deposit, in the byte order a
    ///         transaction uses inside an input.
    /// @param depositTxid The deposit transaction's ID, in that byte order
    /// @param payee The output script the operator's payouts pay
    /// @param claimTxid The operator's claim ID for the deposit, in that byte order
    /// @param proofTxid The operator's proof transaction ID for the deposit, in that byte order
    function payoutTransactionIds(bytes32 depositTxid, bytes calldata payee, bytes32 claimTxid, bytes32 proofTxid)
        external
        view
        returns (bytes32 quick, bytes32 slow)
    {
        // A payout's ID does not cover the key of the connector it spends.
        quick = _payoutTxid(_quickPayout(depositTxid, claimTxid, bytes32(0), payee));
        slow = _payoutTxid(_slowPayout(depositTxid, proofTxid, bytes32(0), payee));
    }

    // -------------------- Internal: transactions --------------------

    /// @dev The deposit transaction up to its outputs: its version and its inputs, with the
    ///      request's change script.
    function _depositInputs(bytes calldata request)
        internal
        pure
        returns (bytes memory raw, bytes memory changeScript)
    {
        FundingInput[] memory inputs;
        (inputs, changeScript,) = abi.decode(request, (FundingInput[], bytes, uint64));
        // forge-lint: disable-next-line(unsafe-typecast)
        raw = abi.encodePacked(VERSION_2, uint8(inputs.length));
        for (uint256 i = 0; i < inputs.length; i++) {
            // An empty signature script, since every input is SegWit.
            raw = abi.encodePacked(raw, _reverse(inputs[i].txid), _le32(inputs[i].vout), bytes1(0), SEQUENCE_FINAL);
        }
    }

    /// @dev The deposit transaction's outputs: the deposit, the claim value with the ID, one
    ///      ticket per operator, then any change.
    function _depositOutputs(
        bytes32 outputKeyX,
        uint64 id,
        bytes32 claim,
        bytes32[] calldata ticketKeys,
        uint256 change,
        bytes memory changeScript
    ) internal view returns (bytes memory raw) {
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 outputCount = uint8(2 + ticketKeys.length + (change == 0 ? 0 : 1));
        raw = abi.encodePacked(outputCount, _le64(DEPOSIT_UNIT), TAPROOT_SCRIPT_PREFIX, outputKeyX);
        raw = abi.encodePacked(raw, bytes8(0), DATA_SCRIPT_PREFIX, claim, id);
        for (uint256 j = 0; j < ticketKeys.length; j++) {
            raw = abi.encodePacked(raw, _le64(TICKET), TAPROOT_SCRIPT_PREFIX, ticketKeys[j]);
        }
        if (change != 0) {
            // The caller keeps the total within Bitcoin's money supply, so the change fits 64
            // bits, and the change script short enough that its length fits one byte.
            // forge-lint: disable-next-line(unsafe-typecast)
            raw = abi.encodePacked(raw, _le64(uint64(change)), uint8(changeScript.length), changeScript);
        }
    }

    /// @dev The keys of one operator's outputs for a request, from its circuit's entry and the
    ///      products handed in.
    function _keysOf(bytes32 outputKeyX, bytes32 operatorKey, Circuit calldata c)
        internal
        view
        returns (Keys memory keys)
    {
        bytes memory entry = c.entry;
        keys.claimConnector = _tweakedKey(
            _branch(_leafHash(_waitLeaf(FIRST_WAIT_BLOCKS, operatorKey)), _leafHash(_challengeLeaf(outputKeyX))),
            c.claimConnectorHint
        );
        bytes32 timeoutLeaf = _leafHash(abi.encodePacked(_scriptNumber(TIMEOUT_BLOCKS), bytes1(0xb2)));
        for (uint256 j = 0; j < PROOF_COINS; j++) {
            // Entry words 3 to 5 are the leaf hashes of the three reveal scripts.
            keys.proofCoins[j] = _tweakedKey(_branch(_word(entry, 3 + j), timeoutLeaf), c.proofCoinHints[j]);
        }
        // Entry word 6 is the hash the cancel's script locks on.
        bytes memory cancelLeaf = abi.encodePacked(bytes2(0xa820), _word(entry, 6), bytes1(0x87));
        keys.proofConnector = _tweakedKey(
            _branch(_leafHash(_waitLeaf(SECOND_WAIT_BLOCKS, operatorKey)), _leafHash(cancelLeaf)), c.proofConnectorHint
        );
    }

    /// @dev The claim: one input, the operator's ticket, after its one-block wait, with an empty
    ///      signature script; five outputs, the claim connector, the proof coins and an empty anchor.
    function _claimTxid(bytes32 depositTxid, uint256 place, Keys memory keys) internal view returns (bytes32) {
        // `ChallengeSet` caps the operators of a request, so the ticket's output number fits 32 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 ticketVout = _le32(uint32(DATA_VOUT + 1 + place));
        bytes memory raw =
            abi.encodePacked(VERSION_3, bytes1(0x01), depositTxid, ticketVout, bytes1(0), SEQUENCE_ONE_BLOCK);
        raw = abi.encodePacked(raw, bytes1(0x05), _le64(COIN_VALUE), TAPROOT_SCRIPT_PREFIX, keys.claimConnector);
        for (uint256 j = 0; j < PROOF_COINS; j++) {
            raw = abi.encodePacked(raw, _le64(COIN_VALUE), TAPROOT_SCRIPT_PREFIX, keys.proofCoins[j]);
        }
        raw = abi.encodePacked(raw, bytes8(0), ANCHOR_SCRIPT, bytes4(0));
        return _hash256(raw);
    }

    /// @dev The proof transaction, version 2: the three proof coins in, with empty signature
    ///      scripts; the proof connector and an empty anchor out.
    function _proofTxid(bytes32 claimTxid, bytes32 proofConnector) internal view returns (bytes32) {
        bytes memory raw = abi.encodePacked(VERSION_2, bytes1(0x03));
        for (uint256 j = 0; j < PROOF_COINS; j++) {
            // forge-lint: disable-next-line(unsafe-typecast)
            raw = abi.encodePacked(raw, claimTxid, _le32(uint32(1 + j)), bytes1(0), SEQUENCE_FINAL);
        }
        raw = abi.encodePacked(raw, bytes1(0x02), _le64(PROOF_CONNECTOR_VALUE), TAPROOT_SCRIPT_PREFIX);
        raw = abi.encodePacked(raw, proofConnector, bytes8(0), ANCHOR_SCRIPT, bytes4(0));
        return _hash256(raw);
    }

    /// @dev The quick payout, which spends the claim connector. Its key is only read for a
    ///      signature hash.
    function _quickPayout(bytes32 depositTxid, bytes32 claimTxid, bytes32 connectorKey, bytes calldata payee)
        internal
        view
        returns (Payout memory)
    {
        return Payout({
            depositTxid: depositTxid,
            connectorTxid: claimTxid,
            connectorKey: connectorKey,
            connectorValue: COIN_VALUE,
            wait: FIRST_WAIT_BLOCKS,
            payee: payee
        });
    }

    /// @dev The slow payout, which spends the proof connector. Its key is only read for a
    ///      signature hash.
    function _slowPayout(bytes32 depositTxid, bytes32 proofTxid, bytes32 connectorKey, bytes calldata payee)
        internal
        view
        returns (Payout memory)
    {
        return Payout({
            depositTxid: depositTxid,
            connectorTxid: proofTxid,
            connectorKey: connectorKey,
            connectorValue: PROOF_CONNECTOR_VALUE,
            wait: SECOND_WAIT_BLOCKS,
            payee: payee
        });
    }

    /// @dev A payout's outputs as a transaction writes them.
    function _payoutOutputs(Payout memory p) internal view returns (bytes memory) {
        // A payout script is a standard output, at most 34 bytes, so its length fits one byte.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 scriptLength = uint8(p.payee.length);
        return abi.encodePacked(_le64(DEPOSIT_UNIT + p.connectorValue), scriptLength, p.payee, bytes8(0), ANCHOR_SCRIPT);
    }

    function _payoutTxid(Payout memory p) internal view returns (bytes32) {
        bytes memory raw =
            abi.encodePacked(VERSION_3, bytes1(0x02), p.depositTxid, bytes4(0), bytes1(0), SEQUENCE_FINAL);
        raw = abi.encodePacked(raw, p.connectorTxid, bytes4(0), bytes1(0), _le32(p.wait));
        raw = abi.encodePacked(raw, bytes1(0x02), _payoutOutputs(p), bytes4(0));
        return _hash256(raw);
    }

    /// @dev BIP-341 signature hash of a payout's deposit input, spent by its key path with
    ///      SIGHASH_DEFAULT.
    function _payoutSighash(bytes32 outputKeyX, Payout memory p) internal view returns (bytes32) {
        // Sighash epoch, SIGHASH_DEFAULT, version 3, lock time 0.
        bytes memory signed = abi.encodePacked(bytes2(0x0000), VERSION_3, bytes4(0));
        signed =
            abi.encodePacked(signed, sha256(abi.encodePacked(p.depositTxid, bytes4(0), p.connectorTxid, bytes4(0))));
        signed = abi.encodePacked(signed, sha256(abi.encodePacked(_le64(DEPOSIT_UNIT), _le64(p.connectorValue))));
        signed = abi.encodePacked(
            signed, sha256(abi.encodePacked(TAPROOT_SCRIPT_PREFIX, outputKeyX, TAPROOT_SCRIPT_PREFIX, p.connectorKey))
        );
        signed = abi.encodePacked(signed, sha256(abi.encodePacked(SEQUENCE_FINAL, _le32(p.wait))));
        // The outputs, then a key-path spend with no annex, of input 0.
        signed = abi.encodePacked(signed, sha256(_payoutOutputs(p)), bytes1(0x00), bytes4(0));
        return sha256(abi.encodePacked(SIGHASH_TAG, SIGHASH_TAG, signed));
    }

    /// @dev BIP-341 signature hash of a challenge: SIGHASH_SINGLE with SIGHASH_ANYONECANPAY, so
    ///      it covers its own input, the claim connector spent by the committee's path, and the
    ///      burn output beside it, and nothing else.
    function _challengeSighash(bytes32 outputKeyX, bytes32 claimTxid, bytes32 claimConnector)
        internal
        view
        returns (bytes32)
    {
        // Sighash epoch, the hash type, version 3, lock time 0, and a script-path spend with no annex.
        bytes memory signed = abi.encodePacked(bytes1(0x00), CHALLENGE_SIGHASH, VERSION_3, bytes4(0), bytes1(0x02));
        // The input itself: the claim connector.
        signed = abi.encodePacked(
            signed, claimTxid, bytes4(0), _le64(COIN_VALUE), TAPROOT_SCRIPT_PREFIX, claimConnector, SEQUENCE_FINAL
        );
        signed = abi.encodePacked(signed, sha256(abi.encodePacked(_le64(CHALLENGE_BURN), BURN_SCRIPT)));
        // The leaf, key version 0, and no code separator.
        signed = abi.encodePacked(signed, _leafHash(_challengeLeaf(outputKeyX)), bytes1(0x00), SEQUENCE_FINAL);
        return sha256(abi.encodePacked(SIGHASH_TAG, SIGHASH_TAG, signed));
    }

    // -------------------- Internal: scripts and keys --------------------

    /// @dev A wait of `blocks`, then the key: the payout paths and the ticket's path.
    function _waitLeaf(uint16 blocks, bytes32 key) internal pure returns (bytes memory) {
        // OP_CHECKSEQUENCEVERIFY, OP_DROP, a push of 32 bytes, the key, OP_CHECKSIG.
        return abi.encodePacked(_scriptNumber(blocks), bytes3(0xb27520), key, bytes1(0xac));
    }

    /// @dev The claim connector's challenge path: the committee's key alone.
    function _challengeLeaf(bytes32 outputKeyX) internal pure returns (bytes memory) {
        // A push of 32 bytes, the key, OP_CHECKSIG.
        return abi.encodePacked(bytes1(0x20), outputKeyX, bytes1(0xac));
    }

    function _leafHash(bytes memory script) internal pure returns (bytes32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return sha256(abi.encodePacked(LEAF_TAG, LEAF_TAG, LEAF_VERSION, uint8(script.length), script));
    }

    /// @dev A branch hashes its two children in byte order.
    function _branch(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b
            ? sha256(abi.encodePacked(BRANCH_TAG, BRANCH_TAG, a, b))
            : sha256(abi.encodePacked(BRANCH_TAG, BRANCH_TAG, b, a));
    }

    /// @dev The x-only output key of a Taproot output with the unspendable internal key and the
    ///      tree `root`, given the product of its tweak and the generator, which is confirmed.
    function _tweakedKey(bytes32 root, uint256[2] calldata hint) internal view returns (bytes32) {
        uint256 tweak = uint256(sha256(abi.encodePacked(TWEAK_TAG, TWEAK_TAG, UNSPENDABLE_X, root)));
        if (tweak >= Secp256k1Lib.N || !Secp256k1Lib.isProduct(Secp256k1Lib.GX, 0, tweak, hint[0], hint[1])) {
            revert ChallengeGraph__BadHint();
        }
        Secp256k1Lib.Jacobian memory sum = Secp256k1Lib.Jacobian({x: UNSPENDABLE_X, y: UNSPENDABLE_Y, z: 1});
        Secp256k1Lib.addAffine(sum, hint[0], hint[1]);
        (bool isInfinity, uint256 x,) = Secp256k1Lib.toAffine(sum);
        if (isInfinity) revert ChallengeGraph__BadHint();
        return bytes32(x);
    }

    function _word(bytes memory data, uint256 index) internal pure returns (bytes32 w) {
        assembly ("memory-safe") {
            w := mload(add(add(data, 0x20), mul(index, 32)))
        }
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

    function _hash256(bytes memory raw) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(sha256(raw)));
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
