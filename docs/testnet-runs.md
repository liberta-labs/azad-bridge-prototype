# Runs on public testnets

The steps of each run on public test networks. [README.md](../README.md) says what the runs have shown.

The testnet runs use Sepolia and the public signet by default. Build steps 4 and 5 each ended with their run on Hoodi and the public signet, and a Hoodi RPC URL in `AZAD_EVM_URL` runs them there again; its deploy targets then take `GAS_MULTIPLIER=130` (`contracts/Makefile`). Testnets only: never use a key or seed phrase that has held real funds.

Each run needs what no repository holds: a Sepolia RPC URL, a beacon node's URL, test coins from each network's faucet, and the hours the networks take. [The last section](#in-the-container) says what differs when the steps are made from the Docker image.

## The short run

The quickest run that takes a deposit the whole way on public networks: one deposit is signed for, sent, minted, withdrawn and paid out on Bitcoin, and its operator is repaid (`AZAD_ROUNDS=short`). It makes no fault and needs no GPU. It has passed on local chains and has not been tried on public networks, where the estimate is two to three hours with the short settings files, most of it waiting for Bitcoin blocks and for the operators' circuits to clear.

Rehearse it first. The same file runs on local chains, with no coins and no endpoints:

```bash
docker run --rm -it azad-btc/run:dev rehearse --settings settings/short-signet.toml
```

**What you need**

| | For Sepolia with signet | For Sepolia with testnet4 |
|---|---|---|
| A Sepolia RPC URL, and a beacon node's URL | yes | yes |
| Test ETH on Sepolia, for the funder | about 0.09 | about 0.09 |
| Test bitcoin, for the depositor | about 0.006 signet BTC | about 0.006 testnet4 BTC |
| TIA on Mocha, for the payer | about 2 | about 2 |

Most of the bitcoin comes back to the run's own wallets. `AZAD_FUND_DIVISOR` sets how small a part of its Hoodi targets `fund` hands out on Sepolia, 20 by default: lower it if Sepolia's fees rise. Keep the machine awake and on mains while a run goes: every party waits on a real clock.

**1. Start the workbench and a Bitcoin node**, on the host, from a clone of the repository. The node syncs while you do the next steps. For testnet4, write `testnet4` in place of `signet`:

```bash
docker compose -f docker/run/compose.yaml --profile signet up -d
docker compose -f docker/run/compose.yaml exec azad bash
```

The second command opens the workbench's shell, where steps 2 to 7 are made unless they say otherwise.

**2. Make the settings.** The first command writes `.env` with a new seed phrase and shows the addresses to fund:

```bash
npm run testnet -- init
npm run testnet:stage2 -- init
nano .env
```

In `.env`, set `AZAD_ROUNDS=short`, `AZAD_BEACON_URL`, and `AZAD_EVM_URL` if you have an endpoint of your own. For testnet4, also set `AZAD_BITCOIN_NETWORK=testnet4`, the testnet4 node's `AZAD_RPC_URL` and `AZAD_RPC_PASSWORD` as `.env.example` shows them, and `AZAD_DEPLOYMENT=contracts/deployments/11155111-stage2-testnet4.json`. Then check the beacon node:

```bash
npm run testnet:beacon
```

**3. Load the Mocha key**, on the host. It asks for the seed phrase of `.env`. Then start the Mocha node:

```bash
docker compose -f docker/run/compose.yaml --profile mocha run --rm --entrypoint cel-key celestia add payer --recover --keyring-backend test --node.type light --p2p.network mocha
docker compose -f docker/run/compose.yaml --profile mocha up -d
```

**4. Fund the addresses** from each network's faucet: the funder on Sepolia, the depositor on signet or testnet4, and the payer on Mocha.

**5. Store the deployer's key** in Foundry's encrypted keystore, and put its address in `.env` as `DEPLOYER_ADDRESS`. Then hand out the ETH, once the Bitcoin node has synced:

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

**7. Check, then run.** `status` marks each line that needs something done. The run can be stopped with Ctrl-C and started again:

```bash
npm run testnet:stage2 -- status
npm run testnet:stage2 -- run
```

**With zBTC on Aztec's testnet**, run the private round in place of the short one: `AZAD_ROUNDS=private`, with the steps of [its section](#the-private-round-on-aztecs-public-testnet) before step 6. Deploy zBTC with `--unit 200000`, the deposit size of the short settings files. Its two burns each wait for an Aztec epoch to be proven on Ethereum, 35 to 60 minutes each in an earlier run.

## Stage 1's run

The run of stage 1's build steps 4 and 5.

1. Make the run's settings file. This writes `.env`, which git ignores, with a new seed phrase, and shows the two addresses to fund: one with Sepolia ETH and one with signet coins. The step 5 run needs a little over 0.03 signet BTC: two deposits, and the coins the operators pay a withdrawal and their fees from. It also writes `contracts/script/config/testnet-operators.json`, the STUB operators and stub verifier the deploy script reads, all from the seed phrase. With a `.env` already there, it keeps the seed phrase and writes that file again.

   ```bash
   npm run testnet -- init
   ```

2. `.env` names a public Sepolia endpoint as `AZAD_EVM_URL`, with `AZAD_LOG_CHUNK=10000` and `AZAD_POLL_MS=6000` for its limits on log ranges and on how often a machine may ask. Any Sepolia RPC URL serves in its place. Set `AZAD_BEACON_URL` to a Sepolia beacon node that serves blobs: the signers and the helper refuse to start without one, and `npm run testnet:beacon` checks that a node serves what a run needs.

3. Start the project's own signet node and let it sync. It is pruned and keeps its chain in a Docker volume, which stopping the regtest nodes does not remove:

   ```bash
   npm run signet:up
   ```

   ```bash
   npm run testnet -- node
   ```

4. Store the deployer's key, from `contracts/`. It lives in Foundry's encrypted keystore, never in a file. See [contracts/README.md](../contracts/README.md). Then put the deployer's address in `.env` as `DEPLOYER_ADDRESS`:

   ```bash
   make import-deployer
   ```

5. Hand ETH from the funded address to the clients' accounts and to the deployer:

   ```bash
   npm run testnet -- fund
   ```

6. Deploy the contracts, from `contracts/`:

   ```bash
   make deploy-sepolia
   ```

7. Run `fund` again. With the contracts deployed, it pays out the depositor's signet coin in one transaction: one coin for each deposit, and the operators' coins. It has to confirm before the run:

   ```bash
   npm run testnet -- fund
   ```

8. Run the operator cases of step 5. After the deposits, one reservation has to run out, which takes an hour, and then a payment, a claim and a waiting period of three signet blocks have to confirm, so the run takes two to three hours:

   ```bash
   npm run testnet -- run withdrawals
   ```

   `npm run testnet -- run` runs the three epochs of step 4 instead, in an hour or more.

`npm run testnet -- status` shows the balances, the depositor's and the operators' coins, and where the contracts stand at any point.

If a run stops after a deposit request was queued, `npm run testnet -- finish <request id>` carries that request through to its mint: it checks the committee's work, sends the deposit unless Bitcoin already has it, and mints. `npm run testnet -- run heartbeat` runs a single epoch with an empty batch. A run on a deployment that was used before starts at the first epoch its own clients mine, because that run's clients may not hold the keys of earlier places. The signers keep their keys under `.state/`, so a run that is started again signs for the places its signers mined before. The operators keep the payments they send under `.state/`, which git ignores, so a step 5 run that is started again never pays a withdrawal twice.

Each client can also be started by hand, with the settings `src/network.ts` describes. A client started this way takes them from the environment and does not read `.env`, which only the `testnet` commands do: `npx tsx --env-file=.env src/bin/signer.ts` gives it the file. The clients are `npm run client:relay`, `client:signer`, `client:helper`, `client:headers`, `client:deposit`, `client:operator`, `client:verifier` and `client:withdraw`. A signer client keeps the lists of signing keys its reveals registered in the file `AZAD_KEY_FILE` names, so one that is restarted signs on for the places it mined; without that file they live in its process alone. The file counts its writes, and a client that starts again takes the whole, newer file a write left beside it where a power cut undid the write's last step (`src/keyStore.ts`). A list goes once the chain shows that its credit can take no place, and stays whenever the reveal that registered it may have reached a node. The relay keeps a post only with the signature of the place it is posted for, under that place's key, and every reader passes over a post without one, so nobody else posts under a seat's name. `client:deposit` carries on a request an earlier run queued when `AZAD_DEPOSIT_RESUME` names it. `client:deposit` and `client:withdraw` use zBTC on Aztec unless `AZAD_DEPOSIT_TOKEN=public` or `AZAD_WITHDRAWAL_TOKEN=public` asks for the public test token. On testnets the two tokens are tzBTC and taBTC (SPEC.md section 8). Only taBTC carries its name on chain, as the test token's ERC-20 symbol; zBTC's contract has no name or symbol, so this page calls it zBTC. For zBTC each needs `AZAD_ZBTC_CLIENT`, the command that runs zBTC's client: for a deposit it makes the secret, keeps it, and claims the unit with it; for a withdrawal it burns the unit and claims what the desk sends back to Aztec. Operators bring burns to the desk: an operator client given `AZAD_ZBTC_CLIENT` reads zBTC's public logs and brings the burns its plan names once their epoch is proven, reserving each with the plan's deposit in the same call (`requestPrivateWithdrawalAndReserve`). So a private withdrawal waits for an operator, and brings the burn itself, by the plain call from the depositor's account, only after `AZAD_BRING_AFTER_SECONDS` (1800 by default, or `never`). A private withdrawal that stopped after its burn is carried on by running it again with `AZAD_BURN_ID`, the burn's name, which it logs first. A deployment with no gate to Aztec takes the public token alone. Stage 2's own clients are `client:stage2-operator`, `client:challenger` and `client:checker`, beside `client:blobstream`, the STUB relayer of Celestia's data roots, and `client:celestia`, the stand-in for Celestia that the local runs use. Each needs the circuit program, and its file in `src/bin/` lists the settings it takes on top of those. The challenger watches every claim on a deposit, whether the deposit has minted or not: it reads each Bitcoin block for transactions with a deposit's shape and for the spends of their tickets, and keeps that scan in its state folder, starting `AZAD_SCAN_BACK_BLOCKS` blocks under the tip where it keeps none (1008 by default). A claim on a deposit that has not minted has no withdrawal behind it, since the portal matches a withdrawal only to a minted deposit, so the challenger mints the deposit and then challenges the claim. It also mints a deposit nobody has minted as the request's deadline nears (`AZAD_MINT_LEAD_SECONDS`, a day by default). A challenge of its own that waits through a block unmined it sends again on the same coin at twice the fee rate, up to `AZAD_CHALLENGE_FEE_RATE_CAP` (100 sat/vB by default), which it pays once the claim's first wait is nearly over. An operator runs such a challenger beside itself with `AZAD_OPERATOR_CHALLENGER=1`, paying from a Bitcoin key of its own at `m/86'/1'/4'/0/<operator>` (`src/network.ts`). That challenger mints a deposit nobody has minted only where `AZAD_MINT_LEAD_SECONDS` is set, since the operator's ETH pays for the mint. The three clients build and check circuits for the statement the circuit check's judge names (`src/judge.ts`). Where the judge is `Sp1MismatchJudge`, the operator and the checker read SP1's proofs from a folder, and log each one they lack as `proof-needed` with the prover's job that makes it.

## Stage 2's run

Stage 2's build order step 7 runs step 6's cases on Sepolia, the public signet and Celestia's Mocha (`src/stage2Rounds.ts`). The deposits are 0.05 BTC, and they go in four rounds, one after another, so that a round's coins come back before the next round needs them: an honest claim and a cancelled one; a payment in the grace period and a claim that times out; an alarm and a challenger that is too late; and a lost seed, a reservation that runs out, and a payment whose deposit is stolen before it is proven, which takes another. On public signet the first and third rounds are set aside, because their answers post proof transactions that signet's miner does not take, and the challenger that is too late runs on its own after the others (SPEC.md, stage 2's build order step 7). On testnet4, whose miners take such a transaction with the child that pays for it, all four rounds run (step 7f): set `AZAD_BITCOIN_NETWORK=testnet4` and point `AZAD_RPC_URL` and `AZAD_RPC_PASSWORD` at the testnet4 node, as `.env.example` shows, and deploy for the run. A run keeps to the network it started on. The operator faults run alongside: a bad copy the checker catches, seeds never posted and a false place. The judge is SP1's, so the proof that answers a challenge and each mismatch proof are made on a GPU. What a challenged operator proves is the reduced proof program, built for the deployment's deposit unit: the withdrawal's record on Ethereum and its payment on Bitcoin. One such proof serves the rounds' three answers: the honest claim's own, and the cancelled claim's and the alarm's, which reveal the same proof through circuits it was not made for. The deployment's claim waits, reservations and windows are the run's own, short enough for the rounds to end in a day or two of signet blocks, and are not the spec's figures. Among them, a deposit mints ten minutes after its epoch ends, where the starting figures wait an hour: a claim's first wait is six signet blocks, about an hour, and within it a challenger mints a deposit that has not minted, shows the claim on it and gets its challenge mined. The deploy settings refuse figures that open the mints later than that (`contracts/README.md`). The signers, the helper and the challenger each need `AZAD_BEACON_URL`, and the helper sends from a second account of its own while the committee's word waits, the seed phrase's account 35, which `fund` tops up as it does the helper's. STUB: the light node's key named `payer` pays for every operator's blobs, and the header source and the light client each take their data from one key.

It uses the `.env` of the run above: its seed phrase, its Sepolia RPC URL and its funded addresses. Sepolia is the L1 of Aztec's public testnet, and takes Hoodi's settings. A Hoodi URL in `AZAD_EVM_URL` puts the run on Hoodi instead, where step 7 first ran: `make deploy-stage2-sepolia` and `deploy-stage2-testnet-run` deploy to whichever chain the URL names, and on Hoodi they take `GAS_MULTIPLIER=130`. On Sepolia the bridge also mints zBTC on Aztec when `AZTEC_ROLLUP` and `ZBTC_ADDRESS` are set: zBTC is deployed on Aztec first, naming as its portal the gate's address that `forge script script/DeployStage2.s.sol:DeployStage2 --sig "gateAddress(address)" <deployer>` prints, and the deploy must then be the deployer's next transaction (SPEC.md, stage 2's build order step 7e). The depositor's signet wallet pays out each round's coins, and the run needs about 0.21 signet BTC there, or about 0.27 testnet4 BTC with all four rounds on testnet4. The `payer` key needs about 13 TIA for the operators' kept copies. It is the seed phrase's Celestia account at `m/44'/118'/0'/0/0`, which `cel-key add payer --recover` loads into the node's keyring.

1. Name the Celestia relayer in `.env` for the deploy script, and see the run's accounts:

   ```bash
   npm run testnet:stage2 -- init
   ```

2. Hand ETH from the funder to the run's accounts and to the deployer, and gather the coins of the depositor's faucet addresses into its wallet:

   ```bash
   npm run testnet:stage2 -- fund
   ```

3. Deploy with the run's settings, from `contracts/`. It asks for the keystore password:

   ```bash
   make deploy-stage2-testnet-run
   ```

4. Start the Mocha light node, and the signet node (`npm run signet:up`) or the testnet4 node (`npm run testnet4:up`) if it is not running. The light node keeps its store and its keys in a Docker volume:

   ```bash
   npm run mocha:up
   ```

5. Check the deployment, the balances on all three networks and where the run stands. It marks each line that needs something done:

   ```bash
   npm run testnet:stage2 -- status
   ```

6. Run the rounds, with `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` set in `.env` or the shell. The challenger proves a false place with the second program (`rust/README.md`), from the block the place is in:

   ```bash
   npm run testnet:stage2 -- run
   ```

The run keeps its state, every event, each client's folder and a log of every line under `.state/`, so Ctrl-C stops it and running it again goes on from where it stood. It lists every proof it waits for: the honest claim's, once its payment is deep enough for the program's input to be gathered, and each proof a client asks for, such as the checker's mismatch proofs. `npm run testnet:stage2 -- jobs` shows each, with the prover's job that makes it (`rust/README.md`) and where its file goes.

`docker/bitcoind/testnet4-probe.sh` is the probe that showed testnet4's miners take such a transaction: it sends a version 2 parent with no fee and a 0-value anchor, with a child that pays for both, and a version 3 copy as a control.

The same rounds run as a dry run on the local chain, regtest and the stand-in for Celestia, with step 6's short waits and the stand-in judge, and are stopped and started again once on the way: `test/regtest/stage2-rounds.test.ts`, under `npm run test:regtest`, when `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` are set. The dry run adds the private round, with Aztec's inbox and outbox as mocks beside the bridge.

## The private round on Aztec's public testnet

The private round (SPEC.md, stage 2's build order step 7e) runs last when the deployment has a gate to Aztec and `AZAD_ZBTC_CLIENT` names zBTC's client. With `AZAD_ROUNDS=private` the run makes the private round alone, with its three operators, operators 0, 1 and 4, each committing three copies to keep the one circuit its request takes, and none of the other rounds' faults: it takes hours rather than days, and a small part of the Celestia blobs. `test/regtest/stage2-private-round.test.ts` is its dry run on the local chain, and `test/regtest/stage2-private-tools.test.ts` makes the same round with the user's own depositor and withdrawal commands in place of the run's calls, reaching the mocked Aztec through a mock of zBTC's client. The run's account on Aztec claims the private deposit's unit, burns it, and the run cancels the burn's request with its cancel key. The account claims the refund and burns again, and operator 0 pays that withdrawal. A burn reaches Ethereum only once its epoch is proven there, so the round waits for that twice.

The client (`aztec/client/zbtc-client.ts`) runs in WSL, or in the run image, with the Aztec release's own packages (`aztec/README.md`). Aztec's public testnet runs on Sepolia and takes real proofs, so each of the client's transactions is proven on the machine that runs it. zBTC names the gate and the gate names zBTC, so zBTC is deployed first, with the address the gate will have.

The public Sepolia endpoint in `.env.example` serves: it reads at most 10,000 blocks of logs at a time, hence `AZAD_LOG_CHUNK=10000`. On Sepolia, `npm run testnet:stage2 -- fund` tops each account up to a twentieth of its Hoodi target, about 0.09 ETH in all for the full run with what the funder keeps, and the deployer is one of those accounts. With `AZAD_EVM_URL` naming Sepolia, these steps come in place of step 3 above:

1. Build the Aztec contracts, in WSL: `bash aztec/scripts/build.sh`.
2. With `DEPLOYER_ADDRESS` in `.env`, see where the gate will land. It sends nothing:

   ```bash
   cd contracts && make gate-address
   ```

3. Deploy zBTC and its fee reserve on Aztec's testnet, naming that address. The funder's Sepolia ETH pays to mint and bridge Fee Juice twice: for the deployer's transactions, and for the reserve, which pays every claim and burn of the run. It prints zBTC's address and records it in `contracts/deployments/11155111-zbtc.json`:

   ```bash
   wsl -e env ZBTC_NETWORK=testnet bash <the checkout, as WSL names it>/aztec/scripts/client.sh deploy --gate <the gate's address>
   ```

   Where the settings file sets another deposit size than 5,000,000 satoshis, add `--unit` with that size: a claim on Aztec works only when zBTC and the bridge have the same one.

4. Set `AZTEC_ROLLUP` (the rollup the client's result names), `ZBTC_ADDRESS` and `AZTEC_GATE` in `.env`, and `AZAD_ZBTC_CLIENT` to the command of step 3 without `deploy` and what follows it.
5. Deploy with step 3 above. It must be the deployer's next transaction: the deploy refuses to start when the gate would land elsewhere than `AZTEC_GATE`, and zBTC would then need deploying again.

Then go on with steps 4 to 6 above.

## The proven round on testnet4

Step 7i's round, which the latest public run made again (`SPEC.md` section 12, steps 7i and 7aa): one deposit, an honest claim that is challenged, and the operator's answer with a real proof of the reduced proof program. It runs on testnet4, whose miners take a proof transaction with the child that pays for it. The run makes that round alone (`AZAD_ROUNDS=proven`). The deposit is 0.002 BTC, and every window counted in Bitcoin blocks is eight times the signet run's, since most testnet4 blocks are mined at difficulty 1 and carry nothing (SPEC.md, stage 2's build order step 7f). The dispute window is ten minutes in place of six hours: no commit of the round is meant to fail a check, and every commit waits the whole window before it clears. For the same reason as the windows, the run's challenger starts its scan of Bitcoin 8,064 blocks back, eight times its default, unless `AZAD_SCAN_BACK_BLOCKS` names another figure.

The run keeps its settings in `.env.testnet4`, beside `.env`: `AZAD_EVM_URL` names Sepolia, `AZAD_BITCOIN_NETWORK=testnet4` with `AZAD_RPC_URL`, `AZAD_RPC_USER` and `AZAD_RPC_PASSWORD` for the testnet4 node (`compose.yaml`), `AZAD_DEPLOYMENT` names `contracts/deployments/11155111-stage2-testnet4.json`, and `AZAD_ROUNDS=proven`. The runner reads it with `AZAD_ENV_FILE=.env.testnet4`, and make with `ENV_FILE=../.env.testnet4`. The file takes `.env`'s place and adds nothing to it, so it also holds what `.env` holds: the seed phrase, the relayers' addresses, `DEPLOYER_ADDRESS`, which the round needs, `AZAD_BEACON_URL` and the endpoint's limits.

1. Start the testnet4 node and the Mocha light node: `npm run testnet4:up` and `npm run mocha:up`.
2. Deploy on Sepolia, from `contracts/`, once no other run uses this seed's accounts there: every run on one seed phrase shares them, the helper's included. It asks for the keystore password:

   ```bash
   make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4
   ```

   The deployment's judge takes proofs of the reduced proof program's build for 0.002 BTC (`rust/README.md`, "Pinned program keys").

3. Top up the accounts, and gather the faucet addresses' coins into the depositor's wallet:

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- fund
   ```

4. Run the round, with `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` set. The operator's answer takes a proof of the reduced proof program, the prover's `withdrawal` job, made on a GPU (`rust/README.md`). `AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- jobs` lists it once the run waits for it:

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- run
   ```

STUB: the program takes one key's word for Ethereum's state roots, in the place of a proof that the state is final. The key's secret is public (`stubFinalitySecret` in `src/withdrawalProof.ts`), so the run signs with it whatever its seed phrase, and so can anyone else, for a state that never was. Where `WITHDRAWAL_PROGRAM` is set, it has to name the `testnet4-run` build, which holds this deployment's deposit unit.

## The proof rounds on testnet4

Step 7f's two rounds, honest and alarm-late, whose answers post proof transactions. They run on the proven round's deployment, with its settings file and `AZAD_ROUNDS=proof` in the place of `proven`, and with their four operators: operators 0 and 1 commit 9 copies each, operator 3 six with its bad copies, and operator 4 three. The honest round is the proven round with a false claim beside it: operator 1 claims the same deposit with no paid withdrawal and answers its challenge with operator 0's proof, which its own circuit takes as invalid, so the challenger cancels the claim. In the alarm-late round operator 3 reveals that proof through a bad circuit. The key it reveals cannot decrypt the circuit's tables, so the challenger's evaluation fails whatever the proof, which is an alarm. One GPU proof, the honest claim's, serves all three answers.

Step 7f ran the two rounds on testnet4 with proofs of a stand-in claim program, which checks nothing about a withdrawal. They have not yet run on a public network with the reduced proof program's proof.

1. Deploy and top up as for the proven round, with `AZAD_ROUNDS=proof` in `.env.testnet4`.
2. Coins: the two rounds pay out about 0.014 testnet4 BTC in all, and about 0.008 at once, since the first round's withdrawal pays the depositor back before the second needs coins. The operators' 9 kept circuits are 27 blobs on Mocha, about 5.6 TIA at what the signet run's blobs cost.
3. Run the rounds, with `CIRCUIT_PROGRAM` and `CELESTIA_STAND_IN` set. `AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- jobs` lists the one proof to make, once the honest claim's payment is deep enough:

   ```bash
   AZAD_ENV_FILE=.env.testnet4 npm run testnet:stage2 -- run
   ```

The same two rounds run as a dry run on the local chain and regtest: `test/regtest/stage2-proof-rounds.test.ts`.

## In the container

`docker/run/compose.yaml` starts the run image as an idle workbench, with the nodes beside it, and its first lines say how. No run on public testnets has been made this way yet. The steps above are made in the workbench's shell, apart from these:

| Step | In the container |
|---|---|
| `npm run signet:up`, `testnet4:up` and `mocha:up` | The image holds no Docker. Start each node from the host: `docker compose -f docker/run/compose.yaml --profile signet up -d`, and the same with `testnet4` or `mocha` |
| `bash aztec/scripts/build.sh` | Not needed: the image holds the Aztec contracts compiled |
| The commands that start with `wsl -e env ZBTC_NETWORK=testnet bash` | `env ZBTC_NETWORK=testnet bash /azad/aztec/scripts/client.sh`, with what follows unchanged, in the workbench's shell |
| `cel-key add payer --recover` | The Mocha node stops at its first start, for want of the key. Load the key from the host, before that start or after it: `docker compose -f docker/run/compose.yaml --profile mocha run --rm --entrypoint cel-key celestia add payer --recover --keyring-backend test --node.type light --p2p.network mocha`. Then start the node again |
| `docker/bitcoind/testnet4-probe.sh` | Runs from the host, since it reaches the node through `docker exec`. `AZAD_TESTNET4_CONTAINER` names the node's container |
| The proven round | The image sets `WITHDRAWAL_PROGRAM` to the build for deposits of 0.05 BTC. Unset it for this round, whose deposits are 0.002 BTC: the run stops at the start while it is set |
| Restarting the workbench | Name the profile of each node that runs: `docker compose -f docker/run/compose.yaml --profile signet --profile testnet4 restart azad`. Without them the nodes keep running, cut off from the workbench |
| The dry runs on local chains | From the host: `docker run --rm -it azad-btc/run:dev e2e test/regtest/<test file>` |
