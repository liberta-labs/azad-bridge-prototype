// How a completed epoch's committee is read for a deposit that is already on Bitcoin, and which
// record a mint of a deposit carries (src/signedSet.ts). The committee's keys are real ones. The
// chain is made up, and so is everything a request's transactions are worked out from: what is
// tested is where the keys come from and what they are tested against, not the transactions.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { zeroHash, type Hex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordLeaf, type DepositRecord } from '../../src/batchRecords.ts';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import type { BatchedRequest, CeremonyClient, EpochRecord } from '../../src/ceremonyClient.ts';
import { buildCommittee } from '../../src/committee.ts';
import { REGTEST } from '../../src/config.ts';
import type { Evm } from '../../src/evm.ts';
import { verifyDraw } from '../../src/ranking.ts';
import { readSignedStage2, recordToMint, signingRecordOf, type SignedStage2 } from '../../src/signedSet.ts';
import { address, word } from './chain-stand-in.ts';
import { secretKey } from './fixtures.ts';

// A request's transactions and signatures are stand-ins with no messages. The rebuilding of a draw is
// a stand-in too, which says whether it was asked for.
vi.mock('../../src/ranking.ts', async (original) => ({
  ...(await original<typeof import('../../src/ranking.ts')>()),
  verifyDraw: vi.fn(),
}));
vi.mock('../../src/requests.ts', async (original) => ({
  ...(await original<typeof import('../../src/requests.ts')>()),
  decodeRequest: () => ({ claim: '11'.repeat(32) }),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => ({
    addresses: { challengeSet: `0x${'44'.repeat(20)}`, circuitCheck: `0x${'55'.repeat(20)}`, portal: `0x${'66'.repeat(20)}` },
    roster: {},
    params: { depositUnitSats: 5_000_000n, coinSats: 1_000n },
  }),
  readBatch: async () => ({}),
  stage2Request: async () => ({ set: { messages: [] }, operators: [], operatorKeys: [], context: '0x' }),
}));
vi.mock('../../src/depositor.ts', async (original) => ({
  ...(await original<typeof import('../../src/depositor.ts')>()),
  signaturesFor: () => ({ signatures: [], items: new Uint8Array() }),
}));
vi.mock('../../src/batchRecords.ts', async (original) => ({
  ...(await original<typeof import('../../src/batchRecords.ts')>()),
  recordOf: () => ({ id: 21n, record: {}, signatures: new Uint8Array() }),
}));

const EPOCH = 6n;
const REQUEST = 21n;
/** The compressed signing key of each of the draw's four places, best first, hex. */
const KEYS = [0, 1, 2, 3].map((place) => bytesToHex(secp256k1.getPublicKey(secretKey(`place ${place}`), true)));
/** The credits that hold those places. */
const CREDITS = [70n, 71n, 72n, 73n];
/** The committee: the places 0, 1 and 3. */
const MEMBERS = 0b1011n;
const RANKS = [0, 1, 3];
/** The key the contract stored for that committee. */
const STORED: Hex = `0x${bytesToHex(buildCommittee(RANKS.map((rank) => hexToBytes(KEYS[rank]!))).outputKey)}`;

const QUEUED = { id: REQUEST, queueId: 8n, depositor: address('77'), claim: word('11'), data: new Uint8Array() } as BatchedRequest;

/** The epoch as the ceremony's log keeps it: it completed with request 21 in its batch, with every signature checked by the contract. */
const record = (outputKeyX: Hex = STORED): EpochRecord => ({
  epoch: EPOCH,
  batchStart: 20,
  batchCount: 3,
  keptFirst: 0,
  keptCount: 0,
  openFirst: 20,
  completed: { round: 0, members: MEMBERS, end: 660n, outputKeyX, root: zeroHash, blobHash: zeroHash },
});

