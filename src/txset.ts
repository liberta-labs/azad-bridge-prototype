// Deterministic Bitcoin transaction set (SPEC.md section 5.3).
//
// Everything here is a pure function of the committee keys, the deposit request, its ID in the
// ceremony contract's queue and the configuration, so every signer and the depositor derive
// identical bytes.
//
// The WITHDRAWAL STUB, one set per operator:
// - the deposit transaction pays each operator a small ticket beside the deposit itself;
// - the operator's claim spends its ticket into a connector of the same value;
// - the delayed payout spends the deposit and the connector together, once the connector has
//   waited out the waiting period, and pays both to the operator;
// - the cancel spends the connector alone, with the stub verifier's signature, so that
//   operator's payout can never be mined.
// A claim never touches the deposit, so a cancelled claim leaves it for another operator.
//
// The connector has no key path. Both of its script paths name the deposit's key, so every
// signature the committee makes verifies against that one key.
//
// Every transaction after the deposit pays no fee and has a pay-to-anchor output. Whoever
// broadcasts it sends a child with it that pays for both (anchors.ts).
import { OutScript, p2tr, Script, SigHash, Transaction, TAPROOT_UNSPENDABLE_KEY } from '@scure/btc-signer';
import { taprootTweakPrivKey, type BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { bytesToHex, concatBytes, hexToBytes, numberToBytesBE } from './bytes.ts';
import {
  assertOperatorScripts,
  assertTestnet,
  assertTicket,
  assertVerifierKey,
  assertWaitingBlocks,
} from './config.ts';
import { depositOutput, type Committee } from './committee.ts';

/** A coin the depositor will spend. Must be SegWit so signing it cannot change the deposit txid. */
export type FundingInput = {
  txid: string;
  vout: number;
  amountSats: string;
  /** scriptPubKey of the coin, hex. */
  script: string;
};

/**
 * Deposit request (SPEC.md rule 7). Posted before signing, so everyone can compute the deposit
 * transaction's ID in advance. Plain JSON here; requests.ts turns it into the bytes that are
 * posted to the ceremony contract.
 */
export type DepositRequest = {
  fundingInputs: FundingInput[];
  /** scriptPubKey for the depositor's change, hex. */
  changeScript: string;
  /** Fee for the deposit transaction, in satoshis. */
  depositFeeSats: string;
  /**
   * The request's claim value, 32 bytes of hex. The deposit transaction carries it in a data
   * output, so a request that copies these coins under another claim value describes a
   * different transaction. For the public token it is the Ethereum address that receives it; for
   * the private one, the claim hash that Aztec's mint message carries.
   */
  claim: string;
  /**
   * Whether the deposit mints the private token on Aztec, so the request joins the ceremony's kept
   * queue. Absent means false: the public token, which stage 1's transaction set alone mints.
   */
  isPrivate?: boolean;
};

export type TxSetParams = {
  depositUnitSats: bigint;
  /** The value of each operator's ticket, and of the connector its claim makes. */
  ticketSats: bigint;
  /** STUB: the operators' output scripts, in the fixed order from config. Each operator's ticket and payout go to its script. */
  operatorScripts: Uint8Array[];
  /** STUB: the stub verifier's x-only key, written into every connector's cancel path. */
  verifierKey: Uint8Array;
  /** How many blocks a connector must wait before the payout may spend it. */
  waitingBlocks: number;
  network: BTC_NETWORK;
};

/** The committee signs three messages per operator: the payout's two inputs, and its half of the cancel. */
export const SIGNATURES_PER_OPERATOR = 3;

/** Pay-to-anchor: OP_1 and a push of 0x4e73. Anyone may spend it, with an empty witness. */
export const ANCHOR_SCRIPT: Uint8Array = OutScript.encode({ type: 'p2a' } as never);

/**
 * The cancel's second output: OP_RETURN alone. A transaction with one input and only an anchor
 * output would be smaller than nodes relay.
 */
export const CANCEL_DATA_SCRIPT = Uint8Array.of(0x6a);

/** The output of the deposit transaction that holds the deposit. */
export const DEPOSIT_VOUT = 0;
/** The output of the deposit transaction that carries the claim value and the request's ID. Tickets follow it. */
const DATA_VOUT = 1;
/** A request's ID is written into the deposit transaction in this many bytes. */
const REQUEST_ID_SIZE = 8;

/** Version 3 transactions (BIP-431), which nodes relay together with a child that pays their fee. */
const VERSION_TRUC = 3;
/** Final sequence: no relative timelock and no replace-by-fee signal. A fee bump would change the txid. */
const SEQUENCE_FINAL = 0xffffffff;
const SEGWIT_TYPES = new Set(['wpkh', 'wsh', 'tr']);
const SET_HASH_TAG = utf8ToBytes('azad-btc/txset/v2');

/** A script path of the connector: its script, and the control block that proves it is in the tree. */
export type Leaf = { script: Uint8Array; controlBlock: Uint8Array };

/** The output a claim makes, which a payout needs and a cancel destroys. */
export type Connector = {
  script: Uint8Array;
  /** The x-only key in the output: the unspendable internal key, tweaked with the two leaves. */
  outputKey: Uint8Array;
  /** The Taproot tweak of the internal key, which the contract is shown times the generator. */
  tweak: bigint;
  payoutLeaf: Leaf;
  cancelLeaf: Leaf;
};

/** One operator's transactions. Each is unsigned, without witnesses. */
export type OperatorTransactions = {
  operatorIndex: number;
  /** The output of the deposit transaction that holds this operator's ticket. */
  ticketVout: number;
  claim: { tx: Uint8Array; txid: string };
  payout: { tx: Uint8Array; txid: string; sighashes: [Uint8Array, Uint8Array] };
  cancel: { tx: Uint8Array; txid: string; sighash: Uint8Array };
};

export type TransactionSet = {
  /** The ID of the request the set was built for, which its deposit transaction carries. */
  requestId: bigint;
  depositAddress: string;
  depositScript: Uint8Array;
  /** Unsigned deposit transaction (no witnesses). Its txid is final because all inputs are SegWit. */
  depositTx: Uint8Array;
  depositTxid: string;
  connector: Connector;
  /** One set per operator, in operator order. */
  operators: OperatorTransactions[];
  /**
   * The messages the committee signs, three per operator in operator order: the payout's
   * deposit input, the payout's connector input, and the cancel.
   */
  messages: Uint8Array[];
  /** Hash over every transaction of the set. */
  setHash: Uint8Array;
};

/**
 * The transactions of one request. `requestId` is the request's ID in the ceremony contract's
 * queue: the deposit transaction carries it, so no two requests share a transaction or a message.
 */
export function buildTransactionSet(committee: Committee, request: DepositRequest, requestId: bigint, params: TxSetParams): TransactionSet {
  assertParams(params);
  const deposit = depositOutput(committee, params.network);
  const depositTx = makeDepositTx(request, requestId, deposit.script, params);
  const depositTxid = depositTx.id;
  const connector = connectorOf(committee.outputKey, params);

  const operators = params.operatorScripts.map((operatorScript, operatorIndex): OperatorTransactions => {
    const ticketVout = DATA_VOUT + 1 + operatorIndex;
    const claim = makeClaimTx(depositTxid, ticketVout, operatorScript, connector, params);
    const payout = makePayoutTx(depositTxid, deposit.script, claim.id, connector, operatorScript, params);
    const cancel = makeCancelTx(claim.id, connector, params);
    const prevScripts = [deposit.script, connector.script];
    const amounts = [params.depositUnitSats, params.ticketSats];
    return {
      operatorIndex,
      ticketVout,
      claim: { tx: claim.unsignedTx, txid: claim.id },
      payout: {
        tx: payout.unsignedTx,
        txid: payout.id,
        sighashes: [
          payout.preimageWitnessV1(0, prevScripts, SigHash.DEFAULT, amounts),
          payout.preimageWitnessV1(1, prevScripts, SigHash.DEFAULT, amounts, -1, connector.payoutLeaf.script),
        ],
      },
      cancel: {
        tx: cancel.unsignedTx,
        txid: cancel.id,
        sighash: cancel.preimageWitnessV1(0, [connector.script], SigHash.DEFAULT, [params.ticketSats], -1, connector.cancelLeaf.script),
      },
    };
  });

  const depositBytes = depositTx.unsignedTx;
  return {
    requestId,
    depositAddress: deposit.address,
    depositScript: deposit.script,
    depositTx: depositBytes,
    depositTxid,
    connector,
    operators,
    messages: operators.flatMap((o) => [o.payout.sighashes[0], o.payout.sighashes[1], o.cancel.sighash]),
    setHash: hashTransactionSet(depositBytes, operators.flatMap((o) => [o.claim.tx, o.payout.tx, o.cancel.tx])),
  };
}

/**
 * Commits to the deposit and every later transaction, in order. Each part carries its length
 * and the count is included, so two different sets cannot hash alike.
 */
export function hashTransactionSet(depositTx: Uint8Array, laterTxs: Uint8Array[]): Uint8Array {
  const withLength = (b: Uint8Array): Uint8Array => concatBytes(numberToBytesBE(b.length, 4), b);
  return sha256(concatBytes(SET_HASH_TAG, withLength(depositTx), numberToBytesBE(laterTxs.length, 4), ...laterTxs.map(withLength)));
}

/**
 * The connector of a committee: a Taproot output with no key path and two script paths, each
 * naming the committee's key. The payout path waits `waitingBlocks` after the claim; the cancel
 * path needs the stub verifier's signature as well.
 */
export function connectorOf(committeeKey: Uint8Array, params: Pick<TxSetParams, 'verifierKey' | 'waitingBlocks' | 'network'>): Connector {
  assertVerifierKey(params.verifierKey);
  assertWaitingBlocks(params.waitingBlocks);
  const payoutScript = Script.encode([params.waitingBlocks, 'CHECKSEQUENCEVERIFY', 'DROP', committeeKey, 'CHECKSIG']);
  const cancelScript = Script.encode([committeeKey, 'CHECKSIGVERIFY', params.verifierKey, 'CHECKSIG']);
  const out = p2tr(TAPROOT_UNSPENDABLE_KEY, [{ script: payoutScript }, { script: cancelScript }], params.network, true);
  const leafOf = (script: Uint8Array): Leaf => {
    const leaf = out.leaves.find((l) => bytesToHex(l.script) === bytesToHex(script));
    if (!leaf) throw new Error('The connector tree lost a leaf');
    // The library adds each leaf's control block beside its script.
    return { script, controlBlock: (leaf as unknown as { controlBlock: Uint8Array }).controlBlock };
  };
  const tweak = BigInt(`0x${bytesToHex(schnorr.utils.taggedHash('TapTweak', concatBytes(TAPROOT_UNSPENDABLE_KEY, out.tapMerkleRoot)))}`);
  return {
    script: out.script,
    outputKey: out.tweakedPubkey,
    tweak,
    payoutLeaf: leafOf(payoutScript),
    cancelLeaf: leafOf(cancelScript),
  };
}

/**
 * Builds the unsigned deposit transaction exactly as the request describes.
 *
 * Which requests are acceptable is the transaction-set contract's decision, which
 * `validateRequest` repeats with the deployment's own dust limit. This builder adds no rule of
 * its own: every signer builds every request the contract queued, and a request it refused to
 * build would stop the signers at that batch in every later epoch.
 */
export function makeDepositTx(
  request: DepositRequest,
  requestId: bigint,
  depositScript: Uint8Array,
  params: Pick<TxSetParams, 'depositUnitSats' | 'ticketSats' | 'operatorScripts'>,
): Transaction {
  if (request.fundingInputs.length === 0) throw new Error('Deposit request has no funding inputs');
  if (requestId < 0n || requestId >= 1n << BigInt(8 * REQUEST_ID_SIZE)) throw new Error(`The request ID must fit ${REQUEST_ID_SIZE} bytes`);
  const fee = parseSats(request.depositFeeSats, 'depositFeeSats');
  const claim = hexToBytes(request.claim);
  if (claim.length !== 32) throw new Error('The claim value must be 32 bytes');
  // The data output is not a payment script, which the library refuses unless told otherwise.
  const tx = new Transaction({ version: 2, lockTime: 0, allowUnknownOutputs: true });
  let total = 0n;
  for (const [i, input] of request.fundingInputs.entries()) {
    const script = hexToBytes(input.script);
    const type = OutScript.decode(script).type;
    if (!SEGWIT_TYPES.has(type)) {
      throw new Error(`Funding input ${i} is ${type}, not SegWit; its signature would change the deposit txid`);
    }
    const amount = parseSats(input.amountSats, `fundingInputs[${i}].amountSats`);
    total += amount;
    tx.addInput({ txid: input.txid, index: input.vout, sequence: SEQUENCE_FINAL, witnessUtxo: { script, amount } });
  }
  const change = total - depositCostSats(params) - fee;
  if (change < 0n) throw new Error(`Funding inputs (${total} sats) do not cover the deposit unit, the operators' tickets and the fee`);
  // Output 0 is always the deposit. Output 1 is OP_RETURN, then a push of 40 bytes: the claim
  // value and the request's ID, most significant byte first. The tickets follow, in operator
  // order, then any change.
  tx.addOutput({ script: depositScript, amount: params.depositUnitSats });
  tx.addOutput({ script: concatBytes(Uint8Array.of(0x6a, 0x28), claim, numberToBytesBE(requestId, REQUEST_ID_SIZE)), amount: 0n });
  for (const script of params.operatorScripts) tx.addOutput({ script, amount: params.ticketSats });
  if (change > 0n) tx.addOutput({ script: hexToBytes(request.changeScript), amount: change });
  return tx;
}

/** What a deposit costs its depositor besides the fee: the deposit unit and every operator's ticket. */
export function depositCostSats(params: Pick<TxSetParams, 'depositUnitSats' | 'ticketSats' | 'operatorScripts'>): bigint {
  return params.depositUnitSats + params.ticketSats * BigInt(params.operatorScripts.length);
}

/** The claim: the operator's ticket into a connector, and an empty anchor. */
export function makeClaimTx(depositTxid: string, ticketVout: number, operatorScript: Uint8Array, connector: Connector, params: TxSetParams): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true });
  tx.addInput({ txid: depositTxid, index: ticketVout, sequence: SEQUENCE_FINAL, witnessUtxo: { script: operatorScript, amount: params.ticketSats } });
  tx.addOutput({ script: connector.script, amount: params.ticketSats });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  return tx;
}

