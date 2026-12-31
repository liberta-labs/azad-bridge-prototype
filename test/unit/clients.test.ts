// What the client processes of build step 4 work out from public data, checked without a node.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RawTx } from '@scure/btc-signer';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import {
  encodeAbiParameters,
  encodeEventTopics,
  zeroAddress,
  type AbiEvent,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { BurnRefused } from '../../src/aztecSide.ts';
import { blobOpening, ELEMENT_BYTES, elementPoint, encodeBlob, G1_SIZE, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex, concatBytes, hexToBytes } from '../../src/bytes.ts';
import { aggregate } from '../../src/ceremony.ts';
import { batchIdOf, KEPT_QUEUE, queueIdAt, type CeremonyState, type Protocol } from '../../src/ceremonyClient.ts';
import {
  batchOf,
  committeeOf,
  firstBySender,
  heartbeatSignature,
  isHeartbeatOf,
  isValidNonce,
  isValidPartial,
  keyDataOf,
  messagesOf,
  noncesByMessage,
  offchainNonceTopic,
  offchainPartialTopic,
  partialAccusation,
  placeLabel,
} from '../../src/ceremonyParts.ts';
import { buildCommittee } from '../../src/committee.ts';
import { DUST_LIMIT_SATS, REGTEST, SIGNET } from '../../src/config.ts';
import { ANVIL_CHAIN_ID, ANVIL_MNEMONIC, connectEvm, loadArtifact, NotSentError, UnconfirmedCallError, type Evm } from '../../src/evm.ts';
import { bringAfterSetting, newZbtcId, reason, redactUrls, tokenSetting } from '../../src/clients/common.ts';
import { DepositorClient, type DepositorClientOptions, type DepositResult } from '../../src/clients/depositorClient.ts';
import { loadState, saveState } from '../../src/clients/operatorClient.ts';
import { rankingLimit, submitSolutions } from '../../src/clients/signerClient.ts';
import { WithdrawalCancelledError, WithdrawerClient } from '../../src/clients/withdrawerClient.ts';
import { keyAggHints, NONCE_SIZE, PARTIAL_SIG_SIZE, sortedKeyOrder } from '../../src/hints.ts';
import { isKeyOf, KeyList } from '../../src/keyList.ts';
import { KeyStore } from '../../src/keyStore.ts';
import { grind, mine, targetFor } from '../../src/miner.ts';
import { bitcoinNetworkOf, depositorBitcoinKey, readDeployment, ROLES, writeDeployment } from '../../src/network.ts';
import { tagScript } from '../../src/operatorWallet.ts';
import { PortalClient, WithdrawalStatus } from '../../src/portalClient.ts';
import { encodeRequest, heartbeatMessage } from '../../src/requests.ts';
import type { BitcoinRpc } from '../../src/rpc.ts';
import { creditOf } from '../../src/draw.ts';
import type { ClaimedSolution, DrawnPlace, RevealedSolution } from '../../src/selection.ts';
import { buildTransactionSet } from '../../src/txset.ts';
import { depositor, makeSigners, params, request } from './fixtures.ts';

const CEREMONY: Address = '0x00000000000000000000000000000000000CE4E0';
const PROTOCOL: Protocol = {
  chainId: 31337n,
  ceremony: CEREMONY,
  seats: 5,
  standbys: 2,
  depositUnitSats: params.depositUnitSats,
  ticketSats: params.ticketSats,
  dustLimitSats: DUST_LIMIT_SATS,
  operatorScripts: params.operatorScripts,
  verifierKey: params.verifierKey,
  waitingBlocks: params.waitingBlocks,
  signaturesPerRequest: params.operatorScripts.length * 3,
  stage: 1,
  ticketsPerDeposit: params.operatorScripts.length,
};

/**
 * Seven signers and the draw that names them, best first, each with a list of one key. With `repeated`
 * rank 3 signs with rank 1's key, through a signer of its own.
 */
function ranked(repeated = false) {
  const signers = makeSigners(7, 'ranked');
  if (repeated) signers[3] = makeSigners(2, 'ranked')[1]!;
  const ranking: DrawnPlace[] = signers.map((signer, i) => {
    const miner: Address = `0x${(i % 3).toString(16).padStart(40, '0')}`;
    const list = new KeyList(miner, [signer.publicKey], new Uint8Array(32));
    return {
      solutionHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
      miner,
      keyRoot: list.root,
      claimNumber: BigInt(i + 1),
      credit: creditOf(1n, i),
      key: signer.publicKey,
      shown: list.key(0),
    };
  });
  return { signers, ranking };
}

const stateWith = (overrides: Partial<CeremonyState>): CeremonyState => ({
  openedAt: 0n,
  phaseEnd: 0n,
  batchStart: 0,
  batchCount: 0,
  keptFirst: 0,
  keptCount: 0,
  openFirst: 0,
  round: 1,
  status: 3,
  roundVoid: false,
  removed: 0n,
  nonces: 0n,
  members: 0b11111n,
  signed: 0n,
  called: 0b1111111n,
  ...overrides,
});

describe('grinding in turns', () => {
  const seed = keccak_256(utf8ToBytes('seed'));
  const payout = '0x00000000000000000000000000000000000A11CE';
  const target = targetFor(500n);

  it('finds the solution a single search finds, however the turns are cut', () => {
    const whole = mine({ seed, epoch: 3n, payout, target });
    let next = 0n;
    for (;;) {
      const turn = grind({ seed, epoch: 3n, payout, target, fromNonce: next, tries: 7 });
      if (turn.solution) {
        expect(turn.solution).toEqual(whole);
        expect(turn.next).toBe(whole.nonce + 1n);
        break;
      }
      expect(turn.next).toBe(next + 7n);
      next = turn.next;
    }
  });

  it('carries on past a solution to the next one', () => {
    const first = mine({ seed, epoch: 3n, payout, target });
    const second = grind({ seed, epoch: 3n, payout, target, fromNonce: first.nonce + 1n, tries: 100_000 });
    expect(second.solution!.nonce).toBeGreaterThan(first.nonce);
    expect(second.solution!.hash).toBeLessThan(target);
  });
});

