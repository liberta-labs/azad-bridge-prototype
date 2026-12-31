# Bitcoin Core for the local regtest and signet nodes. Built from the official release tarball,
# pinned by SHA256. The checksum is the one published on bitcoincore.org and matched
# against three builder attestations (Emzy, Sjors, achow101) in bitcoin-core/guix.sigs.
FROM debian:trixie-slim

ARG BITCOIN_VERSION=32.1
ARG BITCOIN_SHA256=61545c17c3120fb7412f896d248b11993af04ec8817aad3649c55b2afb044963

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL --retry 8 --retry-all-errors --retry-delay 3 -C - -o /tmp/bitcoin.tar.gz \
      "https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}/bitcoin-${BITCOIN_VERSION}-x86_64-linux-gnu.tar.gz" \
 && echo "${BITCOIN_SHA256}  /tmp/bitcoin.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/bitcoin.tar.gz -C /opt \
 && ln -s "/opt/bitcoin-${BITCOIN_VERSION}/bin/bitcoind" /usr/local/bin/bitcoind \
 && ln -s "/opt/bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli" /usr/local/bin/bitcoin-cli \
 && rm /tmp/bitcoin.tar.gz

RUN useradd --create-home --uid 1000 bitcoin
USER bitcoin
WORKDIR /home/bitcoin
# The data folder exists in the image, owned by the node's user, so a volume mounted on it
# starts out writable by that user. The signet node keeps its chain in one.
RUN mkdir /home/bitcoin/.bitcoin

EXPOSE 18443
ENTRYPOINT ["bitcoind"]
