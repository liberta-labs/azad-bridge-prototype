// One key at two places of a committee, end to end on a local chain (SPEC.md rule 9, and section 8, the
// lean epoch, the point on a key shown twice).
//
// Every signer is a signer client, and the helper client sends the calls anyone may send, on stage 2's
// contracts. One signer client gives every solution it reveals in an epoch one list of keys, which no
// client does of itself: the run hands it a key store that does. It also mines most of each ranking, so
// most draws seat it more than once with one key. In each epoch that takes a deposit and whose seats hold
// one key at two places, the run plays the next of these:
//
//   offchain      The seats sign over the relay, and the epoch completes on the committee's word.
//   onchain       The relay loses the seats' nonces for the batch, so they sign in a round on chain.
//   silent        One of the two places takes no part. The on-chain round leaves it out, and the other
//                 one signs on beside a standby.
//   badSignature  One of the two places posts a partial signature that does not hold. The helper proves
//                 it to the contract, which runs the round again without that place.
//
// Epochs whose seats hold no key twice run as they come. The clock is the run's: once a turn of every
// client changes nothing in the ceremony, on the relay or in the draw of the epoch being mined, it moves
// to the phase's deadline. So a draw's seed or check-ins that come in a turn leave the check-ins after
// them a turn before the clock moves, as a real clock leaves them seconds. A client's turn is one of
// its signing, with its check-ins' and its mining's own turns beside it until every client's signing in
// that turn is over, as the signer program runs its loops (`tickTogether`). The run reads every nonce
// the clients showed, on the relay and on the chain, and what each one signed.
//
// STUB: the operators and their circuits are stand-ins (stage2Step4.ts). No deposit is sent on Bitcoin:
// each request names a coin that exists on no chain, which nothing here looks for.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { parseEventLogs, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { batchedRequest, CeremonyClient, ranksOf, Status, type CeremonyState, type Protocol } from './ceremonyClient.ts';
import { offchainNonceTopic, offchainPartialTopic, wordNonceTopic, wordPartialTopic } from './ceremonyParts.ts';
import { ticketSats } from './challengeSet.ts';
import { HelperClient } from './clients/helperClient.ts';
import { SignerClient, tickTogether } from './clients/signerClient.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { connectAnvil, loadArtifact, type SendOptions } from './evm.ts';
import { NONCE_SIZE, PARTIAL_SIG_SIZE } from './hints.ts';
import { KeyStore } from './keyStore.ts';
import { splitItems } from './merkle.ts';
import { RelayChannel, RelayServer, type ChannelMessage } from './relay.ts';
import { encodeRequest } from './requests.ts';
import { warpToOpening } from './runDraws.ts';
import type { DrawnPlace } from './selection.ts';
import { readSignedStage2 } from './signedSet.ts';
import { deployStage2, type Stage2Operator, type Stage2Settings } from './stage2Contracts.ts';
import { mineOperatorPlaces, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';

export type Scenario = 'offchain' | 'onchain' | 'silent' | 'badSignature';
export const SCENARIOS: Scenario[] = ['offchain', 'onchain', 'silent', 'badSignature'];

/** The signer clients, and the one whose solutions of an epoch share one list of keys. */
const PARTIES = 3;
export const REPEATING = 0;
/** Puzzle hashes a turn, by party: the one that repeats its keys finds most of each ranking's solutions. */
const HASHES_PER_TURN = [6_000, 700, 700];
const OPERATORS = 4;
/** The most epochs a run goes through before it gives up on a scenario. */
const MOST_EPOCHS = 16n;
/** The most turns one phase, or the mining of an epoch, may take. */
const MOST_TURNS = 400;
/** The message of the batch whose partial signature the guilty place spoils. */
const SPOILED_MESSAGE = 4;
/**
 * Circuit copies and bond shares each stand-in operator starts with: enough to back a request in every
 * epoch the run may take one.
 */
const STOCK = { copies: 36, bondShares: 16n };

export type RepeatedKeyEpoch = {
  epoch: number;
  scenario: Scenario | 'none';
  /** The first two seats that hold one key, best first, where there are such; the one at fault, if any. */
  pair?: [number, number];
  guilty?: number;
  /** The signer client behind each place of the draw, by its number. */
  holders: number[];
  /** Each place's signing key, hex. */
  keys: string[];
  batch: number;
  completed: boolean;
  /** 0 when it completed off-chain. */
  round: number;
  committee: number[];
  /** The places the contract removed, with its reason. */
  removed: { rank: number; fault: string }[];
  /** What each place earned. */
  rewards: bigint[];
  /** The places whose credits the next opening cancelled. */
  cancelled: number[];
  /** How many final signatures of the batch the depositor's tool checked against the committee the chain shows. */
  checkedSignatures: number;
};

export type NonceAudit = {
  /** Public nonces shown on the relay and on the chain, and how many of them are different. */
  shown: number;
  different: number;
  /** Nonces that made a partial signature, those that made more than one, and those of the places that hold one key. */
  signed: number;
  signedTwice: number;
  ofSharedKeys: number;
};

export type RepeatedKeyReport = {
  epochs: RepeatedKeyEpoch[];
  nonces: NonceAudit;
  /** Places of the repeating party that its client could not sign for, as "epoch:rank". */
  withoutKey: string[];
};

const FAULTS = ['invalid nonce', 'invalid partial signature', 'missed nonce', 'missed signature'];

/** Runs epochs until every scenario was played, and the epoch after the last of them. */
export async function runRepeatedKey(config: Config, log: (line: string) => void = () => {}): Promise<RepeatedKeyReport> {
  const s: Stage2Settings = { ...STAGE2_STEP4_SETTINGS, firstBondsSats: STAGE2_STEP4_SETTINGS.circuitBond + STOCK.bondShares * STAGE2_STEP4_SETTINGS.shareSats + 4n * STAGE2_STEP4_SETTINGS.reservationBondSats };
  const evm = await connectAnvil(config.evm);
  const relay = await RelayServer.start();
  const network = config.network;
  /** Every message posted to the relay, whether or not the relay kept it. */
  const posted: ChannelMessage[] = [];
  /** The epoch whose seats' nonces for the batch the relay loses. */
  let stalled = -1n;
  relay.drop = (message) => {
    posted.push(message);
    return message.topic.endsWith(`/epoch-${stalled}/nonces`);
  };
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: PARTIES }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(PARTIES + 1);
    const depositorAccount = evm.account(PARTIES + 2);
    const relayer = evm.account(PARTIES + 3);
    // STUB: stand-in operators whose Bitcoin keys come from public labels.
    const operators: Stage2Operator[] = Array.from({ length: OPERATORS }, (_, i) => {
      const key = pubSchnorr(stubOperatorSecret(i));
      return { account: evm.account(PARTIES + 4 + i), key, script: p2tr(key, undefined, network).script };
    });
    const addresses = await deployStage2(evm, deployer, config, s, relayer.address);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const selection = client.selection;
    await stockOperators(evm, addresses, operators, s, watcher, relayer, log, STOCK);
    const protocol = await client.protocol();
    const window = BigInt(await selection.creditWindow());

    let mining = 1n;
    const silent = new Set<string>();
    const spoiled = new Set<string>();
    const lines = (who: string) => (event: string, details?: Record<string, unknown>) =>
      log(`${who}: ${event} ${JSON.stringify(details ?? {}, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
    const withoutKey: string[] = [];
    const parties = await Promise.all(
      miners.map(async (account, i) => {
        const own = await CeremonyClient.attach(evm, addresses.ceremony);
        if (i === REPEATING) spoilPartials(own, spoiled);
        const say = lines(`signer-${i}`);
        return new SignerClient({
          ceremony: own,
          account,
          channel: new RelayChannel(relay.url),
          network,
          hashesPerTurn: HASHES_PER_TURN[i]!,
          silent: i === REPEATING ? silent : new Set(),
          keys: i === REPEATING ? repeatingKeys() : KeyStore.inMemory(),
          log: (event, details) => {
            if (event === 'place without a key') withoutKey.push(`${details?.epoch}:${details?.rank}`);
            say(event, details);
          },
        });
      }),
    );
    const helper = new HelperClient({ ceremony: client, account: watcher, channel: new RelayChannel(relay.url), network, pollMs: 1, log: lines('helper') });
    const turn = async (): Promise<void> => {
      await tickTogether(parties);
      await helper.tick();
    };

    /** Turns until the epoch being mined can open, and its opening. */
    const open = async (epoch: bigint): Promise<void> => {
      let before = '';
      for (let turns = 0; ; turns++) {
        if (turns > MOST_TURNS) throw new Error(`Epoch ${epoch} could not be mined and drawn`);
        await turn();
        const [draw, full] = await Promise.all([selection.drawInfo(epoch), selection.isFull(epoch)]);
        // The draw's seed is stored once the chain is past its seed block.
        if (draw.seedBlock !== 0n && draw.seededAt === 0n) await evm.testClient!.mine({ blocks: 1 });
        const now = `${full}/${draw.seededAt}/${draw.present}`;
        if (full && (draw.seedBlock === 0n || draw.seededAt !== 0n) && now === before) {
          await warpToOpening(selection, epoch, draw.seededAt === 0n ? 0n : draw.seededAt + (await selection.checkInWindow()));
          await helper.tick();
          if ((await client.ceremonyEpoch()) !== epoch) throw new Error(`Epoch ${epoch} did not open`);
          mining = epoch + 1n;
          return;
        }
        before = now;
      }
    };

    /** Turns until the ceremony of `epoch` is over, moving the clock to each phase's deadline once nothing more happens in it or in the next epoch's draw. */
    const sign = async (epoch: bigint): Promise<CeremonyState> => {
      let before = '';
      for (let turns = 0; ; turns++) {
        if (turns > MOST_TURNS) throw new Error(`Epoch ${epoch}'s ceremony did not end`);
        await turn();
        const state = await client.stateOf(epoch);
        if (state.status === Status.Complete || state.status === Status.Failed) return state;
        // The draw of the epoch being mined has its check-ins while this one is signed. A move of the
        // clock past its window would leave out the check-ins still to come.
        const draw = await selection.drawInfo(epoch + 1n);
        const now = `${JSON.stringify(state, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}/${posted.length}/${draw.seededAt}/${draw.present}`;
        if (now === before) {
          if (state.status === Status.Offchain) stalled = -1n;
          await selection.warpTo(state.phaseEnd + 1n);
          before = '';
        } else before = now;
      }
    };

    const depositor = new Depositor();
    const cost = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats({ coinSats: s.coinSats });
    /** Queues a request that names a coin of its own, which exists on no chain. */
    const queueRequest = async (n: number): Promise<void> => {
      const coin = {
        txid: bytesToHex(sha256(utf8ToBytes(`azad-btc repeated key run coin ${n}`))),
        vout: 0,
        amountSats: (cost + config.depositFeeSats + 500_000n).toString(),
        script: bytesToHex(depositor.wallet(network).script),
      };
      const request = depositor.makeRequest([coin], config.depositFeeSats, network, depositorAccount.address);
      await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
    };

    const epochs: RepeatedKeyEpoch[] = [];
    const left = [...SCENARIOS];
    const operatorNonces = new Map<string, bigint>();
    await helper.tick();
    for (let epoch = 1n; ; epoch++) {
      if (epoch > MOST_EPOCHS) throw new Error(`No seats held one key at two places in enough epochs: ${left.join(', ')} not played`);
      await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), epoch, operatorNonces);
      // An epoch past the credit window takes a deposit.
      if (epoch > window) await queueRequest(Number(epoch));
      await open(epoch);
      const state = await client.stateOf(epoch);
      const places = state.members === 0n ? [] : await selection.openedPlaces(epoch);
      const pair = pairAmongSeats(places, protocol.seats);
      const scenario = pair && state.batchCount > 0 && left.length > 0 ? left.shift()! : 'none';
      const guilty = scenario === 'silent' ? pair![1] : scenario === 'badSignature' ? pair![0] : undefined;
      if (scenario === 'onchain' || scenario === 'badSignature') stalled = epoch;
      if (scenario === 'silent') silent.add(`${epoch}:${guilty}`);
      if (scenario === 'badSignature') spoiled.add(`${epoch}:${guilty}`);
      log(`--- Epoch ${epoch}: ${scenario}${pair ? `, places ${pair.join(' and ')} hold one key` : ''}${guilty === undefined ? '' : `, place ${guilty} at fault`}`);
      const final = state.status === Status.Failed ? state : await sign(epoch);
      stalled = -1n;
      epochs.push({
        epoch: Number(epoch),
        scenario,
        ...(pair ? { pair } : {}),
        ...(guilty === undefined ? {} : { guilty }),
        holders: places.map((place) => miners.findIndex((m) => m.address.toLowerCase() === place.miner.toLowerCase())),
        keys: places.map((place) => bytesToHex(place.key)),
        batch: final.batchCount,
        completed: final.status === Status.Complete,
        round: final.round,
        committee: ranksOf(final.members),
        removed: [],
        rewards: [],
        cancelled: [],
        checkedSignatures: 0,
      });
      if (left.length === 0 && epochs.at(-2)?.scenario === SCENARIOS.at(-1)) break;
    }
    // The last epoch's faults are cancelled at the next opening.
    await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), mining, operatorNonces);
    await open(mining);

    const removals = parseEventLogs({ abi: loadArtifact('Ceremony').abi, logs: await evm.logs(client.address), eventName: 'SignerRemoved' }) as unknown as {
      args: { epoch: bigint; rank: number; fault: number };
    }[];
    const cancellations = await selection.cancellations();
    const queued = await client.requests();
    for (const e of epochs) {
      const epoch = BigInt(e.epoch);
      e.removed = removals.filter((r) => r.args.epoch === epoch).map((r) => ({ rank: Number(r.args.rank), fault: FAULTS[r.args.fault]! }));
      e.rewards = await Promise.all(e.keys.map(async (_, rank) => (await client.rewardOf(epoch, rank)).amount));
      // The opening of the next epoch names the draw after it in its own block.
      const opening = (await selection.drawOpened(epoch + 2n))!.namedInBlock;
      const credits = await selection.drawnCredits(epoch);
      const cancelledThen = new Set(cancellations.filter((c) => c.blockNumber === opening).map((c) => c.credit));
      e.cancelled = credits.flatMap((credit, rank) => (cancelledThen.has(credit) ? [rank] : []));
      if (e.completed && e.batch > 0) {
        const { batchStart } = await client.stateOf(epoch);
        for (let id = BigInt(batchStart); id < BigInt(batchStart + e.batch); id++) {
          e.checkedSignatures += (await readSignedStage2(client, network, batchedRequest(queued, id)!, epoch)).signatures.length;
        }
      }
    }
    return { epochs, nonces: await auditNonces(client, protocol, posted, epochs), withoutKey };
  } finally {
    await relay.stop();
  }
}