/** A ceremony whose selection contract shows these check-ins, each a credit and the key it showed. */
function ceremonyWith(checkIns: { credit: bigint; key: string }[], outputKeyX?: Hex): { ceremony: CeremonyClient; asked: string[] } {
  const asked: string[] = [];
  const selection = {
    drawnCredits: async () => {
      asked.push('drawnCredits');
      return CREDITS;
    },
    checkIns: async () => {
      asked.push('checkIns');
      return checkIns.map((made) => ({ credit: made.credit, key: hexToBytes(made.key) }));
    },
  };
  const ceremony = {
    evm: { logs: async () => [] },
    transactions: address('44'),
    selection,
    epochRecord: async () => record(outputKeyX),
    finalItems: async () => new Uint8Array(),
  };
  return { ceremony: ceremony as unknown as CeremonyClient, asked };
}

const everyCheckIn = CREDITS.map((credit, place) => ({ credit, key: KEYS[place]! }));

describe("a completed epoch's committee, read for a deposit that is on Bitcoin", () => {
  beforeEach(() => {
    vi.mocked(verifyDraw).mockReset();
  });

  it("takes each place's key from its check-in, tests them against the key the contract stored, and rebuilds no draw", async () => {
    // The check-ins came in another order than the places.
    const { ceremony, asked } = ceremonyWith([...everyCheckIn].reverse());
    const signed = await readSignedStage2(ceremony, REGTEST, QUEUED, EPOCH, { committee: 'check-ins' });
    expect(signed.committee).toEqual(RANKS);
    expect(signed.outputKeyX).toBe(STORED);
    expect(`0x${bytesToHex(signed.signingCommittee.outputKey)}`).toBe(STORED);
    expect(signed.signingCommittee.members.map((key) => bytesToHex(key)).sort()).toEqual(RANKS.map((rank) => KEYS[rank]!).sort());
    expect(asked).toEqual(['drawnCredits', 'checkIns']);
    expect(verifyDraw).not.toHaveBeenCalled();
  });

  it('refuses keys that do not aggregate to the key the contract stored', async () => {
    // The log shows another key for place 1 than the one the committee's key was made of.
    const { ceremony } = ceremonyWith(everyCheckIn.map((made, place) => (place === 1 ? { ...made, key: KEYS[2]! } : made)));
    await expect(readSignedStage2(ceremony, REGTEST, QUEUED, EPOCH, { committee: 'check-ins' })).rejects.toThrow('not the aggregate');
    // And the contract stored another key than the check-ins' keys make.
    const other = ceremonyWith(everyCheckIn, word('ab'));
    await expect(readSignedStage2(other.ceremony, REGTEST, QUEUED, EPOCH, { committee: 'check-ins' })).rejects.toThrow('not the aggregate');
  });

  it("refuses a committee with a place whose check-in the log does not show", async () => {
    const { ceremony } = ceremonyWith(everyCheckIn.filter((made) => made.credit !== CREDITS[3]));
    await expect(readSignedStage2(ceremony, REGTEST, QUEUED, EPOCH, { committee: 'check-ins' })).rejects.toThrow('names place 3');
  });

  it('rebuilds the draw unless it is told to read the check-ins, as a depositor does before it pays', async () => {
    vi.mocked(verifyDraw).mockResolvedValue({ epoch: EPOCH, credits: CREDITS, keys: KEYS });
    const { ceremony, asked } = ceremonyWith([]);
    const signed = await readSignedStage2(ceremony, REGTEST, QUEUED, EPOCH);
    expect(verifyDraw).toHaveBeenCalledTimes(1);
    expect(verifyDraw).toHaveBeenCalledWith(ceremony.selection, EPOCH);
    expect(asked).toEqual([]);
    expect(signed.committee).toEqual(RANKS);
    // A draw that cannot be rebuilt stops the read: nothing falls back to the check-ins.
    vi.mocked(verifyDraw).mockRejectedValue(new Error('A reveal does not name a claim of its own'));
    await expect(readSignedStage2(ceremonyWith(everyCheckIn).ceremony, REGTEST, QUEUED, EPOCH)).rejects.toThrow('does not name a claim');
  });
});

