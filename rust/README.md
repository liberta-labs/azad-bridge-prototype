# Circuit code (stage 2)

The Rust side of stage 2: the garbled-circuit verifier, and the programs an operator and a checker prove (`SPEC.md` section 12, "Stage 2 build order").

On Windows everything here runs in WSL. Set `CARGO_TARGET_DIR` to a folder on the Linux side, because a build under `/mnt/c` is slow.

## What is here

| Folder | What it is |
|---|---|
| `argo/` | The project's files for the pinned Argo source: the one patch, a review of the pinned commit, and an audit of the ways an evaluation can fail |
| `circuit/` | The program the TypeScript clients call. It builds a circuit from a seed, encrypts its tables, turns a proof into the labels an operator reveals, and evaluates a circuit on them |
| `circuit-check/` | The programs that run inside SP1, below, and the tools that run and prove them |
| `celestia/` | Celestia's formats, as far as the bridge relies on them: a blob's shares, a block's trees, and the commitment that names a blob |
| `celestia-stand-in/` | STUB: the stand-in for Celestia of the local runs. It also makes the proofs of places in blocks of the real network |
| `sp1-proof-check/` | Reads SP1's Groth16 key and proofs into the form Argo's code takes |
| `scripts/` | Fetches and tests the Argo source, builds SP1's programs, and turns a rented GPU off after a job |

The programs inside SP1, in `circuit-check/`:

| Program | What a proof of it shows |
|---|---|
| `program` | What a circuit's seed rebuilds to. A checker proves an operator's bad copy with it |
| `withdrawal` | That an operator paid a withdrawal matched to the deposit it claims. An operator answers a challenge with it ([below](#the-reduced-proof-program)) |
| `claim` | Nothing. STUB: it commits the circuit ID it is given. Only the step 5 regtest run and `prove`'s `claim` job use it |
| `costs` | Nothing: it measures parts of a rebuild |

## The pinned Argo source

Stage 2 builds on Argo's code at one commit of an open pull request, with one patch, `argo/decoder-fix.patch`. The source is fetched, not copied into this repository:

```sh
rust/scripts/fetch-argo.sh         # into rust/vendor/argo, which git ignores
rust/scripts/test-argo.sh          # Argo's own tests
rust/scripts/test-argo-review.sh   # the project's checks (argo/review/README.md), which CI runs too
```

An operator and a checker built differently could garble different bytes from one seed, and an honest operator's opened copy would then fail the circuit check. So every build uses the same commit, the toolchain in `rust-toolchain.toml`, and Argo's own package versions. Never run `cargo update` in `circuit/` or `circuit-check/program/`: their lock files keep those versions, and a test fails if one moves.

## Building the two programs the clients call

Fetch the Argo source first.

```sh
(cd rust/circuit && cargo test --release --locked && cargo build --release --locked)
(cd rust/celestia-stand-in && cargo test --release --locked && cargo build --release --locked)
```

They come out as `release/circuit` and `release/celestia-stand-in` in the target folder. `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` name them for the clients, as `wsl -e <the path in WSL>` from Windows (`src/circuitProgram.ts`).

## The programs inside SP1

A program's key names it byte for byte, and the judge contract holds the keys of the programs it takes proofs of. `build-programs.sh` builds the three programs inside SP1's Docker image, so that anyone who builds the same source gets the same files and the same keys, which it prints:

```sh
rust/scripts/build-programs.sh <folder>                 # the reduced proof program for deposits of 0.05 BTC
rust/scripts/build-programs.sh <folder> testnet4-run    # and for deposits of 0.002 BTC
```

It needs `cargo-prove` of SP1 v6.10.0 (`sp1up --version v6.10.0`), Docker and the Argo source. `rust/scripts/check-rebuild.sh` compares a rebuild inside SP1's executor with an ordinary one, and needs no GPU.

### Making a proof

A proof takes an NVIDIA GPU with 24 GB of memory. The jobs are `withdrawal` for an operator's answer to a challenge, `rebuild` for a checker's proof of a bad copy, and `claim` for tests. `npm run testnet:stage2 -- jobs` prints the ones a run waits for.

- **On your own GPU,** with the prover image:

  ```sh
  bash docker/run/build.sh --image prover
  docker run --rm azad-btc/prover:dev help
  ```

  Its `withdrawal` program is the build for 0.002 BTC. No GPU has made a proof with the image yet.

- **On a rented one,** `npm run gpu:rent -- --programs <folder> <job>` rents a pod on Runpod, makes the proof, brings it back and removes the pod. It takes your key in `RUNPOD_API_KEY`, and the folder of `build-programs.sh <folder> testnet4-run`. It has not made a real proof yet either.

- **By hand,** as the proofs so far were made. The GPU machine builds `prove` alone and takes the programs from the folder above, since programs it built itself could have other keys:

  ```sh
  cd rust/circuit-check
  CIRCUIT_CHECK_NO_PROGRAMS=1 cargo run --release --features cuda,native-gnark --bin prove -- cuda <folder> <job>
  ```

  With `mock` in place of `cuda` it runs the program and makes no proof, on any machine. On a rented pod, run the job under `scripts/pod-guard.sh`, which turns the pod off when the job ends or at a time cap.

The project's own proofs are kept as fixtures ([circuit-check/fixtures/README.md](circuit-check/fixtures/README.md)).

## Pinned program keys

`contracts/script/config/program-pins.json` lists each program's key with its build command, its sources and a fingerprint of them. The deploy settings hold the keys of the rebuild program and of the reduced proof program's two builds. A key holds only for the sources it was built from, so a unit test works each fingerprint out again and fails when a source has changed. A key of zero stands for no pinned build, and a deployment that needs it refuses.

To pin a key after a change:

1. Build the program with the command its pin names. A change to the reduced proof program, or to the layout of the storage it reads, takes both of its builds.
2. Put the key in the pin and in its constant in `HelperConfigStage2.s.sol`. The rebuild and claim programs' keys are also in `contracts/test/integration/DeployStage2Test.t.sol`. Put each file's SHA-256 in `docker/prover/programs.sha256`, whose `withdrawal.elf` is the 0.002 BTC build.
3. Run `npx vitest run test/unit/program-pins.test.ts`. It fails and shows the new fingerprint. Put that in the pin.
4. Run it again with the contract tests, and commit the constant, the pin file and the sources together.

## The reduced proof program

What an operator proves when its claim is challenged (`SPEC.md` section 2.7, item 6, and section 12, stage 2 build order step 7b).

- **On Ethereum,** from a state root, it reads the withdrawal, its match to the deposit, every earlier match, and the operator's place in the deposit's batch.
- **On Bitcoin,** it checks the payment, the work of the blocks on top of it, and how each earlier match ended.
- **Its output** is the ID of the operator's circuit for that deposit.

It is called reduced because it does not prove that the Ethereum state is final. STUB: one key vouches for the state root instead. The key's secret is public, so a run on any seed phrase can sign with it, and so can anyone else. The deposit size is built in, which is why there are two builds (`withdrawal-check/src/settings.rs`).

To run it on an input that `src/withdrawalProof.ts` gathered, with no proof made:

```sh
cd rust/circuit-check
cargo test --release -p withdrawal-check                       # the checks, on an ordinary machine
cargo run --release --bin withdrawal -- <input.json>           # inside SP1's executor
cargo run --release --bin withdrawal -- <input.json> --native  # the same checks, without SP1
cargo run --release --bin withdrawal -- --settings             # the deposit size and key this build holds
```

The binary, `release/withdrawal` in the target folder, is the program `WITHDRAWAL_PROGRAM` names. It is for deposits of 0.05 BTC. Add `-p circuit-check-script --features testnet4-run` for 0.002 BTC. Building it needs SP1's toolchain.
