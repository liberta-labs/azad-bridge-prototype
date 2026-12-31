// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {Script} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {ISelection} from "../src/interfaces/ISelection.sol";

/// @title HelperConfig
/// @notice The settings of a deployment, chosen by the chain the script runs on. Only test
///         chains are listed, so the script cannot deploy anywhere else.
/// @dev The operators and the stub verifier are STUB stand-ins. Their output scripts, Ethereum
///      addresses and key are read from a file the TypeScript clients write, so the contracts and
///      the clients build the same transactions: for a local chain, stand-ins whose keys anyone
///      can derive; for a public testnet, keys from the run's own seed phrase.
///
///      A settings file can change the figures of the chain's settings for one deployment
///      (`_readSettingsFile`), and no address or key.
contract HelperConfig is Script {
    using stdJson for string;

    // -------------------- Errors --------------------
    error HelperConfig__ChainNotSupported(uint256 chainId);
    /// @notice The settings file holds a table or a key the scripts do not know: `name`.
    error HelperConfig__UnknownSetting(string name);
    /// @notice The settings file gives the key `name` a value above `most`, the largest its setting holds.
    error HelperConfig__SettingTooLarge(string name, uint256 value, uint256 most);
    /// @notice A draw makes `signerPicks` picks, fewer than its `places`: the seats and the standby places.
    error HelperConfig__TooFewPicks(uint256 signerPicks, uint256 places);
    /// @notice A finish window lasts `finishTime` seconds, more than `most`: the minimum epoch time and
    ///         two reveal windows.
    error HelperConfig__FinishWindowTooLong(uint256 finishTime, uint256 most);

    // -------------------- Types --------------------

    /// @param name What the network is called in logs and in the Makefile
    /// @param seats The number of committee seats in every epoch
    /// @param standbys The number of standby places in every epoch
    /// @param selection The timing and difficulty settings of the selection contract
    /// @param offchainTime How long, in seconds, the seats have to sign off-chain
    /// @param nonceTime The length of a nonce phase, in seconds
    /// @param signatureTime The length of a signature phase, in seconds
    /// @param finishTime The length of a finish window, in seconds
    /// @param batchCap The most deposit requests one epoch signs for
    /// @param openGas The gas the transaction set is given to open a batch
    /// @param seatReward STUB amount of tAZAD, in its smallest units, a committee member earns in a completed epoch
    /// @param poolReward STUB amount of tAZAD, in its smallest units, a standby in a place of the
    ///        ready pool earns in a completed epoch
    /// @param standbyReward STUB amount of tAZAD, in its smallest units, a standby in a later place
    ///        earns in a completed epoch
    /// @param readyPool How many standbys, after the seats, an on-chain round's first nonce phase
    ///        asks to post nonces
    /// @param keptShareBps The share of each batch's places kept for the ceremony's kept queue, in
    ///        basis points
    /// @param recordEpochs How many epochs the ceremony contract keeps an epoch's records
    /// @param depositUnit The fixed deposit size, in satoshis
    /// @param ticket The value of each operator's ticket, in satoshis
    /// @param dustLimit The smallest output Bitcoin nodes relay, in satoshis
    /// @param operatorScripts STUB: the stand-in operators' output scripts
    /// @param operatorAddresses STUB: the stand-in operators' Ethereum addresses, in the same order
    /// @param verifierKey STUB: the stub verifier's x-only key
    /// @param waitingBlocks How many Bitcoin blocks a claim waits before its payout
    /// @param reservationTime How long a withdrawal reservation holds, in seconds
    /// @param headerRelayer STUB: the one address the header source trusts for Bitcoin headers
    /// @param minConfirmations The confirmations a deposit or a payment needs before it counts
    struct NetworkConfig {
        string name;
        uint16 seats;
        uint16 standbys;
        ISelection.Params selection;
        uint64 offchainTime;
        uint64 nonceTime;
        uint64 signatureTime;
        uint64 finishTime;
        uint32 batchCap;
        uint64 openGas;
        uint256 seatReward;
        uint256 poolReward;
        uint256 standbyReward;
        uint16 readyPool;
        uint16 keptShareBps;
        uint32 recordEpochs;
        uint64 depositUnit;
        uint64 ticket;
        uint64 dustLimit;
        bytes[] operatorScripts;
        address[] operatorAddresses;
        bytes32 verifierKey;
        uint16 waitingBlocks;
        uint64 reservationTime;
        address headerRelayer;
        uint256 minConfirmations;
    }

    // -------------------- Constants --------------------
    uint256 public constant ANVIL_CHAIN_ID = 31337;
    uint256 public constant HOODI_CHAIN_ID = 560048;
    uint256 public constant SEPOLIA_CHAIN_ID = 11155111;

    /// @dev Account 3 of Anvil's published development accounts, which the header relayer client
    ///      sends from on a local chain. Its key is public, so it is for a local chain only.
    address internal constant ANVIL_HEADER_RELAYER = 0x90F79bf6EB2c4f870365E785982E1f101E93b906;

    /// @dev The operators of a local chain, which anyone can derive.
    string internal constant STUB_OPERATORS_FILE = "script/config/stub-operators.json";
    /// @dev The operators of a public testnet run, written by "npm run testnet -- init". The
    ///      OPERATORS_FILE environment variable names another file in its place.
    string internal constant TESTNET_OPERATORS_FILE = "script/config/testnet-operators.json";

    /// @dev The repository's root, which a settings file's path starts from, as seen from this project's
    ///      folder.
    string internal constant REPOSITORY_ROOT = "../";
    /// @dev Every key a settings file can hold, with its table, for either stage. The bars around each
    ///      keep a part of a name from passing for the whole.
    string internal constant SETTING_NAMES = "|committee.seats|committee.standbys|committee.ready_pool"
        "|mining.min_epoch_time|mining.fill_goal|mining.late_fill_tick|mining.reveal_window|mining.power_window"
        "|mining.max_step_bps|mining.initial_difficulty|mining.credit_window|mining.seed_distance|mining.signer_picks"
        "|mining.check_in_window|mining.ring_epochs|mining.ranked_places"
        "|ceremony.offchain_time|ceremony.nonce_time|ceremony.signature_time|ceremony.finish_time|ceremony.batch_cap"
        "|ceremony.open_gas|ceremony.kept_share_bps|ceremony.record_epochs"
        "|bitcoin.deposit_unit|bitcoin.coin_value|bitcoin.challenge_burn|bitcoin.dust_limit|bitcoin.min_confirmations"
        "|bitcoin.payment_confirmations|bitcoin.failure_confirmations|bitcoin.first_wait_blocks"
        "|bitcoin.second_wait_blocks|bitcoin.proof_deadline_blocks|bitcoin.reservation_blocks|bitcoin.grace_blocks"
        "|bitcoin.ticket|bitcoin.waiting_blocks|bitcoin.reservation_time"
        "|operators.operators_per_request|operators.operator_places|operators.operator_difficulty"
        "|operators.circuit_lifetime|operators.max_in_flight|operators.copies_per_kept|operators.circuit_bond"
        "|operators.share|operators.reservation_bond|operators.first_bonds"
        "|circuit_check.draw_delay|circuit_check.seed_window|circuit_check.dispute_window|circuit_check.tables_bytes"
        "|portal.mint_window|portal.check_window|portal.blob_kept_time|portal.stale_tip_time"
        "|portal.min_reservation_time|rewards.seat_reward|rewards.pool_reward|rewards.standby_reward|";

    // -------------------- Functions --------------------

    /// @notice The settings for the chain the script is running on, with the figures of the settings
    ///         file in place of the chain's where one is named.
    /// @return config The settings
    function activeConfig() public view returns (NetworkConfig memory config) {
        if (block.chainid == ANVIL_CHAIN_ID) config = anvilConfig();
        else if (block.chainid == HOODI_CHAIN_ID) config = hoodiConfig();
        else if (block.chainid == SEPOLIA_CHAIN_ID) config = sepoliaConfig();
        else revert HelperConfig__ChainNotSupported(block.chainid);
        _applySettingsFile(config);
    }

    /// @notice A local Anvil chain, paired with Bitcoin regtest. The times are short, so a run on
    ///         a real clock takes minutes.
    function anvilConfig() public view returns (NetworkConfig memory config) {
        config = _anvilSettings();
        _readOperators(config, STUB_OPERATORS_FILE);
    }

    /// @notice Hoodi, paired with the public Bitcoin signet: the networks of build step 4, with
    ///         the default times and deposit unit of SPEC.md section 4.
    function hoodiConfig() public view returns (NetworkConfig memory config) {
        config = _hoodiSettings();
        _readOperators(config, vm.envOr("OPERATORS_FILE", string(TESTNET_OPERATORS_FILE)));
    }

    /// @notice Sepolia, with Hoodi's settings: the L1 of Aztec's public testnet, where the bridge
    ///         sits for runs with the private token (SPEC.md section 12, stage 2 build order step
    ///         7f).
    function sepoliaConfig() public view returns (NetworkConfig memory config) {
        config = _sepoliaSettings();
        _readOperators(config, vm.envOr("OPERATORS_FILE", string(TESTNET_OPERATORS_FILE)));
    }

    // -------------------- Internal --------------------

    /// @dev A local chain's settings, without the operators. A local chain's stage 2 settings
    ///      start from them (HelperConfigStage2).
    function _anvilSettings() internal view returns (NetworkConfig memory config) {
        config = _oneMonthCut();
        config.name = "anvil";
        config.selection.minEpochTime = 60;
        config.selection.fillGoal = 36;
        config.selection.lateFillTick = 6;
        // The local chain makes a block a second, so a claim made just before mining closes can
        // be revealed within a few.
        config.selection.revealWindow = 12;
        // The clients look at a local chain twice a second, so they mine faster than on Hoodi.
        config.selection.initialDifficulty = 20_000;
        // The local chain makes a block a second, so a draw's seed is stored a few seconds after
        // its opening and its check-ins close well inside the minimum epoch time.
        config.selection.checkInWindow = 20;
        config.offchainTime = 20;
        config.nonceTime = 20;
        config.signatureTime = 12;
        // Still far longer than a call takes to land, which is what the window is for.
        config.finishTime = 60;
        config.headerRelayer = ANVIL_HEADER_RELAYER;
        // Regtest blocks come every few seconds in a local run, so a short wait shows the rule.
        config.waitingBlocks = 2;
        config.reservationTime = 120;
    }

    /// @dev Hoodi's settings, without the operators. Hoodi's stage 2 settings start from them
    ///      (HelperConfigStage2).
    function _hoodiSettings() internal view returns (NetworkConfig memory config) {
        config = _oneMonthCut();
        config.name = "hoodi";
        config.headerRelayer = vm.envAddress("HEADER_RELAYER");
        // Signet makes a block about every ten minutes, so three blocks is about half an hour.
        config.waitingBlocks = 3;
        config.reservationTime = 1 hours;
    }

    /// @dev Sepolia's settings, which are Hoodi's: both make a block every 12 seconds and are
    ///      paired with the same Bitcoin networks.
    function _sepoliaSettings() internal view returns (NetworkConfig memory config) {
        config = _hoodiSettings();
        config.name = "sepolia";
    }

    /// @dev What the networks share: the committee size of the one-month cut, the default times,
    ///      the deposit unit, and the stand-in operators.
    function _oneMonthCut() internal view returns (NetworkConfig memory config) {
        config.seats = 5;
        config.standbys = 5;
        config.selection = ISelection.Params({
            minEpochTime: 600,
            fillGoal: 360,
            lateFillTick: 36,
            revealWindow: 120,
            powerWindow: 50,
            maxStepBps: 1000,
            // Low on purpose: the miners of these runs are the project's own clients, which try
            // a few hundred hashes a second each. At this difficulty they fill a ranking in the
            // first minutes of an epoch, and the contract adjusts it from there.
            initialDifficulty: 40_000,
            // Seats are drawn from credit (SPEC.md section 8, settled). A ranking's credit counts in
            // the two draws after it, so the first deposits come in the third epoch; a draw's seed
            // block is two blocks after its opening, and its picks are checked in for during two
            // minutes once its seed is stored, well inside the minimum epoch time. The rankings'
            // storage holds the fewest epochs the contract takes for that window, so a committee's
            // rewards are claimed before the second epoch after it opens. Each ranking has 8 places,
            // fewer than the 10 seats and standbys, so a draw from one ranking leaves places empty,
            // and one from a window of two can fill them all with room for some credit to be
            // cancelled.
            //
            // A draw makes as many picks as the design's does for its 20 seats and 10 standbys. With
            // only 16 credits live many picks land on one that was picked before, and it takes this
            // many for a draw to find 10 different ones all but always.
            creditWindow: 2,
            seedDistance: 2,
            signerPicks: 40,
            checkInWindow: 120,
            ringEpochs: 5,
            rankedPlaces: 8
        });
        config.offchainTime = 120;
        config.nonceTime = 120;
        // Ten blocks of a chain that makes one every 12 seconds. A member's partial signatures travel
        // in a blob, and on a public chain anyone can bid a block's blob space away from it. The phase
        // holds the signing and then several blocks more, in which a post that was outbid can be sent
        // again at a higher fee, and again.
        config.signatureTime = 120;
        // A backstop (SPEC.md section 8, settled): final signatures or a proven accusation end the
        // window at once.
        config.finishTime = 600;
        config.batchCap = 100;
        // The stage 1 transaction set opens a batch without reading or writing storage.
        config.openGas = 100_000;
        // 0.01 BTC.
        config.depositUnit = 1_000_000;
        // The design's split of an epoch's reward (SPEC.md section 8, settled): 85% to the seats, 8%
        // to the ready pool's places and 7% to the other standbys, here over the prototype's 5
        // seats, pool of 2 and 3 other standbys, of 300 tAZAD an epoch.
        config.seatReward = 51 ether;
        config.poolReward = 12 ether;
        config.standbyReward = 7 ether;
        // The prototype's pool (SPEC.md section 8, settled): the seats and 2 of the 5 standbys
        // post nonces in an on-chain round's first nonce phase, and the other 3 only when they
        // are called, so the runs show both.
        config.readyPool = 2;
        // SPEC.md section 8, settled: half of each batch is kept for private requests, which the
        // stage 2 transaction set puts in the kept queue. Stage 1's puts every request in the open
        // queue, which then takes the whole batch.
        config.keptShareBps = 5000;
        // The stub portal mints a deposit for as long as the records of the epoch that signed for it
        // are kept: eight days and a half, at the shortest epochs of a public chain.
        config.recordEpochs = 1024;
        // The smallest Taproot output nodes relay.
        config.ticket = 330;
        config.dustLimit = 546;
        config.waitingBlocks = 144;
        config.reservationTime = 1 hours;
        config.minConfirmations = 1;
    }

    /// @dev The operators' scripts and addresses, and the stub verifier's key, from a file.
    function _readOperators(NetworkConfig memory config, string memory path) internal view {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(path);
        config.operatorScripts = json.readBytesArray(".operatorScripts");
        config.operatorAddresses = json.readAddressArray(".operatorAddresses");
        config.verifierKey = json.readBytes32(".verifierKey");
    }

    /// @dev Puts the settings file's figures in place of the chain's, where a file is named, and
    ///      reverts where a draw makes fewer picks than its places or a finish window is too long. The
    ///      contracts hold a deployment to both rules, to the first only once mining starts.
    function _applySettingsFile(NetworkConfig memory config) internal view {
        string memory toml = _readSettingsFile();
        if (bytes(toml).length == 0) return;

        config.seats = _setting16(toml, "committee.seats", config.seats);
        config.standbys = _setting16(toml, "committee.standbys", config.standbys);
        config.readyPool = _setting16(toml, "committee.ready_pool", config.readyPool);
        _applyMining(toml, config.selection);
        config.offchainTime = _setting64(toml, "ceremony.offchain_time", config.offchainTime);
        config.nonceTime = _setting64(toml, "ceremony.nonce_time", config.nonceTime);
        config.signatureTime = _setting64(toml, "ceremony.signature_time", config.signatureTime);
        config.finishTime = _setting64(toml, "ceremony.finish_time", config.finishTime);
        config.batchCap = _setting32(toml, "ceremony.batch_cap", config.batchCap);
        config.openGas = _setting64(toml, "ceremony.open_gas", config.openGas);
        config.keptShareBps = _setting16(toml, "ceremony.kept_share_bps", config.keptShareBps);
        config.recordEpochs = _setting32(toml, "ceremony.record_epochs", config.recordEpochs);
        config.depositUnit = _setting64(toml, "bitcoin.deposit_unit", config.depositUnit);
        config.dustLimit = _setting64(toml, "bitcoin.dust_limit", config.dustLimit);
        config.minConfirmations = _setting256(toml, "bitcoin.min_confirmations", config.minConfirmations);
        config.ticket = _setting64(toml, "bitcoin.ticket", config.ticket);
        config.waitingBlocks = _setting16(toml, "bitcoin.waiting_blocks", config.waitingBlocks);
        config.reservationTime = _setting64(toml, "bitcoin.reservation_time", config.reservationTime);
        config.seatReward = _setting256(toml, "rewards.seat_reward", config.seatReward);
        config.poolReward = _setting256(toml, "rewards.pool_reward", config.poolReward);
        config.standbyReward = _setting256(toml, "rewards.standby_reward", config.standbyReward);

        uint256 places = uint256(config.seats) + config.standbys;
        if (places > config.selection.signerPicks) {
            revert HelperConfig__TooFewPicks(config.selection.signerPicks, places);
        }
        uint256 most = uint256(config.selection.minEpochTime) + 2 * uint256(config.selection.revealWindow);
        if (config.finishTime > most) revert HelperConfig__FinishWindowTooLong(config.finishTime, most);
    }

    /// @dev Puts the file's `mining` table in place of the selection settings it names. Both stages
    ///      have these settings.
    function _applyMining(string memory toml, ISelection.Params memory p) internal view {
        p.minEpochTime = _setting64(toml, "mining.min_epoch_time", p.minEpochTime);
        p.fillGoal = _setting64(toml, "mining.fill_goal", p.fillGoal);
        p.lateFillTick = _setting64(toml, "mining.late_fill_tick", p.lateFillTick);
        p.revealWindow = _setting64(toml, "mining.reveal_window", p.revealWindow);
        p.powerWindow = _setting16(toml, "mining.power_window", p.powerWindow);
        p.maxStepBps = _setting16(toml, "mining.max_step_bps", p.maxStepBps);
        p.initialDifficulty = _setting256(toml, "mining.initial_difficulty", p.initialDifficulty);
        p.creditWindow = _setting32(toml, "mining.credit_window", p.creditWindow);
        p.seedDistance = _setting16(toml, "mining.seed_distance", p.seedDistance);
        p.signerPicks = _setting16(toml, "mining.signer_picks", p.signerPicks);
        p.checkInWindow = _setting64(toml, "mining.check_in_window", p.checkInWindow);
        p.ringEpochs = _setting32(toml, "mining.ring_epochs", p.ringEpochs);
        p.rankedPlaces = _setting16(toml, "mining.ranked_places", p.rankedPlaces);
    }

    /// @dev The environment variable that names the settings file.
    function _settingsVariable() internal view virtual returns (string memory) {
        return "AZAD_SETTINGS";
    }

    /// @dev The text of the settings file, which the environment names by its path from the repository's
    ///      root; empty where it names none. The file is TOML, and a key it leaves out keeps the
    ///      chain's figure. Reverts on a table or a key that is not in `SETTING_NAMES`, since a
    ///      misspelled key would otherwise leave its setting unchanged with nobody told.
    ///
    ///      One file serves either stage, so a key that only the other stage has is taken and does
    ///      nothing.
    function _readSettingsFile() internal view returns (string memory toml) {
        string memory path = vm.envOr(_settingsVariable(), string(""));
        if (bytes(path).length == 0) return "";
        // forge-lint: disable-next-line(unsafe-cheatcode)
        toml = vm.readFile(string.concat(REPOSITORY_ROOT, path));
        string[] memory tables = vm.parseTomlKeys(toml, "$");
        for (uint256 i = 0; i < tables.length; i++) {
            _requireKnown(tables[i], string.concat("|", tables[i], "."));
            string[] memory keys = vm.parseTomlKeys(toml, string.concat(".", tables[i]));
            for (uint256 j = 0; j < keys.length; j++) {
                string memory name = string.concat(tables[i], ".", keys[j]);
                _requireKnown(name, string.concat("|", name, "|"));
            }
        }
    }

    /// @dev Reverts, naming `name`, unless `SETTING_NAMES` holds `search`.
    function _requireKnown(string memory name, string memory search) internal pure {
        if (vm.indexOf(SETTING_NAMES, search) == type(uint256).max) revert HelperConfig__UnknownSetting(name);
    }

    /// @dev The file's value for the key `name`, or `current` where the file does not have it. Reverts
    ///      on a value above `most`, which a narrower type would cut short.
    function _setting(string memory toml, string memory name, uint256 current, uint256 most)
        internal
        view
        returns (uint256 value)
    {
        string memory key = string.concat(".", name);
        if (!vm.keyExistsToml(toml, key)) return current;
        value = vm.parseTomlUint(toml, key);
        if (value > most) revert HelperConfig__SettingTooLarge(name, value, most);
    }

    /// @dev `_setting` for a setting of 8 bits.
    function _setting8(string memory toml, string memory name, uint8 current) internal view returns (uint8) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(_setting(toml, name, current, type(uint8).max));
    }

    /// @dev `_setting` for a setting of 16 bits.
    function _setting16(string memory toml, string memory name, uint16 current) internal view returns (uint16) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(_setting(toml, name, current, type(uint16).max));
    }

    /// @dev `_setting` for a setting of 32 bits.
    function _setting32(string memory toml, string memory name, uint32 current) internal view returns (uint32) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(_setting(toml, name, current, type(uint32).max));
    }

    /// @dev `_setting` for a setting of 64 bits.
    function _setting64(string memory toml, string memory name, uint64 current) internal view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(_setting(toml, name, current, type(uint64).max));
    }

    /// @dev `_setting` for a setting of a whole word.
    function _setting256(string memory toml, string memory name, uint256 current) internal view returns (uint256) {
        return _setting(toml, name, current, type(uint256).max);
    }
}
