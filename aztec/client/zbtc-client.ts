// zBTC's client: the Aztec side of a bridge run, called by stage 2's testnet runner (src/stage2Rounds.ts)
// and run in WSL or in the run image with the Aztec release's own packages (aztec/scripts/client.sh).
//
// Commands, each printing one result line that starts with RESULT_MARK and holds JSON:
//   deploy --gate <address> [--unit <sats>]
//                                    deploys zBTC, naming the bridge's gate on L1, and the fee reserve,
//                                    and funds the reserve with Fee Juice bridged from L1. The unit is
//                                    the bridge's deposit size, 5,000,000 unless --unit says another:
//                                    a claim's message names it, so the two have to be the same
//   new-claim --id <name>            makes a depositor's secret and prints its claim hash
//   claim --id <name> --index <n> --key <hash>
//                                    claims the mint message at leaf n of the L1-to-L2 tree, through the
//                                    reserve, for the run's user
//   burn --id <name> --script <hex> --fee <sats>
//                                    burns one of the user's units under a new burn secret, through the
//                                    reserve, and prints the burn's two hashes and its cancel key. The
//                                    secret comes from the seed phrase and a random number, which the
//                                    burn's encrypted record keeps
//   burns                            lists the user's burns from the records its wallet holds, making
//                                    each secret again from the seed phrase, and takes into the state any
//                                    burn the state lacks, under the name recovered-<transaction hash>: a
//                                    state lost or started afresh gets its burns back
//   outbox-proof --id <name>         waits until the burn's epoch is proven on L1 and prints where its
//                                    message sits in the outbox. It keeps that with the burn, and prints
//                                    it from the state after: the outbox keeps the epoch's root for good,
//                                    so the burn can be brought or cancelled from it with no Aztec node
//   burn-logs [--from <block>] [--zbtc <address> --gate <address>]
//                                    lists the burns zBTC's public logs show from a block on, each checked
//                                    against the messages its transaction sent, with where its message
//                                    sits in the outbox once its epoch is proven: what anyone needs to
//                                    bring a burn to the gate. It reads the deployment in the state, or
//                                    the zBTC and gate addresses given
//
// outbox-proof and burn-logs read only from the node and open no wallet, so operators can run burn-logs
// at once from one state.
//   claim-refund --id <name> --amount <sats> --index <n> --key <hash>
//                                    claims a refund sent under the burn's hash of its secret
//   balance                          the user's zBTC balance
//
// ZBTC_NETWORK picks the network: "local", Aztec's local network on the ports aztec/scripts/env.sh sets,
// or "testnet", Aztec's public testnet with AZAD_EVM_URL from the repository's .env as its L1, which
// must be Sepolia. Every key comes from a seed phrase: the Anvil test mnemonic on the local network, and
// AZAD_SEED_PHRASE from .env on the testnet. On the local network the deployer is the network's first
// funded test account, since the network builds a block only when a transaction waits, and an account
// with no Fee Juice has none to send while its first Fee Juice waits to cross. On the testnet the
// deployer pays its first transaction from Fee Juice bridged to it. The client prints no key, secret or URL. Its state, which
// holds the run's claim and burn secrets, stays in aztec/target, apart from git, or in ZBTC_STATE_DIR.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type ContractArtifact, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { computeSecretHash } from '@aztec-labs/aztec.js/crypto';
import { FeeJuicePaymentMethodWithClaim } from '@aztec-labs/aztec.js/fee';
import { Fq, Fr } from '@aztec-labs/aztec.js/fields';
import { createLogger } from '@aztec-labs/aztec.js/log';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { type AztecNode, createAztecNodeClient, waitForNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { Gas, GasFees } from '@aztec-labs/stdlib/gas';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts/FeeAssetHandlerAbi';
import { FeeJuicePortalAbi } from '@aztec-foundation/l1-artifacts/FeeJuicePortalAbi';
import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';
import { type Hex, createPublicClient, createWalletClient, http, parseEventLogs } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry, sepolia } from 'viem/chains';
import {
  type BurnRecord,
  type BurnTarget,
  type OutboxProofJson,
  burnFromRecord,
  burnRecordMetadata,
  burnSecret,
  findBurns,
  outboxProofOf,
} from './burns.ts';

/** The start of the one line a command prints for its caller. */
export const RESULT_MARK = 'ZBTC-CLIENT-RESULT ';

