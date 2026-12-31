// Client for the Selection contract, with the stub controller build step 2 runs it under.
// ceremonyClient.ts attaches to a Selection contract that the ceremony contract controls.
//
// Testnets only: it works through a connection from evm.ts.
import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseEventLogs,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import type { SelectionParams } from './config.ts';
import { creditParts, picksOf, type DrawRules } from './draw.ts';
import { loadArtifact, NotSentError, revertedWith, sendCall, type Evm, type SendOptions } from './evm.ts';
import { keyY } from './hints.ts';
import { claimHashOf, seedFor, targetFor } from './miner.ts';

export type EpochInfo = {
  /** Zero until the contract has fixed it. Miners use SelectionClient.seed instead. */
  seed: Hex;
  difficulty: bigint;
  /** The block whose hash the seed is made from. */
  seedBlock: bigint;
  miningOpenedAt: bigint;
  cutoff: bigint;
  filledAt: bigint;
  seats: number;
  standbys: number;
  finalized: boolean;
  /** Whether the contract has fixed the seed. */
  seeded: boolean;
  /**
   * The logarithm to base two of the signers' difficulty, rounded down: how many leading bits of every
   * solution hash under the signers' target are zero. The word of an entry under that target keeps the
   * bits after them.
   */
  signerShift: number;
  /**
   * The same for the operators' difficulty, for the word of an entry that is not under the signers'
   * target. Equal to `signerShift` where there is no operator list.
   */
  operatorShift: number;
  /** How many places of its ranking hold a solution. */
  ranked: number;
};

/**
 * What says which bits of a solution hash an epoch's words keep (`prefixOf`): the signers' difficulty,
 * whose target parts the epoch's hashes in two, and the shift of each part. `EpochInfo` holds them while
 * the contract stores the epoch, and `shiftsFor` makes them from the difficulties its opening named.
 */
export type EpochShifts = Pick<EpochInfo, 'difficulty' | 'signerShift' | 'operatorShift'>;

/** The draw that picks an epoch's committee from credit, as the contract keeps it. */
export type DrawInfo = {
  /** The block whose random value seeds the draw, or 0 for an epoch with no draw. */
  seedBlock: bigint;
  /** When the seed was stored, which opened the check-ins, or 0 while it is not. */
  seededAt: bigint;
  /** How many places the draw has: the epoch's seats and standby places. */
  places: number;
  /** The picks checked in for and not taken out again, as a bitmap. The first `places` of them hold the places. */
  present: bigint;
  /** The draw's seed, or zero while it is not stored. */
  seed: Hex;
};

/** What an epoch was mined with, as the contract's event log keeps it for good. */
export type MinedEpoch = {
  /** The block whose hash the seed is made from. */
  seedBlock: bigint;
  /** The seed, once the contract has fixed it. */
  seed?: Hex;
  difficulty: bigint;
  /** The operators' difficulty, where the contract has an operator list. */
  operatorDifficulty?: bigint;
  seats: number;
  standbys: number;
  /** Whether the ranking can no longer change. */
  finalized: boolean;
};

/** A check-in for a pick of a draw, with the credit the pick landed on and the key shown for the draw, from the contract's event log. */
export type CheckInRecord = { epoch: bigint; owner: Address; credit: bigint; key: Uint8Array; shown: ShownKey; blockNumber: bigint };

/** An epoch's operator list as the contract keeps it. */
export type OperatorEpochInfo = {
  difficulty: bigint;
  /** When the list filled, or 0 while it has not. */
  filledAt: bigint;
  /** How many places the list has. */
  places: number;
  /** How many of them hold a solution. */
  listed: number;
};

/**
 * A ranked solution as its reveal showed it: the entry the contract keeps a word for, and which a
 * caller hands in wherever the contract needs its fields.
 */
export type RankedEntry = {
  solutionHash: Hex;
  /** The address that claimed and revealed the solution, which signs for its place. */
  miner: Address;
  /**
   * The root of the list of signing keys the reveal registered, one for each draw the credit
   * counts in (keyList.ts); zero for a solution on the operator list only.
   */
  keyRoot: Hex;
  /**
   * The number of the claim the solution was revealed under. A lower number is an earlier claim. 0
   * for an operator's solution revealed with no claim.
   */
  claimNumber: bigint;
};

/** A solution as a miner claims it: its nonce, and the address it was mined for. */
export type ClaimedSolution = { nonce: bigint; payout: Address };

/**
 * A solution as its miner reveals it, with the root of the list of keys that will sign for its
 * place in the draws it counts in (keyList.ts), or zero for one that stands for an operator place
 * only. It is revealed under the earliest claim of it unless `claimNumber` names one, or is 0 for
 * an operator's solution that needs none.
 */
export type RevealedSolution = ClaimedSolution & { keyRoot: Hex; claimNumber?: bigint };

/** A key of a credit's list as the contracts take it, with its path to the list's root. */
export type ShownKey = { prefix: number; x: Hex; proof: Hex[] };

/**
 * A place of an epoch's committee: the credit that holds it, its entry, and the key the credit's
 * check-in showed for the epoch, which the place signs with.
 */
export type DrawnPlace = RankedEntry & { credit: bigint; key: Uint8Array; shown: ShownKey };

/**
 * What a credit's owner checks in with: the number of the pick the credit counts at, the credit, and
 * its key for the draw. `entry` is the entry that earned the credit, where the owner has read it: a
 * check-in then sends that one, and reads none of its own.
 */
export type OwnCheckIn = { pick: number; credit: bigint; key: ShownKey; entry?: RankedEntry };

/** The contract's errors that say one credit of a check-in is not its sender's to check in with. */
const CHECK_IN_REFUSALS = ['Selection__NotLive', 'Selection__NotOwner', 'Selection__WrongEntry'] as const;

/** Why the contract refused a check-in, where it named one of its credits: its error, and the credit. */
export type CheckInRefusal = { error: (typeof CHECK_IN_REFUSALS)[number]; credit: bigint };

/**
 * What a failed check-in says of one of its credits, or undefined for any other failure. The contract
 * names the first credit it refuses: `Selection__NotLive` for one a fault cancelled, and
 * `Selection__WrongEntry` or `Selection__NotOwner` for an entry that is not the one that earned it, or
 * not the sender's.
 */
