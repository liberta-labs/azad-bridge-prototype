# Circuit code (stage 2)

The Rust side of stage 2: the garbled-circuit verifier and what the project builds around it
(`SPEC.md` section 12, "Stage 2 build order").

## The pinned Argo source

Stage 2 builds on Argo's code at one commit of its one open pull request, with one change of the
project's own, kept as a patch in `rust/argo/decoder-fix.patch`. The source is fetched,
not copied into this repository:

```sh
rust/scripts/fetch-argo.sh         # into rust/vendor/argo, which git ignores
rust/scripts/test-argo.sh          # Argo's own tests, with the pinned toolchain and locked dependencies
rust/scripts/test-argo-review.sh   # the project's own checks against the pinned source
```

`test-argo-review.sh` runs the tests of the review of Argo's pull request and the computations of
the audit of failed evaluations, which are kept in `rust/argo/review/`. It fetches a second
copy of the pinned source into `rust/vendor/argo-review` and adds the test files there, so
`rust/vendor/argo` stays the pinned commit and the one patch. CI runs it when the pinned source,
the toolchain, a test file or a script in `rust/scripts/` changes (`.github/workflows/argo-review.yml`).
`rust/argo/review/README.md` says what each check is.

On Windows the scripts run in WSL. Set `CARGO_TARGET_DIR` to a folder on the Linux side there,
because a build under `/mnt/c` is slow.

Every build uses the commit in `fetch-argo.sh` and the toolchain in `rust-toolchain.toml`. An
operator and a checker built differently could garble different bytes from one seed, and an honest
operator's opened copy would then fail the circuit check. `circuit/` also builds every package
Argo builds with at a version Argo's own `Cargo.lock` names. So does `circuit-check/program/`, the
program that rebuilds a circuit inside the prover, which is a workspace of its own for that reason.
The prover's own packages bring it earlier lines of two packages Argo uses a later line of, which
no requirement of Argo's code can be met by. `circuit/`'s tests check both lock files. The other
crates of `circuit-check/`, and `sp1-proof-check/` built on its own, lock some of those packages at
later versions.

## What is here

| Folder | What it is |
|---|---|
| `scripts/` | Fetching and testing the pinned Argo source, running the project's own checks against it, and checking a rebuild inside SP1's executor against an ordinary one. `build-programs.sh` builds the rebuild and claim programs inside SP1's own Docker image. `pod-guard.sh` runs a job on a rented GPU pod and turns the pod off afterwards. |
| `argo/` | The project's own files for the pinned Argo source. `argo-pr1-review.md` is the review of Argo's pull request 1, the commit the build starts from, and `failed-evaluation-audit.md` is the audit of the ways an evaluation can fail. `decoder-fix.patch` is the one change every build applies, through `scripts/fetch-argo.sh`: the review's fix for its finding 1. `review/` holds the tests of the review of Argo's pull request and the computations of the audit of failed evaluations, which `scripts/test-argo-review.sh` runs, and its README says what each one is. |
| `circuit/` | The program the TypeScript clients call: it works out a circuit's ID, builds a circuit from a seed and encrypts its tables, works out the seven hashes of its entry and the reveal scripts they come from, turns a proof into the labels an operator reveals, and evaluates a circuit on them. The entry's commitments are Celestia's, to the three blobs the encrypted tables are cut into, worked out with `celestia/`. A circuit is built for a key and its public inputs: a test key that arkworks makes, with a stand-in statement, or the key of the last step of an SP1 proof, with the five inputs of a proof that the claim program committed the circuit's ID. The claim program is a stand-in too. `src/rebuild.rs` is what a proof of a circuit's rebuild shows, which the prover's program and the `rebuilt` command share. `src/main.rs` lists its commands and files. |
| `circuit-check/` | The programs that run inside SP1, and the scripts that run them in SP1's executor. `program` rebuilds a circuit from its seed with `circuit/`'s own code, Celestia's commitments included, and makes public the eleven words the mismatch judge checks. `claim` is the STUB claim program: it commits the circuit ID it is given and checks nothing. `withdrawal` is the reduced proof program that takes its place, with its checks in `withdrawal-check`: it shows that an operator paid a withdrawal matched to the deposit it claims, and commits the ID of the operator's circuit for that deposit (the last section below). `costs` runs parts of a rebuild on their own, the encryption of a table, its plain hash and Celestia's commitments to its blobs, and a small job that times a proof's last stages. `script/src/bin/keys.rs` writes the programs into a folder with each one's key, and `script/src/bin/prove.rs` makes Groth16 proofs of those files on an NVIDIA GPU with 24 GB of memory or more. |
| `celestia/` | Celestia's formats as far as the bridge relies on them: a blob's shares, where a blob may start in a block, the namespaced Merkle trees over a block's rows, and the commitment that names a blob. The `circuit` program and the prover's rebuild work out commitments with it. Its tests check it against the values Celestia's own Go code gave, kept in `test/vectors/celestia/`. |
| `celestia-stand-in/` | STUB: the program behind the stand-in for Celestia that the regtest runs use (`src/celestiaStandIn.ts`). It lays out a block's square from the blobs waiting by Celestia's rules, extends the square with Celestia's erasure code, works out the block's data root, and gives what a block holds at a place with the paths that tie it to that root. Its tests check a block against one that Celestia's own Go code made. Its `prove` command also proves places in the blocks of a real Celestia network, for the client of a Celestia node (`src/celestiaLightNode.ts`), once it has checked that the block's square extends to the roots in the block's header. |
| `sp1-proof-check/` | Reads SP1's Groth16 key and proofs into the form Argo's code takes, and works out the five public inputs of a proof from its program's key and what the program committed. `circuit/` builds on it. Its tests put a proof SP1 published through a garbled circuit. |

