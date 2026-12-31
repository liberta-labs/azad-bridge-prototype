import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { p2tr, RawTx, SigHash, Transaction } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import type { FeeCoin } from '../../src/anchors.ts';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from '../../src/bytes.ts';
import { runCeremony } from '../../src/ceremony.ts';
import {
  BURN_SCRIPT,
  buildChallengeSet,
  cancelTx,
  circuitHashesOf,
  circuitHashesOfEntry,
  completedChallenge,
  depositCostSats,
  labelHashOf,
  readRevealedProof,
  signedClaim,
  signedProof,
  signedQuickPayout,
  signedSlowPayout,
  TICKET_WAIT_BLOCKS,
  ticketOutput,
  ticketSats,
  timeoutBlocks,
  timeoutTx,
  type ChallengeSetParams,
  type CircuitLocks,
  type FeeSource,
  type LabelHashKind,
} from '../../src/challengeSet.ts';
import { buildCommittee } from '../../src/committee.ts';
import { LOCAL_SELECTION, REGTEST } from '../../src/config.ts';
import { assignedPlaces, PLACE_BYTES, placesOf, requestPart, type OpenedBatch, type Stage2Roster } from '../../src/stage2Chain.ts';
import { firstOperatorDifficulty } from '../../src/stage2Contracts.ts';
import { ANCHOR_SCRIPT, type DepositRequest } from '../../src/txset.ts';
import { REQUEST_ID, makeSigners, operatorScript, operatorSecret, request, secretKey } from './fixtures.ts';

const hex = bytesToHex;
const signers = makeSigners(5);
const keys = signers.map((s) => s.publicKey);
const committee = buildCommittee(keys);
const OPERATORS = [0, 1, 2];
/** The bits of a proof with no public input of its own (SPEC.md section 8, settled). */
const PROOF_BITS = 2032;

const paramsFor = (labelHash: LabelHashKind): ChallengeSetParams => ({
  depositUnitSats: 1_000_000n,
  coinSats: 330n,
  operatorScripts: OPERATORS.map(operatorScript),
  operatorKeys: OPERATORS.map((i) => pubSchnorr(operatorSecret(i))),
  firstWaitBlocks: 288,
  secondWaitBlocks: 1008,
  proofDeadlineBlocks: 2016,
  challengeBurnSats: 15_000n,
  labelHash,
  network: REGTEST,
});
/** The hash the set under test uses for a label, and the other one a script can use. */
const KIND: LabelHashKind = 'sha256';
const OTHER_KIND: LabelHashKind = 'hash160';
const params = paramsFor(KIND);

// Stand-ins for a circuit: fixed labels, a fixed key to its tables, and a fixed secret.
const label = (operator: number, bit: number, value: 0 | 1): Uint8Array => sha256(utf8ToBytes(`azad-test/label/${operator}/${bit}/${value}`)).subarray(0, 16);
const tablesKey = (operator: number): Uint8Array => secretKey(`tables-key-${operator}`);
const circuitSecret = (operator: number): Uint8Array => secretKey(`circuit-secret-${operator}`);
const locksOf = (operator: number, kind: LabelHashKind, bits = PROOF_BITS): CircuitLocks => ({
  labelHashes: Array.from({ length: bits }, (_, bit) => [labelHashOf(kind, label(operator, bit, 0)), labelHashOf(kind, label(operator, bit, 1))]),
  keyHash: labelHashOf(kind, tablesKey(operator)),
  cancelHash: sha256(circuitSecret(operator)),
});
const allLocks = (kind: LabelHashKind): CircuitLocks[] => OPERATORS.map((i) => locksOf(i, kind));
/** A proof's bits, fixed for each operator, and the label each one reveals. */
const proofBit = (operator: number, bit: number): 0 | 1 => (sha256(utf8ToBytes(`azad-test/proof/${operator}/${bit}`))[0]! & 1) as 0 | 1;
const proofLabels = (operator: number): Uint8Array[] => Array.from({ length: PROOF_BITS }, (_, bit) => label(operator, bit, proofBit(operator, bit)));

const set = buildChallengeSet(committee, request(), REQUEST_ID, allLocks(KIND), params);

