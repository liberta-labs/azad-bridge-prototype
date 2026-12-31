// What a stage 2 client reads from the chain to work out a request's transactions: the batch's
// assignment of operators and circuits, which the transaction set logs when the epoch opens, and
// each circuit's entry, which the circuit check logs when its operator commits. From them come the
// request's messages, which signers sign and a depositor checks, and the context the contracts take
// to work the same messages out (ChallengeSet.Context).
import { decodeEventLog, encodeAbiParameters, zeroAddress, type Address, type Hex, type Log } from 'viem';
import { bytesToHex, hexToBytes } from './bytes.ts';
import {
  buildChallengeSet,
  circuitHashesOfEntry,
  ENTRY_BYTES,
  operatorHints,
  type ChallengeSet,
  type ChallengeSetParams,
} from './challengeSet.ts';
import { keptPositions } from './circuitStock.ts';
import type { Committee } from './committee.ts';
import { loadArtifact, type Evm } from './evm.ts';
import { merkleProof, splitItems } from './merkle.ts';
import type { SelectionClient } from './selection.ts';
import type { DepositRequest } from './txset.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/**
 * One operator's place in a batch's assignment (`ChallengeSet.BatchOpened`): the operator's position
 * in the transaction set's register in four bytes, the place of its circuit's commit among the
 * operator's cleared commits in three, and the circuit's place among that commit's kept copies in
 * two.
 */
export const PLACE_BYTES = 9;

/** A place as the assignment gives it. */
export type AssignedPlace = { operator: number; commit: number; copy: number };

/** A place with its commit's number, and the circuit's position in that commit. */
export type Place = AssignedPlace & { number: bigint; position: number };

/** A batch as the transaction set logged it when its epoch opened. */
export type OpenedBatch = { epoch: bigint; first: bigint; count: number; root: Hex; assignment: Uint8Array };

/** An operator as the transaction set's register holds it. */
export type RegisteredOperator = {
  account: Address;
  /** x-only Bitcoin key. */
  key: Uint8Array;
  /** The output script its payouts pay. */
  script: Uint8Array;
};

/** A cleared commit in an operator's stock: its number, and the positions its draw kept, in order. */
export type StockedCommit = { number: bigint; kept: number[] };

/**
 * How many operators every request has, the transaction set's register of operators, and each
 * operator's stock. The register and the stocks grow, so an entry is read when a batch names it. An
 * entry never changes, so each is read once.
 */
export type Stage2Roster = {
  operatorsPerRequest: number;
  /** The operator at a position in the register. */
  operator(index: number): Promise<RegisteredOperator>;
  /** The commit at a place of the stock of the operator at a position in the register. */
  commit(operator: number, index: number): Promise<StockedCommit>;
};

/** A roster that reads the transaction set at `challengeSet`, and the circuit check it names. */
export function rosterOf(evm: Evm, challengeSet: Address, operatorsPerRequest: number): Stage2Roster {
  const abi = loadArtifact('ChallengeSet').abi;
  const call = (functionName: string, args: unknown[] = []): Promise<unknown> => evm.publicClient.readContract({ address: challengeSet, abi, functionName, args });
  const operators = new Map<number, Promise<RegisteredOperator>>();
  const commits = new Map<string, Promise<StockedCommit>>();
  const once = <K, V>(read: Map<K, Promise<V>>, key: K, load: () => Promise<V>): Promise<V> => {
    let entry = read.get(key);
    if (!entry) {
      entry = load();
      read.set(key, entry);
      entry.catch(() => read.delete(key));
    }
    return entry;
  };
  const operator = (index: number): Promise<RegisteredOperator> =>
    once(operators, index, async () => {
      const o = (await call('operatorAt', [BigInt(index)])) as { account: Address; key: Hex; script: Hex };
      return { account: o.account, key: hexToBytes(o.key.slice(2)), script: hexToBytes(o.script.slice(2)) };
    });
  const commit = (index: number, at: number): Promise<StockedCommit> =>
    once(commits, `${index}/${at}`, async () => {
      const [{ account }, { number }, circuitCheck] = await Promise.all([
        operator(index),
        call('commitAt', [BigInt(index), BigInt(at)]) as Promise<{ number: bigint }>,
        call('STOCK') as Promise<Address>,
      ]);
      if (number === 0n) throw new Error(`Operator ${index} has no cleared commit at place ${at}`);
      const stock = (await evm.publicClient.readContract({
        address: circuitCheck,
        abi: loadArtifact('CircuitCheck').abi,
        functionName: 'stockOf',
        args: [account, number],
      })) as { copies: number; kept: readonly [bigint, bigint] };
      return { number, kept: keptPositions({ copies: Number(stock.copies), kept: stock.kept }) };
    });
  return { operatorsPerRequest, operator, commit };
}