const AZTEC_ROOT = new URL('..', import.meta.url).pathname;
const REPO_ROOT = new URL('../..', import.meta.url).pathname;
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const TESTNET_NODE_URL = 'https://aztec-testnet.drpc.org';

/** The deposit unit, where the deploy names none, and the dust limit of stage 2's settings, in satoshis. zBTC is deployed with both. */
const DEFAULT_UNIT = 5_000_000n;
const DUST_LIMIT = 546n;

/**
 * The reserve's caps over the fees per unit of gas the node asks for at deployment. The caps are fixed
 * for the reserve's life, and the testnet's fees move, so they leave room for a rise.
 */
const FEE_HEADROOM = 10n;

/** How long a command waits for a message to cross, in seconds. A proven epoch on the testnet takes the longest. */
const MESSAGE_WAIT_SEC = 1800;
const OUTBOX_WAIT_SEC = 6 * 3600;

const log = createLogger('azad-btc:zbtc-client');

// -------------------- Settings --------------------

type Network = 'local' | 'testnet';

type Settings = {
  network: Network;
  nodeUrl: string;
  l1Url: string;
  mnemonic: string;
  /** The L1 account that pays to bridge Fee Juice: on the testnet, the run's funder. */
  l1FunderIndex: number;
  stateDir: string;
};

function settings(): Settings {
  const envFile = `${REPO_ROOT}.env`;
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const network = (process.env.ZBTC_NETWORK ?? 'local') as Network;
  if (network === 'testnet') {
    const l1Url = process.env.AZAD_EVM_URL;
    const mnemonic = process.env.AZAD_SEED_PHRASE;
    if (!l1Url || !mnemonic) throw new Error('The testnet needs AZAD_EVM_URL and AZAD_SEED_PHRASE in .env');
    return {
      network,
      nodeUrl: process.env.AZTEC_TESTNET_NODE_URL ?? TESTNET_NODE_URL,
      l1Url,
      mnemonic,
      l1FunderIndex: 0,
      stateDir: process.env.ZBTC_STATE_DIR ?? `${AZTEC_ROOT}target/client-testnet`,
    };
  }
  if (network !== 'local') throw new Error(`ZBTC_NETWORK must be "local" or "testnet", not "${network}"`);
  return {
    network,
    nodeUrl: process.env.AZTEC_NODE_URL ?? 'http://127.0.0.1:8080',
    l1Url: process.env.L1_RPC_URL ?? 'http://127.0.0.1:8546',
    mnemonic: ANVIL_MNEMONIC,
    // Anvil's first account is the local network's sequencer; the tests use 5 to 7.
    l1FunderIndex: 8,
    stateDir: process.env.ZBTC_STATE_DIR ?? `${AZTEC_ROOT}target/client-local`,
  };
}

// -------------------- State --------------------

type Deployment = { zbtc: string; reserve: string; gate: string; rollup: string; rollupVersion: string; l1ChainId: number; caps: Caps; unit?: string };
type Claim = { secret: string; claimHash: string; claimed?: boolean };
/**
 * A burn: its secret and the number the secret was made from with the seed phrase, what the burn makes of
 * the secret, what it names, and where its message sits in Aztec's outbox once that is found.
 */
type Burn = {
  secret: string;
  secretNonce?: string;
  cancelKey: Hex;
  refundHash: Hex;
  secretHash: Hex;
  script: Hex;
  fee: string;
  txHash?: string;
  outboxProof?: OutboxProofJson;
  refundClaimed?: string[];
};
/** Fee Juice bridged from L1 and not yet claimed, kept so that a deploy started again claims it. */
type FeeJuiceClaim = { claimAmount: string; claimSecret: string; messageLeafIndex: string; messageHash: Hex };
type State = {
  deployment?: Deployment;
  /** A deploy's Fee Juice in flight, for the deployer and for the reserve. */
  funding?: { deployer?: FeeJuiceClaim; reserve?: FeeJuiceClaim };
  /** The caps a deploy chose for the reserve before it deployed it. */
  pendingCaps?: Caps;
  claims: Record<string, Claim>;
  burns: Record<string, Burn>;
};

function loadState(s: Settings): State {
  const path = `${s.stateDir}/state.json`;
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { claims: {}, burns: {} };
}

