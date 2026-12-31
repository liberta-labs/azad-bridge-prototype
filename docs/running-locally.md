# Running locally

Every test and scripted run on local chains, and what each one shows. [README.md](../README.md) has the short version.

The Docker image holds the nodes, the built contracts and the programs already, so there the set-up below is not needed: `docker run --rm -it azad-btc/run:dev e2e <test file>` runs a test, and `docker run --rm -it azad-btc/run:dev demo <name>` a run with a log.

## Set up

```bash
npm install
```

```bash
npm run regtest:up
```

That starts both test nodes. Build the contracts once, from `contracts/`, in the shell where Foundry is installed:

```bash
make build
```

## Unit tests

Unit tests, including the official BIP-327 test vectors for the MuSig2 library. No node needed:

```bash
npm test
```

## End-to-end tests

Many of these run on a real clock, with phases of a few seconds, so give them the machine: keep it awake and on mains, and run nothing heavy beside them. A file that fails beside other work is worth running alone before it counts.

End-to-end tests: step 1 on regtest at 5 and 20 signers with 3 operators, step 2 with a mined committee, step 3 with the ceremony contract, and steps 4 and 5 with every party as its own process. They share one test chain, and some move its clock, so they run one file at a time. Steps 4 and 5 move no clock, so they wait out their epochs, and step 5 a reservation of two minutes:

```bash
npm run test:regtest
```

## Stage 2

### Steps 3 to 5

The same command runs stage 2's regtest tests. Stage 2 step 3 runs real garbled circuits, and runs only when `CIRCUIT_PROGRAM` names the program built from `rust/circuit`; `src/circuitProgram.ts` says how, and `rust/README.md` how to build the program. Otherwise it is skipped. Stage 2 step 5 (`src/stage2Step5.ts`) runs the same steps with circuits built for SP1's key and SP1 proofs of the STUB claim program. Making those proofs takes a GPU, so the run reads the two the project made from `rust/circuit-check/fixtures/claim-proofs.json`, or others from the file `CLAIM_PROOFS` names. `npm run stage2:claim-ids` prints the two circuit IDs the proofs are for.

Stage 2 step 4 (`src/stage2Step4.ts`) runs the stage 2 contracts on the local chain with one deposit on regtest. Four operators register themselves, clear circuits through the circuit check, post epoch bonds and mine places on the operators' list, each of which is an operator credit. They claim nothing more (build order steps 5a, 7k and 7u): the epoch that opens draws the request's three operators from that credit, among those that have a circuit and a free share of their bond, and hands out their circuits, and the committee signs over the circuits' hashes and then once more, for the record of what the request mints. The depositor checks the signatures and that record, deposits, and mints once the epoch's check window is over. One operator reserves and pays the withdrawal and is paid by its quick payout. A second claims without a paid withdrawal, is challenged and timed out, and the portal pays the challenger its bond share. STUB: the circuits are made up and never disputed, and the operators' first bonds come from the test token's stand-in mint, backed by no bitcoin, since no token exists before the first deposit and the ETH bonds are not built.

A second run (`src/stage2Step4Processes.ts`) puts stage 1's processes on the stage 2 contracts: the relay, the signer clients, the helper, the STUB header relayer and each depositor run step 4's three epochs and one more, each as its own process, with the same stand-in operators and circuits. STUB: no operator runs a client of its own in this run, so the run itself mines their places in each epoch. The processes find the stage from the contracts. The signers and the helper work each request's messages out from its operators and circuits, and the depositor checks the signatures the same way and sends the deposit with its operators' tickets. In the extra epoch a seat signs the batch and gives no word for it. The contract then checks every signature itself, and the depositor has the portal work the deposit out before it pays.

### The committee's word, and blobs

An epoch ends on its committee's word (`SPEC.md` section 12, build order step 7u; `src/batchRecords.ts`). With no deposits, each member's miner signs the epoch's heartbeat with its Ethereum address. With deposits, the committee signs the batch, and each member then works out a record of each request from the signatures it has checked, and signs once more with the others, with a fresh nonce, for the root over those records and for a blob (EIP-4844) that holds the batch's signatures. It gives that word under the committee's key before the Taproot tweak, which no Bitcoin output holds and which signs nothing else, so the word can never pass for one of the batch's signatures. The contracts check that one signature, so the records are only as good as the one honest member it needs. Where a committee gives no word, anyone can post the batch's signatures in full and the contracts check each one, but only once the word has had its time: in the last quarter of the off-chain attempt, or after the first quarter of a finish window. For an hour after the epoch, a setting, and ten minutes in the testnet runs, its deposits do not mint. In that time anyone who finds a record wrong can have the portal work the deposit out in full, and only what the portal finds can mint then. A deposit with a signature in the blob that does not hold is refused for good. The helper makes this second check of every epoch (`src/secondCheck.ts`). `test/regtest/second-check.test.ts` runs an epoch whose whole committee lied (`src/secondCheckRun.ts`):

