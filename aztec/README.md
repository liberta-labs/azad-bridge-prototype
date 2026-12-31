# The Aztec side of the private token

zBTC, the private wrapped bitcoin on Aztec, with the fee reserve and the fee credit that pay its users'
fees (SPEC.md section 2.7, item 5; section 8, settled; stage 2 build order, steps 7c and 7e). Its L1 half
in the bridge is `contracts/src/AztecGate.sol`. The tests here run zBTC with a stand-in for it,
`contracts/src/StubAztecPortal.sol` (STUB).

| Path | What it is |
|---|---|
| `contracts/zbtc` | zBTC, with private balances only: a claim of a deposit by the secret behind its hash, a private transfer, a private burn of one unit that asks for a withdrawal, and a claim of a cancelled burn's refund |
| `contracts/fee_reserve` | The fee reserve, with no owner. Its Fee Juice, which anyone adds, pays for claims, refund claims and burns only, when the reserve is the transaction's first call and makes the claim or burn itself, within its caps on gas and fees |
| `contracts/fee_credit` | The fee credit, with no owner and a Fee Juice balance apart from the reserve's. Each user's private credit, loaded from Fee Juice bridged under a secret's hash, pays for that user's own transactions, such as transfers |
| `test-contracts/setup_then_revert` | TEST ONLY: makes a claim or burn during setup and then reverts in public, to show that a later revert keeps what the claim or burn used up and gave |
| `client/` | zBTC's client. It deploys zBTC and the fee reserve, claims, burns and claims refunds, lists the burns of zBTC's public logs (`burn-logs`), and gets the user's own burns back from the wallet (`burns`). `ZBTC_NETWORK=testnet` puts it on Aztec's public testnet ([docs/testnet-runs.md](../docs/testnet-runs.md#the-private-round-on-aztecs-public-testnet)) |
| `test/` | The tests, which run on Aztec's local network, the client's included |
| `scripts/` | Build, run the Noir unit tests, start or stop the local network, run the tests on it (`test.sh`), and run the client (`client.sh`) |

The cancel key is Poseidon2 of the separator "azad-btc/zbtc/cancel", read as one number, and the
secret, and the refund hash is the SHA-256 of the cancel key's 32 bytes. `test/harness.ts` works out
both the same way, and a burn the portal takes under them shows that zBTC did too.

## A burn's public log

A burn's message to L1 holds only a hash of what the burn names, so the burn also posts the values in
the clear, in a private log with no encryption, under one fixed tag: the bytes "azad-btc/zbtc/burn"
read as one number (`BURN_LOG_TAG`). Aztec mixes zBTC's address into the tag before the log is
published, so the tag on chain is the same for every burn and only zBTC can post under it. After the
tag come seven fields: the fee, the script's length, the script padded to 34 bytes as two 17-byte
numbers, the refund hash as two 16-byte numbers, and Aztec's hash of the secret, each big-endian.

Anyone can read the logs from an Aztec node (`getPrivateLogsByTags`) and bring each burn to the gate
once its epoch is proven, without hearing from the burner. `client/burns.ts` decodes a log and takes
it only if its transaction sent the message its values make. `burn-logs` prints what it finds, with
where each burn's message sits in Aztec's outbox once its epoch is proven. It reads only from the node
and opens no wallet, so several callers can run it at once from one state. The bridge's operators
bring burns this way, each reserved in the same call (`src/burnBringer.ts`), and the user's
withdrawal client brings its own only when no operator has after a set wait. `outbox-proof` keeps what
it finds with the user's burn, which can then be brought or cancelled later with no Aztec node.

The log shows what the gate shows once the burn is brought, and nothing of the burner's account: the
tests look for the burner's address, its keys and its Fee Juice balance's slot in everything a burn
publishes, and find none of them. The difference from a burn without the log is timing. The values are
public from the burn on, while the burn waits for its epoch to be proven, and they mark the burn's
transaction as a burn of zBTC. Without the log they would become public only when someone brought the
burn, since a burn's message on Aztec shows nothing of them.

## A burn's record in the burner's wallet

The client makes each burn's secret from the seed phrase and a random number (`burnSecretFrom` in
`client/burns.ts`), and the burn sends the burner an encrypted record (`BurnRecord`) of that number,
Aztec's hash of the secret, the fee and the script. The burner's wallet keeps the record, and a wallet
restored from the seed finds it again on Aztec, the way it finds the burner's notes. With the seed it
makes the secret again, and with the secret the cancel key and the refunds. `burns` lists the burns
the wallet's records show and takes into the client's state any it lacks, so a state lost or started
afresh gets its burns back.

The record holds no secret. Anyone the burner shows a viewing key to can read it, and the secret alone
cancels the withdrawal and claims its refunds. To everyone else it is one more encrypted log, the size
of a note's, and the nullifier every private event makes.

The tests check that the record holds neither the secret nor the cancel key, that another account in
the same wallet gets no record, and that a new wallet given only the burner's keys and the seed finds
the record, makes the secret again and claims a refund with it.

## Toolchain

Aztec 6.1.0, from Aztec's installer, in WSL on a Windows machine. It brings its own Noir
(1.0.0-rc.3) and Foundry (1.8.5) and needs Node.js 26: `scripts/env.sh` takes 26.12.0 from nvm where
nvm is installed, and the machine's own Node.js otherwise. The
contracts depend on `aztec-nr` at the same tag. The tests use the release's own npm packages, which
its installer locked, through a `node_modules` link that `scripts/build.sh` makes, so they add no
packages of their own.

## Running the tests

The project's run image holds this toolchain with the contracts compiled, and runs both sets of tests,
starting and stopping the local network itself, in ten to fifteen minutes:

```sh
docker run --rm -it azad-btc/run:dev aztec
```

Without the image, in WSL or another Linux shell, from the repository's root:

```sh
bash aztec/scripts/build.sh
bash aztec/scripts/noir-test.sh
bash aztec/scripts/local-network.sh start
bash aztec/scripts/test.sh
bash aztec/scripts/local-network.sh stop
```

The scripts need LF line endings. A Windows checkout with `core.autocrlf` gives them CRLF, which bash
refuses; `sed -i 's/\r$//' aztec/scripts/*.sh` puts them back without changing what git stores.

The local network starts its own Anvil on port 8546, away from the shared one on 8545, and its node
answers on port 8080. It keeps no state between starts. It builds a block only when a transaction
waits, so the tests send one to bring in an L1 message, and it settles each epoch by writing the
epoch's message root into the outbox with a cheat code, in place of a proof.