function saveState(s: Settings, state: State): void {
  mkdirSync(s.stateDir, { recursive: true });
  writeFileSync(`${s.stateDir}/state.json`, JSON.stringify(state, null, 2));
}

// -------------------- Keys --------------------

/** A field element from the seed phrase and a label: the keys of the run's Aztec accounts. */
function fieldFrom(mnemonic: string, label: string): Fr {
  const digest = createHash('sha256').update(`azad-btc/zbtc-client/${label}/`).update(mnemonic).digest();
  return Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), digest.subarray(0, 31)]));
}

function scalarFrom(mnemonic: string, label: string): Fq {
  const digest = createHash('sha256').update(`azad-btc/zbtc-client/${label}/`).update(mnemonic).digest();
  return Fq.fromBuffer(Buffer.concat([Buffer.alloc(1), digest.subarray(0, 31)]));
}

/** A new secret for a claim or a burn: 31 random bytes, so it is a field element. */
function newSecret(): Fr {
  return Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), randomBytes(31)]));
}

// -------------------- Gas --------------------

type Caps = {
  daGas: number;
  l2Gas: number;
  feePerDaGas: string;
  feePerL2Gas: string;
  priorityFeePerDaGas: string;
  priorityFeePerL2Gas: string;
};

/** The reserve's caps: gas limits of about twice what a claim or a burn uses, and fees with headroom. */
function capsFor(minFees: GasFees, maxTxGas: Gas): Caps {
  return {
    daGas: Math.min(4_000, maxTxGas.daGas - 1),
    l2Gas: Math.min(1_100_000, maxTxGas.l2Gas - 1),
    feePerDaGas: String(FEE_HEADROOM * minFees.feePerDaGas + 1n),
    feePerL2Gas: String(FEE_HEADROOM * minFees.feePerL2Gas + 1n),
    priorityFeePerDaGas: '1',
    priorityFeePerL2Gas: '1',
  };
}

/** Gas settings for a transaction the reserve pays, at its caps. */
function reserveGas(caps: Caps) {
  return {
    gasLimits: new Gas(caps.daGas, caps.l2Gas),
    teardownGasLimits: new Gas(0, 0),
    maxFeesPerGas: new GasFees(BigInt(caps.feePerDaGas), BigInt(caps.feePerL2Gas)),
    maxPriorityFeesPerGas: new GasFees(BigInt(caps.priorityFeePerDaGas), BigInt(caps.priorityFeePerL2Gas)),
  };
}

// -------------------- Connection --------------------

type Session = {
  s: Settings;
  node: AztecNode;
  wallet: EmbeddedWallet;
  deployer: AztecAddress;
  user: AztecAddress;
  realProofs: boolean;
  l1ChainId: number;
  rollupVersion: bigint;
};

function artifact(name: string): ContractArtifact {
  return loadContractArtifact(JSON.parse(readFileSync(`${AZTEC_ROOT}target/${name}.json`, 'utf8')));
}

const artifacts = {
  zbtc: artifact('zbtc_contract-Zbtc'),
  reserve: artifact('fee_reserve_contract-FeeReserve'),
};

async function connect(s: Settings): Promise<Session> {
  const node = createAztecNodeClient(s.nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  if (s.network === 'testnet' && info.l1ChainId !== sepolia.id) throw new Error(`The testnet's L1 is chain ${info.l1ChainId}, not Sepolia`);
  mkdirSync(`${s.stateDir}/pxe`, { recursive: true });
  // The PXE keeps the run's notes between commands, and proves on this machine where the network
  // takes real proofs.
  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: false,
    pxe: { proverEnabled: info.realProofs, dataDirectory: `${s.stateDir}/pxe` } as never,
  });
  const account = async (label: string): Promise<AztecAddress> =>
    (await wallet.createSchnorrInitializerlessAccount(fieldFrom(s.mnemonic, `${label}/secret`), fieldFrom(s.mnemonic, `${label}/salt`), scalarFrom(s.mnemonic, `${label}/signing`))).address;
  const funded = async (): Promise<AztecAddress> => {
    const [first] = await getInitialTestAccountsData();
    return (await wallet.createSchnorrInitializerlessAccount(first!.secret, first!.salt, first!.signingKey)).address;
  };
  return {
    s,
    node,
    wallet,
    deployer: s.network === 'local' ? await funded() : await account('deployer'),
    user: await account('user'),
    realProofs: info.realProofs,
    l1ChainId: info.l1ChainId,
    rollupVersion: BigInt(info.rollupVersion),
  };
}