export function checkInRefusal(err: unknown): CheckInRefusal | undefined {
  const refused = err instanceof NotSentError ? err.cause : err;
  if (!(refused instanceof BaseError)) return undefined;
  const reverted = refused.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return undefined;
  const error = CHECK_IN_REFUSALS.find((name) => name === reverted.data?.errorName);
  const credit = reverted.data?.args?.[0];
  return error !== undefined && typeof credit === 'bigint' ? { error, credit } : undefined;
}

/**
 * A solution as its reveal entered an epoch's ranking or operator list: its entry, the nonce and the
 * address it was mined for that its puzzle hash is made of, and the block the reveal is in.
 */
export type RankedReveal = RankedEntry & ClaimedSolution & { blockNumber: bigint };

/** How many low bits of an entry's word hold the digest of its fields. Matches Selection.DIGEST_BITS. */
const DIGEST_BITS = 184n;
/** How many bits above the digest hold the entry's claim number. Matches Selection.CLAIM_BITS. */
const CLAIM_BITS = 32n;
/** How many bits of a solution hash a prefix keeps, below its top bit. Matches Selection.HASH_BITS. */
const HASH_BITS = 256n - DIGEST_BITS - CLAIM_BITS - 1n;
const WORD_MASK = (1n << 256n) - 1n;

const ENTRY_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'solutionHash', type: 'bytes32' },
    { name: 'miner', type: 'address' },
    { name: 'keyRoot', type: 'bytes32' },
    { name: 'claimNumber', type: 'uint64' },
  ],
} as const;

/**
 * An epoch's shifts from its two difficulties, as Selection sets them where mining opens: the logarithm
 * to base two of each, rounded down, and the signers' for both where there is no operator list.
 */
export function shiftsFor(difficulty: bigint, operatorDifficulty?: bigint): EpochShifts {
  const signerShift = log2(difficulty);
  return { difficulty, signerShift, operatorShift: operatorDifficulty === undefined ? signerShift : log2(operatorDifficulty) };
}

/** The logarithm to base two of a difficulty, which is at least one, rounded down. */
function log2(difficulty: bigint): number {
  return difficulty.toString(2).length - 1;
}

/**
 * The prefix of a solution hash, the 40 bits its entry's word keeps of it. The contract keeps its lists
 * in the order of their prefixes, and takes two solutions with one prefix for one solution. The top bit
 * says which target the hash is under: zero for the signers', and one for a hash that is not under it.
 * Below it are the 39 bits of the hash that follow the leading zero bits its target's shift counts.
 * Every hash under the signers' target is lower than every hash that is not, so two hashes compare as
 * their prefixes do, but for a pair whose prefixes are equal. Matches Selection._prefixOf.
 */
export function prefixOf(shifts: EpochShifts, solutionHash: Hex): bigint {
  const hash = BigInt(solutionHash);
  // A hash equal to the target is not under it, as PuzzleLib.meetsTarget has it.
  const forSigners = hash < targetFor(shifts.difficulty);
  const kept = ((hash << BigInt(forSigners ? shifts.signerShift : shifts.operatorShift)) & WORD_MASK) >> (256n - HASH_BITS);
  return forSigners ? kept : (1n << HASH_BITS) | kept;
}

/**
 * The word the contract keeps for an entry of `epoch`: from the high bits, the prefix of its solution
 * hash, the entry's claim number, and the low 184 bits of keccak256(abi.encode(epoch, entry)). Matches
 * Selection._word.
 */
export function wordOf(epoch: bigint, shifts: EpochShifts, entry: RankedEntry): Hex {
  const digest = BigInt(keccak256(encodeAbiParameters([{ type: 'uint64' }, ENTRY_TUPLE], [epoch, entryArg(entry)]))) & ((1n << DIGEST_BITS) - 1n);
  const word = (prefixOf(shifts, entry.solutionHash) << (DIGEST_BITS + CLAIM_BITS)) | ((entry.claimNumber & 0xffffffffn) << DIGEST_BITS) | digest;
  return `0x${word.toString(16).padStart(64, '0')}`;
}

/**
 * The ranking of `places` places that an epoch's reveals make, best first, by the contract's own rule
 * and not by sorting whole hashes: where the contract takes two solutions for one, so does this.
 * `reveals` are those that entered the ranking, in the order of the event log. Each takes the place of
 * the entry that holds its prefix, which must be under a later claim, or goes in where its prefix
 * belongs, and a ranking over its places drops its last entry. Matches Selection._slot and
 * Selection._insert. Throws on a reveal the contract refuses or passes over, which its log cannot hold.
 */
export function rankingOf<T extends RankedEntry>(reveals: T[], places: number, shifts: EpochShifts): T[] {
  const ranking: { prefix: bigint; reveal: T }[] = [];
  for (const reveal of reveals) {
    const prefix = prefixOf(shifts, reveal.solutionHash);
    const at = ranking.findIndex((entry) => entry.prefix >= prefix);
    const position = at === -1 ? ranking.length : at;
    const held = ranking[position];
    if (held?.prefix === prefix) {
      // The contract refuses a solution that an entry under the same claim or an earlier one holds.
      if (reveal.claimNumber >= held.reveal.claimNumber) {
        throw new Error(`A reveal under claim ${reveal.claimNumber} is logged in the place of an entry under claim ${held.reveal.claimNumber}, which the contract refuses`);
      }
      ranking[position] = { prefix, reveal };
      continue;
    }
    // The contract passes over a solution that a full ranking has no place for, with no event.
    if (position === places) throw new Error(`A reveal by ${reveal.miner} is logged below the last place of a full ranking`);
    ranking.splice(position, 0, { prefix, reveal });
    if (ranking.length > places) ranking.pop();
  }
  return ranking.map((entry) => entry.reveal);
}

/** An entry as the contract's functions take it. */
export function entryArg(entry: RankedEntry): RankedEntry {
  return {
    solutionHash: entry.solutionHash,
    miner: entry.miner,
    keyRoot: entry.keyRoot,
    claimNumber: entry.claimNumber,
  };
}

/** A claim as the contract took it: its hash, its number, and the block it is in. */
export type ClaimRecord = { claimHash: Hex; number: bigint; blockNumber: bigint };

/** One time the contract named a seed block for an epoch, and the block it did so in. */
export type SeedBlockRecord = { seedBlock: bigint; namedInBlock: bigint };

