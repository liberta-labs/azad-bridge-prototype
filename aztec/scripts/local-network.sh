#!/bin/bash
# Starts or stops Aztec's local network, with its own Anvil on port 8546.
# Run it in WSL: bash aztec/scripts/local-network.sh start|stop
#
# The network keeps no state between runs: each start deploys Aztec's L1 contracts afresh.
set -euo pipefail
# shellcheck source=env.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/env.sh"
mkdir -p "$AZTEC_ROOT/target"

case "${1:-}" in
  start)
    if [ -f "$NETWORK_PID" ] && kill -0 "$(cat "$NETWORK_PID")" 2>/dev/null; then
      echo "already running: pid $(cat "$NETWORK_PID")"
      exit 0
    fi
    # setsid puts the network and its Anvil in a process group of their own, which stop ends.
    setsid aztec start --local-network >"$NETWORK_LOG" 2>&1 </dev/null &
    echo $! >"$NETWORK_PID"
    for _ in $(seq 1 180); do
      if curl -fsS -X POST -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"node_getBlockNumber","params":[]}' "$AZTEC_NODE_URL" >/dev/null 2>&1; then
        echo "up: node $AZTEC_NODE_URL, L1 $L1_RPC_URL"
        exit 0
      fi
      sleep 2
    done
    echo "the network did not come up; see $NETWORK_LOG" >&2
    exit 1
    ;;
  stop)
    if [ -f "$NETWORK_PID" ]; then
      kill -- -"$(cat "$NETWORK_PID")" 2>/dev/null || true
      rm -f "$NETWORK_PID"
    fi
    echo "stopped"
    ;;
  *)
    echo "usage: local-network.sh start|stop" >&2
    exit 2
    ;;
esac
