// Deterministic Bitcoin transaction set for a withdrawal that can be challenged (SPEC.md
// section 8, settled, and section 12, stage 2).
//
// One set per operator, for one deposit:
// - the deposit transaction pays each operator a ticket beside the deposit itself. The ticket is
//   locked to the operator's key behind a wait of one block, so nothing can spend it while the
//   deposit is unconfirmed: the depositor's change is the only output of an unconfirmed deposit
//   anyone can build on, and the depositor can always replace a stuck deposit with a spend of its
//   own coins without outpaying a child someone else attached;
// - the claim spends the ticket into a claim connector and three proof coins. It carries no proof;
// - the quick payout spends the deposit and the claim connector, once the connector has waited
//   out the first waiting period;
// - the challenge spends the claim connector, so the quick payout can never be mined. It burns a
//   fixed sum, which the challenger pays with coins of its own;
// - the proof transaction spends the three proof coins. It reveals one label for each bit of the
//   operator's proof, and the key to the circuit's tables, each as the preimage of a hash in a
//   coin's script, and it makes the proof connector;
// - the slow payout spends the deposit and the proof connector, once that connector has waited
//   out the second waiting period;
// - the cancel spends the proof connector with the secret the circuit gives up on an invalid
//   proof, so the slow payout can never be mined;
// - the timeout spends a proof coin once the deadline for the proof has passed, so the proof
//   transaction can never be mined.
// A claim never touches the deposit, so a claim that fails leaves it for another operator.
//
// The committee signs three messages for each operator: the deposit input of each payout, and
// the challenge. A payout's signature on the deposit covers the whole transaction, including
// which connector it spends and that connector's sequence number, so a connector's payout path
// needs only the operator's key. The cancel and the timeout need no signature at all.
//
// The hashes in the scripts are a circuit's locks. This module takes them as given.
import { RawTx, Script, SigHash, Transaction, TAPROOT_UNSPENDABLE_KEY } from '@scure/btc-signer';
import { taprootTweakPubkey, type BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { built, type Built, type FeeCoin } from './anchors.ts';
import type { Revealed } from './circuitProgram.ts';
import { compareBytes, concatBytes, equalBytes } from './bytes.ts';
import { assertOperatorScripts, assertTestnet, assertWaitingBlocks, TAPROOT_DUST_SATS } from './config.ts';
import { depositOutput, type Committee } from './committee.ts';
import { ANCHOR_SCRIPT, DEPOSIT_VOUT, hashTransactionSet, makeDepositTx, signKeyPath, type DepositRequest } from './txset.ts';

/** The hash a script uses for a label and for the tables' key. */
export type LabelHashKind = 'hash160' | 'sha256';

/** The hashes one circuit puts into an operator's scripts. */
export type CircuitLocks = {
  /** For each bit of the proof, the hash of its label for 0 and the hash of its label for 1. */
  labelHashes: [Uint8Array, Uint8Array][];
  /** The hash of the key that decrypts the circuit's tables, by the same hash as the labels. */
  keyHash: Uint8Array;
  /** SHA-256 of the secret the circuit gives up on an invalid proof. */
  cancelHash: Uint8Array;
};

/**
 * What the transactions need of a circuit whose locks are not at hand: the leaf hash of each
 * reveal script and the hash the cancel locks on. A circuit's entry on L1 holds both
 * (`circuitHashesOfEntry`), so a signer or a depositor builds the transactions from it alone. The
 * proof coins' reveal paths are then known by their hashes only: the operator, which holds the
 * circuit, is the one that spends them, and anyone can still build their timeout.
 */
export type CircuitHashes = {
  /** The Taproot leaf hash of each proof coin's reveal script, in coin order. */
  revealLeafHashes: Uint8Array[];
  /** SHA-256 of the secret the circuit gives up on an invalid proof. */
  cancelHash: Uint8Array;
};

/** A circuit's entry on L1: seven hashes of 32 bytes (SPEC.md section 8, settled). */
export const ENTRY_BYTES = 224;

/**
 * The hashes the transactions need, from a circuit's entry: words 3 to 5 are the reveal scripts'
 * leaf hashes, and word 6 is the hash the cancel locks on.
 */
export function circuitHashesOfEntry(entry: Uint8Array): CircuitHashes {
  if (entry.length !== ENTRY_BYTES) throw new Error(`An entry is ${ENTRY_BYTES} bytes, not ${entry.length}`);
  const word = (i: number): Uint8Array => entry.slice(32 * i, 32 * (i + 1));
  return { revealLeafHashes: [word(3), word(4), word(5)], cancelHash: word(6) };
}

/** The hashes an entry holds of a circuit whose locks are at hand, as the operator's reveal scripts make them. */
export function circuitHashesOf(locks: CircuitLocks, operatorKey: Uint8Array, kind: LabelHashKind): CircuitHashes {
  assertLocks(locks, kind);
  return {
    revealLeafHashes: splitBits(locks.labelHashes.length).map(([from, to], coin) =>
      leafHash(revealScript(locks, from, to, coin === 0, operatorKey, kind)),
    ),
    cancelHash: locks.cancelHash,
  };
}

export type ChallengeSetParams = {
  depositUnitSats: bigint;
  /** The value of the claim connector and of each proof coin. A ticket holds four of them. */
  coinSats: bigint;
  /** The operators' output scripts, in their order. Each operator's payouts go to its script. */
  operatorScripts: Uint8Array[];
  /**
   * The operators' x-only keys, in the same order. An operator signs its script paths with this
   * key, and its ticket goes to `ticketOutput` of it.
   */
  operatorKeys: Uint8Array[];
  /** How many blocks the claim connector waits before the quick payout may spend it. */
  firstWaitBlocks: number;
  /** How many blocks the proof connector waits before the slow payout may spend it. */
  secondWaitBlocks: number;
  /** How many blocks an operator has for its proof once the first waiting period is over. */
  proofDeadlineBlocks: number;
  /** What a challenge burns, on top of its fee. */
  challengeBurnSats: bigint;
  labelHash: LabelHashKind;
  network: BTC_NETWORK;
};

/** The committee signs three messages per operator: each payout's deposit input, and the challenge. */
export const SIGNATURES_PER_OPERATOR = 3;
/** The proof transaction spends this many coins, because one input may put at most 1,000 items on the stack. */
export const PROOF_COINS = 3;
/** A ticket pays for the claim connector and the proof coins. */
export const COINS_PER_TICKET = 1 + PROOF_COINS;
/** How many blocks a ticket waits after the deposit confirms before its claim may spend it. */
export const TICKET_WAIT_BLOCKS = 1;
/** The most items a script may have on its stack (BIP-342). */
const MAX_STACK_ITEMS = 1000;
/** What one bit's check leaves on the stack at its fullest, above the items still to be checked. */
const BIT_CHECK_HEADROOM = 3;

/** The output of a challenge that burns its fixed sum: OP_RETURN alone, which nobody can spend. */
export const BURN_SCRIPT = Uint8Array.of(0x6a);
/** The outputs of a claim: the claim connector, the proof coins in order, then the anchor. */
export const CLAIM_CONNECTOR_VOUT = 0;
export const FIRST_PROOF_COIN_VOUT = 1;
export const CLAIM_ANCHOR_VOUT = FIRST_PROOF_COIN_VOUT + PROOF_COINS;
/** The outputs of the proof transaction and of a payout: the proof connector or the operator's output, then the anchor. */
export const PROOF_CONNECTOR_VOUT = 0;
export const ANCHOR_VOUT = 1;
/** The deposit transaction pays the deposit, then the data output, then the tickets in operator order. */
export const FIRST_TICKET_VOUT = 2;

const VERSION_2 = 2;
/** Version 3 transactions (BIP-431), which nodes relay together with a child that pays their fee. */
const VERSION_TRUC = 3;
/** Final sequence: no relative timelock. */
const SEQUENCE_FINAL = 0xffffffff;
const LEAF_VERSION = 0xc0;
/** A challenge is signed for its own input and the output beside it, and for nothing else. */
const CHALLENGE_SIGHASH = SigHash.SINGLE_ANYONECANPAY;

/** A script path of an output: its script, and the control block that proves it is in the tree. */
export type Leaf = { script: Uint8Array; controlBlock: Uint8Array };

/**
 * A Taproot output with no key path, and its script paths in the order they were given. `tweak` is
 * the Taproot tweak of its internal key, which a contract asks for times the generator
 * (`outputHint`), since it cannot work out the output key more cheaply.
 */
export type ScriptOutput = { script: Uint8Array; outputKey: Uint8Array; leaves: Leaf[]; tweak: bigint };

export type Unsigned = { tx: Uint8Array; txid: string };

/** One operator's transactions and outputs. Each transaction is unsigned, without witnesses. */
export type OperatorChallengeSet = {
  operatorIndex: number;
  /** The output of the deposit transaction that holds this operator's ticket. */
  ticketVout: number;
  /** Paths: the quick payout's, then the challenge's. */
  claimConnector: ScriptOutput;
  /** For each proof coin, its paths: the reveal, then the timeout. */
  proofCoins: ScriptOutput[];
  /** Which bits of the proof each coin's reveal checks: the first, and one past the last. */
  proofBitRanges: [number, number][];
  /** Paths: the slow payout's, then the cancel's. */
  proofConnector: ScriptOutput;
  claim: Unsigned;
  /** `sighashes` are the deposit input's, which the committee signs, and the connector input's, which the operator signs. */
  quickPayout: Unsigned & { sighashes: [Uint8Array, Uint8Array] };
  /** The challenge as the committee signs it: the claim connector in, the burn out. A challenger adds to it. */
  challenge: Unsigned & { sighash: Uint8Array };
  /** `sighashes` are one for each proof coin, which the operator signs. */
  proof: Unsigned & { sighashes: Uint8Array[] };
  slowPayout: Unsigned & { sighashes: [Uint8Array, Uint8Array] };
};

export type ChallengeSet = {
  /** The ID of the request the set was built for, which its deposit transaction carries. */
  requestId: bigint;
  depositAddress: string;
  depositScript: Uint8Array;
  /** Unsigned deposit transaction (no witnesses). Its txid is final because all inputs are SegWit. */
  depositTx: Uint8Array;
  depositTxid: string;
  /** One set per operator, in operator order. */
  operators: OperatorChallengeSet[];
  /**
   * The messages the committee signs, three per operator in operator order: the quick payout's
   * deposit input, the challenge, and the slow payout's deposit input.
   */
  messages: Uint8Array[];
  /** Hash over every transaction of the set. */
  setHash: Uint8Array;
};

/**
 * The transactions of one request. `locks` holds one circuit for each operator, in operator
 * order: its locks, which the operator itself has, or the hashes of them its entry holds, which
 * is all a signer or a depositor has. `requestId` is the request's ID in the ceremony contract's
 * queue: the deposit transaction carries it, so no two requests share a transaction or a message.
 */
export function buildChallengeSet(
  committee: Committee,
  request: DepositRequest,
  requestId: bigint,
  locks: (CircuitLocks | CircuitHashes)[],
  params: ChallengeSetParams,
): ChallengeSet {
  assertParams(params);
  if (locks.length !== params.operatorScripts.length) throw new Error('Each operator needs one circuit');
  const deposit = depositOutput(committee, params.network);
  const depositTx = makeDepositTx(request, requestId, deposit.script, depositParams(params));
  const depositTxid = depositTx.id;

  const operators = params.operatorScripts.map((operatorScript, operatorIndex): OperatorChallengeSet => {
    const operatorKey = params.operatorKeys[operatorIndex]!;
    const circuit = locks[operatorIndex]!;
    const ticketVout = FIRST_TICKET_VOUT + operatorIndex;

    const claimConnector = scriptOutput([waitScript(params.firstWaitBlocks, operatorKey), Script.encode([committee.outputKey, 'CHECKSIG'])]);
    const timeout = Script.encode([timeoutBlocks(params), 'CHECKSEQUENCEVERIFY']);
    let proofBitRanges: [number, number][] = [];
    let proofCoins: ScriptOutput[];
    if ('labelHashes' in circuit) {
      assertLocks(circuit, params.labelHash);
      proofBitRanges = splitBits(circuit.labelHashes.length);
      proofCoins = proofBitRanges.map(([from, to], coin) =>
        scriptOutput([revealScript(circuit, from, to, coin === 0, operatorKey, params.labelHash), timeout]),
      );
    } else {
      assertHashes(circuit);
      proofCoins = circuit.revealLeafHashes.map((hash) => outputWithHiddenLeaf(hash, timeout));
    }
    const proofConnector = scriptOutput([waitScript(params.secondWaitBlocks, operatorKey), Script.encode(['SHA256', circuit.cancelHash, 'EQUAL'])]);
    const proofConnectorSats = params.coinSats * BigInt(PROOF_COINS);

    const claim = makeClaimTx(depositTxid, ticketVout, ticketOutput(operatorKey), claimConnector, proofCoins, params);
    const quickPayout = makePayoutTx(depositTxid, deposit.script, claim.id, CLAIM_CONNECTOR_VOUT, claimConnector, params.coinSats, params.firstWaitBlocks, operatorScript, params);
    const challenge = makeChallengeTx(claim.id, claimConnector, params);
    const proof = makeProofTx(claim.id, proofCoins, proofConnector, params);
    const slowPayout = makePayoutTx(depositTxid, deposit.script, proof.id, PROOF_CONNECTOR_VOUT, proofConnector, proofConnectorSats, params.secondWaitBlocks, operatorScript, params);

    const coinScripts = proofCoins.map((c) => c.script);
    const coinAmounts = proofCoins.map(() => params.coinSats);
    return {
      operatorIndex,
      ticketVout,
      claimConnector,
      proofCoins,
      proofBitRanges,
      proofConnector,
      claim: { tx: claim.unsignedTx, txid: claim.id },
      quickPayout: { tx: quickPayout.unsignedTx, txid: quickPayout.id, sighashes: payoutSighashes(quickPayout, deposit.script, claimConnector, params.depositUnitSats, params.coinSats) },
      challenge: {
        tx: challenge.unsignedTx,
        txid: challenge.id,
        sighash: challenge.preimageWitnessV1(0, [claimConnector.script], CHALLENGE_SIGHASH, [params.coinSats], -1, claimConnector.leaves[1]!.script),
      },
      proof: {
        tx: proof.unsignedTx,
        txid: proof.id,
        sighashes: proofCoins.map((coin, i) => proof.preimageWitnessV1(i, coinScripts, SigHash.DEFAULT, coinAmounts, -1, coin.leaves[0]!.script)),
      },
      slowPayout: { tx: slowPayout.unsignedTx, txid: slowPayout.id, sighashes: payoutSighashes(slowPayout, deposit.script, proofConnector, params.depositUnitSats, proofConnectorSats) },
    };
  });

  const depositBytes = depositTx.unsignedTx;
  return {
    requestId,
    depositAddress: deposit.address,
    depositScript: deposit.script,
    depositTx: depositBytes,
    depositTxid,
    operators,
    messages: operators.flatMap((o) => [o.quickPayout.sighashes[0], o.challenge.sighash, o.slowPayout.sighashes[0]]),
    setHash: hashTransactionSet(depositBytes, operators.flatMap((o) => [o.claim.tx, o.quickPayout.tx, o.challenge.tx, o.proof.tx, o.slowPayout.tx])),
  };
}

/** What a ticket holds: the claim connector and the proof coins. */
export function ticketSats(params: Pick<ChallengeSetParams, 'coinSats'>): bigint {
  return params.coinSats * BigInt(COINS_PER_TICKET);
}

/**
 * An operator's ticket output: a wait of one block, then the operator's key, with no key path.
 * The claim spends it by that path, so it waits for the deposit to confirm.
 */
export function ticketOutput(operatorKey: Uint8Array): ScriptOutput {
  return scriptOutput([waitScript(TICKET_WAIT_BLOCKS, operatorKey)]);
}

/** What `makeDepositTx` needs to build a deposit of this set: each ticket goes to its operator's ticket output. */
export function depositParams(params: Pick<ChallengeSetParams, 'depositUnitSats' | 'coinSats' | 'operatorKeys'>): {
  depositUnitSats: bigint;
  ticketSats: bigint;
  operatorScripts: Uint8Array[];
} {
  return {
    depositUnitSats: params.depositUnitSats,
    ticketSats: ticketSats(params),
    operatorScripts: params.operatorKeys.map((key) => ticketOutput(key).script),
  };
}

/** What a deposit costs its depositor besides the fee: the deposit unit and every operator's ticket. */
export function depositCostSats(params: Pick<ChallengeSetParams, 'depositUnitSats' | 'coinSats' | 'operatorScripts'>): bigint {
  return params.depositUnitSats + ticketSats(params) * BigInt(params.operatorScripts.length);
}

/**
 * How long after its claim confirms an operator may still post its proof: the first waiting
 * period, and then the deadline. A proof coin's timeout path opens when it has passed.
 */
export function timeoutBlocks(params: Pick<ChallengeSetParams, 'firstWaitBlocks' | 'proofDeadlineBlocks'>): number {
  return params.firstWaitBlocks + params.proofDeadlineBlocks;
}

/** The hash a script of this kind computes. */
export function labelHashOf(kind: LabelHashKind, preimage: Uint8Array): Uint8Array {
  const once = sha256(preimage);
  return kind === 'sha256' ? once : ripemd160(once);
}

/**
 * A Taproot output with no key path and one or two script paths. Its internal key is the
 * standard key nobody holds, so the output can be spent by its scripts alone.
 */
export function scriptOutput(scripts: Uint8Array[]): ScriptOutput {
  if (scripts.length !== 1 && scripts.length !== 2) throw new Error('A script output has one or two paths');
  return outputOfLeaves(scripts.map(leafHash), scripts);
}

/**
 * A Taproot output with two script paths, the first known only by its leaf hash. Its leaf has an
 * empty script: the control block is still right, so the second path can be spent.
 */
export function outputWithHiddenLeaf(hiddenLeafHash: Uint8Array, script: Uint8Array): ScriptOutput {
  return outputOfLeaves([hiddenLeafHash, leafHash(script)], [new Uint8Array(0), script]);
}

function outputOfLeaves(hashes: Uint8Array[], scripts: Uint8Array[]): ScriptOutput {
  const root = hashes.length === 1 ? hashes[0]! : branchHash(hashes[0]!, hashes[1]!);
  const [outputKey, parity] = taprootTweakPubkey(TAPROOT_UNSPENDABLE_KEY, root);
  const head = Uint8Array.of(LEAF_VERSION | parity);
  const leaves = scripts.map((script, i): Leaf => ({
    script,
    controlBlock: concatBytes(head, TAPROOT_UNSPENDABLE_KEY, ...(hashes.length === 2 ? [hashes[1 - i]!] : [])),
  }));
  const tweak = bytesToNumberBE(schnorr.utils.taggedHash('TapTweak', concatBytes(TAPROOT_UNSPENDABLE_KEY, root))) % secp256k1.Point.Fn.ORDER;
  return { script: concatBytes(Uint8Array.of(0x51, 0x20), outputKey), outputKey, leaves, tweak };
}

/**
 * The products a contract asks for to work out one operator's outputs for a request
 * (ChallengeSet.CircuitProof): each output's tweak times the generator.
 */
export function operatorHints(op: Pick<OperatorChallengeSet, 'claimConnector' | 'proofCoins' | 'proofConnector'>): {
  claimConnector: [bigint, bigint];
  proofCoins: [bigint, bigint][];
  proofConnector: [bigint, bigint];
} {
  return { claimConnector: outputHint(op.claimConnector), proofCoins: op.proofCoins.map(outputHint), proofConnector: outputHint(op.proofConnector) };
}

/** The x and y of an output's Taproot tweak times the generator, which a contract confirms in place of working the key out. */
export function outputHint(output: ScriptOutput): [bigint, bigint] {
  const { x, y } = secp256k1.Point.BASE.multiply(output.tweak).toAffine();
  return [x, y];
}

/** The operator's own claim, signed with its key through its ticket's one path. */
export function signedClaim(set: ChallengeSet, params: ChallengeSetParams, operatorIndex: number, operatorSecret: Uint8Array): Built {
  const op = operatorOf(set, operatorIndex);
  const ticket = ticketOutput(params.operatorKeys[operatorIndex]!);
  const tx = makeClaimTx(set.depositTxid, op.ticketVout, ticket, op.claimConnector, op.proofCoins, params);
  if (!equalBytes(tx.unsignedTx, op.claim.tx)) throw new Error('The claim does not match the transaction set');
  const leaf = ticket.leaves[0]!;
  const sighash = tx.preimageWitnessV1(0, [ticket.script], SigHash.DEFAULT, [ticketSats(params)], -1, leaf.script);
  return withWitnesses(op.claim, [[schnorr.sign(sighash, operatorSecret), leaf.script, leaf.controlBlock]]);
}

/** The quick payout, with the committee's signature on the deposit and the operator's on the claim connector. */
export function signedQuickPayout(set: ChallengeSet, operatorIndex: number, committeeSignature: Uint8Array, operatorSecret: Uint8Array): Built {
  const op = operatorOf(set, operatorIndex);
  return signedPayout(set, op.quickPayout, op.claimConnector, committeeSignature, operatorSecret, `operator ${operatorIndex}'s quick payout`);
}

/** The slow payout, with the committee's signature on the deposit and the operator's on the proof connector. */
export function signedSlowPayout(set: ChallengeSet, operatorIndex: number, committeeSignature: Uint8Array, operatorSecret: Uint8Array): Built {
  const op = operatorOf(set, operatorIndex);
  return signedPayout(set, op.slowPayout, op.proofConnector, committeeSignature, operatorSecret, `operator ${operatorIndex}'s slow payout`);
}

/**
 * The proof transaction. `labels` holds the label the operator reveals for each bit of its
 * proof, and `tablesKey` the key to its circuit's tables.
 */
export function signedProof(set: ChallengeSet, operatorIndex: number, operatorSecret: Uint8Array, labels: Uint8Array[], tablesKey: Uint8Array): Built {
  const op = operatorOf(set, operatorIndex);
  const bits = op.proofBitRanges[op.proofBitRanges.length - 1]![1];
  if (labels.length !== bits) throw new Error(`The proof has ${bits} bits, and ${labels.length} labels were given`);
  const witnesses = op.proofCoins.map((coin, i) => {
    const [from, to] = op.proofBitRanges[i]!;
    const leaf = coin.leaves[0]!;
    // A script reads the last item pushed first. It checks the key, then the bits in order.
    const revealed = labels.slice(from, to).reverse();
    if (i === 0) revealed.push(tablesKey);
    return [schnorr.sign(op.proof.sighashes[i]!, operatorSecret), ...revealed, leaf.script, leaf.controlBlock];
  });
  return withWitnesses(op.proof, witnesses);
}

/**
 * What a proof transaction reveals, read the way a challenger reads it off Bitcoin: the key to the
 * tables, and each bit's label and value. A coin's witness holds the operator's signature, its
 * labels with the last bit first, the key for the first coin, then the script and the control
 * block. A bit's value is the one whose hash in the script its label matches.
 */
export function readRevealedProof(proof: Uint8Array): { tablesKey: Uint8Array; revealed: Revealed } {
  const tx = RawTx.decode(proof);
  let tablesKey: Uint8Array | undefined;
  const revealed: Revealed = { bits: [], labels: [] };
  for (const [coin, witness] of (tx.witnesses ?? []).entries()) {
    const script = witness[witness.length - 2]!;
    const pushes = Script.decode(script).filter((item): item is Uint8Array => item instanceof Uint8Array);
    // The first coin's script checks the key's hash before its bits, and each ends with the operator's key.
    const hashes = pushes.slice(coin === 0 ? 1 : 0, -1);
    const items = witness.slice(1, witness.length - 2);
    if (coin === 0) tablesKey = items.pop();
    for (const [i, label] of items.reverse().entries()) {
      const digest = sha256(label);
      if (equalBytes(digest, hashes[2 * i]!)) revealed.bits.push(false);
      else if (equalBytes(digest, hashes[2 * i + 1]!)) revealed.bits.push(true);
      else throw new Error(`Proof coin ${coin}'s label ${i} matches neither hash of its bit`);
      revealed.labels.push(label);
    }
  }
  if (!tablesKey) throw new Error('The proof transaction reveals no key to the tables');
  return { tablesKey, revealed };
}

/** A coin that pays a fee, where its change goes, and the fee. */
export type FeeSource = { coin: FeeCoin; changeScript: Uint8Array; feeSats: bigint };

/**
 * A challenge ready to broadcast. The committee's signature covers the claim connector and the
 * burn. The challenger adds a coin for the burn and the fee, its change, and, if `payee` is
 * given, a data output that names the Ethereum address paid when the claim fails.
 */
export function completedChallenge(
  set: ChallengeSet,
  params: ChallengeSetParams,
  operatorIndex: number,
  committeeSignature: Uint8Array,
  fee: FeeSource,
  payee?: Uint8Array,
): Built {
  const op = operatorOf(set, operatorIndex);
  if (!schnorr.verify(committeeSignature, op.challenge.sighash, committeeKeyOf(set))) {
    throw new Error(`The committee's signature for operator ${operatorIndex}'s challenge does not verify`);
  }
  if (payee && payee.length !== 20) throw new Error('The payee must be a 20-byte Ethereum address');
  const tx = makeChallengeTx(op.claim.txid, op.claimConnector, params);
  tx.addInput({ txid: fee.coin.txid, index: fee.coin.vout, sequence: SEQUENCE_FINAL, witnessUtxo: { script: fee.coin.script, amount: fee.coin.amountSats } });
  if (payee) tx.addOutput({ script: concatBytes(Uint8Array.of(0x6a, 0x14), payee), amount: 0n });
  const change = params.coinSats + fee.coin.amountSats - params.challengeBurnSats - fee.feeSats;
  if (change < 0n) throw new Error('The coin does not cover the burn and the fee');
  if (change >= TAPROOT_DUST_SATS) tx.addOutput({ script: fee.changeScript, amount: change });
  const prevScripts = [op.claimConnector.script, fee.coin.script];
  const amounts = [params.coinSats, fee.coin.amountSats];
  const leaf = op.claimConnector.leaves[1]!;
  // A signature that is not for the whole transaction carries its type as a last byte.
  const connectorWitness = [concatBytes(committeeSignature, Uint8Array.of(CHALLENGE_SIGHASH)), leaf.script, leaf.controlBlock];
  const coinWitness = [signKeyPath(tx.preimageWitnessV1(1, prevScripts, SigHash.DEFAULT, amounts), fee.coin.secret)];
  return built(tx, [connectorWitness, coinWitness]);
}

/** A cancel: the proof connector spent with the circuit's secret, and a coin that pays the fee. */
export function cancelTx(set: ChallengeSet, params: ChallengeSetParams, operatorIndex: number, secret: Uint8Array, fee: FeeSource): Built {
  const op = operatorOf(set, operatorIndex);
  const leaf = op.proofConnector.leaves[1]!;
  const amount = params.coinSats * BigInt(PROOF_COINS);
  return spendWithFee({ txid: op.proof.txid, vout: PROOF_CONNECTOR_VOUT, script: op.proofConnector.script, amount, sequence: SEQUENCE_FINAL }, [secret, leaf.script, leaf.controlBlock], fee);
}

/** A timeout: one proof coin spent by its timeout path, and a coin that pays the fee. */
export function timeoutTx(set: ChallengeSet, params: ChallengeSetParams, operatorIndex: number, fee: FeeSource, proofCoin = 0): Built {
  const op = operatorOf(set, operatorIndex);
  const coin = op.proofCoins[proofCoin];
  if (!coin) throw new Error(`The claim has no proof coin ${proofCoin}`);
  const leaf = coin.leaves[1]!;
  return spendWithFee(
    { txid: op.claim.txid, vout: FIRST_PROOF_COIN_VOUT + proofCoin, script: coin.script, amount: params.coinSats, sequence: timeoutBlocks(params) },
    [leaf.script, leaf.controlBlock],
    fee,
  );
}

/**
 * The claim: the operator's ticket, after its wait, into the claim connector and the proof coins,
 * and an empty anchor.
 */
function makeClaimTx(
  depositTxid: string,
  ticketVout: number,
  ticket: ScriptOutput,
  claimConnector: ScriptOutput,
  proofCoins: ScriptOutput[],
  params: ChallengeSetParams,
): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true });
  tx.addInput({ txid: depositTxid, index: ticketVout, sequence: TICKET_WAIT_BLOCKS, witnessUtxo: { script: ticket.script, amount: ticketSats(params) } });
  tx.addOutput({ script: claimConnector.script, amount: params.coinSats });
  for (const coin of proofCoins) tx.addOutput({ script: coin.script, amount: params.coinSats });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  return tx;
}

