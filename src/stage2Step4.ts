// Stage 2, build order step 4, end to end on regtest and a local chain (SPEC.md section 12): the
// circuit check's stock is handed out when an epoch opens, the committee signs over the circuits'
// hashes, and the portal and the withdrawal desk settle what happens to the deposit.
//
// One run:
//   1. Four stand-in operators register with the transaction set, take their first bonds from the
//      test token's stand-in mint, clear made-up circuits through the circuit check and post their
//      epoch bonds. STUB: the circuits are made up, and the first bonds are minted backed by no
//      bitcoin (StubBridgedToken.mintFirstBonds).
//   2. A deposit request is queued. The operators mine the places of each epoch's operator list,
//      which are operator credit, and the miners mine each ranking, which is credit for seats. The
//      first credit window takes no deposits: its epochs sign heartbeats once a draw has credit.
//      The epoch after it draws the request's three operators from the operator credit, with their
//      circuits. A committee drawn from credit signs the request's nine messages off-chain.
//   3. The committee gives its word for the batch's records, which ends the epoch. The depositor
//      rebuilds the messages from the batch's assignment and the circuits' entries, checks the
//      committee's signatures and its own record, and sends the deposit, which mints once the epoch's
//      check window is over.
//   4. The depositor asks to withdraw. One of the deposit's operators reserves the withdrawal,
//      pays it on Bitcoin, and anyone proves the payment.
//   5. That operator claims and is paid by its quick payout. A second operator of the deposit
//      claims without a paid withdrawal: it is challenged, posts no proof, and its proof coin is
//      timed out.
//   6. The portal takes the failed claim, which pays the challenger the second operator's bond
//      share, and then the payout, which frees the other shares.
//
// Bitcoin headers reach the portal through the STUB header source: the run's relayer vouches for
// each block.
//
// With the private token, the deposit is a private request and mints zBTC, and the withdrawal is a burn
// of zBTC. Aztec's inbox and outbox are TEST ONLY mocks beside the bridge: the mint message lands in the
// mock inbox, and the run tells the mock outbox a burn message was proven, as Aztec's would once zBTC
// burned. The deposit's one unit is burned and cancelled by its cancel key twice, once before anybody
// brought the burn, each refund going back through the mock inbox and putting the unit back in the
// gate's total. A third burn of it is the withdrawal, served and paid the same way, and once it has
// left Aztec the gate refuses a further burn.
import { p2tr, p2wpkh, RawTx, Transaction } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { zeroHash, type Address, type Hex } from 'viem';
import { deployMockAztec, MOCK_ROLLUP_VERSION, MOCK_ZBTC } from './aztecSide.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import type { HDAccount } from 'viem/accounts';
import { anchorChild, submitPackage, type Built, type FeeCoin } from './anchors.ts';
import { BatchSource, stage2Batch } from './batchSource.ts';
import { inclusionOf } from './bitcoinProof.ts';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { batchedRequest, batchIdOf, CeremonyClient } from './ceremonyClient.ts';
import {
  completedChallenge,
  depositParams,
  PROOF_COINS,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedQuickPayout,
  timeoutBlocks,
  ticketSats,
  timeoutTx,
  type ChallengeSetParams,
  type FeeSource,
} from './challengeSet.ts';
import { TABLES_BYTES } from './circuitProgram.ts';
import { CircuitStock, madeUpEntry } from './circuitStock.ts';
import { DUST_LIMIT_SATS, stubOperatorSecret, TAPROOT_DUST_SATS, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { RankedSigner, runEpochCeremony, type CeremonyEnv } from './epochCeremony.ts';
import { connectAnvil, loadArtifact, sendCall, type Evm } from './evm.ts';
import { mine as mineSolution } from './miner.ts';
import { PortalClient } from './portalClient.ts';
import { fundAddress, mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { encodeRequest } from './requests.ts';
import { BitcoinRpc } from './rpc.ts';
import type { SelectionClient } from './selection.ts';
import { readSignedStage2 } from './signedSet.ts';
import { deployStage2, registerOperator, type AztecSide, type Stage2Addresses, type Stage2Operator, type Stage2Settings } from './stage2Contracts.ts';
import { requestsAnOperatorCanBack } from './stage2Chain.ts';
import { KeyStore } from './keyStore.ts';
import { drawnSigners, runFirstWindow, warpToOpening } from './runDraws.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
/** The fee rate, in satoshis per vbyte, every transaction and package here pays. */
const FEE_RATE = 2;
/** The anchor of a claim follows its connector and its proof coins; that of a payout, its one other output. */
const CLAIM_ANCHOR_VOUT = 1 + PROOF_COINS;
const PAYOUT_ANCHOR_VOUT = 1;
const MAX_FEE_RATE_BTC_PER_KVB = 0.1;
/** Miner addresses competing for places, as in the stage 1 runs. */
const MINERS = 3;
const OPERATORS = 4;
/** Copies each operator commits: the draw keeps a third. */
const COPIES = 12;
/** Each operator's epoch bond, in shares. */
const BOND_SHARES = 10n;
/** Each burn the mock outbox is told of sits under a path of this many siblings. */
const MOCK_PATH_LENGTH = 4;
/** How often the stand-in for the operators' mining looks for a new epoch. */
const OPERATOR_MINING_POLL_MS = 500;

/** Stage 2's settings for this run: the spec's starting figures, with waits short enough for regtest. */
export const STAGE2_STEP4_SETTINGS: Stage2Settings = {
  depositUnitSats: 5_000_000n,
  coinSats: TAPROOT_DUST_SATS,
  dustLimitSats: DUST_LIMIT_SATS,
  challengeBurnSats: 15_000n,
  firstWaitBlocks: 3,
  secondWaitBlocks: 4,
  proofDeadlineBlocks: 5,
  operatorsPerRequest: 3,
  circuitLifetimeEthBlocks: 86_400n,
  circuitBond: 1_000_000n,
  maxInFlight: 10n,
  copiesPerKept: 3n,
  drawDelayEthBlocks: 2n,
  seedWindowEthBlocks: 64n,
  disputeWindowEthBlocks: 4n,
  tablesBytes: BigInt(TABLES_BYTES),
  minConfirmations: 2n,
  paymentConfirmations: 2n,
  failureConfirmations: 144n,
  mintWindowSec: 7n * 24n * 3600n,
  checkWindowSec: 30n,
  shareSats: 25_000n,
  reservationBondSats: 12_500n,
  // The local chain's clock runs ahead of regtest's as the epochs are warped through.
  staleTipSec: 30n * 24n * 3600n,
  reservationBlocks: 12n,
  graceBlocks: 6n,
  minReservationSec: 3600n,
  openGas: 8_000_000,
  // More places than the ranking has, so the operators' first target is easier than the signers'
  // and a solution for an operator place seldom takes a rank too.
  operatorPlaces: 20,
  // STUB: a circuit bond, an epoch bond of `BOND_SHARES` shares and four reservation bonds.
  firstBondsSats: 1_000_000n + BOND_SHARES * 25_000n + 4n * 12_500n,
};

/** What the run does besides the public token's deposit. */
export type Stage2Step4Options = {
  /** Runs the deposit and its withdrawal on the private token, with Aztec's inbox and outbox mocked. */
  privateToken?: boolean;
};

/** With the private token, what reached Aztec's mock inbox, each checked against what was due. */
export type PrivateReport = {
  /** Whether the mint message was for one unit under the request's claim hash. */
  mintMessageSent: boolean;
  /** Whether the paid private withdrawal left the public token's supply as it was. */
  paidWithoutBurningTheToken: boolean;
  /** How many of the two cancels sent the unit back under their burn's hash of the secret. */
  refundsSent: number;
  /**
   * Whether, once the deposit's unit had left Aztec, the gate refused a further burn and left its
   * message in the outbox.
   */
  burnBeyondTotalRefused: boolean;
};

export type Stage2Step4Report = {
  /** The request's operators, by position in the transaction set's register. */
  operators: number[];
  /** Gas of the call that opened the epoch, the draw included. */
  advanceGas: bigint;
  mintGas: bigint;
  minted: bigint;
  /** The deposit's status in the portal at the end: 2 for spent by the allowed payout. */
  depositStatus: number;
  /** What the failed claim paid the challenger. */
  challengerPaid: bigint;
  /** Each operator's locked epoch bond at the end, in the token's units. */
  lockedAtEnd: bigint[];
  /** With the private token only. */
  private?: PrivateReport;
};

/**
 * Readies stand-in operators for the draw on a local chain: each gets ether for its calls,
 * registers with the transaction set, takes its first bonds from the test token's stand-in mint,
 * posts its circuit bond, clears one commit of `size.copies` made-up circuits through the circuit
 * check, and posts an epoch bond of `size.bondShares` shares to the portal. The first bonds must
 * cover both bonds. STUB: the circuits are made up, their places name a made-up block of a range
 * the light client's relayer posts first, and the first bonds are minted backed by no bitcoin.
 *
 * The runs name an operator by its position in `operators`, so this must be a deployment nobody
 * has registered with: the operators then take the register's positions in that order.
 * @param anyone The account that sends the calls anyone may send
 * @param celestiaRelayer STUB: the one account the light client takes Celestia's data roots from
 * @param size Each operator's copies and epoch bond, in shares: twelve and ten unless given
 * @param entriesOf The entries an operator commits, when they are not made up: real circuits'
 *   entries, for a run that proves through one
 */
export async function stockOperators(
  evm: Evm,
  addresses: Pick<Stage2Addresses, 'challengeSet' | 'circuitCheck' | 'lightClient' | 'token' | 'portal'>,
  operators: Stage2Operator[],
  s: Stage2Settings,
  anyone: HDAccount,
  celestiaRelayer: HDAccount,
  log: (line: string) => void,
  size: { copies: number; bondShares: bigint } = { copies: COPIES, bondShares: BOND_SHARES },
  entriesOf?: (operator: number, copies: number) => Promise<Uint8Array[] | undefined>,
): Promise<void> {
  const stock = new CircuitStock(evm, addresses.circuitCheck);
  await stock.postMadeUpRange(addresses.lightClient, celestiaRelayer);
  const epochBond = size.bondShares * s.shareSats;
  const call = (from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
    sendCall(evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });
  // The local chain funds only its first accounts with ether, and the operators come after them.
  for (const o of operators) await evm.testClient!.setBalance({ address: o.account.address, value: 10n ** 20n });
  for (const [i, o] of operators.entries()) {
    const position = await registerOperator(evm, addresses.challengeSet, o);
    if (position !== i) throw new Error(`Operator ${i} registered at position ${position}: the transaction set already had operators`);
    await call(o.account, addresses.token, 'StubBridgedToken', 'mintFirstBonds', []);
    await stock.postBond(o.account, addresses.token, s.circuitBond);
    // An operator `entriesOf` gives entries for commits them in the place of made-up ones.
    const entries = (await entriesOf?.(i, size.copies)) ?? Array.from({ length: size.copies }, (_, c) => madeUpEntry(`operator ${i}`, c));
    const kept = await stock.commitAndClear(o.account, 1n, entries, anyone);
    await call(o.account, addresses.token, 'StubBridgedToken', 'approve', [addresses.portal, epochBond]);
    await call(o.account, addresses.portal, 'ChallengePortal', 'postBond', [size.bondShares]);
    log(`Operator ${i} registered, cleared commit 1, keeping ${kept.length} of its ${size.copies} copies, and posted an epoch bond of ${epochBond}`);
  }
}

/**
 * Mines the open places of an epoch's operator list for stand-in operators, who share them out
 * evenly, each posting its own in one call. Each place is an operator credit, which requests draw
 * their operators from (SPEC.md section 8, settled), so an operator that can back no request,
 * read once before the mining starts, takes none. The calls go out one after another, so each is
 * estimated with the ones before it in place.
 *
 * A solution under the signers' target would also compete for a seat, with the key it is
 * revealed with, and needs a claim. These stand-ins sign for no seat, so they pass such a solution
 * over and post ones that are only under the operators' target, which need neither. So they need
 * an operators' target easier than the signers', and throw when the two are the same.
 * @param challengeSet The transaction set, which holds the operators' circuits and shares
 * @param nextNonce Where each operator's search goes on from, by its address
 */
export async function mineOperatorPlaces(
  selection: SelectionClient,
  challengeSet: Address,
  operators: HDAccount[],
  epoch: bigint,
  nextNonce: Map<string, bigint> = new Map(),
): Promise<void> {
  const [seed, target, seatTarget, list] = await Promise.all([selection.seed(epoch), selection.operatorTarget(epoch), selection.target(epoch), selection.operatorEpochInfo(epoch)]);
  const open = list.places - (await selection.operatorList(epoch)).length;
  if (open <= 0) return;
  if (target <= seatTarget) throw new Error(`Epoch ${epoch}'s operator target is the signers' own, so every place would also win a seat`);
  const standing: HDAccount[] = [];
  for (const operator of operators) {
    if ((await requestsAnOperatorCanBack(selection.evm, challengeSet, operator.address)) > 0n) standing.push(operator);
  }
  if (standing.length === 0) throw new Error('No stand-in operator holds the bond and the circuits to back a request');
  for (const [i, operator] of standing.entries()) {
    const share = Math.floor(open / standing.length) + (i < open % standing.length ? 1 : 0);
    const nonces: bigint[] = [];
    while (nonces.length < share) {
      const solution = mineSolution({ seed, epoch, payout: operator.address, target, fromNonce: nextNonce.get(operator.address) ?? 0n });
      nextNonce.set(operator.address, solution.nonce + 1n);
      if (solution.hash >= seatTarget) nonces.push(solution.nonce);
    }
    if (nonces.length > 0) await selection.stand(operator, epoch, nonces);
  }
}

/**
 * STUB: stands in for operators that run no client of their own. On a chain with a running clock
 * it mines the places of each epoch's operator list while that epoch is being mined, until it is
 * stopped. A list it could not fill is tried again at the next look.
 */
export function mineOperatorPlacesEachEpoch(
  selection: SelectionClient,
  challengeSet: Address,
  operators: HDAccount[],
  log: (line: string) => void,
): { stop(): Promise<void> } {
  let stopped = false;
  const nextNonce = new Map<string, bigint>();
  const reported = new Set<bigint>();
  let mined = 0n;
  let searching = 0n;
  const loop = (async (): Promise<void> => {
    while (!stopped) {
      const epoch = await selection.miningEpoch().catch(() => 0n);
      if (epoch > mined) {
        // A search goes on from where it stopped only within its epoch: the next has another seed.
        if (epoch !== searching) nextNonce.clear();
        searching = epoch;
        try {
          await mineOperatorPlaces(selection, challengeSet, operators, epoch, nextNonce);
          mined = epoch;
          log(`The stand-in operators mined the places of epoch ${epoch}'s operator list`);
        } catch (err) {
          if (!reported.has(epoch)) log(`The stand-in operators could not fill epoch ${epoch}'s operator list yet: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
          reported.add(epoch);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, OPERATOR_MINING_POLL_MS));
    }
  })();
  return {
    stop: async (): Promise<void> => {
      stopped = true;
      await loop;
    },
  };
}

export async function runStage2Step4(
  config: Config,
  log: (line: string) => void = () => {},
  options: Stage2Step4Options = {},
): Promise<Stage2Step4Report> {
  const s = STAGE2_STEP4_SETTINGS;
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const relay = await RelayServer.start();
  const network = config.network;
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(MINERS + 1);
    const depositorAccount = evm.account(MINERS + 2);
    const relayer = evm.account(MINERS + 3);
    // STUB: stand-in operators whose Bitcoin keys come from public labels, so this run can sign for them.
    const secrets = Array.from({ length: OPERATORS }, (_, i) => stubOperatorSecret(i));
    const operators: Stage2Operator[] = secrets.map((secret, i) => ({
      account: evm.account(MINERS + 4 + i),
      key: pubSchnorr(secret),
      script: p2tr(pubSchnorr(secret), undefined, network).script,
    }));
    const params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'> = {
      depositUnitSats: s.depositUnitSats,
      coinSats: s.coinSats,
      firstWaitBlocks: s.firstWaitBlocks,
      secondWaitBlocks: s.secondWaitBlocks,
      proofDeadlineBlocks: s.proofDeadlineBlocks,
      challengeBurnSats: s.challengeBurnSats,
      labelHash: 'sha256',
      network,
    };

    // TEST ONLY: Aztec's inbox and outbox, mocked, for the private token.
    const mockAbi = (name: string) => loadArtifact(name, 'MockAztecMessages').abi;
    let mock: { inbox: Address; outbox: Address } | undefined;
    let aztecSide: AztecSide | undefined;
    if (options.privateToken) {
      const { inbox, outbox, rollup } = await deployMockAztec(evm, deployer);
      mock = { inbox, outbox };
      log(`TEST ONLY: Aztec's inbox and outbox mocked at ${inbox} and ${outbox}`);
      aztecSide = { rollup, zbtc: MOCK_ZBTC };
    }
    const addresses = await deployStage2(evm, deployer, config, s, relayer.address, relayer.address, relayer.address, aztecSide);
    log(`Stage 2 deployed: ceremony ${addresses.ceremony}, transaction set ${addresses.challengeSet}, portal ${addresses.portal}, desk ${addresses.desk}`);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const selection = client.selection;
    const call = (from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
      sendCall(evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });
    const read = async (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
      evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });

    // ---- 1. Stock and bonds ----
    await stockOperators(evm, addresses, operators, s, watcher, relayer, log);

    // ---- 2. The request, the draw and the ceremony ----
    const depositor = new Depositor();
    const cost = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats(params);
    const coin = await fundAddress(rt, depositor.wallet(network).address, cost + config.depositFeeSats + 500_000n);
    // A private request's claim hash stands in for Aztec's hash of a secret: the mock inbox takes any
    // value on Aztec's field.
    const claimHash = `00${bytesToHex(randomPrivateKeyBytes()).slice(2)}`;
    const request = mock
      ? depositor.makePrivateRequest([coin], config.depositFeeSats, network, claimHash)
      : depositor.makeRequest([coin], config.depositFeeSats, network, depositorAccount.address);
    const queueId = await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
    log(`Deposit request ${queueId} queued${mock ? ' for the private token' : ''}`);

    // The list of keys each miner registered with a revealed solution (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();
    const places = config.selection.rankedPlaces;
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), epoch);
      const seed = await selection.seed(epoch);
      const target = await selection.target(epoch);
      while (!(await selection.isFull(epoch))) {
        for (const miner of miners) {
          const solution = mineSolution({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
          nextNonce.set(miner.address, solution.nonce + 1n);
          const ranking = await selection.ranking(epoch);
          const worst = ranking.length === places ? BigInt(ranking[places - 1]!.solutionHash) : undefined;
          if (worst !== undefined && solution.hash >= worst) continue;
          // A list of keys is made only for a solution that is revealed.
          await selection.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        }
      }
    };
    // An epoch's places are its draw's, each held by a credit of a ranking before it.
    const rankedSigners = (epoch: bigint): Promise<RankedSigner[]> => drawnSigners(selection, epoch, keys, miners);

    const batches = new BatchSource(client, network);
    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId: BigInt(await evm.publicClient.getChainId()),
      watcher,
      log,
      ...stage2Batch(batches),
    };

    // The first credit window takes no deposits: its epochs sign heartbeats, once a draw has
    // credit, and the request waits for the first epoch after it.
    const run = {
      client,
      watcher,
      miners,
      keys,
      mine: mineEpoch,
      sign: async (heartbeat: bigint): Promise<void> => {
        if (!(await runEpochCeremony(env, heartbeat, await rankedSigners(heartbeat))).completed) throw new Error(`Epoch ${heartbeat}'s heartbeat did not complete`);
      },
      log,
    };
    await client.start(deployer);
    const { first: epoch, checkInsCloseAt } = await runFirstWindow(run);
    await warpToOpening(selection, epoch, checkInsCloseAt);
    const advanceHash = await client.advance(watcher);
    const advanceGas = await client.gasUsed(advanceHash);
    const opened = await client.stateOf(epoch);
    if (opened.batchCount !== 1) throw new Error(`Epoch ${epoch} opened with ${opened.batchCount} requests, not the one queued`);
    const id = batchIdOf(opened, queueId);
    if (id === undefined) throw new Error(`Request ${queueId} is not in epoch ${epoch}'s batch`);
    log(`Epoch ${epoch} opened with request ${opened.batchStart}; opening it, the draw included, used ${advanceGas} gas`);
    await mineEpoch(epoch + 1n);

    const outcome = await runEpochCeremony(env, epoch, await rankedSigners(epoch));
    if (!outcome.completed) throw new Error(`Epoch ${epoch}'s ceremony did not complete`);
    log(`Epoch ${epoch} signed ${outcome.signedOffchain ? 'off-chain' : 'on-chain'}`);

    // ---- 3. The depositor checks, deposits and mints ----
    const queued = batchedRequest(await client.requests(), id);
    if (!queued) throw new Error(`Request ${id} is not in the log`);
    const given = await readSignedStage2(client, network, queued, epoch);
    const { set, signatures } = given;
    if (!given.proof) throw new Error("The request's record is not under the root its epoch ended on");
    log(`The depositor rebuilt the request's ${set.messages.length} messages from its operators' circuits, checked every signature, and found its record under the epoch's root`);
    const requestOperators = given.operators;
    const opParams = { ...params, operatorKeys: requestOperators.map((i) => operators[i]!.key), operatorScripts: requestOperators.map((i) => operators[i]!.script) };
    const signed = depositor.signDeposit(request, set, depositParams(opParams));
    await rt.node.call('sendrawtransaction', [bytesToHex(signed.raw)]);
    await mine(rt, Number(s.minConfirmations));

    let vouchedTo = 0;
    const vouchToTip = async (): Promise<void> => {
      const tip = await rt.node.call<number>('getblockcount');
      if (vouchedTo === 0) vouchedTo = tip - 10;
      for (let h = vouchedTo + 1; h <= tip; h++) {
        const hash = await rt.node.call<string>('getblockhash', [h]);
        await call(relayer, addresses.headers, 'StubHeaderSource', 'vouch', [`0x${await rt.node.call<string>('getblockheader', [hash, false])}`, BigInt(h)]);
      }
      vouchedTo = tip;
    };
    const inclusion = async (txidShown: string): Promise<{ blockHash: Hex; index: bigint; proof: Hex[] }> => {
      const tx = await rt.node.call<{ blockhash: string }>('getrawtransaction', [txidShown, true]);
      const at = await inclusionOf(rt.node, txidShown, tx.blockhash);
      return { blockHash: hex(at.blockHash), index: BigInt(at.index), proof: at.proof.map(hex) };
    };
    await vouchToTip();
    const portal = await PortalClient.attach(evm, addresses.portal);
    const depositAt = await rt.node.call<{ blockhash: string }>('getrawtransaction', [set.depositTxid, true]);
    // Until the check window is over, anyone can have the deposit worked out again, and nothing mints.
    await selection.warpTo(await portal.mintOpens(id, epoch));
    const mintHash = await portal.mintOnRecord(depositorAccount, epoch, given.record, given.proof, await inclusionOf(rt.node, set.depositTxid, depositAt.blockhash));
    const mintGas = await client.gasUsed(mintHash);
    let minted: bigint;
    let privateReport: PrivateReport | undefined;
    const inboxSaw = async (): Promise<{ content: Hex; secretHash: Hex }> => ({
      content: (await evm.publicClient.readContract({ address: mock!.inbox, abi: mockAbi('MockAztecInbox'), functionName: 'lastContent' })) as Hex,
      secretHash: (await evm.publicClient.readContract({ address: mock!.inbox, abi: mockAbi('MockAztecInbox'), functionName: 'lastSecretHash' })) as Hex,
    });
    if (mock) {
      const gate = addresses.gate!;
      const due = (await read(gate, 'AztecGate', 'mintContent', [s.depositUnitSats])) as Hex;
      const saw = await inboxSaw();
      const sent = saw.content === due && saw.secretHash === `0x${request.claim}`;
      minted = sent ? s.depositUnitSats : 0n;
      privateReport = { mintMessageSent: sent, paidWithoutBurningTheToken: false, refundsSent: 0, burnBeyondTotalRefused: false };
      log(`Deposit ${set.depositTxid} minted ${minted} as zBTC: the mint message went to Aztec under the request's claim hash, using ${mintGas} gas`);
    } else {
      minted = (await read(addresses.token, 'StubBridgedToken', 'balanceOf', [depositorAccount.address])) as bigint;
      log(`Deposit ${set.depositTxid} minted ${minted} to ${depositorAccount.address}, using ${mintGas} gas`);
    }

    // ---- 4. A withdrawal, reserved and paid ----
    const userKey = randomPrivateKeyBytes();
    const userScript = p2wpkh(secp256k1.getPublicKey(userKey, true), network).script;
    const fee = 20_000n;
    // A burn of zBTC, as Aztec's outbox would hold it once proven. Its cancel key stands for what zBTC
    // makes from the burner's secret, and its hash of the secret for Aztec's.
    type Burn = { cancelKey: Hex; refundHash: Hex; secretHash: Hex };
    const newBurn = (): Burn => {
      const cancelKey = randomPrivateKeyBytes();
      return { cancelKey: hex(cancelKey), refundHash: hex(sha256(cancelKey)), secretHash: `0x00${bytesToHex(randomPrivateKeyBytes()).slice(2)}` };
    };
    let leaf = 0n;
    const proveBurn = async (burn: Burn): Promise<{ epoch: bigint; numCheckpointsInEpoch: bigint; leafIndex: bigint; path: Hex[] }> => {
      const content = (await read(addresses.gate!, 'AztecGate', 'burnContent', [hex(userScript), fee, burn.refundHash, burn.secretHash])) as Hex;
      const message = {
        sender: { actor: MOCK_ZBTC, version: MOCK_ROLLUP_VERSION },
        recipient: { actor: addresses.gate!, chainId: BigInt(await evm.publicClient.getChainId()) },
        content,
      };
      const messageHash = (await evm.publicClient.readContract({ address: mock!.outbox, abi: mockAbi('MockAztecOutbox'), functionName: 'messageHash', args: [message] })) as Hex;
      const leafIndex = leaf++;
      await sendCall(evm, deployer, { address: mock!.outbox, abi: mockAbi('MockAztecOutbox'), functionName: 'prove', args: [1n, leafIndex, BigInt(MOCK_PATH_LENGTH), messageHash] });
      return { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex, path: Array.from({ length: MOCK_PATH_LENGTH }, () => zeroHash) };
    };
    const requestPrivate = async (burn: Burn): Promise<bigint> => {
      const proof = await proveBurn(burn);
      const place = (await read(addresses.desk, 'WithdrawalDesk', 'placeFor', [fee])) as bigint;
      const next = (await read(addresses.desk, 'WithdrawalDesk', 'withdrawalCount', [])) as bigint;
      await call(watcher, addresses.desk, 'WithdrawalDesk', 'requestPrivateWithdrawal', [hex(userScript), fee, burn.refundHash, burn.secretHash, proof, place]);
      return next;
    };
    let withdrawalId: bigint;
    if (mock) {
      // The deposit's one unit is burned and the burn cancelled by its cancel key twice, once brought
      // first and once never brought: each refund puts the unit back on Aztec, and the gate's total
      // with it, so the next burn has a unit behind it.
      const report = privateReport!;
      const refundDue = (await read(addresses.gate!, 'AztecGate', 'refundContent', [s.depositUnitSats])) as Hex;
      const brought = newBurn();
      const broughtId = await requestPrivate(brought);
      await call(watcher, addresses.desk, 'WithdrawalDesk', 'cancelPrivateWithdrawal', [broughtId, brought.cancelKey]);
      let saw = await inboxSaw();
      if (saw.content === refundDue && saw.secretHash === brought.secretHash) report.refundsSent++;
      const unbrought = newBurn();
      const proof = await proveBurn(unbrought);
      await call(watcher, addresses.desk, 'WithdrawalDesk', 'cancelBurn', [hex(userScript), fee, unbrought.refundHash, unbrought.secretHash, proof, unbrought.cancelKey]);
      saw = await inboxSaw();
      if (saw.content === refundDue && saw.secretHash === unbrought.secretHash) report.refundsSent++;
      log(`Two burns were cancelled by their cancel keys, one of them never brought; ${report.refundsSent} refunds went back to Aztec`);

      withdrawalId = await requestPrivate(newBurn());
      log(`A burn of zBTC was brought from the outbox as private withdrawal ${withdrawalId}`);
    } else {
      await call(depositorAccount, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.depositUnitSats]);
      await call(depositorAccount, addresses.desk, 'WithdrawalDesk', 'requestWithdrawal', [hex(userScript), fee]);
      withdrawalId = 0n;
    }
    const supplyBeforePayment = (await read(addresses.token, 'StubBridgedToken', 'totalSupply', [])) as bigint;
    const [placeA, placeB] = [0, 1];
    const opA = requestOperators[placeA]!;
    const opB = requestOperators[placeB]!;
    const accountA = operators[opA]!.account;
    await call(accountA, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.reservationBondSats]);
    await call(accountA, addresses.desk, 'WithdrawalDesk', 'reserve', [withdrawalId, `0x${bytesToHex(hexToBytes(set.depositTxid).reverse())}`]);
    log(`Operator ${opA} reserved withdrawal ${withdrawalId}, naming the deposit`);

    const coinOf = async (secret: Uint8Array, sats: bigint): Promise<FeeCoin> => {
      const wallet = p2tr(pubSchnorr(secret), undefined, network);
      const funded = await fundAddress(rt, wallet.address!, sats);
      return { txid: funded.txid, vout: funded.vout, amountSats: sats, script: wallet.script, secret };
    };
    const payCoin = await coinOf(secrets[opA]!, s.depositUnitSats + 100_000n);
    const tag = (await read(addresses.desk, 'WithdrawalDesk', 'withdrawalTag', [withdrawalId, BigInt(opA)])) as Hex;
    const payment = new Transaction({ allowUnknownOutputs: true });
    payment.addInput({ txid: payCoin.txid, index: payCoin.vout, witnessUtxo: { script: payCoin.script, amount: payCoin.amountSats }, tapInternalKey: pubSchnorr(secrets[opA]!) });
    payment.addOutput({ script: userScript, amount: s.depositUnitSats - fee });
    payment.addOutput({ script: concatBytes(Uint8Array.of(0x6a, 0x20), hexToBytes(tag.slice(2))), amount: 0n });
    payment.addOutput({ script: payCoin.script, amount: payCoin.amountSats - (s.depositUnitSats - fee) - 1_000n });
    payment.signIdx(secrets[opA]!, 0);
    payment.finalize();
    await rt.node.call('sendrawtransaction', [bytesToHex(payment.extract())]);
    await mine(rt, Number(s.paymentConfirmations));
    await vouchToTip();
    await call(watcher, addresses.desk, 'WithdrawalDesk', 'provePayment', [withdrawalId, BigInt(opA), hex(withoutWitnesses(payment.extract())), await inclusion(payment.id)]);
    log(`Operator ${opA} paid the user on Bitcoin and the payment was proven; the match is final`);
    if (privateReport) {
      // The bond went back to the operator, and nothing of the public token was burned: zBTC's burn on
      // Aztec already took the unit.
      const supply = (await read(addresses.token, 'StubBridgedToken', 'totalSupply', [])) as bigint;
      privateReport.paidWithoutBurningTheToken = supply === supplyBeforePayment;

      // The deposit's unit has left Aztec, so the gate takes no further burn, and the burn's message
      // stays in the outbox.
      const onAztec = (await read(addresses.gate!, 'AztecGate', 'onAztec', [])) as bigint;
      const beyond = newBurn();
      const proof = await proveBurn(beyond);
      let refused = false;
      const place = (await read(addresses.desk, 'WithdrawalDesk', 'placeFor', [fee])) as bigint;
      try {
        await call(watcher, addresses.desk, 'WithdrawalDesk', 'requestPrivateWithdrawal', [hex(userScript), fee, beyond.refundHash, beyond.secretHash, proof, place]);
      } catch {
        refused = true;
      }
      const taken = (await evm.publicClient.readContract({
        address: mock!.outbox,
        abi: mockAbi('MockAztecOutbox'),
        functionName: 'hasMessageBeenConsumedAtEpoch',
        args: [proof.epoch, (1n << BigInt(proof.path.length)) + proof.leafIndex],
      })) as boolean;
      privateReport.burnBeyondTotalRefused = onAztec < s.depositUnitSats && refused && !taken;
      log(`With ${onAztec} sats on Aztec, a further burn was ${privateReport.burnBeyondTotalRefused ? 'refused by the gate and left in the outbox' : 'not refused as it should be'}`);
    }

    // ---- 5. Two claims: one paid out, one challenged and timed out ----
    const withChild = async (parent: Built, anchorVout: number, fees: FeeCoin): Promise<void> => {
      const child = anchorChild({ anchor: { txid: parent.txid, vout: anchorVout, amountSats: 0n }, vsize: parent.vsize }, [fees], fees.script, FEE_RATE);
      await submitPackage(rt.node, parent.raw, child.raw);
    };
    const claimA = signedClaim(set, { ...params, ...opParams }, placeA, secrets[opA]!);
    await withChild(claimA, CLAIM_ANCHOR_VOUT, await coinOf(secrets[opA]!, 50_000n));
    const claimB = signedClaim(set, { ...params, ...opParams }, placeB, secrets[opB]!);
    await withChild(claimB, CLAIM_ANCHOR_VOUT, await coinOf(secrets[opB]!, 50_000n));
    await mine(rt);
    const claimHeight = await rt.node.call<number>('getblockcount');
    log(`Operators ${opA} and ${opB} claimed the deposit`);

    const challengerSecret = randomPrivateKeyBytes();
    const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, network).script;
    const payee = hexToBytes(watcher.address.slice(2));
    const challengeCoin = await coinOf(challengerSecret, 50_000n);
    const challengeSignature = signatures[placeB * SIGNATURES_PER_OPERATOR + 1]!;
    const pays = (c: FeeCoin, vsize: number): FeeSource => ({ coin: c, changeScript: challengerScript, feeSats: BigInt(vsize * FEE_RATE) });
    const sized = completedChallenge(set, { ...params, ...opParams }, placeB, challengeSignature, pays(challengeCoin, 200), payee);
    const challenge = completedChallenge(set, { ...params, ...opParams }, placeB, challengeSignature, pays(challengeCoin, sized.vsize), payee);
    await rt.node.call('sendrawtransaction', [bytesToHex(challenge.raw), MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(s.challengeBurnSats)]);
    await mine(rt);
    log(`Operator ${opB}'s claim was challenged, naming ${watcher.address} for the bond`);

    const now = await rt.node.call<number>('getblockcount');
    if (now < claimHeight + s.firstWaitBlocks) await mine(rt, claimHeight + s.firstWaitBlocks - now);
    const quick = signedQuickPayout(set, placeA, signatures[placeA * SIGNATURES_PER_OPERATOR]!, secrets[opA]!);
    const paid = s.depositUnitSats + s.coinSats;
    await withChild(quick, PAYOUT_ANCHOR_VOUT, { txid: quick.txid, vout: 0, amountSats: paid, script: operators[opA]!.script, secret: secrets[opA]! });
    await mine(rt);
    log(`Operator ${opA}'s quick payout spent the deposit`);

    const deadline = claimHeight + timeoutBlocks(params);
    const tip = await rt.node.call<number>('getblockcount');
    if (tip < deadline) await mine(rt, deadline - tip);
    const timeout = timeoutTx(set, { ...params, ...opParams }, placeB, pays(await coinOf(challengerSecret, 50_000n), 200));
    await rt.node.call('sendrawtransaction', [bytesToHex(timeout.raw)]);
    await mine(rt, Number(s.failureConfirmations));
    await vouchToTip();
    log(`Operator ${opB} posted no proof, and its proof coin was timed out; both are ${s.failureConfirmations} blocks deep`);

    // ---- 6. The portal settles the failed claim, then the payout ----
    const inputOrder = (txid: string): Hex => `0x${bytesToHex(hexToBytes(txid).reverse())}`;
    const transactions = { claimTxids: set.operators.map((o) => inputOrder(o.claim.txid)), proofTxids: set.operators.map((o) => inputOrder(o.proof.txid)) };
    const depositTxid = inputOrder(set.depositTxid);
    const before = (await read(addresses.token, 'StubBridgedToken', 'balanceOf', [watcher.address])) as bigint;
    await call(watcher, addresses.portal, 'ChallengePortal', 'proveFailedClaim', [
      depositTxid,
      BigInt(placeB),
      transactions,
      { challenge: hex(withoutWitnesses(challenge.raw)), challengeAt: await inclusion(challenge.txid), end: hex(withoutWitnesses(timeout.raw)), endAt: await inclusion(timeout.txid) },
    ]);
    const challengerPaid = ((await read(addresses.token, 'StubBridgedToken', 'balanceOf', [watcher.address])) as bigint) - before;
    log(`The portal took operator ${opB}'s failed claim and paid the challenger ${challengerPaid}`);
    await call(watcher, addresses.portal, 'ChallengePortal', 'proveSpend', [depositTxid, transactions, hex(withoutWitnesses(quick.raw)), await inclusion(quick.txid)]);
    const record = (await read(addresses.portal, 'ChallengePortal', 'depositOf', [depositTxid])) as { status: number };
    const lockedAtEnd = await Promise.all(operators.map((_, i) => read(addresses.portal, 'ChallengePortal', 'lockedOf', [BigInt(i)]) as Promise<bigint>));
    log(`The portal took operator ${opA}'s payout: the deposit is spent and every share behind it is free`);

    return {
      operators: requestOperators,
      advanceGas,
      mintGas,
      minted,
      depositStatus: Number(record.status),
      challengerPaid,
      lockedAtEnd,
      ...(privateReport ? { private: privateReport } : {}),
    };
  } finally {
    await relay.stop();
  }
}

/** A transaction in the form its ID is the hash of: without witnesses. */
function withoutWitnesses(raw: Uint8Array): Uint8Array {
  return RawTx.encode({ ...RawTx.decode(raw), segwitFlag: false, witnesses: undefined });
}