## Building and testing `circuit/`

```sh
cd rust/circuit
cargo test --release --locked
cargo build --release --locked    # the program is release/circuit in the target folder
```

Fetch the Argo source first. The lock file has to keep Argo's versions, so it is never made afresh
and never run through `cargo update`. A new one starts as a copy of Argo's `Cargo.lock`, and Cargo
fills in the rest. The tests fail if a version moves.

## Building and testing `celestia-stand-in/`

```sh
cd rust/celestia-stand-in
cargo test --release --locked
cargo build --release --locked    # the program is release/celestia-stand-in in the target folder
```

`CELESTIA_STAND_IN` names the program for the TypeScript stand-in, the way `CIRCUIT_PROGRAM` names
`circuit/`'s (`src/circuitProgram.ts` says how). The testnet run needs it too: its `prove` command
makes the challenger's proof of a false place from the block the place is in, read from the Mocha
node (`src/celestiaLightNode.ts`).

## The prover's programs

```sh
rust/scripts/check-rebuild.sh    # one rebuild inside SP1's executor and one outside, which have to agree
cd rust/circuit-check
SP1_PROVER=mock cargo run --release --bin keys -- <folder>                             # the programs and their keys
CIRCUIT_CHECK_NO_PROGRAMS=1 cargo run --release --features cuda,native-gnark --bin prove -- cuda <folder> <job>   # on a GPU machine
cd ../..
rust/scripts/build-programs.sh <folder>    # the rebuild, claim and withdrawal programs, built inside SP1's Docker image
```

SP1's toolchain has to be installed (`sp1up`). `check-rebuild.sh` and `keys` make no proof and need
no GPU. A rebuild inside the executor takes minutes where the ordinary one takes about a second.

A program's key names the exact program, and the judge contracts hold the keys of the programs
whose proofs they take. `keys` writes each program's file and its key into a folder, and `prove`
proves those files. A GPU machine that built the programs itself could come out with other bytes
and other keys, so it builds `prove` alone, with `CIRCUIT_CHECK_NO_PROGRAMS=1`, which leaves the
programs unbuilt, and is given the folder.

`keys` builds with whatever toolchain and paths its machine has, so another machine's build of the
same source can come out different. `build-programs.sh` builds the rebuild, claim and withdrawal programs
inside SP1's Docker image of the release the project pins, v6.10.0, with the same paths on every machine, so that
anyone who builds the same source gets the same files and the same keys, which it prints. The keys the
deploy settings take are pinned as "Pinned program keys" below says. It writes the files under the
names `prove` reads, so `prove` is given its folder in the same way. The `wrap` job's program,
`costs.elf`, is not among them: `keys` alone writes it. The script needs `cargo-prove` from that SP1
release, a Docker engine and the pinned Argo source.

`prove`'s
jobs are in its file: `claim` for circuit IDs, `withdrawal` for the reduced proof program on inputs
`src/withdrawalProof.ts` gathered, `rebuild` for one circuit, and `wrap` for a small job that times
a proof's last steps. With `mock` in place of `cuda` it makes no proof and writes files of the same form with an
empty proof, on any machine.

A rented GPU bills by the hour until its pod is turned off, so on a Runpod pod the jobs are run
under `scripts/pod-guard.sh`. It stops the pod once the job has ended, whether it worked or not, and
at a time cap whatever the job is doing, and needs nothing from the machine that started it. The
script's own comment says what a stop keeps.