/**
 * How many requests an operator can back, counted up to `limit`: as many as the free shares of its
 * epoch bond cover, or as it has circuits left to hand out, whichever is fewer. Shares and circuits
 * that count only from a later opening are counted too. Zero for an address that has not registered.
 */
export async function requestsAnOperatorCanBack(evm: Evm, challengeSet: Address, operator: Address, limit = 1n): Promise<bigint> {
  const abi = loadArtifact('ChallengeSet').abi;
  const read = async (functionName: string, args: unknown[]): Promise<bigint> =>
    (await evm.publicClient.readContract({ address: challengeSet, abi, functionName, args })) as bigint;
  const slot = await read('operatorSlot', [operator]);
  return slot === 0n ? 0n : read('capacityOf', [slot - 1n, limit]);
}

/**
 * The operators the requests of `epoch`, the epoch being mined, can draw when it opens, by address in
 * lower case, with the requests each can back, counted up to `limit`: the miners of the operator lists
 * of the credit window before it, which are final, but for those that can back none.
 */
export async function drawableOperators(selection: SelectionClient, challengeSet: Address, epoch: bigint, limit: bigint): Promise<Map<string, bigint>> {
  const window = BigInt(await selection.creditWindow());
  const drawable = new Map<string, bigint>();
  for (let from = epoch > window ? epoch - window : 1n; from < epoch; from++) {
    for (const { miner } of await selection.operatorList(from)) {
      const operator = miner.toLowerCase();
      if (!drawable.has(operator)) drawable.set(operator, await requestsAnOperatorCanBack(selection.evm, challengeSet, miner, limit));
    }
  }
  return new Map([...drawable].filter(([, requests]) => requests > 0n));
}

function decoded(abi: ReturnType<typeof loadArtifact>['abi'], log: Log): { eventName: string; args: Record<string, unknown> } | undefined {
  try {
    return decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
  } catch {
    return undefined;
  }
}

/** The batch that starts at request `first`, from the transaction set's log. */
export async function readBatch(evm: Evm, challengeSet: Address, first: bigint): Promise<OpenedBatch> {
  const abi = loadArtifact('ChallengeSet').abi;
  for (const log of await evm.logs(challengeSet)) {
    const event = decoded(abi, log);
    if (event?.eventName !== 'BatchOpened' || event.args.first !== first) continue;
    return {
      epoch: event.args.epoch as bigint,
      first,
      count: Number(event.args.count as bigint),
      root: event.args.root as Hex,
      assignment: hexToBytes((event.args.assignment as Hex).slice(2)),
    };
  }
  throw new Error(`No batch opened at request ${first}`);
}

/** The places of the request at `index` in its batch, as the batch's assignment gives them. */
export function assignedPlaces(batch: OpenedBatch, index: number, operatorsPerRequest: number): AssignedPlace[] {
  const part = requestPart(batch, index, operatorsPerRequest);
  const number = (from: number, bytes: number): number => part.slice(from, from + bytes).reduce((n, b) => n * 256 + b, 0);
  return Array.from({ length: operatorsPerRequest }, (_, k) => {
    const at = k * PLACE_BYTES;
    return { operator: number(at, 4), commit: number(at + 4, 3), copy: number(at + 7, 2) };
  });
}