/** The delayed payout: the deposit and the connector to the operator, and an empty anchor. */
export function makePayoutTx(
  depositTxid: string,
  depositScript: Uint8Array,
  claimTxid: string,
  connector: Connector,
  operatorScript: Uint8Array,
  params: TxSetParams,
): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true });
  tx.addInput({ txid: depositTxid, index: DEPOSIT_VOUT, sequence: SEQUENCE_FINAL, witnessUtxo: { script: depositScript, amount: params.depositUnitSats } });
  // The sequence makes the waiting period a rule of the transaction itself (BIP-68), which the
  // payout path's CHECKSEQUENCEVERIFY then insists on.
  tx.addInput({ txid: claimTxid, index: 0, sequence: params.waitingBlocks, witnessUtxo: { script: connector.script, amount: params.ticketSats } });
  tx.addOutput({ script: operatorScript, amount: params.depositUnitSats + params.ticketSats });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: 0n });
  return tx;
}

/** The cancel: the connector into an anchor that keeps its value, which pays for the cancel. */
export function makeCancelTx(claimTxid: string, connector: Connector, params: TxSetParams): Transaction {
  const tx = new Transaction({ version: VERSION_TRUC, lockTime: 0, allowUnknownOutputs: true });
  tx.addInput({ txid: claimTxid, index: 0, sequence: SEQUENCE_FINAL, witnessUtxo: { script: connector.script, amount: params.ticketSats } });
  tx.addOutput({ script: ANCHOR_SCRIPT, amount: params.ticketSats });
  tx.addOutput({ script: CANCEL_DATA_SCRIPT, amount: 0n });
  return tx;
}

