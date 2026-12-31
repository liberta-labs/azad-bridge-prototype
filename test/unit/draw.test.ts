import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { countedPicks, creditOf, creditParts, drawSeed, duePicks, lastEpochOf, picksOf } from '../../src/draw.ts';
import { isKeyOf, keyDepth, keyLeaf, KeyList, keyProof, keyRoot } from '../../src/keyList.ts';
import { KeyStore } from '../../src/keyStore.ts';

// The same values DrawLibTest checks the contract's library against.
const RANDOM = '0x5d7bedd5fd71025fa1a3fc143b7a7aa4c53b8be30a6aba0132dc78ef34e6173d';
const SELECTION = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const SEED = '0x5ad85c3dddc18d8c205a8d144a03e2dfe3f713b261fcbab55494e2a64fa84b63';

describe('the draw', () => {
  it('makes the seed the contract makes, and lands its picks where the contract does', () => {
    expect(drawSeed(RANDOM, 7n, SELECTION)).toBe(SEED);
    expect(creditOf(5n, 3)).toBe(327683n);
    const picks = picksOf(SEED, 1012n, { creditWindow: 1008, rankedPlaces: 10, signerPicks: 8 });
    expect(picks.map(creditParts)).toEqual([
      { epoch: 931n, place: 1 },
      { epoch: 582n, place: 1 },
      { epoch: 279n, place: 8 },
      { epoch: 702n, place: 1 },
      { epoch: 964n, place: 3 },
      { epoch: 973n, place: 9 },
      { epoch: 892n, place: 3 },
      { epoch: 669n, place: 0 },
    ]);
  });

  it('picks from the rankings of the window before the epoch, and from all there are while those are fewer', () => {
    const rules = { creditWindow: 3, rankedPlaces: 4, signerPicks: 120 };
    const landedOn = (epoch: bigint): bigint[] => [...new Set(picksOf(SEED, epoch, rules).map((credit) => creditParts(credit).epoch))].sort();
    expect(landedOn(2n)).toEqual([1n]);
    expect(landedOn(3n)).toEqual([1n, 2n]);
    expect(landedOn(4n)).toEqual([1n, 2n, 3n]);
    expect(landedOn(5n)).toEqual([2n, 3n, 4n]);
    expect(() => picksOf(SEED, 1n, rules)).toThrow(/no draw/);
  });

  it('names a credit by its epoch and place', () => {
    expect(creditParts(creditOf(123_456n, 39))).toEqual({ epoch: 123_456n, place: 39 });
    expect(() => creditOf(1n, 1 << 16)).toThrow(/place/);
  });

  it('counts a credit in the draws up to the window after its ranking', () => {
    expect(lastEpochOf(4n, 3)).toBe(7n);
    expect(lastEpochOf(4n, 0)).toBe(4n);
  });

  it('counts a credit at its first pick alone, and a cancelled one at none', () => {
    const [a, b, c] = [creditOf(1n, 0), creditOf(1n, 1), creditOf(2n, 0)];
    const picked = [b, a, b, c, a, c];
    expect(countedPicks(picked)).toEqual([
      { pick: 0, credit: b },
      { pick: 1, credit: a },
      { pick: 3, credit: c },
    ]);
    expect(countedPicks(picked, new Set([a]))).toEqual([
      { pick: 0, credit: b },
      { pick: 3, credit: c },
    ]);
  });
});

