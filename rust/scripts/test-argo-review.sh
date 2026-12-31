#!/usr/bin/env bash
# Runs the checks the project wrote against the pinned Argo source: the computations of the audit
# of failed evaluations (rust/argo/failed-evaluation-audit.md) and the tests of the review of Argo's
# pull request (rust/argo/argo-pr1-review.md). They are test modules and a program of Argo's own
# crate, kept in rust/argo/review/, so they run inside a checkout of it.
#
# The checkout is this script's own, fetched by fetch-argo.sh on every run. The source the
# circuit code builds from therefore stays the pinned commit and the one patch, with nothing
# added, and the checks always run against exactly that.
#
# Usage: rust/scripts/test-argo-review.sh [quick|hashes|edge-cases|all]
#   quick       the audit's computations, the checks for the review's findings (T5) and the
#               instance hashes (T2)
#   hashes      the instance hashes alone: the one check that has to agree across machines
#   edge-cases  badly formed proofs against correctly built circuits (T1), which takes far longer
#   all         quick, then edge-cases (the default)
#
# REVIEW_T1_SHARD=i/n makes edge-cases evaluate every n-th case from the i-th on, so that n runs
# with i from 0 to n - 1 share T1 between them. Unset, one run evaluates every case.
#
# ARGO_REVIEW_DIR overrides where the checkout goes. The default is rust/vendor/argo-review, which
# git ignores. CARGO_TARGET_DIR overrides where the build goes. On WSL a folder on the Linux side
# builds much faster than one under /mnt/c.
set -euo pipefail

what="${1:-all}"
case "$what" in
  quick | hashes | edge-cases | all) ;;
  *)
    echo "usage: $0 [quick|hashes|edge-cases|all]" >&2
    exit 2
    ;;
esac

rust_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$rust_dir/.." && pwd)"
review="$repo_root/rust/argo/review"
toolchain="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$rust_dir/rust-toolchain.toml")"
dest="${ARGO_REVIEW_DIR:-$rust_dir/vendor/argo-review}"

ARGO_DIR="$dest" "$rust_dir/scripts/fetch-argo.sh"

# The test modules sit under Argo's end-to-end tests, whose helpers they use.
tests="$dest/src/garble/groth16_verifier/e2e_tests"
mkdir -p "$tests" "$dest/src/bin"
for module in audit_checks review_checks edge_cases; do
  cp "$review/$module.rs" "$tests/"
  printf '\nmod %s;\n' "$module" >> "$tests.rs"
done
cp "$review/golden.rs" "$dest/src/bin/"
cd "$dest"

# What a check printed is kept only long enough to read its result from it.
output="$(mktemp -d)"
trap 'rm -rf "$output"' EXIT

# Runs the tests whose names hold a filter, and fails unless exactly `count` of them ran and
# passed. Cargo passes a filter that matches no test, so the count is what shows a check ran.
run_tests() {
  local filter="$1" count="$2"
  shift 2
  local log="$output/tests.log"
  cargo "+$toolchain" test --release --locked --lib "$filter" -- --nocapture "$@" | tee "$log"
  if ! grep -q "^test result: ok\. $count passed; 0 failed; 0 ignored" "$log"; then
    echo "expected $count tests named $filter to run and pass" >&2
    exit 1
  fi
}

# Every machine must garble the same bytes from one seed (SPEC.md section 12). The first line
# of the program's output names the machine, so it is left out of the comparison.
check_hashes() {
  local out="$output/hashes.txt"
  cargo "+$toolchain" run --release --locked --bin golden | tee "$out"
  if ! diff <(grep -v '^target:' "$review/golden-expected.txt" | tr -d '\r') <(grep -v '^target:' "$out"); then
    echo "the instance hashes differ from golden-expected.txt" >&2
    exit 1
  fi
}

if [ "$what" = quick ] || [ "$what" = all ]; then
  run_tests audit_ 2
  run_tests review_finding 4 --test-threads=1
fi
if [ "$what" != edge-cases ]; then
  check_hashes
fi
if [ "$what" = edge-cases ] || [ "$what" = all ]; then
  run_tests review_t1 1 --test-threads=1
fi
echo "Argo review checks passed: $what"