/**
 * A key store that gives every solution its miner reveals in an epoch the list it made for the first, as
 * no client's own store does. A list it gave out is never deleted: a client deletes the lists it made
 * for a reveal that never reached a node, and here that list is also the one the epoch's other reveals
 * registered. Such a refusal can come once the epoch has opened, when the contract takes no more reveals
 * for it. Each list still goes once its last key is passed (`KeyStore.pass`).
 */
function repeatingKeys(): KeyStore {
  const keys = KeyStore.inMemory();
  const create = keys.create.bind(keys);
  const remove = keys.delete.bind(keys);
  const made = new Map<bigint, Hex>();
  keys.create = (miner, epoch, length) => {
    const root = made.get(epoch) ?? create(miner, epoch, length);
    made.set(epoch, root);
    return root;
  };
  keys.delete = (...roots) => remove(...roots.filter((root) => ![...made.values()].includes(root)));
  return keys;
}

/**
 * Has every partial signature the repeating party posts for a place in `spoiled`, as "epoch:rank", spoiled
 * in one message. Each post is sent as its client asks, ladder and all.
 */
function spoilPartials(ceremony: CeremonyClient, spoiled: Set<string>): void {
  const post = ceremony.postPartialSignatures.bind(ceremony);
  ceremony.postPartialSignatures = (from: HDAccount, epoch: bigint, round: number, rank: number, signatures: Uint8Array, options?: SendOptions) => {
    if (!spoiled.has(`${epoch}:${rank}`)) return post(from, epoch, round, rank, signatures, options);
    const bad = Uint8Array.from(signatures);
    bad[SPOILED_MESSAGE * PARTIAL_SIG_SIZE + 31]! ^= 1;
    return post(from, epoch, round, rank, bad, options);
  };
}