/** The places of the request at `index` in its batch, each with its circuit's commit and position. */
export async function placesOf(roster: Stage2Roster, batch: OpenedBatch, index: number): Promise<Place[]> {
  return Promise.all(
    assignedPlaces(batch, index, roster.operatorsPerRequest).map(async (place) => {
      const { number, kept } = await roster.commit(place.operator, place.commit);
      const position = kept[place.copy];
      if (position === undefined) throw new Error(`Commit ${number} of operator ${place.operator} keeps no copy at place ${place.copy}`);
      return { ...place, number, position };
    }),
  );
}

/** The bytes of the request at `index` in its batch's assignment. */
export function requestPart(batch: OpenedBatch, index: number, operatorsPerRequest: number): Uint8Array {
  const size = PLACE_BYTES * operatorsPerRequest;
  return batch.assignment.slice(index * size, (index + 1) * size);
}

/** Every entry of an operator's commit, in order of position, from the circuit check's log. */
export async function readEntries(evm: Evm, circuitCheck: Address, operator: Address, number: bigint): Promise<Uint8Array[]> {
  const abi = loadArtifact('CircuitCheck').abi;
  for (const log of await evm.logs(circuitCheck)) {
    const event = decoded(abi, log);
    if (event?.eventName !== 'Committed') continue;
    if ((event.args.operator as Address).toLowerCase() !== operator.toLowerCase() || event.args.number !== number) continue;
    return splitItems(hexToBytes((event.args.entries as Hex).slice(2)), ENTRY_BYTES);
  }
  throw new Error(`No commit ${number} of ${operator}`);
}

/** A request's transactions, and the context the contracts take to work them out. */
export type Stage2Request = {
  set: ChallengeSet;
  /** The request's operators, by position in the transaction set's register, in the request's order. */
  operators: number[];
  /** Their x-only Bitcoin keys, in the same order. */
  operatorKeys: Uint8Array[];
  /** `abi.encode(ChallengeSet.Context)`. */
  context: Hex;
};

/**
 * Works out a request's transactions from its batch and its circuits' entries, as a signer or a
 * depositor does, and the context the contracts take for them.
 */
export async function stage2Request(
  evm: Evm,
  addresses: { challengeSet: Address; circuitCheck: Address },
  roster: Stage2Roster,
  committee: Committee,
  request: DepositRequest,
  requestId: bigint,
  batch: OpenedBatch,
  params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'>,
): Promise<Stage2Request> {
  const index = Number(requestId - batch.first);
  if (index < 0 || index >= batch.count) throw new Error(`Request ${requestId} is not in the batch from ${batch.first}`);
  const k = roster.operatorsPerRequest;
  const places = await placesOf(roster, batch, index);
  const operators = await Promise.all(places.map((p) => roster.operator(p.operator)));
  const entries = await Promise.all(places.map((p, i) => readEntries(evm, addresses.circuitCheck, operators[i]!.account, p.number)));
  const set = buildChallengeSet(
    committee,
    request,
    requestId,
    places.map((p, i) => circuitHashesOfEntry(entries[i]![p.position]!)),
    { ...params, operatorScripts: operators.map((o) => o.script), operatorKeys: operators.map((o) => o.key) },
  );
  const parts = splitItems(batch.assignment, PLACE_BYTES * k);
  const circuits = places.map((p, i) => {
    const hints = operatorHints(set.operators[i]!);
    return {
      position: p.position,
      entry: hex(entries[i]![p.position]!),
      entryProof: merkleProof(entries[i]!, p.position).map(hex),
      claimConnectorHint: hints.claimConnector,
      proofCoinHints: hints.proofCoins as [[bigint, bigint], [bigint, bigint], [bigint, bigint]],
      proofConnectorHint: hints.proofConnector,
    };
  });
  const context = encodeAbiParameters(CONTEXT_ABI, [
    {
      first: batch.first,
      assignment: hex(parts[index]!),
      assignmentProof: merkleProof(parts, index).map(hex),
      circuits,
    },
  ]);
  return { set, operators: places.map((p) => p.operator), operatorKeys: operators.map((o) => o.key), context };
}

