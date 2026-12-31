# Contracts

The bridge's Solidity contracts, built with Foundry. [../SPEC.md](../SPEC.md) has the design, and each contract's own documentation, at the top of its file, the rules it keeps and why.

## Toolchain

- Foundry 1.8.5, the version CI pins
- Solidity 0.8.34, EVM version `cancun`, compiled with `via_ir`. A build from nothing takes ten to fifteen minutes and 4 GB of memory. Later ones compile only what changed
- `forge-std` and OpenZeppelin Contracts 5.7.0, as git submodules under `lib/`
- Copies of SP1's verifier contract and of Celestia's Merkle checks under `lib/`, each with a README that says where its files come from

Three things to know when writing tests:

- **Expecting a deployment to fail.** Make it from a call of its own (`this.build(...)`). With `dynamic_test_linking`, forge ends the call that a failing `new` is in, and a test that ends there counts as passed with the rest of it never run.
- **Moving the clock.** The optimizer can read `block.timestamp` once for a whole call. Read it again with `vm.getBlockTimestamp()` or `vm.getBlockNumber()`.
- **Comparing sizes.** A contract's size can move by some hundred bytes with the files compiled beside it. Compare builds of the same files: `forge build --sizes --skip test --skip script --force`.

## Running

From this folder, in the shell where Foundry is installed:

```bash
make install      # the git submodules
make test
make check        # what CI runs: the format check, the build and the tests
make slither      # Slither over src/, from its own Python environment, ~/.venvs/slither by default
```

`make help` lists every target.

The tests read signatures and Celestia blocks from `test/fixtures/`, which are committed. `npm run fixtures`, from the repository's root, rebuilds the ones the TypeScript clients make.

## Deploying

The scripts know test chains only: a local Anvil chain, Sepolia and Hoodi. Each contract is built with the addresses of the others. None has an owner, or a function that changes an address or a setting later.

```bash
make deploy-anvil                                   # stage 1, on the chain "make anvil" starts
make deploy-stage2-anvil                            # stage 2, the same way
make import-deployer                                # once: stores the deployer's key in Foundry's encrypted keystore
make deploy-sepolia                                 # stage 1
make deploy-stage2-sepolia                          # stage 2, with the starting figures of SPEC.md section 8
make deploy-stage2-testnet-run                      # stage 2, with the shorter waits of the testnet run
make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4    # the same for testnet4, with deposits of 0.002 BTC
make addresses                                      # the records of Sepolia's deployments; CHAIN=560048 for Hoodi's
```

[../docs/running-on-testnets.md](../docs/running-on-testnets.md) has the steps of a whole run.

- **Settings from `.env`.** `AZAD_EVM_URL` names the chain. `HEADER_RELAYER` and, for stage 2, `CELESTIA_RELAYER` are the addresses the two stub relayers send from. `npm run testnet -- init` and `npm run testnet:stage2 -- init` write them.
- **Your own figures.** `SETTINGS=settings/<file>.toml` changes the committee's size, the waits and the rest for one deployment ([../docs/settings.md](../docs/settings.md)).
- **Hoodi.** A Hoodi URL in `AZAD_EVM_URL` deploys there. Add `GAS_MULTIPLIER=130`: the Makefile's default leaves room for Sepolia's price of deployed code, which on Hoodi would pass the block gas limit.
- **zBTC on Aztec.** With `AZTEC_ROLLUP` and `ZBTC_ADDRESS` set, stage 2 also deploys the gate to Aztec. `make gate-address` shows where it will land.
- **Records.** Each deployment's addresses go to `deployments/`, which the clients read. A `forge script` run by hand without `--broadcast` sends nothing and still writes the record, so keep a real one before such a run.

Use a deployer key that has only ever held testnet funds.

### What the scripts check first

Figures that break a rule stop the deployment before anything is sent, with an error that names the rule. No contract checks these, which are stage 2's:

