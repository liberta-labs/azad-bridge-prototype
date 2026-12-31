<!-- Written by azad-bridge-flow.mjs beside this file, with the charts in azad-bridge-flow/. Edit that file and run `node docs/azad-bridge-flow.mjs`: an edit made here is lost on the next run. -->

# Azad Bridge Flow

*Mined committee prototype · stage 2*

Every step from a deposit request to the operator being repaid for a withdrawal it paid, placed in the lane where it happens: off-chain, on Ethereum, on Bitcoin, or on Aztec. Each phase opens with a short account of what happens in it and why. Each step names the call or transaction, who sends it, and the data it carries. Tags inside a step say what a later stage replaces or adds, and what is still undecided.

The charts show stage 2 as it is built. It runs whole on Bitcoin regtest with a local Ethereum chain, and it has run in rounds on public testnets: Sepolia, the default, or Hoodi for Ethereum; signet for Bitcoin, or testnet4 for the rounds that post a proof transaction, which signet's miner does not take; Celestia's Mocha; and Aztec's testnet. Its newest parts, the draws of signers and operators from credit and the committee's one signature for a batch (steps 7j to 7y), ran there in the rehearsal of 18 and 19 December 2026. With the changes of step 7aa they ran on Sepolia and testnet4 on 21 and 22 December, in one round: a deposit, and an honest claim that was challenged and paid on a real proof. The rule of step 7ab, one claim for each payment, has run on local chains only. Numbers are the deploy settings for the public testnets: 5 seats and 5 standbys with 2 of them in the ready pool, 8 ranked places an epoch whose credit counts in 8 draws, 10 picks a draw, an off-chain attempt, a nonce phase and a signature phase of 2 minutes each and a finish window of up to 10 minutes, operator lists of 5 places, 3 operators for each request, a deposit unit of 0.05 BTC (5,000,000 sats), and 9 signatures per request, three for each operator. The design's sizes stand beside them where they differ: 20 seats and 10 standbys with 3 in the pool, 10 ranked places and 5 operator places an epoch whose credit counts for a week, 40 picks a draw, and 5 operators and 15 signatures for each request. The testnet runs use shorter waits of their own, and the regtest runs waits of a few blocks. Stage 1 ran on signet and Hoodi with a unit of 0.01 BTC. Later-stage and open items follow `SPEC.md` as of 29 December 2026.

## How to read the charts

![The key to the charts: step outlines, tags and lane colors](azad-bridge-flow/key.svg)

**Tokens**

- `zBTC`: Private, on Aztec, the default. tzBTC on testnets; its contract carries no name or symbol on chain, so this page calls it zBTC throughout
- `aBTC`: Public, on Ethereum, beside zBTC, as settled. Minted and withdrawn today as taBTC, its testnet name, from a stand-in contract: the conversions to and from zBTC come in stage 4, and the stand-in's free first-bond mint goes in stage 5

**Lanes**

- **Off-chain:** miners, signers, the relay, helper programs
- **Ethereum:** contract calls, on Sepolia for testnet runs, or Hoodi
- **Bitcoin:** transactions, on signet or testnet4 for testnet runs
- **Aztec:** the private token. Drawn only in the phases where it acts. Built, and run on Aztec's public testnet with the bridge on Sepolia

## Phases

