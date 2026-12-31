#!/bin/bash
# Runs the contracts' Noir unit tests. Run it in WSL: bash aztec/scripts/noir-test.sh [nargo test args]
set -euo pipefail
# shellcheck source=env.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/env.sh"
cd "$AZTEC_ROOT"
aztec test --workspace "$@"
