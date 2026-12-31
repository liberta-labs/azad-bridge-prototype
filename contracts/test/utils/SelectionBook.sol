// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ISelection} from "../../src/interfaces/ISelection.sol";
import {DrawLib} from "../../src/libraries/DrawLib.sol";
import {PuzzleLib} from "../../src/libraries/PuzzleLib.sol";
import {KeyListBook} from "./KeyListBook.sol";

/// @dev What a client keeps of a Selection contract to know its entries: each claim's number, each
///      revealed entry by the word the contract keeps for it, and the list of keys behind each root
///      it revealed. The lists are read back as the contract's words, each looked up here, which is
///      how the clients read them too. It also works out where the picks of a draw land, apart from
///      the contract.
abstract contract SelectionBook is KeyListBook {
    /// @dev What a pick reads as for a credit no pick of a draw lands on.
    uint256 internal constant NOT_PICKED = type(uint256).max;

    /// @dev Each claim's number, by its epoch and hash.
    mapping(uint64 epoch => mapping(bytes32 claimHash => uint32)) internal claimNumberOf;
    /// @dev Each entry a reveal left, by its epoch and the word the contract keeps for it.
    mapping(uint64 epoch => mapping(bytes32 word => ISelection.Entry)) internal entryByWord;

    /// @dev The selection contract the book follows.
    function _book() internal view virtual returns (ISelection);

    /// @dev Claims one solution, from the account the next call comes from.
    function _sendClaim(uint64 epoch, bytes32 claimHash) internal {
        bytes32[] memory one = new bytes32[](1);
        one[0] = claimHash;
        _book().claim(epoch, one);
    }

    /// @dev Reveals one solution, from the account the next call comes from, standing for an
    ///      operator place when `asOperator` is true.
    function _sendReveal(
        uint64 epoch,
        uint256 nonce,
        address payout,
        bytes32 keyRoot,
        uint32 claimNumber,
        bool asOperator
    ) internal {
        ISelection.Solution[] memory one = new ISelection.Solution[](1);
        one[0] = ISelection.Solution({nonce: nonce, payout: payout, keyRoot: keyRoot, claimNumber: claimNumber});
        _book().reveal(epoch, one, asOperator);
    }

    /// @dev Records the claim just taken, whose number is the contract's latest.
    function _noteClaim(uint64 epoch, bytes32 claimHash) internal {
        claimNumberOf[epoch][claimHash] = _book().claimCount();
    }

    /// @dev The number of a claim of a solution by `miner`, or zero for one never noted.
    function _numberOf(uint64 epoch, uint256 nonce, address payout, address miner) internal view returns (uint32) {
        return claimNumberOf[epoch][PuzzleLib.claimHash(epoch, nonce, payout, miner)];
    }

    /// @dev A fresh list of keys for `miner`, one for each draw a credit counts in, and its root.
    function _newKeyRoot(address miner) internal returns (bytes32) {
        return _keyList(miner, _book().CREDIT_WINDOW());
    }

    /// @dev Records the entry a reveal of the epoch being mined may leave: with its root of keys
    ///      when it takes a ranking place, and without when it takes an operator place alone.
    function _noteEntry(uint64 epoch, uint256 nonce, address payout, address miner, bytes32 keyRoot)
        internal
        returns (ISelection.Entry memory entry)
    {
        entry = ISelection.Entry({
            solutionHash: PuzzleLib.solutionHash(_book().epochInfo(epoch).seed, epoch, payout, nonce),
            miner: miner,
            keyRoot: keyRoot,
            claimNumber: _numberOf(epoch, nonce, payout, miner)
        });
        entryByWord[epoch][wordOf(_book(), epoch, entry)] = entry;
        ISelection.Entry memory keyless = entry;
        keyless.keyRoot = bytes32(0);
        entryByWord[epoch][wordOf(_book(), epoch, keyless)] = keyless;
        // The keyed entry is kept in the book under its own word too.
        entry.keyRoot = keyRoot;
    }

    /// @dev An epoch's ranking, or its operator list, as the contract's words name the entries.
    function _listed(uint64 epoch, bool operators) internal view returns (ISelection.Entry[] memory entries) {
        bytes32[] memory words = _book().wordsOf(epoch, operators);
        entries = new ISelection.Entry[](words.length);
        for (uint256 i = 0; i < words.length; i++) {
            entries[i] = entryByWord[epoch][words[i]];
            require(entries[i].miner != address(0), "a place holds a word the book has no entry for");
        }
    }

    function _ranking(uint64 epoch) internal view returns (ISelection.Entry[] memory) {
        return _listed(epoch, false);
    }

    function _operatorList(uint64 epoch) internal view returns (ISelection.Entry[] memory) {
        return _listed(epoch, true);
    }

    function _entryAt(uint64 epoch, uint256 rank) internal view returns (ISelection.Entry memory) {
        return _listed(epoch, false)[rank];
    }

    /// @dev The entry behind one place of an epoch's committee: its credit's entry.
    function _drawnAt(uint64 epoch, uint256 rank) internal view returns (ISelection.Entry memory) {
        (uint64 from, uint256 place) = DrawLib.parts(_book().drawnCredits(epoch)[rank]);
        return _listed(from, false)[place];
    }

    /// @dev The key behind one place of an epoch's committee: its credit's key for that epoch.
    function _drawnKeyAt(uint64 epoch, uint256 rank) internal view returns (ISelection.Key memory) {
        uint64 credit = _book().drawnCredits(epoch)[rank];
        return _keyOfCredit(credit, _drawnAt(epoch, rank), epoch);
    }

    /// @dev The entries behind an epoch's committee, place by place.
    function _drawn(uint64 epoch) internal view returns (ISelection.Entry[] memory entries) {
        uint64[] memory credits = _book().drawnCredits(epoch);
        entries = new ISelection.Entry[](credits.length);
        for (uint256 rank = 0; rank < credits.length; rank++) {
            entries[rank] = _drawnAt(epoch, rank);
        }
    }

    /// @dev The credit each pick of the draw of `epoch` lands on when its seed is `seed`: a place of one
    ///      of the rankings of the credit window before it, or of all there are while those are fewer.
    function _picksWith(bytes32 seed, uint64 epoch) internal view returns (uint64[] memory credits) {
        uint64 window = _book().CREDIT_WINDOW();
        if (window > epoch - 1) window = epoch - 1;
        uint256 places = _book().RANKED_PLACES();
        credits = new uint64[](_book().SIGNER_PICKS());
        for (uint256 pick = 0; pick < credits.length; pick++) {
            uint256 random = uint256(keccak256(abi.encode(seed, pick)));
            // forge-lint: disable-next-line(unsafe-typecast)
            credits[pick] = DrawLib.credit(epoch - window + uint64(random % window), (random >> 128) % places);
        }
    }

    /// @dev The same for a draw whose seed is stored.
    function _picks(uint64 epoch) internal view returns (uint64[] memory) {
        return _picksWith(_book().drawInfo(epoch).seed, epoch);
    }

    /// @dev The pick `credit` counts at in a draw whose picks landed on `picked`: the first on it, or
    ///      NOT_PICKED.
    function _firstPick(uint64[] memory picked, uint64 credit) internal pure returns (uint256) {
        for (uint256 pick = 0; pick < picked.length; pick++) {
            if (picked[pick] == credit) return pick;
        }
        return NOT_PICKED;
    }

    /// @dev The check-in of `credit` for pick `pick` of the draw of `epoch`, with its entry and its key.
    function _checkInFor(uint64 epoch, uint256 pick, uint64 credit) internal view returns (ISelection.CheckIn memory) {
        ISelection.Entry memory entry = _entryOfCredit(credit, false);
        ISelection.Key memory key = _keyOfCredit(credit, entry, epoch);
        // forge-lint: disable-next-line(unsafe-typecast)
        return ISelection.CheckIn({pick: uint8(pick), entry: entry, key: key, y: _yOf(key)});
    }

    /// @dev The owner of `credit` checks in for the pick it counts at in the draw of `epoch`. A credit that
    ///      no pick lands on is left out. Returns whether one does.
    function _checkInCredit(uint64 epoch, uint64 credit) internal returns (bool) {
        uint256 pick = _firstPick(_picks(epoch), credit);
        if (pick == NOT_PICKED) return false;
        ISelection.CheckIn[] memory one = new ISelection.CheckIn[](1);
        one[0] = _checkInFor(epoch, pick, credit);
        vm.prank(one[0].entry.miner);
        _book().checkIn(epoch, one);
        return true;
    }

    /// @dev The entries of credits, signers' or operators', in the same order.
    function _entriesOf(uint64[] memory credits, bool operators)
        internal
        view
        returns (ISelection.Entry[] memory entries)
    {
        entries = new ISelection.Entry[](credits.length);
        // Each list is read once for the credits of its epoch that come together.
        ISelection.Entry[] memory listed;
        uint64 listedFrom;
        for (uint256 i = 0; i < credits.length; i++) {
            (uint64 from, uint256 place) = DrawLib.parts(credits[i]);
            if (i == 0 || from != listedFrom) {
                listed = _listed(from, operators);
                listedFrom = from;
            }
            entries[i] = listed[place];
        }
    }

    /// @dev The keys of signers' credits for the draw of `epoch`, with their paths, in the same order.
    function _keysOf(uint64[] memory credits, ISelection.Entry[] memory entries, uint64 epoch)
        internal
        view
        returns (ISelection.Key[] memory keys)
    {
        keys = new ISelection.Key[](credits.length);
        for (uint256 i = 0; i < credits.length; i++) {
            keys[i] = _keyOfCredit(credits[i], entries[i], epoch);
        }
    }

    /// @dev A signer's credit's key for the draw of `epoch`: the one at the draw's place in its list.
    function _keyOfCredit(uint64 credit, ISelection.Entry memory entry, uint64 epoch)
        internal
        view
        returns (ISelection.Key memory)
    {
        (uint64 from,) = DrawLib.parts(credit);
        // A draw at or before the ranking has no place in the list, and its key is an empty one.
        if (epoch <= from) return _keyAt(bytes32(0), 0);
        return _keyAt(entry.keyRoot, epoch - from - 1);
    }

    /// @dev The entry of a credit, signers' or operators'.
    function _entryOfCredit(uint64 credit, bool operators) internal view returns (ISelection.Entry memory) {
        (uint64 from, uint256 place) = DrawLib.parts(credit);
        return _listed(from, operators)[place];
    }
}

