// Build step 2, end to end (SPEC.md section 7): the committee is mined on an EVM test chain
// instead of being a fixed list, and the step 1 ceremony and deposit then run with it.
//
// What happens here:
//   1. Miners grind the puzzle for epoch 1. Each claims a solution, and reveals it a block later
//      with a fresh signing key. The seed comes from the hash of the block mining opened in,
//      which the miners read from the chain; the first claim makes the contract store it.
//   2. Mining closes, and once its reveals have ended epoch 1 opens. Mining for epoch 2 starts
//      at once, seeded by the block that finalized epoch 1's ranking.
//   3. The depositor recomputes the seed and the ranking from the chain and the log of claims
//      and reveals.
//   4. The step 1 flow runs with the mined signers: nonces, signatures, deposit, payout.
//   5. Meanwhile epoch 2 is mined. When the ceremony is declared finished, the miners check
//      in for the picks of epoch 2's draw, which land on epoch 1's credit, and epoch 2 opens with an adjusted
//      difficulty.
//
// The controller that declares a ceremony finished is a STUB, and the step 1 flow signs with
// epoch 1's ranking itself, each place with the first key of its list, the one for epoch 2's draw:
// the contract draws no committee for epoch 1, the first, and step3.ts runs the committees drawn
// from credit with the ceremony contract as the controller.
import type { HDAccount } from 'viem/accounts';
import { bytesToHex } from './bytes.ts';
import type { Config } from './config.ts';
import { mine } from './miner.ts';
import { verifyRanking } from './ranking.ts';
import { checkInDraw, warpToOpening } from './runDraws.ts';
import { connectAnvil } from './evm.ts';
import { SelectionClient } from './selection.ts';
import { KeyStore } from './keyStore.ts';
import { runStep1, type Step1Report } from './step1.ts';

export type Step2Report = {
  selection: string;
  miners: number;
  /**
   * Per epoch: the block its seed comes from, the difficulty it was mined at, and how many
   * solutions entered its ranking.
   */
  epochs: { epoch: number; seedBlock: bigint; difficulty: bigint; submissions: number; placesByMiner: number[] }[];
  /** True when the contract had no seed stored until the first claim of epoch 1 arrived. */
  seedFixedByFirstClaim: boolean;
  bitcoin: Step1Report;
};

/** Number of miner addresses competing in the run. Each can win several places. */
const MINERS = 3;

