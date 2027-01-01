# Running on testnets

How to make each run on public test networks. [README.md](../README.md) says what the runs have shown.

**Testnets only.** Never use a key or a seed phrase that has held real funds.

Every run needs three things no repository holds: a Sepolia RPC URL, a beacon node's URL, and test coins from each network's faucet. The short run's steps are for the Docker image, which you [pull or build](../README.md#run-it-in-docker) first. The others are for a checkout, [set up](../README.md#set-it-up-without-docker) first, and [the last section](#in-the-container) says what differs in the image.

| Run | What it shows | Networks | GPU | Time |
|---|---|---|---|---|
| [The short run](#the-short-run) | One deposit, its withdrawal and the operator's payout | Sepolia, signet or testnet4, Mocha | No | 2 to 3 hours, an estimate |
| [Stage 1's run](#stage-1s-run) | The committee and the deposit, with the stub withdrawal path | Sepolia, signet | No | 1 to 3 hours |
| [Stage 2's run](#stage-2s-run) | Claims timed out, a theft proven, and each operator fault | Sepolia, signet, Mocha | Yes | A day or two |
| [The private round](#the-private-round-on-aztecs-public-testnet) | A private deposit and withdrawal through zBTC | The same, with Aztec's testnet | No | Hours |
| [The proven round](#the-proven-round-on-testnet4) | A challenged honest claim paid on a real proof | Sepolia, testnet4, Mocha | Yes | Hours |
| [The proof rounds](#the-proof-rounds-on-testnet4) | The same proof, with a cancelled claim and an alarm | Sepolia, testnet4, Mocha | Yes | Hours |

Hoodi works in Sepolia's place, except for the private round. Put Hoodi URLs in `AZAD_EVM_URL` and `AZAD_BEACON_URL`, give each deploy target `GAS_MULTIPLIER=130`, and expect to need about 20 times the ETH.

Every party waits on a real clock, so keep the machine awake and on mains while a run goes.

## The short run

The quickest run that takes one deposit the whole way: it is signed for, sent, minted, withdrawn and paid out on Bitcoin, and its operator is repaid. It makes no fault. It has passed on local chains and has not been tried on public networks.

Rehearse it first, on local chains, with no coins and no endpoints:

```bash
docker run --rm -it azad-btc/run:dev rehearse --settings settings/short-signet.toml
```

**What you need**

| | Amount |
|---|---|
| A Sepolia RPC URL, and a beacon node's URL | |
| Test ETH on Sepolia, for the funder | about 0.09 |
| Signet or testnet4 BTC, for the depositor | about 0.006 |
| TIA on Mocha, for the payer | about 2 |

Most of the bitcoin comes back to the run's own wallets. If Sepolia's fees rise, lower `AZAD_FUND_DIVISOR` (20 by default) so that `fund` hands out more ETH.

**1. Start the workbench and a Bitcoin node**, on the host, from a clone. For testnet4, write `testnet4` in place of `signet`:

```bash
git clone https://github.com/liberta-labs/azad-bitcoin-bridge-prototype.git
cd azad-bitcoin-bridge-prototype
docker compose -f docker/run/compose.yaml --profile signet up -d
docker compose -f docker/run/compose.yaml exec azad bash
```

The last command opens the workbench's shell. The steps below are made there unless they say otherwise. The node syncs meanwhile.

**2. Make the settings.** This writes `.env` with a new seed phrase and shows the addresses to fund:

```bash
npm run testnet -- init
npm run testnet:stage2 -- init
nano .env
```

Each `init` ends with a list of next steps. Follow this page in its place: the first list and its amounts are for [stage 1's run](#stage-1s-run).

In `.env`, set `AZAD_ROUNDS=short`, `AZAD_BEACON_URL`, and `AZAD_EVM_URL` if you have an endpoint of your own. For testnet4, also set `AZAD_BITCOIN_NETWORK=testnet4`, the node's `AZAD_RPC_URL` and `AZAD_RPC_PASSWORD` as `.env.example` shows them, and `AZAD_DEPLOYMENT=contracts/deployments/11155111-stage2-testnet4.json`. Then check the beacon node:

```bash
npm run testnet:beacon
```

**3. Load the Mocha key**, on the host. It asks for the seed phrase of `.env`. Then start the Mocha node:

```bash
docker compose -f docker/run/compose.yaml --profile mocha run --rm --entrypoint cel-key celestia add payer --recover --keyring-backend test --node.type light --p2p.network mocha
docker compose -f docker/run/compose.yaml --profile mocha up -d
```

**4. Fund the addresses** from each network's faucet: the funder on Sepolia, the depositor on signet or testnet4, and the payer on Mocha.

**5. Store the deployer's key** in Foundry's encrypted keystore, and put its address in `.env` as `DEPLOYER_ADDRESS`. Once the Bitcoin node has synced, hand out the ETH:

```bash
(cd contracts && make import-deployer)
npm run testnet:stage2 -- fund
```

**6. Deploy.** It asks for the keystore password. On signet:

```bash
(cd contracts && make deploy-stage2-testnet-run SETTINGS=settings/short-signet.toml)
```

On testnet4:

```bash
(cd contracts && make deploy-stage2-testnet4-run SETTINGS=settings/short-testnet4.toml)
```

**7. Check, then run.** `status` marks each line that needs something done. Ctrl-C stops the run, and the same command goes on with it:

```bash
npm run testnet:stage2 -- status
npm run testnet:stage2 -- run
```

**With zBTC on Aztec's testnet**, set `AZAD_ROUNDS=private` and `AZAD_ZBTC_CLIENT=env ZBTC_NETWORK=testnet bash /azad/aztec/scripts/client.sh` in step 2, and follow [the private round](#the-private-round-on-aztecs-public-testnet) before step 6. Deploy zBTC with `--unit 200000`, the deposit size of the short settings files.

## Stage 1's run

Build steps 4 and 5 of stage 1. Its withdrawal path is a stub.

1. Make `.env`, with a new seed phrase, and see the two addresses to fund. The run needs a little over 0.03 signet BTC. An `.env` already there keeps its seed phrase:

   ```bash
   npm run testnet -- init
   ```

2. In `.env`, set `AZAD_BEACON_URL` to a Sepolia beacon node that serves blobs. The signers and the helper refuse to start without one. `npm run testnet:beacon` checks it.

3. Start the signet node, and let it sync:

   ```bash
   npm run signet:up
   npm run testnet -- node
   ```

4. Store the deployer's key, and put its address in `.env` as `DEPLOYER_ADDRESS`:

   ```bash
   (cd contracts && make import-deployer)
   ```

5. Hand out ETH, deploy, and run `fund` again, which now splits the depositor's signet coin into one for each deposit and the operators' coins. That transaction has to confirm before the run:

   ```bash
   npm run testnet -- fund
   (cd contracts && make deploy-sepolia)
   npm run testnet -- fund
   ```

6. Run the operator cases, in two to three hours, or step 4's three epochs, in an hour or more:

   ```bash
   npm run testnet -- run withdrawals
   npm run testnet -- run
   ```

`npm run testnet -- status` shows the balances and where the contracts stand. If a run stops after a deposit request was queued, `npm run testnet -- finish <request id>` carries that request through to its mint. The signers' keys and the operators' payments are kept under `.state/`, so a run started again signs for the places it mined and never pays a withdrawal twice.

## Stage 2's run

The dispute and withdrawal cases, on Sepolia, signet and Celestia's Mocha (`SPEC.md` section 12, stage 2 build order step 7). Seven operators build real circuits, and three of them commit faults the run has to catch: a bad copy, seeds never posted and a false place on Celestia. The deposits are 0.05 BTC, in four rounds:

| Round | Cases | Posts a proof transaction |
|---|---|---|
| honest | A challenged honest claim paid, and a false claim cancelled | Yes |
| grace | A payment in the grace period, and a claim that times out | No |
| alarm-late | A circuit that fails to evaluate, and a challenger that is too late | Yes |
| lost-seed | A lost seed, a reservation that runs out, and a payment moved to another deposit after a theft | No |

On signet the two rounds that post proof transactions are set aside, since signet's miner does not take them, and the late challenger runs on its own. [The proof rounds](#the-proof-rounds-on-testnet4) make those two on testnet4.

The waits are the run's own, short enough to end in a day or two of signet blocks, and are not the spec's figures. The judge is SP1's, so the checker's proof of a bad copy is made on a GPU. `AZAD_WITHOUT_CAUGHT=1` leaves out the bad copy, and with it the GPU.

It uses the `.env` of [stage 1's run](#stage-1s-run), steps 1 to 4, and needs about 0.21 signet BTC and 13 TIA.

1. Name the Celestia relayer in `.env`, and see the run's accounts:

   ```bash
   npm run testnet:stage2 -- init
   ```

2. Hand out ETH, and gather the faucet addresses' coins into the depositor's wallet:

   ```bash
   npm run testnet:stage2 -- fund
   ```

3. Deploy. It asks for the keystore password:

   ```bash
   (cd contracts && make deploy-stage2-testnet-run)
   ```

4. The first time, load the seed phrase's key into the Mocha light node's volume. That key, `payer`, pays for every operator's blobs (STUB):

   ```bash
   docker volume create azad-btc-celestia
   docker compose --profile mocha run --rm --entrypoint cel-key celestia-light add payer --recover --keyring-backend test --node.type light --p2p.network mocha
   ```

   Then start the node:

   ```bash
   npm run mocha:up
   ```

5. Check, then run, with `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` set ([rust/README.md](../rust/README.md)):

   ```bash
   npm run testnet:stage2 -- status
   npm run testnet:stage2 -- run
   ```

`npm run testnet:stage2 -- jobs` lists each proof the run waits for, with the prover's job that makes it and where its file goes. The run keeps its state, its events and a log under `.state/`, so it can be stopped and started again.

The same rounds run on local chains, with short waits and the stand-in judge: `test/regtest/stage2-rounds.test.ts`.

## The private round on Aztec's public testnet

A private deposit is claimed on Aztec and burned, the burn is cancelled and refunded, and a second burn is paid out by an operator. `AZAD_ROUNDS=private` makes this round alone, with three operators and no fault. Set `AZAD_ZBTC_CLIENT` (step 4) together with it, since every command of the run refuses the one without the other. Each burn waits for its Aztec epoch to be proven on Ethereum, 35 to 60 minutes in an earlier run.

zBTC's client runs in WSL, or in the run image, with Aztec's own packages ([aztec/README.md](../aztec/README.md)). zBTC names the gate and the gate names zBTC, so zBTC is deployed first, with the address the gate will have. These steps come in place of the deploy in the run you are making:

1. Build the Aztec contracts, in WSL:

   ```bash
   bash aztec/scripts/build.sh
   ```

2. With `DEPLOYER_ADDRESS` in `.env`, see where the gate will land:

   ```bash
   (cd contracts && make gate-address)
   ```

3. Deploy zBTC and its fee reserve, naming that address. The funder's Sepolia ETH pays. Where the deposit size is not 5,000,000 satoshis, add `--unit` with it, since a claim works only when zBTC and the bridge have the same one:

   ```bash
   wsl -e env ZBTC_NETWORK=testnet bash <the checkout, as WSL names it>/aztec/scripts/client.sh deploy --gate <the gate's address>
   ```

4. In `.env`, set `AZTEC_ROLLUP` and `ZBTC_ADDRESS` from what it prints, `AZTEC_GATE` to the gate's address, and `AZAD_ZBTC_CLIENT` to the command of step 3 up to `client.sh`.
5. Deploy the bridge. It must be the deployer's next transaction. Where the gate would land elsewhere than `AZTEC_GATE`, the deploy refuses to start, and zBTC has to be deployed again.

On local chains, with Aztec mocked: `test/regtest/stage2-private-round.test.ts`, and `stage2-private-tools.test.ts` with the user's own deposit and withdrawal commands.

## The proven round on testnet4

One deposit, an honest claim that is challenged, and the operator's answer with a real proof of its paid withdrawal (`SPEC.md` section 12, steps 7i, 7aa and 7ac). It runs on testnet4, whose miners take a proof transaction with the child that pays for it. The deposit is 0.002 BTC, and every window counted in Bitcoin blocks is eight times the signet run's, since most testnet4 blocks are mined at difficulty 1 and carry nothing.

1. Make `.env` and load the Mocha key as in [stage 2's run](#stage-2s-run), steps 1 and 4. Then copy `.env` to `.env.testnet4`, which takes its place for this run, and set:

   | Setting | Value |
   |---|---|
   | `AZAD_BITCOIN_NETWORK` | `testnet4` |
   | `AZAD_RPC_URL`, `AZAD_RPC_PASSWORD` | The testnet4 node's, as `.env.example` shows them |
   | `AZAD_DEPLOYMENT` | `contracts/deployments/11155111-stage2-testnet4.json` |
   | `AZAD_ROUNDS` | `proven` |
   | `DEPLOYER_ADDRESS` | The deployer's address, which the proof needs |

2. Start the nodes:

   ```bash
   npm run testnet4:up
   npm run mocha:up
   ```

3. Hand out ETH, then deploy, once no other run uses this seed phrase's accounts:

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- fund
   (cd contracts && make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4)
   ```

4. Run, with `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` set:

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- run
   ```

5. When the run waits for the proof, `jobs` shows it: the prover's `withdrawal` job, made on a GPU ([rust/README.md](../rust/README.md)):

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- jobs
   ```

STUB: the proof takes one key's word for Ethereum's state, in place of a proof that the state is final. The key's secret is public, so the run signs with it whatever its seed phrase, and so can anyone else.

Where `WITHDRAWAL_PROGRAM` is set, the run also checks the proof's input in SP1's executor. It has to name the `testnet4-run` build, which holds this run's deposit size ([rust/README.md](../rust/README.md#the-reduced-proof-program)).

## The proof rounds on testnet4

The honest and alarm-late rounds of [stage 2's run](#stage-2s-run) alone. Follow the proven round's steps with `AZAD_ROUNDS=proof`.

- In the honest round, a second operator claims the same deposit with no paid withdrawal and answers its challenge with the honest operator's proof. Its own circuit takes that proof as invalid, so the claim is cancelled.
- In the alarm-late round, an operator reveals the same proof through a bad circuit. The challenger's evaluation fails, which is an alarm.

One GPU proof serves all three answers. The rounds pay out about 0.014 testnet4 BTC in all, 0.008 at once, and the operators' blobs cost about 5.6 TIA.

These rounds ran on testnet4 in December 2026 with proofs of a stand-in program (`SPEC.md` section 12, step 7f). They have not yet run on a public network with the real proof. On local chains: `test/regtest/stage2-proof-rounds.test.ts`.

## Starting a client by hand

Each client is a command of its own. The first lines of its file in `src/bin/` list the settings it takes, and `src/network.ts` the ones they share.

| Stage | Commands |
|---|---|
| Both | `client:relay`, `client:signer`, `client:helper`, `client:headers`, `client:deposit`, `client:withdraw` |
| Stage 1 | `client:operator`, `client:verifier` |
| Stage 2 | `client:stage2-operator`, `client:challenger`, `client:checker`, `client:blobstream` (STUB) |
| Local chains | `client:celestia` (STUB: the stand-in for Celestia) |

A client started this way does not read `.env`. Give it the file:

```bash
npx tsx --env-file=.env src/bin/signer.ts
```

- **Signer.** Set `AZAD_KEY_FILE`, or its signing keys are lost when it stops, and with them the places it mined.
- **Deposits and withdrawals** use zBTC through `AZAD_ZBTC_CLIENT`. `AZAD_DEPOSIT_TOKEN=public` or `AZAD_WITHDRAWAL_TOKEN=public` asks for the public test token instead. `AZAD_DEPOSIT_RESUME` and `AZAD_BURN_ID` carry on one that stopped.
- **Challenger.** It watches every claim on Bitcoin, minted deposit or not, and mints a deposit nobody has minted before it challenges a claim on it. An operator runs one beside itself with `AZAD_OPERATOR_CHALLENGER=1`.
- **Proofs.** The stage 2 operator and the checker read SP1's proofs from a folder, and log each one they lack as `proof-needed`, with the prover's job that makes it.

## In the container

`docker/run/compose.yaml` starts the run image as an idle workbench, with the nodes beside it. No run on public testnets has been made this way yet. The steps above are made in the workbench's shell, apart from these:

| Step | In the container |
|---|---|
| `npm run signet:up`, `testnet4:up`, `mocha:up` | The image holds no Docker. Start each node from the host: `docker compose -f docker/run/compose.yaml --profile signet up -d`, and the same with `testnet4` or `mocha` |
| Loading the Mocha key | From the host: `docker compose -f docker/run/compose.yaml --profile mocha run --rm --entrypoint cel-key celestia add payer --recover --keyring-backend test --node.type light --p2p.network mocha`. Without the key the node stops at its first start |
| `bash aztec/scripts/build.sh` | Not needed: the image holds the Aztec contracts compiled |
| Commands that start with `wsl -e env ZBTC_NETWORK=testnet bash` | `env ZBTC_NETWORK=testnet bash /azad/aztec/scripts/client.sh`, with what follows unchanged |
| A run with deposits of 0.002 BTC and a proof | Run `unset WITHDRAWAL_PROGRAM` first. The image sets it to the build for 0.05 BTC, and the run stops at the start while it is set |
| Restarting the workbench | Name the profile of each node that runs: `docker compose -f docker/run/compose.yaml --profile signet restart azad`. Without it the nodes keep running, cut off from the workbench |