/** The committee's signatures for every message of a set, from a real MuSig2 round. */
function signAll(messages: Uint8Array[], round: string): Uint8Array[] {
  return runCeremony(makeSigners(5), committee, round, messages.map((msg, i) => ({ label: `m${i}`, msg }))).map((r) => r.signature);
}
const signatures = signAll(set.messages, 'challenge-set');

const challengerSecret = secretKey('challenger');
const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, REGTEST).script;
const feeSource = (feeSats: bigint): FeeSource => ({
  coin: { txid: 'bb'.repeat(32), vout: 0, amountSats: 50_000n, script: challengerScript, secret: challengerSecret } satisfies FeeCoin,
  changeScript: challengerScript,
  feeSats,
});

describe('challenge transaction set', () => {
  it('is identical when built independently from the same data', () => {
    const again = buildChallengeSet(buildCommittee([...keys].reverse()), JSON.parse(JSON.stringify(request())) as DepositRequest, REQUEST_ID, allLocks(KIND), params);
    expect(hex(again.depositTx)).toBe(hex(set.depositTx));
    expect(again.messages.map(hex)).toEqual(set.messages.map(hex));
    expect(hex(again.setHash)).toBe(hex(set.setHash));
  });

  it("builds the same transactions from the hashes a circuit's entry holds", () => {
    const hashes = OPERATORS.map((i) => circuitHashesOf(locksOf(i, KIND), params.operatorKeys[i]!, KIND));
    const fromHashes = buildChallengeSet(committee, request(), REQUEST_ID, hashes, params);
    expect(fromHashes.depositTxid).toBe(set.depositTxid);
    expect(fromHashes.messages.map(hex)).toEqual(set.messages.map(hex));
    expect(hex(fromHashes.setHash)).toBe(hex(set.setHash));
    // An entry's words 3 to 6 are those hashes.
    const entry = concatBytes(new Uint8Array(96), ...hashes[1]!.revealLeafHashes, hashes[1]!.cancelHash);
    const read = circuitHashesOfEntry(entry);
    expect(read.revealLeafHashes.map(hex)).toEqual(hashes[1]!.revealLeafHashes.map(hex));
    expect(hex(read.cancelHash)).toBe(hex(hashes[1]!.cancelHash));
    // Anyone can build a proof coin's timeout without its reveal script.
    expect(timeoutTx(fromHashes, params, 1, feeSource(400n)).txid).toBe(timeoutTx(set, params, 1, feeSource(400n)).txid);
  });

  it('gives the committee three messages for each operator, no two alike', () => {
    expect(set.messages).toHaveLength(3 * OPERATORS.length);
    expect(new Set(set.messages.map(hex)).size).toBe(set.messages.length);
    for (const op of set.operators) {
      const mine = set.messages.slice(3 * op.operatorIndex, 3 * op.operatorIndex + 3).map(hex);
      expect(mine).toEqual([hex(op.quickPayout.sighashes[0]), hex(op.challenge.sighash), hex(op.slowPayout.sighashes[0])]);
    }
  });

  it('pays each operator a ticket that holds the claim connector and the proof coins, behind a wait of a block', () => {
    const deposit = RawTx.decode(set.depositTx);
    expect(ticketSats(params)).toBe(1_320n);
    expect(depositCostSats(params)).toBe(1_003_960n);
    for (const op of set.operators) {
      expect(deposit.outputs[op.ticketVout]!.amount).toBe(1_320n);
      const ticket = ticketOutput(params.operatorKeys[op.operatorIndex]!);
      expect(hex(deposit.outputs[op.ticketVout]!.script)).toBe(hex(ticket.script));
      // One path: a wait of a block, then the operator's key. Payouts go to the operator's own script.
      expect(ticket.leaves).toHaveLength(1);
      expect(hex(ticket.script)).not.toBe(hex(params.operatorScripts[op.operatorIndex]!));
      const claim = RawTx.decode(op.claim.tx);
      expect(claim.version).toBe(3);
      expect(claim.inputs[0]!.sequence).toBe(TICKET_WAIT_BLOCKS);
      expect(claim.outputs.map((o) => o.amount)).toEqual([330n, 330n, 330n, 330n, 0n]);
      expect(claim.outputs.map((o) => hex(o.script))).toEqual([op.claimConnector.script, ...op.proofCoins.map((c) => c.script), ANCHOR_SCRIPT].map(hex));
    }
  });

  it('writes each waiting period into the payout that has to wait it out', () => {
    for (const op of set.operators) {
      const quick = RawTx.decode(op.quickPayout.tx);
      expect(quick.inputs.map((i) => i.sequence)).toEqual([0xffffffff, 288]);
      expect(hex(quick.inputs[1]!.txid)).toBe(op.claim.txid);
      expect(quick.outputs[0]!.amount).toBe(1_000_330n);
      const slow = RawTx.decode(op.slowPayout.tx);
      expect(slow.inputs.map((i) => i.sequence)).toEqual([0xffffffff, 1008]);
      expect(hex(slow.inputs[1]!.txid)).toBe(op.proof.txid);
      expect(slow.outputs[0]!.amount).toBe(1_000_990n);
    }
    expect(timeoutBlocks(params)).toBe(2304);
  });

  it('gives each operator its own outputs and transactions', () => {
    const all = set.operators.flatMap((o) => [o.claim.txid, o.quickPayout.txid, o.challenge.txid, o.proof.txid, o.slowPayout.txid]);
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(set.operators.map((o) => hex(o.claimConnector.script))).size).toBe(OPERATORS.length);
  });

  it("builds a claim the operator signs alone, through its ticket's one path", () => {
    const claim = signedClaim(set, params, 1, operatorSecret(1));
    expect(claim.txid).toBe(set.operators[1]!.claim.txid);
    const ticket = ticketOutput(params.operatorKeys[1]!);
    const [signature, script, controlBlock] = RawTx.decode(claim.raw).witnesses![0]!;
    expect(hex(script!)).toBe(hex(ticket.leaves[0]!.script));
    expect(hex(controlBlock!)).toBe(hex(ticket.leaves[0]!.controlBlock));
    const tx = Transaction.fromRaw(set.operators[1]!.claim.tx, { allowUnknownOutputs: true });
    const sighash = tx.preimageWitnessV1(0, [ticket.script], SigHash.DEFAULT, [ticketSats(params)], -1, script!);
    expect(schnorr.verify(signature!, sighash, params.operatorKeys[1]!)).toBe(true);
  });

  it('builds both payouts from one committee signature and one of the operator', () => {
    const op = set.operators[1]!;
    for (const [payout, signature, connector, unsigned] of [
      [signedQuickPayout(set, 1, signatures[3]!, operatorSecret(1)), signatures[3]!, op.claimConnector, op.quickPayout],
      [signedSlowPayout(set, 1, signatures[5]!, operatorSecret(1)), signatures[5]!, op.proofConnector, op.slowPayout],
    ] as const) {
      const witnesses = RawTx.decode(payout.raw).witnesses!;
      expect(witnesses[0]!.map(hex)).toEqual([hex(signature)]);
      expect(witnesses[1]!.slice(1).map(hex)).toEqual([hex(connector.leaves[0]!.script), hex(connector.leaves[0]!.controlBlock)]);
      expect(schnorr.verify(witnesses[1]![0]!, unsigned.sighashes[1], params.operatorKeys[1]!)).toBe(true);
      expect(payout.txid).toBe(unsigned.txid);
    }
  });

  it('refuses a payout whose committee signature is for another message', () => {
    expect(() => signedQuickPayout(set, 1, signatures[5]!, operatorSecret(1))).toThrow(/does not verify/);
    expect(() => signedSlowPayout(set, 1, signatures[3]!, operatorSecret(1))).toThrow(/does not verify/);
  });

  it('lets a challenger add its coin, its change and a payee without touching what the committee signed', () => {
    const payee = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
    const op = set.operators[2]!;
    const challenge = completedChallenge(set, params, 2, signatures[7]!, feeSource(500n), payee);
    const tx = RawTx.decode(challenge.raw);
    expect(tx.version).toBe(3);
    expect(hex(tx.inputs[0]!.txid)).toBe(op.claim.txid);
    expect(tx.inputs[0]!.index).toBe(0);
    expect(hex(tx.outputs[0]!.script)).toBe(hex(BURN_SCRIPT));
    expect(tx.outputs[0]!.amount).toBe(15_000n);
    expect(hex(tx.outputs[1]!.script)).toBe(`6a14${hex(payee)}`);
    expect(tx.outputs[2]!.amount).toBe(330n + 50_000n - 15_000n - 500n);
    // The signature carries its type, and the message it signs is the same in the finished transaction.
    const [signature, script, controlBlock] = tx.witnesses![0]!;
    expect(hex(signature!)).toBe(`${hex(signatures[7]!)}83`);
    expect([script!, controlBlock!].map(hex)).toEqual([op.claimConnector.leaves[1]!.script, op.claimConnector.leaves[1]!.controlBlock].map(hex));
    const finished = Transaction.fromRaw(challenge.raw, { allowUnknownOutputs: true, allowUnknownInputs: true });
    const message = finished.preimageWitnessV1(0, [op.claimConnector.script, challengerScript], SigHash.SINGLE_ANYONECANPAY, [330n, 50_000n], -1, script!);
    expect(hex(message)).toBe(hex(op.challenge.sighash));
    expect(challenge.vsize).toBeGreaterThan(180);
    expect(challenge.vsize).toBeLessThan(280);
  });

  it('refuses a challenge whose committee signature is for another message', () => {
    expect(() => completedChallenge(set, params, 2, signatures[6]!, feeSource(500n))).toThrow(/does not verify/);
  });

  it('reveals one label for each bit of the proof, and the key, over three inputs', () => {
    const op = set.operators[0]!;
    const proof = signedProof(set, 0, operatorSecret(0), proofLabels(0), tablesKey(0));
    const tx = RawTx.decode(proof.raw);
    expect(tx.version).toBe(2);
    expect(proof.txid).toBe(op.proof.txid);
    expect(op.proofBitRanges).toEqual([[0, 678], [678, 1355], [1355, 2032]]);
    const locks = locksOf(0, KIND);
    tx.witnesses!.forEach((items, coin) => {
      const [from, to] = op.proofBitRanges[coin]!;
      const revealed = items.slice(1, items.length - 2);
      expect(items.length - 2).toBeLessThanOrEqual(1000);
      expect(schnorr.verify(items[0]!, op.proof.sighashes[coin]!, params.operatorKeys[0]!)).toBe(true);
      expect(hex(items[items.length - 2]!)).toBe(hex(op.proofCoins[coin]!.leaves[0]!.script));
      // The script reads the last item first: the key on the first coin, then the bits in order.
      const inScriptOrder = [...revealed].reverse();
      if (coin === 0) expect(hex(labelHashOf(KIND, inScriptOrder.shift()!))).toBe(hex(locks.keyHash));
      expect(inScriptOrder).toHaveLength(to - from);
      inScriptOrder.forEach((item, i) => {
        expect(hex(labelHashOf(KIND, item))).toBe(hex(locks.labelHashes[from + i]![proofBit(0, from + i)]));
      });
    });
  });

  it('measures the proof transaction for each label hash', () => {
    const sizes = (['hash160', 'sha256'] as const).map((kind) => {
      const p = paramsFor(kind);
      const s = buildChallengeSet(committee, request(), REQUEST_ID, allLocks(kind), p);
      return signedProof(s, 0, operatorSecret(0), proofLabels(0), tablesKey(0)).vsize;
    });
    // A version 3 transaction may be at most 10,000 vbytes, which is why the proof is version 2.
    expect(sizes[0]).toBeGreaterThan(10_000);
    expect(sizes[0]).toBeGreaterThan(30_000);
    expect(sizes[0]).toBeLessThan(36_000);
    expect(sizes[1]).toBeGreaterThan(42_000);
    expect(sizes[1]).toBeLessThan(48_000);
    // The largest transaction nodes relay is 100,000 vbytes.
    expect(sizes[1]).toBeLessThan(100_000);
  });

  it("reads the key and each bit's label and value back from a proof transaction, as a challenger does", () => {
    const { tablesKey: key, revealed } = readRevealedProof(signedProof(set, 0, operatorSecret(0), proofLabels(0), tablesKey(0)).raw);
    expect(hex(key)).toBe(hex(tablesKey(0)));
    expect(revealed.labels.map(hex)).toEqual(proofLabels(0).map(hex));
    expect(revealed.bits).toEqual(Array.from({ length: PROOF_BITS }, (_, bit) => proofBit(0, bit) === 1));
  });

  it('refuses to read a proof transaction with a label that matches neither hash of its bit', () => {
    const labels = proofLabels(0);
    labels[5] = label(1, 5, 0);
    expect(() => readRevealedProof(signedProof(set, 0, operatorSecret(0), labels, tablesKey(0)).raw)).toThrow("Proof coin 0's label 5 matches neither hash of its bit");
  });

  it('builds a cancel that needs the secret and no signature for the connector', () => {
    const op = set.operators[1]!;
    const cancel = RawTx.decode(cancelTx(set, params, 1, circuitSecret(1), feeSource(400n)).raw);
    expect(hex(cancel.inputs[0]!.txid)).toBe(op.proof.txid);
    const [secret, script, controlBlock] = cancel.witnesses![0]!;
    expect(equalBytes(sha256(secret!), locksOf(1, KIND).cancelHash)).toBe(true);
    expect([script!, controlBlock!].map(hex)).toEqual([op.proofConnector.leaves[1]!.script, op.proofConnector.leaves[1]!.controlBlock].map(hex));
    expect(cancel.outputs[0]!.amount).toBe(990n + 50_000n - 400n);
  });

  it('builds a timeout that waits for the deadline and needs no signature for the coin', () => {
    const op = set.operators[1]!;
    const timeout = RawTx.decode(timeoutTx(set, params, 1, feeSource(400n)).raw);
    expect(hex(timeout.inputs[0]!.txid)).toBe(op.claim.txid);
    expect(timeout.inputs[0]!.index).toBe(1);
    expect(timeout.inputs[0]!.sequence).toBe(2304);
    expect(timeout.witnesses![0]!.map(hex)).toEqual([op.proofCoins[0]!.leaves[1]!.script, op.proofCoins[0]!.leaves[1]!.controlBlock].map(hex));
  });

  it('refuses locks that do not fit the set', () => {
    const build = (locks: CircuitLocks[], p = params) => buildChallengeSet(committee, request(), REQUEST_ID, locks, p);
    expect(() => build(allLocks(KIND).slice(0, 2))).toThrow(/needs one circuit/);
    expect(() => build(allLocks(OTHER_KIND))).toThrow(/32 bytes/);
    const same = allLocks(KIND);
    same[1]!.labelHashes[5] = [same[1]!.labelHashes[5]![0], same[1]!.labelHashes[5]![0]];
    expect(() => build(same)).toThrow(/Bit 5 has one hash/);
    expect(() => build(OPERATORS.map((i) => locksOf(i, KIND, 3000)))).toThrow(/does not fit/);
    expect(() => build(allLocks(KIND), { ...params, firstWaitBlocks: 65_000 })).toThrow(/waitingBlocks/);
  });
});