/** Selection's constructor settings, from the client's. */
export function selectionParamsArg(params: SelectionParams) {
  return {
    minEpochTime: BigInt(params.minEpochTimeSec),
    fillGoal: BigInt(params.fillGoalSec),
    lateFillTick: BigInt(params.lateFillTickSec),
    revealWindow: BigInt(params.revealWindowSec),
    powerWindow: params.powerWindow,
    maxStepBps: params.maxStepBps,
    initialDifficulty: params.initialDifficulty,
    creditWindow: params.creditWindow,
    seedDistance: params.seedDistanceBlocks,
    signerPicks: params.signerPicks,
    checkInWindow: BigInt(params.checkInWindowSec),
    ringEpochs: params.ringEpochs,
    rankedPlaces: params.rankedPlaces,
  };
}

/** Ethereum's contract that serves the hashes of the last 8,191 blocks (EIP-2935). Matches BlockHeaderLib.HISTORY. */
const HISTORY: Address = '0x0000F90827F1C53a10cb7A02335B175320002935';

/**
 * How many blocks back a contract on this chain reads a block's hash, as BlockHeaderLib.blockHash
 * does: 8,191 through the history contract where the chain has it, and 256 where it does not. A call
 * lands in a block after the tip, so it reads the hash of a block that is fewer than this many
 * blocks before the tip, and of none further back.
 */
export async function provableBlocks(evm: Evm): Promise<bigint> {
  const code = await evm.publicClient.getCode({ address: HISTORY });
  return code && code !== '0x' ? 8191n : 256n;
}

/**
 * What `read` gives, or undefined when the epoch it asks of has no storage in the contract any more:
 * everything the contract stores for an epoch goes to a later one (`Selection.RING_EPOCHS`), and from
 * then on the event log alone keeps what the epoch was.
 */
export async function whileKept<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    if (!revertedWith(err, 'Selection__Expired')) throw err;
    return undefined;
  }
}

export class SelectionClient {
  readonly #selectionAbi = loadArtifact('Selection').abi;
  readonly #controllerAbi = loadArtifact('StubEpochController').abi;
  /** The number each claim this client sent was given, by epoch and claim hash, from the claim's receipt. */
  readonly #claimNumbers = new Map<string, bigint>();
  /** The contract's settings of its draws, which never change. */
  #rules: Promise<DrawRules> | undefined;

  private constructor(
    readonly evm: Evm,
    /** The contract that controls the selection: the STUB controller, or the ceremony contract. */
    readonly controller: Address,
    readonly selection: Address,
  ) {}

  /** Deploys the stub controller, which deploys the Selection contract it controls. */
  static async deploy(
    evm: Evm,
    deployer: HDAccount,
    seats: number,
    standbys: number,
    params: SelectionParams,
  ): Promise<SelectionClient> {
    const { abi, bytecode } = loadArtifact('StubEpochController');
    const wallet = createWalletClient({ account: deployer, chain: evm.chain, transport: http(evm.url) });
    const hash = await wallet.deployContract({
      abi,
      bytecode,
      args: [seats, standbys, selectionParamsArg(params)],
    });
    const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error('Deploying the stub controller failed');
    const controller = receipt.contractAddress;
    const selection = (await evm.publicClient.readContract({ address: controller, abi, functionName: 'SELECTION' })) as Address;
    return new SelectionClient(evm, controller, selection);
  }

  /**
   * A client for a Selection contract that is already deployed, with whatever contract
   * controls it. The ceremony contract answers `start` and `advance` as the stub does.
   */
  static attach(evm: Evm, controller: Address, selection: Address): SelectionClient {
    return new SelectionClient(evm, controller, selection);
  }

  // -------------------- controller (stub) --------------------

  start(from: HDAccount): Promise<void> {
    return this.#send(from, this.controller, this.#controllerAbi, 'start', []);
  }

  /** STUB: declares the current epoch's ceremony finished. */
  completeCeremony(from: HDAccount): Promise<void> {
    return this.#send(from, this.controller, this.#controllerAbi, 'completeCeremony', []);
  }

  advance(from: HDAccount): Promise<void> {
    return this.#send(from, this.controller, this.#controllerAbi, 'advance', []);
  }

  // -------------------- seed --------------------

  /** Stores the seed of the epoch being mined. The first claim does the same. */
  fixSeed(from: HDAccount): Promise<void> {
    return this.#send(from, this.selection, this.#selectionAbi, 'fixSeed', []);
  }

  /** Makes the current block the seed block, when the old one's hash is out of the contract's reach. */
  moveSeedBlock(from: HDAccount): Promise<void> {
    return this.#send(from, this.selection, this.#selectionAbi, 'moveSeedBlock', []);
  }

  /**
   * The seed miners use for an epoch. Once the contract has fixed it, that value. Before then,
   * the same value computed from the hash of the epoch's seed block, which is how a miner
   * starts work without waiting for the first claim. Throws while the contract has not stored the
   * seed and the hash of its block is out of the contract's reach (`provableBlocks`): such a seed
   * cannot be stored, so nothing mined on it can be claimed or revealed.
   */
  async seed(epoch: bigint): Promise<Uint8Array> {
    const info = await this.epochInfo(epoch);
    if (BigInt(info.seed) !== 0n) return hexToBytes(info.seed.slice(2));
    // An opened epoch's seed block is the block that opened it, so zero means the node that
    // answered has not seen the epoch open. A seed computed from block 0 would be wrong, and a
    // miner that keeps it would find solutions whose reveals all fail.
    if (info.seedBlock === 0n) throw new Error(`Epoch ${epoch} is not open at the node that answered`);
    // The call that stores the seed lands in a block after the tip, and reads the seed block's hash
    // from there. With that hash out of reach the contract takes no claim and no reveal until the
    // seed block is moved, and the epoch then has another seed.
    const tip = await this.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (tip - info.seedBlock >= (await provableBlocks(this.evm))) {
      throw new Error(`Epoch ${epoch}'s seed is not stored, and its seed block ${info.seedBlock} is out of the contract's reach`);
    }
    return seedFor(await this.blockHash(info.seedBlock), epoch, this.selection);
  }

