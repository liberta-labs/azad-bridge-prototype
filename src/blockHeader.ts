// An Ethereum block's header as the circuit check takes it to record a draw (BlockHeaderLib): the
// RLP list whose keccak256 is the block's hash. The node reports the header's fields, and the
// encoding is checked against the hash it reports, so a field this code leaves out or gets wrong
// shows up here and not as a revert on chain.
import { hexToBytes, keccak256, toRlp, type Hex } from 'viem';
import type { Evm } from './evm.ts';

type RpcBlock = Record<string, Hex | null | undefined>;

/** The header's fields in RLP order. Fields after `nonce` exist only from the fork that added them, so a block that lacks one lacks all after it. */
const FIELDS = [
  ['parentHash', 'bytes'],
  ['sha3Uncles', 'bytes'],
  ['miner', 'bytes'],
  ['stateRoot', 'bytes'],
  ['transactionsRoot', 'bytes'],
  ['receiptsRoot', 'bytes'],
  ['logsBloom', 'bytes'],
  ['difficulty', 'number'],
  ['number', 'number'],
  ['gasLimit', 'number'],
  ['gasUsed', 'number'],
  ['timestamp', 'number'],
  ['extraData', 'bytes'],
  ['mixHash', 'bytes'],
  ['nonce', 'bytes'],
  ['baseFeePerGas', 'number'],
  ['withdrawalsRoot', 'bytes'],
  ['blobGasUsed', 'number'],
  ['excessBlobGas', 'number'],
  ['parentBeaconBlockRoot', 'bytes'],
  ['requestsHash', 'bytes'],
  ['blockAccessListHash', 'bytes'],
  ['slotNumber', 'number'],
] as const;

/** A number as RLP writes it: its big-endian bytes with no leading zero, and zero as no bytes. */
function numberItem(value: Hex): Hex {
  const n = BigInt(value);
  if (n === 0n) return '0x';
  const digits = n.toString(16);
  return `0x${digits.length % 2 === 1 ? '0' : ''}${digits}`;
}

/** The RLP encoding of the header of block `number`, checked against the block's hash. */
export async function blockHeaderRlp(evm: Evm, number: bigint): Promise<Uint8Array> {
  const block = (await evm.publicClient.request({
    method: 'eth_getBlockByNumber',
    params: [`0x${number.toString(16)}`, false],
  })) as RpcBlock | null;
  if (!block) throw new Error(`Block ${number} is not known`);
  const items: Hex[] = [];
  for (const [name, kind] of FIELDS) {
    const value = block[name];
    if (value === undefined || value === null) break;
    items.push(kind === 'number' ? numberItem(value) : value);
  }
  const rlp = toRlp(items);
  if (keccak256(rlp) !== block.hash) throw new Error(`The header built for block ${number} does not hash to the block's hash`);
  return hexToBytes(rlp);
}