/** The first two seats whose keys are the same, best first. */
function pairAmongSeats(places: DrawnPlace[], seats: number): [number, number] | undefined {
  const keys = places.slice(0, seats).map((place) => bytesToHex(place.key));
  for (let b = 1; b < keys.length; b++) {
    const a = keys.indexOf(keys[b]!);
    if (a < b) return [a, b];
  }
  return undefined;
}

/**
 * Every public nonce the signer clients showed in the run's epochs, on the relay and on the chain, and
 * what each one signed. A nonce on the relay signs the message of its position in its place's post: of
 * the batch, and the committee's word after them. One posted on chain signs in the rounds that place
 * posted partial signatures in until it posted nonces again. The word of a round on chain has nonces of
 * its own on the relay.
 */
async function auditNonces(ceremony: CeremonyClient, protocol: Protocol, posted: ChannelMessage[], epochs: RepeatedKeyEpoch[]): Promise<NonceAudit> {
  const signedWith = new Map<string, Set<string>>();
  const shown: string[] = [];
  const shared = new Set<string>();
  /** One nonce shown, with the partial signatures made with it. */
  const show = (nonce: Uint8Array, partials: Uint8Array[], ofSharedKey: boolean): void => {
    const key = bytesToHex(nonce);
    shown.push(key);
    if (ofSharedKey) shared.add(key);
    const made = signedWith.get(key) ?? new Set<string>();
    for (const partial of partials) made.add(bytesToHex(partial));
    signedWith.set(key, made);
  };
  const onTopic = (topic: string): ChannelMessage[] => posted.filter((m) => m.topic === topic);
  for (const e of epochs) {
    const epoch = BigInt(e.epoch);
    const sharedKeys = new Set(e.keys.filter((key, i) => e.keys.indexOf(key) !== i));
    const ofSharedKey = (rank: number): boolean => sharedKeys.has(e.keys[rank]!);
    // A place's name on the relay starts with its rank, in four hex digits.
    const rankOf = (sender: string): number => parseInt(sender.slice(0, 4), 16);
    /** Each place's nonces under `nonceTopic`, each with what the place posted under `partialTopics` at its position. */
    const relayed = (nonceTopic: string, partialTopics: string[]): void => {
      for (const message of onTopic(nonceTopic)) {
        const partials = partialTopics.flatMap((topic) =>
          onTopic(topic)
            .filter((m) => m.sender === message.sender)
            .flatMap((m) => splitItems(hexToBytes(m.payload), PARTIAL_SIG_SIZE)),
        );
        splitItems(hexToBytes(message.payload), NONCE_SIZE).forEach((nonce, j) => show(nonce, partials[j] ? [partials[j]] : [], ofSharedKey(rankOf(message.sender))));
      }
    };
    // Off-chain a place's nonce for the committee's word comes after those for the batch.
    relayed(offchainNonceTopic(protocol, epoch), [offchainPartialTopic(protocol, epoch), wordPartialTopic(protocol, epoch, 0)]);
    for (let round = 1; round <= Math.max(e.round, 1); round++) relayed(wordNonceTopic(protocol, epoch, round), [wordPartialTopic(protocol, epoch, round)]);
    const partialPosts = await ceremony.partialPosts(epoch);
    const noncePosts = await ceremony.noncePosts(epoch);
    noncePosts.forEach((post, i) => {
      const next = noncePosts.find((later, k) => k > i && later.rank === post.rank);
      const rounds = partialPosts.filter((p) => p.rank === post.rank && p.round >= post.round && (!next || p.round < next.round));
      splitItems(post.data, NONCE_SIZE).forEach((nonce, j) =>
        show(nonce, rounds.map((p) => p.data.subarray(j * PARTIAL_SIG_SIZE, (j + 1) * PARTIAL_SIG_SIZE)), ofSharedKey(post.rank)),
      );
    });
  }
  const uses = [...signedWith.values()];
  return {
    shown: shown.length,
    different: new Set(shown).size,
    signed: uses.filter((partials) => partials.size > 0).length,
    signedTwice: uses.filter((partials) => partials.size > 1).length,
    ofSharedKeys: shared.size,
  };
}
