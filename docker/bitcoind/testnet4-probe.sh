#!/bin/bash
# The testnet4 probe of SPEC.md section 12, stage 2 build order step 7f: does testnet4 mine a
# transaction shaped like the bridge's proof transaction, version 2, paying no fee, with a 0-value
# pay-to-anchor output, when a child spends the anchor and pays for both? Bitcoin Core relays such
# a parent with its child from release 31; older nodes refuse it. Version 3 is the control: Core 29
# and later take it in that form.
#
# It drives the project's testnet4 node (npm run testnet4:up) and a wallet in it named "probe".
#
#   docker/bitcoind/testnet4-probe.sh address        the wallet's address, for faucet coins
#   docker/bitcoind/testnet4-probe.sh split          one confirmed coin -> two coins of the wallet
#   docker/bitcoind/testnet4-probe.sh send [2|3]     the parent, in version 2 (default) or 3, and
#                                                    its child, as one package
#   docker/bitcoind/testnet4-probe.sh watch [2|3]    where the package stands
#
#   AZAD_TESTNET4_CONTAINER  the node's container. Default azad-btc-bitcoind-testnet4-1.
#   AZAD_PROBE_FEE_RATE      the package's fee rate, in sat/vB. Default 5.
#
# Testnets only. Its state, each package's transaction IDs, goes in .state/testnet4-probe/.
set -euo pipefail

CONTAINER=${AZAD_TESTNET4_CONTAINER:-azad-btc-bitcoind-testnet4-1}
RATE=${AZAD_PROBE_FEE_RATE:-5}
STATE_DIR="$(cd "$(dirname "$0")/../.." && pwd)/.state/testnet4-probe"
# The pay-to-anchor output: witness version 1 and the two bytes 0x4e73.
ANCHOR_ADDR=tb1pfees9rn5nz
ANCHOR_SPK=51024e73
# A key-path spend of a Taproot coin, in vbytes, and a Taproot output: the parts of the child's size.
TAPROOT_INPUT_VB=58
ANCHOR_INPUT_VB=41
TAPROOT_OUTPUT_VB=43
TX_OVERHEAD_VB=11

cli() { MSYS_NO_PATHCONV=1 docker exec "$CONTAINER" bitcoin-cli -testnet4 -rpcuser=azad -rpcpassword=azad-testnet4-only "$@"; }
w() { cli -rpcwallet=probe "$@"; }
field() { grep -m1 -o "\"$1\": \"\{0,1\}[^\",]*" | sed -E "s/\"$1\": \"?//"; }

need_wallet() {
  cli listwallets | grep -q '"probe"' && return
  cli loadwallet probe true >/dev/null 2>&1 || cli createwallet probe false false "" false true true >/dev/null
}

need_synced() {
  [ "$(cli getblockchaininfo | field initialblockdownload)" = "false" ] || { echo "The node is still in its initial block download"; exit 1; }
}

# The wallet's confirmed coins, largest first: txid, vout and amount, one coin a line.
coins() {
  w listunspent 1 | tr -d ' \n' | grep -o '{[^}]*}' |
    sed -E 's/.*"txid":"([0-9a-f]+)","vout":([0-9]+),.*"amount":([0-9.]+).*/\1 \2 \3/' | sort -k3 -nr
}

version_arg() {
  case "${1:-2}" in
    2|3) echo "${1:-2}" ;;
    *) echo "The version is 2 or 3" >&2; exit 2 ;;
  esac
}

case "${1:-}" in
address)
  need_wallet
  w getnewaddress faucet bech32m
  ;;