/** A payout: the deposit and a connector to the operator, and an empty anchor. */
function makePayoutTx(
  depositTxid: string,
  depositScript: Uint8Array,
  connectorTxid: string,
  connectorVout: number,
  connector: ScriptOutput,
  connectorSats: bigint,
  waitBlocks: number,
  operatorScript: Uint8Array,
  params: ChallengeSetParams,
): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true });
  tx.addInput({ txid: depositTxid, index: DEPOSIT_VOUT, sequence: SEQUENCE_FINAL, witnessUtxo: { script: depositScript, amount: params.depositUnitSats } });
  // The sequence makes the waiting period a rule of the transaction itself (BIP-68). The
  // committee's signature on the deposit covers it, and the payout path's CHECKSEQUENCEVERIFY
  // insists on it.
  tx.addInput({ txid: connectorTxid, index: connectorVout, sequence: waitBlocks, witnessUtxo: { script: connector.script, amount: connectorSats } });
  tx.addOutput({ script: operatorScript, amount: params.depositUnitSats + connectorSats });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  return tx;
}

/** The challenge as the committee signs it: the claim connector in, the burn out. */
function makeChallengeTx(claimTxid: string, claimConnector: ScriptOutput, params: ChallengeSetParams): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true, allowUnknownInputs: true });
  tx.addInput({ txid: claimTxid, index: CLAIM_CONNECTOR_VOUT, sequence: SEQUENCE_FINAL, witnessUtxo: { script: claimConnector.script, amount: params.coinSats } });
  tx.addOutput({ script: BURN_SCRIPT, amount: params.challengeBurnSats });
  return tx;
}

