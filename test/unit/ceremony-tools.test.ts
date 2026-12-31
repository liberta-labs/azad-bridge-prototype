// Unit tests for the pieces the signers use around the ceremony contract: Merkle proofs
// over a post, the hints the contract confirms, the request encoding, and the relay.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes, hexToBytes } from '../../src/bytes.ts';
import { ranksOf } from '../../src/ceremonyClient.ts';
import { firstBySender, placeLabel } from '../../src/ceremonyParts.ts';
import { buildCommittee } from '../../src/committee.ts';
import { DUST_LIMIT_SATS } from '../../src/config.ts';
import { finalSignatureItem, finalSignatureItems, keyAggCoefficients, keyAggHints, keyY, sortedKeyOrder } from '../../src/hints.ts';
import { merkleProof, merkleRoot, splitItems } from '../../src/merkle.ts';
import { isSignedPost, postDigest, RELAY_TIMEOUT_MS, RelayChannel, RelayServer, type ChannelMessage } from '../../src/relay.ts';
import {
  claimForRecipient,
  decodeRequest,
  encodeRequest,
  heartbeatMessage,
  isCanonicalRequest,
  MAX_MONEY_SATS,
  recipientOfClaim,
  requestHash,
  validateRequest,
  AZTEC_MAX_FIELD_VALUE,
} from '../../src/requests.ts';
import { Signer } from '../../src/signer.ts';
import { buildTransactionSet, type DepositRequest } from '../../src/txset.ts';
import { allFixtures, FIXTURE_DIR, FIXTURE_REQUESTS, fixtureSigner, render, TX_PARAMS } from '../contract-fixtures.ts';
import { REQUEST_ID, makeSigners } from './fixtures.ts';

/** Recomputes a root from a leaf and its proof, the way the contract's MerkleLib does. */
function rootFromProof(item: Uint8Array, index: number, count: number, proof: Uint8Array[]): Uint8Array {
  let node = keccak_256(item);
  let used = 0;
  while (count > 1) {
    if (index !== count - 1 || count % 2 === 0) {
      const sibling = proof[used++]!;
      node = index % 2 === 0 ? keccak_256(concatBytes(node, sibling)) : keccak_256(concatBytes(sibling, node));
    }
    index = Math.floor(index / 2);
    count = Math.ceil(count / 2);
  }
  expect(used).toBe(proof.length);
  return node;
}

describe('merkle proofs over a post', () => {
  /** `count` different items of `size` bytes, up to 96 bytes each. */
  const items = (count: number, size: number): Uint8Array[] =>
    Array.from({ length: count }, (_, i) =>
      concatBytes(keccak_256(Uint8Array.of(i, 1)), keccak_256(Uint8Array.of(i, 2)), keccak_256(Uint8Array.of(i, 3))).subarray(0, size),
    );

  it('proves every item of every list shape', () => {
    for (let count = 1; count <= 17; count++) {
      const list = items(count, 66);
      const root = merkleRoot(list);
      for (let index = 0; index < count; index++) {
        expect(bytesToHex(rootFromProof(list[index]!, index, count, merkleProof(list, index)))).toBe(bytesToHex(root));
      }
    }
  });

  it('is the hash of the item for a single item, and of both leaves for two', () => {
    const [a, b] = items(2, 32);
    expect(bytesToHex(merkleRoot([a!]))).toBe(bytesToHex(keccak_256(a!)));
    expect(bytesToHex(merkleRoot([a!, b!]))).toBe(bytesToHex(keccak_256(concatBytes(keccak_256(a!), keccak_256(b!)))));
    expect(merkleProof([a!], 0)).toEqual([]);
  });

  it('cuts a post into items and refuses a ragged one', () => {
    expect(splitItems(new Uint8Array(132), 66)).toHaveLength(2);
    expect(() => splitItems(new Uint8Array(100), 66)).toThrow();
    expect(() => splitItems(new Uint8Array(0), 66)).toThrow();
    expect(() => merkleProof(items(3, 32), 3)).toThrow();
  });
});

