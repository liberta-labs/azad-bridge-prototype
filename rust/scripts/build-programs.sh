#!/usr/bin/env bash
# Builds the programs a mismatch judge holds keys for inside SP1's own Docker image, so that anyone
# who builds the same source gets the same bytes and the same program keys (SPEC.md section 12,
# "Stage 2 build order", steps 7 and 7b): the rebuild program, the STUB claim program, and the
# reduced proof program that takes the claim program's place. It writes rebuild.elf, claim.elf and
# withdrawal.elf into the folder it is given, and prints each file's SHA-256 and the program key SP1
# works out from it. A GPU machine proves these files. The reduced proof program has the STUB
# finality key and regtest's easiest target built in, and the design's deposit unit, 0.05 BTC.
# With "testnet4-run" after the folder, the reduced proof program is built with the testnet4 run's
# deposit unit, 0.002 BTC (withdrawal-check's feature of that name); the other two programs come
# out as they do without it. The deploy settings pin both builds, one for each unit.
#
# Usage: rust/scripts/build-programs.sh <folder> [testnet4-run]
# Needs cargo-prove from SP1 v6.10.0 (`sp1up --version v6.10.0`), a docker command that reaches a
# Docker engine, and the pinned Argo source (`fetch-argo.sh`).
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || { [ "$#" -eq 2 ] && [ "$2" != "testnet4-run" ]; }; then
  echo "usage: $0 <folder> [testnet4-run]" >&2
  exit 2
fi
features=()
if [ "$#" -eq 2 ]; then features=(--features "$2"); fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rust="$(dirname "$here")"
export PATH="$HOME/.sp1/bin:$HOME/.cargo/bin:$PATH"
mkdir -p "$1"
out="$(cd "$1" && pwd)"

# cargo-prove puts the build's arguments together itself, so it has to be the same release as
# the image. SP1's v6.10.0 is its commit d83ed91.
tag="v6.10.0"
if ! cargo prove --version | grep -q "(d83ed91 "; then
  echo "needs cargo-prove from SP1 v6.10.0; found: $(cargo prove --version)" >&2
  exit 1
fi

# The whole of rust/ is mounted into the image, because the rebuild program uses crates outside
# its own workspace. The source paths inside the image end up in a program's bytes, so every build
# mounts the same folder.
build() { # <program folder> <file name> [cargo prove build's other arguments]
  (cd "$rust/circuit-check/$1" &&
    cargo prove build --docker --tag "$tag" --locked --workspace-directory "$rust" \
      --output-directory "$out" --elf-name "$2" "${@:3}")
}
build program rebuild.elf
build claim claim.elf
build withdrawal withdrawal.elf "${features[@]}"

for name in rebuild claim withdrawal; do
  echo "$name.elf SHA-256 $(sha256sum "$out/$name.elf" | cut -d' ' -f1)"
  cargo prove vkey --elf "$out/$name.elf"
done
