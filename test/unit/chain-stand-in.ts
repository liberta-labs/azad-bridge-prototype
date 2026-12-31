// What the unit tests that stand in for a chain share: made-up logs of the ceremony and the selection
// contract, and the error a view gives for an epoch whose storage has gone to a later one.
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  getAddress,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { loadArtifact } from '../../src/evm.ts';

/** An address, and a word, of one byte repeated. */
export const address = (fill: string): Address => getAddress(`0x${fill.repeat(20)}`);
export const word = (fill: string): Hex => `0x${fill.repeat(32)}`;

export const CEREMONY = address('11');
export const SELECTION = address('22');
const ABI = { [CEREMONY]: loadArtifact('Ceremony').abi as Abi, [SELECTION]: loadArtifact('Selection').abi as Abi };

/** A log of the ceremony contract, or of another, with the event's values by name. */
export function logOf(eventName: string, values: Record<string, unknown>, blockNumber: bigint, from: Address = CEREMONY): Log {
  const abi = ABI[from]!;
  const event = abi.find((item): item is AbiEvent => item.type === 'event' && item.name === eventName)!;
  const data = event.inputs.filter((input) => !input.indexed);
  return {
    address: from,
    topics: encodeEventTopics({ abi, eventName, args: values } as never) as [Hex, ...Hex[]],
    data: encodeAbiParameters(data, data.map((input) => values[input.name!])),
    blockNumber,
    blockHash: word('00'),
    transactionHash: word('01'),
    transactionIndex: 0,
    logIndex: 0,
    removed: false,
  } as Log;
}

/** What a view of the selection contract throws for an epoch whose storage has gone to a later one. */
export function expired(functionName: string, epoch: bigint): Error {
  const abi = ABI[SELECTION]!;
  const data = encodeErrorResult({ abi, errorName: 'Selection__Expired', args: [epoch] });
  return new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName }), { abi, args: [], functionName });
}
