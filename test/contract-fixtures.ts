// Builds the JSON fixtures the contract tests read (contracts/test/fixtures).
//
// The contract tests run without Node, so everything they need from the MuSig2 library
// is computed here and committed: the official BIP-340 and BIP-327 vectors with the
// hints the contracts ask for, and whole signing sessions made with the same MuSig2
// library the signers use. `npm run fixtures` rewrites the files, and a unit test fails
// when the committed files are stale. Nonces are derived from fixed inputs here, which
// is only acceptable because these keys sign nothing but test data.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { p2pkh, p2tr, p2wpkh, p2wsh, RawTx } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { bytesToHex, concatBytes, hexToBytes } from '../src/bytes.ts';
import { buildCommittee, type Committee } from '../src/committee.ts';
import { DUST_LIMIT_SATS, REGTEST, stubOperatorScripts, stubOperatorSecret, stubVerifierSecret, TAPROOT_DUST_SATS } from '../src/config.ts';
import { connectorHint } from '../src/ceremonyParts.ts';
import { ANVIL_MNEMONIC } from '../src/evm.ts';
import { ROLES } from '../src/network.ts';
import { mnemonicToAccount } from 'viem/accounts';
import { finalSignatureItem, finalSignatureItems, keyAggHints, keyAggProductHints, sortedKeyOrder, tweakHint } from '../src/hints.ts';
import {
  claimForRecipient,
  encodeRequest,
  heartbeatMessage,
  isCanonicalRequest,
  MAX_MONEY_SATS,
  validateRequest,
} from '../src/requests.ts';
import { buildTransactionSet, depositCostSats, type DepositRequest, type TxSetParams } from '../src/txset.ts';
import {
  buildChallengeSet,
  cancelTx,
  completedChallenge,
  leafHash,
  outputHint,
  ticketOutput,
  timeoutTx,
  type ChallengeSetParams,
  type CircuitLocks,
  type FeeSource,
} from '../src/challengeSet.ts';
import { merkleProof, merkleRoot, splitItems } from '../src/merkle.ts';
import { batchMessage, batchWord, recordLeaf, recordOf, SIGNATURE_SIZE, type SignedRecord } from '../src/batchRecords.ts';
import { BLOB_DATA_BYTES, blobOpening, encodeBlob, versionedHash, type BlobProver } from '../src/blobs.ts';
import { blobProver } from '../src/blobKzg.ts';

type Json = any;