```bash
npx vitest run test/regtest/second-check.test.ts
```

Signers post in blobs as well when a ceremony goes on chain. A client hands its node a blob transaction in the form the chain takes (`src/evm.ts`, `src/blobs.ts`): since Ethereum's Fusaka upgrade with a proof for each of the 128 cells of a blob and its extension (EIP-7594), as Sepolia and Hoodi ask, and before it with one proof for the blob. A local chain says which fork it runs. Anyone can bid a block's blob space away from a post, and a member whose post misses its phase's deadline is removed and loses its credit, so a post that waits is sent again under the same account nonce at higher fees: a sixteenth of its cap, then a quarter, then the cap, which is due two blocks before the deadline (`src/evm.ts`). A post's cap is 0.002 ETH of tips by default. A signer's check-in, which carries no blob, is priced the same way, up to the last block its window can hold it, and from the same budget as its posts, which by default holds four caps for each place the miner holds in the epoch being signed and one more for its check-ins; `src/bin/signer.ts` names the settings. The nonce post of an epoch's first nonce phase is made late in the off-chain attempt and handed to the node so that it can land in the phase's first block. The helper prices the committee's word the same way, and while the word waits it sends its other calls from a second account (`AZAD_HELPER_SECOND_ACCOUNT`, `src/bin/helper.ts`), which needs ETH of its own. The clients read a blob from the beacon nodes `AZAD_BEACON_URL` names, one URL or several apart by commas, asked in turn, and from a local chain itself where none is named. Off a local chain the signer, the helper and the challenger refuse to start without one. A client checks every blob it reads against its versioned hash, and keeps the blob of each batch's signatures in the folder `AZAD_BLOB_FOLDER` names (`src/blobStore.ts`): a deposit mints, and a claim on it is challenged, with signatures from that blob, and a beacon node keeps a blob for about 18 days and can be down when it is needed. Where none is named, the challenger keeps it in its state folder, and the depositor tool, off a local chain, under `.state/`. `npm run testnet:beacon` checks that such a node serves what a run needs, by reading blobs Sepolia or Hoodi already carries through the clients' own code (`src/beaconCheck.ts`). It sends nothing. The local runs with each party as its own process put a stand-in for a beacon node in front of the chain (`src/beaconStandIn.ts`, TEST ONLY), so their clients read blobs as on a public network. `test/regtest/blob-forms.test.ts` sends blobs to a local chain and reads them back both ways, in whichever form that chain takes. The cell proofs come from `node-eth-kzg` (`src/blobKzg.ts`), native code that makes a blob's in well under a second. `npm install` brings the part of it for the machine's own platform: Windows, macOS, or a Linux with glibc. A signer and the helper load it as they start, which takes some seconds. The runs on Sepolia post them (`SPEC.md` section 12, step 7aa).

### Deposits, and committees drawn from credit

A request mints only until its deadline, so the depositor tool watches a stage 2 deposit until it confirms (`src/depositWatch.ts`): a slow one is pulled in by a child of its change, and one still unconfirmed a day before the deadline is cancelled by spending one of its own coins back. Anyone can have the portal work a deposit out with another set of the committee's signatures that holds, and the deposit then mints on that record alone, so before each mint the tool asks the portal which record it holds and mints on that one. A deposit whose output a block spent before it minted is reported as taken, and the tool sends nothing more for it. Its regtest test (`test/regtest/deposit-watch.test.ts`) runs both on a stand-in deposit, with no contracts.