describe('the epoch that signed for a request', () => {
  it('is the one that completed with the request in its batch, among the records given', () => {
    const failed: EpochRecord = { ...record(), epoch: 5n, completed: undefined };
    const records = [failed, record(), { ...record(), epoch: 7n, batchStart: 23, batchCount: 2 }];
    expect(signingRecordOf(records, 21n)?.epoch).toBe(6n);
    expect(signingRecordOf(records, 24n)?.epoch).toBe(7n);
    expect(signingRecordOf(records, 25n)).toBeUndefined();
    expect(signingRecordOf(records, 21n, 6n)).toBeUndefined();
    expect(signingRecordOf([failed], 21n)).toBeUndefined();
  });
});

describe('the record a mint of a deposit carries', () => {
  const recordWith = (signatures: string): DepositRecord => ({
    claim: word('11'),
    isPrivate: false,
    depositTxid: word('22'),
    operators: `0x${'00'.repeat(28)}`,
    transactions: word('33'),
    signatures: word(signatures),
  });
  /** A request's signed set as far as a mint reads it: its record, and the record's proof where its epoch's root holds it. */
  const signedWith = (signatures: string, proof?: Hex[]): SignedStage2 =>
    ({ requestId: REQUEST, record: { id: REQUEST, record: recordWith(signatures), signatures: new Uint8Array() }, ...(proof ? { proof } : {}) }) as unknown as SignedStage2;
  const leafOf = (signed: SignedStage2): Hex => `0x${bytesToHex(recordLeaf(signed.record.id, signed.record.record))}`;
  /** A chain whose portal holds `checked` as the record it worked out for the request. */
  const evmWith = (checked: Hex): { evm: Evm; asked: unknown[] } => {
    const asked: unknown[] = [];
    const readContract = async ({ address: at, functionName, args }: { address: string; functionName: string; args: unknown[] }): Promise<Hex> => {
      asked.push([at, functionName, ...args]);
      return checked;
    };
    return { evm: { publicClient: { readContract } } as unknown as Evm, asked };
  };
  const PORTAL = address('66');
  const never = async (): Promise<SignedStage2> => {
    throw new Error('The signed set is not read again here');
  };

  it("is the one under the epoch's root, with its proof, while the portal has worked nothing out", async () => {
    const signed = signedWith('aa', [word('01'), word('02')]);
    const { evm, asked } = evmWith(zeroHash);
    expect(await recordToMint(evm, PORTAL, signed, never)).toEqual({ signed, proof: [word('01'), word('02')] });
    expect(asked).toEqual([[PORTAL, 'checkedRecord', REQUEST]]);
    // Without a proof there is no record the portal would take.
    expect(await recordToMint(evm, PORTAL, signedWith('aa'), never)).toBeUndefined();
  });

  it('is the one the portal worked out, with no proof, when that is the one this client read', async () => {
    const signed = signedWith('aa', [word('01')]);
    expect(await recordToMint(evmWith(leafOf(signed)).evm, PORTAL, signed, never)).toEqual({ signed, proof: [] });
  });

  it('is read again when the portal worked out a record with other signatures, and that one mints', async () => {
    const signed = signedWith('aa', [word('01')]);
    const checked = signedWith('bb');
    let reads = 0;
    const readAgain = async (): Promise<SignedStage2> => {
      reads++;
      return checked;
    };
    const mint = await recordToMint(evmWith(leafOf(checked)).evm, PORTAL, signed, readAgain);
    expect(mint).toEqual({ signed: checked, proof: [] });
    expect(mint!.signed).toBe(checked);
    expect(reads).toBe(1);
    // What the chain gives when it is read again is still not the record the portal found: nothing mints yet.
    expect(await recordToMint(evmWith(leafOf(signedWith('cc'))).evm, PORTAL, signed, readAgain)).toBeUndefined();
    expect(reads).toBe(2);
  });
});
