# Code from the review of Argo pull request 1

These files go with [the review](../argo-pr1-review.md), and `audit_checks.rs` with [the audit of failed evaluations](../failed-evaluation-audit.md). They were run against Argo at commit `ea0a384` with Rust 1.100.1. They are test code for Argo's crate, and are not part of this project's code.

| File | What it is | Where it goes in an Argo checkout |
|---|---|---|
| `../decoder-fix.patch` | The fix for finding 1: `try_unwrap_single` counts matches that agree as one | applied with `git apply` |
| `review_checks.rs` | T5, the checks for findings 1 to 3 | `src/garble/groth16_verifier/e2e_tests/review_checks.rs` |
| `edge_cases.rs` | T1, 11,170 badly formed and builder-only proofs against honestly built circuits | `src/garble/groth16_verifier/e2e_tests/edge_cases.rs` |
| `golden.rs` | T2, a program that prints 12 instance hashes to compare across machines | `src/bin/golden.rs` |
| `golden-expected.txt` | What `golden.rs` printed on x86_64 Linux. It printed the same 12 hashes on every target tried. | |
| `audit_checks.rs` | The audit's two computations on public constants: no pairing the evaluator computes can report a degenerate value, and one input can make at most one replica of the subgroup check ambiguous | `src/garble/groth16_verifier/e2e_tests/audit_checks.rs` |

## Run them with the project's script

```sh
rust/scripts/test-argo-review.sh              # everything, T1 last
rust/scripts/test-argo-review.sh quick        # the audit's computations, T5 and T2
rust/scripts/test-argo-review.sh hashes       # T2 alone
rust/scripts/test-argo-review.sh edge-cases   # T1
```

- **Its own checkout.** The script fetches the pinned source with the fix applied into `rust/vendor/argo-review`, and adds these files to it. The source the circuit code builds from, in `rust/vendor/argo`, is left as it is.
- **What fails it.** A failing test, a check that did not run, or hashes from T2 that differ from `golden-expected.txt`.
- **CI.** `.github/workflows/argo-review.yml` runs it when the pinned source, the toolchain, one of these files or a script in `rust/scripts/` changes, and by hand. `quick` and `edge-cases` run on x86-64, `edge-cases` as four jobs that share T1's cases between them, and `hashes` runs on arm64 as well.

The rest of this file sets up a checkout by hand, which is the way to run the tests without the fix.

## Set up a checkout

`review` is the path to this folder.

```sh
review=<the path to this folder>
git clone https://github.com/idealgroup/argo
cd argo
git fetch origin pull/1/head
git checkout ea0a384ff56051b42971d35cd7ea3a8148865133
mkdir -p src/garble/groth16_verifier/e2e_tests src/bin
cp "$review/review_checks.rs" "$review/edge_cases.rs" "$review/audit_checks.rs" src/garble/groth16_verifier/e2e_tests/
printf '\nmod review_checks;\nmod edge_cases;\nmod audit_checks;\n' >> src/garble/groth16_verifier/e2e_tests.rs
cp "$review/golden.rs" src/bin/golden.rs
```

To test with the fix, also apply the patch. Leave it out to test the reviewed code as it is.

```sh
git apply "$review/../decoder-fix.patch"
```

## Run

- **T5, the checks for findings 1 to 3:**
  - Command: `cargo test --release --locked review_finding -- --nocapture --test-threads=1`.
  - It prints what each check saw, in about 15 seconds after the build.
  - On the cases with a lost replica, it prints `DecodingError` without the fix and the secret with it.
- **T1, the edge cases:**
  - Command: `cargo test --release --locked review_t1 -- --nocapture --test-threads=1`.
  - It takes about 25 minutes on 16 threads, and must end with 0 failures.
  - `REVIEW_T1_SHARD=i/n` makes one run evaluate every n-th case from the i-th on. Runs with i from 0 to n - 1 evaluate every case once between them, which is how CI shares T1 between small machines.
- **T2, determinism:**
  - Command: `cargo run --release --locked --bin golden`.
  - Every machine must print the hashes in `golden-expected.txt`. The four for seeds 0 and 1, with N = 0 and N = 1, are the ones Argo's own golden-vector test pins.
- **The audit's computations:**
  - Command: `cargo test --release --locked audit_ -- --nocapture`.
  - They use public constants only and finish in under a second after the build.

## Other targets for T2

- **Program, not test.** T2 is a program rather than a test because Argo's test dependencies do not build on big-endian targets.
- **Linker settings.** Each target was built from WSL with Ubuntu's cross compilers. Set `CARGO_TARGET_<TRIPLE>_LINKER` and `CC_<triple>` to the target's cross gcc.
- **Running the Linux targets.** They run under QEMU user-mode emulation as `qemu-<arch> -L /usr/<arch>-linux-gnu`.
- **Special cases.**
  - 32-bit x86 Linux used `i686-linux-gnu-gcc`, since Ubuntu's `gcc-multilib` conflicts with the other cross compilers.
  - The 32-bit x86 build and the Windows (MinGW) build were linked with `-C target-feature=+crt-static`. That lets them run with no extra loader or libraries.