describe('the picks due in a draw', () => {
  const WINDOW = 120n;
  // The design's draw: thirty places, and forty picks on a credit each. A turn is 30 seconds here.
  const PLACES = 30;
  const counted = Array.from({ length: 40 }, (_, pick) => ({ pick, credit: BigInt(1000 + pick) }));
  const bits = (picks: number[]): bigint => picks.reduce((set, pick) => set | (1n << BigInt(pick)), 0n);
  const due = (present: number[], elapsed: bigint, of = counted, places = PLACES): number[] => duePicks(of, bits(present), places, elapsed, WINDOW).map((each) => each.pick);
  const from = (first: number, end: number): number[] => Array.from({ length: end - first }, (_, i) => first + i);
  const without = (...away: number[]): number[] => from(0, PLACES).filter((pick) => !away.includes(pick));

  it('are at once the first ones, as many as there are places, and for the whole window', () => {
    expect(due([], 0n)).toEqual(from(0, 30));
    expect(due([], 29n)).toEqual(from(0, 30));
    expect(due(without(4, 17), 5n)).toEqual([4, 17]);
    // One that comes late still takes the place of a later pick that came for it.
    expect(due([...without(4), 30], 119n)).toEqual([4]);
  });

  it('are none when the first ones have all come', () => {
    for (const elapsed of [0n, 30n, 119n]) expect(due(from(0, 30), elapsed)).toEqual([]);
  });

  it('let a later one in each turn for each place the ones before leave open', () => {
    // Two owners stay away. The next two picks are let in, and where the owner of one of them is away
    // too, one more the turn after.
    expect(due(without(4, 17), 30n)).toEqual([4, 17, 30, 31]);
    expect(due([...without(4, 17), 30], 59n)).toEqual([4, 17, 31]);
    expect(due([...without(4, 17), 30], 60n)).toEqual([4, 17, 31, 32]);
    expect(due([...without(4, 17), 30, 32], 89n)).toEqual([4, 17, 31]);
  });

  it('are in the last turn all that can still take a place', () => {
    expect(due(without(4, 17), 89n)).toEqual([4, 17, ...from(30, 34)]);
    expect(due(without(4, 17), 90n)).toEqual([4, 17, ...from(30, 40)]);
    // Past thirty that have come nobody else can.
    expect(due([...without(4), 33], 90n)).toEqual([4, 30, 31, 32]);
  });

  it('pass over picks that count for no credit', () => {
    // Picks 2 and 9 landed on a credit that an earlier one did, or on a cancelled one.
    const some = counted.filter(({ pick }) => pick !== 2 && pick !== 9);
    expect(due([], 0n, some)).toEqual(from(0, 32).filter((pick) => pick !== 2 && pick !== 9));
    // Where everyone came and one of the credits is then found at fault, the next pick is due at once.
    expect(due(from(0, 30), 0n, counted.filter(({ pick }) => pick !== 4))).toEqual([30]);
    // With fewer than there are places, all of them are due at once.
    expect(due([], 0n, counted.slice(0, 8), 10)).toEqual(from(0, 8));
  });

  it('bring one check-in for each place when every owner comes, and few more than that when some stay away', () => {
    const run = (away: (pick: number) => boolean): { present: number[]; holding: number[] } => {
      const present = new Set<number>();
      for (let elapsed = 0n; elapsed < WINDOW; elapsed += 6n) {
        for (const pick of due([...present], elapsed)) if (!away(pick)) present.add(pick);
      }
      const inOrder = [...present].sort((a, b) => a - b);
      return { present: inOrder, holding: inOrder.slice(0, PLACES) };
    };
    expect(run(() => false).present).toEqual(from(0, 30));
    // One owner in ten is away: the places all fill, with one check-in each.
    const tenth = run((pick) => pick % 10 === 3);
    expect(tenth.present).toEqual(from(0, 40).filter((pick) => pick % 10 !== 3).slice(0, 30));
    // Half of them: everyone else comes, and twenty places are held.
    const half = run((pick) => pick % 2 === 1);
    expect(half.holding).toEqual(from(0, 40).filter((pick) => pick % 2 === 0));
  });
});