describe('hints for the on-chain key aggregation', () => {
  const keys = Array.from({ length: 5 }, () => new Signer().publicKey);

  it('reproduces the keys the MuSig2 library derives', () => {
    const committee = buildCommittee(keys);
    const hints = keyAggHints(committee.members);
    expect(bytesToHex(hints.internalKey)).toBe(bytesToHex(committee.internalKey));
    expect(bytesToHex(hints.outputKey)).toBe(bytesToHex(committee.outputKey));
    // Two words per key, then two for the tweak.
    expect(hints.hints).toHaveLength(2 * keys.length + 2);
    expect(hints.keys).toHaveLength(33 * keys.length);
  });

  it('gives the second key of the list a coefficient of one', () => {
    const committee = buildCommittee(keys);
    const coefficients = keyAggCoefficients(committee.members);
    expect(coefficients[1]).toBe(1n);
    expect(coefficients.filter((c) => c === 1n)).toHaveLength(1);
  });

  it('gives every copy of the second distinct key a coefficient of one, and no copy of a key that is alone', () => {
    const [a, b, c] = buildCommittee(keys).members as [Uint8Array, Uint8Array, Uint8Array];
    expect(keyAggCoefficients([a, b, b, c]).map((k) => k === 1n)).toEqual([false, true, true, false]);
    expect(keyAggCoefficients([a, a, b, c]).map((k) => k === 1n)).toEqual([false, false, true, false]);
    const alone = keyAggCoefficients([a, a, a]);
    expect(alone).not.toContain(1n);
    expect(new Set(alone).size).toBe(1);
  });

  it('matches the MuSig2 library where members hold one key', () => {
    const [a, b, c] = keys as [Uint8Array, Uint8Array, Uint8Array];
    for (const held of [[a, a], [a, b, b], [a, a, b], [a, b, c, c], [a, a, b, b], [a, a, a]]) {
      const committee = buildCommittee(held);
      const hints = keyAggHints(committee.members);
      expect(bytesToHex(hints.internalKey)).toBe(bytesToHex(committee.internalKey));
      expect(bytesToHex(hints.outputKey)).toBe(bytesToHex(committee.outputKey));
    }
  });

  it('orders keys the way BIP-327 sorts them', () => {
    const committee = buildCommittee(keys);
    const order = sortedKeyOrder(keys);
    expect(order.map((i) => bytesToHex(keys[i]!))).toEqual(committee.members.map(bytesToHex));
  });

  it('keeps equal keys in the order they came in', () => {
    const [a, b] = buildCommittee(keys).members as [Uint8Array, Uint8Array];
    expect(sortedKeyOrder([b, a, b, a, b])).toEqual([1, 3, 0, 2, 4]);
  });

  it('finds the y coordinate a compressed key stands for', () => {
    for (const key of keys) {
      const y = keyY(key);
      expect(Number(y & 1n) + 2).toBe(key[0]);
      const other = Uint8Array.from(key);
      other[0]! ^= 1;
      expect(keyY(other)).not.toBe(y);
      expect(bytesToHex(secp256k1.Point.fromBytes(key).toBytes(false).subarray(33))).toBe(y.toString(16).padStart(64, '0'));
    }
    expect(() => keyY(new Uint8Array(33).fill(5))).toThrow();
  });

  it('adds the even y of R to a final signature', () => {
    const secret = keccak_256(Uint8Array.of(7));
    const msg = keccak_256(Uint8Array.of(8));
    const signature = schnorr.sign(msg, secret);
    const item = finalSignatureItem(msg, signature);
    expect(item).toHaveLength(128);
    expect(bytesToHex(item.subarray(0, 32))).toBe(bytesToHex(msg));
    expect(bytesToHex(item.subarray(32, 96))).toBe(bytesToHex(signature));
    expect(item[127]! & 1).toBe(0);
    expect(() => finalSignatureItem(msg.subarray(1), signature)).toThrow();
  });

  it('puts final signatures in increasing order of message, whatever order they are given in', () => {
    const secret = keccak_256(Uint8Array.of(7));
    const messages = [3, 250, 1, 77, 9].map((n) => keccak_256(Uint8Array.of(n)));
    const signatures = messages.map((msg) => schnorr.sign(msg, secret));
    const items = splitItems(finalSignatureItems(messages, signatures), 128);
    const sorted = messages.map(bytesToHex).sort();
    // Hex of equal length sorts the way the contract compares the 32-byte words.
    expect(items.map((item) => bytesToHex(item.subarray(0, 32)))).toEqual(sorted);
    // Each signature stays with its own message.
    for (const item of items) {
      const at = messages.findIndex((msg) => bytesToHex(msg) === bytesToHex(item.subarray(0, 32)));
      expect(bytesToHex(item.subarray(32, 96))).toBe(bytesToHex(signatures[at]!));
    }
    const reversed = finalSignatureItems([...messages].reverse(), [...signatures].reverse());
    expect(bytesToHex(reversed)).toBe(bytesToHex(concatBytes(...items)));
    expect(() => finalSignatureItems(messages, signatures.slice(1))).toThrow(/one signature per message/);
  });
});