/** How often, and how many times, a bridge step looks for its effect at the L1 endpoint. */
const L1_LOOK_MS = 5_000;
const L1_LOOKS = 60;

/**
 * Mints Fee Juice on L1 if the funder holds too little, approves the Fee Juice portal if its allowance
 * is short, and deposits one mint's worth to `to` on Aztec. A public endpoint can answer from a node a
 * block behind the one that took the last transaction, so each step waits until the endpoint shows
 * the one before it.
 */
async function depositFeeJuice(x: Session, to: AztecAddress): Promise<FeeJuiceClaim> {
  const chain = x.l1ChainId === sepolia.id ? sepolia : foundry;
  const account = mnemonicToAccount(x.s.mnemonic, { addressIndex: x.s.l1FunderIndex });
  const l1 = createPublicClient({ chain, transport: http(x.s.l1Url) });
  const wallet = createWalletClient({ account, chain, transport: http(x.s.l1Url) });
  const { l1ContractAddresses: a } = await x.node.getNodeInfo();
  const token = a.feeJuiceAddress.toString() as Hex;
  const portal = a.feeJuicePortalAddress.toString() as Hex;
  const handler = a.feeAssetHandlerAddress.toString() as Hex;
  const until = async (what: string, ready: () => Promise<boolean>): Promise<void> => {
    for (let look = 0; look < L1_LOOKS; look++) {
      if (await ready().catch(() => false)) return;
      await new Promise((r) => setTimeout(r, L1_LOOK_MS));
    }
    throw new Error(`The L1 endpoint never showed ${what}`);
  };
  const amount = (await l1.readContract({ address: handler, abi: FeeAssetHandlerAbi, functionName: 'mintAmount' })) as bigint;
  const balance = async (): Promise<bigint> =>
    (await l1.readContract({ address: token, abi: TestERC20Abi, functionName: 'balanceOf', args: [account.address] })) as bigint;
  if ((await balance()) < amount) {
    log.info('minting Fee Juice on L1');
    const hash = await wallet.writeContract({ address: handler, abi: FeeAssetHandlerAbi, functionName: 'mint', args: [account.address] });
    await l1.waitForTransactionReceipt({ hash });
    await until('the minted Fee Juice', async () => (await balance()) >= amount);
  }
  const allowance = async (): Promise<bigint> =>
    (await l1.readContract({ address: token, abi: TestERC20Abi, functionName: 'allowance', args: [account.address, portal] })) as bigint;
  if ((await allowance()) < amount) {
    log.info('approving the Fee Juice portal');
    const hash = await wallet.writeContract({ address: token, abi: TestERC20Abi, functionName: 'approve', args: [portal, amount] });
    await l1.waitForTransactionReceipt({ hash });
    await until("the portal's allowance", async () => (await allowance()) >= amount);
  }
  const secret = Fr.random();
  const secretHash = await computeSecretHash(secret);
  const args = [to.toString() as Hex, amount, secretHash.toString() as Hex] as const;
  let request: Parameters<typeof wallet.writeContract>[0] | undefined;
  await until('a deposit it would take', async () => {
    request = (await l1.simulateContract({ account, address: portal, abi: FeeJuicePortalAbi, functionName: 'depositToAztecPublic', args })).request as never;
    return true;
  });
  log.info('depositing Fee Juice for Aztec');
  const receipt = await l1.waitForTransactionReceipt({ hash: await wallet.writeContract(request!) });
  const [deposit] = parseEventLogs({ abi: FeeJuicePortalAbi, logs: receipt.logs, eventName: 'DepositToAztecPublic' });
  if (!deposit) throw new Error('The deposit logged no DepositToAztecPublic');
  const logged = deposit.args as unknown as { key: Hex; index: bigint };
  return { claimAmount: String(amount), claimSecret: secret.toString(), messageLeafIndex: String(logged.index), messageHash: logged.key };
}

/** Registers a deployed contract with the wallet, so it can call it. */
async function contractAt(x: Session, address: string, art: ContractArtifact): Promise<Contract> {
  const addr = AztecAddress.fromStringUnsafe(address);
  const instance = await x.node.getContract(addr);
  if (!instance) throw new Error(`No contract at ${address} on this network`);
  await x.wallet.registerContract(instance, art);
  return Contract.at(addr, art, x.wallet);
}