/**
 * The proof transaction: the proof coins into the proof connector, and an empty anchor. It is
 * version 2, because a version 3 transaction may be at most 10,000 vbytes (BIP-431) and the
 * revealed labels and their scripts are several times that.
 */
function makeProofTx(claimTxid: string, proofCoins: ScriptOutput[], proofConnector: ScriptOutput, params: ChallengeSetParams): Transaction {
  const tx = new Transaction({ version: VERSION_2, lockTime: 0, allowUnknownOutputs: true });
  proofCoins.forEach((coin, i) => {
    tx.addInput({ txid: claimTxid, index: FIRST_PROOF_COIN_VOUT + i, sequence: SEQUENCE_FINAL, witnessUtxo: { script: coin.script, amount: params.coinSats } });
  });
  tx.addOutput({ script: proofConnector.script, amount: params.coinSats * BigInt(PROOF_COINS) });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  return tx;
}

/** A payout's two messages: the deposit input's, by the key path, and the connector input's, by its payout path. */
function payoutSighashes(tx: Transaction, depositScript: Uint8Array, connector: ScriptOutput, depositSats: bigint, connectorSats: bigint): [Uint8Array, Uint8Array] {
  const prevScripts = [depositScript, connector.script];
  const amounts = [depositSats, connectorSats];
  return [
    tx.preimageWitnessV1(0, prevScripts, SigHash.DEFAULT, amounts),
    tx.preimageWitnessV1(1, prevScripts, SigHash.DEFAULT, amounts, -1, connector.leaves[0]!.script),
  ];
}

