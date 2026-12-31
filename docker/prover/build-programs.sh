#!/usr/bin/env bash
# Builds the three pinned programs inside SP1's image, for the prover image's build
# (docker/prover/Dockerfile), and fails unless each file has the SHA-256 it is given.
#
# Usage: build-programs.sh <output folder> <checksum file>
#
# It runs what "cargo prove build --docker" runs inside this image for
# rust/scripts/build-programs.sh: the same cargo command, in the same folders under /root/program,
# with the same toolchain, target folders and compiler flags. Anything else gives other bytes and
# so other program keys than the deploy settings pin. The image holds the sources under
# /root/program, where that build mounts rust/.
set -euo pipefail

out="$1"
sums="$2"
mkdir -p "$out"

export RUSTUP_TOOLCHAIN=succinct
export RUSTC_BOOTSTRAP=1
export CFLAGS_riscv32im_succinct_zkvm_elf=-D__ILP32__
RUSTC="$(rustc --print sysroot)/bin/rustc"
export RUSTC

# The flags, joined as Cargo reads them from CARGO_ENCODED_RUSTFLAGS. The image base is the top of
# the prover's stack, 0x78000000.
flags=(
  -C passes=lower-atomic
  -C link-arg=--image-base=2013265920
  -C panic=abort
  --cfg 'getrandom_backend="custom"'
  -C llvm-args=-misched-prera-direction=bottomup
  -C llvm-args=-misched-postra-direction=bottomup
)
CARGO_ENCODED_RUSTFLAGS="$(IFS=$'\x1f'; echo "${flags[*]}")"
export CARGO_ENCODED_RUSTFLAGS

target=riscv64im-succinct-zkvm-elf

build() { # <program's folder> <its workspace's target folder> <built name> <file name> [cargo's other arguments]
  local folder="/root/program/$1" built="/root/program/$2/elf-compilation/docker"
  (cd "$folder" && CARGO_TARGET_DIR="$built" cargo build --release --target "$target" "${@:5}" --locked)
  cp "$built/$target/release/$3" "$out/$4"
}

# The rebuild program is a workspace of its own. The other two share circuit-check's.
build circuit-check/program circuit-check/program/target circuit-check-program rebuild.elf
build circuit-check/claim circuit-check/target circuit-check-claim claim.elf
# The reduced proof program with the testnet4 run's deposit unit: of its two pinned builds, the one
# whose proofs a run on testnet4 posts.
build circuit-check/withdrawal circuit-check/target circuit-check-withdrawal withdrawal.elf --features testnet4-run

(cd "$out" && sha256sum *.elf && sha256sum -c "$sums")
