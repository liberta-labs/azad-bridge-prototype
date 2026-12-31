#!/bin/bash
# Runs zBTC's client (aztec/client/zbtc-client.ts), which stage 2's testnet runner calls for the Aztec
# side of a run. Run it in WSL: bash aztec/scripts/client.sh <command> [--name value ...]
# ZBTC_NETWORK=testnet points it at Aztec's public testnet; the default is the local network.
set -euo pipefail
# shellcheck source=env.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/env.sh"
cd "$AZTEC_ROOT"
LOG_LEVEL="${LOG_LEVEL:-warn}" exec node client/zbtc-client.ts "$@"