describe('deposit requests as the contract takes them', () => {
  // One deposit unit and three operator tickets of 330 sats.
  const rules = { depositCostSats: 1_000_990n, dustLimitSats: DUST_LIMIT_SATS };

  it('round-trips through the encoding', () => {
    for (const request of FIXTURE_REQUESTS) {
      // A request names its token, the public one unless it says otherwise.
      expect(decodeRequest(encodeRequest(request), `0x${request.claim}`)).toEqual({ ...request, isPrivate: request.isPrivate ?? false });
      const privateRequest = { ...request, isPrivate: true };
      expect(decodeRequest(encodeRequest(privateRequest), `0x${request.claim}`)).toEqual(privateRequest);
    }
  });

  it('writes the recipient address as a 32-byte claim value', () => {
    const recipient = '0xA11cE00000000000000000000000000000000001';
    const claim = claimForRecipient(recipient);
    expect(claim).toBe(`${'00'.repeat(12)}a11ce00000000000000000000000000000000001`);
    expect(recipientOfClaim(claim)).toBe(recipient.toLowerCase());
    expect(() => claimForRecipient('0x1234')).toThrow(/Ethereum address/);
    expect(() => recipientOfClaim('11'.repeat(32))).toThrow(/claim value/);
  });

  it('accepts the fixture requests and returns their change', () => {
    expect(FIXTURE_REQUESTS.map((r) => validateRequest(r, rules))).toEqual([0n, 146_510n, 546n, 110_010n]);
  });

  it("takes a private request's claim hash on Aztec's field, and nothing above it", () => {
    const base = FIXTURE_REQUESTS[1]!;
    const change = validateRequest(base, rules);
    expect(validateRequest({ ...base, isPrivate: true, claim: `00${'ab'.repeat(31)}` }, rules)).toBe(change);
    // Aztec's field's largest element, and one past it.
    expect(validateRequest({ ...base, isPrivate: true, claim: AZTEC_MAX_FIELD_VALUE.toString(16).padStart(64, '0') }, rules)).toBe(change);
    expect(() => validateRequest({ ...base, isPrivate: true, claim: (AZTEC_MAX_FIELD_VALUE + 1n).toString(16).padStart(64, '0') }, rules)).toThrow(/Aztec's field/);
    expect(() => validateRequest({ ...base, isPrivate: true, claim: '00'.repeat(32) }, rules)).toThrow(/Aztec's field/);
    // The same word as a public claim is no address.
    expect(() => validateRequest({ ...base, claim: `00${'ab'.repeat(31)}` }, rules)).toThrow(/claim value/);
  });

  it('rejects what the contract rejects', () => {
    const base = FIXTURE_REQUESTS[1]!;
    const withInputs = (fundingInputs: DepositRequest['fundingInputs']): DepositRequest => ({ ...base, fundingInputs });
    expect(() => validateRequest(withInputs([]), rules)).toThrow(/funding inputs/);
    expect(() => validateRequest(withInputs(Array(17).fill(base.fundingInputs[0]!)), rules)).toThrow(/funding inputs/);
    expect(() => validateRequest(withInputs([{ ...base.fundingInputs[0]!, script: '76a914' + '00'.repeat(20) + '88ac' }]), rules)).toThrow(/SegWit/);
    expect(() => validateRequest(withInputs([{ ...base.fundingInputs[0]!, amountSats: '1000' }]), rules)).toThrow(/do not cover/);
    expect(() => validateRequest({ ...base, depositFeeSats: '148910' }, rules)).toThrow(/dust/);
    expect(() => validateRequest({ ...base, changeScript: '' }, rules)).toThrow(/Change script/);
    // The zero address, and a word wider than an address.
    expect(() => validateRequest({ ...base, claim: '00'.repeat(32) }, rules)).toThrow(/claim value/);
    expect(() => validateRequest({ ...base, claim: `${'00'.repeat(11)}01${'ab'.repeat(20)}` }, rules)).toThrow(/claim value/);
    // Shapes the transaction builder cannot build: a Taproot input whose key is no curve point,
    // a change script that does not parse, a bare key as the change script, an amount above
    // Bitcoin's money supply, and a change script too long for a one-byte length.
    expect(() => validateRequest(withInputs([{ ...base.fundingInputs[0]!, script: `5120${'00'.repeat(32)}` }]), rules)).toThrow(/SegWit/);
    expect(() => validateRequest({ ...base, changeScript: '4c' }, rules)).toThrow(/Change script/);
    expect(() => validateRequest({ ...base, changeScript: `21${'02'.padEnd(66, '1')}ac` }, rules)).toThrow(/Change script/);
    expect(() => validateRequest(withInputs([{ ...base.fundingInputs[0]!, amountSats: (MAX_MONEY_SATS + 1n).toString() }]), rules)).toThrow(/money supply/);
    expect(() => validateRequest({ ...FIXTURE_REQUESTS[0]!, changeScript: 'aa'.repeat(253) }, rules)).toThrow(/Change script/);
  });

  it('builds every request it accepts, for each kind of input and change script', () => {
    // A request the contract accepts and the builder refuses would stop every signer at its
    // batch, epoch after epoch, so the two must agree on every shape.
    const committee = buildCommittee(Array.from({ length: 5 }, (_, i) => fixtureSigner('accepted shapes', i).publicKey));
    const xOnly = bytesToHex(fixtureSigner('accepted shapes key', 0).publicKey.slice(1));
    const inputScripts = [`0014${'11'.repeat(20)}`, `0020${'22'.repeat(32)}`, `5120${xOnly}`];
    const changeScripts = [
      `76a914${'33'.repeat(20)}88ac`,
      `a914${'44'.repeat(20)}87`,
      `0014${'55'.repeat(20)}`,
      `0020${'66'.repeat(32)}`,
      `5120${xOnly}`,
    ];
    const base = FIXTURE_REQUESTS[1]!;
    for (const script of inputScripts) {
      for (const changeScript of changeScripts) {
        const request: DepositRequest = {
          ...base,
          fundingInputs: [{ ...base.fundingInputs[0]!, script, amountSats: '1149500' }],
          changeScript,
        };
        expect(validateRequest(request, rules)).toBe(146_010n);
        expect(buildTransactionSet(committee, request, REQUEST_ID, TX_PARAMS).messages).toHaveLength(9);
      }
    }
  });

  it('tells the canonical encoding of a request from padded bytes', () => {
    const request = FIXTURE_REQUESTS[0]!;
    const data = encodeRequest(request);
    expect(isCanonicalRequest(data, `0x${request.claim}`)).toBe(true);
    expect(isCanonicalRequest(concatBytes(data, new Uint8Array(32)), `0x${request.claim}`)).toBe(false);
  });

  it('hashes a request the way the contract does', () => {
    const data = encodeRequest(FIXTURE_REQUESTS[0]!);
    const depositor = '0x00000000000000000000000000000000000000aa';
    const claim = `0x${'11'.repeat(32)}` as const;
    expect(requestHash(depositor, claim, data)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(requestHash(depositor, claim, data)).not.toBe(requestHash(depositor, `0x${'12'.repeat(32)}`, data));
  });

  it('makes a heartbeat message that depends on the chain, the contract and the epoch', () => {
    const ceremony = '0xCE00000000000000000000000000000000000001';
    const base = bytesToHex(heartbeatMessage(31337n, ceremony, 1n));
    // The value the contract tests sign, taken from their fixture.
    const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/ceremony.json`, 'utf8'));
    expect(`0x${base}`).toBe(fixture.rounds.heartbeat.messages[0]);
    expect(bytesToHex(heartbeatMessage(31337n, ceremony, 2n))).not.toBe(base);
    expect(bytesToHex(heartbeatMessage(1n, ceremony, 1n))).not.toBe(base);
    expect(bytesToHex(heartbeatMessage(31337n, '0xCE00000000000000000000000000000000000002', 1n))).not.toBe(base);
  });
});

describe('ranksOf', () => {
  it('lists the ranks of a bitmap, best first', () => {
    expect(ranksOf(0n)).toEqual([]);
    expect(ranksOf(0x1fn)).toEqual([0, 1, 2, 3, 4]);
    expect(ranksOf(0x76n)).toEqual([1, 2, 4, 5, 6]);
    expect(ranksOf(1n << 255n)).toEqual([255]);
  });
});

describe('relay', () => {
  let relay: RelayServer;
  let channel: RelayChannel;
  // Two signers with keys of their own, and a third that signs with the first one's key, as where one
  // key sits at two places of a committee.
  const [first, second] = makeSigners(2, 'relay') as [Signer, Signer];
  const twin = makeSigners(1, 'relay')[0]!;
  /** A post under the name of `signer`'s place at `rank`, with the signer's signature of it. */
  const signed = (signer: Signer, rank: number, topic: string, payload: string): ChannelMessage =>
    signer.signPost({ topic, sender: placeLabel(rank, signer.publicKey), payload });

  beforeAll(async () => {
    relay = await RelayServer.start();
    channel = new RelayChannel(relay.url);
  });
  afterAll(async () => {
    await relay.stop();
  });

  it('gives back what was posted under a topic, oldest first', async () => {
    const posts = [signed(first, 0, 'epoch-1/nonces', '01'), signed(second, 1, 'epoch-1/nonces', '02'), signed(first, 0, 'epoch-1/partials', '03')];
    for (const post of posts) await channel.post(post);
    expect(await channel.read('epoch-1/nonces')).toEqual(posts.slice(0, 2));
    expect(await channel.read('epoch-9/nonces')).toEqual([]);
  });

  it('drops messages when told to, without telling the sender', async () => {
    const dropped = placeLabel(0, first.publicKey);
    relay.drop = (message) => message.sender === dropped;
    await channel.post(signed(first, 0, 'epoch-2/nonces', '04'));
    await channel.post(signed(second, 1, 'epoch-2/nonces', '05'));
    relay.drop = undefined;
    expect((await channel.read('epoch-2/nonces')).map((m) => m.sender)).toEqual([placeLabel(1, second.publicKey)]);
  });

  it('refuses a malformed message', async () => {
    const good = signed(first, 0, 't', '01');
    await expect(channel.post({ ...good, topic: '' })).rejects.toThrow(/refused/);
    await expect(channel.post({ ...good, sender: 'not hex' })).rejects.toThrow(/refused/);
    await expect(channel.post({ ...good, signature: 'not hex' })).rejects.toThrow(/refused/);
    const res = await fetch(`${relay.url}/elsewhere`);
    expect(res.status).toBe(404);
  });

  it('refuses a post that the key in its name did not sign', async () => {
    const topic = 'epoch-3/nonces';
    const own = signed(first, 0, topic, 'aa');
    // No signature, another key's, and a signature of something else: another payload, another topic.
    await expect(channel.post({ ...own, signature: '' })).rejects.toThrow(/refused/);
    await expect(channel.post({ ...own, signature: signed(second, 0, topic, 'aa').signature })).rejects.toThrow(/refused/);
    await expect(channel.post({ ...own, payload: 'ab' })).rejects.toThrow(/refused/);
    await expect(channel.post({ ...own, topic: 'epoch-4/nonces' })).rejects.toThrow(/refused/);
    // A name too short to hold a rank and a key is no place's.
    await expect(channel.post({ ...own, sender: 'aa' })).rejects.toThrow(/refused/);
    expect(await channel.read(topic)).toEqual([]);
    expect(await channel.read('epoch-4/nonces')).toEqual([]);
    await channel.post(own);
    expect(await channel.read(topic)).toEqual([own]);
  });

  it("refuses a post copied under another rank's name, where two places sign with one key", async () => {
    const topic = 'epoch-5/nonces';
    // Ranks 1 and 3 hold one key. Rank 1 posts, and somebody copies its post under rank 3's name
    // before rank 3 has posted, so that every reader would take the copy for rank 3's.
    const fromRank1 = signed(first, 1, topic, 'aa');
    const copied: ChannelMessage = { ...fromRank1, sender: placeLabel(3, twin.publicKey) };
    expect(placeLabel(3, twin.publicKey).slice(4)).toBe(placeLabel(1, first.publicKey).slice(4));
    expect(isSignedPost(fromRank1)).toBe(true);
    expect(isSignedPost(copied)).toBe(false);
    await channel.post(fromRank1);
    await expect(channel.post(copied)).rejects.toThrow(/refused/);
    const fromRank3 = signed(twin, 3, topic, 'bb');
    await channel.post(fromRank3);
    expect(await channel.read(topic)).toEqual([fromRank1, fromRank3]);
    // A reader that is served the copy all the same passes it over, and takes rank 3's own post.
    const read = firstBySender([fromRank1, copied, fromRank3]);
    expect(bytesToHex(read.get(placeLabel(1, first.publicKey))!)).toBe('aa');
    expect(bytesToHex(read.get(placeLabel(3, twin.publicKey))!)).toBe('bb');
  });

  it("gives a reader each name's first post that its key signed, whatever stands before it", () => {
    const topic = 'epoch-6/nonces';
    const name = placeLabel(0, first.publicKey);
    const forged: ChannelMessage = { topic, sender: name, payload: 'ff', signature: '00'.repeat(64) };
    const read = firstBySender([forged, signed(first, 0, topic, '01'), signed(first, 0, topic, '02'), signed(second, 1, topic, '03')]);
    expect([...read].map(([sender, payload]) => [sender, bytesToHex(payload)])).toEqual([
      [name, '01'],
      [placeLabel(1, second.publicKey), '03'],
    ]);
    expect(firstBySender([forged]).size).toBe(0);
  });

  it('signs a post over its topic, its whole name and its payload, with the key its name ends in', () => {
    const post = { topic: 'epoch-7/nonces', sender: placeLabel(2, first.publicKey), payload: 'c0ffee' };
    const { signature } = first.signPost(post);
    expect(schnorr.verify(hexToBytes(signature), postDigest(post), first.publicKey.subarray(1))).toBe(true);
    const others = [{ ...post, topic: 'epoch-8/nonces' }, { ...post, sender: placeLabel(3, first.publicKey) }, { ...post, payload: 'c0ffef' }];
    expect(new Set([post, ...others].map((each) => bytesToHex(postDigest(each)))).size).toBe(4);
    for (const other of others) expect(isSignedPost({ ...other, signature })).toBe(false);
    // A signer signs under its own key's name alone.
    expect(() => second.signPost(post)).toThrow(/its own key's name/);
  });

  it('gives a reader that names its topic and its places only their posts of that topic', () => {
    const topic = 'epoch-10/word/1/nonces';
    const name = placeLabel(0, first.publicKey);
    // A relay serves the place's nonce for the word of another round first. The place's signature holds
    // for it all the same, so a reader that does not look at the topic takes it.
    const otherRound = signed(first, 0, 'epoch-10/word/2/nonces', 'aa');
    const own = signed(first, 0, topic, 'bb');
    expect(bytesToHex(firstBySender([otherRound, own]).get(name)!)).toBe('aa');
    // Posts under names of somebody's own making, each with a signature that holds.
    const madeUp = makeSigners(3, 'made-up').map((signer, i) => signed(signer, 20 + i, topic, 'cc'));
    const read = firstBySender([otherRound, ...madeUp, own], { topic, senders: [name, placeLabel(1, second.publicKey)] });
    expect([...read].map(([sender, payload]) => [sender, bytesToHex(payload)])).toEqual([[name, 'bb']]);
    // Without the place's own post of the topic, nothing is read for it.
    expect(firstBySender([otherRound, ...madeUp], { topic, senders: [name] }).size).toBe(0);
  });

  it('gives up on a relay that holds a request open, after its time and without a second try', async () => {
    expect(new RelayChannel('http://127.0.0.1:1').timeoutMs).toBe(RELAY_TIMEOUT_MS);
    // A relay that takes every request and never answers one.
    let taken = 0;
    const silent = createServer(() => {
      taken += 1;
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      // Long enough that both requests reach the relay before their time runs out, on a busy machine too.
      const slow = new RelayChannel(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, 500);
      const asked: Promise<unknown>[] = [slow.read('epoch-11/nonces'), slow.post(signed(first, 0, 'epoch-11/nonces', '01'))];
      const failures = await Promise.all(asked.map((request) => request.then(() => undefined, (err: unknown) => err)));
      expect(failures.map((err) => (err as Error | undefined)?.name)).toEqual(['TimeoutError', 'TimeoutError']);
      // Each request was made once: one that ran out of time is not made again, however long one waits.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(taken).toBe(2);
    } finally {
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});

describe('contract test fixtures', () => {
  it('are up to date with the generator (run "npm run fixtures" if this fails)', () => {
    for (const [name, value] of Object.entries(allFixtures())) {
      expect(readFileSync(`${FIXTURE_DIR}/${name}`, 'utf8').replace(/\r\n/g, '\n'), name).toBe(render(value));
    }
    // Rebuilding the fixtures signs several whole ceremonies and makes the blob fixture's KZG
    // proofs, which takes a while.
  }, 300_000);

  it('carry member keys the contract tests can rank', () => {
    const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/ceremony.json`, 'utf8'));
    expect(fixture.keys.epoch1).toHaveLength(7);
    for (const key of [...fixture.keys.epoch1, ...fixture.keys.epoch2]) {
      expect(hexToBytes(key.slice(2))).toHaveLength(33);
    }
    expect(new Set(fixture.keys.epoch1).size).toBe(7);
  });

  it('carry one committee that holds a key at two places, each with nonces of its own', () => {
    const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/ceremony-repeated-key.json`, 'utf8'));
    for (const keys of [fixture.keys.epoch1, fixture.keys.epoch2]) {
      expect(keys).toHaveLength(7);
      expect(new Set(keys).size).toBe(6);
      expect(keys[3]).toBe(keys[1]);
    }
    for (const round of Object.values(fixture.rounds) as { nonces: string[] }[]) expect(new Set(round.nonces).size).toBe(7);
  });
});