describe('the committee a bitmap names', () => {
  const { signers, ranking } = ranked();

  it('takes the keys of the named ranks, best first', () => {
    const picked = committeeOf(ranking, 0b0111101n);
    expect(picked.ranks).toEqual([0, 2, 3, 4, 5]);
    expect(picked.keys.map(bytesToHex)).toEqual([0, 2, 3, 4, 5].map((rank) => bytesToHex(signers[rank]!.publicKey)));
    expect(bytesToHex(picked.committee.outputKey)).toBe(bytesToHex(buildCommittee(picked.keys).outputKey));
  });

  it('refuses a rank the ranking does not have', () => {
    expect(() => committeeOf(ranking, 1n << 7n)).toThrow(/no rank 7/);
  });

  it('names the rank behind each member, in whatever order the keys sort', () => {
    const picked = committeeOf(ranking, 0b1100111n);
    expect(picked.memberRanks.map((rank) => bytesToHex(signers[rank]!.publicKey))).toEqual(picked.committee.members.map(bytesToHex));
    expect([...picked.memberRanks].sort((a, b) => a - b)).toEqual(picked.ranks);
  });

  it('names both places of a key that two of them hold, each once', () => {
    const twins = ranked(true);
    const picked = committeeOf(twins.ranking, 0b0011111n);
    expect(bytesToHex(picked.keys[1]!)).toBe(bytesToHex(picked.keys[3]!));
    expect([...picked.memberRanks].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    expect(picked.memberRanks.map((rank) => bytesToHex(twins.signers[rank]!.publicKey))).toEqual(picked.committee.members.map(bytesToHex));
    const { sortedRanks, hints } = keyDataOf(picked);
    expect(sortedRanks).toEqual(picked.memberRanks);
    expect(hints).toEqual(keyAggHints(picked.committee.members).hints);
  });

  it('gives every place a name of its own on the relay, also where two hold one key', () => {
    const twins = ranked(true);
    const names = twins.ranking.map((place, rank) => placeLabel(rank, place.key));
    expect(new Set(names).size).toBe(7);
    // The relay takes hex names alone.
    for (const name of names) expect(name).toMatch(/^([0-9a-f]{2})+$/);
    expect(placeLabel(1, twins.ranking[1]!.key).slice(4)).toBe(placeLabel(3, twins.ranking[3]!.key).slice(4));
  });

  it('gives the contract the ranks in sorted-key order, with the hints for those keys', () => {
    const picked = committeeOf(ranking, 0b0011111n);
    const { sortedRanks, hints } = keyDataOf(picked);
    const order = sortedKeyOrder(picked.keys);
    expect(sortedRanks).toEqual(order.map((i) => picked.ranks[i]));
    expect(sortedRanks.map((rank) => bytesToHex(signers[rank]!.publicKey))).toEqual(picked.committee.members.map(bytesToHex));
    expect(hints).toEqual(keyAggHints(picked.committee.members).hints);
  });
});

describe('the messages of a batch', () => {
  const { ranking } = ranked();
  const committee = committeeOf(ranking, 0b11111n).committee;
  const queued = [request(), request({ depositFeeSats: '2000' })].map((r, id) => ({
    id: BigInt(id),
    queueId: BigInt(id),
    depositor: `0x${'d0'.repeat(20)}` as Address,
    claim: `0x${r.claim}` as Hex,
    data: encodeRequest(r),
  }));

  it('is the heartbeat when the batch is empty', () => {
    const messages = messagesOf(PROTOCOL, REGTEST, 9n, [], committee);
    expect(messages.map(bytesToHex)).toEqual([bytesToHex(heartbeatMessage(31337n, CEREMONY, 9n))]);
  });

  it('is every message of every request, in order', () => {
    const batch = batchOf(stateWith({ batchStart: 0, batchCount: 2 }), queued);
    const messages = messagesOf(PROTOCOL, REGTEST, 9n, batch, committee);
    const expected = [request(), request({ depositFeeSats: '2000' })].flatMap((r, id) => buildTransactionSet(committee, r, BigInt(id), params).messages);
    expect(messages.map(bytesToHex)).toEqual(expected.map(bytesToHex));
    expect(messages).toHaveLength(2 * PROTOCOL.signaturesPerRequest);
  });

  it('takes only the requests of the epoch\'s batch from the queue', () => {
    expect(batchOf(stateWith({ batchStart: 1, batchCount: 1 }), queued).map((r) => r.id)).toEqual([1n]);
    expect(batchOf(stateWith({ batchStart: 2, batchCount: 0 }), queued)).toEqual([]);
  });

  it('picks the batch by request ID, so a gap in the event log never shifts another request in', () => {
    const third = { ...queued[1]!, id: 2n, queueId: 2n };
    // The log is missing request 1. The batch stops there and comes out short, which every
    // caller compares with batchCount.
    expect(batchOf(stateWith({ batchStart: 0, batchCount: 3 }), [queued[0]!, third]).map((r) => r.id)).toEqual([0n]);
    // Requests the log returns out of order still come out in order.
    expect(batchOf(stateWith({ batchStart: 0, batchCount: 2 }), [queued[1]!, queued[0]!]).map((r) => r.id)).toEqual([0n, 1n]);
  });
});

describe('the two queues of a batch', () => {
  // A batch of five from ID 10: two from the kept queue at 3, then three from the open queue at 7.
  const state = { batchStart: 10, batchCount: 5, keptFirst: 3, keptCount: 2, openFirst: 7 };

  it("takes the kept queue's requests first, then the open queue's", () => {
    expect([0, 1, 2, 3, 4].map((i) => queueIdAt(state, i))).toEqual([KEPT_QUEUE | 3n, KEPT_QUEUE | 4n, 7n, 8n, 9n]);
  });

  it('gives each queued request of the batch its ID, and none to a request it does not hold', () => {
    expect(batchIdOf(state, KEPT_QUEUE | 3n)).toBe(10n);
    expect(batchIdOf(state, KEPT_QUEUE | 4n)).toBe(11n);
    expect(batchIdOf(state, 7n)).toBe(12n);
    expect(batchIdOf(state, 9n)).toBe(14n);
    expect(batchIdOf(state, KEPT_QUEUE | 5n)).toBeUndefined();
    expect(batchIdOf(state, KEPT_QUEUE | 2n)).toBeUndefined();
    expect(batchIdOf(state, 6n)).toBeUndefined();
    expect(batchIdOf(state, 10n)).toBeUndefined();
  });
});

describe('the stub operator\'s state file', () => {
  it('keeps the payments, claims and payouts it has sent across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'azad-operator-'));
    try {
      const path = join(dir, 'operator-1.json');
      const payment = { withdrawalId: '3', txid: 'aa'.repeat(32), unsigned: '02', raw: '02', sentAtHeight: 120 };
      saveState(path, {
        payments: new Map([[3n, payment]]),
        claims: new Map([['bb'.repeat(32), 121]]),
        payouts: new Map([['bb'.repeat(32), 125]]),
      });
      const back = loadState(path);
      expect(back.payments.get(3n)).toEqual(payment);
      expect(back.claims.get('bb'.repeat(32))).toBe(121);
      expect(back.payouts.get('bb'.repeat(32))).toBe(125);

      // A file written before claims and payouts were kept still loads, with none of either.
      writeFileSync(path, JSON.stringify({ payments: [payment] }));
      const old = loadState(path);
      expect(old.payments.size).toBe(1);
      expect(old.claims.size).toBe(0);
      expect(old.payouts.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts empty with no file', () => {
    const empty = loadState(undefined);
    expect([empty.payments.size, empty.claims.size, empty.payouts.size]).toEqual([0, 0, 0]);
  });
});

describe('a call whose receipt never came', () => {
  it('says the transaction was sent, and names no API key from the node\'s error', () => {
    const err = new UnconfirmedCallError('submit', '0x1234', new Error('Timed out at https://rpc.example/v2/FAKE-API-KEY-123'));
    expect(err).toBeInstanceOf(Error);
    expect(err.hash).toBe('0x1234');
    expect(err.message).toMatch(/^submit was sent as 0x1234/);
    expect(err.message).not.toContain('FAKE-API-KEY-123');
  });
});

describe('the withdrawer', () => {
  it('stops waiting when the withdrawal is cancelled', async () => {
    const portal = {
      requestWithdrawal: async () => 7n,
      withdrawal: async () => ({ status: WithdrawalStatus.Cancelled, reservedUntil: 0n, reservedBy: 0 }),
    } as unknown as PortalClient;
    const bitcoin = { call: async () => 100 } as unknown as BitcoinRpc;
    const client = new WithdrawerClient({ portal, bitcoin, account: mnemonicToAccount(ANVIL_MNEMONIC), pollMs: 10, log: () => {} });
    await expect(
      client.withdraw({ script: new Uint8Array(22), feeSats: 2_000n, signal: AbortSignal.timeout(5_000) }),
    ).rejects.toThrow(/was cancelled/);
  });
});

describe("the user's tool's token", () => {
  it('is the private token unless the setting names the public one', () => {
    expect(tokenSetting('AZAD_DEPOSIT_TOKEN', undefined)).toBe('private');
    expect(tokenSetting('AZAD_DEPOSIT_TOKEN', '')).toBe('private');
    expect(tokenSetting('AZAD_DEPOSIT_TOKEN', ' Private ')).toBe('private');
    expect(tokenSetting('AZAD_WITHDRAWAL_TOKEN', 'PUBLIC')).toBe('public');
    expect(() => tokenSetting('AZAD_WITHDRAWAL_TOKEN', 'abtc')).toThrow(/^AZAD_WITHDRAWAL_TOKEN must be "private" or "public"/);
  });

  it('waits half an hour for an operator to bring a private burn, unless the setting says otherwise', () => {
    expect(bringAfterSetting('AZAD_BRING_AFTER_SECONDS', undefined)).toBe(1_800_000);
    expect(bringAfterSetting('AZAD_BRING_AFTER_SECONDS', ' 90 ')).toBe(90_000);
    expect(bringAfterSetting('AZAD_BRING_AFTER_SECONDS', 'Never')).toBeUndefined();
    expect(() => bringAfterSetting('AZAD_BRING_AFTER_SECONDS', '-5')).toThrow(/^AZAD_BRING_AFTER_SECONDS must be a whole number of seconds or "never"/);
    expect(() => bringAfterSetting('AZAD_BRING_AFTER_SECONDS', '1.5')).toThrow();
  });

  it("names each secret zBTC's client keeps apart, by its kind, the time and a random suffix", () => {
    const at = new Date('2026-12-11T18:30:05.123Z');
    const id = newZbtcId('withdrawal', at);
    expect(id).toMatch(/^withdrawal-20261211T183005Z-[0-9a-f]{6}$/);
    expect(newZbtcId('withdrawal', at)).not.toBe(id);
  });
});

describe('a private deposit', () => {
  const GATE: Address = '0x000000000000000000000000000000000000a7e0';
  const CLAIM_HASH: Hex = `0x00${'ab'.repeat(31)}`;
  const MESSAGE = { key: `0x${'cd'.repeat(32)}` as Hex, index: 42n };
  const MINTED: DepositResult = {
    requestId: 3n,
    epoch: 5n,
    committee: [0, 1, 2, 3, 4],
    depositAddress: 'bcrt1pdeposit',
    depositTxid: 'ef'.repeat(32),
    blockHash: '00'.repeat(32),
    recipient: zeroAddress,
    mintedSats: 5_000_000n,
    mintMessage: MESSAGE,
  };
  const clientWith = (gate: Address | undefined, events: string[]): DepositorClient =>
    new DepositorClient({ portal: { gate: async () => gate } as unknown as PortalClient, pollMs: 1, log: (event: string) => events.push(event) } as unknown as DepositorClientOptions);

  it("requests under the claim hash of a secret zBTC's client keeps, and claims the unit once its message has crossed", async () => {
    const events: string[] = [];
    const client = clientWith(GATE, events);
    const deposit = vi.spyOn(client, 'deposit').mockResolvedValue(MINTED);
    const claims: unknown[][] = [];
    const aztec = {
      newClaim: vi.fn(async () => CLAIM_HASH),
      claim: async (...args: unknown[]): Promise<void> => {
        claims.push(args);
        if (claims.length < 3) throw new Error('the message has not crossed yet');
      },
    };
    const coin = { txid: '11'.repeat(32), vout: 1 };
    const signal = AbortSignal.timeout(5_000);
    expect(await client.depositPrivately({ aztec, claimId: 'deposit-a', coin, signal })).toBe(MINTED);
    expect(aztec.newClaim).toHaveBeenCalledWith('deposit-a');
    expect(deposit).toHaveBeenCalledWith({ coin, claimHash: CLAIM_HASH, signal });
    expect(claims).toEqual(Array.from({ length: 3 }, () => ['deposit-a', MESSAGE.index, MESSAGE.key]));
    expect(events).toEqual(['claim made', 'claiming on Aztec', 'still waiting', 'still waiting', 'claimed on Aztec']);
  });

  it('requests nothing on a deployment with no gate to Aztec', async () => {
    const client = clientWith(undefined, []);
    const deposit = vi.spyOn(client, 'deposit');
    const aztec = { newClaim: vi.fn(async () => CLAIM_HASH), claim: vi.fn(async () => {}) };
    await expect(client.depositPrivately({ aztec, claimId: 'deposit-b', signal: AbortSignal.timeout(5_000) })).rejects.toThrow(/no gate to Aztec/);
    expect(aztec.newClaim).not.toHaveBeenCalled();
    expect(deposit).not.toHaveBeenCalled();
  });
});

/** A stage 2 portal, its gate and its desk, on a chain whose reads and logs a test sets. */
const PORTAL: Address = '0x000000000000000000000000000000000000a0a1';
const GATE: Address = '0x000000000000000000000000000000000000a0a2';
const DESK: Address = '0x000000000000000000000000000000000000a0a3';
const word = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const addressOf = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
/** A log of event `eventName` of `contract`, at `address`, in transaction number `tx`, encoded with the contract's own ABI. */
const eventIn = (tx: number, address: Address, contract: string, eventName: string, args: Record<string, unknown>): Log => {
  const abi = loadArtifact(contract).abi;
  const event = abi.find((e): e is AbiEvent => e.type === 'event' && e.name === eventName)!;
  const indexed = Object.fromEntries(event.inputs.filter((i) => i.indexed).map((i) => [i.name!, args[i.name!]]));
  const plain = event.inputs.filter((i) => !i.indexed);
  const topics = encodeEventTopics({ abi, eventName, args: indexed } as never) as Hex[];
  const data = encodeAbiParameters(plain, plain.map((i) => args[i.name!]) as never);
  return { address, topics, data, transactionHash: word(tx), blockNumber: BigInt(tx), logIndex: 0, removed: false } as unknown as Log;
};
/** A stage 2 portal on a chain that logged `logs` and answers each read from `reads`, a value or a function of the read's arguments. */
const stage2Portal = (logs: Log[], reads: Record<string, unknown> = {}): Promise<PortalClient> => {
  const answers: Record<string, unknown> = { CHALLENGES: addressOf(0xc1), HEADERS: addressOf(0xc2), TOKEN: addressOf(0xc3), AZTEC: GATE, DESK, ...reads };
  const evm = {
    publicClient: {
      readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
        const answer = answers[functionName];
        return typeof answer === 'function' ? (answer as (...a: unknown[]) => unknown)(...(args ?? [])) : answer;
      },
    },
    logs: async (address: Address) => logs.filter((l) => l.address === address),
  } as unknown as Evm;
  return PortalClient.attach(evm, PORTAL);
};

describe("the gate's mint message for a private deposit", () => {
  const minted = (tx: number, id: bigint, depositTxid: Hex): Log =>
    eventIn(tx, PORTAL, 'ChallengePortal', 'Minted', { id, depositTxid, recipient: zeroAddress, amount: 5_000_000n });
  const sent = (tx: number, claimHash: Hex, key: Hex, index: bigint): Log => eventIn(tx, GATE, 'AztecGate', 'MintSent', { claimHash, key, index });
  const txid = (n: number): Uint8Array => hexToBytes(word(n).slice(2));

  it('is the one the gate logged under the claim hash in the transaction that minted the deposit', async () => {
    const portal = await stage2Portal([
      // An earlier message under the same claim hash, from another transaction.
      sent(1, word(0x1a), word(0xee), 6n),
      sent(2, word(0x2b), word(0xbb), 7n),
      minted(2, 1n, word(0xb2)),
      sent(3, word(0x1a), word(0xaa), 8n),
      minted(3, 2n, word(0xa1)),
    ]);
    expect(await portal.gate()).toBe(GATE);
    expect(await portal.mintMessage(txid(0xa1), word(0x1a))).toEqual({ key: word(0xaa), index: 8n });
    expect(await portal.mintMessage(txid(0xb2), word(0x2b))).toEqual({ key: word(0xbb), index: 7n });
    expect(await portal.mintMessage(txid(0xb2), word(0x1a))).toBeUndefined();
    expect(await portal.mintMessage(txid(0xc3), word(0x1a))).toBeUndefined();
  });

  it('is none for a portal with no gate', async () => {
    const portal = await stage2Portal([minted(1, 1n, word(0xa1)), sent(1, word(0x1a), word(0xaa), 8n)], { AZTEC: zeroAddress });
    expect(await portal.gate()).toBeUndefined();
    expect(await portal.mintMessage(txid(0xa1), word(0x1a))).toBeUndefined();
  });
});

describe("a stage 2 portal's withdrawals, which its desk keeps", () => {
  const SCRIPT = `0x5120${'77'.repeat(32)}` as Hex;
  const record = (reserved: boolean) => ({
    owner: zeroAddress,
    fee: 2_000n,
    status: WithdrawalStatus.Open,
    reserved,
    operator: 3,
    deadlineHeight: 812n,
    minTime: 0n,
    deposit: word(0),
    blocked: 0n,
    script: SCRIPT,
    refundHash: word(0x5a),
    secretHash: word(0x5b),
    collected: 0n,
  });

  it('reads a request from the desk, with the Bitcoin height a reservation that holds is due by', async () => {
    const portal = await stage2Portal([], { withdrawal: (id: bigint) => record(id === 1n) });
    expect(portal.desk).toBe(DESK);
    expect(await portal.withdrawal(1n)).toEqual({
      id: 1n,
      owner: zeroAddress,
      feeSats: 2_000n,
      status: WithdrawalStatus.Open,
      reservedUntil: 0n,
      dueHeight: 812n,
      reservedBy: 3,
      claimed: false,
      blocked: 0n,
      script: hexToBytes(SCRIPT.slice(2)),
    });
    expect((await portal.withdrawal(2n)).dueHeight).toBe(0n);
  });

  it("reads payments, private requests and refunds from the desk's and the gate's logs", async () => {
    const portal = await stage2Portal([
      eventIn(1, DESK, 'WithdrawalDesk', 'PrivateWithdrawalRequested', { id: 4n, refundHash: word(0x4a), secretHash: word(0x4b) }),
      eventIn(2, DESK, 'WithdrawalDesk', 'PrivateWithdrawalRequested', { id: 5n, refundHash: word(0x5a), secretHash: word(0x5b) }),
      eventIn(3, DESK, 'WithdrawalDesk', 'WithdrawalPaid', { id: 5n, operator: 3n, paymentTxid: word(0xfa), depositTxid: word(0xde) }),
      // The payment sends request 5's collected bonds back to Aztec, in the same transaction.
      eventIn(3, DESK, 'WithdrawalDesk', 'RefundSent', { id: 5n, amount: 12_500n }),
      eventIn(3, GATE, 'AztecGate', 'RefundSent', { secretHash: word(0x5b), amount: 12_500n, key: word(0x5c), index: 9n }),
      // Request 4's cancel sends its unit back, and another request's refund sits in the same transaction.
      eventIn(4, GATE, 'AztecGate', 'RefundSent', { secretHash: word(0x6b), amount: 5_000_000n, key: word(0x6c), index: 10n }),
      eventIn(4, DESK, 'WithdrawalDesk', 'RefundSent', { id: 4n, amount: 5_000_000n }),
      eventIn(4, GATE, 'AztecGate', 'RefundSent', { secretHash: word(0x4b), amount: 5_000_000n, key: word(0x4c), index: 11n }),
    ]);
    expect(await portal.privateWithdrawalOf(word(0x5a))).toBe(5n);
    expect(await portal.privateWithdrawalOf(word(0x7a))).toBeUndefined();
    expect(await portal.payments()).toEqual(new Map([[5n, { operator: 3, paymentTxid: hexToBytes(word(0xfa).slice(2)) }]]));
    expect(await portal.refunds(5n, word(0x5b))).toEqual([{ amount: 12_500n, key: word(0x5c), index: 9n }]);
    expect(await portal.refunds(4n, word(0x4b))).toEqual([{ amount: 5_000_000n, key: word(0x4c), index: 11n }]);
    expect(await portal.refunds(6n, word(0x6b))).toEqual([]);
  });

  it("sends no private request while the gate's total is short of a unit, since the gate would refuse it", async () => {
    const account = mnemonicToAccount(ANVIL_MNEMONIC);
    const proof = { epoch: 3n, numCheckpointsInEpoch: 1n, leafIndex: 2n, path: [word(1)] };
    const burn = { refundHash: word(0x9a), secretHash: word(0x9b) };
    const portal = await stage2Portal([], { onAztec: 4_999_999n, DEPOSIT_UNIT: 5_000_000n });
    expect(await portal.sentToAztec()).toBe(4_999_999n);
    const refused = portal.requestPrivateWithdrawal(account, hexToBytes(SCRIPT.slice(2)), 2_000n, burn, proof);
    await expect(refused).rejects.toThrow(BurnRefused);
    await expect(refused).rejects.toMatchObject({ onAztecSats: 4_999_999n, unitSats: 5_000_000n });
  });
});

describe('a private withdrawal', () => {
  const account = mnemonicToAccount(ANVIL_MNEMONIC);
  const script = hexToBytes(`5120${'77'.repeat(32)}`);
  const tag = hexToBytes('ab'.repeat(32));
  const PROOF = { epoch: 3n, numCheckpointsInEpoch: 1n, leafIndex: 2n, path: [word(1)] };
  const burnOf = (fee: bigint) => ({ txHash: 'aztec-tx', script: `0x${bytesToHex(script)}` as Hex, fee, refundHash: word(0x9a), secretHash: word(0x9b), cancelKey: word(0x9c) });
  /** A payment of `sats` to the user's script, with the withdrawal's tag. */
  const payment = (sats: bigint): string =>
    bytesToHex(
      RawTx.encode({
        version: 2,
        segwitFlag: false,
        inputs: [{ txid: new Uint8Array(32), index: 0, finalScriptSig: new Uint8Array(0), sequence: 0xffffffff }],
        outputs: [
          { script, amount: sats },
          { script: tagScript(tag), amount: 0n },
        ],
        witnesses: undefined,
        lockTime: 0,
      }),
    );
  /** The user's Bitcoin node: the payment's output to the script, 3 blocks deep under a tip at 105. */
  const bitcoinWith = (sats: bigint): BitcoinRpc =>
    ({
      call: async (method: string, params: unknown[] = []) => {
        if (method === 'getblockcount') return 100;
        if (method === 'gettxout') return params[1] === 0 ? { confirmations: 3, bestblock: 'tip', scriptPubKey: { hex: bytesToHex(script) } } : null;
        if (method === 'getblockheader') return { height: 105 };
        if (method === 'getblockhash') return `block-${String(params[0])}`;
        if (method === 'getrawtransaction') return params[2] === 'block-103' ? payment(sats) : 'wrong block';
        throw new Error(`unexpected ${method}`);
      },
    }) as unknown as BitcoinRpc;
  const fails = <T>(times: number, then: () => T, message: string) => {
    let calls = 0;
    return vi.fn(async (..._args: unknown[]): Promise<T> => {
      if (++calls <= times) throw new Error(message);
      return then();
    });
  };

  it('burns the unit, brings the burn itself when no operator has in time, checks the payment on Bitcoin and claims the bonds sent back to Aztec', async () => {
    let status: number = WithdrawalStatus.Open;
    const withdrawal = vi.fn(async () => {
      const w = { id: 9n, owner: zeroAddress, feeSats: 2_500n, status, reservedUntil: 0n, dueHeight: 700n, reservedBy: 2, claimed: false, blocked: 0n, script };
      status = WithdrawalStatus.Paid;
      return w;
    });
    const portal = {
      gate: async () => GATE,
      privateWithdrawalOf: vi.fn(async () => undefined),
      requestPrivateWithdrawal: fails(1, () => 9n, 'the waiting list moved'),
      withdrawal,
      refunds: fails(1, () => [{ amount: 12_500n, key: word(0x5c), index: 5n }], 'the gate has not logged it yet'),
      payments: async () => new Map([[9n, { operator: 2, paymentTxid: new Uint8Array(32).fill(0x11) }]]),
      depositUnit: async () => 5_000_000n,
      withdrawalTag: async () => tag,
    } as unknown as PortalClient;
    // The burn was made earlier under the same name, with a fee of its own.
    const aztec = {
      burn: vi.fn(async () => burnOf(2_500n)),
      outboxProof: fails(1, () => PROOF, 'the epoch is not proven yet'),
      claimRefund: fails(1, () => undefined, 'the refund has not crossed yet'),
    };
    const events: string[] = [];
    const client = new WithdrawerClient({ portal, bitcoin: bitcoinWith(4_997_500n), account, pollMs: 1, log: (event: string) => events.push(event) });
    // No wait: the tool brings the burn as soon as no operator has.
    const result = await client.withdrawPrivately({ aztec, burnId: 'withdrawal-a', script, feeSats: 2_000n, bringAfterMs: 0, signal: AbortSignal.timeout(5_000) });

    expect(aztec.burn).toHaveBeenCalledWith('withdrawal-a', `0x${bytesToHex(script)}`, 2_000n);
    expect(portal.requestPrivateWithdrawal).toHaveBeenCalledTimes(2);
    expect(portal.requestPrivateWithdrawal).toHaveBeenLastCalledWith(account, script, 2_500n, burnOf(2_500n), PROOF);
    expect(aztec.claimRefund).toHaveBeenLastCalledWith('withdrawal-a', 12_500n, 5n, word(0x5c));
    expect(result).toMatchObject({ withdrawalId: 9n, owner: zeroAddress, operator: 2, blockHash: 'block-103', receivedSats: 4_997_500n, burnId: 'withdrawal-a', refundedSats: 12_500n });
    expect(events).toEqual([
      'burning on Aztec',
      'burned on Aztec',
      'the burn names its own script and fee',
      'still waiting',
      'waiting for an operator to bring the burn',
      'no operator brought the burn: bringing it',
      'request failed, trying again',
      'withdrawal requested',
      'withdrawal reserved',
      'still waiting',
      'claiming a refund on Aztec',
      'still waiting',
      'refunds claimed on Aztec',
      'withdrawal paid',
    ]);
  });

  it('waits for an operator to bring the burn, and with no wait set never sends the request itself', async () => {
    let looks = 0;
    const portal = {
      gate: async () => GATE,
      // The burn reaches the desk at the tool's third look: an operator brought it.
      privateWithdrawalOf: vi.fn(async () => (++looks >= 3 ? 7n : undefined)),
      requestPrivateWithdrawal: vi.fn(),
      withdrawal: async () => ({ id: 7n, owner: zeroAddress, feeSats: 2_000n, status: WithdrawalStatus.Paid, reservedUntil: 0n, dueHeight: 0n, reservedBy: 1, claimed: false, blocked: 0n, script }),
      refunds: async () => [],
      payments: async () => new Map([[7n, { operator: 1, paymentTxid: new Uint8Array(32).fill(0x22) }]]),
      depositUnit: async () => 5_000_000n,
      withdrawalTag: async () => tag,
    } as unknown as PortalClient;
    const aztec = { burn: vi.fn(async () => burnOf(2_000n)), outboxProof: vi.fn(async () => PROOF), claimRefund: vi.fn() };
    const events: string[] = [];
    const client = new WithdrawerClient({ portal, bitcoin: bitcoinWith(4_998_000n), account, pollMs: 1, log: (event: string) => events.push(event) });
    const result = await client.withdrawPrivately({ aztec, burnId: 'withdrawal-d', script, feeSats: 2_000n, signal: AbortSignal.timeout(5_000) });

    expect(result).toMatchObject({ withdrawalId: 7n, operator: 1, receivedSats: 4_998_000n, refundedSats: 0n });
    expect(aztec.outboxProof).toHaveBeenCalledWith('withdrawal-d');
    expect(portal.requestPrivateWithdrawal).not.toHaveBeenCalled();
    expect(events).toContain('waiting for an operator to bring the burn');
    expect(events).not.toContain('no operator brought the burn: bringing it');
  });

  it('stops at once, sending the burn no more, when the gate refuses it', async () => {
    const portal = {
      gate: async () => GATE,
      privateWithdrawalOf: vi.fn(async () => undefined),
      requestPrivateWithdrawal: vi.fn(async () => {
        throw new BurnRefused(0n, 5_000_000n);
      }),
    } as unknown as PortalClient;
    const aztec = { burn: vi.fn(async () => burnOf(2_000n)), outboxProof: vi.fn(async () => PROOF), claimRefund: vi.fn() };
    const events: string[] = [];
    const client = new WithdrawerClient({ portal, bitcoin: bitcoinWith(0n), account, pollMs: 1, log: (event: string) => events.push(event) });
    const withdrawn = client.withdrawPrivately({ aztec, burnId: 'withdrawal-e', script, feeSats: 2_000n, bringAfterMs: 0, signal: AbortSignal.timeout(5_000) });
    await expect(withdrawn).rejects.toThrow(BurnRefused);
    expect(portal.requestPrivateWithdrawal).toHaveBeenCalledTimes(1);
    expect(events).toContain('the gate refused the burn');
    expect(events).not.toContain('request failed, trying again');
  });

  it('carries on a burn that was brought already, and claims the unit back when the request was cancelled', async () => {
    const portal = {
      gate: async () => GATE,
      privateWithdrawalOf: vi.fn(async () => 4n),
      requestPrivateWithdrawal: vi.fn(),
      withdrawal: async () => ({ id: 4n, owner: zeroAddress, feeSats: 2_000n, status: WithdrawalStatus.Cancelled, reservedUntil: 0n, dueHeight: 0n, reservedBy: 0, claimed: false, blocked: 0n, script }),
      refunds: async () => [{ amount: 5_000_000n, key: word(0x4c), index: 11n }],
    } as unknown as PortalClient;
    const aztec = { burn: vi.fn(async () => burnOf(2_000n)), outboxProof: vi.fn(), claimRefund: vi.fn(async () => {}) };
    const client = new WithdrawerClient({ portal, bitcoin: bitcoinWith(0n), account, pollMs: 1, log: () => {} });
    const withdrawn = client.withdrawPrivately({ aztec, burnId: 'withdrawal-b', script, feeSats: 2_000n, signal: AbortSignal.timeout(5_000) });
    await expect(withdrawn).rejects.toThrow(WithdrawalCancelledError);
    await expect(withdrawn).rejects.toMatchObject({ withdrawalId: 4n, refundedSats: 5_000_000n });
    expect(aztec.outboxProof).not.toHaveBeenCalled();
    expect(portal.requestPrivateWithdrawal).not.toHaveBeenCalled();
    expect(aztec.claimRefund).toHaveBeenCalledWith('withdrawal-b', 5_000_000n, 11n, word(0x4c));
  });

  it('burns nothing on a deployment with no gate to Aztec', async () => {
    const portal = { gate: async () => undefined } as unknown as PortalClient;
    const aztec = { burn: vi.fn(), outboxProof: vi.fn(), claimRefund: vi.fn() };
    const client = new WithdrawerClient({ portal, bitcoin: bitcoinWith(0n), account, pollMs: 1, log: () => {} });
    await expect(client.withdrawPrivately({ aztec, burnId: 'withdrawal-c', script, feeSats: 2_000n, signal: AbortSignal.timeout(5_000) })).rejects.toThrow(/no gate to Aztec/);
    expect(aztec.burn).not.toHaveBeenCalled();
  });
});

describe.each([
  ['each place with a key of its own', false],
  ['ranks 1 and 3 with one key', true],
])('checking what signers posted, %s', (_name, repeated) => {
  const { signers, ranking } = ranked(repeated);
  const picked = committeeOf(ranking, 0b0101111n);
  const messages = [keccak_256(utf8ToBytes('m0')), keccak_256(utf8ToBytes('m1'))];

  /** Every ranked signer posts nonces, and the committee's members sign. */
  function signedRound(label: string) {
    const noncePosts = new Map(
      signers.map((signer, rank) => [rank, concatBytes(...messages.map((_, j) => signer.createNonce(`${label}/${rank}/${j}`)))] as const),
    );
    const { publicNonces, aggNonces } = noncesByMessage(picked, noncePosts, messages.length);
    const partialPosts = new Map(
      picked.ranks.map(
        (rank) =>
          [rank, concatBytes(...messages.map((msg, j) => signers[rank]!.sign({ id: `${label}/${rank}/${j}`, committee: picked.committee, msg, under: 'output' }, aggNonces[j]!)))] as const,
      ),
    );
    return { noncePosts, publicNonces, aggNonces, partialPosts };
  }

  it('orders each message\'s nonces the way the committee\'s keys sort', () => {
    const { noncePosts, publicNonces, aggNonces } = signedRound('order');
    for (const [j] of messages.entries()) {
      const expected = picked.memberRanks.map((rank) => noncePosts.get(rank)!.subarray(j * NONCE_SIZE, (j + 1) * NONCE_SIZE));
      expect(new Set(expected.map(bytesToHex)).size).toBe(picked.ranks.length);
      expect(publicNonces[j]!.map(bytesToHex)).toEqual(expected.map(bytesToHex));
      expect(bytesToHex(aggNonces[j]!)).toBe(bytesToHex(musig2.nonceAggregate(expected)));
    }
  });

  it('accepts every honest partial signature, and they combine into a valid signature', () => {
    const { publicNonces, aggNonces, partialPosts } = signedRound('honest');
    for (const [j, msg] of messages.entries()) {
      const partials = picked.memberRanks.map((rank, memberIndex) => {
        const partial = partialPosts.get(rank)!.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE);
        expect(isValidPartial(picked.committee, 'output', msg, aggNonces[j]!, publicNonces[j]!, memberIndex, partial)).toBe(true);
        return partial;
      });
      expect(aggregate(picked.committee, msg, aggNonces[j]!, partials)).toHaveLength(64);
    }
  });

  // Each check works the committee's key and every member's nonce out again in pure JavaScript, which
  // takes seconds beside the other files of a full run.
  it('rejects a changed partial signature, one for another message, another member\'s, and one for no member', () => {
    const { publicNonces, aggNonces, partialPosts } = signedRound('bad');
    const holds = (memberIndex: number, partial: Uint8Array): boolean =>
      isValidPartial(picked.committee, 'output', messages[0]!, aggNonces[0]!, publicNonces[0]!, memberIndex, partial);
    for (const [memberIndex, rank] of picked.memberRanks.entries()) {
      const post = partialPosts.get(rank)!;
      const own = post.subarray(0, PARTIAL_SIG_SIZE);
      expect(holds(memberIndex, own)).toBe(true);
      const changed = Uint8Array.from(own);
      changed[31]! ^= 1;
      expect(holds(memberIndex, changed)).toBe(false);
      expect(holds(memberIndex, post.subarray(PARTIAL_SIG_SIZE, 2 * PARTIAL_SIG_SIZE))).toBe(false);
      expect(holds(memberIndex, new Uint8Array(PARTIAL_SIG_SIZE))).toBe(false);
      // It is good at its member's position alone: not at the next one's, nor at that of a member with the same key.
      const members = picked.committee.members;
      const twin = members.findIndex((key, i) => i !== memberIndex && bytesToHex(key) === bytesToHex(members[memberIndex]!));
      expect(holds((memberIndex + 1) % members.length, own)).toBe(false);
      if (twin >= 0) expect(holds(twin, own)).toBe(false);
      expect(holds(members.length, own)).toBe(false);
    }
  }, 30_000);

  it('marks a message unsignable when a member\'s nonce for it is not two curve points', () => {
    const { noncePosts } = signedRound('unsignable');
    const spoiled = Uint8Array.from(noncePosts.get(2)!);
    // x = 5 for the second point of the second message's nonce: no curve point has it.
    spoiled.fill(0, NONCE_SIZE + 34, 2 * NONCE_SIZE);
    spoiled[2 * NONCE_SIZE - 1] = 5;
    expect(isValidNonce(spoiled.subarray(0, NONCE_SIZE))).toBe(true);
    expect(isValidNonce(spoiled.subarray(NONCE_SIZE))).toBe(false);
    const { aggNonces } = noncesByMessage(picked, new Map([...noncePosts, [2, spoiled]]), messages.length);
    expect(aggNonces[0]).toBeDefined();
    expect(aggNonces[1]).toBeUndefined();
  });

  it('refuses to work from a committee member with no nonce post', () => {
    const { noncePosts } = signedRound('missing');
    noncePosts.delete(picked.ranks[1]!);
    expect(() => noncesByMessage(picked, noncePosts, messages.length)).toThrow(/no nonce post/);
  });

  it('gathers an accusation that opens each item from the blob it was posted in', () => {
    const { noncePosts, partialPosts } = signedRound('accuse');
    const inBlob = (data: Uint8Array) => ({ data, blob: encodeBlob(data) });
    const nonces = new Map([...noncePosts].map(([r, data]) => [r, inBlob(data)]));
    const rank = picked.ranks[2]!;
    // A stand-in for the KZG library: a blob's commitment is its first bytes, so an opening says whose blob it opens.
    const prover: BlobProver = {
      commitment: (blob) => blob.slice(0, G1_SIZE),
      blobProof: () => new Uint8Array(G1_SIZE),
      cellProofs: () => [],
      pointProof: (blob, point) => {
        const k = Array.from({ length: 16 }, (_, i) => i).find((i) => elementPoint(i) === point)!;
        return { proof: new Uint8Array(G1_SIZE), value: blob.subarray(k * ELEMENT_BYTES, (k + 1) * ELEMENT_BYTES) };
      },
    };
    const accusation = partialAccusation(stateWith({ members: 0b0101111n }), picked.ranks, nonces, rank, 1, inBlob(partialPosts.get(rank)!), [], 3, prover);
    expect(accusation.rank).toBe(rank);
    expect(bytesToHex(accusation.s)).toBe(bytesToHex(partialPosts.get(rank)!.subarray(PARTIAL_SIG_SIZE)));
    // The nonces are the committee's, in rank order, for the accused message, and so are their openings.
    expect(bytesToHex(accusation.nonces)).toBe(bytesToHex(concatBytes(...picked.ranks.map((r) => noncePosts.get(r)!.subarray(NONCE_SIZE)))));
    expect(accusation.nonceOpenings.map(bytesToHex)).toEqual(picked.ranks.map((r) => bytesToHex(blobOpening(prover, nonces.get(r)!.blob, NONCE_SIZE, NONCE_SIZE))));
    expect(bytesToHex(accusation.signatureOpening)).toBe(bytesToHex(blobOpening(prover, encodeBlob(partialPosts.get(rank)!), PARTIAL_SIG_SIZE, PARTIAL_SIG_SIZE)));
    // A heartbeat has no request behind its message.
    expect(accusation.request).toHaveLength(0);
  });

  it('tells a miner\'s heartbeat signature from any other bytes', async () => {
    const miner = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 3 });
    const other = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 4 });
    const message = heartbeatMessage(31337n, miner.address, 5n);
    const signature = await heartbeatSignature(miner, message);
    expect(signature).toHaveLength(64);
    expect(await isHeartbeatOf(miner.address, message, signature)).toBe(true);
    expect(await isHeartbeatOf(other.address, message, signature)).toBe(false);
    expect(await isHeartbeatOf(miner.address, heartbeatMessage(31337n, miner.address, 6n), signature)).toBe(false);
    for (const at of [0, 32, 63]) {
      const changed = Uint8Array.from(signature);
      changed[at]! ^= 0x80;
      expect(await isHeartbeatOf(miner.address, message, changed)).toBe(false);
    }
    expect(await isHeartbeatOf(miner.address, message, new Uint8Array(64))).toBe(false);
    expect(await isHeartbeatOf(miner.address, message, signature.subarray(1))).toBe(false);
  });
});