/** ChallengeSet.Context, as `abi.encode` writes it. */
export const CONTEXT_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'first', type: 'uint256' },
      { name: 'assignment', type: 'bytes' },
      { name: 'assignmentProof', type: 'bytes32[]' },
      {
        name: 'circuits',
        type: 'tuple[]',
        components: [
          { name: 'position', type: 'uint16' },
          { name: 'entry', type: 'bytes' },
          { name: 'entryProof', type: 'bytes32[]' },
          { name: 'claimConnectorHint', type: 'uint256[2]' },
          { name: 'proofCoinHints', type: 'uint256[2][3]' },
          { name: 'proofConnectorHint', type: 'uint256[2]' },
        ],
      },
    ],
  },
] as const;

/** What a client reads once from a stage 2 transaction set: where its stock and its portal are, a reader of its register, and its settings. */
export type Stage2View = {
  addresses: { challengeSet: Address; circuitCheck: Address; portal: Address };
  roster: Stage2Roster;
  params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'>;
};

/** Reads a stage 2 transaction set's settings from the chain. */
export async function readStage2(evm: Evm, challengeSet: Address, network: ChallengeSetParams['network']): Promise<Stage2View> {
  const abi = loadArtifact('ChallengeSet').abi;
  const read = (functionName: string, args: unknown[] = []): Promise<unknown> => evm.publicClient.readContract({ address: challengeSet, abi, functionName, args });
  const [stock, portal, perRequest, depositUnit, coin, burn, firstWait, secondWait, timeout] = await Promise.all([
    read('STOCK'),
    read('BOND'),
    read('OPERATORS_PER_REQUEST'),
    read('DEPOSIT_UNIT'),
    read('COIN_VALUE'),
    read('CHALLENGE_BURN'),
    read('FIRST_WAIT_BLOCKS'),
    read('SECOND_WAIT_BLOCKS'),
    read('TIMEOUT_BLOCKS'),
  ]);
  return {
    addresses: { challengeSet, circuitCheck: stock as Address, portal: portal as Address },
    roster: rosterOf(evm, challengeSet, Number(perRequest)),
    params: {
      depositUnitSats: BigInt(depositUnit as bigint),
      coinSats: BigInt(coin as bigint),
      firstWaitBlocks: Number(firstWait),
      secondWaitBlocks: Number(secondWait),
      proofDeadlineBlocks: Number(timeout) - Number(firstWait),
      challengeBurnSats: BigInt(burn as bigint),
      labelHash: 'sha256',
      network,
    },
  };
}

/** The stage 2 contracts a client works with besides the ceremony, all found from the portal. */
export type Stage2Contracts = {
  portal: Address;
  desk: Address;
  token: Address;
  /** STUB: the header source the portal and the desk read Bitcoin from. */
  headers: Address;
  challengeSet: Address;
  circuitCheck: Address;
  /** STUB: the light client the circuit check reads Celestia's data roots from. */
  lightClient: Address;
  /** The gate to zBTC on Aztec, where the deployment has one. */
  gate?: Address;
};

/** Reads where the stage 2 contracts are from the portal, which names the rest. */
export async function readStage2Contracts(evm: Evm, portal: Address): Promise<Stage2Contracts> {
  const read = (address: Address, contract: string, functionName: string): Promise<Address> =>
    evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args: [] }) as Promise<Address>;
  const [desk, token, headers, challengeSet] = await Promise.all([
    read(portal, 'ChallengePortal', 'DESK'),
    read(portal, 'ChallengePortal', 'TOKEN'),
    read(portal, 'ChallengePortal', 'HEADERS'),
    read(portal, 'ChallengePortal', 'CHALLENGES'),
  ]);
  const circuitCheck = await read(challengeSet, 'ChallengeSet', 'STOCK');
  // A portal deployed before the private token was wired in has no gate to read.
  const gate = await read(portal, 'ChallengePortal', 'AZTEC').catch(() => zeroAddress);
  return {
    portal,
    desk,
    token,
    headers,
    challengeSet,
    circuitCheck,
    lightClient: await read(circuitCheck, 'CircuitCheck', 'LIGHT_CLIENT'),
    ...(gate === zeroAddress ? {} : { gate }),
  };
}
