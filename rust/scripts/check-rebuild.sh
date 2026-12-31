#!/usr/bin/env bash
# Rebuilds one circuit twice, with the `circuit` program on this machine and with the prover's
# program inside SP1's executor, and fails unless the two give the same public values (SPEC.md
# section 12, "Stage 2 build order", step 5). No proof is made, so it needs no GPU.
#
# Usage: rust/scripts/check-rebuild.sh [<claim program key> <id> <seed> <operator key> <operator>]
# The first four are 32 bytes in hex with no prefix, and the operator's address is 20. Without them
# it rebuilds a made-up circuit.
#
# Set CARGO_TARGET_DIR to a folder on the Linux side when the source is under /mnt/c. SP1's
# toolchain has to be installed (`sp1up`), and the pinned Argo source fetched (`fetch-argo.sh`).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rust="$(dirname "$here")"
export PATH="$HOME/.sp1/bin:$HOME/.cargo/bin:$PATH"

if [ "$#" -eq 5 ]; then
  statement=("$@")
elif [ "$#" -eq 0 ]; then
  bytes() { printf "%0.s$1" $(seq "$2"); }
  statement=("$(bytes 0a 32)" "$(bytes 1d 32)" "$(bytes 5e 32)" "$(bytes 33 32)" "$(bytes 44 20)")
else
  echo "usage: check-rebuild.sh [<claim program key> <id> <seed> <operator key> <operator>]" >&2
  exit 2
fi

target="${CARGO_TARGET_DIR:-}"
echo "== the ordinary build"
(cd "$rust/circuit" && CARGO_TARGET_DIR="${target:+$target/circuit}" cargo build --release --locked)
circuit="${target:+$target/circuit}"
circuit="${circuit:-$rust/circuit/target}/release/circuit"
started=$SECONDS
expected="$("$circuit" rebuilt "${statement[@]}" | sed -n 's/.*"publicValues":"\([0-9a-f]*\)".*/\1/p')"
echo "public values: $expected"
echo "rebuilt in: $((SECONDS - started)) s"

echo "== inside SP1's executor"
cd "$rust/circuit-check"
CARGO_TARGET_DIR="${target:+$target/circuit-check}" SP1_PROVER=mock \
  cargo run --release --locked --bin circuit-check-script -- "${statement[@]}" "$expected"
