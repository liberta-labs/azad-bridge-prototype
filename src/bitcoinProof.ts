// Proof that a transaction is in a Bitcoin block, in the form the portal contract checks
// (SPEC.md section 5.6).
//
// Bitcoin Core and block explorers show hashes in the reverse of the byte order Bitcoin
// hashes them in. The contracts use the hashing order throughout, so everything here does
// too, and `fromShown` converts at the edge.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import { RPC_NOT_FOUND, RpcError, type BitcoinRpc } from './rpc.ts';

/** A block header is always 80 bytes. */
export const HEADER_SIZE = 80;

export const doubleSha256 = (data: Uint8Array): Uint8Array => sha256(sha256(data));

/** A hash as Bitcoin Core shows it, in the byte order Bitcoin hashes it in. */
export const fromShown = (shown: string): Uint8Array => hexToBytes(shown).reverse();

/** A hash in hashing order, as Bitcoin Core shows it. */
export const toShown = (hash: Uint8Array): string => bytesToHex(Uint8Array.from(hash).reverse());

/** The hash of a block, from its header. */
export function blockHash(header: Uint8Array): Uint8Array {
  if (header.length !== HEADER_SIZE) throw new Error(`A block header is ${HEADER_SIZE} bytes`);
  return doubleSha256(header);
}

/** The Merkle root a header commits to. It follows the version and the previous block's hash. */
export function headerMerkleRoot(header: Uint8Array): Uint8Array {
  if (header.length !== HEADER_SIZE) throw new Error(`A block header is ${HEADER_SIZE} bytes`);
  return header.slice(36, 68);
}

/**
 * The Merkle root over a block's transaction IDs, and the proof for the one at `index`: its
 * sibling at every level, lowest first. A level with an odd number of nodes pairs its last
 * node with itself.
 */
export function merkleInclusion(txids: Uint8Array[], index: number): { root: Uint8Array; proof: Uint8Array[] } {
  if (txids.length === 0) throw new Error('A block has at least one transaction');
  if (!Number.isInteger(index) || index < 0 || index >= txids.length) throw new Error(`There is no transaction ${index} in the block`);
  const proof: Uint8Array[] = [];
  let level = txids;
  let at = index;
  while (level.length > 1) {
    proof.push(level[at ^ 1] ?? level[at]!);
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(doubleSha256(concatBytes(level[i]!, level[i + 1] ?? level[i]!)));
    }
    level = next;
    at >>= 1;
  }
  return { root: level[0]!, proof };
}

/** Where a transaction is in a block, with the block's header and height. */
export type Inclusion = {
  /** The block's hash, in hashing order. */
  blockHash: Uint8Array;
  header: Uint8Array;
  height: number;
  /** The transaction's position in the block. */
  index: number;
  proof: Uint8Array[];
};

/** Whether the node's mempool holds a transaction, by its ID as Bitcoin Core shows it. */
export async function inMempool(rpc: BitcoinRpc, txidShown: string): Promise<boolean> {
  try {
    await rpc.call('getmempoolentry', [txidShown]);
    return true;
  } catch (err) {
    if (err instanceof RpcError && err.code === RPC_NOT_FOUND) return false;
    throw err;
  }
}

/**
 * The block a transaction confirmed in, from height `fromHeight` up to the tip: its hash as
 * Bitcoin Core shows it, and its height. Undefined while the transaction has not confirmed.
 * It reads blocks one by one, so it works on a pruned node without a transaction index, as
 * long as the blocks are recent.
 */
export async function findBlockOf(rpc: BitcoinRpc, txidShown: string, fromHeight: number): Promise<{ hash: string; height: number } | undefined> {
  if (await inMempool(rpc, txidShown)) return undefined;
  const tip = await rpc.call<number>('getblockcount');
  for (let height = Math.max(fromHeight, 0); height <= tip; height++) {
    const hash = await rpc.call<string>('getblockhash', [height]);
    const block = await rpc.call<{ tx: string[] }>('getblock', [hash, 1]);
    if (block.tx.includes(txidShown)) return { hash, height };
  }
  return undefined;
}

/**
 * Builds the inclusion proof of a transaction from a Bitcoin Core node's own answers. The
 * root is rebuilt from the block's transaction list and compared with the header, so a node
 * that answers inconsistently is caught here and not by a failed mint.
 */
export async function inclusionOf(rpc: BitcoinRpc, txidShown: string, blockHashShown: string): Promise<Inclusion> {
  const block = await rpc.call<{ tx: string[]; height: number }>('getblock', [blockHashShown, 1]);
  const header = hexToBytes(await rpc.call<string>('getblockheader', [blockHashShown, false]));
  const index = block.tx.indexOf(txidShown);
  if (index < 0) throw new Error(`Transaction ${txidShown} is not in block ${blockHashShown}`);
  const { root, proof } = merkleInclusion(block.tx.map(fromShown), index);
  if (!equalBytes(root, headerMerkleRoot(header))) throw new Error(`Block ${blockHashShown}: the transaction list does not hash to the header's Merkle root`);
  const hash = blockHash(header);
  if (toShown(hash) !== blockHashShown) throw new Error(`Block ${blockHashShown}: the header hashes to another block`);
  return { blockHash: hash, header, height: block.height, index, proof };
}
