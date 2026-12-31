// A client's own copies of the blobs it has read, in a folder on its disk, and the blob source that
// reads through them. A beacon node keeps a blob for about 18 days, and can be out of reach just when a
// client needs a blob again: a depositor's tool that restarts between sending its coins and minting
// needs its batch's blob for the signatures it mints with. A client that names a folder finds every
// blob it has read there, whatever the beacon nodes do.
//
// A blob is kept under its versioned hash, which fixes its bytes, and it is checked against that hash
// every time it is read from the folder (`checkedBlobSource` in src/blobs.ts). So a folder serves the
// blob asked for or nothing, whoever wrote its files, and one folder can serve several clients.
//
// Nothing is ever deleted from the folder. Whoever names one decides which blobs go through it.
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { blobSourcesInTurn, checkedBlobSource, type BlobProver, type BlobSource, type KeptBlobs } from './blobs.ts';

/** A versioned hash as a file is named after it. Anything else could name a file outside the folder. */
const HASH_NAME = /^0x[0-9a-f]{64}$/;

/**
 * The blobs kept in `folder`, one file each, named after the blob's versioned hash. The folder is made
 * when the first blob is kept.
 *
 * A blob is written under another name first, one no other write shares, and flushed to the disk.
 * Only then is the file given the blob's name. So a crash leaves what was kept under that name as it
 * was, or the whole blob, and two processes that keep the same blob at once never write into one file.
 * A file that was being written when its process stopped stays under its other name, which nothing
 * reads. The folder itself is not flushed: Windows cannot flush one, and a blob whose name was lost
 * with a crash is fetched and kept again.
 */
export function blobFolder(folder: string): KeptBlobs {
  const fileOf = (hash: Hex): string => {
    const name = hash.toLowerCase();
    if (!HASH_NAME.test(name)) throw new Error(`${hash} is not a versioned hash`);
    return join(folder, `${name}.blob`);
  };
  return {
    async read(hash) {
      try {
        return new Uint8Array(await readFile(fileOf(hash)));
      } catch {
        return undefined;
      }
    },
    async write(hash, blob) {
      const file = fileOf(hash);
      await mkdir(folder, { recursive: true });
      const unfinished = `${file}.${randomBytes(6).toString('hex')}.partial`;
      try {
        const handle = await open(unfinished, 'wx');
        try {
          await handle.writeFile(blob);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(unfinished, file);
      } catch (err) {
        await rm(unfinished, { force: true }).catch(() => undefined);
        // Windows refuses to give a file the name of one another process has open. A file of that name
        // with these bytes is the blob, kept already.
        const there = await readFile(file).catch(() => undefined);
        if (!there?.equals(blob)) throw err;
      }
    },
  };
}

/** What a blob store reads from, and where it keeps what it has read. */
export type BlobStoreOptions = {
  /**
   * Where a blob the folder does not hold is fetched from: one source, or several that are asked in
   * turn, as `Evm.blobs` is. Without one, the store serves what its folder holds and nothing else.
   */
  source?: BlobSource;
  /** The folder checked blobs are kept in. Without one, nothing is kept once the process ends. */
  folder?: string;
  /** Makes the commitment each blob is checked by. */
  prover: BlobProver;
};

/**
 * Where a client reads the chain's blobs. A blob comes from the store's memory, then from its folder,
 * then from each part of its source in turn, and whatever a folder or a source gives is checked against
 * the versioned hash asked for before it is served or kept. A blob a source served is in the folder,
 * whole and flushed, before the read returns, and a read whose blob cannot be kept fails.
 */
export function blobStore({ source, folder, prover }: BlobStoreOptions): BlobSource {
  return checkedBlobSource(source ?? blobSourcesInTurn([]), prover, folder ? blobFolder(folder) : undefined);
}
