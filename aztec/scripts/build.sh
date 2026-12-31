#!/bin/bash
# Builds the Aztec contracts and the portal on L1, and links the release's npm packages for the tests.
# Run it in WSL: bash aztec/scripts/build.sh
set -euo pipefail
# shellcheck source=env.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/env.sh"

cd "$AZTEC_ROOT"
mkdir -p target
if [ ! -e node_modules ]; then
  ln -s "$AZTEC_DIR/node_modules" node_modules
fi
aztec compile

# The portal builds with the project's own Foundry, like the rest of contracts/.
cd "$REPO_ROOT/contracts"
"$HOME/.foundry/bin/forge" build
