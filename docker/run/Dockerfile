# The prototype in one image: a Bitcoin node and a local EVM node, the clients with their packages,
# the built contracts, the tools that deploy them, and the Rust programs the clients call. Run on
# its own it tests the prototype on local chains. docker/run/compose.yaml runs it beside nodes of
# the public test networks. Test networks only. Nothing in the image holds a key or a coin.
#
# Build it with docker/run/build.sh, which hands Docker the files as git holds them. A Windows
# checkout writes line ends as CRLF, which breaks a shell script inside a Linux image, and a
# checkout's folder holds files that must never reach an image, such as .env.
#
# Every part is pinned: Debian by its release, Bitcoin Core by its SHA-256, Foundry and Node.js by
# their image tags, the Rust toolchain by rust/rust-toolchain.toml, Argo by the commit in
# rust/scripts/fetch-argo.sh, SP1 by its release, the Solidity libraries by contracts/foundry.lock,
# and the npm packages by package-lock.json.
#
# It also holds Aztec's toolchain, with zBTC's contracts compiled, for the Aztec side's tests on
# Aztec's local network and for zBTC's client on Aztec's public testnet.
#
# Not in the image: the prover that makes real SP1 proofs, which needs an NVIDIA GPU and is an
# image of its own, docker/prover (the local runs read the proofs kept in
# rust/circuit-check/fixtures); and the keys, coins and endpoints of a run on public networks,
# which each tester brings.

ARG NODE_VERSION=26.13.1
ARG FOUNDRY_VERSION=v1.8.5
ARG SP1_IMAGE_VERSION=v6.10.0

# ---- Bitcoin Core, fetched and checked as docker/bitcoind/Dockerfile does it ----
FROM debian:trixie-slim AS bitcoin
ARG BITCOIN_VERSION=32.1
ARG BITCOIN_SHA256=61545c17c3120fb7412f896d248b11993af04ec8817aad3649c55b2afb044963
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 8 --retry-all-errors --retry-delay 3 -C - -o /tmp/bitcoin.tar.gz \
      "https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}/bitcoin-${BITCOIN_VERSION}-x86_64-linux-gnu.tar.gz" \
 && echo "${BITCOIN_SHA256}  /tmp/bitcoin.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/bitcoin.tar.gz -C /opt \
 && mv "/opt/bitcoin-${BITCOIN_VERSION}" /opt/bitcoin \
 && rm /tmp/bitcoin.tar.gz

