#!/bin/bash
# Settings shared by the scripts here. Source it; it does not run anything.
#
# The Aztec toolchain is the release that aztec-up installs, in WSL or in the run image
# (docker/run/Dockerfile, which reads the version below), pinned to one version. The tests use that
# release's own npm packages, which its installer locked, through a node_modules link, so they add no
# packages of their own.

AZTEC_VERSION=6.1.0
AZTEC_DIR="$HOME/.aztec/versions/$AZTEC_VERSION"
export PATH="$AZTEC_DIR/bin:$PATH"

# Node.js from nvm, at the version the release asks for, where nvm is installed. A machine without
# nvm, such as the run image, has one Node.js, which has to be that version or a later one.
export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" >/dev/null
  nvm use --silent 26.12.0 >/dev/null
fi

AZTEC_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd -- "$AZTEC_ROOT/.." && pwd)"

# Aztec's local network starts its own Anvil. It runs on 8546, away from the shared Anvil on 8545.
export ANVIL_PORT=8546
export AZTEC_NODE_URL="${AZTEC_NODE_URL:-http://127.0.0.1:8080}"
export L1_RPC_URL="${L1_RPC_URL:-http://127.0.0.1:$ANVIL_PORT}"
NETWORK_LOG="$AZTEC_ROOT/target/local-network.log"
NETWORK_PID="$AZTEC_ROOT/target/local-network.pid"
