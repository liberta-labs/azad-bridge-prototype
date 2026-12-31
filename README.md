# Azad

A testnet prototype of a fully permissionless bridge for private wrapped bitcoin.

"Fully permissionless" means that every role is open to anyone, with nobody's approval: signer, operator, challenger and depositor. It does not mean that nothing is trusted. [SPEC.md](SPEC.md) section 2.4 lists what the design assumes.

> **Test networks only.** The prototype runs on regtest, signet, testnet4, Sepolia or Hoodi, Celestia's Mocha and Aztec's testnet. It has not been audited. Never give it a key or a seed phrase that has held real funds.

## Goals

- **No hand-picked signers.** Each deposit is locked to an N-of-N MuSig2 key. The committee that holds the key is picked by proof of work. It signs in advance the only transactions that can ever spend the deposit, then deletes its keys, so one honest member is enough to keep the deposit from being stolen.
- **Open operators and challengers.** Anyone can pay a withdrawal from their own coins and claim a deposit for it, and anyone can challenge a claim. A challenged operator answers with a proof on Bitcoin, and garbled circuits that anyone can run judge it.
- **Private by default.** The wrapped asset is zBTC, a private token on Aztec. A public twin on Ethereum is backed by the same deposits.
- **No admin or upgrade keys over deposits.**

Bitcoin holds the deposits and the pre-signed transactions. Ethereum L1 runs the protocol: mining for seats, the signing ceremony, the queue of deposit requests and the portal. Aztec holds the private token. [SPEC.md](SPEC.md) has the design, its rules, the build order and the open decisions, and [docs/azad-bridge-flow.md](docs/azad-bridge-flow.md) draws the flow.

## What the prototype demonstrated

Every party ran as a process of its own. [SPEC.md](SPEC.md) sections 7 and 12 have each run's record.

| Demonstrated | Where it ran |
|---|---|
| A committee picked by proof of work completes a real N-of-N MuSig2 pre-signing, with deadlines, faults traced to the member that caused them, and standbys that take a removed member's seat | Signet with Hoodi, then with Sepolia |
| Seats drawn from mining credit: each ranked place earns a credit, and a committee is drawn from the live credit among the miners that check in | Sepolia, with signet and with testnet4 |
| Operators that anyone can become. They register themselves, mine their places and are drawn for each deposit. Their circuits pass a cut-and-choose check on Ethereum backed by SP1 proofs, and the copies they keep are published on Celestia | Hoodi, signet and Mocha |
| Withdrawals judged by garbled circuits: a false claim cancelled, an unanswered challenge timed out, an honest claim paid | Regtest, signet and testnet4 |
| A challenged honest claim paid on a real proof of its withdrawal | Sepolia and testnet4 |
| A deposit claimed privately on Aztec, a private burn paid out as a withdrawal, and a cancelled withdrawal refunded | Aztec's testnet, with Sepolia |

In the latest public run, on 21 and 22 December 2026 on Sepolia and testnet4, a deposit of 0.002 BTC was minted 29 minutes after it was sent. An operator paid a withdrawal and claimed the deposit, and a challenger challenged the claim. The operator answered with a Groth16 proof made in 453 seconds on a rented GPU, for about $0.20. Its proof transaction, 46,055 virtual bytes, was mined in testnet4 block 167,593, and the operator took its payout in block 167,644.

## What is still a stub

Withdrawals are not on this list. An operator pays the user on Bitcoin and claims a deposit, anyone can challenge the claim, and garbled circuits judge the operator's answer. The parts below are stand-ins, each labeled STUB in the code.

- Bitcoin's block headers and Celestia's data roots each reach Ethereum through one trusted key, in place of a light client (`StubHeaderSource`, `StubBlobstream`).
- The proof an operator makes trusts one key for the finality of the Ethereum state it reads, and the key's secret is public, so on a testnet anyone can sign for a state.
- The reward emitter mints a test token, tAZAD, with no schedule and no vote (`StubEmitter`).
- An operator's first bonds come from a free mint, in place of bonds in ETH.
- The public token on Ethereum is a test stand-in.
- The proofs use test keys, and the project itself runs every miner, operator and challenger.

Stage 1, the first build, had a stand-in for the whole withdrawal path. Its code and its demos (`npm run demo:withdrawals`) are still here, and stage 2 replaces it.

## Run it in Docker

One image holds what a local run needs: a regtest Bitcoin node, a local Ethereum node, the clients, the built contracts, the circuit programs and Aztec's toolchain. It needs Docker and about 4 GB of disk.

Pull the image:

```bash
docker pull ghcr.io/liberta-labs/azad-btc-run:latest
docker tag ghcr.io/liberta-labs/azad-btc-run:latest azad-btc/run:dev
```

Or build it from a clone, which takes under an hour. On Windows, run this from Git Bash or WSL:

```bash
bash docker/run/build.sh
```

Then run the unit tests and build step 1 end to end on regtest. It takes a few minutes:

```bash
docker run --rm -it azad-btc/run:dev
```

Other commands go after the image's name:

| Command | What it runs |
|---|---|
| `help` | The list of commands |
| `e2e test/regtest/step3.test.ts` | One end-to-end test. With no file named it runs them all, which takes hours |
| `demo ceremony` | A scripted run with a log of each step. Also `mined`, `clients` and `withdrawals`, and no name for step 1 |
| `rehearse` | Stage 2 end to end on local chains: one deposit, its withdrawal and the payout. `--settings settings/short-signet.toml` tries the figures of a public run here first |
| `contracts` | The contracts' own tests |
| `aztec` | The Aztec side's tests on Aztec's local network, in ten to fifteen minutes |
| `shell` | A shell with both nodes running |

[docs/running-locally.md](docs/running-locally.md) says what each test and run shows.

**Settings.** The committee's size, every wait and window, the confirmations and the deposit size are in one file you can edit, so a run can be as short or as long as you like: see [docs/settings.md](docs/settings.md) and the ready-made files in `settings/`.

**Public testnets.** `docker/run/compose.yaml` runs the same image beside nodes on signet, testnet4 and Mocha. Start with [the short run](docs/testnet-runs.md#the-short-run), which takes one deposit the whole way. You bring a Sepolia RPC URL, a beacon node's URL and test coins from each network's faucet. This route is new: no run on public testnets has been made from the image yet.

**Proofs.** Answering a challenge takes an SP1 proof, which needs an NVIDIA GPU with 24 GB of memory. `bash docker/run/build.sh --image prover` builds the prover's image, which is also at `ghcr.io/liberta-labs/azad-btc-prover`. Without a GPU, the image's `rent-gpu <job>` command rents one on Runpod for one job, with your own key. It says the most the pod can cost and asks first, brings the proof back and removes the pod. With `--dry-run` it rents nothing. From a clone it is `npm run gpu:rent -- <job>`, which also needs `--programs` with the folder of the pinned programs. Neither has made a real proof yet: the proofs so far were made by hand on a rented GPU ([rust/README.md](rust/README.md)).

## Set it up without Docker

For work on the code. It needs:

- Node.js 22.18 or later
- Docker, for the test nodes
- Foundry 1.8.5, to build the contracts ([contracts/README.md](contracts/README.md))
- Rust, for stage 2's circuit programs only ([rust/README.md](rust/README.md))
- Aztec's toolchain, for the Aztec side only ([aztec/README.md](aztec/README.md))

```bash
git clone --recurse-submodules https://github.com/liberta-labs/azad-bridge-prototype.git
cd azad-bridge-prototype
npm install
npm run regtest:up                # the regtest Bitcoin node and the local Ethereum node
(cd contracts && make build)      # ten to fifteen minutes the first time
npm test                          # the unit tests, which need no node
npm run test:regtest              # the end-to-end tests, one file at a time
npm run regtest:down              # stops the nodes and deletes their chain data
```

`npx vitest run test/regtest/step1.test.ts` runs one end-to-end test. Before a push, `make check` in `contracts/` and `npm run typecheck` with `npm test` at the root run what the checks on GitHub run.

## Where things are

| Path | Holds |
|---|---|
| `SPEC.md` | The design, its rules, the build order and the open decisions |
| `docs/` | The flowchart, the settings guide, and how to run everything locally and on public testnets |
| `settings/` | Ready-made settings files for a deployment or a rehearsal |
| `contracts/` | The Solidity contracts, built with Foundry |
| `src/` | The TypeScript clients: miner and signer, helper, depositor, operator, challenger, checker and the relayers. `src/bin/` has one entry point for each, and the commands of the testnet runs |
| `rust/` | The pinned Argo source, the circuit tool, the SP1 programs and the prover |
| `aztec/` | zBTC and its fee contracts on Aztec, with their client |
| `docker/` | The run image, the prover image and the nodes |
| `test/` | Unit tests, end-to-end tests on regtest and test vectors |

## License

Copyright (C) 2026 Liberta Labs. Licensed under the GNU Affero General Public License, version 3 or any later version ([AGPL-3.0-or-later](LICENSE)). [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists the parts that others wrote, which keep their own licenses.