# ---- The Solidity libraries git holds as submodules, at the commits contracts/foundry.lock names ----
# An export of the repository has their folders empty.
FROM debian:trixie-slim AS libs
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git jq \
 && rm -rf /var/lib/apt/lists/*
COPY contracts/foundry.lock /foundry.lock
RUN set -eu; \
    fetch() { \
      git init -q "$2"; \
      git -C "$2" fetch -q --depth 1 "$1" "$3"; \
      git -C "$2" checkout -q FETCH_HEAD; \
      test "$(git -C "$2" rev-parse HEAD)" = "$3"; \
      rm -rf "$2/.git"; \
    }; \
    fetch https://github.com/foundry-rs/forge-std /lib/forge-std \
      "$(jq -er '."lib/forge-std".rev' /foundry.lock)"; \
    fetch https://github.com/OpenZeppelin/openzeppelin-contracts /lib/openzeppelin-contracts \
      "$(jq -er '."lib/openzeppelin-contracts".tag.rev' /foundry.lock)"

# ---- The contracts, built where the image keeps them so that forge's cache holds there ----
FROM ghcr.io/foundry-rs/foundry:${FOUNDRY_VERSION} AS contracts
USER root
WORKDIR /azad/contracts
COPY contracts/ ./
COPY --from=libs /lib/forge-std lib/forge-std
COPY --from=libs /lib/openzeppelin-contracts lib/openzeppelin-contracts
RUN forge build
# The compiler forge fetched goes with the build, so that forge needs no network in the image.
# Where forge keeps it depends on whether ~/.svm exists.
RUN mkdir /svm \
 && if [ -d "$HOME/.svm" ]; then cp -a "$HOME/.svm/." /svm/; else cp -a "$HOME/.local/share/svm/." /svm/; fi

# ---- The Rust programs: the circuit tool, the Celestia stand-in, and the checks in SP1's executor ----
FROM debian:trixie-slim AS rust
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates clang curl git libclang-dev libprotobuf-dev libssl-dev pkg-config protobuf-compiler \
 && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo
ENV PATH=/opt/cargo/bin:/root/.sp1/bin:$PATH
# rustup alone: each build below takes the toolchain rust/rust-toolchain.toml names.
RUN curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
WORKDIR /src
COPY rust/ rust/
RUN bash rust/scripts/fetch-argo.sh
RUN cd rust/circuit && CARGO_TARGET_DIR=/build/circuit cargo build --release --locked
RUN cd rust/celestia-stand-in && CARGO_TARGET_DIR=/build/celestia cargo build --release --locked
# SP1's toolchain builds the programs that run inside the prover. The script crate holds them, and
# its `withdrawal` program runs the reduced proof program in SP1's executor, which makes no proof.
ARG SP1_VERSION=v6.10.0
RUN curl -fsSL https://sp1up.succinct.xyz | bash \
 && sp1up --version "${SP1_VERSION}"
RUN cd rust/circuit-check \
 && CARGO_TARGET_DIR=/build/check cargo build --release --locked -p circuit-check-script --bin withdrawal --bin circuit-check-script

# ---- The three programs whose keys the deploy settings pin, as docker/prover/Dockerfile builds them ----
# A tester who rents a GPU sends them to it (src/gpuRental.ts). The build fails unless every file
# is the pinned one.
FROM ghcr.io/succinctlabs/sp1:${SP1_IMAGE_VERSION} AS programs
COPY rust/ /root/program/
COPY --from=rust /src/rust/vendor/argo /root/program/vendor/argo
COPY docker/prover/build-programs.sh docker/prover/programs.sha256 /opt/azad/
RUN bash /opt/azad/build-programs.sh /programs /opt/azad/programs.sha256

# ---- Aztec's toolchain, at the release aztec/scripts/env.sh names, from Aztec's own installer ----
# Its compiler, its copy of Foundry, and the release's npm packages by the release's lock file.
# One of those packages builds native code as it installs, which takes Python and a C++ compiler,
# so the installer runs here and the image takes what it made. The user and the folder are the
# image's, since the toolchain is used from where it was installed.
FROM node:${NODE_VERSION}-trixie-slim AS aztec
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl g++ git make python3 \
 && rm -rf /var/lib/apt/lists/*
USER node
COPY --chown=node:node aztec/scripts/env.sh /tmp/aztec-env.sh
RUN version="$(sed -n 's/^AZTEC_VERSION=//p' /tmp/aztec-env.sh)" \
 && test -n "$version" \
 && curl -fsSL "https://install.aztec-labs.com/$version/install" | VERSION="$version" bash \
 && test -x "$HOME/.aztec/versions/$version/bin/aztec"

# ---- The image ----
FROM node:${NODE_VERSION}-trixie-slim AS run
# make runs the deploy targets of contracts/Makefile. The folders a volume may be mounted on exist
# in the image, owned by the user everything runs as, so a new volume starts out writable by it:
# the project's folder, a Bitcoin node's chain, and Foundry's keystore.
# curl, git and netcat are for Aztec's toolchain: its compiler fetches the contracts' Noir
# libraries with git, its test command waits for its test server with nc, and
# aztec/scripts/local-network.sh waits for the local network with curl. nano edits the settings files
# in the workbench.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git make nano netcat-openbsd openssl tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /azad /opt/azad/bin /home/node/.bitcoin /home/node/.foundry/keystores \
 && chown -R node:node /azad /home/node/.bitcoin /home/node/.foundry
COPY --from=bitcoin /opt/bitcoin/bin/bitcoind /opt/bitcoin/bin/bitcoin-cli /usr/local/bin/
COPY --from=contracts /usr/local/bin/forge /usr/local/bin/anvil /usr/local/bin/cast /usr/local/bin/
COPY --from=rust /build/circuit/release/circuit /build/celestia/release/celestia-stand-in \
     /build/check/release/withdrawal /build/check/release/circuit-check-script /opt/azad/bin/
COPY --from=programs /programs/ /opt/azad/programs/
COPY --chmod=0755 docker/run/azad /usr/local/bin/azad

USER node
WORKDIR /azad
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

# Aztec's toolchain goes under ~/.aztec, where the scripts in aztec/scripts look for it.
COPY --chown=node:node --from=aztec /home/node/.aztec /home/node/.aztec

COPY --chown=node:node . .
COPY --chown=node:node --from=libs /lib/forge-std contracts/lib/forge-std
COPY --chown=node:node --from=libs /lib/openzeppelin-contracts contracts/lib/openzeppelin-contracts
COPY --chown=node:node --from=contracts /azad/contracts/out contracts/out
COPY --chown=node:node --from=contracts /azad/contracts/cache contracts/cache
COPY --chown=node:node --from=contracts /svm /home/node/.svm

# zBTC and the contracts beside it, compiled with that release, as aztec/scripts/build.sh compiles
# them. aztec/node_modules is a link to the release's own packages, which the tests and zBTC's
# client run on.
RUN bash -euo pipefail -c '. aztec/scripts/env.sh \
 && cd "$AZTEC_ROOT" \
 && mkdir -p target \
 && ln -s "$AZTEC_DIR/node_modules" node_modules \
 && aztec compile'

# The programs the clients run as processes of their own (src/circuitProgram.ts,
# src/celestiaStandIn.ts, src/withdrawalProof.ts). A run that finds one unset skips its cases.
ENV CIRCUIT_PROGRAM=/opt/azad/bin/circuit \
    CELESTIA_STAND_IN=/opt/azad/bin/celestia-stand-in \
    WITHDRAWAL_PROGRAM=/opt/azad/bin/withdrawal
# The pinned programs, which "npm run gpu:rent" sends to a rented GPU.
ENV AZAD_PROGRAMS=/opt/azad/programs

# Which files the image was built from. A volume mounted on /azad keeps the files of the image it
# was first used with, and the entrypoint compares the two.
ARG AZAD_REVISION=unknown
USER root
RUN echo "${AZAD_REVISION}" > /opt/azad/revision \
 && cp /opt/azad/revision /azad/.image-revision \
 && chown node:node /azad/.image-revision
USER node

ENTRYPOINT ["tini", "--", "azad"]
CMD ["quick"]
