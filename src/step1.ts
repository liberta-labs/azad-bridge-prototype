// Build step 1, end to end on regtest with a fixed list of signers (SPEC.md section 7):
// a real N-of-N MuSig2 signing of the pre-signed transaction set, deposit sent last, and
// Bitcoin accepting one operator's claim and payout. Also shows N-1 signers cannot sign, that
// the stub verifier's cancel stops a claim, and that only one payout can ever confirm.
//
// The order follows SPEC.md section 6, as it runs once mining and the contract exist:
// deposit request, nonce phase, committee fixed, transactions built, signature phase. The
// ranked list of signers is fixed here; mining replaces it in step 2.
import { schnorr } from '@noble/curves/secp256k1.js';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { p2tr } from '@scure/btc-signer';
import { bytesToHex, equalBytes } from './bytes.ts';
import { postNonces, runCeremony, runSignaturePhase, sessionId, type CeremonyMessage } from './ceremony.ts';
import { broadcastCancel, broadcastClaim, broadcastPayout, operatorSignatures } from './claims.ts';
import { anchorChild, submitPackage, vsizeOf } from './anchors.ts';
import { buildCommittee } from './committee.ts';
import { stubOperatorScripts, stubOperatorSecret, stubVerifierSecret, type Config } from './config.ts';
import { Depositor, type CommitteeRecord } from './depositor.ts';
import { fundAddress, mine, prepareRegtest } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import { Signer } from './signer.ts';
import { buildTransactionSet, depositCostSats, signCancelAsVerifier, withWitnesses, type DepositRequest, type TxSetParams } from './txset.ts';

export type Step1Report = {
  seats: number;
  standbys: number;
  operators: number;
  committeeOutputKey: string;
  depositAddress: string;
  depositTxid: string;
  /** Nonces posted: one per ranked signer (seats and standbys) per message of the set. */
  nonces: number;
  /** Partial signatures posted: one per committee member per message of the set. */
  partialSignatures: number;
  /** The operator whose payout was broadcast. */
  claimingOperator: number;
  payoutTxid: string;
  /** What the payout paid the operator: the deposit and its connector. */
  operatorReceivedSats: bigint;
  /** Why Bitcoin refused a payout whose deposit signature came from N-1 signers. */
  minorityRejectReason: string;
  /** The operators whose claims the stub verifier cancelled. */
  cancelledOperators: number[];
  /** Why Bitcoin refused each other operator's payout once the deposit was spent. */
  otherPayoutRejectReasons: string[];
  /** Time spent in the nonce phase and the signature phase together. */
  ceremonyMs: number;
};

/** Build steps 1 and 2 mint nothing, so the recipient their request names only has to be an address. */
const NO_MINT_RECIPIENT = '0x000000000000000000000000000000000000dEaD';
/** Build steps 1 and 2 have no request queue, so their one request takes the first ID of one. */
const REQUEST_ID = 0n;

export type Step1Options = {
  /**
   * Ranked signers, best first: the seats, then the standbys. Build step 2 passes the
   * mined ranking here. Without it, a fixed list of new signers is used.
   */
  ranked?: Signer[];
  /** An extra check the depositor runs on the committee's member keys before sending coins. */
  checkCommittee?: (memberKeys: string[]) => Promise<void> | void;
};