split)
  need_wallet
  need_synced
  read -r txid vout amount <<<"$(coins | sed -n 1p)"
  [ -n "${txid:-}" ] || { echo "The wallet holds no confirmed coin"; exit 1; }
  a=$(w getnewaddress parent bech32m)
  b=$(w getnewaddress fee bech32m)
  half=$(awk -v x="$amount" 'BEGIN { printf "%.8f", (x - 0.00001) / 2 }')
  sent=$(w send "{\"$a\": $half, \"$b\": $half}" null unset 2 "{\"inputs\": [{\"txid\": \"$txid\", \"vout\": $vout}], \"add_inputs\": false}")
  echo "Split $amount BTC into two coins: $(echo "$sent" | field txid). Wait for one confirmation."
  ;;
send)
  version=$(version_arg "${2:-}")
  need_wallet
  need_synced
  mapfile -t held < <(coins)
  [ "${#held[@]}" -ge 2 ] || { echo "The wallet needs two confirmed coins: run split, and wait for a confirmation"; exit 1; }
  read -r ptx pvout pamt <<<"${held[0]}"
  read -r ftx fvout famt <<<"${held[1]}"

  # The parent: all of its coin back to the wallet, and a 0-value anchor. It pays no fee.
  back=$(w getnewaddress back bech32m)
  praw=$(cli createrawtransaction "[{\"txid\":\"$ptx\",\"vout\":$pvout}]" "[{\"$ANCHOR_ADDR\":0},{\"$back\":$pamt}]" 0 false "$version")
  phex=$(w signrawtransactionwithwallet "$praw" | field hex)
  pdec=$(cli decoderawtransaction "$phex")
  pid=$(echo "$pdec" | field txid)
  pvsize=$(echo "$pdec" | field vsize)
  echo "Parent $pid: version $version, $pvsize vB, fee 0"
  echo "On its own: $(cli testmempoolaccept "[\"$phex\"]" | field reject-reason)"

  # The child: the anchor and a coin of the wallet in, one output back, and a fee for both.
  cvsize=$((TX_OVERHEAD_VB + ANCHOR_INPUT_VB + TAPROOT_INPUT_VB + TAPROOT_OUTPUT_VB))
  fee=$((RATE * (pvsize + cvsize)))
  out=$(awk -v f="$famt" -v s="$fee" 'BEGIN { printf "%.8f", f - s / 100000000 }')
  change=$(w getnewaddress change bech32m)
  craw=$(cli createrawtransaction "[{\"txid\":\"$pid\",\"vout\":0},{\"txid\":\"$ftx\",\"vout\":$fvout}]" "[{\"$change\":$out}]" 0 false "$version")
  # The anchor needs no signature. A key-path signature commits to every input's amount and
  # script, so the anchor's are given.
  chex=$(w signrawtransactionwithwallet "$craw" "[{\"txid\":\"$pid\",\"vout\":0,\"scriptPubKey\":\"$ANCHOR_SPK\",\"amount\":0}]" | field hex)
  cid=$(cli decoderawtransaction "$chex" | field txid)
  echo "Child $cid: version $version, pays $fee sats for both, $RATE sat/vB"

  result=$(cli submitpackage "[\"$phex\",\"$chex\"]")
  echo "Package: $(echo "$result" | field package_msg)"
  mkdir -p "$STATE_DIR"
  printf 'parent=%s\nchild=%s\nsent=%s\nheight=%s\n' "$pid" "$cid" "$(date -u +%FT%TZ)" "$(cli getblockcount)" >"$STATE_DIR/v$version"
  ;;
watch)
  version=$(version_arg "${2:-}")
  need_wallet
  # shellcheck disable=SC1090
  . "$STATE_DIR/v$version"
  echo "Version $version sent $sent at height $height; the node is at $(cli getblockcount)"
  for part in parent child; do
    id=${!part}
    if cli getmempoolentry "$id" >/dev/null 2>&1; then
      echo "  $part $id: in the node's mempool"
    else
      tx=$(w gettransaction "$id")
      echo "  $part $id: $(echo "$tx" | field confirmations) confirmations, block $(echo "$tx" | field blockheight)"
    fi
  done
  ;;
*)
  echo "usage: $0 address | split | send [2|3] | watch [2|3]"
  exit 2
  ;;
esac