function signedPayout(
  set: ChallengeSet,
  payout: Unsigned & { sighashes: [Uint8Array, Uint8Array] },
  connector: ScriptOutput,
  committeeSignature: Uint8Array,
  operatorSecret: Uint8Array,
  name: string,
): Built {
  if (!schnorr.verify(committeeSignature, payout.sighashes[0], committeeKeyOf(set))) {
    throw new Error(`The committee's signature for ${name} does not verify`);
  }
  const leaf = connector.leaves[0]!;
  return withWitnesses(payout, [[committeeSignature], [schnorr.sign(payout.sighashes[1], operatorSecret), leaf.script, leaf.controlBlock]]);
}

/** A version 3 transaction that spends one script-path output and a fee coin, and pays the rest back. */
function spendWithFee(
  spent: { txid: string; vout: number; script: Uint8Array; amount: bigint; sequence: number },
  witness: Uint8Array[],
  fee: FeeSource,
): Built {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true, allowUnknownInputs: true });
  tx.addInput({ txid: spent.txid, index: spent.vout, sequence: spent.sequence, witnessUtxo: { script: spent.script, amount: spent.amount } });
  tx.addInput({ txid: fee.coin.txid, index: fee.coin.vout, sequence: SEQUENCE_FINAL, witnessUtxo: { script: fee.coin.script, amount: fee.coin.amountSats } });
  const change = spent.amount + fee.coin.amountSats - fee.feeSats;
  if (change < TAPROOT_DUST_SATS) throw new Error('The coin does not cover the fee and an output worth relaying');
  tx.addOutput({ script: fee.changeScript, amount: change });
  const sighash = tx.preimageWitnessV1(1, [spent.script, fee.coin.script], SigHash.DEFAULT, [spent.amount, fee.coin.amountSats]);
  return built(tx, [witness, [signKeyPath(sighash, fee.coin.secret)]]);
}

