#!/bin/bash
# Runs the tests on a running local network. Run it in WSL: bash aztec/scripts/test.sh [node --test args]
set -euo pipefail
# shellcheck source=env.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/env.sh"
cd "$AZTEC_ROOT"
# One file at a time: the cases share one deployment and run in order.
LOG_LEVEL="${LOG_LEVEL:-info}" node --test --test-concurrency=1 --test-timeout=1800000 "$@" test/*.test.ts