export async function runStep2(config: Config, log: (line: string) => void = () => {}): Promise<Step2Report> {
  const evm = await connectAnvil(config.evm);
  const deployer = evm.account(0);
  const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
  const places = config.seats + config.standbys;

  // The ranking has a place for each signer of the step 1 flow, the seats and standbys.
  const client = await SelectionClient.deploy(evm, deployer, config.seats, config.standbys, { ...config.selection, rankedPlaces: config.seats + config.standbys });
  log(`Selection contract deployed at ${client.selection} (stub controller ${client.controller})`);

  // The list of keys each miner registered with a revealed solution, one for each draw its credit
  // counts in (rule 9).
  const keys = KeyStore.inMemory();
  const window = await client.creditWindow();
  const nextNonce = new Map<string, bigint>();

  /**
   * Mines until the epoch's ranking is full, then lets each miner try `extraRounds` more
   * solutions, so some of them beat and push out earlier ones. A miner only submits a
   * solution that would enter the ranking, and makes its list of keys at that moment.
   */
  const mineEpoch = async (epoch: bigint, extraRounds: number): Promise<number> => {
    const seed = await client.seed(epoch);
    const target = await client.target(epoch);
    let submitted = 0;
    let rounds = 0;
    for (;;) {
      const full = await client.isFull(epoch);
      if (full && rounds >= extraRounds) break;
      if (full) rounds++;
      for (const miner of miners) {
        const solution = mine({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
        nextNonce.set(miner.address, solution.nonce + 1n);
        const ranking = await client.ranking(epoch);
        const worst = ranking.length === places ? BigInt(ranking[places - 1]!.solutionHash) : undefined;
        if (worst !== undefined && solution.hash >= worst) continue;
        await client.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        submitted++;
      }
    }
    return submitted;
  };

  const placesByMiner = async (epoch: bigint): Promise<number[]> => {
    const ranking = await client.ranking(epoch);
    return miners.map((m) => ranking.filter((e) => e.miner.toLowerCase() === m.address.toLowerCase()).length);
  };

  // 1. Mine epoch 1. No ceremony runs before it, so its mining period is the minimum epoch time.
  await client.start(deployer);
  const first = await client.epochInfo(1n);
  log(
    `Mining for epoch 1 is open: seed from block ${first.seedBlock}, difficulty ${first.difficulty}, ` +
      `${first.seats} seats and ${first.standbys} standbys`,
  );
  // The contract cannot read the hash of the block it opened mining in, so it has no seed yet.
  // The miners compute it from the chain, and the first claim makes the contract store it.
  const minersSeed = bytesToHex(await client.seed(1n));
  const submitted1 = await mineEpoch(1n, 2);
  const storedSeed = (await client.epochInfo(1n)).seed;
  const seedFixedByFirstClaim = BigInt(first.seed) === 0n && storedSeed === `0x${minersSeed}`;
  const split1 = await placesByMiner(1n);
  log(`Epoch 1 ranking is full after ${submitted1} submissions; places per miner: ${split1.join(', ')}`);

  // 2. Mining closes at the cutoff, and reveals end a window later. Epoch 1 opens and mining
  //    for epoch 2 starts.
  await client.warpTo(await client.revealsCloseAt(1n));
  await client.advance(deployer);
  const second = await client.epochInfo(2n);
  log(`Epoch 1 is open: its signers are announced, and mining for epoch 2 has started, seeded by block ${second.seedBlock}`);

  // 3. The depositor recomputes the seed and the ranking from the chain and the raw claims and
  //    reveals (rule 8).
  const verified1 = await verifyRanking(client, 1n);
  // Each place signs with the first key of its list, the one for epoch 2's draw.
  const ranked = verified1.keyRoots.map((keyRoot) => keys.signer(keyRoot, 2n));
  // A list whose solution was pushed out of the ranking will never sign. Delete it now.
  keys.delete(...keys.entries().map((e) => e.root).filter((root) => !verified1.keyRoots.includes(root)));
  log(`Seed recomputed from the hash of block ${verified1.seedBlock}, and ranking from ${submitted1} submissions; both match the contract`);

  // 4. Mining for epoch 2 goes on while epoch 1 is signed.
  const earlySubmissions = await mineEpochPartially(client, miners, keys, window, nextNonce, 2n, 2);
  log(`While epoch 1 signs, ${earlySubmissions} solutions for epoch 2 are already in`);

  // 5. The step 1 ceremony and deposit, with the mined signers in ranked order.
  const bitcoin = await runStep1(config, log, {
    ranked,
    checkCommittee: (memberKeys) => {
      const seats = ranked.slice(0, config.seats).map((signer) => bytesToHex(signer.publicKey));
      if ([...memberKeys].sort().join() !== seats.sort().join()) throw new Error('The committee is not the mined seats of this epoch');
    },
  });

  // 6. STUB: the ceremony is declared finished. Epoch 2's ranking fills and closes, and
  //    epoch 2 opens with a difficulty adjusted from how fast epoch 1's ranking filled.
  await client.completeCeremony(deployer);
  const submitted2 = earlySubmissions + (await mineEpoch(2n, 1));
  // The picks of epoch 2's draw land on epoch 1's credit, and the miners check in for them.
  await warpToOpening(client, 2n, await checkInDraw(client, 2n, deployer, miners, keys));
  await client.advance(deployer);
  await verifyRanking(client, 2n);
  const split2 = await placesByMiner(2n);
  const third = await client.epochInfo(3n);
  log(`Epoch 2 is open after ${submitted2} submissions; places per miner: ${split2.join(', ')}`);
  log(`Difficulty: epoch 1 ${first.difficulty}, epoch 2 ${second.difficulty}, epoch 3 ${third.difficulty}`);

  return {
    selection: client.selection,
    miners: MINERS,
    epochs: [
      { epoch: 1, seedBlock: first.seedBlock, difficulty: first.difficulty, submissions: submitted1, placesByMiner: split1 },
      { epoch: 2, seedBlock: second.seedBlock, difficulty: second.difficulty, submissions: submitted2, placesByMiner: split2 },
      { epoch: 3, seedBlock: third.seedBlock, difficulty: third.difficulty, submissions: 0, placesByMiner: [] },
    ],
    seedFixedByFirstClaim,
    bitcoin,
  };
}

/** Each miner submits one solution, `rounds` times over, without waiting for the ranking to fill. */
async function mineEpochPartially(
  client: SelectionClient,
  miners: HDAccount[],
  keys: KeyStore,
  window: number,
  nextNonce: Map<string, bigint>,
  epoch: bigint,
  rounds: number,
): Promise<number> {
  const info = await client.epochInfo(epoch);
  const seed = await client.seed(epoch);
  const target = await client.target(epoch);
  const places = info.seats + info.standbys;
  let submitted = 0;
  for (let r = 0; r < rounds; r++) {
    for (const miner of miners) {
      if ((await client.ranking(epoch)).length >= places) return submitted;
      const solution = mine({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
      nextNonce.set(miner.address, solution.nonce + 1n);
      await client.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
      submitted++;
    }
  }
  return submitted;
}