/** A transaction with the witness of each input added. An input with an empty witness is an anchor. */
export function withWitnesses(unsignedTx: Uint8Array, witnesses: Uint8Array[][]): Uint8Array {
  if (witnesses.every((w) => w.length === 0)) return Uint8Array.from(unsignedTx);
  const parts: Uint8Array[] = [unsignedTx.subarray(0, 4), Uint8Array.of(0x00, 0x01), unsignedTx.subarray(4, unsignedTx.length - 4)];
  for (const items of witnesses) {
    parts.push(compactSize(items.length));
    for (const item of items) parts.push(compactSize(item.length), item);
  }
  parts.push(unsignedTx.subarray(unsignedTx.length - 4));
  return concatBytes(...parts);
}

/** A payout with the committee's two signatures, ready to broadcast with a child that pays its fee. */
export function signedPayout(set: TransactionSet, operatorIndex: number, signatures: [Uint8Array, Uint8Array]): Uint8Array {
  const op = operatorOf(set, operatorIndex);
  for (const [i, sig] of signatures.entries()) {
    if (!schnorr.verify(sig, op.payout.sighashes[i]!, committeeKeyOf(set))) {
      throw new Error(`The committee's signature for input ${i} of operator ${operatorIndex}'s payout does not verify`);
    }
  }
  const leaf = set.connector.payoutLeaf;
  return withWitnesses(op.payout.tx, [[signatures[0]], [signatures[1], leaf.script, leaf.controlBlock]]);
}