- **Mints open early enough.** A challenger has to mint a deposit before it can show the portal a claim on it. So an epoch's check window ends within a quarter of a claim's first wait when the epoch is signed off-chain, and within half of it after an on-chain round.
- **Mints close before the blob is gone.** A deposit mints with signatures from its epoch's blob, which nodes keep for a little over 18 days.
- **On Sepolia and Hoodi,** a draw makes at most two picks for each seat, a signature phase lasts at least ten blocks, and the deposit is 0.05 or 0.002 BTC, the two sizes the proof program is built for.

### Program keys

On Sepolia and Hoodi the judge checks SP1 proofs, and holds two program keys. Anyone can build the programs again and compare ([../rust/README.md](../rust/README.md), "Pinned program keys").

- **The rebuild program,** which shows what a circuit's seed rebuilds to.
- **The reduced proof program,** which shows that an operator paid the withdrawal it claims for. Every circuit is built for it. It reads the contracts' storage by its layout, so a change of that layout needs the program built and pinned again before a deployment can answer a challenge. `test/unit/WithdrawalProofTest.t.sol` pins every slot it reads.

A local chain gets `StubMismatchJudge` instead.

## Layout

| Path | What it holds |
|---|---|
| `src/Selection.sol` | Mining and the draws: claims and reveals, each epoch's ranking and operator list, the credit their places earn, and the draw of each committee |
| `src/Ceremony.sol` | The request queue, the phases of a ceremony, accusations, the final-signature check, and rewards |
| `src/SignatureChecks.sol` | The Bitcoin signature checks `Ceremony` calls, kept apart for their size |
| `src/ChallengeSet.sol` | Stage 2's transaction set: the register of operators, their circuits and free bond shares, and the draw of each request's operators |
| `src/ChallengeGraph.sol` | The transactions and messages of one stage 2 request |
| `src/ChallengePortal.sol` | Stage 2's deposits: the operators' epoch bonds, mints, payouts, thefts and failed claims |
| `src/WithdrawalDesk.sol` | Stage 2's withdrawals: reservations, proofs of payment, matches to deposits, and private withdrawals from zBTC's burns |
| `src/AztecGate.sol` | The L1 half of zBTC: mint and refund messages to Aztec, and burns from it |
| `src/CircuitCheck.sol` | The cut-and-choose check of operators' circuits: commits, draws, seeds, reports of places on Celestia, disputes and the circuit bond |
| `src/Sp1MismatchJudge.sol` | Checks an SP1 proof of what a circuit's seed rebuilds to |
| `src/Reserve.sol` | Holds forfeited bonds, and burns them to make up for a stolen deposit |
| `src/interfaces/`, `src/libraries/` | Interfaces, named `I<Contract>.sol`, and libraries, named `<Name>Lib.sol` |
| `script/` | `Deploy` and `HelperConfig` for stage 1, `DeployStage2` and `HelperConfigStage2` for stage 2, and the pinned program keys in `config/program-pins.json` |
| `test/` | Unit, integration and invariant tests, with their fixtures |
| `deployments/` | `<chain id>.json` for stage 1, `<chain id>-stage2*.json` for stage 2, and `<chain id>-zbtc.json` for zBTC on Aztec |

## Stubs

| Contract | Stands in for |
|---|---|
| `StubHeaderSource` | A Bitcoin light client. One trusted key vouches for each block header |
| `StubBlobstream` | A light client of Celestia's data roots. One trusted key posts each range |
| `StubEmitter` | The reward token's emitter. It mints a test token, tAZAD, with no schedule, cap or vote |
| `StubBridgedToken` | The public wrapped bitcoin on Ethereum. It also gives an operator its first bonds, backed by no bitcoin, in place of bonds in ETH |
| `StubMismatchJudge` | `Sp1MismatchJudge`, on a local chain. One trusted key vouches for each rebuild |
| `StubAztecPortal` | `AztecGate`, in the tests of zBTC on Aztec alone |
| `StubWithdrawalSet`, `StubPortal` | Stage 1's transaction set and portal, with its whole withdrawal path. Stage 2 replaces both |
| `StubEpochController` | The ceremony contract, in build step 2's run alone |

