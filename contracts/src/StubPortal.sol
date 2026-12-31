// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {StubBridgedToken} from "./StubBridgedToken.sol";
import {StubWithdrawalSet} from "./StubWithdrawalSet.sol";
import {IBitcoinHeaders} from "./interfaces/IBitcoinHeaders.sol";
import {ICeremony} from "./interfaces/ICeremony.sol";
import {ISignatureChecks} from "./interfaces/ISignatureChecks.sol";
import {BitcoinMerkleLib} from "./libraries/BitcoinMerkleLib.sol";
import {BitcoinTxLib} from "./libraries/BitcoinTxLib.sol";

/// @title StubPortal
/// @notice STUB. Stands in for the L1 portal. It mints the bridged test token when a deposit a
///         committee signed for has confirmed on Bitcoin, and runs the withdrawal side of the stub:
///         a user locks a unit of the token, an operator pays the user on Bitcoin and proves it,
///         and the operator picks the deposit it will claim. The token goes to an address the
///         request names in public, where the real portal sends a message to Aztec that carries a
///         claim hash.
/// @dev The mint and withdrawal logic lives here and not in the ceremony contract, which holds
///      nothing specific to a bridge version (SPEC.md rule 26). This contract belongs to the same
///      bridge version as StubWithdrawalSet, and deploys the token it mints.
///
///      Anyone can ask for a mint. Three things are checked, and none is taken on the caller's
///      word:
///
///      - The request is the one the ceremony contract holds under that number.
///      - A committee signed for it. The ceremony contract checks an epoch's final signatures
///        without knowing which request each is for, so that is settled here: this contract
///        works the request's messages out from the request and the committee key of the epoch
///        that completed for it, and the caller passes that committee's signature for each one.
///        So a mint needs the committee to have signed exactly the transactions the request
///        describes. Working them out needs the committee's connector key on the transaction
///        set.
///      - The deposit is on Bitcoin. The deposit transaction's ID follows from the request and
///        the committee key, and the caller proves that ID is in a block the header source
///        counts enough confirmations for.
///
///      The deposit transaction carries the request's claim value and its ID, so no other
///      request shares its transaction ID, and each transaction ID mints once. The claim value
///      of this bridge version is the recipient's address.
///
///      A withdrawal (SPEC.md section 5.6):
///
///      - A user locks one deposit unit of the token and names a Bitcoin output script and a fee
///        in satoshis. The operator that serves it pays the script one unit less that fee.
///      - Any registered operator may reserve an open request. The first to reserve it has
///        RESERVATION_TIME to prove its payment. Once that runs out, any other operator may
///        reserve it, and the operator that let it run out never can again.
///      - The user may cancel and take the tokens back whenever the request is not reserved.
///      - The operator proves its payment: a Bitcoin transaction, in a block with enough
///        confirmations, that pays the script and carries the withdrawal's tag in a data output.
///        The tag names the operator, so a payment counts only for the operator that made it,
///        and never for the next one to reserve. Each payment counts once. The locked tokens are
///        then burned.
///      - The operator then claims one minted deposit that nobody has claimed. The stub verifier
///        reads that match: an operator's claim on Bitcoin without one is cancelled.
contract StubPortal {
    // -------------------- Errors --------------------
    error StubPortal__InvalidParams();
    error StubPortal__WrongRequest();
    error StubPortal__NotSigned(uint256 id, uint64 epoch);
    error StubPortal__TooFewConfirmations(uint256 have, uint256 needed);
    error StubPortal__NotInBlock();
    error StubPortal__AlreadyMinted(bytes32 depositTxid);
    error StubPortal__BadScript();
    error StubPortal__FeeTooHigh(uint64 fee);
    error StubPortal__NotOperator(address caller);
    error StubPortal__NotOwner(uint256 id);
    error StubPortal__NotOpen(uint256 id);
    error StubPortal__Reserved(uint256 id, uint64 until);
    error StubPortal__Blocked(uint256 id, uint16 operator);
    error StubPortal__NotReservedByCaller(uint256 id);
    error StubPortal__PaymentUsed(bytes32 paymentTxid);
    error StubPortal__PaymentMissing(uint256 id);
    error StubPortal__NotPaidByCaller(uint256 id);
    error StubPortal__AlreadyClaimed(uint256 id);
    error StubPortal__DepositNotMinted(bytes32 depositTxid);
    error StubPortal__DepositClaimed(bytes32 depositTxid);
    error StubPortal__TransferFailed();

    // -------------------- Events --------------------
    event Minted(uint256 indexed id, bytes32 indexed depositTxid, address indexed recipient, uint256 amount);
    event WithdrawalRequested(uint256 indexed id, address indexed owner, bytes script, uint64 fee);
    event WithdrawalReserved(uint256 indexed id, uint16 indexed operator, uint64 until);
    /// @notice The operator let its reservation of the withdrawal run out, and may not reserve
    ///         it again. Logged by the next reservation of that withdrawal, which is when the
    ///         portal records it.
    event OperatorBlocked(uint256 indexed id, uint16 indexed operator);
    event WithdrawalCancelled(uint256 indexed id);
    event WithdrawalPaid(uint256 indexed id, uint16 indexed operator, bytes32 paymentTxid);
    event DepositClaimed(bytes32 indexed depositTxid, uint16 indexed operator, uint256 indexed withdrawalId);

    // -------------------- Types --------------------

    /// @notice A deposit request and the epoch that signed for it.
    /// @param id The request's ID: its position in the ceremony contract's queue
    /// @param epoch The epoch that completed with the request in its batch
    /// @param depositor The address that posted the request
    /// @param claim The request's claim value: the recipient's address as a 32-byte word
    /// @param request The request's data
    struct Deposit {
        uint256 id;
        uint64 epoch;
        address depositor;
        bytes32 claim;
        bytes request;
    }

    /// @notice Where a transaction is on Bitcoin.
    /// @param blockHash The hash of the block it is in, in the byte order Bitcoin hashes it in
    /// @param index Its position in that block, from zero
    /// @param proof The Merkle sibling at every level, from the transaction up to below the root
    struct Inclusion {
        bytes32 blockHash;
        uint256 index;
        bytes32[] proof;
    }

    /// @notice Where a withdrawal request stands.
    enum Status {
        None,
        Open,
        Paid,
        Cancelled
    }

    /// @notice A withdrawal request.
    /// @param owner The address that locked the tokens, which gets them back on a cancel
    /// @param fee What the operator keeps, in satoshis: it pays the user one unit less this
    /// @param status Where the request stands
    /// @param reservedUntil The last moment the current reservation holds; zero before any
    /// @param reservedBy The operator holding or last holding a reservation
    /// @param claimed Whether the operator that paid it has claimed a deposit for it
    /// @param blocked The operators that let a reservation of it run out, as a bitmap
    /// @param script The Bitcoin output script the user is paid to
    struct Withdrawal {
        address owner;
        uint64 fee;
        Status status;
        uint64 reservedUntil;
        uint16 reservedBy;
        bool claimed;
        uint256 blocked;
        bytes script;
    }

    /// @notice The operator that claimed a deposit, and the withdrawal it paid.
    struct Claim {
        bool claimed;
        uint16 operator;
        uint256 withdrawalId;
    }

    // -------------------- Constants --------------------
    /// @dev The script of a payment's data output up to the tag: OP_RETURN, then a push of 32 bytes.
    bytes2 internal constant TAG_SCRIPT_PREFIX = 0x6a20;
    bytes internal constant TAG_DOMAIN = "azad-btc/withdrawal/v2";
    /// @dev A final signature as the ceremony contract logs it: its message, r, s, and the y
    ///      coordinate of R.
    uint256 internal constant SIGNATURE_SIZE = 128;

    // -------------------- Immutables --------------------
    ICeremony public immutable CEREMONY;
    StubWithdrawalSet public immutable TRANSACTIONS;
    ISignatureChecks public immutable CHECKS;
    IBitcoinHeaders public immutable HEADERS;
    StubBridgedToken public immutable TOKEN;
    /// @notice The number of confirmations a deposit or a payment needs before it counts.
    uint256 public immutable MIN_CONFIRMATIONS;
    /// @notice What one deposit mints and one withdrawal locks, in satoshis, the token's smallest unit.
    uint256 public immutable DEPOSIT_UNIT;
    /// @notice The smallest Bitcoin output nodes relay, in satoshis. A withdrawal pays at least this.
    uint256 public immutable DUST_LIMIT;
    /// @notice How long a reservation holds, in seconds.
    uint64 public immutable RESERVATION_TIME;

    // -------------------- State --------------------
    /// @notice Whether a deposit transaction has minted.
    mapping(bytes32 depositTxid => bool) public minted;
    /// @notice The operator that claimed a deposit, if one has.
    mapping(bytes32 depositTxid => Claim) public claimOf;
    /// @notice Whether a Bitcoin payment has been counted for a withdrawal.
    mapping(bytes32 paymentTxid => bool) public paymentUsed;
    /// @notice The number of withdrawal requests ever made.
    uint256 public withdrawalCount;

    mapping(uint256 id => Withdrawal) internal _withdrawals;
    /// @dev STUB: the operators' addresses, in the order of the transaction set's operators.
    address[] internal _operators;
    /// @dev Each operator's position in that order, plus one; zero for any other address.
    mapping(address operator => uint256) internal _operatorSlot;

    // -------------------- Constructor --------------------
    /// @param ceremony The ceremony contract whose epochs decide which committee signed for a
    ///        request. Its transaction set must be a StubWithdrawalSet
    /// @param headers The source of Bitcoin block headers
    /// @param minConfirmations The number of confirmations a deposit or a payment needs
    /// @param operators STUB: the operators' addresses, one for each operator of the transaction set
    /// @param reservationTime How long a reservation holds, in seconds
    constructor(
        ICeremony ceremony,
        IBitcoinHeaders headers,
        uint256 minConfirmations,
        address[] memory operators,
        uint64 reservationTime
    ) {
        CEREMONY = ceremony;
        TRANSACTIONS = StubWithdrawalSet(address(ceremony.TRANSACTIONS()));
        CHECKS = ceremony.CHECKS();
        if (minConfirmations == 0 || reservationTime == 0 || operators.length != TRANSACTIONS.operatorCount()) {
            revert StubPortal__InvalidParams();
        }
        for (uint256 i = 0; i < operators.length; i++) {
            if (operators[i] == address(0) || _operatorSlot[operators[i]] != 0) revert StubPortal__InvalidParams();
            _operators.push(operators[i]);
            _operatorSlot[operators[i]] = i + 1;
        }
        HEADERS = headers;
        MIN_CONFIRMATIONS = minConfirmations;
        DEPOSIT_UNIT = TRANSACTIONS.DEPOSIT_UNIT();
        DUST_LIMIT = TRANSACTIONS.DUST_LIMIT();
        RESERVATION_TIME = reservationTime;
        TOKEN = new StubBridgedToken(address(this), 0);
    }

    // -------------------- Deposits --------------------

    /// @notice Mints one deposit unit of the test token to the recipient a request names, once
    ///         its deposit has confirmed on Bitcoin.
    /// @dev Anyone may call it. The token always goes to the request's recipient, whoever calls.
    /// @param deposit The request and the epoch that signed for it
    /// @param signatures The committee's final signature for each of the request's messages, in
    ///        the order of those messages: the message, r, s, and the y coordinate of R, 32 bytes
    ///        each
    /// @param inclusion Where the deposit transaction is on Bitcoin
    /// @return depositTxid The deposit transaction's ID, in the byte order Bitcoin hashes it in
    function mint(Deposit calldata deposit, bytes calldata signatures, Inclusion calldata inclusion)
        external
        returns (bytes32 depositTxid)
    {
        bytes32 outputKeyX = _signedKey(deposit, signatures);
        depositTxid = TRANSACTIONS.depositTransactionId(outputKeyX, deposit.id, deposit.claim, deposit.request);
        _checkInclusion(depositTxid, inclusion);

        if (minted[depositTxid]) revert StubPortal__AlreadyMinted(depositTxid);
        minted[depositTxid] = true;

        // The transaction set only accepts a claim value that is a non-zero address.
        address recipient = address(uint160(uint256(deposit.claim)));
        TOKEN.mint(recipient, DEPOSIT_UNIT);
        emit Minted(deposit.id, depositTxid, recipient, DEPOSIT_UNIT);
    }

    /// @dev Reverts unless the epoch completed with the request in its batch, the request is the
    ///      one the ceremony contract holds there, and `signatures` are its committee's, one over
    ///      each of the request's messages. Returns that committee's output key.
    ///
    ///      Only a completed epoch counts. A committee whose epoch failed may have signed too, and its
    ///      batch then went to another committee with another key. How the epoch ended does not matter
    ///      here: this contract works every message out and checks every signature itself.
    function _signedKey(Deposit calldata deposit, bytes calldata signatures)
        internal
        view
        returns (bytes32 outputKeyX)
    {
        ICeremony.SignedBatch memory batch = CEREMONY.signedBatch(deposit.epoch);
        if (deposit.id < batch.first || deposit.id >= batch.first + batch.count) {
            revert StubPortal__NotSigned(deposit.id, deposit.epoch);
        }
        // The ceremony contract finds a request through its epoch's batch, so the batch comes
        // first.
        bytes32 held = keccak256(abi.encode(deposit.depositor, deposit.claim, keccak256(deposit.request)));
        if (CEREMONY.requestHash(deposit.epoch, deposit.id) != held) revert StubPortal__WrongRequest();

        outputKeyX = batch.outputKeyX;
        bytes32[] memory signed = TRANSACTIONS.messages(outputKeyX, deposit.id, deposit.claim, deposit.request);
        if (signatures.length != signed.length * SIGNATURE_SIZE) {
            revert StubPortal__NotSigned(deposit.id, deposit.epoch);
        }
        for (uint256 i = 0; i < signed.length; i++) {
            if (bytes32(signatures[i * SIGNATURE_SIZE:i * SIGNATURE_SIZE + 32]) != signed[i]) {
                revert StubPortal__NotSigned(deposit.id, deposit.epoch);
            }
        }
        if (CHECKS.firstInvalidFinal(outputKeyX, signatures) != signed.length) {
            revert StubPortal__NotSigned(deposit.id, deposit.epoch);
        }
    }

    // -------------------- Withdrawals --------------------

    /// @notice Locks one deposit unit of the caller's tokens and asks for it to be paid out on
    ///         Bitcoin.
    /// @param script The Bitcoin output script to pay: key hash, script hash, SegWit version 0 or Taproot
    /// @param fee What the operator keeps, in satoshis. The payment is one unit less this, and
    ///        must still be an output nodes relay
    /// @return id The withdrawal's number
    function requestWithdrawal(bytes calldata script, uint64 fee) external returns (uint256 id) {
        if (!_isStandardScript(script)) revert StubPortal__BadScript();
        if (uint256(fee) + DUST_LIMIT > DEPOSIT_UNIT) revert StubPortal__FeeTooHigh(fee);
        id = withdrawalCount++;
        Withdrawal storage w = _withdrawals[id];
        w.owner = msg.sender;
        w.fee = fee;
        w.status = Status.Open;
        w.script = script;
        TOKEN.lock(msg.sender, DEPOSIT_UNIT);
        emit WithdrawalRequested(id, msg.sender, script, fee);
    }

    /// @notice Gives the locked tokens back. Only the owner may, and only while no reservation holds.
    /// @param id The withdrawal's number
    function cancelWithdrawal(uint256 id) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.owner != msg.sender) revert StubPortal__NotOwner(id);
        if (w.status != Status.Open) revert StubPortal__NotOpen(id);
        if (block.timestamp <= w.reservedUntil) revert StubPortal__Reserved(id, w.reservedUntil);
        w.status = Status.Cancelled;
        // Tokens this contract minted itself, so the transfer cannot call into another contract.
        bool sent = TOKEN.transfer(msg.sender, DEPOSIT_UNIT);
        if (!sent) revert StubPortal__TransferFailed();
        emit WithdrawalCancelled(id);
    }

    /// @notice Reserves an open withdrawal for the calling operator for RESERVATION_TIME.
    /// @dev When the reservation before this one ran out, the operator that held it is blocked
    ///      from reserving this withdrawal again, and the caller may not be that operator.
    /// @param id The withdrawal's number
    function reserve(uint256 id) external {
        uint16 operator = _operatorOf(msg.sender);
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert StubPortal__NotOpen(id);
        uint64 until = w.reservedUntil;
        if (until != 0) {
            if (block.timestamp <= until) revert StubPortal__Reserved(id, until);
            uint16 lapsed = w.reservedBy;
            w.blocked |= uint256(1) << lapsed;
            emit OperatorBlocked(id, lapsed);
        }
        if (w.blocked & (uint256(1) << operator) != 0) revert StubPortal__Blocked(id, operator);
        until = uint64(block.timestamp) + RESERVATION_TIME;
        w.reservedBy = operator;
        w.reservedUntil = until;
        emit WithdrawalReserved(id, operator, until);
    }

    /// @notice Proves the calling operator has paid a withdrawal it holds the reservation of, and
    ///         burns the locked tokens.
    /// @param id The withdrawal's number
    /// @param payment The Bitcoin payment, serialized without witnesses
    /// @param inclusion Where the payment is on Bitcoin
    function provePayment(uint256 id, bytes calldata payment, Inclusion calldata inclusion) external {
        uint16 operator = _operatorOf(msg.sender);
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Open) revert StubPortal__NotOpen(id);
        if (w.reservedUntil == 0 || w.reservedBy != operator || block.timestamp > w.reservedUntil) {
            revert StubPortal__NotReservedByCaller(id);
        }

        // A transaction with both outputs `_pays` needs is longer than 64 bytes, the size of an
        // inner node of a block's Merkle tree, so a proof cannot pass such a node off as a payment.
        bytes32 paymentTxid = BitcoinTxLib.txid(payment);
        if (paymentUsed[paymentTxid]) revert StubPortal__PaymentUsed(paymentTxid);
        _checkInclusion(paymentTxid, inclusion);
        if (!_pays(payment, keccak256(w.script), DEPOSIT_UNIT - w.fee, keccak256(_tagScript(id, operator)))) {
            revert StubPortal__PaymentMissing(id);
        }

        paymentUsed[paymentTxid] = true;
        w.status = Status.Paid;
        TOKEN.burn(DEPOSIT_UNIT);
        emit WithdrawalPaid(id, operator, paymentTxid);
    }

    /// @notice Picks the deposit the calling operator will claim on Bitcoin, for a withdrawal it
    ///         paid. The stub verifier cancels a claim the portal has no such match for.
    /// @param withdrawalId The withdrawal the operator paid
    /// @param depositTxid The deposit to claim, in the byte order Bitcoin hashes it in
    function claimDeposit(uint256 withdrawalId, bytes32 depositTxid) external {
        uint16 operator = _operatorOf(msg.sender);
        Withdrawal storage w = _withdrawals[withdrawalId];
        if (w.status != Status.Paid || w.reservedBy != operator) revert StubPortal__NotPaidByCaller(withdrawalId);
        if (w.claimed) revert StubPortal__AlreadyClaimed(withdrawalId);
        if (!minted[depositTxid]) revert StubPortal__DepositNotMinted(depositTxid);
        if (claimOf[depositTxid].claimed) revert StubPortal__DepositClaimed(depositTxid);
        w.claimed = true;
        claimOf[depositTxid] = Claim({claimed: true, operator: operator, withdrawalId: withdrawalId});
        emit DepositClaimed(depositTxid, operator, withdrawalId);
    }

    // -------------------- Views --------------------

    /// @notice A withdrawal request.
    function withdrawal(uint256 id) external view returns (Withdrawal memory) {
        return _withdrawals[id];
    }

    /// @notice The 32 bytes a payment of withdrawal `id` by `operator` carries in its data output.
    /// @dev They name the chain and this contract as well, so a payment for another deployment
    ///      never counts here. They name the operator, so the next operator to reserve a
    ///      withdrawal cannot prove the payment of one whose reservation ran out. An operator
    ///      holds at most one reservation of a withdrawal, so the pair names one reservation.
    /// @param id The withdrawal's number
    /// @param operator The paying operator's position in the transaction set's operators
    function withdrawalTag(uint256 id, uint16 operator) public view returns (bytes32) {
        return sha256(abi.encodePacked(TAG_DOMAIN, block.chainid, address(this), id, operator));
    }

    /// @notice The number of operators.
    function operatorCount() external view returns (uint256) {
        return _operators.length;
    }

    /// @notice STUB: an operator's address, by its position in the transaction set's operators.
    function operatorAddress(uint256 index) external view returns (address) {
        return _operators[index];
    }

    // -------------------- Internal --------------------

    function _operatorOf(address caller) internal view returns (uint16) {
        uint256 slot = _operatorSlot[caller];
        if (slot == 0) revert StubPortal__NotOperator(caller);
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(slot - 1);
    }

    /// @dev Reverts unless `txid` is in a block the header source counts enough confirmations for.
    function _checkInclusion(bytes32 txid, Inclusion calldata inclusion) internal view {
        uint256 have = HEADERS.confirmations(inclusion.blockHash);
        if (have < MIN_CONFIRMATIONS) revert StubPortal__TooFewConfirmations(have, MIN_CONFIRMATIONS);
        if (!BitcoinMerkleLib.verify(HEADERS.merkleRoot(inclusion.blockHash), txid, inclusion.index, inclusion.proof)) {
            revert StubPortal__NotInBlock();
        }
    }

    function _tagScript(uint256 id, uint16 operator) internal view returns (bytes memory) {
        return abi.encodePacked(TAG_SCRIPT_PREFIX, withdrawalTag(id, operator));
    }

    /// @dev Whether a payment has an output of at least `amount` to the script hashing to
    ///      `scriptHash`, and an output whose script hashes to `tagHash`.
    function _pays(bytes calldata payment, bytes32 scriptHash, uint256 amount, bytes32 tagHash)
        internal
        pure
        returns (bool)
    {
        BitcoinTxLib.Output[] memory outs = BitcoinTxLib.outputs(payment);
        bool paid;
        bool tagged;
        for (uint256 i = 0; i < outs.length; i++) {
            if (outs[i].scriptHash == scriptHash && outs[i].value >= amount) paid = true;
            if (outs[i].scriptHash == tagHash) tagged = true;
        }
        return paid && tagged;
    }

    /// @dev Key hash, script hash, SegWit version 0 key hash or script hash, or Taproot.
    function _isStandardScript(bytes calldata s) internal pure returns (bool) {
        if (s.length == 25) {
            return s[0] == 0x76 && s[1] == 0xa9 && s[2] == 0x14 && s[23] == 0x88 && s[24] == 0xac;
        }
        if (s.length == 23) return s[0] == 0xa9 && s[1] == 0x14 && s[22] == 0x87;
        if (s.length == 22) return s[0] == 0x00 && s[1] == 0x14;
        if (s.length == 34) return (s[0] == 0x00 || s[0] == 0x51) && s[1] == 0x20;
        return false;
    }
}
