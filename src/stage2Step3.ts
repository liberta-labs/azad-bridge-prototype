// Stage 2 build step 3, end to end on regtest with a fixed committee (SPEC.md section 12,
// "Stage 2 build order"): real garbled circuits on Bitcoin. Each operator builds a circuit with the
// program in `rust/circuit`, and the deposit's transactions are built from what it commits. A
// challenger reads a proof off Bitcoin, evaluates the circuit on it, and cancels a false claim
// with the secret the circuit gives up. No stub verifier is on the Bitcoin path.
//
// The statement the circuits check is the caller's. STUB: with none given it is the stand-in
// statement, under a test key, because the real statement is stage 3's. Build step 5 runs the same
// steps under the prover's key (src/stage2Step5.ts). A false claim is one whose proof was made for
// another circuit's ID. The run deploys no contract, so a circuit's place names a stand-in
// contract and stand-in operator addresses, and the harness hands the challenger each circuit's
// tables and entry where Celestia and L1 will.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { anchorChild, submitPackage, type Built, type FeeCoin } from './anchors.ts';
import { bytesToHex, equalBytes, hexToBytes } from './bytes.ts';
import { runCeremony } from './ceremony.ts';
import {
  buildChallengeSet,
  cancelTx,
  completedChallenge,
  depositCostSats,
  depositParams,
  PROOF_COINS,
  readRevealedProof,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedProof,
  signedSlowPayout,
  type ChallengeSet,
  type ChallengeSetParams,
  type FeeSource,
} from './challengeSet.ts';
import {
  buildCircuit,
  circuitIdOf,
  circuitProgram,
  evaluateCircuit,
  readSecrets,
  revealProof,
  writeRevealed,
  writeStandInKey,
  writeStandInProof,
  type BuiltCircuit,
  type CircuitPlace,
  type CircuitProgram,
  type Outcome,
  type Revealed,
} from './circuitProgram.ts';
import { buildCommittee } from './committee.ts';
import { stubOperatorScripts, stubOperatorSecret, TAPROOT_DUST_SATS, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { fundAddress, mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import { Signer } from './signer.ts';
import { DEPOSIT_VOUT, type DepositRequest } from './txset.ts';

/** The fee rate, in satoshis per vbyte, every transaction and package here pays. */
const FEE_RATE = 2;
/** The claim's anchor follows its connector and its proof coins. */
const CLAIM_ANCHOR_VOUT = 1 + PROOF_COINS;
/** The anchor of a payout and of the proof transaction follows their one other output. */
const ANCHOR_VOUT = 1;
/** The highest fee rate the node's RPC sends at without complaint, in BTC per 1,000 vbytes: its own default. */
const MAX_FEE_RATE_BTC_PER_KVB = 0.1;
/** Nothing is minted here, so the recipient a request names only has to be an address. */
const NO_MINT_RECIPIENT = '0x000000000000000000000000000000000000dEaD';
/** The request this run deposits for, which is also each operator's commit number. */
const REQUEST_ID = 0n;
/** STUB: the chain and the contract a circuit's ID names, which build step 4 deploys. */
const STAND_IN_CHAIN_ID = 31_337n;
const STAND_IN_CONTRACT = sha256(utf8ToBytes('azad-btc/stub-circuit-check-contract')).subarray(0, 20);

/** The statement a run's circuits check, and where a proof of it for one circuit comes from. */
export type CircuitStatement = {
  /** Writes the key the circuits are built for. */
  writeKey(program: CircuitProgram, keyFile: string): Promise<void>;
  /** The public inputs of the circuit at `place`. */
  inputsOf(program: CircuitProgram, place: CircuitPlace): Promise<string[]>;
  /** Writes a proof that the circuit at `place` takes as valid. */
  writeProof(program: CircuitProgram, place: CircuitPlace, proofFile: string): Promise<void>;
};

/** STUB: the stand-in statement, under a test key. Its one public input is made from the circuit's ID. */
export const STAND_IN_STATEMENT: CircuitStatement = {
  writeKey: writeStandInKey,
  inputsOf: async (program, place) => [(await circuitIdOf(program, place)).input],
  writeProof: async (program, place, proofFile) => writeStandInProof(program, (await circuitIdOf(program, place)).input, proofFile),
};

/**
 * STUB: where the run commits a circuit: the stand-in chain and contract, and a stand-in Ethereum
 * address for the operator, from a public label. Nothing in a place is drawn at random, so a
 * circuit's ID is the same in every run.
 */
export function stage2Step3Place(operator: number, position = 0): CircuitPlace {
  return {
    chainId: STAND_IN_CHAIN_ID,
    contract: STAND_IN_CONTRACT,
    operator: sha256(utf8ToBytes(`azad-btc/stub-operator-address/${operator}`)).subarray(0, 20),
    commit: REQUEST_ID,
    position,
  };
}

/**
 * The circuits whose proofs the run reveals: operator 0's own, which makes its claim honest, and a
 * circuit operator 1 does not hold, which makes its claim false.
 */
export const PROVEN_PLACES = { honest: stage2Step3Place(0), falseClaim: stage2Step3Place(1, 1) };

export type Stage2Step3Options = {
  /** The statement the circuits check. STUB: the stand-in statement when none is given. */
  statement?: CircuitStatement;
  /** How CIRCUIT_PROGRAM runs the program; see `circuitProgram`. */
  program?: string;
  /** Blocks the claim connector waits. Short by default, because regtest blocks are mined on demand. */
  firstWaitBlocks?: number;
  /** Blocks the proof connector waits. */
  secondWaitBlocks?: number;
};

export type Stage2Step3Report = {
  operators: number;
  /** The messages the committee signed for the deposit. */
  committeeMessages: number;
  /** The bytes of one entry, as an operator posts it. */
  entryBytes: number;
  /** How long each operator's circuit took to build, and Celestia's commitments to its blobs to work out, in seconds. */
  circuits: { buildSeconds: number; commitSeconds: number }[];
  /** What the challenger's evaluation of each proof showed: the honest one's, then the false one's. */
  outcomes: { honest: Outcome['result']; falseClaim: Outcome['result'] };
  /** That the secret the false claim's circuit gave up is the one its cancel locks on. */
  secretOpensTheCancel: boolean;
  /** The size of each transaction as the node counted it, in vbytes. */
  vsizes: { claim: number; challenge: number; proof: number; cancel: number; slowPayout: number };
  /** Why Bitcoin refused each transaction that the rules forbid at that point. */
  refusals: { proofWithWrongLabel: string; cancelWithWrongSecret: string; slowPayoutAfterCancel: string };
  /** What the slow payout paid the operator whose proof stood. */
  slowPayoutSats: bigint;
};

export async function runStage2Step3(
  config: Config,
  log: (line: string) => void = () => {},
  options: Stage2Step3Options = {},
): Promise<Stage2Step3Report> {
  const program = circuitProgram(options.program);
  const statement = options.statement ?? STAND_IN_STATEMENT;
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const network = config.network;
  const operators = config.operatorScripts.length;
  // STUB: the operators are stand-ins whose keys come from public labels, so this run can sign
  // for them. Their keys are not secret.
  const stubScripts = stubOperatorScripts(operators, network);
  if (operators < 3 || config.operatorScripts.some((script, i) => !equalBytes(script, stubScripts[i]!))) {
    throw new Error('This run plays three operators, so it needs at least three of the stand-in operators of stubOperatorScripts');
  }
  const secrets = config.operatorScripts.map((_, i) => stubOperatorSecret(i));
  const operatorKeys = secrets.map((secret) => pubSchnorr(secret));
  const params: ChallengeSetParams = {
    depositUnitSats: config.depositUnitSats,
    coinSats: TAPROOT_DUST_SATS,
    operatorScripts: config.operatorScripts,
    operatorKeys,
    firstWaitBlocks: options.firstWaitBlocks ?? 3,
    secondWaitBlocks: options.secondWaitBlocks ?? 4,
    proofDeadlineBlocks: 12,
    challengeBurnSats: 15_000n,
    labelHash: 'sha256',
    network,
  };
  const proofConnectorSats = params.coinSats * BigInt(PROOF_COINS);

  const work = mkdtempSync(join(tmpdir(), 'azad-stage2-step3-'));
  try {
    // ---- Each operator's circuit for the deposit. ----
    const keyFile = join(work, 'key.bin');
    await statement.writeKey(program, keyFile);
    const inputs: string[][] = [];
    const circuits: BuiltCircuit[] = [];
    for (let i = 0; i < operators; i++) {
      const place = stage2Step3Place(i);
      const circuitInputs = await statement.inputsOf(program, place);
      const circuit = await buildCircuit(program, {
        keyFile,
        seed: randomBytes(32),
        operatorKey: operatorKeys[i]!,
        operator: place.operator,
        folder: join(work, `operator-${i}`),
        inputs: circuitInputs,
      });
      inputs.push(circuitInputs);
      circuits.push(circuit);
      log(`Operator ${i} built its circuit in ${circuit.buildSeconds.toFixed(1)} s and Celestia's commitments to its blobs in ${circuit.commitSeconds.toFixed(1)} s`);
    }
    // The proofs are written before anything is sent, so a statement that has no proof for one of
    // the two circuits stops the run here.
    const proofFiles = { honest: join(work, 'honest-proof.bin'), falseClaim: join(work, 'false-claim-proof.bin') };
    await statement.writeProof(program, PROVEN_PLACES.honest, proofFiles.honest);
    await statement.writeProof(program, PROVEN_PLACES.falseClaim, proofFiles.falseClaim);

    // Every coin is made before the deposit's clock starts, because making one mines a block.
    const coin = async (secret: Uint8Array, sats: bigint): Promise<FeeCoin> => {
      const wallet = p2tr(pubSchnorr(secret), undefined, network);
      const funded = await fundAddress(rt, wallet.address!, sats);
      return { txid: funded.txid, vout: funded.vout, amountSats: sats, script: wallet.script, secret };
    };
    const challengerSecret = randomPrivateKeyBytes();
    const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, network).script;
    const challengerPays = (c: FeeCoin, vsize: number): FeeSource => ({ coin: c, changeScript: challengerScript, feeSats: BigInt(vsize * FEE_RATE) });
    const payee = Uint8Array.from({ length: 20 }, (_, i) => 0xa0 + i);
    const claimCoins = [await coin(secrets[0]!, 50_000n), await coin(secrets[1]!, 50_000n)];
    const proofCoins = [await coin(secrets[0]!, 400_000n), await coin(secrets[1]!, 400_000n)];
    const challengeCoins = [await coin(challengerSecret, 50_000n), await coin(challengerSecret, 50_000n)];
    const cancelCoin = await coin(challengerSecret, 50_000n);

    // ---- The deposit, signed for over the circuits' hashes. ----
    const depositor = new Depositor();
    const funding = await fundAddress(rt, depositor.wallet(network).address, depositCostSats(params) + config.depositFeeSats + 500_000n);
    const request: DepositRequest = depositor.makeRequest([funding], config.depositFeeSats, network, NO_MINT_RECIPIENT);
    const signers = Array.from({ length: config.seats }, () => new Signer());
    const committee = buildCommittee(signers.map((s) => s.publicKey));
    const set = buildChallengeSet(committee, request, REQUEST_ID, circuits.map((c) => c.locks), params);
    // The transactions carry the scripts the circuits' entries fix.
    for (const [i, op] of set.operators.entries()) {
      if (!op.proofCoins.every((c, coin) => equalBytes(c.leaves[0]!.script, circuits[i]!.scripts[coin]!))) {
        throw new Error(`Operator ${i}'s proof coins do not carry the scripts its circuit's entry fixes`);
      }
    }
    const records = runCeremony(signers, committee, `stage2-step3/${REQUEST_ID}`, set.messages.map((msg, i) => ({ label: `m${i}`, msg })));
    for (const s of signers) s.deleteKey();
    const signatures = records.map((r) => r.signature);
    const signatureOf = (operator: number, which: 0 | 1 | 2): Uint8Array => signatures[operator * SIGNATURES_PER_OPERATOR + which]!;
    const signed = depositor.signDeposit(request, set, depositParams(params));
    const sent = await rt.node.call<string>('sendrawtransaction', [bytesToHex(signed.raw)]);
    if (sent !== set.depositTxid) throw new Error(`Node reports deposit txid ${sent}, expected ${set.depositTxid}`);
    await mine(rt);
    log(`Deposit ${set.depositTxid} confirmed. The committee of ${config.seats} signed ${set.messages.length} messages over the circuits' hashes and deleted its keys`);

    // ---- Helpers for sending and inspecting. ----
    const withChild = async (parent: Built, anchorVout: number, coins: FeeCoin[], changeScript: Uint8Array, version?: number): Promise<void> => {
      const child = anchorChild({ anchor: { txid: parent.txid, vout: anchorVout, amountSats: 0n }, vsize: parent.vsize }, coins, changeScript, FEE_RATE, version);
      await submitPackage(rt.node, parent.raw, child.raw);
    };
    const send = (tx: Built, burnSats = 0n): Promise<string> =>
      rt.node.call<string>('sendrawtransaction', [bytesToHex(tx.raw), MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(burnSats)]);
    const height = (): Promise<number> => rt.node.call<number>('getblockcount');
    const mineUntil = async (tip: number): Promise<void> => {
      const now = await height();
      if (tip > now) await mine(rt, tip - now);
    };
    const confirmedAt = async (txid: string): Promise<{ height: number; vsize: number; paidSats: bigint; hex: string }> => {
      const tx = await rt.node.call<{ blockhash?: string; vsize: number; vout: { value: number }[]; hex: string }>('getrawtransaction', [txid, true]);
      if (!tx.blockhash) throw new Error(`Transaction ${txid} did not confirm`);
      const block = await rt.node.call<{ height: number }>('getblockheader', [tx.blockhash]);
      return { height: block.height, vsize: tx.vsize, paidSats: BigInt(Math.round(tx.vout[0]!.value * 1e8)), hex: tx.hex };
    };

    // ---- Two operators claim, and both claims are challenged. ----
    const claims: Built[] = [];
    for (let i = 0; i < 2; i++) {
      const tx = signedClaim(set, params, i, secrets[i]!);
      await withChild(tx, CLAIM_ANCHOR_VOUT, [claimCoins[i]!], claimCoins[i]!.script);
      claims.push(tx);
    }
    await mine(rt);
    const claimed = await confirmedAt(claims[0]!.txid);
    const challenges: Built[] = [];
    for (let i = 0; i < 2; i++) {
      const sized = completedChallenge(set, params, i, signatureOf(i, 1), challengerPays(challengeCoins[i]!, 0), payee);
      const tx = completedChallenge(set, params, i, signatureOf(i, 1), challengerPays(challengeCoins[i]!, sized.vsize), payee);
      await send(tx, params.challengeBurnSats);
      challenges.push(tx);
    }
    await mine(rt);
    const challengeVsize = (await confirmedAt(challenges[0]!.txid)).vsize;
    log('Operators 0 and 1 claimed, and both claims were challenged');
    await mineUntil(claimed.height + params.firstWaitBlocks);

    // ---- The proofs. Operator 0 proves its own circuit's statement. Operator 1 reveals a proof made for another circuit. ----
    const revealed = (operator: number, proofFile: string, name: string): Promise<Revealed> =>
      revealProof(program, circuits[operator]!.secretsFile, proofFile, join(work, `${name}-revealed.json`));
    const prove = async (operator: number, labels: Uint8Array[]): Promise<Built> => {
      const { tablesKey } = readSecrets(circuits[operator]!.secretsFile);
      const tx = signedProof(set, operator, secrets[operator]!, labels, tablesKey);
      // The proof transaction is version 2, so its child is too.
      await withChild(tx, ANCHOR_VOUT, [proofCoins[operator]!], proofCoins[operator]!.script, 2);
      return tx;
    };
    const honest = await revealed(0, proofFiles.honest, 'honest');
    const falseClaim = await revealed(1, proofFiles.falseClaim, 'false-claim');
    const spoilt = [...honest.labels];
    spoilt[7] = sha256(spoilt[7]!).subarray(0, 16);
    const proofWithWrongLabel = await refusal(() => prove(0, spoilt));
    log(`A proof with a label that matches neither hash of its bit: refused (${proofWithWrongLabel})`);
    const proofs = [await prove(0, honest.labels), await prove(1, falseClaim.labels)];
    await mine(rt);
    const proven = await Promise.all(proofs.map((p) => confirmedAt(p.txid)));
    log(`Both operators posted their proofs: ${honest.labels.length} labels and the key to the tables, ${proven[0]!.vsize} vbytes each`);

    // ---- The challenger reads each proof off Bitcoin and evaluates the circuit on it. ----
    const evaluate = async (operator: number, proofHex: string): Promise<Outcome> => {
      const { tablesKey, revealed: onChain } = readRevealedProof(hexToBytes(proofHex));
      const revealedFile = join(work, `challenger-${operator}.json`);
      writeRevealed(revealedFile, onChain);
      return evaluateCircuit(program, {
        keyFile,
        tablesFile: circuits[operator]!.tablesFile,
        tablesHash: circuits[operator]!.entry.tables,
        tablesKey,
        revealedFile,
        inputs: inputs[operator]!,
      });
    };
    const honestOutcome = await evaluate(0, proven[0]!.hex);
    const falseOutcome = await evaluate(1, proven[1]!.hex);
    log(`The challenger evaluated both circuits: operator 0's proof is ${honestOutcome.result}, operator 1's is ${falseOutcome.result}`);
    if (honestOutcome.result !== 'valid') throw new Error(`Operator 0's circuit took its own proof as ${honestOutcome.result}`);
    if (falseOutcome.result !== 'invalid') throw new Error(`Operator 1's circuit took a proof for another circuit as ${falseOutcome.result}`);
    const secret = falseOutcome.secret;
    const secretOpensTheCancel = equalBytes(sha256(secret), circuits[1]!.entry.cancel);
    if (!secretOpensTheCancel) throw new Error("The secret operator 1's circuit gave up is not the one its cancel locks on");

    // ---- The cancel, unlocked by the secret the circuit gave up. ----
    const cancelSize = cancelTx(set, params, 1, secret, challengerPays(cancelCoin, 0)).vsize;
    const cancelWithWrongSecret = await refusal(() => send(cancelTx(set, params, 1, sha256(secret), challengerPays(cancelCoin, cancelSize))));
    log(`A cancel with a value that is not the circuit's secret: refused (${cancelWithWrongSecret})`);
    const cancel = cancelTx(set, params, 1, secret, challengerPays(cancelCoin, cancelSize));
    await send(cancel);
    await mine(rt);
    const cancelVsize = (await confirmedAt(cancel.txid)).vsize;
    log("Operator 1's false claim was cancelled with the secret its own circuit gave up");

    const slowPayout = async (operator: number): Promise<void> => {
      const tx = signedSlowPayout(set, operator, signatureOf(operator, 2), secrets[operator]!);
      const script = config.operatorScripts[operator]!;
      const paid = params.depositUnitSats + proofConnectorSats;
      await withChild(tx, ANCHOR_VOUT, [{ txid: tx.txid, vout: DEPOSIT_VOUT, amountSats: paid, script, secret: secrets[operator]! }], script);
    };
    const slowPayoutAfterCancel = await refusal(() => slowPayout(1));
    log(`Slow payout of the cancelled claim: refused (${slowPayoutAfterCancel})`);
    await mineUntil(proven[0]!.height + params.secondWaitBlocks - 1);
    await slowPayout(0);
    await mine(rt);
    const slow = await confirmedAt(set.operators[0]!.slowPayout.txid);
    if (slow.paidSats !== params.depositUnitSats + proofConnectorSats) throw new Error('The slow payout paid the wrong amount');
    log(`Operator 0's proof stood, and its slow payout confirmed: ${slow.paidSats} sats`);

    return {
      operators,
      committeeMessages: set.messages.length,
      entryBytes: circuits[0]!.entry.bytes.length,
      circuits: circuits.map((c) => ({ buildSeconds: c.buildSeconds, commitSeconds: c.commitSeconds })),
      outcomes: { honest: honestOutcome.result, falseClaim: falseOutcome.result },
      secretOpensTheCancel,
      vsizes: { claim: claimed.vsize, challenge: challengeVsize, proof: proven[0]!.vsize, cancel: cancelVsize, slowPayout: slow.vsize },
      refusals: { proofWithWrongLabel, cancelWithWrongSecret, slowPayoutAfterCancel },
      slowPayoutSats: slow.paidSats,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Why Bitcoin refused something it should refuse. */
async function refusal(attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('Bitcoin accepted what it should have refused');
}