/** The stub verifier's half of an operator's cancel. */
export function signCancelAsVerifier(set: TransactionSet, operatorIndex: number, verifierSecret: Uint8Array): Uint8Array {
  return schnorr.sign(operatorOf(set, operatorIndex).cancel.sighash, verifierSecret);
}

/** A cancel with the committee's pre-signature and the stub verifier's signature. */
export function signedCancel(set: TransactionSet, operatorIndex: number, committeeSignature: Uint8Array, verifierSignature: Uint8Array): Uint8Array {
  const op = operatorOf(set, operatorIndex);
  if (!schnorr.verify(committeeSignature, op.cancel.sighash, committeeKeyOf(set))) {
    throw new Error(`The committee's signature for operator ${operatorIndex}'s cancel does not verify`);
  }
  const leaf = set.connector.cancelLeaf;
  // The cancel path checks the committee's signature first, so it sits nearer the top of the stack.
  return withWitnesses(op.cancel.tx, [[verifierSignature, committeeSignature, leaf.script, leaf.controlBlock]]);
}

/** The operator's own claim, signed with its key. */
export function signedClaim(set: TransactionSet, params: TxSetParams, operatorIndex: number, operatorSecret: Uint8Array): { raw: Uint8Array; txid: string } {
  const op = operatorOf(set, operatorIndex);
  const operatorScript = params.operatorScripts[operatorIndex]!;
  const tx = makeClaimTx(set.depositTxid, op.ticketVout, operatorScript, set.connector, params);
  if (bytesToHex(tx.unsignedTx) !== bytesToHex(op.claim.tx)) throw new Error('The claim does not match the transaction set');
  const sighash = tx.preimageWitnessV1(0, [operatorScript], SigHash.DEFAULT, [params.ticketSats]);
  return { raw: withWitnesses(op.claim.tx, [[signKeyPath(sighash, operatorSecret)]]), txid: op.claim.txid };
}

/**
 * A key-path signature for an output whose internal key is `secret`'s public key with no
 * script tree (BIP-86), as wallets and the operators' scripts use.
 */
export function signKeyPath(sighash: Uint8Array, secret: Uint8Array): Uint8Array {
  return schnorr.sign(sighash, taprootTweakPrivKey(secret));
}

/** The committee's x-only key, as the deposit output holds it. */
function committeeKeyOf(set: TransactionSet): Uint8Array {
  return set.depositScript.subarray(2);
}

function operatorOf(set: TransactionSet, operatorIndex: number): OperatorTransactions {
  const op = set.operators[operatorIndex];
  if (!op) throw new Error(`The transaction set has no operator ${operatorIndex}`);
  return op;
}

function assertParams(params: TxSetParams): void {
  assertTestnet(params.network);
  assertOperatorScripts(params.operatorScripts);
  assertTicket(params.ticketSats);
  assertVerifierKey(params.verifierKey);
  assertWaitingBlocks(params.waitingBlocks);
}

function compactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  throw new Error('Witness item too large');
}

function parseSats(value: string, name: string): bigint {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative integer string of satoshis`);
  return BigInt(value);
}
