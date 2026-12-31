// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {IAztecRollup} from "../src/interfaces/IAztecMessages.sol";
import {ISelection} from "../src/interfaces/ISelection.sol";
import {HelperConfig} from "./HelperConfig.s.sol";

/// @title HelperConfigStage2
/// @notice The settings of a stage 2 deployment, chosen by the chain the script runs on, and on a
///         public testnet by whether the deployment is for stage 2's testnet run. Only test chains
///         are listed, so the script cannot deploy anywhere else.
/// @dev The committee, the selection settings, the ceremony's times, batch cap and rewards, the
///      dust limit and the relayer are stage 1's for the same chain (HelperConfig). On a local
///      chain the light client of Celestia's data roots trusts that relayer too, and on a public
///      testnet the address in CELESTIA_RELAYER. The rest are stage 2's: on a public testnet the
///      starting figures of SPEC.md section 8, and on a local chain the figures of the regtest run.
///      Stage 2's testnet run has waits and windows of its own, which are not the spec's
///      (`_testnetRunFigures`).
///
///      Every chain's figures are checked once they are final (`_checkFigures`), and a public
///      testnet's against two rules more (`_checkPublicFigures`). Figures that fail revert here, so
///      no deployment is made with them.
///
///      A settings file can change the figures of any of these deployments (`_withSettingsFile`), and
///      none of its addresses, its keys or its judge. The functions named `active...` take it, and the
///      others give the chain's own settings.
///
///      On a public testnet the mismatch judge checks SP1's proofs, with a copy of SP1's verifier that the
///      deploy script creates, and holds the keys of programs anyone can build again (SPEC.md
///      section 12, stage 2 build order step 7). On a local chain it is the STUB stand-in, since a
///      proof of a rebuild takes a rented GPU.
///
///      No operator is named here. Operators register themselves with the transaction set and
///      mine their places on each epoch's operator list (SPEC.md section 8, settled). STUB: the
///      token gives each address the tokens for an operator's first bonds once, in place of the
///      ETH bonds.
contract HelperConfigStage2 is HelperConfig {
    // -------------------- Errors --------------------
    error HelperConfigStage2__ChainNotSupported(uint256 chainId);
    /// @notice One of `AZTEC_ROLLUP` and `ZBTC_ADDRESS` is set without the other.
    error HelperConfigStage2__AztecHalfSet();
    /// @notice The mints of an epoch can open `opens` seconds after the epoch does, past `limit`
    ///         seconds: the part of a claim's first wait they have to open within, for an epoch signed
    ///         off-chain or for one that goes through one on-chain round.
    error HelperConfigStage2__MintOpensLate(uint256 opens, uint256 limit);
    /// @notice A deposit of an epoch that ended on its committee's word may mint up to `lastMint`
    ///         seconds after the epoch's blob was posted, which is not less than the `blobKeptTime`
    ///         seconds nodes keep the blob.
    error HelperConfigStage2__MintOutlastsBlobs(uint256 lastMint, uint256 blobKeptTime);
    /// @notice A public testnet's draw makes `signerPicks` picks, more than `most` for its seats.
    error HelperConfigStage2__TooManyPicks(uint256 signerPicks, uint256 most);
    /// @notice A public testnet's signature phase lasts `signatureTime` seconds, fewer than `least`.
    error HelperConfigStage2__SignaturePhaseTooShort(uint256 signatureTime, uint256 least);
    /// @notice No build of the reduced proof program is pinned for the settings' deposit unit
    ///         (`WITHDRAWAL_PROGRAM_KEY` or `TESTNET4_WITHDRAWAL_PROGRAM_KEY`), so a judge that checks
    ///         SP1's proofs has no settings.
    error HelperConfigStage2__ProgramNotPinned();
    /// @notice A draw makes `signerPicks` picks, fewer than its `places`: the seats and the standby places.
    error HelperConfigStage2__TooFewPicks(uint256 signerPicks, uint256 places);
    /// @notice A finish window lasts `finishTime` seconds, more than `most`: the minimum epoch time and
    ///         two reveal windows.
    error HelperConfigStage2__FinishWindowTooLong(uint256 finishTime, uint256 most);
    /// @notice A public testnet's deposit unit is `depositUnit` satoshis, and the reduced proof program
    ///         has a build for `PROGRAM_UNIT` and one for `TESTNET4_PROGRAM_UNIT` alone.
    error HelperConfigStage2__NoProgramForUnit(uint256 depositUnit);

    // -------------------- Types --------------------

    /// @param name What the network is called in logs and in the deployment record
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
    /// @param relayer STUB: the one address the header source and the stand-in mismatch judge trust
    /// @param celestiaRelayer STUB: the one address the light client of Celestia's data roots trusts
    /// @param depositUnit The fixed deposit size, in satoshis
    /// @param coinValue The value of the claim connector and of each proof coin, in satoshis
    /// @param dustLimit The smallest change output a deposit may have, in satoshis
    /// @param challengeBurn What a challenge burns, in satoshis
    /// @param firstWaitBlocks Bitcoin blocks the claim connector waits before the quick payout
    /// @param secondWaitBlocks Bitcoin blocks the proof connector waits before the slow payout
    /// @param proofDeadlineBlocks Bitcoin blocks an operator has for its proof once the first
    ///        waiting period is over
    /// @param circuitLifetime Ethereum blocks after its commit's draw block during which a circuit
    ///        may still be handed out
    /// @param operatorsPerRequest How many operators each request has
    /// @param operatorPlaces The number of places on each epoch's operator list, each an operator
    ///        credit
    /// @param operatorDifficulty The operators' difficulty of the first epoch
    /// @param firstBonds STUB: what the token's stand-in mint gives an address once, for an
    ///        operator's first bonds, in the token's units
    /// @param circuitBond The circuit bond, in the token's units
    /// @param maxInFlight The most commits of one operator that have not cleared
    /// @param copiesPerKept The copies an operator commits for each one kept
    /// @param drawDelay Ethereum blocks from a commit to the block that draws it
    /// @param seedWindow Ethereum blocks from the draw's block to the deadline for the seeds
    /// @param disputeWindow Ethereum blocks after the last posting during which a fault can be
    ///        proven
    /// @param tablesBytes The length of a circuit's encrypted tables, which the circuit code fixes
    /// @param minConfirmations The confirmations a deposit, or a spend of one, needs before it
    ///        counts
    /// @param failureConfirmations The confirmations a challenge and a cancel or timeout need
    ///        before a failed claim counts
    /// @param mintWindow Seconds from the end of the epoch that signed a request to its deadline
    /// @param checkWindow Seconds from the end of an epoch that ended on its committee's word until
    ///        its deposits mint
    /// @param blobKeptTime Seconds the chain's nodes keep a blob after its block. No contract takes
    ///        it: how long after its epoch's blob a deposit may mint is checked against it
    /// @param share The share of an operator's epoch bond behind each deposit it serves, in the
    ///        token's units
    /// @param reservationBond The bond an operator posts to reserve a withdrawal, in the token's
    ///        units
    /// @param staleTipTime Seconds the Bitcoin tip's time may be behind the Ethereum clock when a
    ///        reservation is made
    /// @param reservationBlocks Bitcoin blocks after the tip at a reservation until its deadline,
    ///        before the allowance for the tip's age
    /// @param graceBlocks Bitcoin blocks after a reservation's deadline during which its payment
    ///        still counts, with the bond going to the user
    /// @param minReservationTime Seconds after a reservation before which it never runs out
    /// @param paymentConfirmations The confirmations a withdrawal's payment needs before it counts
    /// @param sp1Judge Whether the mismatch judge checks SP1's proofs, with a copy of SP1's verifier
    ///        that the deploy script creates. False makes the judge the STUB stand-in.
    /// @param rebuildProgramKey The key of the program that rebuilds a circuit from its seed
    /// @param claimProgramKey The key of the program every circuit is built for, which an operator
    ///        proves when its claim is challenged
    /// @param aztecRollup The Aztec rollup zBTC lives on, or zero for a bridge with no private token
    /// @param zbtc zBTC's Aztec address, deployed with the gate's address that `DeployStage2.gateAddress`
    ///        gives; zero with no rollup
    /// @param expectedGate The gate's address zBTC was deployed with, which the deploy checks before it
    ///        creates anything; zero to skip the check
    struct Stage2Config {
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
        address relayer;
        address celestiaRelayer;
        uint64 depositUnit;
        uint64 coinValue;
        uint64 dustLimit;
        uint64 challengeBurn;
        uint16 firstWaitBlocks;
        uint16 secondWaitBlocks;
        uint16 proofDeadlineBlocks;
        uint64 circuitLifetime;
        uint8 operatorsPerRequest;
        uint16 operatorPlaces;
        uint256 operatorDifficulty;
        uint256 firstBonds;
        uint256 circuitBond;
        uint256 maxInFlight;
        uint256 copiesPerKept;
        uint64 drawDelay;
        uint64 seedWindow;
        uint64 disputeWindow;
        uint256 tablesBytes;
        uint256 minConfirmations;
        uint256 failureConfirmations;
        uint64 mintWindow;
        uint64 checkWindow;
        uint64 blobKeptTime;
        uint256 share;
        uint256 reservationBond;
        uint64 staleTipTime;
        uint64 reservationBlocks;
        uint64 graceBlocks;
        uint64 minReservationTime;
        uint256 paymentConfirmations;
        bool sp1Judge;
        bytes32 rebuildProgramKey;
        bytes32 claimProgramKey;
        IAztecRollup aztecRollup;
        bytes32 zbtc;
        address expectedGate;
    }

    // -------------------- Constants --------------------
    /// @dev How many times longer a testnet4 run's windows in Bitcoin blocks are than the signet run's.
    uint16 internal constant TESTNET4_WINDOW_FACTOR = 8;
    /// @dev Seconds per Ethereum block. A window counted in blocks only grows when a slot is
    ///      missed, so a deadline never comes sooner than the time it stands for.
    uint64 internal constant ETH_BLOCK_TIME = 12;
    /// @dev Seconds per Bitcoin block, on average: the time each block of a wait counted in Bitcoin
    ///      blocks is taken to stand for (`_checkFigures`), but in the testnet4 run's figures, whose
    ///      waits count more blocks for the same time (`_testnet4RunFigures`).
    uint64 internal constant BITCOIN_BLOCK_TIME = 600;
    /// @dev The mints of an epoch signed off-chain have to open within one part in this many of a
    ///      claim's first wait (`_checkFigures`).
    uint64 internal constant MINT_OPENS_WITHIN = 4;
    /// @dev The mints of an epoch that goes through one on-chain round have to open within one part
    ///      in this many of a claim's first wait (`_checkFigures`): the point of the wait at which a
    ///      challenger challenges a claim whatever else happened.
    uint64 internal constant ROUND_MINT_OPENS_WITHIN = 2;
    /// @dev The most picks a public testnet's draw makes for each seat (`_checkPublicFigures`).
    uint256 internal constant MAX_PICKS_PER_SEAT = 2;
    /// @dev The fewest of the chain's blocks a public testnet's signature phase lasts
    ///      (`_checkPublicFigures`).
    uint64 internal constant MIN_SIGNATURE_BLOCKS = 10;

    /// @dev The key of the rebuild program as `rust/scripts/build-programs.sh` builds it, inside the
    ///      Docker image of the SP1 release the project pins, so that anyone can build it again and
    ///      compare (rust/README.md). A mismatch proof has to be of the rebuild program built this way.
    ///
    ///      A key names one program, byte for byte, so it holds only for the sources it was built
    ///      from. `script/config/program-pins.json` lists each of the three keys here with those
    ///      sources and a fingerprint of them, to be worked out again whenever the tests run. A key
    ///      changes here and there together, after a new build. The file also pins the STUB claim
    ///      program, whose key no settings give to a judge.
    bytes32 internal constant REBUILD_PROGRAM_KEY = 0x00edb213c168b7c671d34f56b43c1b7556aa52b83501ad2b5f6a8c3a05dfe1d3;
    /// @dev The keys of the reduced proof program's two builds, one for each deposit unit it is built
    ///      with: `rust/scripts/build-programs.sh <folder>` builds it for `PROGRAM_UNIT`, and with
    ///      `testnet4-run` after the folder for `TESTNET4_PROGRAM_UNIT` (SPEC.md section 12, stage 2
    ///      build order steps 7b and 7i). A public testnet's circuits are built for the key of its
    ///      deposit unit's build, so an operator answers a challenge with a proof of that program
    ///      (`_pinProgram`).
    ///
    ///      Zero would stand for no pinned build, and `_pinProgram` reverts on it. The program reads
    ///      the contracts' storage by its layout, so a build from other sources than the present ones
    ///      can read slots these contracts never write, and an operator could then answer no
    ///      challenge with a proof of it.
    bytes32 internal constant WITHDRAWAL_PROGRAM_KEY =
        0x0055fceaaab0c66a9f977967b3fcf685d80d2f0175de9a2e01e5ae8479eb7c01;
    bytes32 internal constant TESTNET4_WITHDRAWAL_PROGRAM_KEY =
        0x003cdeddb3597ebc1db610558a2d4122cc2d1a7f7e5b59ddda88d15fac5255d6;
    /// @dev The deposit units, in satoshis, the two builds hold: `DEPOSIT_UNIT` in
    ///      `rust/circuit-check/withdrawal-check/src/settings.rs`, without its `testnet4-run` feature
    ///      and with it. A build proves no withdrawal of a deployment with another unit.
    uint64 internal constant PROGRAM_UNIT = 5_000_000;
    uint64 internal constant TESTNET4_PROGRAM_UNIT = 200_000;

    // -------------------- Functions --------------------

    /// @notice The stage 2 settings for the chain the script is running on, with the settings file's
    ///         figures where one is named. On a public testnet the judge takes the key of the
    ///         reduced proof program's build for the deposit unit (`_pinProgram`).
    /// @return config The settings of `anvilStage2Config`, `hoodiStage2Config` or
    ///         `sepoliaStage2Config`, with the file's
    function activeStage2Config() public view returns (Stage2Config memory config) {
        if (block.chainid == ANVIL_CHAIN_ID) return _withSettingsFile(anvilStage2Config(), BITCOIN_BLOCK_TIME);
        if (block.chainid == HOODI_CHAIN_ID) config = hoodiStage2Config();
        else if (block.chainid == SEPOLIA_CHAIN_ID) config = sepoliaStage2Config();
        else revert HelperConfigStage2__ChainNotSupported(block.chainid);
        config = _withSettingsFile(config, BITCOIN_BLOCK_TIME);
        _pinProgram(config);
    }

    /// @notice The settings of stage 2's testnet run, with the settings file's figures where one is
    ///         named. They exist for Hoodi and Sepolia: any other chain reverts.
    /// @return config The settings of `hoodiTestnetRunConfig` or `sepoliaTestnetRunConfig`, with the
    ///         file's
    function activeTestnetRunConfig() public view returns (Stage2Config memory config) {
        config = _withSettingsFile(_chainTestnetRunConfig(), BITCOIN_BLOCK_TIME);
        _pinProgram(config);
    }

    /// @notice A local Anvil chain, paired with Bitcoin regtest, with the figures of the regtest
    ///         run in `src/stage2Step4.ts`: waits and windows of a few blocks, so a run takes
    ///         minutes.
    /// @return config The settings
    function anvilStage2Config() public view returns (Stage2Config memory config) {
        config = _startingFigures(_anvilSettings());
        config.firstWaitBlocks = 3;
        config.secondWaitBlocks = 4;
        config.proofDeadlineBlocks = 5;
        config.drawDelay = 2;
        config.seedWindow = 64;
        config.disputeWindow = 4;
        config.circuitBond = 1_000_000;
        config.maxInFlight = 10;
        config.minConfirmations = 2;
        config.paymentConfirmations = 2;
        config.checkWindow = 30 seconds;
        // A local run can move the chain's clock forward past an epoch's deadlines, which leaves
        // the times in regtest's headers behind it.
        config.staleTipTime = 30 days;
        config.openGas = 8_000_000;
        // A short list, so the few operators of a local run fill it in the time a ranking takes.
        config.operatorPlaces = 10;
        _derivedFigures(config);
        _checkFigures(config, BITCOIN_BLOCK_TIME);
        _aztecSide(config);
    }

    /// @notice Hoodi, paired with the public Bitcoin signet or testnet4, with the starting figures
    ///         of SPEC.md section 8 and the mismatch judge that checks SP1's proofs.
    /// @return config The settings
    function hoodiStage2Config() public view returns (Stage2Config memory config) {
        config = _publicTestnetFigures(_hoodiSettings());
    }

    /// @notice Sepolia, with Hoodi's stage 2 settings: the L1 of Aztec's public testnet (SPEC.md
    ///         section 12, stage 2 build order step 7f), and the Aztec side `_aztecSide` reads.
    /// @return config The settings
    function sepoliaStage2Config() public view returns (Stage2Config memory config) {
        config = _publicTestnetFigures(_sepoliaSettings());
        _aztecSide(config);
    }

    /// @notice Stage 2's testnet run on Hoodi, signet and Celestia's Mocha (SPEC.md section 12,
    ///         stage 2 build order step 7): Hoodi's settings, with waits and windows of the run's
    ///         own in place of the starting figures of SPEC.md section 8, short enough that the
    ///         run's cases end in a day or two of signet's ten-minute blocks.
    /// @return config The settings
    function hoodiTestnetRunConfig() public view returns (Stage2Config memory config) {
        config = _testnetRunFigures(hoodiStage2Config());
    }

    /// @notice The same run with the bridge on Sepolia.
    /// @return config The settings
    function sepoliaTestnetRunConfig() public view returns (Stage2Config memory config) {
        config = _testnetRunFigures(sepoliaStage2Config());
    }

    /// @notice A run on testnet4, whose miners take a proof transaction (SPEC.md section 12, stage 2
    ///         build order steps 7f and 7i): the testnet run's settings on this chain, with a smaller
    ///         deposit and every window counted in Bitcoin blocks made longer, and then the settings
    ///         file's figures where one is named. The judge takes the key of the reduced proof
    ///         program's build for the deposit unit, so a challenged operator answers with a proof of
    ///         its paid withdrawal. Hoodi and Sepolia have it; any other chain reverts.
    /// @return config The settings
    function activeTestnet4RunConfig() public view returns (Stage2Config memory config) {
        config = _testnet4RunFigures(_chainTestnetRunConfig());
        config = _withSettingsFile(config, BITCOIN_BLOCK_TIME / TESTNET4_WINDOW_FACTOR);
        _pinProgram(config);
    }

    // -------------------- Internal --------------------

    /// @dev The testnet run's settings for the chain the script is running on, without a settings
    ///      file's figures. Any chain but Hoodi and Sepolia reverts.
    function _chainTestnetRunConfig() internal view returns (Stage2Config memory) {
        if (block.chainid == HOODI_CHAIN_ID) return hoodiTestnetRunConfig();
        if (block.chainid == SEPOLIA_CHAIN_ID) return sepoliaTestnetRunConfig();
        revert HelperConfigStage2__ChainNotSupported(block.chainid);
    }

    /// @dev Gives the judge of `config` the key of the reduced proof program's build for the
    ///      settings' deposit unit, which the program is built with. Settings whose judge is the
    ///      stand-in (STUB) are left as they are: their circuits are built for no program of SP1's.
    ///      Reverts where the program has no build for the unit, or no key of that build is pinned.
    function _pinProgram(Stage2Config memory config) internal pure {
        if (!config.sp1Judge) return;
        bytes32 key;
        if (config.depositUnit == PROGRAM_UNIT) key = WITHDRAWAL_PROGRAM_KEY;
        else if (config.depositUnit == TESTNET4_PROGRAM_UNIT) key = TESTNET4_WITHDRAWAL_PROGRAM_KEY;
        else revert HelperConfigStage2__NoProgramForUnit(config.depositUnit);
        if (key == bytes32(0)) revert HelperConfigStage2__ProgramNotPinned();
        config.claimProgramKey = key;
    }

    /// @dev The settings with the settings file's figures in place of those it names, checked again, or
    ///      as they are where no file is named (`_readSettingsFile`).
    ///
    ///      The figures that follow from others are worked out again from the file's: the ones sized
    ///      against the deposit unit where the file sets the unit (`_unitFigures`), and then
    ///      `_derivedFigures`. A key of the file for one of them has the last word.
    /// @param config The settings of a chain, final but for the file
    /// @param blockTime The seconds each block of a wait counted in Bitcoin blocks stands for, as
    ///        `_checkFigures` takes it
    /// @return The settings to deploy with
    function _withSettingsFile(Stage2Config memory config, uint256 blockTime)
        internal
        view
        returns (Stage2Config memory)
    {
        string memory toml = _readSettingsFile();
        if (bytes(toml).length == 0) return config;

        _applyCeremony(toml, config);
        _applyBridge(toml, config);
        _derivedFigures(config);
        config.recordEpochs = _setting32(toml, "ceremony.record_epochs", config.recordEpochs);
        config.operatorDifficulty = _setting256(toml, "operators.operator_difficulty", config.operatorDifficulty);
        config.firstBonds = _setting256(toml, "operators.first_bonds", config.firstBonds);

        if (block.chainid == ANVIL_CHAIN_ID) _checkFigures(config, blockTime);
        else _checkPublicFigures(config, blockTime);
        _checkContractRules(config);
        return config;
    }

    /// @dev Puts the file's committee, mining, ceremony and reward figures in place of the settings'.
    function _applyCeremony(string memory toml, Stage2Config memory config) internal view {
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
        config.seatReward = _setting256(toml, "rewards.seat_reward", config.seatReward);
        config.poolReward = _setting256(toml, "rewards.pool_reward", config.poolReward);
        config.standbyReward = _setting256(toml, "rewards.standby_reward", config.standbyReward);
    }

    /// @dev Puts the file's Bitcoin, operator, circuit check and portal figures in place of the
    ///      settings'.
    function _applyBridge(string memory toml, Stage2Config memory config) internal view {
        if (vm.keyExistsToml(toml, ".bitcoin.deposit_unit")) {
            config.depositUnit = _setting64(toml, "bitcoin.deposit_unit", config.depositUnit);
            _unitFigures(config);
        }
        config.coinValue = _setting64(toml, "bitcoin.coin_value", config.coinValue);
        config.challengeBurn = _setting64(toml, "bitcoin.challenge_burn", config.challengeBurn);
        config.dustLimit = _setting64(toml, "bitcoin.dust_limit", config.dustLimit);
        config.minConfirmations = _setting256(toml, "bitcoin.min_confirmations", config.minConfirmations);
        config.paymentConfirmations = _setting256(toml, "bitcoin.payment_confirmations", config.paymentConfirmations);
        config.failureConfirmations = _setting256(toml, "bitcoin.failure_confirmations", config.failureConfirmations);
        config.firstWaitBlocks = _setting16(toml, "bitcoin.first_wait_blocks", config.firstWaitBlocks);
        config.secondWaitBlocks = _setting16(toml, "bitcoin.second_wait_blocks", config.secondWaitBlocks);
        config.proofDeadlineBlocks = _setting16(toml, "bitcoin.proof_deadline_blocks", config.proofDeadlineBlocks);
        config.reservationBlocks = _setting64(toml, "bitcoin.reservation_blocks", config.reservationBlocks);
        config.graceBlocks = _setting64(toml, "bitcoin.grace_blocks", config.graceBlocks);

        config.operatorsPerRequest = _setting8(toml, "operators.operators_per_request", config.operatorsPerRequest);
        config.operatorPlaces = _setting16(toml, "operators.operator_places", config.operatorPlaces);
        config.circuitLifetime = _setting64(toml, "operators.circuit_lifetime", config.circuitLifetime);
        config.maxInFlight = _setting256(toml, "operators.max_in_flight", config.maxInFlight);
        config.copiesPerKept = _setting256(toml, "operators.copies_per_kept", config.copiesPerKept);
        config.circuitBond = _setting256(toml, "operators.circuit_bond", config.circuitBond);
        config.share = _setting256(toml, "operators.share", config.share);
        config.reservationBond = _setting256(toml, "operators.reservation_bond", config.reservationBond);

        config.drawDelay = _setting64(toml, "circuit_check.draw_delay", config.drawDelay);
        config.seedWindow = _setting64(toml, "circuit_check.seed_window", config.seedWindow);
        config.disputeWindow = _setting64(toml, "circuit_check.dispute_window", config.disputeWindow);
        config.tablesBytes = _setting256(toml, "circuit_check.tables_bytes", config.tablesBytes);

        config.mintWindow = _setting64(toml, "portal.mint_window", config.mintWindow);
        config.checkWindow = _setting64(toml, "portal.check_window", config.checkWindow);
        config.blobKeptTime = _setting64(toml, "portal.blob_kept_time", config.blobKeptTime);
        config.staleTipTime = _setting64(toml, "portal.stale_tip_time", config.staleTipTime);
        config.minReservationTime = _setting64(toml, "portal.min_reservation_time", config.minReservationTime);
    }

    /// @dev The amounts sized against the deposit unit, as `_startingFigures` sizes them.
    function _unitFigures(Stage2Config memory config) internal pure {
        config.circuitBond = 3 * uint256(config.depositUnit);
        config.share = config.depositUnit / 200;
        config.reservationBond = config.depositUnit / 400;
    }

    /// @dev A public testnet's stage 2 settings from its stage 1 settings: the starting figures of
    ///      SPEC.md section 8, the operators' list, the credit window and the picks of a public run,
    ///      and the mismatch judge that checks SP1's proofs.
    function _publicTestnetFigures(NetworkConfig memory chain) internal view returns (Stage2Config memory config) {
        config = _startingFigures(chain);
        // The design's list of five places an epoch (SPEC.md section 8, settled). Over a window of two
        // epochs that would be ten live operator credits, too few for each request to find its
        // different operators among them. So a public testnet's credit counts in the eight draws after
        // it: forty live operator credits, and sixty-four of the signers' for the picks of a draw. An
        // epoch takes deposits only once a whole window lies behind it, so a run's first deposits come
        // in its ninth epoch. The rankings' storage holds the fewest epochs the contract takes for
        // that window, so a committee's rewards are claimed before the eighth epoch after it opens.
        config.operatorPlaces = 5;
        config.selection.creditWindow = 8;
        config.selection.ringEpochs = 11;
        // Two picks for each seat, the proportion of the design's draw. A committee forms once as many
        // picks have checked in as it has seats, so whoever would fill one alone, by keeping the
        // others' check-ins out until their window closes, needs as many picks of its own as there
        // are seats: half of a draw's. No pick is spare. Of sixty-four live credits ten picks mostly
        // land on nine or ten different ones, so an epoch has its seats and most of its standbys, and
        // one that finds too many of its signers away has no committee and fails as it opens.
        config.selection.signerPicks = 10;

        config.sp1Judge = true;
        config.rebuildProgramKey = REBUILD_PROGRAM_KEY;
        _pinProgram(config);
        // The header relayer and the Celestia relayer run as two processes, and two processes
        // sending from one account can each take the same nonce, so each has a key of its own.
        config.celestiaRelayer = vm.envAddress("CELESTIA_RELAYER");
        _derivedFigures(config);
        _checkPublicFigures(config, BITCOIN_BLOCK_TIME);
    }

    /// @dev The Aztec side, from the environment: the bridge mints zBTC on Aztec when `AZTEC_ROLLUP` and
    ///      `ZBTC_ADDRESS` are set, and only the public token when neither is. `AZTEC_GATE`, when set,
    ///      is the gate's address zBTC was deployed with.
    function _aztecSide(Stage2Config memory config) internal view {
        config.aztecRollup = IAztecRollup(vm.envOr("AZTEC_ROLLUP", address(0)));
        config.zbtc = vm.envOr("ZBTC_ADDRESS", bytes32(0));
        config.expectedGate = vm.envOr("AZTEC_GATE", address(0));
        if ((address(config.aztecRollup) == address(0)) != (config.zbtc == bytes32(0))) {
            revert HelperConfigStage2__AztecHalfSet();
        }
    }

    /// @dev A testnet4 run's figures from the testnet run's.
    function _testnet4RunFigures(Stage2Config memory config) internal pure returns (Stage2Config memory) {
        // 0.002 BTC in place of the design's unit (SPEC.md section 12, stage 2 build order step 7f),
        // so both rounds fit the testnet4 coins faucets give. The amounts sized against the unit
        // follow it, and so does the program the judge takes.
        config.depositUnit = TESTNET4_PROGRAM_UNIT;
        _unitFigures(config);
        _pinProgram(config);
        // Most testnet4 blocks are mined at difficulty 1 and carry nothing, yet each counts as a
        // block, and a proof transaction's package waits for a block mined at full difficulty by a
        // node that takes it, which comes several blocks apart. Every window counted in Bitcoin
        // blocks is therefore eight times the signet run's (SPEC.md section 12, step 7f).
        config.firstWaitBlocks *= TESTNET4_WINDOW_FACTOR;
        config.secondWaitBlocks *= TESTNET4_WINDOW_FACTOR;
        config.proofDeadlineBlocks *= TESTNET4_WINDOW_FACTOR;
        config.reservationBlocks *= TESTNET4_WINDOW_FACTOR;
        config.graceBlocks *= TESTNET4_WINDOW_FACTOR;
        // Ten minutes. The testnet run's dispute window leaves a checker time to prove a wrong copy
        // on a rented GPU, but the runs these figures are for make a round or two alone
        // (`AZAD_ROUNDS` as "proof", "proven" or "short"), and none of their commits is meant
        // to fail a check: the one operator with bad copies keeps them from the checker so that a
        // round's alarm finds them.
        // Every commit waits the whole window after its last post before it clears, so a longer
        // one only delays the rounds.
        config.disputeWindow = 10 minutes / ETH_BLOCK_TIME;
        _derivedFigures(config);
        // The run's waits stand for the signet run's, in TESTNET4_WINDOW_FACTOR times as many blocks,
        // so each of their blocks counts for that part of a signet block.
        _checkPublicFigures(config, BITCOIN_BLOCK_TIME / TESTNET4_WINDOW_FACTOR);
        return config;
    }

    /// @dev The testnet run's waits and windows in place of the starting figures.
    function _testnetRunFigures(Stage2Config memory config) internal pure returns (Stage2Config memory) {
        // None of the figures below is taken from the spec.
        //
        // An hour, an hour and two hours of signet blocks: time to get a challenge mined before
        // the quick payout may spend the claim connector, a cancel before the slow payout may
        // spend the proof connector, and a proof before its coins' timeout opens.
        config.firstWaitBlocks = 6;
        config.secondWaitBlocks = 6;
        config.proofDeadlineBlocks = 12;
        // Two confirmations for a deposit, a spend of one or a payment, and six for a failed
        // claim: fewer than real deposits need, so each step of a case waits minutes, not hours.
        config.minConfirmations = 2;
        config.paymentConfirmations = 2;
        config.failureConfirmations = 6;
        // Two blocks for the payment's confirmations and six to get it mined.
        config.reservationBlocks = 8;
        // Three hours. A commit's report is due by its seed deadline, every operator of the run
        // publishes its kept copies on Mocha before it reports, and one STUB account pays for
        // every blob.
        config.seedWindow = 3 hours / ETH_BLOCK_TIME;
        // Six hours. A checker makes its mismatch proof on a rented GPU, and the window leaves
        // time to set a machine up, make the proof and post it, and to start over once.
        config.disputeWindow = 6 hours / ETH_BLOCK_TIME;
        // Ten minutes. A claim on a deposit can confirm a block after the deposit, before the deposit
        // has minted, and its first wait is an hour of signet blocks here. A claim can be shown at the
        // portal, which a challenger does before it pays for a challenge, only once its deposit has
        // minted. So the mints of an epoch have to open early in that hour (`_checkFigures`), and
        // the hour the starting figures leave for a second check of the epoch's records would take
        // all of it.
        config.checkWindow = 10 minutes;
        _checkPublicFigures(config, BITCOIN_BLOCK_TIME);
        return config;
    }

    /// @dev Stage 1's settings for the chain where the two stages share them, and stage 2's
    ///      starting figures (SPEC.md section 8, settled) for the rest, except those marked as
    ///      not taken from the spec.
    function _startingFigures(NetworkConfig memory chain) internal pure returns (Stage2Config memory config) {
        config.name = chain.name;
        config.seats = chain.seats;
        config.standbys = chain.standbys;
        config.selection = chain.selection;
        config.offchainTime = chain.offchainTime;
        config.nonceTime = chain.nonceTime;
        config.signatureTime = chain.signatureTime;
        config.finishTime = chain.finishTime;
        config.batchCap = chain.batchCap;
        config.seatReward = chain.seatReward;
        config.poolReward = chain.poolReward;
        config.standbyReward = chain.standbyReward;
        config.readyPool = chain.readyPool;
        config.keptShareBps = chain.keptShareBps;
        config.relayer = chain.headerRelayer;
        config.celestiaRelayer = chain.headerRelayer;
        config.dustLimit = chain.dustLimit;

        // 0.05 BTC.
        config.depositUnit = 5_000_000;
        // The smallest Taproot output nodes relay. A ticket holds four such coins.
        config.coinValue = 330;
        config.challengeBurn = 15_000;
        // Two days, a week and two weeks of Bitcoin blocks.
        config.firstWaitBlocks = 288;
        config.secondWaitBlocks = 1008;
        config.proofDeadlineBlocks = 2016;
        config.operatorsPerRequest = 3;

        // Celestia's nodes serve a block for 7 days, and an operator learns which copies it keeps,
        // and so uploads them, only at the draw. A circuit is handed out for 5 days from the draw,
        // which leaves two for depositors' tools and challengers to download it.
        config.circuitLifetime = 5 days / ETH_BLOCK_TIME;
        config.copiesPerKept = 3;
        // A commit clears about two days after it is made, and a day holds at most 144 epochs, so
        // an operator that commits once an epoch has up to 288 commits in flight.
        config.maxInFlight = 300;
        // Ethereum fixes an epoch's block proposers during the epoch before it, so 64 blocks
        // always reach a block whose proposer was not known at the commit: an operator cannot
        // time its commit to be drawn from a block it proposes.
        config.drawDelay = 64;
        // 24 hours each. The seeds are due that long after the draw's block, which keeps their
        // deadline within the blocks whose hashes the chain serves
        // (`BlockHeaderLib.HISTORY_BLOCKS`), since a draw can be recorded up to it. A fault can be
        // proven that long after the last posting.
        config.seedWindow = 24 hours / ETH_BLOCK_TIME;
        config.disputeWindow = 24 hours / ETH_BLOCK_TIME;
        // What the circuit code gives for every circuit: its tables are cut into three blobs of
        // 6,015,053 bytes.
        config.tablesBytes = 18_045_159;
        // Three deposits. A bad copy that is kept can take one deposit, and the bond is sized
        // against that gain.
        config.circuitBond = 3 * uint256(config.depositUnit);

        // The confirmations a payment needs. The portal asks the same of a deposit and of a spend
        // of one.
        config.minConfirmations = 6;
        config.paymentConfirmations = 6;
        // About a day of Bitcoin blocks, the work it would take to fake a failed claim.
        config.failureConfirmations = 144;
        config.mintWindow = 7 days;
        config.checkWindow = 1 hours;
        // Not taken from the spec: a fact of the chain. Ethereum's consensus rules have a node keep a
        // blob's data for at least 4,096 of the chain's own epochs, of 32 slots each: a little over
        // 18 days.
        config.blobKeptTime = 4096 * 32 * ETH_BLOCK_TIME;
        // 0.5% of a deposit, from each of its operators.
        config.share = config.depositUnit / 200;
        // 0.25% of the deposit unit.
        config.reservationBond = config.depositUnit / 400;
        // Six blocks for the payment's confirmations and six to get it mined.
        config.reservationBlocks = 12;
        config.graceBlocks = 6;
        config.staleTipTime = 1 hours;
        config.minReservationTime = 1 hours;

        // Not taken from the spec: a setting. An opening costs more with each pick of an operator,
        // each different operator it lands on and each request of its batch, and it looks at no more
        // than `ChallengeSet.MAX_LOOKS` picks and commits. This is above what it costs when it looks
        // at all of those. It also has to stay well inside the most gas one transaction may carry,
        // since the opening runs inside the call that opens an epoch, and that call reverts when it
        // cannot pass this much on. SPEC.md section 8 has what an opening was measured to cost.
        config.openGas = 10_000_000;
    }

    /// @dev The figures that follow from the others, once those are final for the chain. None is taken
    ///      from the spec.
    ///
    ///      The ceremony contract's records last as long as the portal asks: as many epochs as fit in
    ///      the time a deposit may mint at the shortest an epoch can be, and two more.
    ///
    ///      The operators' first difficulty is the one at which their list would fill in the time
    ///      the ranking does if every miner stood for both: the signers' difficulty, scaled by the
    ///      ranking's places over the list's. A list no longer than the ranking would start at the
    ///      signers' own difficulty that way. There every solution for a place is under the signers'
    ///      target too, and takes a claim and a list of signing keys, which an operator that signs for
    ///      no place has none of. Such a list starts at half the signers' difficulty, where half of its
    ///      solutions are an operator's alone. The contract adjusts it from the first epoch on.
    ///
    ///      STUB: the first bonds are the circuit bond, an epoch bond that covers a full batch, and
    ///      the reservation bonds of four withdrawals at a time.
    function _derivedFigures(Stage2Config memory config) internal pure {
        uint256 period = uint256(config.selection.minEpochTime) + config.selection.revealWindow;
        // A week at epochs of a minute is some ten thousand.
        // forge-lint: disable-next-line(unsafe-typecast)
        config.recordEpochs = uint32(config.mintWindow / period + 2);
        uint256 signers = config.selection.initialDifficulty;
        uint256 scaled = signers * config.selection.rankedPlaces / config.operatorPlaces;
        if (scaled >= signers) scaled = signers / 2;
        config.operatorDifficulty = scaled == 0 ? 1 : scaled;
        config.firstBonds = config.circuitBond + uint256(config.batchCap) * config.share + 4 * config.reservationBond;
    }

    /// @dev Reverts unless the figures, final for the chain, leave a mint the time and the data it
    ///      needs. Neither rule is the spec's, and no contract checks either.
    ///
    ///      The mints of an epoch have to open early in a claim's first wait. A request's transactions
    ///      follow from its epoch's opening for as long as the opening's seats are the committee, so
    ///      a claim on its deposit can confirm on Bitcoin while the epoch is still being signed, and
    ///      the claim's first wait runs from then. The portal takes a claim only of a minted deposit
    ///      (`ChallengePortal.showClaim`), and a challenger shows a claim before it pays for a
    ///      challenge. Two bounds hold the mints to that. Each counts from the epoch's opening to the
    ///      end of the check window that follows the epoch's end, against a part of the first wait at
    ///      `blockTime` seconds a block:
    ///
    ///      - An epoch signed off-chain ends within the off-chain time. That and the check window
    ///        together may take up one part in `MINT_OPENS_WITHIN` of the first wait.
    ///      - An epoch that goes through one on-chain round, whose first nonce phase fills the
    ///        committee, ends by the end of that round's finish window at the latest: a nonce phase, a
    ///        signature phase and a finish window after the off-chain time. Those four and the check
    ///        window together may take up one part in `ROUND_MINT_OPENS_WITHIN` of the first wait. A
    ///        challenger challenges a claim at that point of the wait whatever else happened, so the
    ///        mints are open by then.
    ///
    ///      An epoch ends later still where a round takes another nonce phase to fill its committee,
    ///      and where a member is removed and a new round repeats the phases. Neither bound counts
    ///      those.
    ///
    ///      A deposit of an epoch that ended on its committee's word mints with signatures read from
    ///      the epoch's blob, so it has to stop minting before nodes may drop the blob. The blob comes
    ///      with the call that completes the epoch (`Ceremony.completeBatch`), which can be made from
    ///      the start of the off-chain attempt or of a signature phase, while the epoch ends only after
    ///      that one's deadline, and the mint window counts from there. So the mint window and the
    ///      longer of the two together have to be shorter than the time nodes keep the blob.
    /// @param config The figures, final for the chain
    /// @param blockTime The seconds each block of a wait counted in Bitcoin blocks stands for:
    ///        `BITCOIN_BLOCK_TIME`, or a part of it for waits that count more blocks for the same time
    ///        (`_testnet4RunFigures`)
    function _checkFigures(Stage2Config memory config, uint256 blockTime) internal pure {
        uint256 opens = uint256(config.offchainTime) + config.checkWindow;
        uint256 limit = uint256(config.firstWaitBlocks) * blockTime / MINT_OPENS_WITHIN;
        if (opens > limit) revert HelperConfigStage2__MintOpensLate(opens, limit);
        // One on-chain round more.
        opens += uint256(config.nonceTime) + config.signatureTime + config.finishTime;
        limit = uint256(config.firstWaitBlocks) * blockTime / ROUND_MINT_OPENS_WITHIN;
        if (opens > limit) revert HelperConfigStage2__MintOpensLate(opens, limit);
        // How much earlier than the epoch's end its blob can come.
        uint256 early = config.offchainTime > config.signatureTime ? config.offchainTime : config.signatureTime;
        uint256 lastMint = early + config.mintWindow;
        if (lastMint >= config.blobKeptTime) {
            revert HelperConfigStage2__MintOutlastsBlobs(lastMint, config.blobKeptTime);
        }
    }

    /// @dev Reverts unless the figures pass `_checkFigures` and suit a public testnet, where anyone
    ///      can bid for a block's space against the signers' transactions. A local chain's figures
    ///      are not held to the two rules here, and its runs need more picks than they allow, to
    ///      fill every standby place from the few credits a short window keeps live.
    ///
    ///      A draw makes at most `MAX_PICKS_PER_SEAT` picks for each seat. A committee forms once
    ///      as many picks have checked in as it has seats, so whoever would fill one alone, by keeping
    ///      the others' check-ins out, needs as many picks of its own as there are seats: at least
    ///      one in every `MAX_PICKS_PER_SEAT` of a draw's.
    ///
    ///      A signature phase lasts at least `MIN_SIGNATURE_BLOCKS` of the chain's blocks, so that a
    ///      partial-signature post that is outbid for blob space can be sent again at a higher fee
    ///      more than once before the phase's deadline removes its member.
    /// @param config The figures, final for the chain
    /// @param blockTime The seconds each block of a wait counted in Bitcoin blocks stands for, as
    ///        `_checkFigures` takes it
    function _checkPublicFigures(Stage2Config memory config, uint256 blockTime) internal pure {
        _checkFigures(config, blockTime);
        uint256 most = MAX_PICKS_PER_SEAT * config.seats;
        if (config.selection.signerPicks > most) {
            revert HelperConfigStage2__TooManyPicks(config.selection.signerPicks, most);
        }
        uint256 least = uint256(MIN_SIGNATURE_BLOCKS) * ETH_BLOCK_TIME;
        if (config.signatureTime < least) {
            revert HelperConfigStage2__SignaturePhaseTooShort(config.signatureTime, least);
        }
    }

    /// @dev Reverts where a draw makes fewer picks than it has places, or a finish window is longer than
    ///      the time a failed epoch can still be accused in. The contracts hold a deployment to both
    ///      rules with errors that say less: `Selection.start` to the first, once the contracts are
    ///      deployed and mining is to start, and the ceremony's constructor to the second.
    function _checkContractRules(Stage2Config memory config) internal pure {
        uint256 places = uint256(config.seats) + config.standbys;
        if (places > config.selection.signerPicks) {
            revert HelperConfigStage2__TooFewPicks(config.selection.signerPicks, places);
        }
        uint256 most = uint256(config.selection.minEpochTime) + 2 * uint256(config.selection.revealWindow);
        if (config.finishTime > most) revert HelperConfigStage2__FinishWindowTooLong(config.finishTime, most);
    }
}