/** The payout path of a connector: wait, then the operator's signature. */
function waitScript(blocks: number, operatorKey: Uint8Array): Uint8Array {
  return Script.encode([blocks, 'CHECKSEQUENCEVERIFY', 'DROP', operatorKey, 'CHECKSIG']);
}

/**
 * The reveal path of a proof coin. For each of its bits it takes one item off the stack and
 * insists that the item's hash is one of that bit's two label hashes. The first coin checks the
 * tables' key before its bits. The operator's signature comes last, so nobody else can spend
 * the coin with labels the operator revealed elsewhere.
 */
function revealScript(circuit: CircuitLocks, from: number, to: number, withKey: boolean, operatorKey: Uint8Array, kind: LabelHashKind): Uint8Array {
  const hash = kind === 'sha256' ? 'SHA256' : 'HASH160';
  const items: (string | Uint8Array)[] = [];
  if (withKey) items.push(hash, circuit.keyHash, 'EQUALVERIFY');
  for (const [zero, one] of circuit.labelHashes.slice(from, to)) items.push(hash, 'DUP', zero, 'EQUAL', 'SWAP', one, 'EQUAL', 'BOOLOR', 'VERIFY');
  items.push(operatorKey, 'CHECKSIG');
  return Script.encode(items as Parameters<typeof Script.encode>[0]);
}

