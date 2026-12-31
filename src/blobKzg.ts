// KZG commitments and proofs for blobs (src/blobs.ts). The proofs of a blob's cells (EIP-7594) come from
// node-eth-kzg, native code made from Rust, with a package for each platform it runs on. Commitments, a
// blob's one proof and the proofs of its elements come from micro-eth-signer and Ethereum's trusted setup
// (EIP-4844), which node-eth-kzg carries as well.
import { createRequire } from 'node:module';
import type { DasContextJs } from '@crate-crypto/node-eth-kzg';
import { trustedSetup } from '@paulmillr/trusted-setups/fast-kzg.js';
import { KZG } from 'micro-eth-signer/kzg.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from './bytes.ts';
import type { HDAccount } from 'viem/accounts';
import { encodeBlob, type BlobProver } from './blobs.ts';
import { sendBlob, type Evm } from './evm.ts';

const fromHex = (h: string): Uint8Array => hexToBytes(h.startsWith('0x') ? h.slice(2) : h);
const toHex = (b: Uint8Array): string => `0x${bytesToHex(b)}`;

/**
 * Commitments are asked for several times for one blob: when its transaction's gas is estimated,
 * when its sidecar is built, and for each opening. Each takes the library about half a second,
 * so the last few are kept.
 */
const KEPT = 8;

let library: KZG | undefined;
/** The library that makes cell proofs, once it is loaded. */
let cellLibrary: DasContextJs | undefined;
let shared: BlobProver | undefined;

/**
 * Loads the library that makes cell proofs. That takes seconds, in which the process does nothing else, so
 * a client that posts in blobs loads it as it starts and not within a phase. Otherwise the first proofs
 * load it, and a client that makes none needs no package of it for its platform.
 */
export function loadCellProofs(): DasContextJs {
  if (!cellLibrary) {
    const { DasContextJs: Library } = createRequire(import.meta.url)('@crate-crypto/node-eth-kzg') as typeof import('@crate-crypto/node-eth-kzg');
    // With its tables of points worked out ahead it is faster, and takes ten times the memory.
    cellLibrary = Library.create({ usePrecomp: false });
  }
  return cellLibrary;
}

/** The process's own BlobProver, whose commitments every user of it shares. */
export function sharedBlobProver(): BlobProver {
  return (shared ??= blobProver());
}

/** A BlobProver backed by the two libraries. */
export function blobProver(): BlobProver {
  library ??= new KZG(trustedSetup);
  const kzg = library;
  const commitments = new Map<string, Uint8Array>();
  return {
    commitment(blob) {
      const key = bytesToHex(sha256(blob));
      const known = commitments.get(key);
      if (known) return known;
      const made = fromHex(kzg.blobToKzgCommitment(toHex(blob)));
      if (commitments.size >= KEPT) commitments.delete(commitments.keys().next().value!);
      commitments.set(key, made);
      return made;
    },
    blobProof(blob, commitment) {
      return fromHex(kzg.computeBlobProof(toHex(blob), toHex(commitment)));
    },
    cellProofs(blob) {
      return loadCellProofs().computeCellsAndKzgProofs(blob).proofs;
    },
    pointProof(blob, point) {
      const [proof, value] = kzg.computeProof(toHex(blob), point);
      return { proof: fromHex(proof), value: hexToBytes((value.startsWith('0x') ? value.slice(2) : value).padStart(64, '0')) };
    },
  };
}

/**
 * Sends one blob to a local chain and waits for it, however long that takes. Anvil loads its KZG
 * setup when it first sees a blob, which takes it seconds, and longer on a busy machine than a
 * client waits for an answer; a blob sent first keeps that out of the posts that count.
 */
export async function warmUpBlobs(evm: Evm, from: HDAccount, prover: BlobProver): Promise<void> {
  const timeout = 300_000;
  const hash = await sendBlob(evm, from, { to: from.address }, { data: `0x${bytesToHex(encodeBlob(new Uint8Array(0)))}`, prover }, timeout);
  await evm.publicClient.waitForTransactionReceipt({ hash, timeout });
}