export async function runStep1(
  config: Config,
  log: (line: string) => void = () => {},
  options: Step1Options = {},
): Promise<Step1Report> {
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const network = config.network;
  const operators = config.operatorScripts.length;
  // STUB: the operators and the verifier are stand-ins whose keys come from public labels, so
  // this run can sign for them. Their keys are not secret.
  const stubScripts = stubOperatorScripts(operators, network);
  if (config.operatorScripts.some((script, i) => !equalBytes(script, stubScripts[i]!))) {
    throw new Error('Step 1 signs claims for the operators, so it needs the stand-in operators of stubOperatorScripts');
  }
  const verifierSecret = stubVerifierSecret();
  if (!equalBytes(pubSchnorr(verifierSecret), config.verifierKey)) throw new Error('Step 1 needs the stub verifier key of the default config');

  // Ranked signers, best first: the seats, then the standbys. This list is fixed for
  // step 1. Mining produces it in step 2.
  const ranked = options.ranked ?? Array.from({ length: config.seats + config.standbys }, () => new Signer());
  if (ranked.length !== config.seats + config.standbys) {
    throw new Error(`Expected ${config.seats + config.standbys} ranked signers, got ${ranked.length}`);
  }
  const source = options.ranked ? 'mined ranking' : 'fixed list';
  const params: TxSetParams = {
    depositUnitSats: config.depositUnitSats,
    ticketSats: config.ticketSats,
    operatorScripts: config.operatorScripts,
    verifierKey: config.verifierKey,
    waitingBlocks: config.waitingBlocks,
    network,
  };
  log(`Ranked signers: ${config.seats} seats and ${config.standbys} standbys (${source}). Operators: ${operators} (stub)`);

  // 1. The depositor names its coin before anything is signed (rule 7).
  const depositor = new Depositor();
  const changeSats = 500_000n;
  const coin = await fundAddress(rt, depositor.wallet(network).address, depositCostSats(params) + config.depositFeeSats + changeSats);
  const request: DepositRequest = depositor.makeRequest([coin], config.depositFeeSats, network, NO_MINT_RECIPIENT);
  log(`Deposit request names coin ${coin.txid}:${coin.vout}`);

  // 2. Nonce phase (rule 4). Every ranked signer, seats and standbys, posts one nonce per
  //    message: three per operator. The committee and the messages are not known yet.
  const roundId = 'round-1';
  const labels = config.operatorScripts.flatMap((_, i) => [`op-${i}/payout-deposit`, `op-${i}/payout-connector`, `op-${i}/cancel`]);
  const nonceStarted = performance.now();
  const board = postNonces(
    ranked,
    labels.map((label) => sessionId(roundId, label)),
  );
  const nonceMs = performance.now() - nonceStarted;
  const nonces = ranked.length * labels.length;
  log(`Nonce phase: ${ranked.length} signers posted ${nonces} nonces`);

  // 3. The committee is the best-ranked signers who posted nonces. Everyone posted
  //    here, so it is the seats, and the standbys are not needed.
  const signers = ranked.slice(0, config.seats);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  log(`Committee fixed: the ${config.seats} best-ranked signers who posted, N-of-N MuSig2`);

  // 4. Only now can everyone derive the committee key, the address, and the transactions.
  const set = buildTransactionSet(committee, request, REQUEST_ID, params);
  const again = buildTransactionSet(
    buildCommittee([...signers].reverse().map((s) => s.publicKey)),
    JSON.parse(JSON.stringify(request)) as DepositRequest,
    REQUEST_ID,
    params,
  );
  if (!equalBytes(set.setHash, again.setHash)) throw new Error('Transaction set is not deterministic');
  log(`Deposit address ${set.depositAddress}, predicted deposit txid ${set.depositTxid}`);

  // 5. Signature phase: each committee member signs each message with the nonce it posted
  //    in step 2. Faults would be named here.
  const messages: CeremonyMessage[] = set.messages.map((msg, i) => ({ label: labels[i]!, msg }));
  const signStarted = performance.now();
  const records = runSignaturePhase(signers, committee, roundId, messages, board);
  const ceremonyMs = nonceMs + (performance.now() - signStarted);
  const partialSignatures = config.seats * messages.length;
  log(`Signature phase: ${partialSignatures} partial signatures, ${messages.length} messages signed (both phases ${ceremonyMs.toFixed(0)} ms)`);

  // 6. Negative check: all members but one try to sign a payout on their own.
  const minoritySigners = signers.slice(0, -1);
  const minority = buildCommittee(minoritySigners.map((s) => s.publicKey));
  const [minorityPayout] = runCeremony(minoritySigners, minority, 'minority-attempt', [messages[0]!]);
  if (schnorr.verify(minorityPayout!.signature, messages[0]!.msg, committee.outputKey)) {
    throw new Error('A signature from N-1 signers verified against the committee key');
  }

  // 7. Every ranked signer deletes its key once the ceremony is final (rule 9). That
  //    includes the standbys, whose unused nonces are wiped with their keys.
  for (const s of ranked) s.deleteKey();
  if (ranked.some((s) => s.hasKey)) throw new Error('A signer still holds its key');
  log('All signers deleted their keys');

  // 8. The depositor verifies everything independently, then sends the deposit (rules 7 and 8).
  const record: CommitteeRecord = {
    memberKeys: signers.map((s) => bytesToHex(s.publicKey)),
    depositAddress: set.depositAddress,
    setHash: bytesToHex(set.setHash),
    signatures: records.map((r) => bytesToHex(r.signature)),
  };
  await options.checkCommittee?.(record.memberKeys);
  const verified = depositor.verify(record, request, REQUEST_ID, params);
  const deposit = depositor.signDeposit(request, verified, params);
  const sentTxid = await rt.node.call<string>('sendrawtransaction', [bytesToHex(deposit.raw)]);
  if (sentTxid !== set.depositTxid) throw new Error(`Node reports deposit txid ${sentTxid}, expected ${set.depositTxid}`);
  await mine(rt);
  log(`Deposit confirmed with the predicted txid ${sentTxid}, with a ticket for each operator`);

  // 9. Operators claim: each spends its own ticket into a connector, with a coin of its own
  //    paying the fee. The last operator is the honest one; any others claim falsely.
  const signatures = records.map((r) => r.signature);
  const claimingOperator = operators - 1;
  for (let i = 0; i < operators; i++) {
    const secret = stubOperatorSecret(i);
    const wallet = p2tr(pubSchnorr(secret), undefined, network);
    const feeCoin = await fundAddress(rt, wallet.address!, 50_000n);
    await broadcastClaim(rt.node, verified, params, i, secret, { txid: feeCoin.txid, vout: feeCoin.vout, amountSats: 50_000n, script: wallet.script, secret });
  }
  await mine(rt);
  log(`${operators} operator(s) claimed: each claim spent a ticket into a connector`);

  // 10. The stub verifier cancels every claim but the honest one. A cancel destroys the
  //     connector, so that operator's payout can never be mined.
  const cancelledOperators: number[] = [];
  for (let i = 0; i < operators; i++) {
    if (i === claimingOperator) continue;
    const verifierSignature = signCancelAsVerifier(verified, i, verifierSecret);
    await broadcastCancel(rt.node, verified, params, i, operatorSignatures(signatures, i).cancel, verifierSignature);
    cancelledOperators.push(i);
  }
  if (cancelledOperators.length > 0) {
    await mine(rt);
    log(`The stub verifier cancelled the claim(s) of operator(s) ${cancelledOperators.join(', ')}`);
  }

  // 11. The waiting period runs out. A payout whose deposit signature came from N-1 signers is refused.
  await mine(rt, config.waitingBlocks);
  const honest = operatorSignatures(signatures, claimingOperator);
  const honestOp = verified.operators[claimingOperator]!;
  const leaf = verified.connector.payoutLeaf;
  const forged = withWitnesses(honestOp.payout.tx, [[minorityPayout!.signature], [honest.payout[1], leaf.script, leaf.controlBlock]]);
  const minorityRejectReason = await refusal(async () => {
    const child = anchorChild(
      { anchor: { txid: honestOp.payout.txid, vout: 1, amountSats: 0n }, vsize: vsizeOf(forged, honestOp.payout.tx.length) },
      [{ txid: honestOp.payout.txid, vout: 0, amountSats: params.depositUnitSats + params.ticketSats, script: config.operatorScripts[claimingOperator]!, secret: stubOperatorSecret(claimingOperator) }],
      config.operatorScripts[claimingOperator]!,
      2,
    );
    await submitPackage(rt.node, forged, child.raw);
  });
  log(`Payout signed by ${config.seats - 1} of ${config.seats}: refused (${minorityRejectReason})`);

  // 12. The honest operator's payout goes through. Its child pays the fee out of the payout itself.
  const payoutTxid = await broadcastPayout(rt.node, verified, params, claimingOperator, honest.payout, stubOperatorSecret(claimingOperator));
  await mine(rt);
  const payout = await rt.node.call<{ confirmations?: number; vout: { value: number; scriptPubKey: { hex: string } }[] }>('getrawtransaction', [payoutTxid, true]);
  if ((payout.confirmations ?? 0) < 1) throw new Error('The payout did not confirm');
  if (payout.vout[0]!.scriptPubKey.hex !== bytesToHex(config.operatorScripts[claimingOperator]!)) throw new Error('Payout went to the wrong script');
  const operatorReceivedSats = BigInt(Math.round(payout.vout[0]!.value * 1e8));
  if (operatorReceivedSats !== params.depositUnitSats + params.ticketSats) throw new Error('Payout amount is wrong');
  log(`Operator ${claimingOperator}'s payout confirmed: ${payoutTxid}, the operator received ${operatorReceivedSats} sats`);

  // 13. The other operators' payouts can no longer be mined: their connectors are gone, and the
  //     deposit is spent.
  const otherPayoutRejectReasons: string[] = [];
  for (const i of cancelledOperators) {
    const theirs = operatorSignatures(signatures, i);
    otherPayoutRejectReasons.push(
      await refusal(() =>
        rt.node.call('testmempoolaccept', [[bytesToHex(withWitnesses(verified.operators[i]!.payout.tx, [[theirs.payout[0]], [theirs.payout[1], leaf.script, leaf.controlBlock]]))]]).then((r) => {
          const [result] = r as { allowed: boolean; 'reject-reason'?: string }[];
          if (result?.allowed) return;
          throw new Error(result?.['reject-reason'] ?? 'rejected');
        }),
      ),
    );
  }
  if (otherPayoutRejectReasons.length > 0) {
    log(`The other ${otherPayoutRejectReasons.length} payout(s) are refused (${[...new Set(otherPayoutRejectReasons)].join(', ')})`);
  }

  return {
    seats: config.seats,
    standbys: config.standbys,
    operators,
    committeeOutputKey: bytesToHex(committee.outputKey),
    depositAddress: set.depositAddress,
    depositTxid: set.depositTxid,
    nonces,
    partialSignatures,
    claimingOperator,
    payoutTxid,
    operatorReceivedSats,
    minorityRejectReason,
    cancelledOperators,
    otherPayoutRejectReasons,
    ceremonyMs,
  };
}

/** The reason something was refused. Throws if it was not refused. */
async function refusal(attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('Bitcoin accepted what it should have refused');
}