/** Splits the proof's bits over the proof coins, as evenly as they go, the first coins taking the extra. */
function splitBits(bits: number): [number, number][] {
  const ranges: [number, number][] = [];
  let from = 0;
  for (let coin = 0; coin < PROOF_COINS; coin++) {
    const to = from + Math.ceil((bits - from) / (PROOF_COINS - coin));
    ranges.push([from, to]);
    from = to;
  }
  // A coin's stack holds a label for each bit, the signature, and for the first coin the key.
  const most = ranges[0]![1] - ranges[0]![0] + 2 + BIT_CHECK_HEADROOM;
  if (most > MAX_STACK_ITEMS) throw new Error(`A proof of ${bits} bits does not fit ${PROOF_COINS} inputs`);
  return ranges;
}

/** The Taproot leaf hash of a script, at leaf version 0xc0. A circuit's entry holds those of its reveal scripts. */
export function leafHash(script: Uint8Array): Uint8Array {
  return schnorr.utils.taggedHash('TapLeaf', concatBytes(Uint8Array.of(LEAF_VERSION), compactSize(script.length), script));
}

/** A branch hashes its two children in byte order, so a control block needs no left or right. */
function branchHash(a: Uint8Array, b: Uint8Array): Uint8Array {
  return schnorr.utils.taggedHash('TapBranch', compareBytes(a, b) <= 0 ? concatBytes(a, b) : concatBytes(b, a));
}