// The reveal scripts the Rust program in rust/circuit builds for the same hashes, which its own
// tests check against these vectors too, so the two builders cannot drift apart.
describe('reveal scripts', () => {
  const vectors = JSON.parse(readFileSync(new URL('../vectors/reveal-scripts.json', import.meta.url), 'utf8'));
  const tag = utf8ToBytes(vectors.labelHashTag);
  const labelHashes = Array.from({ length: vectors.bits }, (_, bit) =>
    ([0, 1] as const).map((value) => sha256(concatBytes(tag, Uint8Array.of(bit >> 8, bit & 0xff, value)))),
  ) as [Uint8Array, Uint8Array][];
  const vectorLocks: CircuitLocks = { labelHashes, keyHash: hexToBytes(vectors.keyHash), cancelHash: sha256(utf8ToBytes('azad-test/cancel')) };

  it('are the ones of the shared vectors', () => {
    const operatorKeys = [hexToBytes(vectors.operatorKey), ...params.operatorKeys.slice(1)];
    const vectorSet = buildChallengeSet(committee, request(), REQUEST_ID, [vectorLocks, ...allLocks(KIND).slice(1)], { ...params, operatorKeys });
    const scripts = vectorSet.operators[0]!.proofCoins.map((coin) => coin.leaves[0]!.script);
    const leafHash = (script: Uint8Array) =>
      schnorr.utils.taggedHash('TapLeaf', concatBytes(Uint8Array.of(0xc0, 0xfd, script.length & 0xff, script.length >> 8), script));
    expect(scripts.map((script) => script.length)).toEqual(vectors.scriptBytes);
    expect(scripts.map((script) => hex(leafHash(script)))).toEqual(vectors.leafHashes);
  });
});