- [Phase 0 · Set up, once](#phase-0)
- [Phase 1 · Stock the operators' circuits](#phase-1)
- [Phase 2 · Mine credit, then draw the committee](#phase-2)
- [Phase 3 · Request a deposit](#phase-3)
- [Phase 4 · Open the epoch and sign off-chain](#phase-4)
- [Phase 4b · If the off-chain attempt fails: the on-chain round](#phase-4b)
- [Phase 5 · Deposit on Bitcoin and mint](#phase-5)
- [Phase 6 · Withdraw: the user gets bitcoin](#phase-6)
- [Phase 7 · Repay the operator: an unchallenged claim](#phase-7)
- [Phase 7b · A challenged claim: proof, then cancel or payout](#phase-7b)
- [Roadmap](#roadmap)
- [Settings](#settings)

<a id="phase-0"></a>

## Phase 0 · Set up, once

Before anything else, the bridge's contracts go on Ethereum in one deployment. Each is built knowing the others' addresses, so nobody can rewire them later, and none has an owner or an admin key. A few are stand-ins, labeled as stubs, for parts other systems already show to work, such as a Bitcoin light client. One call then opens mining for the first epoch.

![Phase 0 chart: Set up, once](azad-bridge-flow/phase-0.svg)

The contracts are deployed on Ethereum in one script, and one call opens mining for epoch 1. Four of them are stand-ins, labeled as stubs: a header source where one trusted key vouches for Bitcoin's headers, a light client where another posts Celestia's data roots, an emitter that mints a test reward token, and a stand-in for aBTC's contract, which mints taBTC, aBTC's testnet name. On a local chain a fifth, a judge that trusts one key, stands in for the one that checks SP1 proofs. Where the bridge mints zBTC, zBTC and its fee reserve go on Aztec first.

<a id="phase-1"></a>

## Phase 1 · Stock the operators' circuits

Operators pay users out on Bitcoin and then claim the deposit back, and any claim can be challenged with a garbled circuit. So before an operator can serve a deposit, it needs checked circuits in stock. It commits to three copies of each circuit it wants to keep, the contract draws two of them to be opened, and anyone can rebuild those and prove a cheat, which costs the operator its bond. The third copy's seed stays secret. Its tables are published on Celestia so that challengers can fetch them, and it joins the operator's stock once a fault can no longer be proven. Requests draw an operator (phase 4) for as long as it has a circuit in stock and a free share of its bond behind it.

![Phase 1 chart: Stock the operators' circuits](azad-bridge-flow/phase-1.svg)

Each operator builds more garbled circuits than it needs, all the time, beside mining. The contract draws most of them to be opened and checked, and the unopened ones, once published on Celestia and their places reported on Ethereum, become that operator's stock. A deposit uses one circuit from each of its operators, three here and five in the design. On regtest and a local chain, operators running clients of their own took real circuits through it from the commit to a claim, published on a stand-in that lays out blocks the way Celestia does. Step 7 took it to Hoodi and Mocha: a checker's SP1 proof against operator 2's bad copy forfeited its bond, operator 5's commit failed for its missing seeds, 20 kept copies were published, and a challenger proved operator 6's reported place false against Mocha's data roots.

<a id="phase-2"></a>

## Phase 2 · Mine credit, then draw the committee

Each epoch's signing committee comes from mining work, not from stake or a fixed list, and from the work of many epochs, not of one. Anyone grinds a puzzle, and each epoch's lowest hashes take a set number of places. Each place is a credit, which counts in the draws of the epochs after it and then expires. A random value from Ethereum, which nobody knew when the credit was earned, then picks a set number of credits for each epoch from all the live ones. The miner of a picked credit checks in, and the first picks that did take the epoch's seats and standby places. Operators earn credit on a list of their own. They check in for no draw: each request picks its operators from their credit when its epoch opens (phase 4). Because an epoch earns a set number of credits, however much mining power comes, nobody can buy a committee with one burst.

![Phase 2 chart: Mine credit, then draw the committee](azad-bridge-flow/phase-2.svg)

Mining never stops: while epoch X is signed, epoch X+1 is mined and drawn. Each epoch's ranking has 8 places and its credit counts in the next 8 draws; the design has 10 places, and a week of draws, 1,008. A draw makes 10 picks, two for each seat as the design's 40 are for its 20, and the first checked in for take the 5 seats and the 5 standby places, 20 and 10 in the design. The first window takes no deposits, so a run's first deposits come in its ninth epoch. It ran on a local chain with regtest, with each party as its own process, and on Sepolia in the public rehearsal of 18 and 19 December 2026 and, with the changes of step 7aa, on 21 and 22 December.

<a id="phase-3"></a>

## Phase 3 · Request a deposit

A depositor asks to bridge one fixed unit of bitcoin. The request names the coins it will spend, and who receives the token: privately on Aztec by default, or publicly on Ethereum. No bitcoin moves yet. The coins go to Bitcoin only once a committee has signed the transactions that protect them.

![Phase 3 chart: Request a deposit](azad-bridge-flow/phase-3.svg)

The depositor names its coins, and either a claim hash, for zBTC, private by default, or a recipient address on Ethereum. A private request names no Aztec address: the recipient is named on Aztec when the unit is claimed. Nothing goes to Bitcoin until a committee has signed for the request.

<a id="phase-4"></a>

## Phase 4 · Open the epoch and sign off-chain

When an epoch opens, it takes a batch of the waiting requests, gives each request three operators drawn at random and one stocked circuit from each, and the committee signs, ahead of time, every Bitcoin transaction that can later spend each deposit. Normally the seats do this among themselves off-chain. Each seat checks every signature, and then all of them sign once more for the whole batch. The contract checks that one signature, and a blob holds all the others. Then every signer deletes its key, so nobody keeps a key that could move the deposits.

![Phase 4 chart: Open the epoch and sign off-chain](azad-bridge-flow/phase-4.svg)

The usual path. Opening the epoch draws three operators for each request, five in the design, and hands each request one circuit from each of them, so the committee signs over known commitments. The 5 seats sign every message of the batch among themselves, and then give the committee's word for it: one signature over a root of what each request mints and over the blob with the batch's signatures, made under the committee's key before the Taproot tweak, so it can never pass for one of the batch's signatures. It takes every seat, so one honest seat is enough to keep a wrong record out. Then the signers delete their keys for the epoch and rewards are paid.

<a id="phase-4b"></a>

## Phase 4b · If the off-chain attempt fails: the on-chain round

If the seats do not finish off-chain in time, the round moves on-chain, where every step has a deadline and the contract checks every post. A signer that misses a deadline or posts something invalid is removed, and a standby takes its seat. It loses the epoch's reward and the credit behind its place. If the standbys run out, the epoch fails and its batch goes to the next epoch.

![Phase 4b chart: If the off-chain attempt fails: the on-chain round](azad-bridge-flow/phase-4b.svg)

Starts when the 2-minute off-chain deadline passes with no valid signatures. A nonce phase and a signature phase take 2 minutes each, 10 blocks, and the finish window up to 10 minutes. Every post and check happens on Ethereum, a missed deadline removes a signer, and a standby takes the seat. A completed round ends like phase 4: keys deleted, rewards claimed.

<a id="phase-5"></a>

## Phase 5 · Deposit on Bitcoin and mint

With the signatures public, the depositor checks everything itself and only then sends its bitcoin to the committee's key, with a small ticket for each of its operators. Once the deposit has enough confirmations, anyone proves it to the portal on Ethereum, which mints on the record the committee gave its word for: the public token on Ethereum, or a message to Aztec that lets whoever knows the request's secret claim the private token there.

![Phase 5 chart: Deposit on Bitcoin and mint](azad-bridge-flow/phase-5.svg)

The depositor checks the committee's signatures for its own transactions, then sends the coins with a ticket for each of its three operators. For an hour after the epoch nothing mints, ten minutes on the testnet runs. In that time anyone who finds a record wrong can have the portal work that deposit out in full, and from then on only what the portal found can mint. After it, anyone proves the deposit to the portal with its record, and the portal mints. The depositor's tool reports a deposit spent on Bitcoin before it minted, and does not mint it. For a private request the portal sends a mint message to Aztec through its gate, and whoever holds the request's secret claims the unit there in private. That path ran on Aztec's public testnet, with the bridge on Sepolia and the deposit on signet.

<a id="phase-6"></a>

## Phase 6 · Withdraw: the user gets bitcoin

To get bitcoin back, a user locks one unit of the token on Ethereum, or burns it privately on Aztec. An operator reserves the request with a bond and pays the user from its own bitcoin first, and anyone then proves the payment, which burns the locked tokens. The user is paid before any deposit is touched. A request no operator holds can be cancelled, and a private one's unit goes back to Aztec.

![Phase 6 chart: Withdraw: the user gets bitcoin](azad-bridge-flow/phase-6.svg)

The user locks one token unit on Ethereum. An operator reserves the request with a bond, naming the deposit it will claim, pays the user from its own coins on Bitcoin, and anyone proves the payment, which burns the locked tokens. The user is paid before anyone touches a deposit. A zBTC holder burns the unit in private on Aztec instead. The burn posts what it names in a public log, an operator that finds it there brings it to the desk as a private request and reserves it in the same call, and the user's own tool brings it only if no operator has after half an hour. Private requests are served before public requests at their fee or lower. While no reservation holds it, the holder of its cancel key may cancel it, and the unit goes back to Aztec.

<a id="phase-7"></a>

## Phase 7 · Repay the operator: an unchallenged claim

An operator that paid a withdrawal takes back the deposit its payment is matched to, through transactions the committee signed in advance. Its claim carries no proof. If nobody challenges it within the first wait, about two days, the quick payout gives it the deposit, and proving that payout on Ethereum releases the operator's bond shares for it.

![Phase 7 chart: Repay the operator: an unchallenged claim](azad-bridge-flow/phase-7.svg)

The operator takes the deposit its paid withdrawal is matched to, through the transactions the committee pre-signed. A claim carries no proof. If nobody challenges it, the quick payout pays the operator after the first wait, and anyone proves the payout to the portal, which frees that operator's bond share. A claim with no paid withdrawal matched to it is challenged (phase 7b).

<a id="phase-7b"></a>

## Phase 7b · A challenged claim: proof, then cancel or payout

Anyone who sees a claim with no paid withdrawal behind it can challenge it on Bitcoin. The operator must then post its proof, and anyone holding its circuit runs the circuit on it: a false proof gives up a secret that cancels the payout. A claim with no proof in time is closed by a timeout. Either way the deposit is freed for another operator, and the operator's bond share goes to the address the challenge named. An operator that had paid a withdrawal for the deposit keeps its share, but its payment gets no other deposit, so it answers a challenge with its proof.

![Phase 7b chart: A challenged claim: proof, then cancel or payout](azad-bridge-flow/phase-7b.svg)

A challenge makes the operator post its proof on Bitcoin, and anyone holding its circuit can then cancel a false one. A challenged claim with no proof by the deadline is closed by a timeout that anyone can send, with no signature. After a cancel or a timeout the portal frees the deposit for another operator and pays the operator's share of the bond to the address the challenge named, or gives it back to an operator that had paid. Operators and a challenger, each a process of its own, have run every case on regtest with a local chain: a false claim cancelled, claims with no proof timed out, one of them from an operator that lost its circuit's seed, an honest claim paid by the slow payout, a circuit that fails to evaluate, and a challenger too late. On regtest a real SP1 proof of the reduced proof program, made on a GPU, answered a challenge and the honest claim was paid. On public signet the cases ran up to the proof transaction, which signet's miner does not take, and the rounds that post one ran on testnet4, where the honest claim was paid and the alarm and the late claim were proven thefts, as planned. A round of its own there answered a challenge with a real SP1 proof made on a rented GPU, and the slow payout repaid the operator. It was made twice, the second time on 21 and 22 December 2026 with the draws from credit and the changes of step 7aa. In the public rehearsal on Sepolia with signet, a false claim and an early claim were each challenged, timed out and their failures proven, and a false claim left unchallenged was proven a theft once its payout went out.

<a id="roadmap"></a>

## Roadmap

- **Stage 1, built:** the mined committee: mining for seats, the signing ceremony and the deposit. Its withdrawal path was a stub, which stage 2 replaces
- **Stage 2, built and run on public testnets:** the withdrawal path, where garbled circuits judge a challenged claim
- **Stage 3:** the whole proof program, which also proves that the Ethereum state it reads is final
- **Stage 4:** the token on Aztec with its public twin on Ethereum, and a Bitcoin light client on Ethereum
- **Stage 5:** a public testnet, with miners, operators and challengers from outside the project
- **Stage 6:** review, audits, mainnet

Prototype 1, the current target, cuts across the stages: every part that is new in this design works, and the rest may stay a stand-in, labeled as a stub. `SPEC.md` section 2.7 lists both.

<a id="settings"></a>

## Settings

Settings, not code, and a file in `settings/` changes them for a deployment (`docs/settings.md`): the design moves from 5 seats and 5 standbys, 2 of them in the ready pool, to 20 and 10 with 3 in the pool; from 8 ranked places and a credit window of 8 epochs to 10 and 1,008; from 10 picks a draw to 40; and from 3 operators for each request to 5. The phases are the same in both: 2 minutes each for the off-chain attempt, a nonce phase and a signature phase, and a finish window of up to 10 minutes. The operators' list has the design's 5 places an epoch already. These are the public testnets' figures; a local run keeps a window of 2 epochs and a longer operators' list. The claim's waits, two days, a week and two weeks, are the starting figures; the regtest runs use a few blocks, the signet run an hour, an hour and two hours, and the testnet4 run eight times those.
