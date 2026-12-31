// Stage 2's contracts on a local chain: deploys them, and wraps the calls a run makes (SPEC.md
// section 12, stage 2, build order step 4).
//
// The ceremony is built with the stage 2 transaction set. The circuit check runs with its stand-ins:
// the mismatch judge and the light client that brings Celestia's data roots, each labeled a stub
// and each trusting one key. The header source is the stub one: a trusted relayer vouches for each
// Bitcoin header.
//
// Several contracts name each other, so each address is worked out from the deployer's count of
// transactions before the contract exists (SPEC.md section 8, settled): the transaction set and the
// ceremony name each other, the selection contract tells the transaction set of each miner that
// takes an operator place, the portal names the desk and deploys the token and the reserve, the
// circuit check takes the token and the reserve the portal will deploy, and the portal and the desk
// name the gate to Aztec, which is built with both. zBTC on Aztec names the gate as well, so it is
// deployed first, with the address `gateAddress` works out.
//
// No operator is named at deployment. An operator registers with the transaction set, posts an epoch
// bond, clears circuits and mines places on the epochs' operator lists, and from then on requests draw
// it as one of their operators (SPEC.md section 8, settled).
import { createWalletClient, getContractAddress, http, zeroAddress, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { sharedBlobProver, warmUpBlobs } from './blobKzg.ts';
import { bytesToHex } from './bytes.ts';
import { outputHint, ticketOutput } from './challengeSet.ts';
import type { Config, SelectionParams } from './config.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';
import { selectionParamsArg } from './selection.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** A stage 2 operator: its Ethereum account and its Bitcoin key and payout script. */
export type Stage2Operator = {
  account: HDAccount;
  /** x-only Bitcoin key. */
  key: Uint8Array;
  /** The output script its payouts pay. */
  script: Uint8Array;
};

/** Stage 2's settings for a run. Block counts are of Bitcoin, except where they say Ethereum. */
export type Stage2Settings = {
  depositUnitSats: bigint;
  coinSats: bigint;
  dustLimitSats: bigint;
  challengeBurnSats: bigint;
  firstWaitBlocks: number;
  secondWaitBlocks: number;
  proofDeadlineBlocks: number;
  operatorsPerRequest: number;
  /** Ethereum blocks after its commit's draw block during which a circuit may be handed out. */
  circuitLifetimeEthBlocks: bigint;
  circuitBond: bigint;
  maxInFlight: bigint;
  copiesPerKept: bigint;
  /** Ethereum blocks from a commit to the block that draws it. */
  drawDelayEthBlocks: bigint;
  /** Ethereum blocks from the draw's block to the seeds' deadline. */
  seedWindowEthBlocks: bigint;
  /** Ethereum blocks after the last posting during which a fault can be proven. */
  disputeWindowEthBlocks: bigint;
  /** The length of a circuit's encrypted tables, which the circuit code fixes (`TABLES_BYTES`). */
  tablesBytes: bigint;
  minConfirmations: bigint;
  /** The confirmations a withdrawal's payment needs before the desk counts it. */
  paymentConfirmations: bigint;
  failureConfirmations: bigint;
  mintWindowSec: bigint;
  /** How long after an epoch that ended on its committee's word none of its deposits mints, in seconds. */
  checkWindowSec: bigint;
  shareSats: bigint;
  reservationBondSats: bigint;
  staleTipSec: bigint;
  reservationBlocks: bigint;
  graceBlocks: bigint;
  minReservationSec: bigint;
  /** The gas the transaction set is given to open a batch. */
  openGas: number;
  /** How many places each epoch's operator list has, each an operator credit. */
  operatorPlaces: number;
  /**
   * The operators' difficulty in the first epoch, for a run that sets it. Otherwise it follows from
   * the sizes of the two lists (`firstOperatorDifficulty`).
   */
  operatorDifficulty?: bigint;
  /** STUB: what the test token's stand-in mint gives an address once, for an operator's first bonds. */
  firstBondsSats: bigint;
};

export type Stage2Addresses = {
  checks: Address;
  emitter: Address;
  selection: Address;
  headers: Address;
  mismatchJudge: Address;
  lightClient: Address;
  circuitCheck: Address;
  challengeSet: Address;
  ceremony: Address;
  portal: Address;
  desk: Address;
  /** The gate to zBTC on Aztec, where the deployment has one. */
  gate?: Address;
  token: Address;
  reserve: Address;
};

/** The Aztec side a deployment mints zBTC on: the rollup and zBTC's Aztec address. */
export type AztecSide = { rollup: Address; zbtc: Hex };

/** Where the gate's place comes among the contracts `deployStage2` creates, counting from zero. */
const GATE_POSITION = 11n;

/**
 * The address the gate to Aztec will have when `deployStage2` deploys from `deployer` before it sends
 * anything else: the L1 address zBTC is deployed with on Aztec.
 */
export async function gateAddress(evm: Evm, deployer: Address): Promise<Address> {
  const nonce = BigInt(await evm.publicClient.getTransactionCount({ address: deployer }));
  return getContractAddress({ from: deployer, nonce: nonce + GATE_POSITION });
}

/**
 * The operator list's difficulty in the first epoch. It asks of the list's places the work the
 * ranking's places take together, so both fill in about the same time. A list no longer than the
 * ranking would start at the signers' own difficulty that way, where every solution for a place is
 * under the signers' target too and takes a claim and a list of signing keys. Such a list starts at
 * half the signers' difficulty, where half of its solutions are an operator's alone. The contract
 * moves it from the second epoch on.
 */
export function firstOperatorDifficulty(config: Pick<Config, 'selection'>, operatorPlaces: number): bigint {
  const signers = config.selection.initialDifficulty;
  const scaled = (signers * BigInt(config.selection.rankedPlaces)) / BigInt(operatorPlaces);
  const first = scaled >= signers ? signers / 2n : scaled;
  return first < 1n ? 1n : first;
}

/**
 * How many epochs the ceremony contract keeps the records of, so that each epoch's last for as long as
 * its deposits may mint: an epoch is never shorter than the minimum epoch time and the reveal window.
 * The portal refuses to be deployed on a ceremony that keeps fewer.
 */
export function recordEpochsFor(mintWindowSec: bigint, selection: Pick<SelectionParams, 'minEpochTimeSec' | 'revealWindowSec'>): number {
  return Math.max(3, Number(mintWindowSec / BigInt(selection.minEpochTimeSec + selection.revealWindowSec)) + 2);
}

/**
 * Deploys stage 2's contracts. `relayer` is the one address the stub header source trusts,
 * `judgeRelayer` the one address the stub mismatch judge trusts, and `celestiaRelayer` the one
 * address the stub light client trusts: each is the header relayer's, unless a run gives it a key
 * of its own. With `aztec`, the bridge mints zBTC there too, through a gate deployed last; zBTC
 * must already be deployed with the gate's address. Then readies the local chain for the blobs the
 * signers post in.
 */
export async function deployStage2(
  evm: Evm,
  deployer: HDAccount,
  config: Config,
  s: Stage2Settings,
  relayer: Address,
  judgeRelayer: Address = relayer,
  celestiaRelayer: Address = relayer,
  aztec?: AztecSide,
): Promise<Stage2Addresses> {
  const wallet = createWalletClient({ account: deployer, chain: evm.chain, transport: http(evm.url) });
  const deployOne = async (name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = loadArtifact(name);
    const hash = await wallet.deployContract({ abi, bytecode, args });
    const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed`);
    return receipt.contractAddress;
  };

  // Eleven deployments in this order, and the gate after them with `aztec`. The portal deploys the
  // token, then the reserve.
  const nonce = BigInt(await evm.publicClient.getTransactionCount({ address: deployer.address }));
  const at = (offset: bigint): Address => getContractAddress({ from: deployer.address, nonce: nonce + offset });
  const predicted = { challengeSet: at(7n), ceremony: at(8n), portal: at(9n), desk: at(10n) };
  const gate = aztec ? at(GATE_POSITION) : zeroAddress;
  const token = getContractAddress({ from: predicted.portal, nonce: 1n });
  const reserve = getContractAddress({ from: predicted.portal, nonce: 2n });

  const checks = await deployOne('SignatureChecks', []);
  const emitter = await deployOne('StubEmitter', [predicted.ceremony]);
  const sel = config.selection;
  const selection = await deployOne('Selection', [
    predicted.ceremony,
    selectionParamsArg(sel),
    {
      register: predicted.challengeSet,
      places: s.operatorPlaces,
      initialDifficulty: s.operatorDifficulty ?? firstOperatorDifficulty(config, s.operatorPlaces),
    },
  ]);
  const headers = await deployOne('StubHeaderSource', [relayer]);
  const mismatchJudge = await deployOne('StubMismatchJudge', [judgeRelayer]);
  const lightClient = await deployOne('StubBlobstream', [celestiaRelayer]);
  const circuitCheck = await deployOne('CircuitCheck', [
    {
      bondToken: token,
      circuitBond: s.circuitBond,
      maxInFlight: s.maxInFlight,
      copiesPerKept: s.copiesPerKept,
      drawDelay: s.drawDelayEthBlocks,
      seedWindow: s.seedWindowEthBlocks,
      disputeWindow: s.disputeWindowEthBlocks,
      reserve,
      judge: mismatchJudge,
      lightClient,
      tablesBytes: s.tablesBytes,
      // The transaction set holds the operators' keys and their stock, and does not exist yet.
      register: predicted.challengeSet,
    },
  ]);
  const challengeSet = await deployOne('ChallengeSet', [
    {
      ceremony: predicted.ceremony,
      selection,
      stock: circuitCheck,
      bond: predicted.portal,
      depositUnit: s.depositUnitSats,
      coinValue: s.coinSats,
      dustLimit: s.dustLimitSats,
      challengeBurn: s.challengeBurnSats,
      firstWaitBlocks: s.firstWaitBlocks,
      secondWaitBlocks: s.secondWaitBlocks,
      proofDeadlineBlocks: s.proofDeadlineBlocks,
      circuitLifetime: s.circuitLifetimeEthBlocks,
      operatorsPerRequest: s.operatorsPerRequest,
      privateToken: aztec !== undefined,
    },
  ]);
  const c = config.ceremony;
  const ceremony = await deployOne('Ceremony', [
    {
      selection,
      checks,
      transactions: challengeSet,
      emitter,
      seats: config.seats,
      standbys: config.standbys,
      offchainTime: BigInt(c.offchainTimeSec),
      nonceTime: BigInt(c.nonceTimeSec),
      signatureTime: BigInt(c.signatureTimeSec),
      finishTime: BigInt(c.finishTimeSec),
      batchCap: c.batchCap,
      openGas: BigInt(s.openGas),
      seatReward: c.seatReward,
      poolReward: c.poolReward,
      standbyReward: c.standbyReward,
      readyPool: c.readyPool,
      keptShareBps: c.keptShareBps,
      recordEpochs: recordEpochsFor(s.mintWindowSec, sel),
      // Stage 2's committees give their word for a batch, so its final signatures leave it a head start.
      wordFirst: true,
    },
  ]);
  const portal = await deployOne('ChallengePortal', [
    {
      ceremony,
      headers,
      desk: predicted.desk,
      minConfirmations: s.minConfirmations,
      failureConfirmations: s.failureConfirmations,
      mintWindow: s.mintWindowSec,
      checkWindow: s.checkWindowSec,
      share: s.shareSats,
      firstBonds: s.firstBondsSats,
      aztec: gate,
    },
  ]);
  const desk = await deployOne('WithdrawalDesk', [
    {
      portal,
      reservationBond: s.reservationBondSats,
      staleTipTime: s.staleTipSec,
      reservationBlocks: s.reservationBlocks,
      graceBlocks: s.graceBlocks,
      minReservationTime: s.minReservationSec,
      paymentConfirmations: s.paymentConfirmations,
      aztec: gate,
    },
  ]);
  const got: Record<string, Address> = { challengeSet, ceremony, portal, desk };
  if (aztec) got.gate = await deployOne('AztecGate', [{ rollup: aztec.rollup, zbtc: aztec.zbtc, portal, desk }]);
  for (const [name, address] of Object.entries(got)) {
    const expected = name === 'gate' ? gate : predicted[name as keyof typeof predicted];
    if (address.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(`${name} did not land at the address the other contracts were given`);
    }
  }
  await warmUpBlobs(evm, deployer, sharedBlobProver());
  return {
    checks, emitter, selection, headers, mismatchJudge, lightClient, circuitCheck, challengeSet, ceremony, portal, desk,
    ...(aztec ? { gate } : {}),
    token, reserve,
  };
}

/**
 * Registers an operator with the transaction set, from its own account, and returns its position
 * in the register. The contract works out the operator's ticket key from the hint and keeps it.
 */
export async function registerOperator(evm: Evm, challengeSet: Address, operator: Stage2Operator): Promise<number> {
  const abi = loadArtifact('ChallengeSet').abi;
  const [x, y] = outputHint(ticketOutput(operator.key));
  await sendCall(evm, operator.account, { address: challengeSet, abi, functionName: 'register', args: [hex(operator.key), hex(operator.script), [x, y]] });
  const slot = (await evm.publicClient.readContract({ address: challengeSet, abi, functionName: 'operatorSlot', args: [operator.account.address] })) as bigint;
  return Number(slot) - 1;
}
