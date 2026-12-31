// The upload trial of build step 7 (SPEC.md section 12, "Stage 2 build order", step 7): kept copies
// published on Celestia through a node, each blob read back from its place, and each copy
// downloaded and checked the way a challenger checks one, with the time each part takes and what
// each blob cost. Real uploads show what Celestia's block space and fees allow, and a full batch's
// cost and time are worked out from them.
//
// The copies are built the way an operator builds its own (src/circuitCopies.ts), for a commit of a
// made-up operator at a made-up circuit check: no chain takes part. The operator's address only
// names the namespace its blobs go under, so a fresh random one keeps the trial's blobs apart from
// a run's.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from '@noble/hashes/utils.js';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import type { Address } from 'viem';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { blobLengths, BLOBS, shareCount, type BlobPlace, type CelestiaNode } from './celestia.ts';
import { buildCopy, downloadKept, publishBlob, type CommitPlace, type CopyTools } from './circuitCopies.ts';
import { TABLES_BYTES } from './circuitProgram.ts';

export type UploadTrialOptions = {
  tools: CopyTools;
  celestia: CelestiaNode;
  /** The utia the key that pays for blobs holds, read before and after each blob for its fee. */
  balance?: () => Promise<bigint>;
  copies: number;
  /** Where the copies are built and downloaded to. */
  folder: string;
  log?: (line: string) => void;
};

/** A blob as the trial published it. */
export type TrialBlob = {
  copy: number;
  blob: number;
  bytes: number;
  shares: number;
  height: bigint;
  start: number;
  /** The width of the original square of the block that took it. */
  squareSize: number;
  /** From its submission until it read back from its place. */
  seconds: number;
  /** What it cost the paying key, in utia, when the trial can read the key's balance. */
  feeUtia?: bigint;
};

export type UploadTrialReport = {
  blobs: TrialBlob[];
  /** Each copy's build, with the rebuild from its seed that checks it. */
  buildSeconds: number[];
  /** Each copy's download from its places and its check against its entry. */
  downloadSeconds: number[];
};

export async function runUploadTrial(o: UploadTrialOptions): Promise<UploadTrialReport> {
  const log = o.log ?? ((): void => {});
  const operator = `0x${bytesToHex(randomBytes(20))}` as Address;
  const commit: CommitPlace = { chainId: 0n, circuitCheck: `0x${bytesToHex(randomBytes(20))}`, operator, number: 1n };
  const operatorKey = pubSchnorr(randomBytes(32));
  const lengths = blobLengths(TABLES_BYTES);
  const report: UploadTrialReport = { blobs: [], buildSeconds: [], downloadSeconds: [] };
  mkdirSync(o.folder, { recursive: true });
  for (let position = 0; position < o.copies; position++) {
    let started = Date.now();
    const copy = await buildCopy(o.tools, commit, position, operatorKey, join(o.folder, `copy-${position}`));
    report.buildSeconds.push(secondsSince(started));
    log(`copy ${position} built in ${report.buildSeconds.at(-1)} s`);
    const places: BlobPlace[] = [];
    for (let blob = 0; blob < BLOBS; blob++) {
      const before = await o.balance?.();
      started = Date.now();
      const place = await publishBlob(o.celestia, operator, copy, blob);
      const seconds = secondsSince(started);
      const after = await o.balance?.();
      places.push(place);
      const published: TrialBlob = {
        copy: position,
        blob,
        bytes: lengths[blob]!,
        shares: shareCount(lengths[blob]!),
        height: place.height,
        start: place.start,
        squareSize: (await o.celestia.block(place.height)).squareSize,
        seconds,
        feeUtia: before === undefined || after === undefined ? undefined : before - after,
      };
      report.blobs.push(published);
      const fee = published.feeUtia === undefined ? '' : `, ${published.feeUtia} utia`;
      log(`copy ${position} blob ${blob}: ${published.bytes} bytes in block ${place.height} at share ${place.start} of a square ${published.squareSize} wide, ${seconds} s${fee}`);
    }
    started = Date.now();
    const download = await downloadKept(o.tools, o.celestia, operator, places, hexToBytes(copy.entry), TABLES_BYTES, join(o.folder, `download-${position}.bin`));
    if (!download.ok) throw new Error(`The kept copy at position ${position} did not download: ${download.reason}`);
    report.downloadSeconds.push(secondsSince(started));
    log(`copy ${position} downloaded and checked in ${report.downloadSeconds.at(-1)} s`);
  }
  return report;
}

const secondsSince = (started: number): number => Math.round((Date.now() - started) / 100) / 10;