describe('the key store', () => {
  const WINDOW = 3;
  const owner = { chainId: 31337, selection: SELECTION, miner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' } as const;

  /** Runs `test` with the path of a key file in a folder of its own, deleted after. */
  const withFile = (test: (file: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'azad-keys-'));
    try {
      test(join(dir, 'keys.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('keeps every list through a restart, and deletes a list from the file too', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const first = store.create(owner.miner, 3n, WINDOW);
      const second = store.create(owner.miner, 4n, WINDOW);
      const reopened = KeyStore.open(file, owner);
      expect(reopened.entries()).toEqual([
        { root: first, epoch: 3n },
        { root: second, epoch: 4n },
      ]);
      expect(reopened.shown(first, 5n)).toEqual(store.shown(first, 5n));
      expect(reopened.signer(first, 5n).publicKey).toEqual(store.signer(first, 5n).publicKey);

      store.delete(first, `0x${'00'.repeat(32)}`);
      expect(readFileSync(file, 'utf8')).not.toContain(first);
      expect(KeyStore.open(file, owner).entries()).toEqual([{ root: second, epoch: 4n }]);
      if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    }));

  it('signs an epoch with the key its check-in showed for it', () => {
    const store = KeyStore.inMemory();
    const root = store.create(owner.miner, 3n, WINDOW);
    for (const epoch of [4n, 5n, 6n]) {
      const shown = store.shown(root, epoch)!;
      expect(bytesToHex(store.signer(root, epoch).publicKey)).toBe(`${shown.prefix.toString(16).padStart(2, '0')}${shown.x.slice(2)}`);
    }
    expect(store.shown(root, 3n)).toBeUndefined();
    expect(store.shown(root, 7n)).toBeUndefined();
  });

  it('passes an epoch for good, in the file too, and still shows the passed key with its path', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const root = store.create(owner.miner, 3n, WINDOW);
      const before = { seed: seedIn(file), shown: store.shown(root, 4n), later: store.signer(root, 6n).publicKey };
      store.pass(4n);
      expect(seedIn(file)).not.toBe(before.seed);
      for (const kept of [store, KeyStore.open(file, owner)]) {
        expect(() => kept.signer(root, 4n)).toThrow(/cannot be made again/);
        expect(kept.shown(root, 4n)).toEqual(before.shown);
        expect(kept.signer(root, 6n).publicKey).toEqual(before.later);
      }
    }));

  it('passes every epoch before the one named, and leaves a list of a later ranking alone', () => {
    const store = KeyStore.inMemory();
    const old = store.create(owner.miner, 3n, WINDOW);
    const later = store.create(owner.miner, 5n, WINDOW);
    store.pass(5n);
    expect(() => store.signer(old, 4n)).toThrow(/cannot be made again/);
    expect(() => store.signer(old, 5n)).toThrow(/cannot be made again/);
    expect(store.signer(old, 6n).hasKey).toBe(true);
    expect(store.signer(later, 6n).hasKey).toBe(true);
  });

  it('deletes a list once its last key is passed', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const root = store.create(owner.miner, 3n, WINDOW);
      store.pass(6n);
      expect(store.has(root)).toBe(false);
      expect(readFileSync(file, 'utf8')).not.toContain(root);
    }));

  it('refuses a file of another deployment, another miner, or the one-key form', () =>
    withFile((file) => {
      KeyStore.open(file, owner).create(owner.miner, 1n, WINDOW);
      expect(() => KeyStore.open(file, { ...owner, selection: '0x0000000000000000000000000000000000000001' })).toThrow(/another deployment/);
      expect(() => KeyStore.open(file, { ...owner, miner: '0x0000000000000000000000000000000000000002' })).toThrow(/another deployment/);
      writeFileSync(file, JSON.stringify({ version: 1, owner, keys: [] }));
      expect(() => KeyStore.open(file, owner)).toThrow(/not this client's/);
    }));

  it('makes lists for the owner of its file alone', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      expect(() => store.create('0x0000000000000000000000000000000000000002', 1n, WINDOW)).toThrow(/is not 0x0000000000000000000000000000000000000002's/);
      expect(store.size).toBe(0);
    }));

  it('refuses a file whose keys do not make their root', () =>
    withFile((file) => {
      KeyStore.open(file, owner).create(owner.miner, 1n, WINDOW);
      const kept = JSON.parse(readFileSync(file, 'utf8')) as { lists: { publicKeys: string[] }[] };
      kept.lists[0]!.publicKeys.reverse();
      writeFileSync(file, JSON.stringify(kept));
      expect(() => KeyStore.open(file, owner)).toThrow(/do not make its root/);
    }));
});

/** The seed a key file holds for its one list. */
function seedIn(file: string): string {
  return (JSON.parse(readFileSync(file, 'utf8')) as { lists: { seed: string }[] }).lists[0]!.seed;
}