/**
 * Makes the local network build a block, which it does only when a transaction waits. The testnet
 * builds blocks on its own.
 */
async function nudge(x: Session, zbtc: Contract): Promise<void> {
  if (x.s.network !== 'local') return;
  await zbtc.methods.transfer(x.deployer, 0n).send({ from: x.deployer });
}

async function waitForMessage(x: Session, key: Hex, zbtc?: Contract): Promise<void> {
  const deadline = Date.now() + MESSAGE_WAIT_SEC * 1000;
  while (Date.now() < deadline) {
    if (zbtc) await nudge(x, zbtc);
    if (await waitForL1ToL2MessageReady(x.node, Fr.fromString(key), { timeoutSeconds: 20 }).catch(() => false)) return;
  }
  throw new Error(`L1-to-L2 message ${key} was not ready in ${MESSAGE_WAIT_SEC} seconds`);
}

/**
 * Bridges Fee Juice from L1 to `to`, minting it on L1 first, unless `known` is a bridge already
 * made, and waits until it can be claimed. `keep` saves the claim before the wait, so a command
 * started again claims it rather than bridging again.
 */
async function bridgeFeeJuice(
  x: Session,
  to: AztecAddress,
  known: FeeJuiceClaim | undefined,
  keep: (claim: FeeJuiceClaim) => void,
  zbtc?: Contract,
): Promise<{ claimAmount: bigint; claimSecret: Fr; messageLeafIndex: bigint }> {
  let claim = known;
  if (!claim) {
    claim = await depositFeeJuice(x, to);
    keep(claim);
  }
  await waitForMessage(x, claim.messageHash, zbtc);
  return { claimAmount: BigInt(claim.claimAmount), claimSecret: Fr.fromString(claim.claimSecret), messageLeafIndex: BigInt(claim.messageLeafIndex) };
}

// -------------------- Commands --------------------

type Args = Record<string, string>;

function parseArgs(argv: string[]): { command: string; args: Args } {
  const [command = '', ...rest] = argv;
  const args: Args = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    if (!flag.startsWith('--') || rest[i + 1] === undefined) throw new Error(`Expected --name value, got "${flag}"`);
    args[flag.slice(2)] = rest[i + 1]!;
  }
  return { command, args };
}

function need(args: Args, name: string): string {
  const v = args[name];
  if (v === undefined) throw new Error(`--${name} is needed`);
  return v;
}

async function deployed(x: Session, state: State): Promise<{ d: Deployment; zbtc: Contract; reserve: Contract }> {
  const d = state.deployment;
  if (!d) throw new Error('Nothing is deployed yet: run deploy first');
  return { d, zbtc: await contractAt(x, d.zbtc, artifacts.zbtc), reserve: await contractAt(x, d.reserve, artifacts.reserve) };
}