/** A transaction with the witness of each input added. */
function withWitnesses(unsigned: Unsigned, witnesses: Uint8Array[][]): Built {
  const tx = unsigned.tx;
  const parts: Uint8Array[] = [tx.subarray(0, 4), Uint8Array.of(0x00, 0x01), tx.subarray(4, tx.length - 4)];
  for (const items of witnesses) {
    parts.push(compactSize(items.length));
    for (const item of items) parts.push(compactSize(item.length), item);
  }
  parts.push(tx.subarray(tx.length - 4));
  const raw = concatBytes(...parts);
  return { raw, txid: unsigned.txid, vsize: Math.ceil((tx.length * 3 + raw.length) / 4) };
}

/** The committee's x-only key, as the deposit output holds it. */
function committeeKeyOf(set: ChallengeSet): Uint8Array {
  return set.depositScript.subarray(2);
}

function operatorOf(set: ChallengeSet, operatorIndex: number): OperatorChallengeSet {
  const op = set.operators[operatorIndex];
  if (!op) throw new Error(`The transaction set has no operator ${operatorIndex}`);
  return op;
}

function assertParams(params: ChallengeSetParams): void {
  assertTestnet(params.network);
  assertOperatorScripts(params.operatorScripts);
  if (params.operatorKeys.length !== params.operatorScripts.length) throw new Error('Each operator needs a key');
  for (const [i, key] of params.operatorKeys.entries()) {
    if (key.length !== 32) throw new Error(`Operator ${i}'s key must be a 32-byte x-only key`);
  }
  if (params.coinSats < TAPROOT_DUST_SATS) throw new Error(`coinSats must be at least ${TAPROOT_DUST_SATS}, the smallest Taproot output nodes relay`);
  if (params.challengeBurnSats < 0n) throw new Error('challengeBurnSats must not be negative');
  assertWaitingBlocks(params.firstWaitBlocks);
  assertWaitingBlocks(params.secondWaitBlocks);
  assertWaitingBlocks(params.proofDeadlineBlocks);
  // The timeout is one relative timelock, so the two periods together have to fit one.
  assertWaitingBlocks(timeoutBlocks(params));
}