`docker/prover/` packs the prover as an image for a machine with an NVIDIA GPU: `prove`, built with
`cuda` and `native-gnark`, and the three pinned programs. Its build makes the programs again inside
SP1's image (`docker/prover/build-programs.sh`, by the steps the script above runs) and fails unless
each file has the SHA-256 that `docker/prover/programs.sha256` names. Its `withdrawal` program is the
testnet4 build. `bash docker/run/build.sh --image prover` builds the image, and
`docker run --rm azad-btc/prover:dev help` lists its jobs. Without a GPU, `npm run gpu:rent -- <job>`
rents a pod on Runpod for one job, builds `prove` there, brings the proof back and removes the pod
(`src/bin/rent-gpu.ts`, `docker/prover/pod-job.sh`). It takes the pinned programs from the folder
`--programs` or `AZAD_PROGRAMS` names, which the run image sets. Neither has made a real proof yet.

The proofs the project made are kept as fixtures. `circuit-check/fixtures/README.md` lists them,
with each job's inputs: two of the claim program, which the step 5 regtest run reads, and one of the
rebuild program, which the mismatch judge's contract tests read.

## Pinned program keys

The stage 2 deploy settings pin three keys (`contracts/script/HelperConfigStage2.s.sol`): the
rebuild program's, and the keys of the reduced proof program's two builds, one for each deposit unit.
The judge on Sepolia and Hoodi holds the rebuild program's and that of the reduced proof program's
build for the deployment's deposit unit. The pin file lists a fourth, the STUB claim program's, which
no deployment's judge holds: the step 5 regtest run and `prove`'s `claim` job use that program. A key
holds only for the sources its program was built from. `contracts/script/config/program-pins.json` lists each key with its build
command, its program's file, the files and folders the program is built from, and a fingerprint of
them: the SHA-256 of one line for each file, in the order of their paths, with the file's SHA-256, two
spaces and its path. A text file counts with LF line ends whatever a checkout gave it.
`test/unit/program-pins.test.ts` works every fingerprint out again, so a change to a program's sources
fails it until the program is built again and pinned, and a contract test checks that the settings'
keys are the file's. A key of zero stands for no pinned build, and every deploy for a public testnet
whose deposit unit is that build's then refuses (`../contracts/README.md`).

To pin a key after a build:

1. Build the program by the command its pin names, in a checkout of the sources to pin:
   `rust/scripts/build-programs.sh <folder>`, with `testnet4-run` after the folder for the testnet4
   build. It prints each program's key. A change to the reduced proof program's sources, or to the
   layout of the storage it reads, takes both of its builds, each into a folder of its own.
2. Put the key in its constant in `HelperConfigStage2.s.sol` and in the pin's `key`. The rebuild and
   claim programs' keys are also in `contracts/test/integration/DeployStage2Test.t.sol`, and the
   SHA-256 of each program's file is in `docker/prover/programs.sha256`, which both images' builds
   check. Its `withdrawal.elf` is the testnet4 build's.
3. Run `npx vitest run test/unit/program-pins.test.ts`. It fails for that pin, and the value it
   expected is the fingerprint of the sources as they are. Put that in the pin's `fingerprint`.
4. Run the test again, and the contract tests, and commit the constant, the pin file and the sources
   together.

## The reduced proof program

`circuit-check/withdrawal` is what an operator proves when its claim on a deposit is challenged
(`SPEC.md` section 2.7, item 6; section 12, stage 2 build order step 7b). Under an Ethereum state
root, it reads by storage proofs the withdrawal at the desk, its final match at the portal, the
history of its matches, the deposit's batch and the operator's place in the register; on Bitcoin, it
checks the payment and the work of the blocks on top of it, and how each earlier match ended. Its
output is the ID of the operator's circuit for the deposit. STUB: one key whose secret is public
vouches for the state root, in the place of a proof that Ethereum's state is final. Every build names
that key, so a run on a public testnet needs no build of its own, and anyone can sign there for a
state that never was. The program is built with its deposit unit: 0.05 BTC, or 0.002 BTC with the
`testnet4-run` feature, the unit of the runs on testnet4 and of the short settings files. What each
build is built with is in `withdrawal-check/src/settings.rs`.

`src/withdrawalProof.ts` gathers its input from the chain's node and a Bitcoin node with every
transaction indexed, and `withdrawal` runs it with no proof made:

```sh
cd rust/circuit-check
cargo test --release -p withdrawal-check             # the checks, on an ordinary machine
cargo run --release --bin withdrawal -- <input.json>  # inside SP1's executor
cargo run --release --bin withdrawal -- <input.json> --native
cargo run --release --bin withdrawal -- --settings   # the deposit unit and finality key it holds
```

`test/regtest/withdrawal-proof.test.ts` runs it on a paid withdrawal of regtest and a local chain,
and on inputs it must refuse, with `WITHDRAWAL_PROGRAM` naming the binary the way `CIRCUIT_PROGRAM`
names `circuit/`'s.