Each epoch's committee is drawn from credit (SPEC.md section 8, settled; stage 2's build order steps 7j to 7y). `test/regtest/credit-draw.test.ts` (`src/creditRun.ts`) runs six epochs on a real clock with every party as its own process: epoch 1 has no draw and fails as it opens, epoch 2 signs the first window's heartbeat, epoch 3 signs a deposit that the depositor checks against the draw it rebuilds from the chain, a silent seat in epoch 4 loses the credit behind its place, a signer client that was stopped and started again signs on with the keys its file kept, and a signer that does not check in for epoch 6 leaves its places to later picks, whose owners waited for that. `test/regtest/stage2-credit-deposit.test.ts` (`src/stage2CreditRun.ts`) runs the first three of them on stage 2's contracts, with the request's operators drawn from operator credit, three of them or as many as `AZAD_OPERATORS_PER_REQUEST` says. Two places of a committee may hold one key, and whoever showed it signs for both. `test/regtest/repeated-key.test.ts` (`src/repeatedKeyRun.ts`) runs the signer and helper clients on stage 2's contracts with one signer client that gives all its solutions of an epoch one list of keys, which no client does of itself, so that two seats hold one key: an epoch signed off-chain, one signed in a round on chain, one where one of the two places stays away, and one where it posts a partial signature that does not hold. Only the place at fault is removed and loses its credit, the other one signs on, and the run finds no nonce shown twice and none that signed twice.

### Step 6: disputes and withdrawals

Stage 2 step 6 (`src/stage2Step6.ts`) runs the step's dispute and withdrawal cases with every party as its own process, the operators, the challenger and the checker among them. Seven operators build real circuits, commit to them through the circuit check, and publish the copies they keep on a stand-in for Celestia. The checker rebuilds the copies each draw opens and shows the stand-in judge one operator's bad copy, which forfeits that operator's circuit bond, a third of it to the checker. Another operator never posts its seeds, and the checker settles its commit at the deadline, which forfeits its bond wholly to the reserve. A third reports one of its blobs at a place that holds another, and the challenger, which downloads every kept copy from the places reported, proves the place false, which forfeits that operator's bond, a third of it to the challenger. The other four clear their commits and claim with those circuits. The challenger downloads and checks each deposit's circuits, challenges every claim with no paid withdrawal behind it, and evaluates the proofs posted. Six deposits serve the cases: a false claim cancelled, a challenged claim with no proof timed out, an honest claim challenged and repaid by the slow payout, a challenger that is too late, an evaluation that fails, and an operator that paid but lost its circuit's seed, whose claim times out. That operator's payment gets no other deposit, and its challenger is paid nothing. Five withdrawals carry the rest: a reservation abandoned with its bond paid to the user, a payment proven in the grace period, a payment proven by another party, a late proof after another operator reserved, and a payment whose deposit was stolen before it was proven, matched to another deposit and repaid. STUB: the circuits check the stand-in statement, so the operators make their proofs themselves; `StubMismatchJudge` judges the bad copy, so the checker makes no SP1 proof; Celestia is a stand-in that makes blocks the way Celestia does (`src/celestiaStandIn.ts`); and `StubBlobstream` takes the stand-in's data roots from one key. It runs only when `CIRCUIT_PROGRAM` is set, as step 3 does, and `CELESTIA_STAND_IN` names the program built from `rust/celestia-stand-in`, which `rust/README.md` says how to build. It has taken 16 to 40 minutes.

### Step 7a: a claim before each solution

Stage 2 step 7a (`src/stage2Step7a.ts`) mines one epoch with each solution submitted in two parts: a claim, and then the solution itself in a later block. A copier reveals a finder's solution before the finder does, and loses the place once the finder's earlier claim is revealed. A finder mines a place for a pool's payout address, and claims, reveals and signs for it from its own address. While the signer client's reveal waits to be mined, another miner attaches the root of that reveal's signing keys to a solution of its own first, which gains it nothing, since each key of a list names the miner the list belongs to. A solution claimed before mining closes is revealed after it, in the reveal window, and pushes the worst place out. The depositor's check then rebuilds the ranking from the claims and reveals, the committee drawn from its credit signs the next epoch, and each place's whole reward goes to the miner that claimed it. No pool is built: the pool is an address that sends nothing, and is paid nothing. Its test runs it twice on the local chain: once moving the chain's clock, in a few seconds, and once on a block a second that it waits out as it would on a public testnet, in about a minute and a half. On a public testnet, Sepolia by default or Hoodi, it deploys contracts of its own and sends from the seed phrase's accounts from index 100 on, so it can run beside the testnet runs ([testnet-runs.md](testnet-runs.md)), with the `.env` they use. `npm run testnet:step7a -- fund` sends those accounts about 0.07 ETH in one transfer from the funded address, `npm run testnet:step7a -- run` deploys the contracts and runs the epoch, which took about 15 minutes and under 0.02 ETH of fees on Hoodi, and `npm run testnet:step7a -- status` shows the accounts and the ETH each holds.