## How the contracts work

**Mining.** A miner claims a solution's hash in one block and reveals the solution in a later one, so a copy never beats the finder's earlier claim. The puzzle names a payout address, and whoever claims a solution signs for its place and is paid. Each epoch's seed is the hash of the block its mining opened in.

**Committees.** Each place of a finished ranking is a credit, which counts in the next `CREDIT_WINDOW` draws. A random value that nobody knew when the credit was earned picks `SIGNER_PICKS` credits for each epoch. Their miners check in, and those that did take the seats and then the standby places, in the order they were picked. No epoch takes deposits until a whole window of credit is live, so a chain's first epochs only build it up.

**Ceremonies.** The seats sign off-chain first. If they do not finish in time, an on-chain round begins, where each step has a deadline, posts travel in blobs, and anyone can accuse a bad one. A signer at fault loses its reward and its credit, and a standby takes its seat.

**The committee's word.** An epoch with deposits ends on one signature by the whole committee, over a root of what each request mints and over the blob with the batch's signatures. Where a committee gives no word, anyone can post every signature, and the contract checks each one. For `CHECK_WINDOW` after the epoch nothing mints, and anyone who finds a record wrong can have the portal work that deposit out in full.

**Operators.** Anyone registers. Operators mine places on a list apart from the signers', which earn them credit, and each request's operators are drawn from that credit among those with a cleared circuit and a free bond share. A circuit clears when nobody has proven a fault in it within the dispute window.

**Withdrawals.** An operator reserves a request, pays it on Bitcoin, and claims the deposit it is matched to. A proven payout settles the deposit. A claim proven failed frees the deposit and pays the operator's bond share to the address the challenge named. An operator whose payment was proven before its claim was shown keeps its share.

**Storage.** What the contracts keep of an epoch is in slots a later epoch writes over, which costs far less than new ones. The history is in the events.

## Events

A deployment's history can be rebuilt from its event logs:

