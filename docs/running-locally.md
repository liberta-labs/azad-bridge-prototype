# Running locally

Every test and scripted run on local chains, and what each one shows. There are two ways to run them:

- **In Docker.** [Pull or build the image](../README.md#run-it-in-docker). It holds the nodes, the built contracts and the programs, so there is nothing to set up.
- **From a clone,** for work on the code. It needs the [set-up below](#set-up-a-clone).

| To run | In Docker | From a clone |
|---|---|---|
| The unit tests | `docker run --rm -it azad-btc/run:dev unit` | `npm test` |
| One end-to-end test | `docker run --rm -it azad-btc/run:dev e2e test/regtest/step3.test.ts` | `npx vitest run test/regtest/step3.test.ts` |
| A run with a log | `docker run --rm -it azad-btc/run:dev demo ceremony` | `npm run demo:ceremony` |
| Stage 2 end to end | `docker run --rm -it azad-btc/run:dev rehearse` | `npm run rehearse` |

## Set up a clone

Skip this if you use Docker. After the README's [set-up without Docker](../README.md#set-it-up-without-docker):

```bash
npm install
npm run regtest:up                # a regtest Bitcoin node and a local Ethereum node
(cd contracts && make build)      # in the shell where Foundry is installed
```

`npm run regtest:down` stops the nodes and deletes their chain data.

Some runs need programs built from `rust/`, and are skipped without them. [rust/README.md](../rust/README.md) says how to build each:

| Setting | Program |
|---|---|
| `CIRCUIT_PROGRAM` | `rust/circuit`: builds and evaluates the garbled circuits |
| `CELESTIA_STAND_IN` | `rust/celestia-stand-in`: STUB, the stand-in for Celestia |
| `WITHDRAWAL_PROGRAM` | `rust/circuit-check`'s `withdrawal`: runs the reduced proof program, making no proof |

## Unit tests

They need no node, and include the official BIP-327 vectors for the MuSig2 library.

## End-to-end tests

Each name below is a file in `test/regtest/`: `step3` is `test/regtest/step3.test.ts`. To run them all, which takes hours, use `e2e` with no file named in Docker, or `npm run test:regtest` from a clone.

Many run on a real clock, with phases of a few seconds. Keep the machine awake and on mains, and run nothing heavy beside them. Run a file that failed beside other work again alone before you count it.

### Stage 1: the committee and the deposit

| Test | What it shows |
|---|---|
| `step1` | The ceremony and the pre-signed transactions on regtest, with 5 and 20 signers and 3 operators |
| `step2` | A committee picked by mining signs a real payout |
| `step3` | The ceremony contract through twelve scripted epochs, most of them with a fault |
| `step4` | Three epochs on a real clock, with every party as its own process |
| `step5` | The two operator cases of the stub withdrawal path, with every party as its own process |

### Stage 2: withdrawals

| Test | What it shows | Needs |
|---|---|---|
| `stage2-step1` | The claim, challenge, proof, cancel and payout transactions, with a stub verifier | |
| `stage2-step3` | Real garbled circuits on Bitcoin | `CIRCUIT_PROGRAM` |
| `stage2-step4`, `stage2-step4-processes` | The stage 2 contracts from an operator's registration to its payout, in one process and in many. STUB: made-up circuits | |
| `stage2-step5` | SP1 proofs of the STUB claim program through real circuits. The proofs are fixtures, made on a GPU | `CIRCUIT_PROGRAM` |
| `stage2-step6` | Every dispute and withdrawal case, with every party as its own process. 16 to 40 minutes | `CIRCUIT_PROGRAM`, `CELESTIA_STAND_IN` |
| `stage2-step7a` | Claims before solutions: a copied solution loses its place, and a place can be mined for a pool's payout address | |
| `withdrawal-proof` | The reduced proof program on a real paid withdrawal, and on inputs it must refuse | `WITHDRAWAL_PROGRAM` |
| `claim-proof` | A challenged honest claim paid on a real proof. Its first lines say how to have the proof made on a GPU | `CIRCUIT_PROGRAM`, a GPU |

### The committee's credit and its one signature

| Test | What it shows |
|---|---|
| `credit-draw` | Six epochs whose committees are drawn from credit: a silent seat loses its credit, a restarted signer signs on, and an absent one is passed over |
| `stage2-credit-deposit` | The first three of those epochs on stage 2's contracts, with the request's operators drawn from credit too |
| `repeated-key` | One key at two places of a committee: only the place at fault is removed, and no nonce signs twice |
| `second-check` | A committee that lies about a deposit: the second check finds it, and only the right deposits mint |
| `blob-forms`, `deposit-watch`, `judge`, `glamsterdam` | How clients send blobs, how the depositor's tool speeds up or cancels a slow deposit, which judge a client reads, and the gas price tool |

### The testnet runs, rehearsed

The rounds of [the testnet runs](running-on-testnets.md) on local chains, with short waits, the stand-in judge and Aztec mocked. They need `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN`.

| Test | Rounds |
|---|---|
| `stage2-short-round` | The short run |
| `stage2-rounds` | All four rounds and the private one, stopped and started again on the way |
| `stage2-private-round`, `stage2-private-tools` | The private round, by the run's calls and by the user's own commands |
| `stage2-proven-round`, `stage2-proof-rounds` | The proven round, and the two rounds that post proof transactions |

## Runs with a log

The Docker commands go after `docker run --rm -it azad-btc/run:dev`.

| In Docker | From a clone | What it runs |
|---|---|---|
| `rehearse --settings settings/local.toml` | `npm run rehearse -- --settings settings/local.toml` | Stage 2 end to end on the figures of a [settings file](settings.md): one deposit, its withdrawal and the payout. `--rounds private`, `proof` or `all` makes other rounds |
| `demo --seats 20 --operators 3` | `npm run demo -- --seats 20 --operators 3` | Stage 1, step 1 |
| `demo mined` | `npm run demo:mined` | Step 2: mining, the ranking check and the ceremony |
| `demo ceremony` | `npm run demo:ceremony` | Step 3: the twelve scripted epochs, with the gas of each kind of transaction |
| `demo clients` | `npm run demo:clients` | Step 4: three epochs, with what each process reports |
| `demo withdrawals` | `npm run demo:withdrawals` | Step 5: an operator that goes silent, and one that claims without paying |

From a clone, `rehearse` needs `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN`.

## Step 7a on a public testnet

It deploys contracts of its own and sends from accounts of its own, so it can run beside the testnet runs, with the `.env` they use. The accounts take about 0.004 ETH on Sepolia, or 0.07 on Hoodi, and the run about 15 minutes:

```bash
npm run testnet:step7a -- fund
npm run testnet:step7a -- run
npm run testnet:step7a -- status
```

## Measurements

The first takes over an hour on a laptop, and the second several. Both move the chain's clock and need a local chain to themselves, so they run only when asked:

```bash
MEASURE_CEREMONY=1 npx vitest run test/regtest/stage2-ceremony-size.test.ts
MEASURE_EPOCHS=1 npx vitest run test/regtest/epoch-gas.test.ts
```

In Docker: `docker run --rm -it -e MEASURE_CEREMONY=1 azad-btc/run:dev e2e test/regtest/stage2-ceremony-size.test.ts`, or `-e MEASURE_EPOCHS=1` with the second file.

- **The ceremony at full size:** 20 seats and 10 standbys sign 100 requests, 900 messages, off-chain and through the on-chain round. It prints the gas of each kind of transaction and the time the signers' work took.
- **Whole epochs at the design's sizes:** the gas of every call, whoever pays it, with no deposits, one and a full batch, at today's prices and at those of Ethereum's Glamsterdam upgrade. `AZAD_EPOCH_FIRST_TURN=1` measures a chain's first epochs, when every storage word is new.

## Fixtures

The contract tests read signing fixtures the TypeScript clients generate. Rebuild them after a change to what the signers produce. A unit test fails while they are stale:

```bash
npm run fixtures
```