const here = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));
const vectors = (name: string): Json => JSON.parse(readFileSync(here(`./vectors/bip327/${name}.json`), 'utf8'));
const hex = (b: Uint8Array): string => `0x${bytesToHex(b)}`;
const word = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`;
const h = (s: string): Uint8Array => hexToBytes(s);
const pick = (all: string[], idx: number[]): Uint8Array[] => idx.map((i) => h(all[i]!));
const tagged = (text: string): Uint8Array => sha256(utf8ToBytes(text));

/** A fixture signer: a fixed secret key and its public key. Test data only. */
export type FixtureSigner = { secretKey: Uint8Array; publicKey: Uint8Array };

export function fixtureSigner(label: string, i: number): FixtureSigner {
  const secretKey = tagged(`azad-btc fixture key ${label} ${i}`);
  return { secretKey, publicKey: musig2.IndividualPubkey(secretKey) };
}

/**
 * A nonce derived from fixed inputs, so the fixture files are reproducible. Of several signers with one key
 * each has nonces of its own: `copy` is how many come before it (`copiesBefore`).
 */
export function fixtureNonce(signer: FixtureSigner, slot: string, copy = 0): { secret: Uint8Array; public: Uint8Array } {
  const own = copy === 0 ? slot : `${slot}/copy ${copy}`;
  const rand = tagged(`azad-btc fixture nonce ${bytesToHex(signer.publicKey)} ${own}`);
  return musig2.nonceGen(signer.publicKey, signer.secretKey, undefined, undefined, utf8ToBytes(own), rand);
}

/** How many of `signers` before the one at `at` hold its key. */
function copiesBefore(signers: FixtureSigner[], at: number): number {
  return signers.slice(0, at).filter((s) => bytesToHex(s.publicKey) === bytesToHex(signers[at]!.publicKey)).length;
}

/**
 * Signs `messages` with every member of `committee`, under the committee's output key, the key a batch's
 * signatures are under, or under its internal key, the aggregate with no Taproot tweak, which its word for
 * a batch is under. `slot` must be new for every call.
 */
export function signAll(
  signers: FixtureSigner[],
  committee: Committee,
  messages: Uint8Array[],
  slot: string,
  under: 'output' | 'internal' = 'output',
): { nonces: Uint8Array[][]; partials: Uint8Array[][]; signatures: Uint8Array[] } {
  const ordered = committee.members.map((m) => {
    const s = signers.find((x) => bytesToHex(x.publicKey) === bytesToHex(m));
    if (!s) throw new Error('No fixture signer for a committee member');
    return s;
  });
  const nonces: Uint8Array[][] = [];
  const partials: Uint8Array[][] = [];
  const signatures: Uint8Array[] = [];
  messages.forEach((msg, j) => {
    const made = ordered.map((s, i) => fixtureNonce(s, `${slot}/${j}`, copiesBefore(ordered, i)));
    const publicNonces = made.map((n) => n.public);
    const aggNonce = musig2.nonceAggregate(publicNonces);
    const session = (): musig2.Session =>
      under === 'output' ? new musig2.Session(aggNonce, committee.members, msg, [committee.tweak], [true]) : new musig2.Session(aggNonce, committee.members, msg);
    const sigs = ordered.map((s, i) => session().sign(made[i]!.secret, s.secretKey));
    const signature = session().partialSigAgg(sigs);
    if (!schnorr.verify(signature, msg, under === 'output' ? committee.outputKey : committee.internalKey)) throw new Error('Fixture signature does not verify');
    nonces.push(publicNonces);
    partials.push(sigs);
    signatures.push(signature);
  });
  return { nonces, partials, signatures };
}

/** BIP-340 vectors whose message is 32 bytes, the only size the contract verifies. */
function bip340Cases(): Json[] {
  const lines = readFileSync(here('./vectors/bip340/test-vectors.csv'), 'utf8').trim().split(/\r?\n/).slice(1);
  return lines
    .map((line) => line.split(','))
    .filter((f) => f[4]!.length === 64)
    .map((f) => ({
      index: Number(f[0]),
      pk: `0x${f[2]}`,
      msg: `0x${f[4]}`,
      sig: `0x${f[5]}`,
      valid: f[6] === 'TRUE',
      comment: f.slice(7).join(',').trim(),
    }));
}

/** Official key aggregation vectors, with the product hints the contract confirms. */
function keyAggCases(): Json[] {
  const v = vectors('key_agg_vectors');
  return v.valid_test_cases.map((c: Json) => {
    const keys = pick(v.pubkeys, c.key_indices);
    return {
      keys: hex(concatBytes(...keys)),
      hints: keyAggProductHints(keys).hints.map(word),
      expected: `0x${c.expected}`,
    };
  });
}

/** Official partial-signature vectors that use a 32-byte message and no tweak. */
function partialCases(): Json[] {
  const v = vectors('sign_verify_vectors');
  const out: Json[] = [];
  const base = (c: Json): Json | null => {
    const msg = h(v.msgs[c.msg_index]);
    if (msg.length !== 32) return null;
    const keys = pick(v.pubkeys, c.key_indices);
    let hints: bigint[];
    try {
      hints = keyAggProductHints(keys).hints;
    } catch {
      // A vector with a key that is not a curve point. The selection contract never ranks one.
      return null;
    }
    return {
      keys: hex(concatBytes(...keys)),
      hints: hints.map(word),
      nonces: hex(concatBytes(...pick(v.pnonces, c.nonce_indices))),
      signerIndex: c.signer_index,
      signerKey: hex(keys[c.signer_index]!),
      msg: hex(msg),
    };
  };
  for (const c of v.valid_test_cases) {
    const b = base(c);
    if (b) out.push({ ...b, sig: `0x${c.expected}`, outcome: 'valid', comment: c.comment ?? '' });
  }
  for (const c of v.verify_fail_test_cases) {
    const b = base(c);
    if (b) out.push({ ...b, sig: `0x${c.sig}`, outcome: 'invalid', comment: c.comment });
  }
  for (const c of v.verify_error_test_cases) {
    const b = base(c);
    if (b && c.error.contrib === 'pubnonce') out.push({ ...b, sig: `0x${c.sig}`, outcome: 'badNonce', comment: c.comment });
  }
  return out;
}

/** The official vectors with a single x-only tweak, the only tweak shape the contract applies. */
function tweakCases(): Json[] {
  const v = vectors('tweak_vectors');
  return v.valid_test_cases
    .filter((c: Json) => c.tweak_indices.length === 1 && c.is_xonly[0] === true)
    .map((c: Json) => {
      const keys = pick(v.pubkeys, c.key_indices);
      const tweak = bytesToNumberBE(h(v.tweaks[c.tweak_indices[0]]));
      return {
        keys: hex(concatBytes(...keys)),
        hints: keyAggProductHints(keys).hints.map(word),
        tweak: word(tweak),
        tweakHint: tweakHint(tweak).map(word),
        nonces: hex(concatBytes(...pick(v.pnonces, c.nonce_indices))),
        signerIndex: c.signer_index,
        signerKey: hex(keys[c.signer_index]!),
        msg: `0x${v.msg}`,
        sig: `0x${c.expected}`,
        comment: c.comment,
      };
    });
}

/** The positions below `size`: a committee whose members each hold a key of their own. */
const ownKeys = (size: number): number[] => Array.from({ length: size }, (_, i) => i);

/**
 * A whole signing session for a committee with a Taproot output: sorted keys, hints,
 * every member's nonce and partial signature, and the final signatures. `held` is which of the
 * session's keys each member holds, by the keys' sorted order.
 */
function taprootSession(label: string, held: number[], messageCount: number): Json {
  const all = ownKeys(Math.max(...held) + 1).map((i) => fixtureSigner(label, i));
  const inOrder = sortedKeyOrder(all.map((s) => s.publicKey)).map((i) => all[i]!);
  const signers = held.map((i) => inOrder[i]!);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  const agg = keyAggHints(committee.members);
  if (bytesToHex(agg.outputKey) !== bytesToHex(committee.outputKey)) throw new Error('Hints disagree with the MuSig2 library');
  if (bytesToHex(agg.internalKey) !== bytesToHex(committee.internalKey)) throw new Error('Hints disagree with the MuSig2 library');

  const messages = Array.from({ length: messageCount }, (_, j) => tagged(`azad-btc fixture message ${label} ${j}`));
  const signed = signAll(signers, committee, messages, label);
  return {
    label,
    size: held.length,
    keys: hex(agg.keys),
    hints: agg.hints.map(word),
    internalKey: hex(agg.internalKey),
    outputKey: hex(agg.outputKey),
    accNegated: keyAggProductHints(committee.members).oddY,
    sessions: messages.map((msg, j) => ({
      msg: hex(msg),
      nonces: hex(concatBytes(...signed.nonces[j]!)),
      partials: signed.partials[j]!.map(hex),
      finalItem: hex(finalSignatureItem(msg, signed.signatures[j]!)),
    })),
  };
}

/**
 * Five-member sessions chosen so that the aggregate has an even y in two of them and an
 * odd y in the other two. The sign of every signer's term depends on that parity.
 */
function paritySessions(): Json[] {
  const wanted = [false, false, true, true];
  const out: Json[] = [];
  for (let i = 0; out.length < wanted.length; i++) {
    const session = taprootSession(`cut-${i}`, ownKeys(5), 2);
    const need = wanted.filter((w) => w === session.accNegated).length;
    const have = out.filter((s) => s.accNegated === session.accNegated).length;
    if (have < need) out.push(session);
  }
  return out;
}

/**
 * Sessions of committees that hold a key more than once, by which of their keys, in sorted order, each member
 * holds: the lowest, the second, whose coefficient is 1, or the highest twice; two keys twice; one key three
 * times; one key alone, which leaves the list no second; and a full committee with one key twice.
 */
function repeatedKeySessions(): Json[] {
  const held: Record<string, number[]> = {
    'lowest twice': [0, 0, 1, 2, 3],
    'second twice': [0, 1, 1, 2, 3],
    'highest twice': [0, 1, 2, 3, 3],
    'two keys twice': [0, 1, 1, 2, 2],
    'three of four': [0, 0, 0, 1],
    'one key alone': [0, 0, 0],
    'full, one key twice': ownKeys(20).map((i) => (i > 7 ? i - 1 : i)),
  };
  return Object.entries(held).map(([label, members]) => taprootSession(`repeated ${label}`, members, 1));
}

export function cryptoFixture(): Json {
  return {
    bip340: bip340Cases(),
    keyAgg: keyAggCases(),
    partial: partialCases(),
    tweak: tweakCases(),
    taproot: [taprootSession('pair', ownKeys(2), 1), ...paritySessions(), taprootSession('full', ownKeys(20), 1)],
    repeatedKeys: repeatedKeySessions(),
  };
}

// -------------------- Transaction set --------------------

/** The stand-in transaction set every fixture uses: three stub operators and the stub verifier on regtest. */
export const TX_PARAMS: TxSetParams = {
  depositUnitSats: 1_000_000n,
  ticketSats: TAPROOT_DUST_SATS,
  operatorScripts: stubOperatorScripts(3, REGTEST),
  verifierKey: pubSchnorr(stubVerifierSecret()),
  waitingBlocks: 3,
  network: REGTEST,
};
const RULES = { depositCostSats: depositCostSats(TX_PARAMS), dustLimitSats: DUST_LIMIT_SATS };

function txConfig(): Json {
  return {
    depositUnit: Number(TX_PARAMS.depositUnitSats),
    ticket: Number(TX_PARAMS.ticketSats),
    dustLimit: Number(DUST_LIMIT_SATS),
    operatorScripts: TX_PARAMS.operatorScripts.map(hex),
    verifierKey: hex(TX_PARAMS.verifierKey),
    waitingBlocks: TX_PARAMS.waitingBlocks,
  };
}

/** What a contract needs to register a committee's connector key, and the key it should get. */
function connectorFixture(committeeKey: Uint8Array, params: TxSetParams = TX_PARAMS): Json {
  const hint = connectorHint(committeeKey, params);
  return { outputKey: hex(committeeKey), hintX: word(hint.x), hintY: word(hint.y), connectorKey: hex(hint.connectorKey) };
}

/**
 * One request's connector and messages under waiting periods at each edge of the number's
 * encoding in the payout path: an opcode of its own up to 16, then a push of one, two and three
 * bytes.
 */
function waitingCases(committee: Committee): Json[] {
  const request = FIXTURE_REQUESTS[0]!;
  return [1, 16, 17, 127, 128, 144, 255, 256, 32_767, 32_768, 65_535].map((waitingBlocks) => {
    const params = { ...TX_PARAMS, waitingBlocks };
    return {
      waitingBlocks,
      connector: connectorFixture(committee.outputKey, params),
      id: word(FIXTURE_IDS[0]!),
      claim: `0x${request.claim}`,
      request: hex(encodeRequest(request)),
      messages: buildTransactionSet(committee, request, FIXTURE_IDS[0]!, params).messages.map(hex),
    };
  });
}

type Coin = DepositRequest['fundingInputs'][number];

/** A made-up coin for a fixture request. It exists on no chain; only its bytes matter. */
function coin(label: string, kind: 'wpkh' | 'wsh' | 'tr' | 'pkh', amountSats: bigint): Coin {
  const secret = tagged(`azad-btc fixture coin ${label}`);
  const key = musig2.IndividualPubkey(secret);
  const script =
    kind === 'wpkh'
      ? p2wpkh(key, REGTEST).script
      : kind === 'wsh'
        ? p2wsh(p2pkh(key, REGTEST), REGTEST).script
        : kind === 'tr'
          ? p2tr(pubSchnorr(secret), undefined, REGTEST).script
          : p2pkh(key, REGTEST).script;
  return {
    txid: bytesToHex(tagged(`azad-btc fixture txid ${label}`)),
    vout: label.length % 4,
    amountSats: amountSats.toString(),
    script: bytesToHex(script),
  };
}

const CHANGE_SCRIPT = bytesToHex(p2wpkh(musig2.IndividualPubkey(tagged('azad-btc fixture change')), REGTEST).script);

/** The claim value every fixture request carries: a recipient address as a 32-byte word. */
export const FIXTURE_CLAIM = claimForRecipient('0xa11ce00000000000000000000000000000000001');

/**
 * The ID each fixture request has in the transaction-set fixture. The first three are the
 * positions the ceremony fixtures queue those requests at, and the last fills all 8 bytes the
 * deposit transaction writes an ID in.
 */
const FIXTURE_IDS = [0n, 1n, 2n, 0xfedcba9876543210n];

/** Requests the contract accepts. The first three are the ones the ceremony fixtures queue. */
export const FIXTURE_REQUESTS: DepositRequest[] = [
  { fundingInputs: [coin('a', 'wpkh', 1_001_990n)], changeScript: '', depositFeeSats: '1000', claim: FIXTURE_CLAIM },
  {
    fundingInputs: [coin('b1', 'tr', 700_000n), coin('b2', 'wsh', 450_000n)],
    changeScript: CHANGE_SCRIPT,
    depositFeeSats: '2500',
    claim: FIXTURE_CLAIM,
  },
  { fundingInputs: [coin('c', 'wpkh', 1_002_536n)], changeScript: CHANGE_SCRIPT, depositFeeSats: '1000', claim: FIXTURE_CLAIM },
  {
    fundingInputs: Array.from({ length: 16 }, (_, i) => coin(`d${i}`, i % 2 === 0 ? 'wpkh' : 'tr', 70_000n)),
    changeScript: CHANGE_SCRIPT,
    depositFeeSats: '9000',
    // Another recipient, so the fixtures cover more than one claim value.
    claim: claimForRecipient('0xb0b0000000000000000000000000000000000002'),
  },
];

function invalidRequests(): Json[] {
  const claim = FIXTURE_CLAIM;
  const good = { fundingInputs: [coin('j', 'wpkh', 1_001_990n)], changeScript: '', depositFeeSats: '1000' };
  // A compressed key, for a bare pay-to-public-key change script the builder refuses.
  const bareKey = bytesToHex(musig2.IndividualPubkey(tagged('azad-btc fixture bare key')));
  const cases: [string, DepositRequest][] = [
    ['BadInputCount', { fundingInputs: [], changeScript: '', depositFeeSats: '1000', claim }],
    [
      'BadInputCount',
      {
        fundingInputs: Array.from({ length: 17 }, (_, i) => coin(`e${i}`, 'wpkh', 70_000n)),
        changeScript: CHANGE_SCRIPT,
        depositFeeSats: '1000',
        claim,
      },
    ],
    ['InputNotSegWit', { fundingInputs: [coin('f', 'pkh', 1_001_990n)], changeScript: '', depositFeeSats: '1000', claim }],
    ['InputsTooSmall', { fundingInputs: [coin('g', 'wpkh', 1_001_989n)], changeScript: '', depositFeeSats: '1000', claim }],
    [
      'ChangeBelowDust',
      { fundingInputs: [coin('h', 'wpkh', 1_002_535n)], changeScript: CHANGE_SCRIPT, depositFeeSats: '1000', claim },
    ],
    ['BadChangeScript', { fundingInputs: [coin('i', 'wpkh', 1_002_990n)], changeScript: '', depositFeeSats: '1000', claim }],
    // The zero address, and a word that is wider than an address.
    ['BadClaim', { ...good, claim: '00'.repeat(32) }],
    ['BadClaim', { ...good, claim: `${'00'.repeat(11)}01${'ab'.repeat(20)}` }],
    // Requests the transaction builder cannot build: a Taproot input whose key is no curve
    // point (no point has x = 0), a change script that does not parse, a bare key as the change
    // script, and amounts above Bitcoin's money supply.
    [
      'InputNotSegWit',
      { fundingInputs: [{ ...coin('k', 'tr', 1_001_990n), script: `5120${'00'.repeat(32)}` }], changeScript: '', depositFeeSats: '1000', claim },
    ],
    ['BadChangeScript', { fundingInputs: [coin('l', 'wpkh', 1_002_990n)], changeScript: '4c', depositFeeSats: '1000', claim }],
    ['BadChangeScript', { fundingInputs: [coin('m', 'wpkh', 1_002_990n)], changeScript: `21${bareKey}ac`, depositFeeSats: '1000', claim }],
    ['AmountTooLarge', { fundingInputs: [coin('n', 'wpkh', MAX_MONEY_SATS + 1n)], changeScript: CHANGE_SCRIPT, depositFeeSats: '1000', claim }],
    // A change script too long for its length to fit one byte, even with no change to pay.
    ['BadChangeScript', { ...good, changeScript: 'aa'.repeat(253), claim }],
  ];
  const rejections = cases.map(([error, request]) => {
    let rejected = false;
    try {
      validateRequest(request, RULES);
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error(`The client accepts a request the contract must reject (${error})`);
    return { error, claim: `0x${request.claim}`, request: hex(encodeRequest(request)) };
  });
  // Bytes past the canonical encoding, which `abi.decode` alone would ignore.
  const padded = concatBytes(encodeRequest({ ...good, claim }), new Uint8Array(32));
  if (isCanonicalRequest(padded, claim)) throw new Error('The client takes padded request bytes for canonical ones');
  rejections.push({ error: 'NotCanonical', claim: `0x${claim}`, request: hex(padded) });
  return rejections;
}

/**
 * The messages a committee signs for a batch, three per operator for each request. `ids` are
 * the requests' IDs in the queue, which are also their positions in FIXTURE_REQUESTS.
 */
function batchMessages(committee: Committee, ids: number[]): Uint8Array[] {
  return ids.flatMap((id) => buildTransactionSet(committee, FIXTURE_REQUESTS[id]!, BigInt(id), TX_PARAMS).messages);
}

/** Requests with the messages and deposit transaction ID the transaction builder gives them. */
export function txsetFixture(): Json {
  const committees = ['txset-a', 'txset-b'].map((label) =>
    buildCommittee(Array.from({ length: 5 }, (_, i) => fixtureSigner(label, i).publicKey)),
  );
  const valid = committees.flatMap((committee) =>
    FIXTURE_REQUESTS.map((request, i) => {
      validateRequest(request, RULES);
      const set = buildTransactionSet(committee, request, FIXTURE_IDS[i]!, TX_PARAMS);
      return {
        outputKey: hex(committee.outputKey),
        id: word(FIXTURE_IDS[i]!),
        claim: `0x${request.claim}`,
        request: hex(encodeRequest(request)),
        // The byte order a transaction uses inside an input, which is the display order reversed.
        depositTxid: hex(hexToBytes(set.depositTxid).reverse()),
        claimTxids: set.operators.map((o) => hex(hexToBytes(o.claim.txid).reverse())),
        messages: set.messages.map(hex),
      };
    }),
  );
  return {
    config: txConfig(),
    connectors: committees.map((committee) => connectorFixture(committee.outputKey)),
    valid,
    invalid: invalidRequests(),
    waiting: waitingCases(committees[0]!),
  };
}

// -------------------- Stage 2 transaction set --------------------

/** How many bits a fixture circuit's proof has: two for each proof coin. */
const FIXTURE_PROOF_BITS = 6;
/** How many copies each fixture commit holds, and the position of the one it keeps, for each operator. */
const FIXTURE_COPIES = 3;
const FIXTURE_KEPT = [1, 2, 0, 1, 2];

/**
 * `count` stand-in operators, as many as a request draws, so it draws every one of them, on the
 * settings stage 2 starts with.
 */
function challengeSetParams(count: number): { params: ChallengeSetParams; accounts: string[] } {
  const keys = Array.from({ length: count }, (_, i) => pubSchnorr(tagged(`azad-btc fixture operator ${i}`)));
  return {
    params: {
      depositUnitSats: 5_000_000n,
      coinSats: TAPROOT_DUST_SATS,
      operatorScripts: keys.map((key) => p2tr(key, undefined, REGTEST).script),
      operatorKeys: keys,
      firstWaitBlocks: 288,
      secondWaitBlocks: 1008,
      proofDeadlineBlocks: 2016,
      challengeBurnSats: 15_000n,
      labelHash: 'sha256',
      network: REGTEST,
    },
    accounts: keys.map((_, i) => `0x0000000000000000000000000000000000000a0${i + 1}`),
  };
}

/** A made-up circuit's locks. Only the hashes matter to the transactions. */
function fixtureLocks(operator: number): CircuitLocks {
  const h = (what: string): Uint8Array => tagged(`azad-btc fixture circuit ${operator} ${what}`);
  return {
    labelHashes: Array.from({ length: FIXTURE_PROOF_BITS }, (_, bit): [Uint8Array, Uint8Array] => [h(`label ${bit} 0`), h(`label ${bit} 1`)]),
    keyHash: h('key'),
    cancelHash: h('cancel'),
  };
}

/**
 * One request's stage 2 transactions as the builder makes them, and what a contract needs to work
 * them out: each operator's commit of three copies with its one kept copy's entry, and the products
 * of each output's tweak and the generator. `count` is how many operators the request has: three,
 * the deploy setting, or five, which the paper states (SPEC.md section 12, stage 2 build order
 * step 7l).
 */
export function challengeSetFixture(count = 3): Json {
  const { params, accounts } = challengeSetParams(count);
  const signers = Array.from({ length: 5 }, (_, i) => fixtureSigner('challengeset', i));
  const committee = buildCommittee(signers.map((signer) => signer.publicKey));
  const request: DepositRequest = {
    fundingInputs: [coin('s2-a', 'wpkh', 5_010_000n)],
    changeScript: CHANGE_SCRIPT,
    depositFeeSats: '2000',
    claim: FIXTURE_CLAIM,
  };
  const id = 7n;
  const locks = Array.from({ length: count }, (_, i) => fixtureLocks(i));
  const set = buildChallengeSet(committee, request, id, locks, params);
  const inputOrder = (txid: string): string => hex(hexToBytes(txid).reverse());
  const hint = (output: Parameters<typeof outputHint>[0]): string[] => outputHint(output).map(word);
  const circuits = set.operators.map((op, i) => {
    const junk = (copy: number): Uint8Array => concatBytes(...Array.from({ length: 7 }, (_, w) => tagged(`azad-btc fixture junk ${i} ${copy} ${w}`)));
    const h = (what: string): Uint8Array => tagged(`azad-btc fixture circuit ${i} ${what}`);
    const entry = concatBytes(h('seed'), h('tables'), h('commitments'), ...op.proofCoins.map((coin) => leafHash(coin.leaves[0]!.script)), locks[i]!.cancelHash);
    const entries = Array.from({ length: FIXTURE_COPIES }, (_, copy) => (copy === FIXTURE_KEPT[i] ? entry : junk(copy)));
    return {
      number: 1,
      copies: FIXTURE_COPIES,
      position: FIXTURE_KEPT[i],
      root: hex(merkleRoot(entries)),
      entry: hex(entry),
      entryProof: merkleProof(entries, FIXTURE_KEPT[i]!).map(hex),
      claimConnectorHint: hint(op.claimConnector),
      proofCoinHints: op.proofCoins.map(hint),
      proofConnectorHint: hint(op.proofConnector),
    };
  });
  const spends = challengeSetSpends(set, params, signers, committee);
  const signatures = splitItems(hexToBytes(spends.finalSignatures.slice(2)), 128).map((item) => item.slice(32, 96));
  const record = recordOf(request, set, params.operatorKeys.map((_, i) => i), signatures);
  return {
    config: {
      depositUnit: Number(params.depositUnitSats),
      coinValue: Number(params.coinSats),
      dustLimit: Number(DUST_LIMIT_SATS),
      challengeBurn: Number(params.challengeBurnSats),
      firstWaitBlocks: params.firstWaitBlocks,
      secondWaitBlocks: params.secondWaitBlocks,
      proofDeadlineBlocks: params.proofDeadlineBlocks,
    },
    operators: params.operatorKeys.map((key, i) => ({
      account: accounts[i],
      key: hex(key),
      script: hex(params.operatorScripts[i]!),
      ticketHint: hint(ticketOutput(key)),
      ticketKey: hex(ticketOutput(key).outputKey),
    })),
    outputKey: hex(committee.outputKey),
    id: word(id),
    claim: `0x${request.claim}`,
    request: hex(encodeRequest(request)),
    circuits,
    depositTxid: inputOrder(set.depositTxid),
    claimTxids: set.operators.map((op) => inputOrder(op.claim.txid)),
    proofTxids: set.operators.map((op) => inputOrder(op.proof.txid)),
    quickPayoutTxids: set.operators.map((op) => inputOrder(op.quickPayout.txid)),
    slowPayoutTxids: set.operators.map((op) => inputOrder(op.slowPayout.txid)),
    messages: set.messages.map(hex),
    ...spends,
    recordLeaf: hex(recordLeaf(id, record.record)),
    refusal: refusalOf(record),
    private: privateDeposit(request, id, locks, params, signers, committee),
  };
}

/** The message whose signature is wrong in the fixture's refusal. */
const FIXTURE_BAD_SIGNATURE = 5;

/**
 * A committee's word for a batch of the one request whose blob holds a wrong signature, with byte 40
 * of it flipped, under a record that names it, and the opening that shows it to the portal
 * (ChallengePortal.refuse).
 */
function refusalOf(signed: SignedRecord): Json {
  const prover = blobProver();
  const signatures = Uint8Array.from(signed.signatures);
  const at = FIXTURE_BAD_SIGNATURE * SIGNATURE_SIZE;
  signatures[at + 40]! ^= 0x01;
  const word = batchWord([{ ...signed, record: { ...signed.record, signatures: `0x${bytesToHex(keccak_256(signatures))}` }, signatures }], prover);
  return {
    root: word.root,
    blobHash: word.blobHash,
    index: FIXTURE_BAD_SIGNATURE,
    r: hex(signatures.subarray(at, at + 32)),
    s: hex(signatures.subarray(at + 32, at + 64)),
    opening: hex(blobOpening(prover, word.blob, at, SIGNATURE_SIZE)),
  };
}

/** A claim hash on Aztec's field: its first byte is zero, so it is below the field's modulus. */
const FIXTURE_CLAIM_HASH = `00${bytesToHex(tagged('azad-btc fixture claim hash')).slice(2)}`;

/**
 * The fixture's request as a private one, for zBTC: a claim hash in place of the recipient. Its
 * deposit carries another claim value, so it has a transaction set and signatures of its own, made
 * under nonces of their own.
 */
function privateDeposit(
  publicRequest: DepositRequest,
  id: bigint,
  locks: ReturnType<typeof fixtureLocks>[],
  params: ChallengeSetParams,
  signers: FixtureSigner[],
  committee: Committee,
): Json {
  const request: DepositRequest = { ...publicRequest, claim: FIXTURE_CLAIM_HASH, isPrivate: true };
  const set = buildChallengeSet(committee, request, id, locks, params);
  const { signatures } = signAll(signers, committee, set.messages, 'challengeset private');
  const { record } = recordOf(request, set, params.operatorKeys.map((_, i) => i), signatures);
  return {
    recordLeaf: hex(recordLeaf(id, record)),
    claim: `0x${request.claim}`,
    request: hex(encodeRequest(request)),
    depositTxid: hex(hexToBytes(set.depositTxid).reverse()),
    finalSignatures: hex(concatBytes(...set.messages.map((m, j) => finalSignatureItem(m, signatures[j]!)))),
  };
}

/** A transaction in the form its ID is the hash of: without witnesses. */
function withoutWitnesses(raw: Uint8Array): Uint8Array {
  return RawTx.encode({ ...RawTx.decode(raw), segwitFlag: false, witnesses: undefined });
}

/** A made-up coin that pays a fee. It exists on no chain. */
function feeSource(label: string): FeeSource {
  const secret = tagged(`azad-btc fixture fee coin ${label}`);
  return {
    coin: { txid: bytesToHex(tagged(`azad-btc fixture fee txid ${label}`)), vout: 0, amountSats: 60_000n, script: p2tr(pubSchnorr(secret), undefined, REGTEST).script, secret },
    changeScript: hexToBytes(CHANGE_SCRIPT),
    feeSats: 1_000n,
  };
}

/** The address the fixture's challenge names for the bond. */
const FIXTURE_PAYEE = '0x00000000000000000000000000000000000beef1';

/**
 * The committee's final signatures over the request's messages, in their order, and the spends
 * a portal is shown: every payout, and operator 1's challenge, cancel and timeout. Each spend is
 * without witnesses, the form its ID hashes.
 */
function challengeSetSpends(set: ReturnType<typeof buildChallengeSet>, params: ChallengeSetParams, signers: FixtureSigner[], committee: Committee): Json {
  const { signatures } = signAll(signers, committee, set.messages, 'challengeset');
  const challenge = completedChallenge(set, params, 1, signatures[4]!, feeSource('challenge'), hexToBytes(FIXTURE_PAYEE.slice(2)));
  // The cancel's witness holds the circuit's secret. The fixture circuit has none, and the form
  // without witnesses does not need it.
  const cancel = cancelTx(set, params, 1, new Uint8Array(32), feeSource('cancel'));
  const timeout = timeoutTx(set, params, 1, feeSource('timeout'), 2);
  return {
    finalSignatures: hex(concatBytes(...set.messages.map((m, j) => finalSignatureItem(m, signatures[j]!)))),
    quickPayouts: set.operators.map((op) => hex(op.quickPayout.tx)),
    slowPayouts: set.operators.map((op) => hex(op.slowPayout.tx)),
    payee: FIXTURE_PAYEE,
    challenge: hex(withoutWitnesses(challenge.raw)),
    cancel: hex(withoutWitnesses(cancel.raw)),
    timeout: hex(withoutWitnesses(timeout.raw)),
  };
}

// -------------------- Ceremony --------------------

/** The chain ID of the contract tests, and the address they put the ceremony contract at. */
const TEST_CHAIN_ID = 31337n;
const TEST_CEREMONY = '0xCE00000000000000000000000000000000000001';
const SEATS = 5;
const PLACES = 7;
/** The rank whose key each rank of a ceremony fixture holds: its own, or in the fixture of one key at two places rank 1's at rank 3 too. */
const EACH_ITS_OWN = ownKeys(PLACES);
const ONE_KEY_TWICE = EACH_ITS_OWN.map((rank) => (rank === 3 ? 1 : rank));

type RoundSpec = {
  name: string;
  epoch: number;
  /** Ranks on the committee. */
  committee: number[];
  /** The batch's request IDs, which are also indexes into FIXTURE_REQUESTS, or none for a heartbeat. */
  requests: number[];
  /** Ranks whose nonce is the one they posted in an earlier round, by that round's name. */
  keptNonces?: Record<number, string>;
};

/** Everything signers would post in one round of an epoch's ceremony, for every rank. Each makes nonces of its own, also where two hold one key. */
function ceremonyRound(spec: RoundSpec, held: number[]): Json {
  const signers = held.map((rank) => fixtureSigner(`epoch-${spec.epoch}`, rank));
  const memberKeys = spec.committee.map((rank) => signers[rank]!.publicKey);
  const committee = buildCommittee(memberKeys);
  const order = sortedKeyOrder(memberKeys);
  const agg = keyAggHints(order.map((i) => memberKeys[i]!));
  if (bytesToHex(agg.outputKey) !== bytesToHex(committee.outputKey)) throw new Error('Hints disagree with the MuSig2 library');

  const messages =
    spec.requests.length === 0
      ? [heartbeatMessage(TEST_CHAIN_ID, TEST_CEREMONY, BigInt(spec.epoch))]
      : batchMessages(committee, spec.requests);

  const made = signers.map((signer, rank) =>
    messages.map((_, j) => fixtureNonce(signer, `${spec.keptNonces?.[rank] ?? spec.name}/${j}`, copiesBefore(signers, rank))),
  );
  // The committee's ranks in the order of committee.members, which is the sorted key order.
  const memberRanks = order.map((i) => spec.committee[i]!);
  const partials = new Map<number, Uint8Array[]>();
  const signatures: Uint8Array[] = [];
  messages.forEach((msg, j) => {
    const aggNonce = musig2.nonceAggregate(memberRanks.map((rank) => made[rank]![j]!.public));
    const session = (): musig2.Session => new musig2.Session(aggNonce, committee.members, msg, [committee.tweak], [true]);
    const sigs = memberRanks.map((rank) => session().sign(made[rank]![j]!.secret, signers[rank]!.secretKey));
    memberRanks.forEach((rank, i) => partials.set(rank, [...(partials.get(rank) ?? []), sigs[i]!]));
    const signature = session().partialSigAgg(sigs);
    if (!schnorr.verify(signature, msg, committee.outputKey)) throw new Error('Fixture signature does not verify');
    signatures.push(signature);
  });

  // A batch's committee also signs for the root of its records and for a blob. The ceremony contract
  // takes its word for both, so the tests' are made up.
  const root = tagged(`azad-btc fixture records of ${spec.name}`);
  const blobHash = tagged(`azad-btc fixture blob of ${spec.name}`);
  blobHash[0] = 0x01;
  const wordMessage = batchMessage(TEST_CHAIN_ID, TEST_CEREMONY, BigInt(spec.epoch), `0x${bytesToHex(root)}`, `0x${bytesToHex(blobHash)}`);
  // The word is under the committee's internal key. The same message under the output key, the key of the
  // batch's signatures, is what the contract must refuse as a word. Each is made with nonces of its own,
  // so no fixture nonce signs under two keys.
  const wordOf = (): Json => {
    const members = memberRanks.map((rank) => signers[rank]!);
    const signedUnder = (under: 'output' | 'internal'): string[] => {
      const [signature] = signAll(members, committee, [wordMessage], `${spec.name}/word under the ${under} key`, under).signatures;
      return splitItems(finalSignatureItem(wordMessage, signature!).subarray(32), 32).map(hex);
    };
    return {
      root: hex(root),
      blobHash: hex(blobHash),
      message: hex(wordMessage),
      signature: signedUnder('internal'),
      underOutputKey: signedUnder('output'),
    };
  };

  return {
    epoch: spec.epoch,
    committee: spec.committee,
    sortedRanks: memberRanks,
    hints: agg.hints.map(word),
    outputKey: hex(agg.outputKey),
    // In batch order, which is the order of each signer's nonces and partial signatures.
    messages: messages.map(hex),
    nonces: made.map((perMessage) => hex(concatBytes(...perMessage.map((n) => n.public)))),
    partials: signers.map((_, rank) => hex(concatBytes(...(partials.get(rank) ?? [])))),
    // In increasing order of message, which is the one order the contract takes them in.
    finalItems: hex(finalSignatureItems(messages, signatures)),
    ...(spec.requests.length > 0 ? { word: wordOf() } : {}),
  };
}

/** The rounds the ceremony tests play out. Ranks 0 to 4 are the seats, 5 and 6 the standbys. `held` is the rank whose key each rank holds. */
export function ceremonyFixture(held: number[] = EACH_ITS_OWN): Json {
  const seats = Array.from({ length: SEATS }, (_, i) => i);
  const specs: RoundSpec[] = [
    { name: 'heartbeat', epoch: 1, committee: seats, requests: [] },
    { name: 'batch', epoch: 1, committee: seats, requests: [0, 1] },
    // Rank 2 withheld its partial signatures. Rank 5 steps in with the nonce it already posted.
    {
      name: 'heartbeatWithout2',
      epoch: 1,
      committee: [0, 1, 3, 4, 5],
      requests: [],
      keptNonces: { 5: 'heartbeat', 6: 'heartbeat' },
    },
    // Rank 1 posted a bad partial signature for the batch.
    { name: 'batchWithout1', epoch: 1, committee: [0, 2, 3, 4, 5], requests: [0, 1], keptNonces: { 5: 'batch', 6: 'batch' } },
    // Rank 3 never posted a nonce, so rank 5 is on the committee from the first round.
    {
      name: 'heartbeatMissing3',
      epoch: 1,
      committee: [0, 1, 2, 4, 5],
      requests: [],
      keptNonces: { 0: 'heartbeat', 1: 'heartbeat', 2: 'heartbeat', 4: 'heartbeat', 5: 'heartbeat', 6: 'heartbeat' },
    },
    // Two members were removed one after the other, which uses up both standbys.
    { name: 'heartbeatWithout2And0', epoch: 1, committee: [1, 3, 4, 5, 6], requests: [], keptNonces: { 6: 'heartbeat' } },
    // The batch of a failed epoch 1, signed by the seats of epoch 2.
    { name: 'carriedBatch', epoch: 2, committee: seats, requests: [0, 1] },
    { name: 'secondHeartbeat', epoch: 2, committee: seats, requests: [] },
    // Seats drawn from credit: rank 3 of epoch 2 never posted a nonce, so rank 5 is on the committee
    // from the first on-chain round.
    {
      name: 'secondHeartbeatMissing3',
      epoch: 2,
      committee: [0, 1, 2, 4, 5],
      requests: [],
      keptNonces: { 0: 'secondHeartbeat', 1: 'secondHeartbeat', 2: 'secondHeartbeat', 4: 'secondHeartbeat', 5: 'secondHeartbeat', 6: 'secondHeartbeat' },
    },
  ];
  return {
    chainId: Number(TEST_CHAIN_ID),
    ceremony: TEST_CEREMONY,
    seats: SEATS,
    standbys: PLACES - SEATS,
    config: txConfig(),
    claim: `0x${FIXTURE_CLAIM}`,
    requests: FIXTURE_REQUESTS.slice(0, 3).map((r) => hex(encodeRequest(r))),
    keys: Object.fromEntries(
      [1, 2].map((epoch) => [
        `epoch${epoch}`,
        held.map((rank) => hex(fixtureSigner(`epoch-${epoch}`, rank).publicKey)),
      ]),
    ),
    rounds: Object.fromEntries(specs.map((spec) => [spec.name, ceremonyRound(spec, held)])),
    // Every committee that signs a batch, whose connector key the transaction set must hold
    // before it can derive the messages of an accused partial signature or a mint.
    connectors: specs
      .filter((spec) => spec.requests.length > 0)
      .map((spec) => {
        const signers = held.map((rank) => fixtureSigner(`epoch-${spec.epoch}`, rank));
        return connectorFixture(buildCommittee(spec.committee.map((rank) => signers[rank]!.publicKey)).outputKey);
      }),
  };
}

// -------------------- Bitcoin transactions --------------------

/**
 * Transactions for the contracts' transaction reader, encoded by the client's Bitcoin library:
 * the form without witnesses, the ID in the byte order a transaction uses inside an input, and
 * each output's value and script. The refused ones are a transaction in its witness form and a
 * transaction followed by one more byte.
 */
export function bitcoinTxFixture(): Json {
  const key = musig2.IndividualPubkey(tagged('azad-btc fixture payee'));
  const input = (label: string, finalScriptSig: Uint8Array) => ({
    txid: tagged(`azad-btc fixture prevout ${label}`),
    index: label.length,
    finalScriptSig,
    sequence: 0xfffffffd,
  });
  const signatureScript = concatBytes(Uint8Array.of(0x47), new Uint8Array(71).fill(0x30), Uint8Array.of(0x21), key);
  const transactions = [
    {
      version: 1,
      segwitFlag: false,
      inputs: [input('a', signatureScript), input('bb', new Uint8Array(0))],
      outputs: [
        { amount: 1_000_000n, script: p2pkh(key, REGTEST).script },
        { amount: 0n, script: concatBytes(Uint8Array.of(0x6a, 0x20), tagged('azad-btc fixture tag')) },
        // Every bitcoin there will ever be, which needs all eight bytes of the value.
        { amount: 2_100_000_000_000_000n, script: p2wsh(p2pkh(key, REGTEST), REGTEST).script },
      ],
      lockTime: 500_000,
    },
    {
      version: 3,
      segwitFlag: false,
      inputs: [input('c', new Uint8Array(0))],
      // A script of 300 bytes, whose length takes three bytes to write.
      outputs: [{ amount: 546n, script: new Uint8Array(300).fill(0x51) }],
      lockTime: 0,
    },
  ];
  const valid = transactions.map((tx) => {
    const raw = RawTx.encode(tx);
    return {
      raw: hex(raw),
      txid: hex(sha256(sha256(raw))),
      values: tx.outputs.map((o) => o.amount.toString()),
      scripts: tx.outputs.map((o) => hex(o.script)),
    };
  });
  const first = transactions[0]!;
  const withWitness = RawTx.encode({ ...first, segwitFlag: true, witnesses: [[new Uint8Array(64).fill(0x01)], []] });
  return {
    valid,
    refused: [hex(withWitness), hex(concatBytes(RawTx.encode(first), Uint8Array.of(0)))],
  };
}

/**
 * STUB: the stand-in operators' output scripts and the stub verifier's key, as the deploy
 * script reads them for a local chain. A script does not depend on the Bitcoin network.
 */
export function stubOperatorsConfig(): Json {
  return {
    operatorScripts: TX_PARAMS.operatorScripts.map(hex),
    // The local chain's published development accounts, so a local run can act for each operator.
    operatorAddresses: TX_PARAMS.operatorScripts.map((_, i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: ROLES.firstOperator + i }).address),
    verifierKey: hex(TX_PARAMS.verifierKey),
  };
}

/** How many stand-in operators a local stage 2 run has: more than a request draws, so the draw has a choice. */
const STAGE2_STUB_OPERATORS = 4;

/**
 * STUB: the stand-in operators of a local stage 2 run, as each registers with the transaction
 * set: its Ethereum address, x-only Bitcoin key and Taproot payout script. The ticket keys are the
 * keys the clients build each operator's ticket to, for a check that the transaction set works out
 * the same ones when an operator registers.
 */
export function stubStage2OperatorsConfig(): Json {
  const keys = Array.from({ length: STAGE2_STUB_OPERATORS }, (_, i) => pubSchnorr(stubOperatorSecret(i)));
  return {
    // The first three are stage 1's stand-ins: the same accounts, and keys from the same secrets.
    operatorAddresses: keys.map((_, i) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: ROLES.firstOperator + i }).address),
    operatorKeys: keys.map(hex),
    operatorScripts: stubOperatorScripts(STAGE2_STUB_OPERATORS, REGTEST).map(hex),
    ticketKeys: keys.map((key) => hex(ticketOutput(key).outputKey)),
  };
}

/**
 * Fixture posts carried in blobs, with the openings the contract tests send for them. Each post
 * gives its blob's versioned hash and, under `opening<i>`, the opening of its item i
 * (ISignatureChecks.isInBlob). The posts are the ceremony fixture's own nonces and partial
 * signatures, so they sign and verify as those do:
 * - batchNonces and batchPartials: ranks 0 to 4 of the batch round, item 13.
 * - badPartials: rank 1's partial signatures of the batch round with byte 5 of item 13 flipped.
 * - heartbeatNonce: rank 0's heartbeat nonce. badHeartbeatNonce: rank 6's, with its second point
 *   given x = 5, which no curve point has.
 * - trailing: rank 0's heartbeat nonce, and after it in the blob a nonce that is not two curve
 *   points, past the one message a heartbeat has.
 * - checks: made-up data filling a blob whose element 1 has a top byte that is not zero, with
 *   items at its start, across four elements, and at its end.
 */
export function blobsFixture(ceremony: Json): Json {
  const prover: BlobProver = blobProver();
  const unhex = (s: string): Uint8Array => hexToBytes(s.slice(2));
  const post = (data: Uint8Array, itemSize: number, items: number[]): Json => {
    const blob = encodeBlob(data);
    const out: Json = { blobHash: hex(versionedHash(prover.commitment(blob))) };
    for (const i of items) out[`opening${i}`] = hex(blobOpening(prover, blob, i * itemSize, itemSize));
    return out;
  };
  const { batch, heartbeat } = ceremony.rounds;
  const seats = Array.from({ length: SEATS }, (_, rank) => rank);
  const badPartials = unhex(batch.partials[1]);
  badPartials[13 * 32 + 5]! ^= 0x01;
  const badNonce = unhex(heartbeat.nonces[6]);
  badNonce.fill(0, 34, 66);
  badNonce[65] = 5;

  // The checks blob: chained hashes for data, and a top byte in element 1 that the data skips.
  const data = new Uint8Array(BLOB_DATA_BYTES);
  for (let at = 0, link = tagged('azad-btc/blob-checks'); at < data.length; at += 32, link = sha256(link)) {
    data.set(link.subarray(0, Math.min(32, data.length - at)), at);
  }
  const blob = encodeBlob(data);
  blob[32] = 0x42;
  const checkItem = (offset: number, size: number): Json => ({
    offset,
    item: hex(data.subarray(offset, offset + size)),
    opening: hex(blobOpening(prover, blob, offset, size)),
  });
  return {
    batchNonces: seats.map((rank) => post(unhex(batch.nonces[rank]), 66, [13])),
    batchPartials: seats.map((rank) => post(unhex(batch.partials[rank]), 32, [13])),
    badPartials: post(badPartials, 32, [13]),
    heartbeatNonce: post(unhex(heartbeat.nonces[0]), 66, [0]),
    badHeartbeatNonce: post(badNonce, 66, [0]),
    trailing: post(concatBytes(unhex(heartbeat.nonces[0]), badNonce), 66, [0, 1]),
    checks: {
      blobHash: hex(versionedHash(prover.commitment(blob))),
      start: checkItem(0, 66),
      fourElements: checkItem(59, 66),
      end: checkItem(BLOB_DATA_BYTES - 32, 32),
    },
  };
}

/**
 * Every generated file, by its path from the fixture folder. The last is not a test fixture:
 * stage 1's deploy script reads it, so the contracts are deployed with the operator list the
 * clients build payouts for.
 */
export function allFixtures(): Record<string, Json> {
  const ceremony = ceremonyFixture();
  return {
    'crypto.json': cryptoFixture(),
    'txset.json': txsetFixture(),
    'challengeset.json': challengeSetFixture(),
    'challengeset5.json': challengeSetFixture(5),
    'ceremony.json': ceremony,
    'ceremony-repeated-key.json': ceremonyFixture(ONE_KEY_TWICE),
    'blobs.json': blobsFixture(ceremony),
    'bitcointx.json': bitcoinTxFixture(),
    'stage2-operators.json': stubStage2OperatorsConfig(),
    '../../script/config/stub-operators.json': stubOperatorsConfig(),
  };
}

export const FIXTURE_DIR = here('../contracts/test/fixtures');

export function render(value: Json): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// Run directly: rewrite the fixture files.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [name, value] of Object.entries(allFixtures())) {
    mkdirSync(dirname(`${FIXTURE_DIR}/${name}`), { recursive: true });
    writeFileSync(`${FIXTURE_DIR}/${name}`, render(value));
    console.log(`wrote ${name}`);
  }
}
