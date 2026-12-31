// Configuration for the prototype. Seat and standby counts, the deposit unit, fees,
// and the operator list are configuration, not constants (SPEC.md section 4).
import { OutScript, p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/** Bitcoin regtest address parameters. */
export const REGTEST: BTC_NETWORK = { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };

/** Bitcoin signet address parameters, which testnet shares. */
export const SIGNET: BTC_NETWORK = { bech32: 'tb', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };

/** Bitcoin nodes refuse to relay outputs below this. 546 sats covers every standard output type. */
export const DUST_LIMIT_SATS = 546n;

/** The smallest Taproot output Bitcoin nodes relay. Tickets and connectors are this size by default. */
export const TAPROOT_DUST_SATS = 330n;

/** The most blocks a relative timelock can count (BIP-68). */
const MAX_WAITING_BLOCKS = 0xffff;

export type RpcConfig = {
  url: string;
  user: string;
  password: string;
};

export type EvmConfig = {
  /** JSON-RPC URL of the EVM node the selection contract lives on. */
  url: string;
};

/** Timing and difficulty settings of the selection contract (SPEC.md sections 4 and 5.1). */
export type SelectionParams = {
  /** The shortest time mining for one epoch stays open. */
  minEpochTimeSec: number;
  /** How long a ranking should take to fill. */
  fillGoalSec: number;
  /** A ranking that fills after its cutoff closes at the next multiple of this past the cutoff. */
  lateFillTickSec: number;
  /**
   * How long reveals are still taken after mining for an epoch closes, so a solution claimed
   * just before the close can still be shown. The ranking is finalized once it has passed.
   */
  revealWindowSec: number;
  /** The number of past epochs the mining power is averaged over. */
  powerWindow: number;
  /** The largest difficulty change per epoch, in basis points. */
  maxStepBps: number;
  /** The difficulty of the first epoch: expected hashes per solution. */
  initialDifficulty: bigint;
  /**
   * How many draws a finalized ranking's credit counts in, from the draw after it: each epoch's
   * committee is drawn from credit (SPEC.md section 8, settled). At least one. No deposits are
   * taken in the first window.
   */
  creditWindow: number;
  /** How many blocks after an epoch's opening the seed block of the next draw is: at least two. */
  seedDistanceBlocks: number;
  /**
   * How many picks each epoch's draw makes, each of them a place of one of the rankings its credit
   * comes from: at most 120, and at least the seats and standbys together, which the contract checks as
   * mining starts. The picks past the places make up for wasted ones and for signers that stay away.
   */
  signerPicks: number;
  /** How long picks can be checked in for once a draw's seed is stored. */
  checkInWindowSec: number;
  /**
   * How many epochs the rankings' storage holds before an epoch writes over an earlier one's: at
   * least the credit window and three, the draws that count a ranking's credit, the ceremony of the
   * last of them, and the epoch after it, when that ceremony's posts can still be accused if it
   * failed. A committee's entries can be checked, and its rewards claimed, until then.
   */
  ringEpochs: number;
  /**
   * How many places each epoch's ranking has, each a credit. It is apart from the seats and
   * standbys, the places of each draw, which a window of rankings' credit fills.
   */
  rankedPlaces: number;
};

/** Phase lengths, batch size and rewards of the ceremony contract (SPEC.md sections 4 and 5.2). */
export type CeremonyParams = {
  /** How long the seats have to sign off-chain before the on-chain round starts. */
  offchainTimeSec: number;
  /** The length of a nonce phase. */
  nonceTimeSec: number;
  /** The length of a signature phase. */
  signatureTimeSec: number;
  /** The length of a finish window. */
  finishTimeSec: number;
  /** The most deposit requests one epoch signs for. */
  batchCap: number;
  /** The gas the transaction set is given to open a batch. */
  openGas: number;
  /**
   * STUB amounts, in the stand-in emitter's units, paid to the places of a completed epoch, in
   * three grades (SPEC.md section 8, settled): a committee member, a standby in the ready pool's
   * places, and a standby after them. What pays whoever sends the calls that move an epoch forward
   * is an open decision: stage 1 pays them nothing.
   */
  seatReward: bigint;
  poolReward: bigint;
  standbyReward: bigint;
  /**
   * How many standbys, after the seats, an on-chain round's first nonce phase asks to post
   * nonces: the ready pool (SPEC.md section 8, settled). A later phase calls the next standbys
   * when the committee is short, as many as are missing and this many more.
   */
  readyPool: number;
  /**
   * The share of each batch's places kept for the ceremony's kept queue, in basis points. Stage
   * 2's transaction set puts private requests there: half of each batch is kept for them (SPEC.md
   * section 8, settled).
   */
  keptShareBps: number;
  /**
   * How many epochs stage 1's ceremony contract keeps the records of before a new epoch takes an old
   * one's storage. A deposit mints, and a reward is claimed, only while its epoch's are kept. Stage 2
   * works its own out from how long a deposit may mint (`recordEpochsFor`).
   */
  recordEpochs: number;
};

export type Config = {
  /** Committee size N for the N-of-N MuSig2 key. Step 1 uses a fixed ranked list: these seats, then the standbys. */
  seats: number;
  /** Ranked standbys. The ready pool posts nonces with the seats, and a standby takes the seat of a member who is removed. */
  standbys: number;
  /** Fixed deposit unit in satoshis (SPEC.md rule 13). 0.01 BTC by default. */
  depositUnitSats: bigint;
  /** Fee the depositor pays on the deposit transaction. */
  depositFeeSats: bigint;
  /**
   * Operators, as output scripts, in a fixed order (SPEC.md section 4). Every deposit pays
   * each operator a ticket, and its claim, payout and cancel are signed for each operator.
   * STUB: these are stand-in operators.
   */
  operatorScripts: Uint8Array[];
  /** The value of each operator's ticket, and of the connector its claim makes. */
  ticketSats: bigint;
  /** STUB: the stub verifier's x-only key, written into every connector's cancel path. */
  verifierKey: Uint8Array;
  /** How many blocks a claim waits before its payout may be mined (SPEC.md section 5.3). */
  waitingBlocks: number;
  network: BTC_NETWORK;
  rpc: RpcConfig;
  evm: EvmConfig;
  selection: SelectionParams;
  ceremony: CeremonyParams;
};

/**
 * STUB: the secret key of a stand-in operator for local testing, derived from a public label,
 * so anyone can spend what it holds. Never use these where coins have value.
 */
export function stubOperatorSecret(index: number): Uint8Array {
  return sha256(utf8ToBytes(`azad-btc/stub-operator/${index}`));
}

/** STUB: the output scripts of the stand-in operators for local testing. Their keys are public. */
export function stubOperatorScripts(count: number, network: BTC_NETWORK): Uint8Array[] {
  assertTestnet(network);
  if (!Number.isInteger(count) || count < 1) throw new Error('Operator count must be an integer of at least 1');
  return Array.from({ length: count }, (_, i) => p2tr(pubSchnorr(stubOperatorSecret(i)), undefined, network).script);
}

/** STUB: the secret key of the stub verifier for local testing, derived from a public label. */
export function stubVerifierSecret(): Uint8Array {
  return sha256(utf8ToBytes('azad-btc/stub-verifier'));
}

/**
 * The prototype's credit (SPEC.md section 8, settled): a ranking's credit counts in the two draws
 * after it, so a run's first deposits come in its third epoch, and the rankings' storage holds the
 * fewest epochs the contract takes for that. Each ranking has 8 places, fewer than the 10 seats and
 * standbys, so a draw from one ranking has fewer places than it can hold, and one from a window of
 * two can fill every place with room for some credit to be cancelled. A draw makes as many picks as
 * the design's does for its 20 seats and 10 standbys: with only 16 credits live many picks land on one
 * that was picked before, and it takes this many for a draw to find 10 different ones all but always.
 * Its seed block is five blocks after its opening, the spec's starting figure, and its picks can be
 * checked in for during two minutes, which the settings for a real clock shorten.
 */
export const PROTOTYPE_CREDIT = { creditWindow: 2, seedDistanceBlocks: 5, signerPicks: 40, checkInWindowSec: 120, ringEpochs: 5, rankedPlaces: 8 } as const;

/** The most picks a draw can make. Matches Selection.MAX_PICKS. */
const MAX_PICKS = 120;

/** Values for the one-month cut (SPEC.md section 4). */
export const DEFAULT_CONFIG: Config = {
  seats: 5,
  standbys: 5,
  depositUnitSats: 1_000_000n,
  depositFeeSats: 1_000n,
  operatorScripts: stubOperatorScripts(3, REGTEST),
  ticketSats: TAPROOT_DUST_SATS,
  verifierKey: pubSchnorr(stubVerifierSecret()),
  // Regtest blocks are mined on demand, so a short wait is enough to show the rule.
  waitingBlocks: 2,
  network: REGTEST,
  rpc: {
    // Local regtest node from compose.yaml. These are local test values, not secrets.
    url: process.env.AZAD_RPC_URL ?? 'http://127.0.0.1:18443',
    user: process.env.AZAD_RPC_USER ?? 'azad',
    password: process.env.AZAD_RPC_PASSWORD ?? 'azad-regtest-only',
  },
  // Local Anvil node from compose.yaml.
  evm: { url: process.env.AZAD_EVM_URL ?? 'http://127.0.0.1:8545' },
  selection: {
    minEpochTimeSec: 600,
    fillGoalSec: 360,
    lateFillTickSec: 36,
    revealWindowSec: 120,
    powerWindow: 50,
    maxStepBps: 1000,
    initialDifficulty: 1_000_000n,
    ...PROTOTYPE_CREDIT,
  },
  ceremony: {
    offchainTimeSec: 120,
    nonceTimeSec: 120,
    // Ten blocks of a chain that makes one every 12 seconds, so that a post outbid for blob space can be
    // sent again, at a higher fee, before the phase ends.
    signatureTimeSec: 120,
    // A backstop (SPEC.md section 8, settled): final signatures or a proven accusation end the window at once.
    finishTimeSec: 600,
    batchCap: 100,
    // The stage 1 transaction set opens a batch without reading or writing storage.
    openGas: 100_000,
    // The design's split of an epoch's reward (SPEC.md section 8, settled): 85% to the seats, 8% to
    // the ready pool's places and 7% to the other standbys, here over the prototype's 5 seats, pool
    // of 2 and 3 other standbys, of 300 tAZAD an epoch.
    seatReward: 51n * 10n ** 18n,
    poolReward: 12n * 10n ** 18n,
    standbyReward: 7n * 10n ** 18n,
    // The prototype's pool (SPEC.md section 8, settled): 2 of the 5 standbys post nonces with
    // the seats, and the other 3 only when they are called.
    readyPool: 2,
    // SPEC.md section 8, settled: half of each batch is kept for private requests.
    keptShareBps: 5000,
    // Over a week of epochs of ten minutes.
    recordEpochs: 1024,
  },
};

/**
 * Selection settings for local runs: the default times, with a difficulty low enough that a
 * solution takes a moment to mine. The times are not shortened. The test chain stamps each
 * block at least one second after the last and every transaction is its own block, so a
 * period must be longer in seconds than the number of transactions sent in it, plus the real
 * time the run spends on Bitcoin in between. A run moves the chain's clock past each period
 * itself, so nobody waits these times out.
 */
export const LOCAL_SELECTION: SelectionParams = {
  minEpochTimeSec: 600,
  fillGoalSec: 360,
  lateFillTickSec: 36,
  revealWindowSec: 120,
  powerWindow: 50,
  maxStepBps: 1000,
  initialDifficulty: 2_000n,
  ...PROTOTYPE_CREDIT,
};

/**
 * Selection settings for a local run on a real clock, where every client waits out the
 * deadlines: short times, so three epochs take a few minutes. The difficulty suits the
 * signer clients' own mining, which fills a ranking well inside the minimum epoch time.
 */
export const REAL_CLOCK_SELECTION: SelectionParams = {
  minEpochTimeSec: 60,
  fillGoalSec: 36,
  lateFillTickSec: 6,
  // The local chain makes a block a second, so a claim made just before mining closes can be revealed within a few.
  revealWindowSec: 12,
  powerWindow: 50,
  maxStepBps: 1000,
  initialDifficulty: 20_000n,
  // Check-ins close 15 seconds after a draw's seed is stored, well inside an epoch's minimum time.
  ...PROTOTYPE_CREDIT,
  checkInWindowSec: 15,
};

/**
 * Ceremony settings for a local run on a real clock. Each phase is still several times
 * longer than clients need when the chain makes a block a second and they look at it twice
 * a second.
 */
export const REAL_CLOCK_CEREMONY: CeremonyParams = {
  ...DEFAULT_CONFIG.ceremony,
  offchainTimeSec: 20,
  nonceTimeSec: 20,
  signatureTimeSec: 12,
  // Still far longer than a call takes to land, which is what the window is for.
  finishTimeSec: 60,
};

/**
 * How long a withdrawal reservation holds on a local chain, in seconds: two minutes, which the
 * local deployment script sets too. A public testnet holds one for an hour.
 */
export const LOCAL_RESERVATION_TIME_SEC = 120;

/** Returns a config with overrides applied, after checking it is safe to use. */
export function makeConfig(overrides: Partial<Config> = {}): Config {
  const config: Config = { ...DEFAULT_CONFIG, ...overrides };
  assertTestnet(config.network);
  if (!Number.isInteger(config.seats) || config.seats < 2) throw new Error('seats must be an integer of at least 2');
  if (!Number.isInteger(config.standbys) || config.standbys < 0) throw new Error('standbys must be a non-negative integer');
  if (config.depositUnitSats <= 0n) throw new Error('depositUnitSats must be positive');
  if (config.depositFeeSats < 0n) throw new Error('depositFeeSats must not be negative');
  if (config.depositUnitSats < DUST_LIMIT_SATS) throw new Error(`depositUnitSats must be at least the dust limit of ${DUST_LIMIT_SATS} sats`);
  assertOperatorScripts(config.operatorScripts);
  assertTicket(config.ticketSats);
  assertVerifierKey(config.verifierKey);
  assertWaitingBlocks(config.waitingBlocks);
  const s = config.selection;
  if (s.minEpochTimeSec < 0 || s.fillGoalSec <= 0 || s.lateFillTickSec <= 0 || s.revealWindowSec <= 0) {
    throw new Error('selection times must be positive (the minimum epoch time may be zero)');
  }
  if (!Number.isInteger(s.powerWindow) || s.powerWindow < 1) throw new Error('selection.powerWindow must be at least 1');
  if (!Number.isInteger(s.maxStepBps) || s.maxStepBps < 1 || s.maxStepBps >= 10_000) {
    throw new Error('selection.maxStepBps must be between 1 and 9999');
  }
  if (s.initialDifficulty < 1n) throw new Error('selection.initialDifficulty must be at least 1');
  if (!Number.isInteger(s.creditWindow) || s.creditWindow < 1 || s.creditWindow > 0xffffffff) {
    throw new Error('selection.creditWindow must be an integer from 1 to 4294967295');
  }
  if (!Number.isInteger(s.seedDistanceBlocks) || s.seedDistanceBlocks < 2 || s.seedDistanceBlocks > 0xffff || s.checkInWindowSec < 1) {
    throw new Error('selection: credit needs a seed distance of 2 to 65535 blocks and a window to check in');
  }
  if (!Number.isInteger(s.signerPicks) || s.signerPicks < 1 || s.signerPicks > MAX_PICKS) {
    throw new Error(`selection.signerPicks must be an integer from 1 to ${MAX_PICKS}`);
  }
  if (!Number.isInteger(s.ringEpochs) || s.ringEpochs < s.creditWindow + 3 || s.ringEpochs > 0xffffffff) {
    throw new Error('selection.ringEpochs must be an integer of at least the credit window and three');
  }
  if (!Number.isInteger(s.rankedPlaces) || s.rankedPlaces < 1 || s.rankedPlaces > 512) {
    throw new Error('selection.rankedPlaces must be an integer from 1 to 512');
  }
  const c = config.ceremony;
  if (c.offchainTimeSec <= 0 || c.nonceTimeSec <= 0 || c.signatureTimeSec <= 0 || c.finishTimeSec <= 0) {
    throw new Error('ceremony phase lengths must be positive');
  }
  if (!Number.isInteger(c.batchCap) || c.batchCap < 1) throw new Error('ceremony.batchCap must be at least 1');
  if (!Number.isInteger(c.openGas) || c.openGas < 1) throw new Error('ceremony.openGas must be at least 1');
  if (!Number.isInteger(c.readyPool) || c.readyPool < 0 || c.readyPool > 65_535) {
    throw new Error('ceremony.readyPool must be an integer from 0 to 65535');
  }
  if (!Number.isInteger(c.keptShareBps) || c.keptShareBps < 0 || c.keptShareBps > 10_000) {
    throw new Error('ceremony.keptShareBps must be an integer from 0 to 10000');
  }
  if (!Number.isInteger(c.recordEpochs) || c.recordEpochs < 3 || c.recordEpochs > 0xffffffff) {
    throw new Error('ceremony.recordEpochs must be an integer from 3 to 4294967295');
  }
  if (config.seats + config.standbys > 256) throw new Error('seats plus standbys must not exceed 256');
  return config;
}

/** Testnets only. Refuses mainnet address parameters. */
export function assertTestnet(network: BTC_NETWORK): void {
  if (network.bech32 === 'bc') throw new Error('Refusing to run on Bitcoin mainnet: this prototype is testnet only.');
}

/** A ticket, and the connector made from it, must be an output nodes relay. */
export function assertTicket(ticketSats: bigint): void {
  if (ticketSats < TAPROOT_DUST_SATS) throw new Error(`ticketSats must be at least ${TAPROOT_DUST_SATS}, the smallest Taproot output nodes relay`);
}

/** The stub verifier's key must be an x-only key: 32 bytes that are the x coordinate of a curve point. */
export function assertVerifierKey(key: Uint8Array): void {
  if (key.length !== 32) throw new Error('The verifier key must be a 32-byte x-only key');
  try {
    schnorr.Point.fromHex(`02${bytesToHex(key)}`);
  } catch {
    throw new Error('The verifier key is not the x coordinate of a curve point');
  }
}

/** A waiting period is a relative timelock in blocks, so 1 to 65535. */
export function assertWaitingBlocks(blocks: number): void {
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > MAX_WAITING_BLOCKS) {
    throw new Error(`waitingBlocks must be an integer from 1 to ${MAX_WAITING_BLOCKS}`);
  }
}

/**
 * The most operators a transaction set may have. The deposit transaction pays the deposit, the
 * data output, a ticket to each operator and the change, and the contract writes that output
 * count in one byte.
 */
export const MAX_OPERATORS = 249;

/**
 * The operator list must be non-empty, at most MAX_OPERATORS long, free of repeats, and made of
 * Taproot output scripts. An operator signs its claim by the Taproot key path, and the claim's
 * ID must not depend on that signature, because the payout and the cancel spend the claim.
 */
export function assertOperatorScripts(scripts: Uint8Array[]): void {
  if (scripts.length === 0) throw new Error('At least one operator is required');
  if (scripts.length > MAX_OPERATORS) throw new Error(`At most ${MAX_OPERATORS} operators are allowed`);
  const seen = new Set<string>();
  scripts.forEach((script, i) => {
    const hex = bytesToHex(script);
    if (seen.has(hex)) throw new Error(`Operator ${i} repeats an earlier operator's script`);
    seen.add(hex);
    let type: string;
    try {
      type = OutScript.decode(script).type;
    } catch {
      type = 'unknown';
    }
    if (type !== 'tr') throw new Error(`Operator ${i} does not have a Taproot output script`);
  });
}
