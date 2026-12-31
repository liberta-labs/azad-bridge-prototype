#!/usr/bin/env bash
# Runs one job of the prover on a rented machine that holds nothing of the project but what the
# rent command (src/bin/rent-gpu.ts) uploaded: it builds the `prove` program of
# rust/circuit-check/script where the machine has none yet, and runs the job with it.
#
# Usage: pod-job.sh <folder> <prover> <job> [the job's arguments]
#
# The folder holds rust/, the sources `prove` builds from; programs/, the three pinned programs
# with programs.sha256; in/, a job's input files; and out/, where its proof goes. The prover is
# "cuda" on a machine with an NVIDIA GPU, or "mock", which executes the program and makes no proof.
# The job and its arguments are `prove`'s, with file names as they are inside the folder.
#
# It installs what the build needs with apt, so it runs as root on an Ubuntu image.
set -euo pipefail

work="$1"
prover="$2"
shift 2
cd "$work"

# A program's key holds only for its exact bytes, so a job never runs on files that differ.
(cd programs && sha256sum -c programs.sha256)

GO_VERSION="${GO_VERSION:-1.24.4}"
export RUSTUP_HOME="${RUSTUP_HOME:-/root/.rustup}"
export CARGO_HOME="${CARGO_HOME:-/root/.cargo}"
export PATH="$CARGO_HOME/bin:/usr/local/go/bin:$PATH"

if [ ! -x bin/prove ]; then
  echo "== installing what the build needs"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    build-essential ca-certificates clang curl git libclang-dev libprotobuf-dev libssl-dev pkg-config protobuf-compiler
  if ! command -v cargo >/dev/null; then
    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
  fi
  # Go builds the Groth16 step into the program.
  if ! command -v go >/dev/null; then
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" | tar -xz -C /usr/local
  fi
  echo "== building the prover"
  # The target folder is outside the work folder: a rented pod's volume is small, and its
  # container disk is not.
  target="${AZAD_TARGET_DIR:-/root/job-target}"
  (cd rust/circuit-check \
    && CIRCUIT_CHECK_NO_PROGRAMS=1 CARGO_TARGET_DIR="$target" cargo build --release --locked \
         -p circuit-check-script --bin prove --features cuda,native-gnark)
  mkdir -p bin
  cp "$target/release/prove" bin/prove
fi

echo "== proving"
mkdir -p out
bin/prove "$prover" programs "$@"
