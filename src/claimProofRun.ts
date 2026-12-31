// A challenged honest claim paid on a real proof of the reduced proof program (SPEC.md section 12,
// stage 2 build order step 7b), on regtest and a local chain, on stage 2's contracts as step 4
// runs them (src/stage2Step4.ts):
//   1. Three stand-in operators clear their commits and post their bonds. Operator 0's copies are
//      real circuits, built for the reduced program's key; the others' are made up. One deposit
//      request is queued, its epoch draws all three operators, its committee signs, and it mints.
//   2. The depositor asks for a withdrawal. Operator 0 reserves it naming the deposit, pays it on
//      Bitcoin, and the payment is proven: the match is final.
//   3. Once the payment is six blocks deep, operator 0 gathers the program's input. A proof of it
//      takes a GPU (rust/circuit-check's `prove`), so the run writes the input into the proofs
//      folder, logs the prover's job, and waits until the proof file is there. The operator makes
//      its proof as soon as its payment is final, so no challenge's deadline runs while it waits.
//   4. Operator 0 claims the deposit and is challenged. It reveals the proof through its circuit,
//      the challenger reads the proof off Bitcoin and evaluates the circuit on it, which gives up
//      nothing, and once the second waiting period is over the slow payout pays operator 0.
//
// STUB: the other operators' circuits are made up, and the stand-in operators' keys come from
// public labels, as in step 4. Nobody disputes a commit, so the contract checks neither the made-up
// entries nor the places reported for operator 0's copies. The finality key is the STUB one, whose
// secret is public. Bitcoin headers reach the contracts through the STUB header source.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { p2tr, p2wpkh, Transaction } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { Address, Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { anchorChild, submitPackage, type Built, type FeeCoin } from './anchors.ts';
import { BatchSource, stage2Batch } from './batchSource.ts';
import { inclusionOf } from './bitcoinProof.ts';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import { batchedRequest, CeremonyClient } from './ceremonyClient.ts';
import {
  ANCHOR_VOUT,
  buildChallengeSet,
  circuitHashesOfEntry,
  CLAIM_ANCHOR_VOUT,
  completedChallenge,
  depositParams,
  PROOF_COINS,
  readRevealedProof,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedProof,
  signedSlowPayout,
  ticketSats,
  type ChallengeSetParams,
  type CircuitHashes,
  type CircuitLocks,
  type FeeSource,
} from './challengeSet.ts';
import {
  buildCircuit,
  circuitIdOf,
  claimInputs,
  evaluateCircuit,
  readSecrets,
  revealProof,
  writeRevealed,
  writeSp1Key,
  writeSp1Proof,
  type BuiltCircuit,
  type CircuitProgram,
  type Outcome,
} from './circuitProgram.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { RankedSigner, runEpochCeremony, type CeremonyEnv } from './epochCeremony.ts';
import { connectAnvil, loadArtifact, sendCall } from './evm.ts';
import { mine as mineSolution } from './miner.ts';
import { PortalClient } from './portalClient.ts';
import { fundAddress, mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { encodeRequest } from './requests.ts';
import { BitcoinRpc } from './rpc.ts';
import { readSignedStage2 } from './signedSet.ts';
import { placesOf, readBatch, readEntries, rosterOf } from './stage2Chain.ts';
import { deployStage2, type Stage2Operator } from './stage2Contracts.ts';
import { readClaimProofs } from './stage2Step5.ts';
import { mineOperatorPlaces, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';
import { KeyStore } from './keyStore.ts';
import { drawnSigners, runFirstWindow, warpToOpening } from './runDraws.ts';
import { DEPOSIT_VOUT } from './txset.ts';
import { gatherWithdrawalProof, PAYMENT_CONFIRMATIONS, runWithdrawalProgram, withoutWitnesses, type WithdrawalProofContracts } from './withdrawalProof.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const unprefixed = (h: string): string => h.replace(/^0x/, '').toLowerCase();
const FEE_RATE = 2;
const MAX_FEE_RATE_BTC_PER_KVB = 0.1;
const MINERS = 3;
/** Each request draws three operators, so with three every one serves the deposit. */
const OPERATORS = 3;
/** The operator whose circuits are real, and who pays, claims and proves. */
const X = 0;
/** What the user's withdrawal leaves the operator, in satoshis. */
const WITHDRAWAL_FEE = 20_000n;
/** The files the run writes and reads in the proofs folder: the program's input, and the prover's list of proofs. */
export const CLAIM_PROOF_INPUT = 'withdrawal-input.json';
export const CLAIM_PROOF_FILE = 'claim-withdrawal.json';
/** How often the folder is looked at while the proof is made. */
const PROOF_POLL_MS = 5_000;

export type ClaimProofRunOptions = {
  /** The circuit program, rust/circuit (src/circuitProgram.ts). */
  program: CircuitProgram;
  /** The reduced proof program's key as SP1 gives it: operator 0's circuits are built for it, and its proof must carry it. */
  withdrawalKey: Uint8Array;
  /** The folder the run writes the program's input into and reads the prover's proof from. */
  proofs: string;
  /** The program built for SP1's executor, `withdrawal`, to check the input before a GPU proves it. */
  withdrawalProgram?: CircuitProgram;
  /** How long to wait for the proof, in milliseconds. Four hours unless given. */
  proofWaitMs?: number;
};

export type ClaimProofRunReport = {
  /** The circuit ID the circuit check gives operator 0's circuit for the deposit, which the proof committed. */
  circuitId: Hex;
  /** The steps the program took in SP1's executor, when the run checked the input there. */
  executorSteps?: number;
  /** How long the prover took to make the proof, as its file says. */
  proofSeconds: number;
  outcome: Outcome['result'];
  vsizes: { claim: number; challenge: number; proof: number; slowPayout: number };
  slowPayoutSats: bigint;
};

export async function runClaimProof(config: Config, options: ClaimProofRunOptions, log: (line: string) => void = () => {}): Promise<ClaimProofRunReport> {
  const s = STAGE2_STEP4_SETTINGS;
  const { program } = options;
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const relay = await RelayServer.start();
  const network = config.network;
  const work = mkdtempSync(join(tmpdir(), 'azad-claim-proof-'));
  mkdirSync(options.proofs, { recursive: true });
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(MINERS + 1);
    const depositorAccount = evm.account(MINERS + 2);
    const relayer = evm.account(MINERS + 3);
    const secrets = Array.from({ length: OPERATORS }, (_, i) => stubOperatorSecret(i));
    const operators: Stage2Operator[] = secrets.map((secret, i) => ({
      account: evm.account(MINERS + 4 + i),
      key: pubSchnorr(secret),
      script: p2tr(pubSchnorr(secret), undefined, network).script,
    }));
    const params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'> = {
      depositUnitSats: s.depositUnitSats,
      coinSats: s.coinSats,
      firstWaitBlocks: s.firstWaitBlocks,
      secondWaitBlocks: s.secondWaitBlocks,
      proofDeadlineBlocks: s.proofDeadlineBlocks,
      challengeBurnSats: s.challengeBurnSats,
      labelHash: 'sha256',
      network,
    };
    const addresses = await deployStage2(evm, deployer, config, s, relayer.address);
    const contracts: WithdrawalProofContracts = {
      circuitCheck: addresses.circuitCheck,
      headers: addresses.headers,
      challengeSet: addresses.challengeSet,
      portal: addresses.portal,
      desk: addresses.desk,
    };
    const roster = rosterOf(evm, addresses.challengeSet, s.operatorsPerRequest);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const selection = client.selection;
    const chainId = BigInt(await evm.publicClient.getChainId());
    const call = (from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
      sendCall(evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });
    const read = async (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
      evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
    log(`Stage 2 deployed: circuit check ${addresses.circuitCheck}, portal ${addresses.portal}, desk ${addresses.desk}`);

    // ---- 1. Operator 0's real circuits, every operator's stock, and one deposit ----
    const keyFile = join(work, 'key.bin');
    await writeSp1Key(program, keyFile);
    const circuits: { built: BuiltCircuit; inputs: string[]; id: Uint8Array }[] = [];
    const realEntries = async (operator: number, copies: number): Promise<Uint8Array[] | undefined> => {
      if (operator !== X) return undefined;
      for (let position = 0; position < copies; position++) {
        const place = { chainId, contract: hexToBytes(addresses.circuitCheck.slice(2)), operator: hexToBytes(operators[X]!.account.address.slice(2)), commit: 1n, position };
        const { id } = await circuitIdOf(program, place);
        const inputs = await claimInputs(program, options.withdrawalKey, id);
        const built = await buildCircuit(program, { keyFile, seed: randomBytes(32), operatorKey: operators[X]!.key, operator: place.operator, folder: join(work, `copy-${position}`), inputs });
        circuits.push({ built, inputs, id });
      }
      log(`Operator ${X} built its ${copies} circuits for the reduced program's key`);
      return circuits.map((c) => c.built.entry.bytes);
    };
    await stockOperators(evm, addresses, operators, s, watcher, relayer, log, undefined, realEntries);

    const depositor = new Depositor();
    const cost = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats(params);
    const funding = await fundAddress(rt, depositor.wallet(network).address, cost + config.depositFeeSats + 500_000n);
    const request = depositor.makeRequest([funding], config.depositFeeSats, network, depositorAccount.address);
    const requestId = await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
    log(`Deposit request ${requestId} queued`);

    // The list of keys each miner registered with a revealed solution (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();
    const places = config.selection.rankedPlaces;
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), epoch);
      const seed = await selection.seed(epoch);
      const target = await selection.target(epoch);
      while (!(await selection.isFull(epoch))) {
        for (const miner of miners) {
          const solution = mineSolution({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
          nextNonce.set(miner.address, solution.nonce + 1n);
          const ranking = await selection.ranking(epoch);
          const worst = ranking.length === places ? BigInt(ranking[places - 1]!.solutionHash) : undefined;
          if (worst !== undefined && solution.hash >= worst) continue;
          // A list of keys is made only for a solution that is revealed.
          await selection.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        }
      }
    };
    // An epoch's places are its draw's, each held by a credit of a ranking before it.
    const rankedSigners = (epoch: bigint): Promise<RankedSigner[]> => drawnSigners(selection, epoch, keys, miners);
    const batches = new BatchSource(client, network);
    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId,
      watcher,
      log,
      ...stage2Batch(batches),
    };

    // The first credit window takes no deposits: its epochs sign heartbeats, once a draw has
    // credit, and the requests wait for the first epoch after it.
    await client.start(deployer);
    const { first: epoch, checkInsCloseAt } = await runFirstWindow({
      client,
      watcher,
      miners,
      keys,
      mine: mineEpoch,
      sign: async (heartbeat) => {
        if (!(await runEpochCeremony(env, heartbeat, await rankedSigners(heartbeat))).completed) throw new Error(`Epoch ${heartbeat}'s heartbeat did not complete`);
      },
      log,
    });
    await warpToOpening(selection, epoch, checkInsCloseAt);
    await client.advance(watcher);
    const opened = await client.stateOf(epoch);
    if (opened.batchCount !== 1) throw new Error(`Epoch ${epoch} opened with ${opened.batchCount} requests, not the one queued`);
    const batch = await readBatch(evm, addresses.challengeSet, BigInt(opened.batchStart));
    await mineEpoch(epoch + 1n);
    const ceremony = await runEpochCeremony(env, epoch, await rankedSigners(epoch));
    if (!ceremony.completed) throw new Error(`Epoch ${epoch}'s ceremony did not complete`);
    let vouchedTo = 0;
    const vouchToTip = async (): Promise<void> => {
      const tip = await rt.node.call<number>('getblockcount');
      if (vouchedTo === 0) vouchedTo = tip - 10;
      for (let h = vouchedTo + 1; h <= tip; h++) {
        const hash = await rt.node.call<string>('getblockhash', [h]);
        await call(relayer, addresses.headers, 'StubHeaderSource', 'vouch', [`0x${await rt.node.call<string>('getblockheader', [hash, false])}`, BigInt(h)]);
      }
      vouchedTo = tip;
    };
    const mineAndVouch = async (blocks: number): Promise<void> => {
      await mine(rt, blocks);
      await vouchToTip();
    };
    const inclusion = async (txidShown: string): Promise<{ blockHash: Hex; index: bigint; proof: Hex[] }> => {
      const tx = await rt.node.call<{ blockhash: string }>('getrawtransaction', [txidShown, true]);
      const at = await inclusionOf(rt.node, txidShown, tx.blockhash);
      return { blockHash: hex(at.blockHash), index: BigInt(at.index), proof: at.proof.map(hex) };
    };

    const queued = batchedRequest(await client.requests(), requestId);
    if (!queued) throw new Error(`Request ${requestId} is not in the log`);
    const built = await readSignedStage2(client, network, queued, epoch);
    const { signatures, signingCommittee: committee } = built;
    if (!built.proof) throw new Error("The request's record is not under the root its epoch ended on");
    const opParams: ChallengeSetParams = {
      ...params,
      operatorKeys: built.operators.map((i) => operators[i]!.key),
      operatorScripts: built.operators.map((i) => operators[i]!.script),
    };
    const signed = depositor.signDeposit(request, built.set, depositParams(opParams));
    await rt.node.call('sendrawtransaction', [bytesToHex(signed.raw)]);
    const depositTxid = hex(hexToBytes(built.set.depositTxid).reverse());
    await mineAndVouch(Number(s.minConfirmations));
    const portal = await PortalClient.attach(evm, addresses.portal);
    const depositAt = await rt.node.call<{ blockhash: string }>('getrawtransaction', [built.set.depositTxid, true]);
    await selection.warpTo(await portal.mintOpens(requestId, epoch));
    await portal.mintOnRecord(depositorAccount, epoch, built.record, built.proof, await inclusionOf(rt.node, built.set.depositTxid, depositAt.blockhash));
    const place = built.operators.indexOf(X);
    if (place < 0) throw new Error(`Operator ${X} does not serve the deposit`);
    const assigned = (await placesOf(roster, batch, Number(requestId - batch.first)))[place]!;
    if (assigned.operator !== X || assigned.number !== 1n) throw new Error(`The deposit's place ${place} is not operator ${X}'s first commit`);
    const circuit = circuits[assigned.position]!;
    const circuitId = (await read(addresses.circuitCheck, 'CircuitCheck', 'circuitId', [operators[X]!.account.address, assigned.number, assigned.position])) as Hex;
    if (unprefixed(circuitId) !== bytesToHex(circuit.id)) throw new Error('The circuit check gives the circuit another ID than the circuit was built for');
    log(`The deposit minted. Operator ${X} serves it at place ${place}, with its circuit ${assigned.position}, ID ${circuitId}`);

    // Every coin is made now, because making one mines a block and the claim's waits count blocks.
    const coinOf = async (secret: Uint8Array, sats: bigint): Promise<FeeCoin> => {
      const wallet = p2tr(pubSchnorr(secret), undefined, network);
      const funded = await fundAddress(rt, wallet.address!, sats);
      return { txid: funded.txid, vout: funded.vout, amountSats: sats, script: wallet.script, secret };
    };
    const challengerSecret = randomPrivateKeyBytes();
    const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, network).script;
    const paymentCoin = await coinOf(secrets[X]!, s.depositUnitSats + 100_000n);
    const claimCoin = await coinOf(secrets[X]!, 50_000n);
    const challengeCoin = await coinOf(challengerSecret, 50_000n);
    // The proof transaction is about 46,000 vbytes, and its child pays for both.
    const proofCoin = await coinOf(secrets[X]!, 200_000n);

    // ---- 2. The withdrawal, paid by operator 0 and proven: its match is final ----
    const userScript = p2wpkh(secp256k1.getPublicKey(randomPrivateKeyBytes(), true), network).script;
    await call(depositorAccount, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.depositUnitSats]);
    await call(depositorAccount, addresses.desk, 'WithdrawalDesk', 'requestWithdrawal', [hex(userScript), WITHDRAWAL_FEE]);
    const w = 0n;
    const accountX = operators[X]!.account;
    await call(accountX, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.reservationBondSats]);
    await call(accountX, addresses.desk, 'WithdrawalDesk', 'reserve', [w, depositTxid]);
    const tag = (await read(addresses.desk, 'WithdrawalDesk', 'withdrawalTag', [w, BigInt(X)])) as Hex;
    const amount = s.depositUnitSats - WITHDRAWAL_FEE;
    const payment = new Transaction({ allowUnknownOutputs: true });
    payment.addInput({ txid: paymentCoin.txid, index: paymentCoin.vout, witnessUtxo: { script: paymentCoin.script, amount: paymentCoin.amountSats }, tapInternalKey: pubSchnorr(secrets[X]!) });
    payment.addOutput({ script: userScript, amount });
    payment.addOutput({ script: concatBytes(Uint8Array.of(0x6a, 0x20), hexToBytes(tag.slice(2))), amount: 0n });
    payment.addOutput({ script: paymentCoin.script, amount: paymentCoin.amountSats - amount - 1_000n });
    payment.signIdx(secrets[X]!, 0);
    payment.finalize();
    await rt.node.call('sendrawtransaction', [bytesToHex(payment.extract())]);
    await mineAndVouch(Number(s.paymentConfirmations));
    const paymentRaw = hexToBytes(await rt.node.call<string>('getrawtransaction', [payment.id]));
    await call(watcher, addresses.desk, 'WithdrawalDesk', 'provePayment', [w, BigInt(X), hex(withoutWitnesses(paymentRaw)), await inclusion(payment.id)]);
    log(`Operator ${X} paid withdrawal ${w} on Bitcoin, and the payment was proven: its match with the deposit is final`);
    // Enough blocks on top of the payment, and two more, so the block past the last one the program
    // asks for is on the header source's chain too.
    await mineAndVouch(PAYMENT_CONFIRMATIONS + 2);

    // ---- 3. The program's input, and its proof from a GPU ----
    const input = await gatherWithdrawalProof({ evm, bitcoin: rt.node, contracts, deployer: deployer.address }, w);
    const inputFile = join(options.proofs, CLAIM_PROOF_INPUT);
    writeFileSync(inputFile, JSON.stringify(input, null, 1));
    log(`Operator ${X} gathered the program's input for withdrawal ${w} at block ${input.finality.blockNumber}: ${inputFile}`);
    let executorSteps: number | undefined;
    if (options.withdrawalProgram) {
      const ran = await runWithdrawalProgram(options.withdrawalProgram, inputFile);
      if ('refused' in ran) throw new Error(`The program refused the input: ${ran.refused}`);
      if (unprefixed(ran.id) !== bytesToHex(circuit.id)) throw new Error(`In SP1's executor the program gave ID ${ran.id}, not the circuit's`);
      executorSteps = ran.steps;
      log(`In SP1's executor the program took the input in ${ran.steps} steps and gave the circuit's ID`);
    }
    const proofFile = join(options.proofs, CLAIM_PROOF_FILE);
    log(`proof-needed: prove cuda <programs folder> withdrawal ${CLAIM_PROOF_FILE} ${CLAIM_PROOF_INPUT}, in ${options.proofs}`);
    const proof = await waitForProof(proofFile, options.withdrawalKey, circuit.id, options.proofWaitMs ?? 4 * 3_600_000);
    log(`The proof is in, made in ${proof.seconds.toFixed(1)} s`);

    // ---- 4. The claim, its challenge, the proof through the circuit, and the slow payout ----
    const withChild = async (parent: Built, anchorVout: number, fees: FeeCoin, version?: number): Promise<void> => {
      const child = anchorChild({ anchor: { txid: parent.txid, vout: anchorVout, amountSats: 0n }, vsize: parent.vsize }, [fees], fees.script, FEE_RATE, version);
      await submitPackage(rt.node, parent.raw, child.raw);
    };
    const confirmed = async (txidShown: string): Promise<{ height: number; vsize: number; hex: string; paidSats: bigint }> => {
      const tx = await rt.node.call<{ blockhash?: string; vsize: number; hex: string; vout: { value: number }[] }>('getrawtransaction', [txidShown, true]);
      if (!tx.blockhash) throw new Error(`Transaction ${txidShown} is not mined`);
      const header = await rt.node.call<{ height: number }>('getblockheader', [tx.blockhash]);
      return { height: header.height, vsize: tx.vsize, hex: tx.hex, paidSats: BigInt(Math.round(tx.vout[0]!.value * 1e8)) };
    };
    const mineUntil = async (height: number): Promise<void> => {
      const tip = await rt.node.call<number>('getblockcount');
      if (tip < height) await mine(rt, height - tip);
    };

    const claim = signedClaim(built.set, opParams, place, secrets[X]!);
    await withChild(claim, CLAIM_ANCHOR_VOUT, claimCoin);
    await mine(rt);
    const claimed = await confirmed(claim.txid);
    const challengeSignature = signatures[place * SIGNATURES_PER_OPERATOR + 1]!;
    const pays = (c: FeeCoin, vsize: number): FeeSource => ({ coin: c, changeScript: challengerScript, feeSats: BigInt(vsize * FEE_RATE) });
    const payee = hexToBytes(watcher.address.slice(2));
    const sized = completedChallenge(built.set, opParams, place, challengeSignature, pays(challengeCoin, 200), payee);
    const challenge = completedChallenge(built.set, opParams, place, challengeSignature, pays(challengeCoin, sized.vsize), payee);
    await rt.node.call('sendrawtransaction', [bytesToHex(challenge.raw), MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(s.challengeBurnSats)]);
    await mine(rt);
    const challenged = await confirmed(challenge.txid);
    log(`Operator ${X} claimed the deposit, and the claim was challenged`);
    await mineUntil(claimed.height + params.firstWaitBlocks);

    // The proof transaction's reveal scripts come from the circuit's locks, which only operator 0
    // holds, so it builds the request's transactions again with them at its own place.
    const proofBin = join(work, 'proof.bin');
    await writeSp1Proof(program, proof.bytes, proofBin);
    const revealed = await revealProof(program, circuit.built.secretsFile, proofBin, join(work, 'revealed.json'));
    const locks: (CircuitLocks | CircuitHashes)[] = [];
    for (const [i, p] of (await placesOf(roster, batch, Number(requestId - batch.first))).entries()) {
      if (i === place) {
        locks.push(circuit.built.locks);
        continue;
      }
      const operator = await roster.operator(p.operator);
      locks.push(circuitHashesOfEntry((await readEntries(evm, addresses.circuitCheck, operator.account, p.number))[p.position]!));
    }
    const own = buildChallengeSet(committee, request, requestId, locks, opParams);
    const { tablesKey } = readSecrets(circuit.built.secretsFile);
    const proofTx = signedProof(own, place, secrets[X]!, revealed.labels, tablesKey);
    if (proofTx.txid !== built.set.operators[place]!.proof.txid) throw new Error("The proof transaction built with the circuit's locks is not the one the committee signed for");
    // The proof transaction is version 2, so its child is too.
    await withChild(proofTx, ANCHOR_VOUT, proofCoin, 2);
    await mine(rt);
    const proven = await confirmed(proofTx.txid);
    log(`Operator ${X} revealed the proof through its circuit: ${revealed.labels.length} labels and the key to the tables, ${proven.vsize} vbytes`);

    // The challenger reads the proof off Bitcoin and evaluates the circuit on it.
    const shown = readRevealedProof(hexToBytes(proven.hex));
    const challengerFile = join(work, 'challenger.json');
    writeRevealed(challengerFile, shown.revealed);
    const outcome = await evaluateCircuit(program, {
      keyFile,
      tablesFile: circuit.built.tablesFile,
      tablesHash: circuit.built.entry.tables,
      tablesKey: shown.tablesKey,
      revealedFile: challengerFile,
      inputs: circuit.inputs,
    });
    log(`The challenger evaluated the circuit on the proof: ${outcome.result}`);
    if (outcome.result !== 'valid') throw new Error(`Operator ${X}'s circuit took its proof as ${outcome.result}`);

    await mineUntil(proven.height + params.secondWaitBlocks - 1);
    const slow = signedSlowPayout(built.set, place, signatures[place * SIGNATURES_PER_OPERATOR + 2]!, secrets[X]!);
    const paid = s.depositUnitSats + s.coinSats * BigInt(PROOF_COINS);
    await withChild(slow, ANCHOR_VOUT, { txid: slow.txid, vout: DEPOSIT_VOUT, amountSats: paid, script: operators[X]!.script, secret: secrets[X]! });
    await mine(rt);
    const paidOut = await confirmed(slow.txid);
    if (paidOut.paidSats !== paid) throw new Error(`The slow payout paid ${paidOut.paidSats} sats, not ${paid}`);
    log(`Operator ${X}'s proof stood, and its slow payout confirmed: ${paidOut.paidSats} sats`);

    return {
      circuitId,
      ...(executorSteps !== undefined ? { executorSteps } : {}),
      proofSeconds: proof.seconds,
      outcome: outcome.result,
      vsizes: { claim: claimed.vsize, challenge: challenged.vsize, proof: proven.vsize, slowPayout: paidOut.vsize },
      slowPayoutSats: paidOut.paidSats,
    };
  } finally {
    await relay.stop();
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Waits until the prover's list of proofs is in `file`, and returns the proof made for `id`. The
 * list must be of the program `key` names, and the proof of a run that committed `id`: a proof of
 * any other program, or for another circuit, would give up the circuit's secret.
 */
async function waitForProof(file: string, key: Uint8Array, id: Uint8Array, waitMs: number): Promise<{ bytes: Uint8Array; seconds: number }> {
  const until = Date.now() + waitMs;
  for (;;) {
    if (existsSync(file)) {
      let listed: { seconds?: number; id: string }[] | undefined;
      try {
        listed = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        // Still being written: looked at again on the next turn.
      }
      if (listed) {
        const proofs = readClaimProofs(file);
        if (!equalBytes(proofs.claimKey, key)) throw new Error(`${file} holds proofs of another program than the reduced proof program`);
        const posted = proofs.posted.get(bytesToHex(id));
        if (!posted) throw new Error(`${file} holds no proof for the circuit with ID ${bytesToHex(id)}`);
        const seconds = listed.find((p) => unprefixed(p.id) === bytesToHex(id))?.seconds ?? 0;
        return { bytes: posted, seconds };
      }
    }
    if (Date.now() > until) throw new Error(`No proof in ${file} after ${waitMs / 60_000} minutes`);
    await sleep(PROOF_POLL_MS);
  }
}
