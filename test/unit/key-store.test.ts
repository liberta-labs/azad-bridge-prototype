// The key store after a write whose replace a power cut undid (src/keyStore.ts): the disk then holds the
// file as it was before, and beside it the whole new one. The cut is made here by hand, with files alone:
// a write is let finish, and its file is then put back beside the one it replaced.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { besideFile, replaceFileSync } from '../../src/clients/common.ts';
import { KeyStore } from '../../src/keyStore.ts';

const WINDOW = 3;
const owner = { chainId: 31337, selection: '0x00000000000000000000000000000000005E1EC7', miner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' } as const;

/** Runs `test` with the path of a key file in a folder of its own, deleted after. */
const withFile = (test: (file: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'azad-keys-'));
  try {
    test(join(dir, 'keys.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * Undoes the replace of a store's last write: the file is put back as `before`, what it held before
 * that write, and what the write made of it is left beside it, whole or as `cut` leaves it.
 */
function undoReplace(file: string, before: string | undefined, cut: (written: string) => string = (written) => written): void {
  const written = readFileSync(file, 'utf8');
  writeFileSync(besideFile(file), cut(written));
  if (before === undefined) rmSync(file);
  else writeFileSync(file, before);
}

const savesIn = (file: string): number | undefined => (JSON.parse(readFileSync(file, 'utf8')) as { saves?: number }).saves;

describe('the key store after a write whose replace was lost', () => {
  it('takes the whole file beside its own that counts more writes, and finishes the replace', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const first = store.create(owner.miner, 3n, WINDOW);
      const before = readFileSync(file, 'utf8');
      const second = store.create(owner.miner, 4n, WINDOW);
      undoReplace(file, before);
      expect(readFileSync(file, 'utf8')).not.toContain(second);

      // The list whose root may have gone out with a reveal is still there.
      const reopened = KeyStore.open(file, owner);
      expect(reopened.entries()).toEqual([
        { root: first, epoch: 3n },
        { root: second, epoch: 4n },
      ]);
      expect(reopened.signer(second, 5n).publicKey).toEqual(store.signer(second, 5n).publicKey);
      expect(existsSync(besideFile(file))).toBe(false);
      expect(readFileSync(file, 'utf8')).toContain(second);
      // Its next write counts on from the file it took.
      reopened.create(owner.miner, 5n, WINDOW);
      expect(savesIn(file)).toBe(3);
      expect(KeyStore.open(file, owner).size).toBe(3);
    }));

  it('takes it where the store had no file before that write', () =>
    withFile((file) => {
      const root = KeyStore.open(file, owner).create(owner.miner, 3n, WINDOW);
      undoReplace(file, undefined);
      expect(existsSync(file)).toBe(false);
      expect(KeyStore.open(file, owner).entries()).toEqual([{ root, epoch: 3n }]);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(besideFile(file))).toBe(false);
    }));

  it('keeps a key passed in that write passed', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const root = store.create(owner.miner, 3n, WINDOW);
      const before = readFileSync(file, 'utf8');
      store.pass(4n);
      undoReplace(file, before);
      const reopened = KeyStore.open(file, owner);
      expect(() => reopened.signer(root, 4n)).toThrow(/cannot be made again/);
      expect(reopened.signer(root, 5n).publicKey).toEqual(store.signer(root, 5n).publicKey);
    }));

  it('passes over a file beside its own that was cut short, and removes it', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const first = store.create(owner.miner, 3n, WINDOW);
      const before = readFileSync(file, 'utf8');
      store.create(owner.miner, 4n, WINDOW);
      undoReplace(file, before, (written) => written.slice(0, written.length / 2));
      expect(KeyStore.open(file, owner).entries()).toEqual([{ root: first, epoch: 3n }]);
      expect(existsSync(besideFile(file))).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(before);
    }));

  it('passes over one that counts no more writes than its own file, and one that is not its own', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const first = store.create(owner.miner, 3n, WINDOW);
      const older = readFileSync(file, 'utf8');
      const second = store.create(owner.miner, 4n, WINDOW);
      const newer = readFileSync(file, 'utf8');
      const both = [
        { root: first, epoch: 3n },
        { root: second, epoch: 4n },
      ];
      // The file of an earlier write, and a copy of the store's own.
      for (const beside of [older, newer]) {
        writeFileSync(besideFile(file), beside);
        expect(KeyStore.open(file, owner).entries()).toEqual(both);
        expect(existsSync(besideFile(file))).toBe(false);
        expect(readFileSync(file, 'utf8')).toBe(newer);
      }
      // Another miner's file, with more writes than the store's own.
      const other = { ...owner, miner: '0x0000000000000000000000000000000000000002' } as const;
      withFile((elsewhere) => {
        const theirs = KeyStore.open(elsewhere, other);
        for (const epoch of [1n, 2n, 3n]) theirs.create(other.miner, epoch, WINDOW);
        writeFileSync(besideFile(file), readFileSync(elsewhere, 'utf8'));
      });
      expect(KeyStore.open(file, owner).entries()).toEqual(both);
      expect(existsSync(besideFile(file))).toBe(false);
    }));

  it('counts each of its writes in its file, from a file that counts none too', () =>
    withFile((file) => {
      const store = KeyStore.open(file, owner);
      const root = store.create(owner.miner, 3n, WINDOW);
      expect(savesIn(file)).toBe(1);
      store.pass(4n);
      expect(savesIn(file)).toBe(2);
      // A file written before writes were counted.
      const { saves: _, ...uncounted } = JSON.parse(readFileSync(file, 'utf8')) as { saves?: number };
      writeFileSync(file, JSON.stringify(uncounted));
      const reopened = KeyStore.open(file, owner);
      expect(reopened.has(root)).toBe(true);
      reopened.delete(root);
      expect(savesIn(file)).toBe(1);
    }));
});

describe('replacing a file', () => {
  it('leaves the whole new file under its name and nothing beside it', () =>
    withFile((file) => {
      replaceFileSync(file, 'one');
      const warnings: string[] = [];
      replaceFileSync(file, 'two', undefined, (why) => warnings.push(why));
      expect(readFileSync(file, 'utf8')).toBe('two');
      expect(existsSync(besideFile(file))).toBe(false);
      // The folder is flushed where the system can flush one, and nothing went wrong with that.
      expect(warnings).toEqual([]);
    }));
});