describe('the relay topics of an epoch', () => {
  it('are apart for every chain, contract and epoch', () => {
    const other: Protocol = { ...PROTOCOL, ceremony: '0x00000000000000000000000000000000000CE4E1' };
    const topics = [
      offchainNonceTopic(PROTOCOL, 1n),
      offchainPartialTopic(PROTOCOL, 1n),
      offchainNonceTopic(PROTOCOL, 2n),
      offchainNonceTopic(other, 1n),
      offchainNonceTopic({ ...PROTOCOL, chainId: 560048n }, 1n),
    ];
    expect(new Set(topics).size).toBe(topics.length);
  });

  it('count each sender\'s first message only', () => {
    // Each post carries the signature of the key in the name it goes under, as a reader needs it to.
    const signers = makeSigners(2, 'sender');
    const name = (rank: number): string => placeLabel(rank, signers[rank]!.publicKey);
    const post = (rank: number, payload: string) => signers[rank]!.signPost({ topic: 't', sender: name(rank), payload });
    const first = firstBySender([post(0, '01'), post(1, '02'), post(0, '03')]);
    expect([...first].map(([sender, payload]) => [sender, bytesToHex(payload)])).toEqual([
      [name(0), '01'],
      [name(1), '02'],
    ]);
  });
});

describe('splitting the depositor\'s coins', () => {
  const d = depositor();
  const script = bytesToHex(d.wallet(REGTEST).script);
  const coin = (vout: number, amountSats: string) => ({ txid: 'bb'.repeat(32), vout, amountSats, script });

  it('makes the asked number of coins of the asked size, with the rest as change', () => {
    const { raw, txid } = d.splitCoins([coin(0, '2000000'), coin(1, '1500000')], 3, 1_001_000n, 1_000n, REGTEST);
    const tx = RawTx.decode(raw);
    expect(tx.inputs).toHaveLength(2);
    expect(tx.outputs.map((o) => o.amount)).toEqual([1_001_000n, 1_001_000n, 1_001_000n, 496_000n]);
    for (const output of tx.outputs) expect(bytesToHex(output.script)).toBe(script);
    expect(txid).toMatch(/^[0-9a-f]{64}$/);
  });

  it('leaves change below the dust limit to the fee', () => {
    const { raw } = d.splitCoins([coin(0, '2003100')], 2, 1_001_000n, 1_000n, REGTEST);
    expect(RawTx.decode(raw).outputs.map((o) => o.amount)).toEqual([1_001_000n, 1_001_000n]);
  });

  it('refuses coins that do not cover the split, and coins of another wallet', () => {
    expect(() => d.splitCoins([coin(0, '2002999')], 2, 1_001_000n, 1_000n, REGTEST)).toThrow(/do not cover/);
    expect(() => d.splitCoins([{ ...coin(0, '5000000'), script: bytesToHex(params.operatorScripts[0]!) }], 2, 1_001_000n, 1_000n, REGTEST)).toThrow(/not in the depositor's wallet/);
    expect(() => d.splitCoins([coin(0, '5000000')], 0, 1_001_000n, 1_000n, REGTEST)).toThrow(/at least 1/);
  });
});

describe('a client\'s settings', () => {
  const evmOn = (id: number): Evm => ({ chain: { id, name: `chain ${id}` } }) as unknown as Evm;

  it('gives every part of a run its own account', () => {
    const fixed = [ROLES.funder, ROLES.helper, ROLES.depositor, ROLES.headerRelayer];
    expect(new Set(fixed).size).toBe(fixed.length);
    // The miners follow the fixed parts, so adding a miner never takes another part's account.
    expect(ROLES.firstMiner).toBeGreaterThan(Math.max(...fixed));
  });

  it('pairs a local chain with regtest, and Hoodi or Sepolia with signet or the testnet4 the settings name', () => {
    expect(bitcoinNetworkOf(evmOn(11155111), {})).toEqual({ name: 'signet', params: SIGNET });
    expect(bitcoinNetworkOf(evmOn(11155111), { AZAD_BITCOIN_NETWORK: 'testnet4' })).toEqual({ name: 'testnet4', params: SIGNET });
    expect(bitcoinNetworkOf(evmOn(ANVIL_CHAIN_ID), {})).toEqual({ name: 'regtest', params: REGTEST });
    expect(bitcoinNetworkOf(evmOn(ANVIL_CHAIN_ID), { AZAD_BITCOIN_NETWORK: 'testnet4' })).toEqual({ name: 'regtest', params: REGTEST });
    expect(bitcoinNetworkOf(evmOn(560048), {})).toEqual({ name: 'signet', params: SIGNET });
    expect(bitcoinNetworkOf(evmOn(560048), { AZAD_BITCOIN_NETWORK: 'signet' })).toEqual({ name: 'signet', params: SIGNET });
    // Testnet4 shares signet's address parameters.
    expect(bitcoinNetworkOf(evmOn(560048), { AZAD_BITCOIN_NETWORK: 'testnet4' })).toEqual({ name: 'testnet4', params: SIGNET });
    expect(() => bitcoinNetworkOf(evmOn(560048), { AZAD_BITCOIN_NETWORK: 'testnet3' })).toThrow(/"signet" or "testnet4"/);
    expect(() => bitcoinNetworkOf(evmOn(560048), { AZAD_BITCOIN_NETWORK: 'main' })).toThrow(/"signet" or "testnet4"/);
  });

  it('derives the depositor\'s Bitcoin key from the run\'s seed phrase', () => {
    const local = depositorBitcoinKey(evmOn(ANVIL_CHAIN_ID));
    expect(local).toHaveLength(32);
    expect(bytesToHex(depositorBitcoinKey(evmOn(ANVIL_CHAIN_ID)))).toBe(bytesToHex(local));
    const phrase = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    const testnet = depositorBitcoinKey(evmOn(560048), { AZAD_SEED_PHRASE: phrase });
    expect(bytesToHex(testnet)).not.toBe(bytesToHex(local));
    expect(() => depositorBitcoinKey(evmOn(560048), {})).toThrow(/seed phrase is needed/);
  });

  it('keeps a deployment record a client can read back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'azad-deployment-'));
    try {
      const path = join(dir, 'nested', 'deployment.json');
      const record = { network: 'anvil', chainId: 31337, fromBlock: 12, ceremony: CEREMONY, portal: '0x00000000000000000000000000000000000904A1' as Address };
      writeDeployment(path, record);
      expect(readDeployment(path)).toEqual(record);
      // The deploy script's record has more fields, which a client does not need.
      writeFileSync(path, JSON.stringify({ ...record, selection: CEREMONY, token: CEREMONY }));
      expect(readDeployment(path)).toEqual(record);
      writeFileSync(path, JSON.stringify({ network: 'anvil', chainId: 31337, ceremony: CEREMONY }));
      expect(() => readDeployment(path)).toThrow(/does not name/);
      expect(() => readDeployment(join(dir, 'missing.json'))).toThrow(/No deployment record/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('what a client reports when a node fails', () => {
  it('names a URL by its origin alone, so no API key or password reaches a log', () => {
    expect(redactUrls('URL: https://eth-hoodi.g.alchemy.com/v2/FAKE-API-KEY-123 failed')).toBe(
      'URL: https://eth-hoodi.g.alchemy.com/… failed',
    );
    expect(redactUrls('at http://user:secret@127.0.0.1:18443/wallet/depositor')).toBe('at http://127.0.0.1:18443/…');
    expect(redactUrls('https://rpc.example?apikey=FAKE')).toBe('https://rpc.example/…');
    // A URL with nothing after the host carries no key, so it stays as it is.
    expect(redactUrls('http://127.0.0.1:8545')).toBe('http://127.0.0.1:8545');
    expect(reason(new Error('fetch failed for https://rpc.example/v2/FAKE-API-KEY-123'))).toBe('fetch failed for https://rpc.example/…');
  });

  it('keeps the key out of the error when the node does not answer', async () => {
    const url = 'http://127.0.0.1:9/v2/FAKE-API-KEY-123';
    const err = await connectEvm({ url, fromBlock: 0n }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/not reachable at http:\/\/127\.0\.0\.1:9\/…/);
    expect(err?.message).not.toContain('FAKE-API-KEY-123');
  }, 30_000);
});

describe('submitting solutions in two parts', () => {
  const account = mnemonicToAccount(ANVIL_MNEMONIC);
  const CLAIM_BLOCK = 12n;
  const WINDOW = 3;

  /**
   * A stand-in for the selection contract that records each call in order, and the roots of each
   * reveal. `fail` is the error its reveal throws, if any.
   */
  function selectionWhere(fail?: Error) {
    const calls: string[] = [];
    const roots: Hex[] = [];
    const selection = {
      claim: async (from: HDAccount, epoch: bigint, solutions: ClaimedSolution[]) => {
        calls.push(`claim ${from.address} ${epoch} ${solutions.map((s) => `${s.nonce}:${s.payout}`).join(' ')}`);
        return CLAIM_BLOCK;
      },
      waitPast: async (block: bigint) => {
        calls.push(`wait past ${block}`);
      },
      reveal: async (from: HDAccount, epoch: bigint, solutions: RevealedSolution[]) => {
        calls.push(`reveal ${from.address} ${epoch} ${solutions.map((s) => `${s.nonce}:${s.payout}`).join(' ')}`);
        roots.push(...solutions.map((s) => s.keyRoot));
        if (fail) throw fail;
      },
    };
    return { selection, calls, roots };
  }

  it('claims every solution in one call for its own address, waits past it, and reveals them in one', async () => {
    const { selection, calls } = selectionWhere();
    const events: string[] = [];
    await submitSolutions(selection, account, 1n, [42n, 57n], KeyStore.inMemory(), WINDOW, (event) => events.push(event));
    expect(calls).toEqual([
      `claim ${account.address} 1 42:${account.address} 57:${account.address}`,
      `wait past ${CLAIM_BLOCK}`,
      `reveal ${account.address} 1 42:${account.address} 57:${account.address}`,
    ]);
    expect(events).toEqual(['solutions claimed', 'solutions revealed']);
  });

  it('registers a fresh list for each solution, with a key for each draw its credit counts in', async () => {
    const { selection, roots } = selectionWhere();
    const keys = KeyStore.inMemory();
    await submitSolutions(selection, account, 1n, [42n, 43n], keys, WINDOW, () => {});
    expect(new Set(roots).size).toBe(2);
    expect(keys.entries().map((entry) => entry.root)).toEqual(roots);
    const shown = [2n, 3n, 4n].map((epoch) => keys.shown(roots[0]!, epoch)!);
    expect(new Set(shown.map((key) => key.x)).size).toBe(WINDOW);
    expect(shown.every((key, position) => isKeyOf({ miner: account.address, keyRoot: roots[0]! }, WINDOW, position, key))).toBe(true);
    expect(keys.shown(roots[0]!, 1n)).toBeUndefined();
    expect(keys.shown(roots[0]!, 5n)).toBeUndefined();
  });

  it('holds the lists before their roots go out', async () => {
    const { selection } = selectionWhere();
    const keys = KeyStore.inMemory();
    const heldAtReveal: boolean[] = [];
    const watched = {
      ...selection,
      reveal: async (...args: Parameters<typeof selection.reveal>) => {
        heldAtReveal.push(...args[2].map((s) => keys.has(s.keyRoot)));
      },
    };
    await submitSolutions(watched, account, 1n, [42n, 57n], keys, WINDOW, () => {});
    expect(heldAtReveal).toEqual([true, true]);
  });

  it('gives up solutions whose claim fails, without revealing them', async () => {
    const { selection, calls } = selectionWhere();
    selection.claim = async () => {
      throw new Error('Selection__MiningClosed');
    };
    const keys = KeyStore.inMemory();
    const events: string[] = [];
    await submitSolutions(selection, account, 1n, [42n], keys, WINDOW, (event) => events.push(event));
    expect(calls).toEqual([]);
    expect(keys.size).toBe(0);
    expect(events).toEqual(['claims not accepted']);
  });

  it('deletes the lists of a reveal that was never sent, and keeps those of one that failed any other way', async () => {
    // Refused at its estimate: no transaction of it reached a node, so its roots went nowhere.
    const refused = selectionWhere(new NotSentError('reveal', new Error('Selection__NotRanked')));
    const dropped = KeyStore.inMemory();
    const events: string[] = [];
    await submitSolutions(refused.selection, account, 1n, [42n, 57n], dropped, WINDOW, (event) => events.push(event));
    expect(refused.roots).toHaveLength(2);
    expect(dropped.size).toBe(0);
    expect(events).toEqual(['solutions claimed', 'reveal not accepted']);

    // A failure after the hand-over, such as a revert in a block the chain may still replace.
    const failed = selectionWhere(new Error('Selection__NotRanked'));
    const kept = KeyStore.inMemory();
    const later: string[] = [];
    await submitSolutions(failed.selection, account, 1n, [42n, 57n], kept, WINDOW, (event) => later.push(event));
    expect(kept.entries().map((entry) => entry.root)).toEqual(failed.roots);
    expect(later).toEqual(['solutions claimed', 'reveal outcome unknown']);
  });

  it('waits for its hold before the claim and again before the reveal', async () => {
    const { selection, calls } = selectionWhere();
    const sentBeforeHold: number[] = [];
    await submitSolutions(selection, account, 1n, [42n], KeyStore.inMemory(), WINDOW, () => {}, async () => {
      sentBeforeHold.push(calls.length);
    });
    expect(sentBeforeHold).toEqual([0, 2]);
  });

  it('sends nothing while its hold has not let go', async () => {
    const { selection, calls } = selectionWhere();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const done = submitSolutions(selection, account, 1n, [42n], KeyStore.inMemory(), WINDOW, () => {}, () => held);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
    release();
    await done;
    expect(calls).toHaveLength(3);
  });

  it('keeps the lists of a reveal whose receipt never came, since it can still land', async () => {
    const { selection, roots } = selectionWhere(new UnconfirmedCallError('reveal', '0x12', new Error('timed out')));
    const keys = KeyStore.inMemory();
    await submitSolutions(selection, account, 1n, [42n, 57n], keys, WINDOW, () => {});
    expect(keys.entries().map((entry) => entry.root)).toEqual(roots);
  });
});

describe('the hash a new solution must beat', () => {
  const TARGET = 1000n;

  it("is the difficulty's target while solutions are fewer than places", () => {
    expect(rankingLimit([10n, 20n], [30n], 4, TARGET)).toBe(TARGET);
  });

  it("is the last place's, with the client's own solutions on their way counted in", () => {
    expect(rankingLimit([10n, 20n, 40n], [], 3, TARGET)).toBe(40n);
    expect(rankingLimit([10n, 20n, 40n], [30n], 3, TARGET)).toBe(30n);
    expect(rankingLimit([10n], [50n, 30n, 20n], 3, TARGET)).toBe(30n);
  });

  it('counts a solution that is already ranked once', () => {
    expect(rankingLimit([10n, 20n, 40n], [20n, 10n], 3, TARGET)).toBe(40n);
  });
});
