// The lists of signing keys a miner registered at its reveals (SPEC.md rule 9): one list for each
// revealed solution that may still hold a credit, with one key for each draw the credit counts in
// (keyList.ts). A list is kept through a restart, deleted for a solution that did not end in
// its final ranking, and deleted when its credit can no longer take a place. Its keys pass one by
// one: once an epoch's ceremony is over, every list moves past its key for that epoch, and since a
// list's secret keys only run forward, a passed key cannot be made again, not even from the file.
//
// PROPOSAL, since SPEC.md section 8 leaves open how the signer client keeps a window of keys. The
// lists live in one file per miner and deployment, a JSON list of each one's epoch, root, public
// halves, and the seed of its first key not yet passed, readable by its owner alone. The file is
// written whole, beside the old one and flushed to the disk, which it then replaces, before the
// reveal that registers a new list is sent, so a list whose root went on chain is never lost to a
// crash. Passing a key or deleting a list writes the file again without it and zeroes the copies
// this process holds.
//
// The replace itself can be lost to a power cut, since the folder that holds the new name is flushed
// only where the system can flush one (`completeReplaceSync`). The disk then holds the file as it was
// before, and beside it the whole new one. So each write carries a count of the store's writes, and a
// store that opens takes the file beside its own where that one is whole, is its owner's, and has the
// higher count: the lists it holds are the ones whose roots may have gone out, and its keys are the
// ones passed last.
//
// Known limits, stated and not fixed: a file system or a disk can keep the old
// bytes of a replaced file, a backup of the file keeps every key live at the time it was taken, and
// JavaScript cannot promise that no other copy of a seed is left in memory. Without a file, the
// lists live in this process alone, and a restart loses them and the credit they hold.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { besideFile, completeReplaceSync, replaceFileSync } from './clients/common.ts';
import { KeyList } from './keyList.ts';
import type { ShownKey } from './selection.ts';
import { Signer } from './signer.ts';

/** The deployment and the miner a key file belongs to. Its keys mean nothing anywhere else. */
export type KeyOwner = { chainId: number; selection: Address; miner: Address };

type StoredList = { epoch: string; root: Hex; publicKeys: string[]; next: number; seed: string };
/** `saves` counts the store's writes, this one among them. A file from before the count has none, which reads as zero. */
type KeyFile = { version: 2; owner: KeyOwner; saves?: number; lists: StoredList[] };

/** Only the file's owner may read or write it. */
const FILE_MODE = 0o600;

/**
 * Where a run keeps the key file of its miner number `miner`: in `folder`, which belongs to one
 * deployment, under a name of the miner's own.
 */
export function signerKeyFile(folder: string, miner: number): string {
  return join(folder, `signer-${miner}-keys.json`);
}

type HeldList = { epoch: bigint; list: KeyList };

/**
 * What a key file holds for `owner`: how many writes it counts, and its lists. Throws when the file is
 * of another form, belongs to another deployment or miner, or holds a list whose keys do not make its
 * root.
 */
function readKeyFile(file: string, owner: KeyOwner): { saves: number; lists: Map<Hex, HeldList> } {
  const kept = JSON.parse(readFileSync(file, 'utf8')) as KeyFile;
  const same =
    kept.version === 2 &&
    kept.owner.chainId === owner.chainId &&
    kept.owner.selection.toLowerCase() === owner.selection.toLowerCase() &&
    kept.owner.miner.toLowerCase() === owner.miner.toLowerCase();
  if (!same) throw new Error(`The key file ${file} is not this client's, or belongs to another deployment or miner`);
  const lists = new Map<Hex, HeldList>();
  for (const stored of kept.lists) {
    const list = new KeyList(owner.miner, stored.publicKeys.map(hexToBytes), hexToBytes(stored.seed), stored.next);
    if (list.root !== stored.root) throw new Error(`The key file ${file} holds a list whose keys do not make its root`);
    lists.set(stored.root, { epoch: BigInt(stored.epoch), list });
  }
  const saves = kept.saves ?? 0;
  if (!Number.isSafeInteger(saves) || saves < 0) throw new Error(`The key file ${file} does not count its writes`);
  return { saves, lists };
}

export class KeyStore {
  readonly #file: string | undefined;
  readonly #owner: KeyOwner | undefined;
  readonly #lists = new Map<Hex, HeldList>();
  /** How many times the store's file has been written. */
  #saves = 0;
  /** Told what the store could not do and went on without. */
  readonly #warn: (event: string, why: string) => void;

  private constructor(file: string | undefined, owner: KeyOwner | undefined, warn: (event: string, why: string) => void = () => {}) {
    this.#file = file;
    this.#owner = owner;
    this.#warn = warn;
  }

  /** A store whose lists live in this process alone. */
  static inMemory(): KeyStore {
    return new KeyStore(undefined, undefined);
  }