/// @dev The word Selection keeps for an entry of `epoch`, worked out from its layout: the prefix of
///      its solution hash, the number of its claim, and the low 184 bits of the digest of the epoch
///      and the entry. The prefix is 40 bits: one that says which target the hash is under, zero
///      for the signers' and one for the operators' alone, and below it the 39 bits of the hash
///      after the ones that target's difficulty makes zero.
function wordOf(ISelection selection, uint64 epoch, ISelection.Entry memory entry) view returns (bytes32) {
    uint256 digest = uint256(keccak256(abi.encode(epoch, entry))) & ((uint256(1) << 184) - 1);
    uint256 prefix = prefixOf(selection, epoch, entry.solutionHash);
    return bytes32((prefix << 216) | (uint256(entry.claimNumber) << 184) | digest);
}

/// @dev The prefix of a solution hash of `epoch`, as `wordOf` describes it. An epoch whose mining
///      has not opened has no difficulty, and every hash counts as under the signers' target.
function prefixOf(ISelection selection, uint64 epoch, bytes32 solutionHash) view returns (uint256 prefix) {
    ISelection.Epoch memory e = selection.epochInfo(epoch);
    bool forSigners = e.difficulty == 0 || uint256(solutionHash) < type(uint256).max / e.difficulty;
    prefix = (uint256(solutionHash) << (forSigners ? e.signerShift : e.operatorShift)) >> 217;
    if (!forSigners) prefix |= uint256(1) << 39;
}
