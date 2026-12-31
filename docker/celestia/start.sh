#!/bin/sh
# Starts the project's light node on Mocha, Celestia's public testnet: the compose service
# celestia-light of compose.yaml, and celestia of docker/run/compose.yaml. Testnet only.
#
# MOCHA_CORE is the gRPC host of the consensus node that transactions and balance queries go
# through, and MOCHA_RPC the same provider's CometBFT RPC URL, which gives a new header store
# its starting height.
set -eu
home=/home/celestia
config="$home/config.toml"

# A store without headers starts syncing at the network's current height rather than across the
# whole pruning window: the run reads only blobs it publishes, and Mocha's peers serve old
# headers slowly. The height is read before the store is made. A start that made the store and
# then could not read the height would leave a store that every later start takes for an old one,
# syncing across the whole window.
height=
if [ ! -d "$home/data" ]; then
  height=$(curl -sf -m 30 "$MOCHA_RPC/status" | jq -r .result.sync_info.latest_block_height)
  case "$height" in
    '' | *[!0-9]*)
      echo "no block height from $MOCHA_RPC/status" >&2
      exit 1
      ;;
  esac
fi

# Makes the store on the first start. On later starts it keeps the store's settings and keys.
celestia light init --p2p.network=mocha

# While it starts, the node asks the consensus node for every validator's address, which takes
# longer than the default startup limit allows.
sed -i 's/^  StartupTimeout = .*/  StartupTimeout = "2m0s"/' "$config"

if [ -n "$height" ]; then
  sed -i "s/^    SyncFromHeight = .*/    SyncFromHeight = $height/" "$config"
fi

# A new store takes the network's head from its trusted peers and fails to start when the ones
# it asks do not answer. The image's default list holds some that do not, so the list names
# Mocha's own bootstrappers and 01node's.
peers=/dns4/da-bootstrapper-1.celestia-mocha.com/tcp/2121/p2p/12D3KooWPHgLgPTtPjuKtZjXbZRiUSVMvFpqek8T1we93auG3uoK
peers=$peers,/dns4/da-bootstrapper-2.celestia-mocha.com/tcp/2121/p2p/12D3KooWRmUch5JsfLgkDrhEGu8rSCeTP2nJvGPygkqRUWfqiAJ4
peers=$peers,/dns4/celestia-mocha-boot.01node.com/tcp/2121/p2p/12D3KooWMCHtyp3Ld7tGJQavrbwmzbbevBxNqLxY28dYjHAwiwGV

# The key named "payer" pays for every blob: a STUB for each operator paying its own
# (SPEC.md section 12, step 7). A new store holds only the key the node made for itself, and the
# node stops without "payer", so a keyring that does not list it gets a line on how to load it.
if ! cel-key list --keyring-backend test --node.type light --p2p.network mocha 2>/dev/null | grep -q '^ *name: payer$'; then
  echo 'This node has no key named "payer". If it stops for want of one, load the key from the host and start the node again:' >&2
  echo '  docker compose <the same file and profile> run --rm --entrypoint cel-key <this service> add payer --recover --keyring-backend test --node.type light --p2p.network mocha' >&2
fi

# The RPC skips auth tokens, so compose keeps it off the network: it answers on 127.0.0.1 alone,
# or to the containers beside it.
exec celestia light start --p2p.network=mocha \
  --core.ip="$MOCHA_CORE" --core.port=9090 \
  --keyring.keyname=payer \
  --headers.trusted-peers="$peers" \
  --rpc.addr=0.0.0.0 --rpc.skip-auth