function assertHashes(circuit: CircuitHashes): void {
  if (circuit.revealLeafHashes.length !== PROOF_COINS) throw new Error(`A circuit has ${PROOF_COINS} reveal scripts`);
  for (const hash of circuit.revealLeafHashes) {
    if (hash.length !== 32) throw new Error('A leaf hash is 32 bytes');
  }
  if (circuit.cancelHash.length !== 32) throw new Error('The cancel hash must be 32 bytes');
}

function assertLocks(circuit: CircuitLocks, kind: LabelHashKind): void {
  const size = kind === 'sha256' ? 32 : 20;
  if (circuit.labelHashes.length === 0) throw new Error('A circuit needs the label hashes of at least one bit');
  for (const [bit, [zero, one]] of circuit.labelHashes.entries()) {
    if (zero.length !== size || one.length !== size) throw new Error(`The label hashes of bit ${bit} must be ${size} bytes each`);
    if (equalBytes(zero, one)) throw new Error(`Bit ${bit} has one hash for both of its labels`);
  }
  if (circuit.keyHash.length !== size) throw new Error(`The hash of the tables' key must be ${size} bytes`);
  if (circuit.cancelHash.length !== 32) throw new Error('The cancel hash must be 32 bytes');
}

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  throw new Error(`${n} is too large for a script or a witness item here`);
}