const commands: Record<string, (x: Session, state: State, args: Args) => Promise<unknown>> = {
  async deploy(x, state, args) {
    const gate = EthAddress.fromString(need(args, 'gate'));
    if (args.unit !== undefined && !/^\d+$/.test(args.unit)) throw new Error(`--unit is a whole number of satoshis, not "${args.unit}"`);
    const unit = BigInt(args.unit ?? DEFAULT_UNIT);
    if (state.deployment) {
      if (state.deployment.gate.toLowerCase() !== gate.toString().toLowerCase()) {
        throw new Error(`zBTC is deployed for gate ${state.deployment.gate}, not ${gate.toString()}`);
      }
      const has = BigInt(state.deployment.unit ?? DEFAULT_UNIT);
      if (has !== unit) throw new Error(`zBTC is deployed with a unit of ${has} satoshis, not ${unit}`);
      return state.deployment;
    }
    // Each step can be taken again: the contracts' addresses follow from the seed and the gate, so a
    // deploy started again finds what is already on the network, and Fee Juice bridged before a stop
    // is claimed, not bridged again.
    const funding = (state.funding ??= {});
    const keep = (which: 'deployer' | 'reserve') => (claim: FeeJuiceClaim) => {
      funding[which] = claim;
      saveState(x.s, state);
    };
    const salt = (name: string): Fr => fieldFrom(x.s.mnemonic, `${name}/salt/${gate.toString().toLowerCase()}`);

    const zbtcDeploy = Contract.deploy(x.wallet, artifacts.zbtc, [gate, unit, DUST_LIMIT], undefined, { salt: salt('zbtc'), deployer: x.deployer });
    const zbtcAddress = await zbtcDeploy.getAddress();
    let zbtc: Contract;
    if (await x.node.getContract(zbtcAddress)) {
      zbtc = await contractAt(x, zbtcAddress.toString(), artifacts.zbtc);
    } else {
      // On the testnet the deployer pays its first transaction from Fee Juice bridged to it, and the
      // rest from what is left. The local network's deployer is funded from the start.
      const firstFee =
        x.s.network === 'testnet'
          ? { paymentMethod: new FeeJuicePaymentMethodWithClaim(x.deployer, await bridgeFeeJuice(x, x.deployer, funding.deployer, keep('deployer'))) }
          : undefined;
      log.info('deploying zBTC');
      zbtc = (await zbtcDeploy.send({ from: x.deployer, ...(firstFee ? { fee: firstFee } : {}) })).contract;
    }

    const { txsLimits, l1ContractAddresses } = await x.node.getNodeInfo();
    // The caps are fixed in the reserve's address, so a deploy started again keeps the ones it chose.
    state.pendingCaps ??= capsFor(await x.node.getCurrentMinFees(), new Gas(txsLimits.gas.daGas, txsLimits.gas.l2Gas));
    saveState(x.s, state);
    const reserveCaps = state.pendingCaps;
    const reserveDeploy = Contract.deploy(
      x.wallet,
      artifacts.reserve,
      [
        zbtc.address,
        reserveCaps.daGas,
        reserveCaps.l2Gas,
        BigInt(reserveCaps.feePerDaGas),
        BigInt(reserveCaps.feePerL2Gas),
        BigInt(reserveCaps.priorityFeePerDaGas),
        BigInt(reserveCaps.priorityFeePerL2Gas),
      ],
      undefined,
      { salt: salt('reserve'), deployer: x.deployer },
    );
    const reserveAddress = await reserveDeploy.getAddress();
    let reserve: Contract;
    if (await x.node.getContract(reserveAddress)) {
      reserve = await contractAt(x, reserveAddress.toString(), artifacts.reserve);
    } else {
      log.info('deploying the fee reserve');
      reserve = (await reserveDeploy.send({ from: x.deployer })).contract;
    }

    if ((await getFeeJuiceBalance(reserve.address, x.node)) === 0n) {
      log.info('funding the fee reserve');
      const claim = await bridgeFeeJuice(x, reserve.address, funding.reserve, keep('reserve'), zbtc);
      await reserve.methods.fund(claim.claimAmount, claim.claimSecret, claim.messageLeafIndex).send({
        from: NO_FROM,
        fee: { gasSettings: reserveGas(reserveCaps) },
      });
    }
    state.deployment = {
      zbtc: zbtc.address.toString(),
      reserve: reserve.address.toString(),
      gate: gate.toString(),
      // The rollup the bridge's deploy names as AZTEC_ROLLUP.
      rollup: l1ContractAddresses.rollupAddress.toString(),
      rollupVersion: String(x.rollupVersion),
      unit: String(unit),
      l1ChainId: x.l1ChainId,
      caps: reserveCaps,
    };
    delete state.funding;
    delete state.pendingCaps;
    saveState(x.s, state);
    const record = `${REPO_ROOT}contracts/deployments/${x.l1ChainId}-zbtc.json`;
    mkdirSync(`${REPO_ROOT}contracts/deployments`, { recursive: true });
    writeFileSync(record, JSON.stringify({ network: x.s.network, ...state.deployment }, null, 2));
    return state.deployment;
  },

  async 'new-claim'(x, state, args) {
    const id = need(args, 'id');
    if (!state.claims[id]) {
      const secret = newSecret();
      state.claims[id] = { secret: secret.toString(), claimHash: (await computeSecretHash(secret)).toString() };
      saveState(x.s, state);
    }
    return { claimHash: state.claims[id]!.claimHash };
  },

  async claim(x, state, args) {
    const id = need(args, 'id');
    const c = state.claims[id];
    if (!c) throw new Error(`No claim secret named ${id}`);
    const { zbtc, reserve, d } = await deployed(x, state);
    if (!c.claimed) {
      await waitForMessage(x, need(args, 'key') as Hex, zbtc);
      await reserve.methods.claim(x.user, Fr.fromString(c.secret), BigInt(need(args, 'index'))).send({
        from: NO_FROM,
        additionalScopes: [x.user],
        sendMessagesAs: x.user,
        fee: { gasSettings: reserveGas(d.caps) },
      });
      c.claimed = true;
      saveState(x.s, state);
    }
    return { balance: String(await balanceOf(x, zbtc)) };
  },

  async burn(x, state, args) {
    const id = need(args, 'id');
    const { zbtc, reserve, d } = await deployed(x, state);
    let b = state.burns[id];
    if (!b) {
      const made = await burnSecret(x.s.mnemonic, newSecret());
      b = {
        secret: made.secret.toString(),
        secretNonce: made.nonce.toString(),
        cancelKey: made.cancelKey,
        refundHash: made.refundHash,
        secretHash: made.secretHash,
        script: need(args, 'script') as Hex,
        fee: need(args, 'fee'),
      };
      state.burns[id] = b;
      saveState(x.s, state);
    }
    if (!b.txHash) {
      const raw = Buffer.from(b.script.slice(2), 'hex');
      const bytes = new Array(34).fill(0);
      raw.forEach((v, i) => (bytes[i] = v));
      // A burn in the state with no nonce has a secret the seed phrase does not make. Its record then
      // keeps a random number, and `burns` counts it as unmatched.
      const secretNonce = b.secretNonce ? Fr.fromString(b.secretNonce) : Fr.random();
      const burnArgs = [x.user, bytes, raw.length, BigInt(b.fee), Fr.fromString(b.secret), secretNonce, Fr.random()];
      const action = zbtc.methods.burn(...burnArgs);
      const witness = await x.wallet.createAuthWit(x.user, { caller: reserve.address, call: await action.getFunctionCall() });
      const { receipt } = await reserve.methods.burn(...burnArgs).send({
        from: NO_FROM,
        authWitnesses: [witness],
        additionalScopes: [x.user],
        sendMessagesAs: x.user,
        fee: { gasSettings: reserveGas(d.caps) },
      });
      b.txHash = receipt.txHash.toString();
      saveState(x.s, state);
    }
    return { txHash: b.txHash, script: b.script, fee: b.fee, refundHash: b.refundHash, secretHash: b.secretHash, cancelKey: b.cancelKey };
  },

  async burns(x, state) {
    const { zbtc } = await deployed(x, state);
    // Simulating a call of zBTC's has the wallet look for zBTC's messages to the user, records included.
    await balanceOf(x, zbtc);
    const records = await x.wallet.getPrivateEvents<BurnRecord>(await burnRecordMetadata(artifacts.zbtc), {
      contractAddress: zbtc.address,
      scopes: [x.user],
    });
    const listed = [];
    let unmatched = 0;
    for (const { event, metadata } of records) {
      const burn = await burnFromRecord(event, x.s.mnemonic);
      if (!burn) {
        unmatched++;
        continue;
      }
      const txHash = metadata.txHash.toString();
      let id = Object.keys(state.burns).find((name) => state.burns[name]!.secretHash === burn.secretHash);
      if (id) {
        state.burns[id]!.txHash ??= txHash;
      } else {
        id = `recovered-${txHash}`;
        state.burns[id] = {
          secret: burn.secret.toString(),
          secretNonce: burn.nonce.toString(),
          cancelKey: burn.cancelKey,
          refundHash: burn.refundHash,
          secretHash: burn.secretHash,
          script: burn.script,
          fee: String(burn.fee),
          txHash,
        };
      }
      listed.push({ id, txHash, script: burn.script, fee: String(burn.fee), refundHash: burn.refundHash, secretHash: burn.secretHash });
    }
    saveState(x.s, state);
    return { burns: listed, unmatched };
  },

  async 'claim-refund'(x, state, args) {
    const id = need(args, 'id');
    const b = state.burns[id];
    if (!b) throw new Error(`No burn named ${id}`);
    const { zbtc, reserve, d } = await deployed(x, state);
    const key = need(args, 'key');
    b.refundClaimed ??= [];
    if (!b.refundClaimed.includes(key)) {
      await waitForMessage(x, key as Hex, zbtc);
      await reserve.methods.claim_refund(x.user, BigInt(need(args, 'amount')), Fr.fromString(b.secret), BigInt(need(args, 'index'))).send({
        from: NO_FROM,
        additionalScopes: [x.user],
        sendMessagesAs: x.user,
        fee: { gasSettings: reserveGas(d.caps) },
      });
      b.refundClaimed.push(key);
      saveState(x.s, state);
    }
    return { balance: String(await balanceOf(x, zbtc)) };
  },

  async balance(x, state) {
    const { zbtc } = await deployed(x, state);
    return { balance: String(await balanceOf(x, zbtc)) };
  },
};