## Measurements

`test/regtest/stage2-ceremony-size.test.ts` measures stage 2's ceremony at its full size (`src/stage2CeremonySize.ts`): 20 seats and 10 standbys sign a full batch of 100 requests, 900 messages, off-chain in one epoch, and in the next two through the on-chain round, after one seat sits out the off-chain attempt, the second time with two faults accused. It prints the gas of each kind of transaction, and the time the signers' work took, all of it in one process, one signer after another, each signer's spread over the machine's cores. It needs only the local chain. It takes over an hour on a laptop with 16 threads, longer on a machine with fewer, and it moves the chain's clock forward by hours, so it runs only when `MEASURE_CEREMONY` is set:

```bash
MEASURE_CEREMONY=1 npx vitest run test/regtest/stage2-ceremony-size.test.ts
```

`test/regtest/epoch-gas.test.ts` measures whole epochs at the design's sizes, whoever pays for them: mining, the check-ins, the opening, every post of the ceremony, the call that ends it and the rewards, for a batch with no deposits, with one and full, signed in each way an epoch can be signed (`src/epochLedger.ts`). It also measures a mint, the second check of a deposit, and what an operator pays outside an epoch. Each epoch writes over storage earlier ones used, as on a chain long under way. `AZAD_EPOCH_FIRST_TURN=1` measures a chain's first epochs in place of those, when every storage word is filled for the first time. Beside what each call pays on the local chain it works out what it would pay at the prices of Ethereum's Glamsterdam upgrade (`src/glamsterdam.ts`). It takes hours on the same laptop and needs a local chain to itself:

```bash
MEASURE_EPOCHS=1 npx vitest run test/regtest/epoch-gas.test.ts
```

## Runs with a log

Stage 2 end to end with a settings file: one deposit, one withdrawal and one payout, with every party its own process, on the figures of `settings/local.toml` or another file ([settings.md](settings.md)). `--rounds private` makes the private token's round with Aztec mocked, `proof` the rounds that post proof transactions, and `all` every round and every fault. It needs `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN`, as step 6 does:

```bash
npm run rehearse -- --settings settings/local.toml
```

Step 1 with a log of each step:

```bash
npm run demo -- --seats 20 --operators 3
```

Step 2 with a log: mining, the ranking check, the ceremony, and the next epoch being mined meanwhile:

```bash
npm run demo:mined
```

Step 3 with a log. Twelve scripted epochs, with 5 standbys and a ready pool of 2: a stalled off-chain attempt with a missed nonce and a bad partial signature, a heartbeat, a clean epoch signed off-chain alone, an invalid nonce and a late signer, a failed epoch, the epoch that signs the failed one's request, a member's invalid nonce that is accused only in the finish window, a bad partial signature that is proven after its epoch failed and the next one opened, three missed nonces, more than the pool holds, so the standbys outside it are called; two withheld signatures, after which the next standbys are called in rank order and the last one, never called, is paid; a silent pool, with the epoch completed by the seats; and a standby called past the pool that posts no nonces, which the next one replaces and which is not paid. It ends with the gas each kind of transaction used:

```bash
npm run demo:ceremony
```

Step 4 with a log of what each process reports. Three epochs on a real clock: a deposit signed off-chain and minted, a silent seat replaced by a standby in the on-chain round, and a heartbeat:

```bash
npm run demo:clients
```

Step 5 with a log of what each process reports. Two deposits are minted, then the two operator cases run: operator 0 reserves the first withdrawal and goes silent, so operator 1 serves it once the reservation runs out, and operator 2 claims both deposits without paying and the stub verifier cancels both claims. Operator 1 pays both withdrawals and is repaid from both deposits:

```bash
npm run demo:withdrawals
```

## Fixtures

The contract tests read signing fixtures that are generated here and committed. After a change to what the signers produce, rebuild them. A unit test fails while they are stale:

```bash
npm run fixtures
```

## Stopping the nodes

Stop the nodes and delete their chain data:

```bash
npm run regtest:down
```