describe("a batch's assignment", () => {
  // Two requests of two operators each. A place is the operator's register position in four bytes,
  // its circuit's commit in its stock in three and the circuit's place among the commit's kept
  // copies in two, as ChallengeSet packs it.
  const place = (operator: number, commit: number, copy: number): Uint8Array => {
    const bytes = new Uint8Array(PLACE_BYTES);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, operator);
    view.setUint8(4, commit >> 16);
    view.setUint16(5, commit & 0xffff);
    view.setUint16(7, copy);
    return bytes;
  };
  const places = [
    [place(0, 1, 2), place(70_000, 80_000, 0)],
    [place(2 ** 32 - 1, 2 ** 24 - 1, 65_535), place(5, 0, 1)],
  ];
  const batch: OpenedBatch = { epoch: 3n, first: 10n, count: 2, root: `0x${'00'.repeat(32)}`, assignment: concatBytes(...places.flat()) };

  it('reads each place of a request', () => {
    expect(assignedPlaces(batch, 0, 2)).toEqual([
      { operator: 0, commit: 1, copy: 2 },
      { operator: 70_000, commit: 80_000, copy: 0 },
    ]);
    expect(assignedPlaces(batch, 1, 2)).toEqual([
      { operator: 2 ** 32 - 1, commit: 2 ** 24 - 1, copy: 65_535 },
      { operator: 5, commit: 0, copy: 1 },
    ]);
  });

  it("finds each place's commit and position in its operator's stock", async () => {
    // Every commit of an operator here has the number of its place and one, and keeps three copies.
    const roster: Stage2Roster = {
      operatorsPerRequest: 2,
      operator: () => Promise.reject(new Error('not asked for')),
      commit: async (operator, index) => ({ number: BigInt(index + 1), kept: [operator + 4, operator + 7, operator + 11] }),
    };
    expect(await placesOf(roster, batch, 0)).toEqual([
      { operator: 0, commit: 1, copy: 2, number: 2n, position: 11 },
      { operator: 70_000, commit: 80_000, copy: 0, number: 80_001n, position: 70_004 },
    ]);
    // The last request's first place names a copy its commit does not keep.
    await expect(placesOf(roster, batch, 1)).rejects.toThrow(/keeps no copy at place 65535/);
  });

  it("cuts a request's part out of the assignment", () => {
    expect(equalBytes(requestPart(batch, 1, 2), concatBytes(...places[1]!))).toBe(true);
  });
});

describe("the operator list's first difficulty", () => {
  // A ranking of 7 places, which the operators' list asks the same work of.
  const config = { selection: { ...LOCAL_SELECTION, rankedPlaces: 7 } };
  const signers = LOCAL_SELECTION.initialDifficulty;

  it('asks of its places the work the ranking takes', () => {
    expect(firstOperatorDifficulty(config, 10)).toBe((signers * 7n) / 10n);
  });

  it("is half the signers' difficulty for a list no longer than the ranking", () => {
    expect(firstOperatorDifficulty(config, 3)).toBe(signers / 2n);
    expect(firstOperatorDifficulty(config, 7)).toBe(signers / 2n);
    expect(firstOperatorDifficulty(config, 8)).toBe((signers * 7n) / 8n);
  });

  it('is at least one', () => {
    expect(firstOperatorDifficulty({ selection: { ...config.selection, initialDifficulty: 1n } }, 100)).toBe(1n);
  });
});
