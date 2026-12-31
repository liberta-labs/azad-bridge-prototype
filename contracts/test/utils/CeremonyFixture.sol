// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {Vm} from "forge-std/Vm.sol";
import {Ceremony} from "../../src/Ceremony.sol";
import {StubEmitter} from "../../src/StubEmitter.sol";
import {StubWithdrawalSet} from "../../src/StubWithdrawalSet.sol";
import {ICeremony} from "../../src/interfaces/ICeremony.sol";
import {ISelection} from "../../src/interfaces/ISelection.sol";
import {ITransactionSet} from "../../src/interfaces/ITransactionSet.sol";
import {BlobBook} from "./BlobBook.sol";
import {StubDraw} from "./StubDraw.sol";

/// @dev Deploys the contracts the way the signing fixture expects them and plays the signers'
///      parts from that fixture. The fixture holds real MuSig2 output for committees of the
///      one-month cut: 5 seats and 2 standbys, with ranks 0 to 4 as the seats. The ceremony is
///      built beside a stand-in for Selection that hands it the places a test seats; a test of the
///      two contracts together deploys Selection in its place.
abstract contract CeremonyFixture is Test {
    using stdJson for string;

    uint16 internal constant SEATS = 5;
    uint16 internal constant STANDBYS = 2;
    uint256 internal constant PLACES = 7;
    uint256 internal constant SEAT_SET = 0x1f;
    uint256 internal constant ALL_RANKS = 0x7f;

    uint64 internal constant MIN_EPOCH_TIME = 600;
    uint64 internal constant TICK = 36;
    uint64 internal constant REVEAL_WINDOW = 120;
    uint64 internal constant OFFCHAIN_TIME = 120;
    uint64 internal constant NONCE_TIME = 120;
    uint64 internal constant SIGNATURE_TIME = 60;
    uint64 internal constant FINISH_TIME = 60;
    uint32 internal constant BATCH_CAP = 2;
    uint64 internal constant OPEN_GAS = 200_000;
    /// @dev How many epochs the ceremony keeps the records of.
    uint32 internal constant RECORD_EPOCHS = 4;

    uint256 internal constant SEAT_REWARD = 100 ether;
    uint256 internal constant POOL_REWARD = 20 ether;
    uint256 internal constant STANDBY_REWARD = 10 ether;
    /// @dev The ready pool's size the ceremony is built with. At 2 or more every standby is asked
    ///      in a round's first nonce phase; a test of the pool sets less before `_deploy`.
    uint16 internal readyPool = 3;
    /// @dev The finish window's length the ceremony is built with; a test sets another before
    ///      `_deploy`.
    uint64 internal finishTime = FINISH_TIME;
    /// @dev Whether the ceremony is built to leave a batch to its committee's word before it takes the
    ///      batch's signatures in full. Off, as for a bridge version whose committees give no word; a
    ///      test of the wait sets it before `_deploy`.
    bool internal wordFirst;

    string internal json;
    /// @dev The claim value every fixture request carries: a recipient address as a 32-byte word.
    bytes32 internal claim;
    Ceremony internal ceremony;
    /// @dev The contract the ceremony draws its places from: `draw`, unless a test deploys
    ///      Selection itself.
    ISelection internal selection;
    StubDraw internal draw;
    /// @dev The signature checks, with the blobs the signers of these tests post in.
    BlobBook internal checks;
    StubWithdrawalSet internal transactions;
    /// @dev The transaction set the ceremony is built with: `transactions`, unless a test wraps it.
    ITransactionSet internal transactionSet;
    StubEmitter internal emitter;

    /// @dev The miner of each rank of an epoch, which claimed and revealed its solution, and the key it
    ///      signs with.
    mapping(uint64 epoch => address[]) internal minerOf;
    mapping(uint64 epoch => uint256[]) internal minerKeyOf;
    /// @dev The entry behind each rank of an epoch, which comes with its key wherever that is handed in.
    mapping(uint64 epoch => ISelection.Entry[]) internal entryOf;
    /// @dev The key behind each place of each epoch, by rank: its prefix and its x coordinate.
    mapping(uint64 epoch => uint8[]) internal keyPrefixOf;
    mapping(uint64 epoch => bytes32[]) internal keyXOf;

    // -------------------- Deployment and mining --------------------

    /// @dev What a standby that was not removed earns at `rank`: the pool reward in the ready pool's
    ///      places, the first `readyPool` after the seats, and the standby reward after them.
    function _standbyReward(uint256 rank) internal view returns (uint256) {
        return rank < uint256(SEATS) + readyPool ? POOL_REWARD : STANDBY_REWARD;
    }

    function _deploy() internal {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(_fixtureFile());
        claim = json.readBytes32(".claim");
        address at = json.readAddress(".ceremony");
        assertEq(block.chainid, json.readUint(".chainId"));

        checks = new BlobBook();
        transactions = new StubWithdrawalSet(
            uint64(json.readUint(".config.depositUnit")),
            uint64(json.readUint(".config.ticket")),
            uint64(json.readUint(".config.dustLimit")),
            json.readBytesArray(".config.operatorScripts"),
            json.readBytes32(".config.verifierKey"),
            uint16(json.readUint(".config.waitingBlocks"))
        );
        // The transaction set derives the messages of an accused partial signature, and of a
        // mint, only for a committee whose connector key it holds.
        for (uint256 i = 0; vm.keyExistsJson(json, string.concat(".connectors[", vm.toString(i), "]")); i++) {
            string memory entry = string.concat(".connectors[", vm.toString(i), "]");
            transactions.registerConnector(
                json.readBytes32(string.concat(entry, ".outputKey")),
                json.readUint(string.concat(entry, ".hintX")),
                json.readUint(string.concat(entry, ".hintY"))
            );
        }
        transactionSet = _wrapTransactions(transactions);
        emitter = new StubEmitter(at);
        selection = _deploySelection(at);
        deployCodeTo("Ceremony.sol:Ceremony", abi.encode(_params()), at);
        ceremony = Ceremony(at);
    }

    /// @dev The signed rounds the tests play out.
    function _fixtureFile() internal pure virtual returns (string memory) {
        return "test/fixtures/ceremony.json";
    }

    /// @dev The contract the ceremony at `at` draws its places from: the stand-in, unless a test
    ///      deploys Selection.
    function _deploySelection(address at) internal virtual returns (ISelection) {
        draw = new StubDraw(at);
        return ISelection(address(draw));
    }

    /// @dev The transaction set to build the ceremony with, given the fixture's. A test that needs
    ///      another answer to `openBatch` returns a wrapper.
    function _wrapTransactions(StubWithdrawalSet set) internal virtual returns (ITransactionSet) {
        return set;
    }

    function _params() internal view returns (ICeremony.Params memory) {
        return ICeremony.Params({
            selection: selection,
            checks: checks,
            transactions: transactionSet,
            emitter: emitter,
            seats: SEATS,
            standbys: STANDBYS,
            offchainTime: OFFCHAIN_TIME,
            nonceTime: NONCE_TIME,
            signatureTime: SIGNATURE_TIME,
            finishTime: finishTime,
            batchCap: BATCH_CAP,
            openGas: OPEN_GAS,
            seatReward: SEAT_REWARD,
            poolReward: POOL_REWARD,
            standbyReward: STANDBY_REWARD,
            readyPool: readyPool,
            keptShareBps: 5000,
            recordEpochs: RECORD_EPOCHS,
            wordFirst: wordFirst
        });
    }

    /// @dev Seats the places of `epoch` on the stand-in so that rank r holds the fixture's key r
    ///      for that epoch, each place with a miner of its own. An epoch the fixture has no keys for
    ///      gets keys of its own, which none of the fixture's signatures are made with.
    function _seat(uint64 epoch) internal {
        string memory keys = string.concat(".keys.epoch", vm.toString(epoch));
        bool fixtureKeys = vm.keyExistsJson(json, keys);
        ISelection.Entry[] memory entries = new ISelection.Entry[](PLACES);
        uint8[] memory prefixes = new uint8[](PLACES);
        bytes32[] memory xs = new bytes32[](PLACES);
        for (uint256 rank = 0; rank < PLACES; rank++) {
            uint256 minerKey = 0xA11CE00000 + uint256(epoch) * 0x100 + rank;
            address who = vm.addr(minerKey);
            uint8 prefix;
            bytes32 x;
            if (fixtureKeys) {
                bytes memory key = json.readBytes(string.concat(keys, "[", vm.toString(rank), "]"));
                prefix = uint8(key[0]);
                assembly ("memory-safe") {
                    x := mload(add(key, 0x21))
                }
            } else {
                Vm.Wallet memory wallet = vm.createWallet(uint256(keccak256(abi.encode("fixture key", epoch, rank))));
                prefix = wallet.publicKeyY % 2 == 0 ? 0x02 : 0x03;
                x = bytes32(wallet.publicKeyX);
            }
            entries[rank] = ISelection.Entry({
                solutionHash: keccak256(abi.encode("fixture solution", epoch, rank)),
                miner: who,
                keyRoot: keccak256(abi.encode("fixture key list", epoch, rank)),
                // forge-lint: disable-next-line(unsafe-typecast)
                claimNumber: uint64(rank + 1)
            });
            (prefixes[rank], xs[rank]) = (prefix, x);
            minerOf[epoch].push(who);
            minerKeyOf[epoch].push(minerKey);
            entryOf[epoch].push(entries[rank]);
            keyPrefixOf[epoch].push(prefix);
            keyXOf[epoch].push(x);
        }
        draw.setDrawn(epoch, entries, prefixes, xs);
    }

    /// @dev Starts the protocol and opens the ceremony of epoch 1, a mining period later.
    function _openFirstEpoch() internal {
        ceremony.start();
        _seat(1);
        vm.warp(vm.getBlockTimestamp() + MIN_EPOCH_TIME + REVEAL_WINDOW);
        ceremony.advance();
    }

    /// @dev Seats the next epoch and opens its ceremony.
    function _openNextEpoch() internal {
        _seat(ceremony.ceremonyEpoch() + 1);
        ceremony.advance();
    }

    function _queue(uint256 fixtureRequest) internal returns (uint256) {
        return ceremony.request(claim, _request(fixtureRequest));
    }

    // -------------------- Fixture access --------------------

    function _request(uint256 i) internal view returns (bytes memory) {
        return json.readBytes(string.concat(".requests[", vm.toString(i), "]"));
    }

    function _path(string memory round, string memory field) internal pure returns (string memory) {
        return string.concat(".rounds.", round, ".", field);
    }

    function _nonces(string memory round, uint256 rank) internal view returns (bytes memory) {
        return json.readBytes(string.concat(_path(round, "nonces"), "[", vm.toString(rank), "]"));
    }

    function _partials(string memory round, uint256 rank) internal view returns (bytes memory) {
        return json.readBytes(string.concat(_path(round, "partials"), "[", vm.toString(rank), "]"));
    }

    /// @dev The round's final signatures, in increasing order of message.
    function _finalItems(string memory round) internal view returns (bytes memory) {
        return json.readBytes(_path(round, "finalItems"));
    }

    /// @dev The final signatures of the request with ID `id` among those of `round`, in the
    ///      order of the request's messages. This is how a depositor or a minter picks them out
    ///      of the ceremony's log: by the messages the transaction set works out, never by
    ///      position. The tests queue fixture requests from 0 in order, so request `id` is
    ///      fixture request `id`.
    function _itemsOf(string memory round, uint256 id) internal view returns (bytes memory picked) {
        bytes memory items = _finalItems(round);
        bytes32[] memory signed = transactions.messages(_outputKey(round), id, claim, _request(id));
        for (uint256 t = 0; t < signed.length; t++) {
            uint256 at = type(uint256).max;
            for (uint256 i = 0; i < items.length / 128 && at == type(uint256).max; i++) {
                if (bytes32(_slice(items, i * 128, 32)) == signed[t]) at = i;
            }
            require(at != type(uint256).max, "the round has no signature for a message of the request");
            picked = bytes.concat(picked, _slice(items, at * 128, 128));
        }
    }

    function _outputKey(string memory round) internal view returns (bytes32) {
        return json.readBytes32(_path(round, "outputKey"));
    }

    function _sortedRanks(string memory round) internal view returns (uint16[] memory ranks) {
        uint256[] memory raw = json.readUintArray(_path(round, "sortedRanks"));
        ranks = new uint16[](raw.length);
        for (uint256 i = 0; i < raw.length; i++) {
            ranks[i] = _rank(raw[i]);
        }
    }

    function _hints(string memory round) internal view returns (uint256[] memory hints) {
        bytes32[] memory raw = json.readBytes32Array(_path(round, "hints"));
        hints = new uint256[](raw.length);
        for (uint256 i = 0; i < raw.length; i++) {
            hints[i] = uint256(raw[i]);
        }
    }

    // -------------------- The signers' parts --------------------

    /// @dev A rank as the contract takes it. Ranks in these tests are below 7.
    function _rank(uint256 rank) internal pure returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(rank);
    }

    /// @dev The bitmap of `ranks`.
    function _setOf(uint16[] memory ranks) internal pure returns (uint256 set) {
        for (uint256 i = 0; i < ranks.length; i++) {
            set |= uint256(1) << ranks[i];
        }
    }

    function _epoch() internal view returns (uint64) {
        return ceremony.ceremonyEpoch();
    }

    function _state() internal view returns (ICeremony.State memory) {
        return ceremony.stateOf(ceremony.ceremonyEpoch());
    }

    function _postNonces(string memory round, uint256 rank) internal {
        _postNonces(rank, _nonces(round, rank));
    }

    function _postNonces(uint256 rank, bytes memory nonces) internal {
        _postNonces(rank, _blob(nonces));
    }

    /// @dev `rank` posts its nonces in the blob with versioned hash `blobHash`.
    function _postNonces(uint256 rank, bytes32 blobHash) internal {
        _carry(blobHash);
        uint64 epoch = _epoch();
        uint16 round = _state().round;
        vm.prank(minerOf[epoch][rank]);
        ceremony.postNonces(epoch, round, _rank(rank), blobHash);
    }

    function _postPartials(string memory round, uint256 rank) internal {
        _postPartials(rank, _partials(round, rank));
    }

    function _postPartials(uint256 rank, bytes memory signatures) internal {
        _postPartials(rank, _blob(signatures));
    }

    /// @dev `rank` posts its partial signatures in the blob with versioned hash `blobHash`.
    function _postPartials(uint256 rank, bytes32 blobHash) internal {
        _carry(blobHash);
        uint64 epoch = _epoch();
        uint16 round = _state().round;
        vm.prank(minerOf[epoch][rank]);
        ceremony.postPartialSignatures(epoch, round, _rank(rank), blobHash);
    }

    /// @dev Writes a blob whose data starts with `data`, which the calls that follow carry, and returns
    ///      its versioned hash.
    function _blob(bytes memory data) internal returns (bytes32 blobHash) {
        blobHash = checks.write(data);
        _carry(blobHash);
    }

    /// @dev Has the calls that follow carry the blob with versioned hash `blobHash`, and no other.
    function _carry(bytes32 blobHash) internal {
        bytes32[] memory hashes = new bytes32[](1);
        hashes[0] = blobHash;
        vm.blobhashes(hashes);
    }

    /// @dev Every signer in `ranks` posts its nonces of `round`.
    function _postNoncesOf(string memory round, uint256 ranks) internal {
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (ranks & (uint256(1) << rank) != 0) _postNonces(round, rank);
        }
    }

    function _postPartialsOf(string memory round, uint256 ranks) internal {
        for (uint256 rank = 0; rank < PLACES; rank++) {
            if (ranks & (uint256(1) << rank) != 0) _postPartials(round, rank);
        }
    }

    function _aggregateKey(string memory round) internal {
        uint16[] memory ranks = _sortedRanks(round);
        ceremony.aggregateKey(_epoch(), _committee(_epoch(), ranks, _hints(round)));
    }

    /// @dev What aggregating the key of `ranks` of an epoch takes, with `hints` for them.
    function _committee(uint64 epoch, uint16[] memory ranks, uint256[] memory hints)
        internal
        view
        returns (ICeremony.CommitteeKeys memory)
    {
        return ICeremony.CommitteeKeys({
            sortedRanks: ranks, hints: hints, signers: _signers(epoch, ranks), keys: _keys(epoch, ranks)
        });
    }

    /// @dev The keys of `ranks` of an epoch, in the same order: an empty one for a rank the epoch
    ///      has no place for.
    function _keys(uint64 epoch, uint16[] memory ranks) internal view virtual returns (ISelection.Key[] memory keys) {
        keys = new ISelection.Key[](ranks.length);
        for (uint256 i = 0; i < ranks.length; i++) {
            if (ranks[i] >= keyXOf[epoch].length) continue;
            keys[i] = ISelection.Key({
                prefix: keyPrefixOf[epoch][ranks[i]], x: keyXOf[epoch][ranks[i]], proof: new bytes32[](0)
            });
        }
    }

    /// @dev The entries behind `ranks` of an epoch, in the same order: an empty one for a rank the
    ///      epoch has no place for.
    function _signers(uint64 epoch, uint16[] memory ranks) internal view returns (ISelection.Entry[] memory entries) {
        entries = new ISelection.Entry[](ranks.length);
        for (uint256 i = 0; i < ranks.length; i++) {
            entries[i] = _entry(epoch, ranks[i]);
        }
    }

    /// @dev The entry behind one rank of an epoch, or an empty one for a rank it has no place for.
    function _entry(uint64 epoch, uint256 rank) internal view returns (ISelection.Entry memory entry) {
        if (rank < entryOf[epoch].length) entry = entryOf[epoch][rank];
    }

    /// @dev Posts the round's final signatures with the committee's key data, which the contract
    ///      uses only when it does not hold that key yet.
    function _submitFinal(string memory round) internal {
        uint16[] memory ranks = _sortedRanks(round);
        ceremony.submitFinal(_epoch(), _finalItems(round), _committee(_epoch(), ranks, _hints(round)));
    }

    /// @dev Posts final signatures with no key data, as a caller does once the key is stored.
    function _submitFinalWithoutKey(uint64 epoch, bytes memory items) internal {
        ceremony.submitFinal(epoch, items, _noCommittee());
    }

    /// @dev What a caller hands in for a committee whose key is stored.
    function _noCommittee() internal pure returns (ICeremony.CommitteeKeys memory committee) {}

    /// @dev An accusation of the nonce `rank` posted for message `index`.
    function _nonceAccusation(uint256 rank, uint256 index, bytes memory nonce)
        internal
        pure
        returns (ICeremony.NonceAccusation memory)
    {
        return ICeremony.NonceAccusation({rank: _rank(rank), index: index, nonce: nonce, opening: ""});
    }

    /// @dev Accuses the one nonce `rank` posted for an epoch's heartbeat.
    function _accuseNonce(uint64 epoch, uint256 rank, bytes memory nonce) internal {
        ceremony.accuseNonce(epoch, _nonceAccusation(rank, 0, nonce));
    }

    /// @dev Moves the clock just past the current phase's deadline.
    function _passDeadline() internal {
        vm.warp(_state().phaseEnd + 1);
    }

    // -------------------- Accusations --------------------

    function _slice(bytes memory data, uint256 from, uint256 size) internal pure returns (bytes memory out) {
        out = new bytes(size);
        for (uint256 i = 0; i < size; i++) {
            out[i] = data[from + i];
        }
    }

    /// @dev An accusation against the partial signature `rank` posted for message `index`, in blobs the
    ///      test wrote, which need no opening.
    /// @param nonceRounds For each committee member in rank order, the fixture round its posted
    ///        nonce comes from
    /// @param posted What the accused posted as its partial signatures
    /// @param fixtureRequest The fixture request the message belongs to; unused for a heartbeat
    function _accusation(
        uint256 members,
        string[] memory nonceRounds,
        uint256 rank,
        uint256 index,
        bytes memory posted,
        uint256 fixtureRequest
    ) internal view returns (ICeremony.PartialAccusation memory accusation) {
        accusation.rank = _rank(rank);
        accusation.index = index;
        accusation.signer = entryOf[_epoch()][rank];
        uint16[] memory ranks = new uint16[](1);
        ranks[0] = _rank(rank);
        accusation.key = _keys(_epoch(), ranks)[0];
        accusation.s = bytes32(_slice(posted, index * 32, 32));
        accusation.nonceOpenings = new bytes[](SEATS);
        uint256 position = 0;
        for (uint256 member = 0; member < PLACES; member++) {
            if (members & (uint256(1) << member) == 0) continue;
            bytes memory nonces = _nonces(nonceRounds[position], member);
            accusation.nonces = bytes.concat(accusation.nonces, _slice(nonces, index * 66, 66));
            position++;
        }
        if (ceremony.stateOf(_epoch()).batchCount != 0) {
            accusation.depositor = address(this);
            accusation.claim = claim;
            accusation.request = _request(fixtureRequest);
        }
    }

    function _sameRound(string memory round) internal pure returns (string[] memory rounds) {
        rounds = new string[](SEATS);
        for (uint256 i = 0; i < SEATS; i++) {
            rounds[i] = round;
        }
    }
}