async function balanceOf(x: Session, zbtc: Contract): Promise<bigint> {
  const { result } = await zbtc.methods.balance_of(x.user).simulate({ from: x.user });
  return BigInt(result);
}

/** What a command that reads only from the node needs. It opens no wallet, so several can run at once from one state. */
type NodeSession = Pick<Session, 's' | 'node' | 'l1ChainId' | 'rollupVersion'>;

async function connectNode(s: Settings): Promise<NodeSession> {
  const node = createAztecNodeClient(s.nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  if (s.network === 'testnet' && info.l1ChainId !== sepolia.id) throw new Error(`The testnet's L1 is chain ${info.l1ChainId}, not Sepolia`);
  return { s, node, l1ChainId: info.l1ChainId, rollupVersion: BigInt(info.rollupVersion) };
}

/** Where burn messages of the deployment in the state go, or of the zBTC and gate addresses given. */
function burnTargetOf(x: NodeSession, state: State, args: Args): BurnTarget {
  const zbtc = args.zbtc ?? state.deployment?.zbtc;
  const gate = args.gate ?? state.deployment?.gate;
  if (!zbtc || !gate) throw new Error('Nothing is deployed from this state: give --zbtc and --gate');
  return { zbtc: AztecAddress.fromStringUnsafe(zbtc), recipient: EthAddress.fromString(gate), rollupVersion: x.rollupVersion, chainId: x.l1ChainId };
}

const nodeCommands: Record<string, (x: NodeSession, state: State, args: Args) => Promise<unknown>> = {
  async 'outbox-proof'(x, state, args) {
    const id = need(args, 'id');
    const b = state.burns[id];
    if (!b?.txHash) throw new Error(`No burn named ${id} has been sent`);
    if (b.outboxProof) return b.outboxProof;
    const target = burnTargetOf(x, state, {});
    const values = { script: b.script, fee: BigInt(b.fee), refundHash: b.refundHash, secretHash: b.secretHash };
    const deadline = Date.now() + Number(args.wait ?? OUTBOX_WAIT_SEC) * 1000;
    for (;;) {
      const proof = await outboxProofOf(x.node, target, b.txHash, values);
      if (proof) {
        b.outboxProof = proof;
        saveState(x.s, state);
        return proof;
      }
      if (Date.now() > deadline) throw new Error(`The epoch of burn ${id} was not proven in time`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  },

  async 'burn-logs'(x, state, args) {
    const target = burnTargetOf(x, state, args);
    const { burns, unmatched } = await findBurns(x.node, target, args.from === undefined ? undefined : Number(args.from));
    const listed = [];
    for (const b of burns) listed.push({ ...b, fee: String(b.fee), proof: (await outboxProofOf(x.node, target, b.txHash, b)) ?? null });
    return { burns: listed, unmatched };
  },
};

async function main(): Promise<void> {
  const { command, args } = parseArgs(process.argv.slice(2));
  const onNode = nodeCommands[command];
  const withWallet = commands[command];
  if (!onNode && !withWallet) {
    throw new Error(`Unknown command "${command}". Commands: ${[...Object.keys(commands), ...Object.keys(nodeCommands)].join(', ')}`);
  }
  const s = settings();
  const state = loadState(s);
  const result = onNode ? await onNode(await connectNode(s), state, args) : await withWallet!(await connect(s), state, args);
  process.stdout.write(`${RESULT_MARK}${JSON.stringify(result)}\n`);
  process.exit(0);
}

main().catch((err: Error) => {
  process.stdout.write(`${RESULT_MARK}${JSON.stringify({ error: err.message.split('\n')[0] })}\n`);
  process.exit(1);
});