  /**
   * The store kept in `file`, with the lists it already holds. Throws when the file is of another
   * form, or belongs to another deployment or miner, whose keys would sign for nothing here.
   *
   * A write whose replace a power cut undid has left its file beside `file` (`besideFile`). Where
   * that one is whole, is this owner's and counts more writes than `file`, it is the store's last
   * state, and the replace is finished here. Any other file there, such as one cut short by a write
   * that never finished and so promised nothing, is removed: the next write would empty it anyway.
   * @param warn Told what the store could not do and went on without: an event's name, and why
   */
  static open(file: string, owner: KeyOwner, warn?: (event: string, why: string) => void): KeyStore {
    const store = new KeyStore(file, owner, warn);
    const kept = existsSync(file) ? readKeyFile(file, owner) : undefined;
    const beside = besideFile(file);
    let newer: ReturnType<typeof readKeyFile> | undefined;
    if (existsSync(beside)) {
      try {
        const written = readKeyFile(beside, owner);
        if (written.saves > (kept?.saves ?? 0)) newer = written;
      } catch {
        // Cut short, or not this store's: no state of it.
      }
      if (newer) {
        completeReplaceSync(file, (why) => store.#warn('key file folder not flushed', why));
        // The file it replaced can hold keys the newer one has passed.
        for (const { list } of kept?.lists.values() ?? []) list.seed.fill(0);
      } else {
        try {
          rmSync(beside, { force: true });
        } catch (err) {
          store.#warn('unfinished key file not removed', err instanceof Error ? err.message : String(err));
        }
      }
    }
    const held = newer ?? kept;
    if (!held) return store;
    store.#saves = held.saves;
    for (const [root, list] of held.lists) store.#lists.set(root, list);
    return store;
  }

  /** How many lists the store holds. */
  get size(): number {
    return this.#lists.size;
  }

  /**
   * A fresh list of `length` keys for `miner`, one for each draw a solution of epoch `epoch` counts
   * in, already written to the file when the store has one, and its root. The reveal that registers
   * the root is sent only after this returns. A store with a file makes lists for its owner alone.
   */
  create(miner: Address, epoch: bigint, length: number): Hex {
    if (this.#owner && this.#owner.miner.toLowerCase() !== miner.toLowerCase()) throw new Error(`This key file is not ${miner}'s`);
    const list = KeyList.create(miner, length);
    this.#lists.set(list.root, { epoch, list });
    this.#save();
    return list.root;
  }

  /** Whether the store holds the list of `root`. */
  has(root: Hex): boolean {
    return this.#lists.has(root);
  }

  /** Every list the store holds, by its root, with the epoch whose solution it was revealed for. */
  entries(): { root: Hex; epoch: bigint }[] {
    return [...this.#lists].map(([root, { epoch }]) => ({ root, epoch }));
  }

  /**
   * The key a list of the store signs with in epoch `epoch`, as a check-in shows it: the one at
   * the epoch's draw's place in the list. Undefined when the store has no such list, or the list no
   * such place.
   */
  shown(root: Hex, epoch: bigint): ShownKey | undefined {
    const held = this.#lists.get(root);
    if (!held) return undefined;
    const position = positionOf(held.epoch, epoch);
    return position < 0 || position >= held.list.publicKeys.length ? undefined : held.list.key(position);
  }

  /**
   * The signer of a list's key for epoch `epoch`. Throws when the store has no such list, or has
   * passed that key.
   */
  signer(root: Hex, epoch: bigint): Signer {
    const held = this.#lists.get(root);
    if (!held) throw new Error(`The store holds no list of root ${root}`);
    return new Signer(held.list.secret(positionOf(held.epoch, epoch)));
  }

  /**
   * Passes every list's key for epoch `epoch`, and every one before it, once the epoch's ceremony is
   * over: the keys are gone for good. A list past its last key is deleted.
   */
  pass(epoch: bigint): void {
    let changed = false;
    for (const [root, { epoch: revealedIn, list }] of this.#lists) {
      const position = positionOf(revealedIn, epoch);
      if (position < list.next) continue;
      if (position >= list.publicKeys.length - 1) {
        list.seed.fill(0);
        this.#lists.delete(root);
      } else {
        list.pass(position);
      }
      changed = true;
    }
    if (changed) this.#save();
  }

  /** Deletes lists, from the file and from this process. Unknown roots are passed over. */
  delete(...roots: Hex[]): void {
    let changed = false;
    for (const root of roots) {
      const held = this.#lists.get(root);
      if (!held) continue;
      held.list.seed.fill(0);
      this.#lists.delete(root);
      changed = true;
    }
    if (changed) this.#save();
  }

  #save(): void {
    if (!this.#file || !this.#owner) return;
    const lists: StoredList[] = [...this.#lists].map(([root, { epoch, list }]) => ({
      epoch: epoch.toString(),
      root,
      publicKeys: list.publicKeys.map((key) => bytesToHex(key)),
      next: list.next,
      seed: bytesToHex(list.seed),
    }));
    // The count goes up with the write, so the file beside an older one is known for the newer.
    this.#saves += 1;
    const file: KeyFile = { version: 2, owner: this.#owner, saves: this.#saves, lists };
    replaceFileSync(this.#file, JSON.stringify(file), FILE_MODE, (why) => this.#warn('key file folder not flushed', why));
  }
}

/** The place in its list of the key a solution revealed for `revealedIn` signs epoch `epoch` with. */
function positionOf(revealedIn: bigint, epoch: bigint): number {
  return Number(epoch - revealedIn - 1n);
}