| Contract | Event | Logged when |
|---|---|---|
| `Selection` | `MiningOpened` | Mining opens for an epoch, with its seed block, difficulty, seats and standbys |
| `Selection` | `SeedFixed`, `SeedBlockMoved` | An epoch's seed is fixed, or its seed block moves to the current block |
| `Selection` | `SolutionClaimed` | A solution is claimed, with the claim's hash and its number in the order of claims |
| `Selection` | `SolutionRanked` | A revealed solution enters the ranking at `rank`, with its miner, payout address, nonce, claim number and the root of its signing keys. This and `OperatorRanked` are where an entry's fields are kept. The solutions below it move down one, and a full ranking drops its last. When the same solution already held that rank under a later claim, the new entry takes that entry's place instead |
| `Selection` | `SolutionDisplaced` | An entry loses its places to a reveal of the same solution under an earlier claim, whose own `SolutionRanked` or `OperatorRanked` follows |
| `Selection` | `RankingFilled`, `RankingFinalized` | The ranking fills; the reveal window after mining closed has ended and the ranking is final |
| `Selection` | `OperatorMiningOpened`, `OperatorRanked`, `OperatorListFilled` | Mining opens for an epoch's operator list, a solution takes a place on it, and the list fills |
| `Selection` | `DrawOpened`, `DrawSeeded` | An opening names the seed block of the next epoch's draw; the draw's seed is stored, which opens its check-ins |
| `Selection` | `CheckedIn` | A credit's miner checks in for its pick in an epoch's draw, with the key it signs with and its path |
| `Selection` | `CreditCancelled` | A fault cancels a signer's credit |
| `Ceremony` | `DepositRequested` | A request is queued, with its data |
| `Ceremony` | `EpochOpened` | An epoch's ceremony opens and takes its batch from the queues, or none in the first window of credit or with no committee |
| `Ceremony` | `PhaseEntered` | A deadline passed and the ceremony entered a new status, with that phase's deadline and members as a bitmap over ranks |
| `Ceremony` | `NoncesPosted`, `PartialSignaturesPosted` | A signer posts in an on-chain round, in the blob whose versioned hash the event names |
| `Ceremony` | `CommitteeKeyAggregated` | A committee's key is stored, with the committee as a bitmap over ranks |
| `Ceremony` | `SignerRemoved` | A signer is removed, for an upheld accusation or a missed deadline |
| `Ceremony` | `BatchSigned` | A committee gave its word for the root over its batch's records and for the blob with the batch's signatures |
| `Ceremony` | `FinalSignatures` | The final signatures of an epoch whose signatures the contract checked itself, each with its message, in increasing order of message |
| `Ceremony` | `CeremonyCompleted`, `CeremonyFailed` | The ceremony completes, with its committee as a bitmap over ranks and the committee's key, or the call that ends a failed epoch records the failure |
| `Ceremony` | `RewardPaid` | A rank's reward is paid to its miner |
| `StubWithdrawalSet` | `ConnectorRegistered` | The connector key of a committee key is shown and checked |
| `StubHeaderSource` | `HeaderVouched` | The relayer vouches for a block header at a height |
| `StubPortal` | `Minted` | A deposit mints |
| `StubPortal` | `WithdrawalRequested`, `WithdrawalReserved`, `OperatorBlocked`, `WithdrawalPaid`, `WithdrawalCancelled` | A withdrawal is requested, reserved, paid or cancelled, and an operator whose reservation ran out is blocked from it |
| `StubPortal` | `DepositClaimed` | An operator picks the deposit it claims for a withdrawal it paid |
| `StubBridgedToken` | `Transfer` | The ERC-20 log of every mint, lock, burn and transfer |
| `StubBridgedToken` | `FirstBondsMinted` | STUB: an address takes its first bonds from the stand-in mint |
| `StubEmitter` | `Rewarded` | Every payment of a seat or standby reward, to its miner |
| `StubEmitter` | `Transfer` | The ERC-20 log of every mint and transfer of tAZAD |
| `CircuitCheck` | `BondPosted`, `BondWithdrawn`, `BondForfeited` | An operator posts or takes back its circuit bond, or loses it to a proven fault, a missing seed or an unrecorded draw |
| `CircuitCheck` | `Committed` | An operator commits to copies, with their entries in full |
| `CircuitCheck` | `DrawRecorded` | A commit's draw is recorded, with its random value |
| `CircuitCheck` | `SeedsPosted` | An operator posts its opened copies' seeds, in full, with the root over them |
| `CircuitCheck` | `PlacesReported` | An operator reports where each blob of each kept copy was published on Celestia, with the places in full |
| `CircuitCheck` | `CommitCleared`, `CommitVoided`, `CommitFailed` | A commit's kept copies become stock, or the commit is void at no cost, or it failed |
| `ChallengeSet` | `OperatorRegistered` | An operator registers, with its position, key and payout script |
| `ChallengeSet` | `CommitAdded` | A cleared commit joins its operator's stock, with its place there, how many circuits it holds, and from which opening to which block they can be handed out |
| `ChallengeSet` | `BatchOpened` | A batch opens, with every request's operators and circuits and the root over them. A circuit is named by its commit's place in its operator's stock and its own place among the commit's kept copies |
| `ChallengePortal` | `BondPosted`, `SharesRetired`, `BondWithdrawn` | An operator adds shares to its epoch bond, asks for free ones back, and is paid them once no draw counts them |
| `ChallengePortal` | `DepositSigned`, `Minted`, `LapsedReleased` | A deposit mints, with the committee's signatures over its messages, or a request passes its deadline unminted and its shares are freed |
| `ChallengePortal` | `DepositChecked`, `DepositRefused` | The portal worked a deposit out again, and only the record it logs can mint, which can differ from a right one in its signatures alone; or a signature of one does not hold, and it never mints |
| `ChallengePortal` | `DepositSpent`, `DepositStolen`, `ClaimFailed` | A deposit's allowed payout or another spend of it is proven, or an operator's claim on it failed |
| `ChallengePortal` | `ShareReleased`, `ClaimShown` | A spent deposit frees the share of an operator it did not pay; an operator's claim on a deposit is shown to be on Bitcoin |
| `ChallengePortal` | `DepositHeld`, `DepositReleased`, `MatchFinal` | The desk holds a deposit for a withdrawal, frees it, or makes the match final |
| `WithdrawalDesk` | `WithdrawalRequested`, `WithdrawalReserved`, `WithdrawalPaid`, `WithdrawalMatched`, `WithdrawalCancelled` | A stage 2 withdrawal is requested, reserved, paid, matched to a deposit or cancelled |
| `WithdrawalDesk` | `ReservationAbandoned` | A reservation ran out unpaid. Half its bond went to the user and half to the reserve |
| `WithdrawalDesk` | `PaymentShown` | An operator's payment is shown to be in a block, so its reservation holds the request up to the height the event names |
| `WithdrawalDesk` | `ReservationRefused` | A burn was brought as a private withdrawal and the reservation in the same call failed, so the request waits open |
| `WithdrawalDesk` | `PrivateWithdrawalRequested`, `RefundSent` | A burn of zBTC became a private withdrawal request, with its two hashes, or an amount went back to its user on Aztec |
| `AztecGate` | `MintSent`, `RefundSent` | A mint or refund message went to Aztec's inbox, with its key and its place in the message tree, which the claim on Aztec names |
| `StubAztecPortal` | `MintSent`, `RefundSent`, `BurnRecorded` | STUB: the stand-in sends a mint or refund message to Aztec, or records a burn it took from the outbox |
| `Reserve` | `TheftReported` | The portal reports a deposit stolen, with what it held |
| `Reserve` | `Burned` | The reserve burns what it holds against what thefts are owed, with what is still owed |
| `StubMismatchJudge` | `RebuildVouched` | The relayer vouches for what a copy's rebuild gives |
| `StubBlobstream` | `DataCommitmentStored` | The relayer posts a range of Celestia blocks' data roots, with its nonce, its first block, the block after its last, and its root |

