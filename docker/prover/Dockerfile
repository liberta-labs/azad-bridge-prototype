# The prover: makes the SP1 proofs a run on public test networks asks for, on an NVIDIA GPU, of
# the three programs whose keys the deploy settings pin (contracts/script/config/program-pins.json).
# It carries those programs, built here and checked against the SHA-256 of the files the pins were
# made from, and the `prove` program of rust/circuit-check/script. Test networks only.
#
# Build it with "docker/run/build.sh --image prover", which hands Docker the files as git holds
# them. SP1 asks for a GPU with 24 GB of memory and the CUDA 12 runtime. On a machine with no GPU
# the image still runs with AZAD_PROVER=mock, which executes a program and makes no proof. A
# container that rebuilds a circuit needs --shm-size=16g: SP1 runs a program through shared
# memory, and Docker's 64 MB stops that program with a bus error.
#
# Pinned: SP1's image by its release, the Rust toolchain by rust/rust-toolchain.toml, Argo by the
# commit in rust/scripts/fetch-argo.sh, Go and the CUDA runtime by their image tags.

ARG SP1_VERSION=v6.10.0
ARG GO_VERSION=1.24.4
ARG CUDA_VERSION=12.8.1

# ---- Argo's pinned source with the project's one change, which the rebuild program is built from ----
FROM debian:trixie-slim AS argo
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
COPY rust/scripts/fetch-argo.sh /src/rust/scripts/fetch-argo.sh
COPY rust/argo/decoder-fix.patch /src/rust/argo/decoder-fix.patch
RUN ARGO_DIR=/argo bash /src/rust/scripts/fetch-argo.sh

# ---- The three programs, built inside SP1's image as rust/scripts/build-programs.sh has it build them ----
# A program's key holds only for its exact bytes, and the paths of its sources end up in them, so
# the sources sit where that build mounts them. The build fails unless every file is the pinned one.
FROM ghcr.io/succinctlabs/sp1:${SP1_VERSION} AS programs
COPY rust/ /root/program/
COPY --from=argo /argo /root/program/vendor/argo
COPY docker/prover/build-programs.sh docker/prover/programs.sha256 /opt/azad/
RUN bash /opt/azad/build-programs.sh /programs /opt/azad/programs.sha256

# ---- Go, which builds the Groth16 step into the prover's program ----
FROM golang:${GO_VERSION} AS go

# ---- The prover's own program. It proves the files above and builds no program itself ----
FROM ubuntu:24.04 AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates clang curl git libclang-dev libprotobuf-dev libssl-dev pkg-config protobuf-compiler \
 && rm -rf /var/lib/apt/lists/*
COPY --from=go /usr/local/go /usr/local/go
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH=/opt/cargo/bin:/usr/local/go/bin:$PATH
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
WORKDIR /src
COPY rust/ rust/
RUN cd rust/circuit-check \
 && CIRCUIT_CHECK_NO_PROGRAMS=1 CARGO_TARGET_DIR=/build cargo build --release --locked \
      -p circuit-check-script --bin prove --features cuda,native-gnark

# ---- The image ----
FROM nvidia/cuda:${CUDA_VERSION}-runtime-ubuntu24.04 AS prover
# Everything runs as the image's own user, 1000, the number the run image's user has, so a proof
# written into a run's folder belongs to the run. SP1 keeps its GPU server and the files of its
# Groth16 step, several gigabytes fetched before the first proof, under ~/.sp1, which a volume keeps.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl openssl tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/azad/programs /home/ubuntu/.sp1 \
 && chown -R ubuntu:ubuntu /home/ubuntu/.sp1
COPY --from=programs /programs/ /opt/azad/programs/
COPY --from=build /build/release/prove /usr/local/bin/prove
COPY --chmod=0755 docker/prover/azad-prove /usr/local/bin/azad-prove
COPY --chmod=0755 rust/scripts/pod-guard.sh /usr/local/bin/pod-guard
# The project's license, and the notices for the code from others that the repository holds.
COPY LICENSE THIRD_PARTY_NOTICES.md /opt/azad/

# Which files the image was built from.
ARG AZAD_REVISION=unknown
RUN echo "${AZAD_REVISION}" > /opt/azad/revision

USER ubuntu
WORKDIR /home/ubuntu
ENTRYPOINT ["tini", "--", "azad-prove"]
CMD ["help"]