  /** The hash of a block, read from the node and not from the contract. */
  async blockHash(blockNumber: bigint): Promise<Uint8Array> {
    const block = await this.evm.publicClient.getBlock({ blockNumber });
    return hexToBytes(block.hash.slice(2));
  }

  /**
   * Every seed block the contract named for an epoch, oldest first, from its event log: the
   * block mining opened in, then any block the seed block was moved to.
   */
  async seedBlockRecords(epoch: bigint): Promise<SeedBlockRecord[]> {
    const logs = await this.evm.logs(this.selection);
    const parsed = parseEventLogs({
      abi: this.#selectionAbi,
      logs,
      eventName: ['MiningOpened', 'SeedBlockMoved'],
    }) as unknown as { args: { epoch: bigint; seedBlock: bigint }; blockNumber: bigint }[];
    return parsed
      .filter((l) => l.args.epoch === epoch)
      .map((l) => ({ seedBlock: l.args.seedBlock, namedInBlock: l.blockNumber }));
  }

  /**
   * Stores the seed of the draw that picks the committee of the epoch being mined, from its seed
   * block's RLP-encoded header. Anyone may, once the chain is past that block.
   */
  fixDrawSeed(from: HDAccount, header: Uint8Array): Promise<Hex> {
    return sendCall(this.evm, from, { address: this.selection, abi: this.#selectionAbi, functionName: 'fixDrawSeed', args: [`0x${bytesToHex(header)}`] });
  }

  // -------------------- miner --------------------

  /**
   * Claims solutions in one call, without showing them, and returns the block the claims landed
   * in. The solutions can be revealed once the chain is past that block.
   */
  async claim(miner: HDAccount, epoch: bigint, solutions: ClaimedSolution[]): Promise<bigint> {
    const hash = await this.#sendPastSeedBlock(miner, epoch, 'claim', [epoch, solutions.map((s) => claimHashOf(epoch, s.nonce, s.payout, miner.address))]);
    // The block and the claims' numbers come from the receipt and not from the contract, which a
    // node behind the tip would answer with no claim at all.
    const receipt = await this.evm.publicClient.waitForTransactionReceipt({ hash });
    for (const { args } of this.#parse<{ epoch: bigint; claimHash: Hex; number: bigint }>(receipt.logs, 'SolutionClaimed')) {
      this.#claimNumbers.set(claimKey(epoch, args.claimHash), args.number);
    }
    return receipt.blockNumber;
  }

  /**
   * Sends a miner's call that can be the first of its epoch. That one fixes the epoch's seed from the
   * hash of the block mining opened in, which the contract can read only from a later block. A node
   * that runs the estimate at the number of the block at the tip refuses the call while that block
   * is the tip, so the call goes again once the chain is past it.
   */
  async #sendPastSeedBlock(miner: HDAccount, epoch: bigint, functionName: string, args: unknown[]): Promise<Hex> {
    const call = { address: this.selection, abi: this.#selectionAbi, functionName, args };
    try {
      return await sendCall(this.evm, miner, call);
    } catch (err) {
      if (!revertedWith(err, 'Selection__SeedNotReady')) throw err;
      await this.waitPast((await this.epochInfo(epoch)).seedBlock);
      return sendCall(this.evm, miner, call);
    }
  }

  /**
   * The number of the earliest claim of `claimHash` in an epoch, which a reveal names: from the
   * receipt of a claim this client sent, and otherwise from the contract's event log. Undefined for
   * a hash never claimed.
   */
  async claimNumberOf(epoch: bigint, claimHash: Hex): Promise<bigint | undefined> {
    const known = this.#claimNumbers.get(claimKey(epoch, claimHash));
    if (known !== undefined) return known;
    return (await this.claimOf(epoch, claimHash)).number || undefined;
  }

  /**
   * Reveals solutions `miner` claimed, in one call. Each claim must be in an earlier block. The
   * contract passes over a solution that takes no place, and refuses a call none of whose solutions
   * takes one.
   *
   * With `asOperator`, each solution stands for the epoch's operator list as well: it takes a place
   * there when it meets the operators' target, and a place in the ranking when it meets the
   * signers' target and has a root of keys. A place on the list is an operator credit: requests draw
   * their operators from it, and its operator claims nothing. The contract takes one only from an
   * address in the transaction set's register.
   */
  async reveal(miner: HDAccount, epoch: bigint, solutions: RevealedSolution[], asOperator = false): Promise<void> {
    const revealed = await Promise.all(
      solutions.map(async ({ nonce, payout, keyRoot, claimNumber }) => ({
        nonce,
        payout,
        keyRoot,
        claimNumber: claimNumber ?? (await this.#claimNumberFor(miner, epoch, nonce, payout)),
      })),
    );
    return this.#send(miner, this.selection, this.#selectionAbi, 'reveal', [epoch, revealed, asOperator]);
  }

  /**
   * Claims a solution and reveals it once the chain is past the claim's block: the two steps a
   * miner takes for every solution. `payout` is the miner's own address unless it mines for
   * someone else.
   */
  async claimAndReveal(miner: HDAccount, epoch: bigint, nonce: bigint, keyRoot: Hex, payout: Address = miner.address): Promise<void> {
    await this.waitPast(await this.claim(miner, epoch, [{ nonce, payout }]));
    await this.reveal(miner, epoch, [{ nonce, payout, keyRoot }]);
  }

  /**
   * Stands for places on the epoch's operator list with solutions `miner` mined for its own address,
   * in one call and with no claim, while mining is open. Each must be over the signers' target: no
   * other address can use such a solution, and the contract refuses one under it without a claim.
   */
  async stand(miner: HDAccount, epoch: bigint, nonces: bigint[]): Promise<void> {
    const solutions = nonces.map((nonce) => ({ nonce, payout: miner.address, keyRoot: ZERO_WORD, claimNumber: 0n }));
    await this.#sendPastSeedBlock(miner, epoch, 'reveal', [epoch, solutions, true]);
  }

  /**
   * Checks `owner` in for picks of the draw of the epoch being mined, all in one call, with the
   * entries that earned their credits and each key's y coordinate. An entry the caller gives is sent as
   * it is, so the entry a caller picked its credits by is the one the contract is shown: one read here
   * again, at another moment, could be another. An entry the caller does not give is rebuilt from the
   * chain. The owner must own each credit and hold its list of keys. `options` goes to the send layer as
   * it is, so a caller can have the check-in priced again while it waits (`Repricing`); without it the
   * check-in is sent once.
   */
  async checkIn(owner: HDAccount, epoch: bigint, own: OwnCheckIn[], options?: SendOptions): Promise<Hex> {
    const missing = own.filter((o) => o.entry === undefined);
    const read = await this.entriesOf(missing.map((o) => o.credit), false);
    const entries = own.map((o) => o.entry ?? read[missing.indexOf(o)]!);
    const checkIns = own.map(({ pick, key }, i) => ({ pick, entry: entryArg(entries[i]!), key, y: keyY(compressed(key)) }));
    return sendCall(this.evm, owner, { address: this.selection, abi: this.#selectionAbi, functionName: 'checkIn', args: [epoch, checkIns] }, options);
  }

  /**
   * Waits until the chain's latest block is past `blockNumber`. A node checks a call against its
   * latest block, so a reveal is only sure to pass that check once a block follows its claim's. A
   * local test chain that mines a block only for each transaction is given one.
   */
  async waitPast(blockNumber: bigint): Promise<void> {
    for (;;) {
      if ((await this.evm.publicClient.getBlockNumber({ cacheTime: 0 })) > blockNumber) return;
      const test = this.evm.testClient;
      if (test && (await test.getAutomine())) await test.mine({ blocks: 1 });
      else await new Promise((resolve) => setTimeout(resolve, this.evm.publicClient.pollingInterval));
    }
  }

  // -------------------- views --------------------

  /** The epoch being mined, as of block `blockNumber` where one is given and else the node's latest. */
  async miningEpoch(blockNumber?: bigint): Promise<bigint> {
    return (await this.#read('miningEpoch', [], blockNumber)) as bigint;
  }

  /**
   * An epoch as the contract stores it, until a later epoch takes its storage: as of block
   * `blockNumber` where one is given, and else the node's latest.
   */
  async epochInfo(epoch: bigint, blockNumber?: bigint): Promise<EpochInfo> {
    return (await this.#read('epochInfo', [epoch], blockNumber)) as EpochInfo;
  }

  /** What an epoch was mined with, from the contract's event log. Undefined before its mining opens. */
  async minedEpoch(epoch: bigint): Promise<MinedEpoch | undefined> {
    const of = async <T extends { epoch: bigint }>(name: string): Promise<T[]> =>
      (await this.#events<T>(name)).filter((l) => l.args.epoch === epoch).map((l) => l.args);
    const [opened] = await of<{ epoch: bigint; seedBlock: bigint; difficulty: bigint; seats: number; standbys: number }>('MiningOpened');
    if (!opened) return undefined;
    const [operators] = await of<{ epoch: bigint; difficulty: bigint }>('OperatorMiningOpened');
    const moved = (await of<{ epoch: bigint; seedBlock: bigint }>('SeedBlockMoved')).at(-1);
    const [fixed] = await of<{ epoch: bigint; seed: Hex }>('SeedFixed');
    const finalized = (await of<{ epoch: bigint }>('RankingFinalized')).length > 0;
    return {
      seedBlock: (moved ?? opened).seedBlock,
      ...(fixed ? { seed: fixed.seed } : {}),
      difficulty: opened.difficulty,
      ...(operators ? { operatorDifficulty: operators.difficulty } : {}),
      seats: opened.seats,
      standbys: opened.standbys,
      finalized,
    };
  }

  async target(epoch: bigint): Promise<bigint> {
    return (await this.#read('target', [epoch])) as bigint;
  }

  /** How many places each epoch's operator list has, each an operator credit. Zero for a contract without one. */
  async operatorPlaces(): Promise<number> {
    return Number(await this.#read('OPERATOR_PLACES', []));
  }

  async operatorEpochInfo(epoch: bigint): Promise<OperatorEpochInfo> {
    return (await this.#read('operatorEpochInfo', [epoch])) as OperatorEpochInfo;
  }

  /** The target a solution must be at or under to take a place on an epoch's operator list. */
  async operatorTarget(epoch: bigint): Promise<bigint> {
    return (await this.#read('operatorTarget', [epoch])) as bigint;
  }

  /**
   * The words the contract keeps for an epoch's ranking, or for its operator list when `operators` is
   * true, by place, best first, until a later epoch takes the epoch's storage: as of block
   * `blockNumber` where one is given, and else the node's latest.
   */
  async words(epoch: bigint, operators = false, blockNumber?: bigint): Promise<Hex[]> {
    return [...((await this.#read('wordsOf', [epoch, operators], blockNumber)) as readonly Hex[])];
  }

  /**
   * The solutions on an epoch's operator list, best first, each an operator credit: the
   * contract's words, each matched to its reveal. Throws once the contract has let go of the words,
   * which it keeps for longer than the credit counts.
   */
  async operatorList(epoch: bigint): Promise<RankedEntry[]> {
    const places = await this.#placesOf(epoch, true);
    if (!places) throw new Error(`The contract no longer keeps epoch ${epoch}'s operator list, whose credit has expired`);
    return places;
  }

  /**
   * An epoch's ranking, best first, each place a credit: the contract's words, each matched to its
   * reveal. Once the contract has let go of the words, the log of the reveals alone gives it, so a
   * deposit's committee can be read for as long as the deposit lasts: the reveals are put through the
   * contract's rule again (`rankingOf`), with the shifts that the difficulties the epoch's opening
   * named give.
   *
   * With `blockNumber` the contract's words are read as of that block, and the ranking is the
   * contract's at that one moment. A caller that has read, at the same block, that mining has moved
   * past the epoch then holds its final ranking: a public endpoint can answer one call from a node
   * behind the one that answered another, and a ranking read with no block can be one that a late
   * reveal goes on to change.
   */
  async ranking(epoch: bigint, blockNumber?: bigint): Promise<RankedEntry[]> {
    const kept = await this.#placesOf(epoch, false, blockNumber);
    if (kept) return kept;
    const [mined, reveals] = [await this.minedEpoch(epoch), await this.reveals(epoch)];
    // The contract takes a reveal only for an epoch whose mining it has opened.
    if (!mined) {
      if (reveals.length > 0) throw new Error(`The event log has reveals of epoch ${epoch} and no opening of its mining`);
      return [];
    }
    return rankingOf(reveals, await this.rankedPlaces(), shiftsFor(mined.difficulty, mined.operatorDifficulty)).map(entryArg);
  }

  /**
   * The places of an epoch's committee, best first: the credits that hold them, each with its entry
   * and the key its check-in showed. Its ceremony's ranks are places in this list. Until the epoch opens
   * they can still change.
   */
  async drawn(epoch: bigint): Promise<DrawnPlace[]> {
    return this.#shownBy(epoch, await this.drawnCredits(epoch));
  }

  /**
   * The places of the committee of an epoch that has opened, as `drawn` gives them, for a client that
   * reads them once. The opening takes out the pick of every credit it cancels, and the places after it
   * move up, so the list of a block before it can name other miners. A public endpoint can answer one
   * call from a node a block behind the one that answered another, so the places are read in one block
   * with the epoch being mined. Throws when the epoch has not opened in that block.
   */
  async openedPlaces(epoch: bigint): Promise<DrawnPlace[]> {
    const blockNumber = await this.evm.publicClient.getBlockNumber({ cacheTime: 0 });
    if (((await this.#read('miningEpoch', [], blockNumber)) as bigint) <= epoch) throw new Error(`Epoch ${epoch} has not opened by block ${blockNumber}`);
    return this.#shownBy(epoch, (await this.keptCredits(epoch, blockNumber)) ?? (await this.#replayedCredits(epoch)));
  }

  /** Each of `credits`, which were all checked in with in an epoch's draw, with its entry and the key its check-in showed. */
  async #shownBy(epoch: bigint, credits: bigint[]): Promise<DrawnPlace[]> {
    if (credits.length === 0) return [];
    const entries = await this.entriesOf(credits, false);
    const checkIns = await this.checkIns(epoch);
    return credits.map((credit, i) => {
      const made = checkIns.find((c) => c.credit === credit);
      if (!made) throw new Error(`The event log has no check-in with credit ${credit} in epoch ${epoch}'s draw`);
      return { ...entries[i]!, credit, key: made.key, shown: made.shown };
    });
  }

  /**
   * The entries that earned `credits`, in the order given: places of the rankings, or of the
   * operator lists when `operators` is true, each list read once.
   */
  async entriesOf(credits: bigint[], operators: boolean): Promise<RankedEntry[]> {
    const lists = new Map<bigint, RankedEntry[]>();
    const entries: RankedEntry[] = [];
    for (const credit of credits) {
      const { epoch, place } = creditParts(credit);
      let list = lists.get(epoch);
      if (!list) {
        list = operators ? await this.operatorList(epoch) : await this.ranking(epoch);
        lists.set(epoch, list);
      }
      const entry = list[place];
      if (!entry) throw new Error(`Credit ${epoch}:${place} names a place epoch ${epoch}'s ${operators ? 'operator list' : 'ranking'} does not have`);
      entries.push(entry);
    }
    return entries;
  }

  /**
   * The credits holding the places of an epoch's draw, in order: the contract's own, or once a later
   * epoch has the draw's storage, those the check-ins and the cancellations in the event log leave.
   */
  async drawnCredits(epoch: bigint): Promise<bigint[]> {
    return (await this.keptCredits(epoch)) ?? this.#replayedCredits(epoch);
  }

  /** The same from the contract alone. Undefined once a later epoch has the draw's storage. */
  keptCredits(epoch: bigint, blockNumber?: bigint): Promise<bigint[] | undefined> {
    return whileKept(async () => [...((await this.#read('drawnCredits', [epoch], blockNumber)) as readonly bigint[])]);
  }

  /**
   * The places a draw ended with, from the log: the first of the picks whose credits were checked in
   * with and not cancelled by the time the epoch opened.
   */
  async #replayedCredits(epoch: bigint): Promise<bigint[]> {
    const [mined, seeded, checkIns, left] = await Promise.all([this.minedEpoch(epoch), this.drawSeeded(epoch), this.checkIns(epoch), this.cancelledBeforeOpening(epoch)]);
    if (!mined || !seeded) return [];
    const present = new Set(checkIns.map((c) => c.credit).filter((credit) => !left.has(credit)));
    const picked = picksOf(seeded.seed, epoch, await this.drawRules());
    return [...new Set(picked)].filter((credit) => present.has(credit)).slice(0, mined.seats + mined.standbys);
  }

  /**
   * Every credit that a fault had cancelled once epoch `epoch` opened, the faults handed over with the
   * opening among them. None of them holds a place in its draw.
   */
  async cancelledBeforeOpening(epoch: bigint): Promise<Set<bigint>> {
    // The opening names the next draw's seed block, in the block it is in. No other opening can share that block.
    const opened = await this.drawOpened(epoch + 1n);
    return new Set((await this.cancellations()).filter((c) => opened === undefined || c.blockNumber <= opened.namedInBlock).map((c) => c.credit));
  }

  async drawInfo(epoch: bigint): Promise<DrawInfo> {
    return (await this.#read('drawInfo', [epoch])) as DrawInfo;
  }

  /** How many draws a ranking's credit counts in. */
  async creditWindow(): Promise<number> {
    return Number(await this.#read('CREDIT_WINDOW', []));
  }

  /** How many places each epoch's ranking has, each a credit. */
  async rankedPlaces(): Promise<number> {
    return Number(await this.#read('RANKED_PLACES', []));
  }

  /** The settings that say where the picks of the contract's draws land. */
  drawRules(): Promise<DrawRules> {
    this.#rules ??= (async () => ({
      creditWindow: await this.creditWindow(),
      rankedPlaces: await this.rankedPlaces(),
      signerPicks: Number(await this.#read('SIGNER_PICKS', [])),
    }))();
    this.#rules.catch(() => (this.#rules = undefined));
    return this.#rules;
  }

  /** How long picks can be checked in for once a draw's seed is stored, in seconds. */
  async checkInWindow(): Promise<bigint> {
    return (await this.#read('CHECK_IN_WINDOW', [])) as bigint;
  }

  /** How many blocks after an epoch's opening the next draw's seed block is. */
  async seedDistance(): Promise<number> {
    return Number(await this.#read('SEED_DISTANCE', []));
  }

  /** Whether a fault cancelled a credit, from the contract while it keeps the credit's ranking and from its event log after. */
  async creditCancelled(credit: bigint): Promise<boolean> {
    const kept = await whileKept(async () => (await this.#read('creditCancelled', [credit])) as boolean);
    return kept ?? (await this.cancellations()).some((c) => c.credit === credit);
  }

  async isFull(epoch: bigint): Promise<boolean> {
    return (await this.#read('isFull', [epoch])) as boolean;
  }

  /** When mining for an epoch closes, and with it the taking of claims, or 0 while that is not yet known. */
  async miningClosesAt(epoch: bigint): Promise<bigint> {
    return (await this.#read('miningClosesAt', [epoch])) as bigint;
  }

  /**
   * When reveals for an epoch end, the reveal window after its mining closes, or 0 while that
   * is not yet known. The ranking can be finalized from then.
   */
  async revealsCloseAt(epoch: bigint): Promise<bigint> {
    return (await this.#read('revealsCloseAt', [epoch])) as bigint;
  }

  /**
   * The earliest claim of a hash in an epoch, from the contract's event log. Its number is 0 for a
   * hash never claimed. A hash claimed again has a later number of its own.
   */
  async claimOf(epoch: bigint, claimHash: Hex): Promise<{ number: bigint; blockNumber: bigint }> {
    const claim = (await this.claims(epoch)).find((c) => c.claimHash.toLowerCase() === claimHash.toLowerCase());
    return claim ? { number: claim.number, blockNumber: claim.blockNumber } : { number: 0n, blockNumber: 0n };
  }

  /**
   * Every reveal that entered an epoch's ranking, from the contract's event log, oldest first.
   * One that a reveal under an earlier claim displaced is among them.
   */
  async reveals(epoch: bigint): Promise<RankedReveal[]> {
    return (await this.#revealsOf(epoch)).ranked;
  }

  /**
   * Every reveal that entered an epoch's operator list, from the contract's event log, oldest
   * first, each with the root its entry was kept with: that of the same reveal's place in the
   * ranking, or zero.
   */
  async operatorReveals(epoch: bigint): Promise<RankedReveal[]> {
    return (await this.#revealsOf(epoch)).listed;
  }

  /**
   * Every entry the reveals of an epoch showed, from the contract's event log, by the word the
   * contract keeps for it. The epoch's shifts, which its words are made with, are read as of block
   * `blockNumber` where one is given.
   */
  async entriesByWord(epoch: bigint, blockNumber?: bigint): Promise<Map<Hex, RankedReveal>> {
    const shifts = await this.epochInfo(epoch, blockNumber);
    const { ranked, listed } = await this.#revealsOf(epoch);
    const entries = new Map<Hex, RankedReveal>();
    for (const reveal of [...ranked, ...listed]) entries.set(wordOf(epoch, shifts, reveal), reveal);
    return entries;
  }

  /**
   * Every entry of an epoch that lost its places to a reveal under an earlier claim, from the
   * contract's event log, oldest first. `miner` and `claimNumber` are the losing entry's: its miner
   * is the one its own reveal's event names. `solutionHash` is that of the reveal that took the
   * places, which is another hash than the losing entry's where the two solutions share a prefix.
   */
  async displacements(epoch: bigint): Promise<{ miner: Address; solutionHash: Hex; claimNumber: bigint }[]> {
    const parsed = await this.#events<{ epoch: bigint; solutionHash: Hex; claimNumber: bigint }>('SolutionDisplaced');
    const { ranked, listed } = await this.#revealsOf(epoch);
    return parsed
      .filter((l) => l.args.epoch === epoch)
      .map(({ args }) => {
        // A claim names its miner, and no entry under claim zero is ever displaced, so every reveal
        // under the losing entry's claim is its miner's.
        const lost = [...ranked, ...listed].find((r) => r.claimNumber === args.claimNumber);
        if (!lost) throw new Error(`No reveal in the event log made the entry epoch ${epoch}'s claim ${args.claimNumber} lost`);
        return { miner: lost.miner, solutionHash: args.solutionHash, claimNumber: args.claimNumber };
      });
  }

  /** The seed block the contract named for an epoch's draw, and the block it did so in, from its event log. */
  async drawOpened(epoch: bigint): Promise<SeedBlockRecord | undefined> {
    const parsed = await this.#events<{ epoch: bigint; seedBlock: bigint }>('DrawOpened');
    const record = parsed.find((l) => l.args.epoch === epoch);
    return record && { seedBlock: record.args.seedBlock, namedInBlock: record.blockNumber };
  }

  /** The seed an epoch's draw stored, and the block it was stored in, from the contract's event log. */
  async drawSeeded(epoch: bigint): Promise<{ seed: Hex; blockNumber: bigint } | undefined> {
    const parsed = await this.#events<{ epoch: bigint; seed: Hex }>('DrawSeeded');
    const record = parsed.find((l) => l.args.epoch === epoch);
    return record && { seed: record.args.seed, blockNumber: record.blockNumber };
  }

  /** Every check-in for an epoch's draw, oldest first, with the key each showed, from the contract's event log. */
  async checkIns(epoch: bigint): Promise<CheckInRecord[]> {
    const parsed = await this.#events<CheckedInArgs>('CheckedIn');
    return parsed.filter((l) => l.args.epoch === epoch).map((l) => checkInRecord(l.args, l.blockNumber));
  }

  /** Every credit a fault cancelled, with the block it was cancelled in, from the contract's event log. */
  async cancellations(): Promise<{ credit: bigint; blockNumber: bigint }[]> {
    const parsed = await this.#events<{ epoch: bigint; place: number }>('CreditCancelled');
    return parsed.map((l) => ({ credit: (l.args.epoch << 16n) | BigInt(l.args.place), blockNumber: l.blockNumber }));
  }

  /** Every claim of an epoch, from the contract's event log, oldest first. */
  async claims(epoch: bigint): Promise<ClaimRecord[]> {
    const logs = await this.evm.logs(this.selection);
    const parsed = parseEventLogs({ abi: this.#selectionAbi, logs, eventName: 'SolutionClaimed' }) as unknown as {
      args: { epoch: bigint; claimHash: Hex; number: bigint };
      blockNumber: bigint;
    }[];
    return parsed
      .filter((l) => l.args.epoch === epoch)
      .map((l) => ({ claimHash: l.args.claimHash, number: l.args.number, blockNumber: l.blockNumber }));
  }

  // -------------------- chain time --------------------

  /** The timestamp of the latest block, which is the time the contracts' views answer for. */
  async chainTime(): Promise<bigint> {
    return (await this.evm.publicClient.getBlock()).timestamp;
  }

  /** Moves a local test chain's clock to `timestamp` by mining one block there. */
  async warpTo(timestamp: bigint): Promise<void> {
    const test = this.evm.testClient;
    if (!test) throw new Error('The clock can only be moved on a local test chain');
    if (timestamp <= (await this.chainTime())) {
      await test.mine({ blocks: 1 });
      return;
    }
    await test.setNextBlockTimestamp({ timestamp });
    await test.mine({ blocks: 1 });
  }

  // -------------------- internals --------------------

  /**
   * The places of an epoch's ranking, or of its operator list: the contract's words, each
   * matched to the reveal whose entry makes it. The words are read before the log, so the log
   * holds every reveal behind them. Undefined once the contract has let go of the words. The
   * contract is read as of block `blockNumber` where one is given.
   */
  async #placesOf(epoch: bigint, operators: boolean, blockNumber?: bigint): Promise<RankedEntry[] | undefined> {
    const words = await whileKept(() => this.words(epoch, operators, blockNumber));
    if (!words) return undefined;
    if (words.length === 0) return [];
    const entries = await this.entriesByWord(epoch, blockNumber);
    return words.map((word, place) => {
      const reveal = entries.get(word.toLowerCase() as Hex);
      if (!reveal) {
        throw new Error(`No reveal in the event log makes the word of place ${place} of epoch ${epoch}'s ${operators ? 'operator list' : 'ranking'}`);
      }
      return entryArg(reveal);
    });
  }

  /**
   * The reveals of an epoch from the contract's event log, oldest first: those that entered its
   * ranking, and those that entered its operator list, each with the root its entry was kept with.
   */
  async #revealsOf(epoch: bigint): Promise<{ ranked: RankedReveal[]; listed: RankedReveal[] }> {
    const logs = await this.evm.logs(this.selection);
    type Ranked = Omit<RankedReveal, 'blockNumber'> & { epoch: bigint };
    type Listed = Omit<RankedReveal, 'blockNumber' | 'keyRoot'> & { epoch: bigint };
    const ranked = this.#parse<Ranked>(logs, 'SolutionRanked')
      .filter((l) => l.args.epoch === epoch)
      .map((l) => ({ ...revealOf(l.args), blockNumber: l.blockNumber, transactionHash: l.transactionHash }));
    const listed = this.#parse<Listed>(logs, 'OperatorRanked')
      .filter((l) => l.args.epoch === epoch)
      .map((l) => {
        // A reveal that entered both keeps one entry, with the root its place in the ranking shows.
        const both = ranked.find(
          (r) => r.transactionHash === l.transactionHash && r.solutionHash === l.args.solutionHash && r.claimNumber === l.args.claimNumber,
        );
        return { ...revealOf({ ...l.args, keyRoot: both?.keyRoot ?? ZERO_WORD }), blockNumber: l.blockNumber };
      });
    return { ranked: ranked.map(({ transactionHash: _, ...reveal }) => reveal), listed };
  }

  /** The claim number a reveal by `miner` of a solution mined for `payout` names: its earliest claim's. */
  async #claimNumberFor(miner: HDAccount, epoch: bigint, nonce: bigint, payout: Address): Promise<bigint> {
    const number = await this.claimNumberOf(epoch, claimHashOf(epoch, nonce, payout, miner.address));
    if (number === undefined) throw new Error(`Epoch ${epoch} has no claim of this solution by ${miner.address}`);
    return number;
  }

  #parse<T>(logs: Log[], eventName: string): { args: T; blockNumber: bigint; transactionHash: Hex }[] {
    return parseEventLogs({ abi: this.#selectionAbi, logs: logs.filter((l) => l.address.toLowerCase() === this.selection.toLowerCase()), eventName }) as unknown as {
      args: T;
      blockNumber: bigint;
      transactionHash: Hex;
    }[];
  }

  async #events<T>(eventName: string): Promise<{ args: T; blockNumber: bigint }[]> {
    return this.#parse<T>(await this.evm.logs(this.selection), eventName);
  }

  /** A view of the selection contract, as of block `blockNumber` where one is given and else the node's latest. */
  #read(functionName: string, args: unknown[], blockNumber?: bigint): Promise<unknown> {
    return this.evm.publicClient.readContract({ address: this.selection, abi: this.#selectionAbi, functionName, args, blockNumber });
  }

  async #send(from: HDAccount, address: Address, abi: Abi, functionName: string, args: unknown[]): Promise<void> {
    await sendCall(this.evm, from, { address, abi, functionName, args });
  }
}

const ZERO_WORD: Hex = `0x${'0'.repeat(64)}`;

/** What the contract's `CheckedIn` event holds. */
type CheckedInArgs = { epoch: bigint; owner: Address; credit: bigint; keyPrefix: number; keyX: Hex; keyProof: readonly Hex[] };

/** A check-in's record, from its event. */
function checkInRecord(args: CheckedInArgs, blockNumber: bigint): CheckInRecord {
  return {
    epoch: args.epoch,
    owner: args.owner,
    credit: args.credit,
    blockNumber,
    key: compressed({ prefix: args.keyPrefix, x: args.keyX }),
    shown: { prefix: args.keyPrefix, x: args.keyX, proof: [...args.keyProof] },
  };
}

/** A key of a list as its 33 compressed bytes. */
function compressed({ prefix, x }: Pick<ShownKey, 'prefix' | 'x'>): Uint8Array {
  return new Uint8Array([prefix, ...hexToBytes(x.slice(2))]);
}

/** The key under which a claim's number is kept: its epoch and its hash. */
function claimKey(epoch: bigint, claimHash: Hex): string {
  return `${epoch}/${claimHash.toLowerCase()}`;
}

/** A reveal's entry and the solution behind it, from an event's arguments. */
function revealOf(args: Omit<RankedReveal, 'blockNumber'>): Omit<RankedReveal, 'blockNumber'> {
  return {
    solutionHash: args.solutionHash,
    miner: args.miner,
    keyRoot: args.keyRoot,
    claimNumber: args.claimNumber,
    payout: args.payout,
    nonce: args.nonce,
  };
}