Some facts follow from the logs and have no event of their own:

- **An epoch's final ranking:** replay its `SolutionRanked` events in order, and keep the first `RANKED_PLACES`. Each goes in at its rank, or in place of the entry there where that one holds the same solution.
- **An epoch's seats and standbys:** the seed in `DrawSeeded` says which credit each pick lands on (`DrawLib.landing`). Of those, each at its first pick, the ones with a `CheckedIn` event and no earlier `CreditCancelled` hold the places, seats first. The committee that signed is in `CeremonyCompleted`.
- **The requests an epoch signed:** the batch its `EpochOpened` names, when the epoch logged `CeremonyCompleted`. A failed epoch's batch goes to the next one.
- **A batch's signatures:** in the blob `BatchSigned` names, in the order of the batch's messages, which nodes keep for about 18 days. A deposit's own are in `DepositSigned` for good once it has minted.
- **A deadline** is logged by the next call that stores the state, so a `PhaseEntered` can come later than its deadline. Its `phaseEnd` says when it fell due.

## Conventions

- Implementation files pin `pragma solidity 0.8.34;`.
- Imports are named: `import {Thing} from "./Thing.sol";`.
- Custom errors are named `<Contract>__<Reason>`.
- Contracts group their members under `// -------------------- Errors --------------------` style dividers, in the order errors, events, types, state, functions.
- Every contract, library and external function has NatSpec. Edit it in the same change as the signature.
- Tests are named `test_<function>_<behaviour>`, `testFuzz_<function>_<property>` and `invariant_<property>`. A library's internal functions are reached through a small harness contract in the test file.
- Comments describe the current code only: no change history, dates, issue numbers or gas figures. If a comment and the code disagree, the code wins. Fix the comment, and check whether the disagreement is a bug.