describe('a list of signing keys', () => {
  // The public keys of the secret keys 1, 2 and 3, in a list of MINER's. Their leaves and root are
  // those Foundry's cast makes, and KeyListLibTest checks the contract's library against the same
  // root and paths.
  const MINER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const keys = [1, 2, 3].map((n) => secp256k1.getPublicKey(hexToBytes(n.toString(16).padStart(64, '0')), true));
  const ROOT = '0xe8755253deb635ef8bacd1bb3ec85b6f1d4dd2a3c5384d34c2ee0b236a73c20a';
  const LEAVES = [
    '0x266165bdfb44550b45964803d3dfb8b88fe0fe0efe92c59080033bffae0d3487',
    '0x6baa067e94070b86a74a85e6befd9cf81ee5ee39b8415e2f4b951f415e5368dd',
    '0x648e52efdf8c06cf1014381a8a96d3b730cb1c49c7529f2b270429c4580c2764',
  ] as const;
  const LEFT = '0xf9bb58aff69e80c022de21462854881a8df7e36a3d9456ed3d3c8e0043ce0142';
  const RIGHT = '0x74514d211878ba4d6c6696131ec2c05950a1cae73078921e70710bf93471f857';
  const ZERO = `0x${'00'.repeat(32)}`;
  const entry = { miner: MINER, keyRoot: ROOT } as const;
  const shownAt = (position: number) => new KeyList(MINER, keys, new Uint8Array(32)).key(position);

  it('makes the leaves, the root and the paths the contract checks', () => {
    expect(keys.map((key, position) => keyLeaf(MINER, position, key))).toEqual(LEAVES);
    expect(keyRoot(MINER, keys)).toBe(ROOT);
    expect(keyProof(MINER, keys, 2)).toEqual([ZERO, LEFT]);
    expect(keyProof(MINER, keys, 0)).toEqual([LEAVES[1], RIGHT]);
  });

  it('gives a tree as many levels as its list needs', () => {
    expect([1, 2, 3, 4, 5, 8, 9, 1022].map(keyDepth)).toEqual([0, 1, 2, 2, 3, 3, 4, 10]);
  });

  it('takes a key at its own place only, with its whole path', () => {
    for (const position of [0, 1, 2]) expect(isKeyOf(entry, 3, position, shownAt(position))).toBe(true);
    expect(isKeyOf(entry, 3, 1, shownAt(0))).toBe(false);
    expect(isKeyOf(entry, 3, 4, shownAt(0))).toBe(false);
    expect(isKeyOf(entry, 3, -1, shownAt(0))).toBe(false);
    expect(isKeyOf(entry, 3, 2, { ...shownAt(2), prefix: 3 })).toBe(false);
    expect(isKeyOf(entry, 3, 2, { ...shownAt(2), proof: [LEFT] })).toBe(false);
    expect(isKeyOf(entry, 5, 2, shownAt(2))).toBe(false);
    // The place past the list's end holds the zero leaf, which no key has.
    expect(isKeyOf(entry, 3, 3, { ...shownAt(2), proof: [LEAVES[2], LEFT] })).toBe(false);
  });

  it('shows no key for a miner that copied the root from another', () => {
    const copy = { miner: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', keyRoot: ROOT } as const;
    for (const position of [0, 1, 2]) expect(isKeyOf(copy, 3, position, shownAt(position))).toBe(false);
  });

  it('makes every key from a chain of seeds that only runs forward', () => {
    const list = KeyList.create(MINER, 4);
    const secrets = [0, 1, 2, 3].map((position) => list.secret(position));
    expect(secrets.map((secret) => bytesToHex(secp256k1.getPublicKey(secret, true)))).toEqual(list.publicKeys.map(bytesToHex));
    list.pass(1);
    expect(list.next).toBe(2);
    for (const position of [0, 1]) expect(() => list.secret(position)).toThrow(/cannot be made again/);
    expect([2, 3].map((position) => list.secret(position))).toEqual(secrets.slice(2));
    // Passing an earlier place again changes nothing.
    list.pass(0);
    expect(list.next).toBe(2);
  });

  it('makes a different list each time', () => {
    expect(KeyList.create(MINER, 2).root).not.toBe(KeyList.create(MINER, 2).root);
  });
});
