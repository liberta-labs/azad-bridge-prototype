// Stage 2 build step 1, end to end on regtest with a fixed committee (SPEC.md section 12,
// "Stage 2 build order"): the flow of a withdrawal that can be challenged, on Bitcoin.
//
// STUB: there is no circuit here. The harness makes each operator's labels, the key to its
// tables and its secret, and it decides which proof is invalid by giving that operator's secret
// to the challenger. The withdrawal verifier is still a stand-in.
//
// One deposit shows a dispute with each of its endings: an operator whose proof stands is paid
// by the slow payout, one whose proof is invalid is cancelled, and one that posts no proof is
// timed out. A second deposit shows the quick payout of a claim nobody challenges. Along the way
// Bitcoin is shown refusing each transaction that the rules forbid at that point.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { anchorChild, submitPackage, type Built, type FeeCoin } from './anchors.ts';
import { bytesToHex, concatBytes, equalBytes } from './bytes.ts';
import { runCeremony } from './ceremony.ts';
import {
  buildChallengeSet,
  cancelTx,
  completedChallenge,
  depositCostSats,
  depositParams,
  labelHashOf,
  PROOF_COINS,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedProof,
  signedQuickPayout,
  signedSlowPayout,
  timeoutBlocks,
  timeoutTx,
  type ChallengeSet,
  type ChallengeSetParams,
  type CircuitLocks,
  type FeeSource,
  type LabelHashKind,
} from './challengeSet.ts';
import { buildCommittee } from './committee.ts';
import { stubOperatorScripts, stubOperatorSecret, TAPROOT_DUST_SATS, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { fundAddress, mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import { Signer } from './signer.ts';
import { DEPOSIT_VOUT, type DepositRequest } from './txset.ts';

/** The bits of a proof that carries no public input of its own (SPEC.md section 8, settled). */
const PROOF_BITS = 2032;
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

export type Stage2Step1Options = {
  /** Blocks the claim connector waits. Short by default, because regtest blocks are mined on demand. */
  firstWaitBlocks?: number;
  /** Blocks the proof connector waits. */
  secondWaitBlocks?: number;
  /** Blocks an operator has for its proof once the first waiting period is over. */
  proofDeadlineBlocks?: number;
  labelHash?: LabelHashKind;
};

export type Stage2Step1Report = {
  seats: number;
  operators: number;
  /** The messages the committee signed for one deposit. */
  committeeMessages: number;
  labelHash: LabelHashKind;
  /** The size of each transaction as the node counted it, in vbytes. */
  vsizes: { claim: number; quickPayout: number; challenge: number; proof: number; slowPayout: number; cancel: number; timeout: number };
  /** Why Bitcoin refused each transaction that the rules forbid at that point. */
  refusals: {
    quickPayoutBeforeFirstWait: string;
    quickPayoutAfterChallenge: string;
    proofWithWrongLabel: string;
    cancelWithWrongSecret: string;
    slowPayoutBeforeSecondWait: string;
    slowPayoutAfterCancel: string;
    timeoutBeforeDeadline: string;
    proofAfterTimeout: string;
  };
  /** What the slow payout paid the operator whose proof stood. */
  slowPayoutSats: bigint;
  /** What the quick payout paid the operator nobody challenged. */
  quickPayoutSats: bigint;
};

/** One deposit, signed for and confirmed, with everything a run needs to act on it. */
type Signed = { set: ChallengeSet; signatures: Uint8Array[] };

export async function runStage2Step1(
  config: Config,
  log: (line: string) => void = () => {},
  options: Stage2Step1Options = {},
): Promise<Stage2Step1Report> {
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
  const params: ChallengeSetParams = {
    depositUnitSats: config.depositUnitSats,
    coinSats: TAPROOT_DUST_SATS,
    operatorScripts: config.operatorScripts,
    operatorKeys: secrets.map((secret) => pubSchnorr(secret)),
    firstWaitBlocks: options.firstWaitBlocks ?? 3,
    secondWaitBlocks: options.secondWaitBlocks ?? 4,
    proofDeadlineBlocks: options.proofDeadlineBlocks ?? 12,
    challengeBurnSats: 15_000n,
    labelHash: options.labelHash ?? 'sha256',
    network,
  };
  const kind = params.labelHash;
  const proofConnectorSats = params.coinSats * BigInt(PROOF_COINS);

  // Every coin is made before a deposit's clock starts, because making one mines a block.
  const coin = async (secret: Uint8Array, sats: bigint): Promise<FeeCoin> => {
    const wallet = p2tr(pubSchnorr(secret), undefined, network);
    const funded = await fundAddress(rt, wallet.address!, sats);
    return { txid: funded.txid, vout: funded.vout, amountSats: sats, script: wallet.script, secret };
  };
  const challengerSecret = randomPrivateKeyBytes();
  const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, network).script;
  const challengerPays = (c: FeeCoin, vsize: number): FeeSource => ({ coin: c, changeScript: challengerScript, feeSats: BigInt(vsize * FEE_RATE) });
  const payee = Uint8Array.from({ length: 20 }, (_, i) => 0xa0 + i);

  const claimCoins = [await coin(secrets[0]!, 50_000n), await coin(secrets[1]!, 50_000n), await coin(secrets[2]!, 50_000n)];
  const proofCoins = [await coin(secrets[0]!, 400_000n), await coin(secrets[1]!, 400_000n), await coin(secrets[2]!, 400_000n)];
  const challengeCoins = [await coin(challengerSecret, 50_000n), await coin(challengerSecret, 50_000n), await coin(challengerSecret, 50_000n)];
  const cancelCoin = await coin(challengerSecret, 50_000n);
  const timeoutCoin = await coin(challengerSecret, 50_000n);
  const secondClaimCoin = await coin(secrets[0]!, 50_000n);

  // A deposit: the request, a fixed committee, the circuits' locks, the ceremony, the deposit itself.
  const deposit = async (requestId: bigint): Promise<Signed> => {
    const depositor = new Depositor();
    const funding = await fundAddress(rt, depositor.wallet(network).address, depositCostSats(params) + config.depositFeeSats + 500_000n);
    const request: DepositRequest = depositor.makeRequest([funding], config.depositFeeSats, network, NO_MINT_RECIPIENT);
    const signers = Array.from({ length: config.seats }, () => new Signer());
    const committee = buildCommittee(signers.map((s) => s.publicKey));
    const set = buildChallengeSet(committee, request, requestId, secrets.map((_, i) => locksOf(requestId, i, kind)), params);
    const records = runCeremony(signers, committee, `stage2-step1/${requestId}`, set.messages.map((msg, i) => ({ label: `m${i}`, msg })));
    for (const s of signers) s.deleteKey();
    const signed = depositor.signDeposit(request, set, depositParams(params));
    const sent = await rt.node.call<string>('sendrawtransaction', [bytesToHex(signed.raw)]);
    if (sent !== set.depositTxid) throw new Error(`Node reports deposit txid ${sent}, expected ${set.depositTxid}`);
    await mine(rt);
    return { set, signatures: records.map((r) => r.signature) };
  };
  const signatureOf = (d: Signed, operator: number, which: 0 | 1 | 2): Uint8Array => d.signatures[operator * SIGNATURES_PER_OPERATOR + which]!;

  // A transaction that pays no fee goes out with a child that spends its anchor and pays for both.
  const withChild = async (parent: Built, anchorVout: number, coins: FeeCoin[], changeScript: Uint8Array, version?: number): Promise<void> => {
    const child = anchorChild({ anchor: { txid: parent.txid, vout: anchorVout, amountSats: 0n }, vsize: parent.vsize }, coins, changeScript, FEE_RATE, version);
    await submitPackage(rt.node, parent.raw, child.raw);
  };
  const claim = async (d: Signed, operator: number, feeCoin: FeeCoin): Promise<Built> => {
    const tx = signedClaim(d.set, params, operator, secrets[operator]!);
    await withChild(tx, CLAIM_ANCHOR_VOUT, [feeCoin], feeCoin.script);
    return tx;
  };
  // A payout's child spends the payout itself, so the operator needs no other coin.
  const payout = async (tx: Built, operator: number, paidSats: bigint): Promise<void> => {
    const script = config.operatorScripts[operator]!;
    await withChild(tx, ANCHOR_VOUT, [{ txid: tx.txid, vout: DEPOSIT_VOUT, amountSats: paidSats, script, secret: secrets[operator]! }], script);
  };
  const quickPayout = (d: Signed, operator: number): Promise<void> =>
    payout(signedQuickPayout(d.set, operator, signatureOf(d, operator, 0), secrets[operator]!), operator, params.depositUnitSats + params.coinSats);
  const slowPayout = (d: Signed, operator: number): Promise<void> =>
    payout(signedSlowPayout(d.set, operator, signatureOf(d, operator, 2), secrets[operator]!), operator, params.depositUnitSats + proofConnectorSats);
  // The proof transaction is version 2, so its child is too.
  const prove = async (d: Signed, requestId: bigint, operator: number, feeCoin: FeeCoin, spoil = false): Promise<Built> => {
    const labels = labelsOf(requestId, operator);
    if (spoil) labels[7] = sha256(labels[7]!).subarray(0, 16);
    const tx = signedProof(d.set, operator, secrets[operator]!, labels, tablesKey(requestId, operator));
    await withChild(tx, ANCHOR_VOUT, [feeCoin], feeCoin.script, 2);
    return tx;
  };
  // The node's own RPC refuses to send a transaction that burns coins unless it is told how much
  // the sender means to burn. That guards the sender, and is no rule of the network.
  const send = (tx: Built, burnSats = 0n): Promise<string> =>
    rt.node.call<string>('sendrawtransaction', [bytesToHex(tx.raw), MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(burnSats)]);
  const height = (): Promise<number> => rt.node.call<number>('getblockcount');
  const mineUntil = async (tip: number): Promise<void> => {
    const now = await height();
    if (tip > now) await mine(rt, tip - now);
  };
  const confirmedAt = async (txid: string): Promise<{ height: number; vsize: number; paidSats: bigint }> => {
    const tx = await rt.node.call<{ blockhash?: string; vsize: number; vout: { value: number }[] }>('getrawtransaction', [txid, true]);
    if (!tx.blockhash) throw new Error(`Transaction ${txid} did not confirm`);
    const block = await rt.node.call<{ height: number }>('getblockheader', [tx.blockhash]);
    return { height: block.height, vsize: tx.vsize, paidSats: BigInt(Math.round(tx.vout[0]!.value * 1e8)) };
  };
  const unspent = async (txid: string, vout: number): Promise<boolean> => (await rt.node.call<unknown>('gettxout', [txid, vout])) !== null;

  // ---- The first deposit: three claims, all challenged, with three endings. ----
  const first = await deposit(0n);
  log(`Deposit ${first.set.depositTxid} confirmed. The committee of ${config.seats} signed ${first.set.messages.length} messages for it and deleted its keys`);
  const claims: Built[] = [];
  for (let i = 0; i < 3; i++) claims.push(await claim(first, i, claimCoins[i]!));
  await mine(rt);
  const claimHeight = (await confirmedAt(claims[0]!.txid)).height;
  const claimVsize = (await confirmedAt(claims[0]!.txid)).vsize;
  log('Three operators claimed. No claim carries a proof');

  const quickPayoutBeforeFirstWait = await refusal(() => quickPayout(first, 0));
  log(`Quick payout before the first waiting period is over: refused (${quickPayoutBeforeFirstWait})`);

  const challenges: Built[] = [];
  for (let i = 0; i < 3; i++) {
    const sized = completedChallenge(first.set, params, i, signatureOf(first, i, 1), challengerPays(challengeCoins[i]!, 0), payee);
    const tx = completedChallenge(first.set, params, i, signatureOf(first, i, 1), challengerPays(challengeCoins[i]!, sized.vsize), payee);
    await send(tx, params.challengeBurnSats);
    challenges.push(tx);
  }
  await mine(rt);
  const challengeVsize = (await confirmedAt(challenges[0]!.txid)).vsize;
  log(`All three claims were challenged. Each challenge burned ${params.challengeBurnSats} sats and named the address to pay if the claim fails`);

  await mineUntil(claimHeight + params.firstWaitBlocks);
  const quickPayoutAfterChallenge = await refusal(() => quickPayout(first, 0));
  log(`Quick payout of a challenged claim, with the first waiting period over: refused (${quickPayoutAfterChallenge})`);

  // Operators 0 and 1 answer with a proof. Operator 2 does not.
  const proofWithWrongLabel = await refusal(() => prove(first, 0n, 0, proofCoins[0]!, true));
  log(`A proof with a label that matches neither hash of its bit: refused (${proofWithWrongLabel})`);
  const proofs = [await prove(first, 0n, 0, proofCoins[0]!), await prove(first, 0n, 1, proofCoins[1]!)];
  await mine(rt);
  const proofConfirmed = await confirmedAt(proofs[0]!.txid);
  if (proofConfirmed.vsize !== proofs[0]!.vsize) throw new Error(`The node counts the proof at ${proofConfirmed.vsize} vbytes, not ${proofs[0]!.vsize}`);
  log(`Two operators posted their proofs: ${PROOF_BITS} labels and the key to the tables, ${proofConfirmed.vsize} vbytes each`);

  // STUB: operator 1's proof is the invalid one, so the harness gives the challenger its secret.
  const wrongSecret = sha256(circuitSecret(0n, 1));
  const cancelSize = cancelTx(first.set, params, 1, circuitSecret(0n, 1), challengerPays(cancelCoin, 0)).vsize;
  const cancelWithWrongSecret = await refusal(() => send(cancelTx(first.set, params, 1, wrongSecret, challengerPays(cancelCoin, cancelSize))));
  log(`A cancel with a value that is not the circuit's secret: refused (${cancelWithWrongSecret})`);
  const cancel = cancelTx(first.set, params, 1, circuitSecret(0n, 1), challengerPays(cancelCoin, cancelSize));
  await send(cancel);
  await mine(rt);
  const cancelVsize = (await confirmedAt(cancel.txid)).vsize;
  log("Operator 1's claim was cancelled with its circuit's secret, with no signature from the committee");

  const slowPayoutBeforeSecondWait = await refusal(() => slowPayout(first, 0));
  log(`Slow payout before the second waiting period is over: refused (${slowPayoutBeforeSecondWait})`);

  // Operator 2 never posts a proof, so once the deadline has passed anyone closes its claim.
  const timeoutSize = timeoutTx(first.set, params, 2, challengerPays(timeoutCoin, 0)).vsize;
  const timeout = timeoutTx(first.set, params, 2, challengerPays(timeoutCoin, timeoutSize));
  const timeoutBeforeDeadline = await refusal(() => send(timeout));
  log(`Timeout before the deadline for the proof: refused (${timeoutBeforeDeadline})`);
  await mineUntil(claimHeight + timeoutBlocks(params) - 1);
  await send(timeout);
  await mine(rt);
  const timeoutVsize = (await confirmedAt(timeout.txid)).vsize;
  const proofAfterTimeout = await refusal(() => prove(first, 0n, 2, proofCoins[2]!));
  log(`Operator 2 posted no proof and its claim was timed out. Its proof afterwards: refused (${proofAfterTimeout})`);

  // Two claims have failed and the deposit has not moved.
  if (!(await unspent(first.set.depositTxid, DEPOSIT_VOUT))) throw new Error('The deposit moved before any payout');
  const slowPayoutAfterCancel = await refusal(() => slowPayout(first, 1));
  log(`Slow payout of the cancelled claim: refused (${slowPayoutAfterCancel})`);

  await mineUntil(proofConfirmed.height + params.secondWaitBlocks - 1);
  await slowPayout(first, 0);
  await mine(rt);
  const slow = await confirmedAt(first.set.operators[0]!.slowPayout.txid);
  if (slow.paidSats !== params.depositUnitSats + proofConnectorSats) throw new Error('The slow payout paid the wrong amount');
  log(`Operator 0's proof stood, and its slow payout confirmed: ${slow.paidSats} sats`);

  // ---- The second deposit: one claim, never challenged. ----
  const second = await deposit(1n);
  const secondClaim = await claim(second, 0, secondClaimCoin);
  await mine(rt);
  const secondClaimHeight = (await confirmedAt(secondClaim.txid)).height;
  await refusal(() => quickPayout(second, 0));
  await mineUntil(secondClaimHeight + params.firstWaitBlocks - 1);
  await quickPayout(second, 0);
  await mine(rt);
  const quick = await confirmedAt(second.set.operators[0]!.quickPayout.txid);
  if (quick.paidSats !== params.depositUnitSats + params.coinSats) throw new Error('The quick payout paid the wrong amount');
  log(`Nobody challenged the second deposit's claim, and its quick payout confirmed: ${quick.paidSats} sats`);

  return {
    seats: config.seats,
    operators,
    committeeMessages: first.set.messages.length,
    labelHash: kind,
    vsizes: { claim: claimVsize, quickPayout: quick.vsize, challenge: challengeVsize, proof: proofConfirmed.vsize, slowPayout: slow.vsize, cancel: cancelVsize, timeout: timeoutVsize },
    refusals: {
      quickPayoutBeforeFirstWait,
      quickPayoutAfterChallenge,
      proofWithWrongLabel,
      cancelWithWrongSecret,
      slowPayoutBeforeSecondWait,
      slowPayoutAfterCancel,
      timeoutBeforeDeadline,
      proofAfterTimeout,
    },
    slowPayoutSats: slow.paidSats,
    quickPayoutSats: quick.paidSats,
  };
}

// STUB: a stand-in circuit. Its labels, its tables' key and its secret come from public names.
const standIn = (name: string, requestId: bigint, operator: number): Uint8Array => sha256(utf8ToBytes(`azad-btc/stub-circuit/${name}/${requestId}/${operator}`));
const labelOf = (requestId: bigint, operator: number, bit: number, value: 0 | 1): Uint8Array =>
  sha256(concatBytes(standIn('label', requestId, operator), Uint8Array.of(bit >> 8, bit & 0xff, value))).subarray(0, 16);
const tablesKey = (requestId: bigint, operator: number): Uint8Array => standIn('tables-key', requestId, operator);
const circuitSecret = (requestId: bigint, operator: number): Uint8Array => standIn('secret', requestId, operator);

function locksOf(requestId: bigint, operator: number, kind: LabelHashKind): CircuitLocks {
  return {
    labelHashes: Array.from({ length: PROOF_BITS }, (_, bit) => [labelHashOf(kind, labelOf(requestId, operator, bit, 0)), labelHashOf(kind, labelOf(requestId, operator, bit, 1))]),
    keyHash: labelHashOf(kind, tablesKey(requestId, operator)),
    cancelHash: sha256(circuitSecret(requestId, operator)),
  };
}

/** The labels an operator reveals: one for each bit of a proof whose bits are fixed by its name. */
function labelsOf(requestId: bigint, operator: number): Uint8Array[] {
  const bits = standIn('proof-bits', requestId, operator);
  return Array.from({ length: PROOF_BITS }, (_, bit) => labelOf(requestId, operator, bit, ((bits[bit % bits.length]! >> (bit % 8)) & 1) as 0 | 1));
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
