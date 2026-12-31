// Stage 2 build order step 7a (SPEC.md section 12, and section 8, settled): a miner claims a
// solution and reveals it in a later block, the puzzle names the address the solution is mined
// for, and the whole of each place's reward goes to the miner that claimed it.
//
// One epoch is mined with four cases in it, and its credit then signs:
//   1. A copier reveals a solution before its finder does, and loses the place once the
//      finder's earlier claim is revealed. The run hands the copier the finder's nonce, as a
//      copier would read it from the finder's reveal while that waits to be mined.
//   2. A finder mines a place for a pool's address, and claims, reveals and signs for it from its
//      own. The place's reward is the finder's, and the pool's address is paid nothing. No pool
//      is built: the pool is an address that sends nothing.
//   3. Another miner attaches the root of the signer client's reveal, the list of keys it
//      registers, to a solution of its own before that reveal lands, as a miner could once it read
//      the reveal waiting to be mined. Both reveals go in: no key is recorded, and the copy is
//      worth nothing, since each key in a list names the miner the list belongs to (rule 9).
//   4. After mining closes, a solution claimed before the close is revealed in the reveal window
//      and pushes the worst one out.
// The depositor's check then rebuilds the ranking from the claims and reveals. The epoch is the
// first, so it has no draw and fails as it opens, and its places are the credit of epoch 2's draw:
// their owners check in, epoch 2's committee signs its heartbeat with the mined keys, and
// every place is paid in tAZAD, the stand-in emitter's test reward token, a STUB.
//
// The run deploys its own selection and ceremony contracts with stage 1's stub transaction set
// (CeremonyClient.deploy), so the epoch has no operator list. The runs of stage 2 steps 4 and 6
// claim and reveal places on the operator list.
//
// It runs on two kinds of chain. Where its connection has a test client, as on the local Anvil
// chain, it moves the clock past each deadline, and in case 3 it makes blocks only when it asks
// for them, so the client's reveal waits where the other miner reads it. Where the chain keeps
// its own clock and makes its own blocks, as Hoodi does, it waits for each deadline, and in case
// 3 the other miner's reveal goes out just before the client's, offering more for the block.
import { setTimeout as sleep } from 'node:timers/promises';
import { createWalletClient, decodeFunctionData, formatEther, http, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { CeremonyClient } from './ceremonyClient.ts';
import { submitSolutions } from './clients/signerClient.ts';
import type { Config } from './config.ts';
import { runEpochCeremony, type CeremonyEnv, type CeremonyOutcome } from './epochCeremony.ts';
import { connectAnvil, loadArtifact, type Evm } from './evm.ts';
import { KeyStore } from './keyStore.ts';
import { claimHashOf, mine as mineSolution, type Solution } from './miner.ts';
import { verifyRanking } from './ranking.ts';
import { checkInDraw, drawnSigners } from './runDraws.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import type { RankedEntry, RevealedSolution, SelectionClient } from './selection.ts';

export type Stage2Step7aReport = {
  ceremony: Address;
  selection: Address;
  /** Case 1: a copied solution and the earlier claim. */
  copy: {
    finder: Address;
    copier: Address;
    solutionHash: Hex;
    finderClaim: bigint;
    copierClaim: bigint;
    /** The miner of the solution's entry once the copier had revealed it, and once the finder had. */
    heldAfterCopy: Address | undefined;
    heldAfterFinder: Address | undefined;
    /** The entry the finder's reveal displaced, from the contract's log. */
    displaced: { miner: Address; claimNumber: bigint } | undefined;
  };
  /** Case 2: a place mined for the pool's address, its reward, and what that address was paid for the epoch. */
  pool: {
    address: Address;
    rank: number;
    miner: Address;
    reward: bigint;
    paidToPool: bigint;
  };
  /** Case 3: a reveal whose root of keys another miner attached to its own solution first. */
  copiedRoot: {
    /** What the signer client logged, in order. */
    events: string[];
    /** The root the client revealed with. */
    root: Hex;
    /** What became of the client's reveal, mined after the other miner's. */
    reveal: 'accepted' | 'reverted in its block' | 'refused before it was sent';
    /** Whether the other miner's solution entered the ranking with that root. */
    copied: boolean;
    /** The root the client's solution holds its place with. */
    heldRoot: Hex | undefined;
  };
  /** Case 4: a reveal in the window after mining closed. */
  window: {
    /** Whether a claim sent after mining closed was refused. */
    lateClaimRefused: boolean;
    revealedHash: Hex;
    pushedOutHash: Hex;
    revealedHolds: boolean;
    pushedOutGone: boolean;
  };
  /** How many claims and reveals the depositor's check rebuilt the ranking from. */
  verified: { claims: number; reveals: number };
  outcome: CeremonyOutcome;
  /** What each address was paid for the epoch: the rewards of the places it signs for, and what the emitter's record shows it earned. */
  earned: { address: Address; expected: bigint; actual: bigint }[];
};

/** The run's accounts in their roles. */
export type Stage2Step7aAccounts = {
  /** Deploys the contracts and starts the first epoch. */
  deployer: HDAccount;
  /** Finds the copied solution, and the one mined for the pool. */
  finder: HDAccount;
  /** Copies the finder's solution. */
  copier: HDAccount;
  /** Attaches the signer client's key to a solution of its own. */
  other: HDAccount;
  /** The signer client's account. */
  signer: HDAccount;
  /** Mines the solutions that fill the ranking, and case 4's. */
  miner: HDAccount;
  /** Sends the calls anyone may send: opening the epoch, the final signatures and claiming the rewards. */
  watcher: HDAccount;
  /** The pool's payout address. It never sends anything. */
  pool: Address;
};

/**
 * Each case's solution is below the target over this, and each filler's below the target over
 * FILLER_DIVISOR and not below the cases' bound, so the fillers never push a case out.
 */
const CASE_DIVISOR = 16n;
const FILLER_DIVISOR = 2n;
/** How often the run looks at the transactions waiting to be mined in case 3. */
const POLL_MS = 50;
/** How long case 3 may take on a chain that mines only when asked before the run gives up on it. */
const KEY_CASE_LIMIT_MS = 120_000;

/** The run on the local Anvil chain, with Anvil's accounts. It moves the chain's clock itself. */
export async function runStage2Step7a(config: Config, log: (line: string) => void = () => {}): Promise<Stage2Step7aReport> {
  const evm = await connectAnvil(config.evm);
  return runStage2Step7aOn(evm, stage2Step7aAnvilAccounts(evm), config, log);
}

/** Anvil's accounts in the run's roles. */
export function stage2Step7aAnvilAccounts(evm: Evm): Stage2Step7aAccounts {
  return {
    deployer: evm.account(0),
    finder: evm.account(1),
    copier: evm.account(2),
    other: evm.account(3),
    signer: evm.account(4),
    miner: evm.account(5),
    watcher: evm.account(6),
    pool: evm.account(7).address,
  };
}

/**
 * The run on the chain `evm` is connected to, with `accounts`. With the connection's test client
 * it moves the clock and makes case 3's blocks itself, and without one it waits for the chain's
 * own clock and blocks. Every account but the pool pays for its own calls.
 */
export async function runStage2Step7aOn(
  evm: Evm,
  accounts: Stage2Step7aAccounts,
  config: Config,
  log: (line: string) => void = () => {},
): Promise<Stage2Step7aReport> {
  const places = config.selection.rankedPlaces;
  if (places < 5) throw new Error('The run needs a ranking of at least 5 places: one for each case, and one for the window to push out');
  const test = evm.testClient;
  const { deployer, finder, copier, other, signer: signerAccount, miner, watcher, pool } = accounts;
  const relay = await RelayServer.start();
  try {
    const client = await CeremonyClient.deploy(evm, deployer, config);
    const selection = client.selection;
    const selectionAbi = loadArtifact('Selection').abi;
    log(`Ceremony contract at ${client.address}, selection at ${selection.selection}, relay at ${relay.url}`);

    /** Moves a local test chain's clock to `timestamp`, or waits until the chain's own clock reaches it. */
    const reach = async (timestamp: bigint): Promise<void> => {
      if (test) return selection.warpTo(timestamp);
      while ((await selection.chainTime()) < timestamp) await sleep(evm.publicClient.pollingInterval);
    };

    await client.start(deployer);
    const epoch = 1n;
    const seed = await selection.seed(epoch);
    const target = await selection.target(epoch);
    const caseBound = target / CASE_DIVISOR;
    const fillerBound = target / FILLER_DIVISOR;
    const nextNonce = new Map<string, bigint>();
    /** The next solution mined for `payout` whose hash is not below `from` and is below `below`. */
    const mineFor = (payout: Address, below: bigint, from = 0n): Solution => {
      for (;;) {
        const solution = mineSolution({ seed, epoch, payout, target: below, fromNonce: nextNonce.get(payout) ?? 0n });
        nextNonce.set(payout, solution.nonce + 1n);
        if (solution.hash >= from) return solution;
      }
    };
    // Every list of keys the run reveals a solution with (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const newRoot = (miner: HDAccount): Hex => keys.create(miner.address, epoch, window);
    const hashOf = (solution: Solution): Hex => `0x${solution.hash.toString(16).padStart(64, '0')}`;
    const entryOf = async (solutionHash: Hex): Promise<RankedEntry | undefined> =>
      (await selection.ranking(epoch)).find((entry) => entry.solutionHash === solutionHash);

    // -------------------- 1. A copied solution --------------------
    // The finder claims first. The copier claims the same solution under its own address, with
    // the payout address the puzzle names, and reveals it before the finder does.
    const copied = mineFor(finder.address, caseBound);
    const finderClaimedIn = await selection.claim(finder, epoch, [{ nonce: copied.nonce, payout: finder.address }]);
    await selection.claimAndReveal(copier, epoch, copied.nonce, newRoot(copier), finder.address);
    const heldAfterCopy = (await entryOf(hashOf(copied)))?.miner;
    await selection.waitPast(finderClaimedIn);
    await selection.reveal(finder, epoch, [{ nonce: copied.nonce, payout: finder.address, keyRoot: newRoot(finder) }]);
    const heldAfterFinder = (await entryOf(hashOf(copied)))?.miner;
    const finderClaim = (await selection.claimOf(epoch, claimHashOf(epoch, copied.nonce, finder.address, finder.address))).number;
    const copierClaim = (await selection.claimOf(epoch, claimHashOf(epoch, copied.nonce, finder.address, copier.address))).number;
    const displaced = (await selection.displacements(epoch)).find((d) => d.solutionHash === hashOf(copied));
    log(
      `Case 1: the copier revealed the finder's solution first and held its place, under claim ${copierClaim}. ` +
        `The finder's reveal, under the earlier claim ${finderClaim}, took the place back`,
    );

    // -------------------- 2. A place mined for a pool --------------------
    const pooled = mineFor(pool, caseBound);
    await selection.claimAndReveal(finder, epoch, pooled.nonce, newRoot(finder), pool);
    log(`Case 2: the finder claimed and revealed a solution mined for the pool's address ${pool}`);

    // -------------------- 3. A root copied before its reveal lands --------------------
    // The other miner claims a solution of its own ahead. It gives that solution up to copy the
    // root, and its hash is not below the fillers' bound, so the fillers push it out.
    const bait = mineFor(other.address, target, fillerBound);
    await selection.waitPast(await selection.claim(other, epoch, [{ nonce: bait.nonce, payout: other.address }]));
    const baitClaim = await selection.claimNumberOf(epoch, claimHashOf(epoch, bait.nonce, other.address, other.address));
    if (baitClaim === undefined) throw new Error("The other miner's claim has no number");
    const victim = mineFor(signerAccount.address, caseBound);
    const events: string[] = [];
    const wallet = createWalletClient({ account: other, chain: evm.chain, transport: http(evm.url) });
    /** The other miner's reveal of its claimed solution with the signer client's root. */
    const copyingReveal = (keyRoot: Hex): [bigint, RevealedSolution[], boolean] => [epoch, [{ nonce: bait.nonce, payout: other.address, keyRoot, claimNumber: baitClaim }], false];
    /** Sends it. */
    const sendCopyingReveal = (keyRoot: Hex, fees: { gas: bigint; tip: bigint; maxFee: bigint }): Promise<Hex> =>
      wallet.writeContract({
        address: selection.selection,
        abi: selectionAbi,
        functionName: 'reveal',
        args: copyingReveal(keyRoot),
        gas: fees.gas,
        maxPriorityFeePerGas: fees.tip,
        maxFeePerGas: fees.maxFee,
      });
    let rootCopied: Hex | undefined;
    let failure: string | undefined;

    /**
     * On a chain with blocks of its own: sends the other miner's reveal with the root of the
     * client's reveal, offering four times the tip the node suggests, and returns once the node
     * holds it, so the client's reveal goes out just behind it.
     */
    const copyAhead = async (keyRoot: Hex): Promise<Hex> => {
      const gas = await evm.publicClient.estimateContractGas({
        address: selection.selection,
        abi: selectionAbi,
        functionName: 'reveal',
        args: copyingReveal(keyRoot),
        account: other,
      });
      const suggested = await evm.publicClient.estimateFeesPerGas();
      const tip = suggested.maxPriorityFeePerGas * 4n + 1n;
      const hash = await sendCopyingReveal(keyRoot, { gas: (gas * 3n) / 2n + 50_000n, tip, maxFee: suggested.maxFeePerGas * 2n + tip });
      while (!(await evm.publicClient.getTransaction({ hash }).catch(() => undefined))) await sleep(POLL_MS);
      return keyRoot;
    };
    // The selection the signer client submits through: the run's, with its reveal's failure noted,
    // and on a chain with blocks of its own, the root copied ahead of it.
    const watched: Pick<SelectionClient, 'claim' | 'waitPast' | 'reveal'> = {
      claim: (account, claimEpoch, solutions) => selection.claim(account, claimEpoch, solutions),
      waitPast: (blockNumber) => selection.waitPast(blockNumber),
      reveal: async (account, revealEpoch, solutions) => {
        if (!test && rootCopied === undefined) rootCopied = await copyAhead(solutions[0]!.keyRoot);
        try {
          await selection.reveal(account, revealEpoch, solutions);
        } catch (err) {
          failure ??= (err as Error).message;
          throw err;
        }
      },
    };
    const submit = (): Promise<void> =>
      submitSolutions(watched, signerAccount, epoch, [victim.nonce], keys, window, (event) => events.push(event));

    if (test) {
      /** The calls `from` has waiting to be mined, decoded, lowest nonce first. */
      const waitingCalls = async (from: Address) => {
        const content = await test.getTxpoolContent();
        const own = Object.entries(content.pending).find(([address]) => address.toLowerCase() === from.toLowerCase())?.[1] ?? {};
        return Object.values(own).map((tx) => ({ tx, call: decodeFunctionData({ abi: selectionAbi, data: tx.input }) }));
      };
      /**
       * Makes the blocks the signer client waits for, one request at a time. The first time its
       * reveal waits to be mined, the other miner reveals its claimed solution with that reveal's
       * root, offering more for the block, so its call lands first.
       */
      const makeBlocks = async (settled: () => boolean): Promise<void> => {
        const deadline = Date.now() + KEY_CASE_LIMIT_MS;
        while (!settled()) {
          if (Date.now() > deadline) throw new Error('The signer client did not finish its reveal in time');
          const waiting = (await waitingCalls(signerAccount.address))[0];
          if (!waiting) {
            await sleep(POLL_MS);
            continue;
          }
          if (waiting.call.functionName === 'claim') {
            // The claim's block, and the one after it that the reveal waits for.
            await test.mine({ blocks: 2 });
            continue;
          }
          if (rootCopied === undefined) {
            const [, [solution]] = waiting.call.args as readonly [bigint, readonly [{ keyRoot: Hex }], boolean];
            const { keyRoot } = solution;
            const tip = BigInt(waiting.tx.maxPriorityFeePerGas ?? '0x0') * 2n + 1n;
            await sendCopyingReveal(keyRoot, { gas: 1_000_000n, tip, maxFee: BigInt(waiting.tx.maxFeePerGas ?? '0x0') * 2n + tip });
            rootCopied = keyRoot;
          }
          await test.mine({ blocks: 1 });
        }
      };
      await test.setAutomine(false);
      try {
        let settled = false;
        const submitted = submit().finally(() => {
          settled = true;
        });
        await makeBlocks(() => settled);
        await submitted;
      } finally {
        await test.setAutomine(true);
      }
    } else {
      await submit();
    }
    if (rootCopied === undefined) throw new Error('The signer client never sent a reveal');
    const copiedRoot = rootCopied;
    const reveal = failure === undefined ? 'accepted' : /reverted in block/.test(failure) ? 'reverted in its block' : 'refused before it was sent';
    const byOther = (await selection.reveals(epoch)).some(
      (r) => r.miner.toLowerCase() === other.address.toLowerCase() && r.keyRoot === copiedRoot,
    );
    const heldRoot = (await entryOf(hashOf(victim)))?.keyRoot;
    log(
      `Case 3: the other miner attached the root of the signer client's reveal to its own solution first, and the client's reveal was ${reveal}; ` +
        `the client logged: ${events.join('; ')}`,
    );

    // -------------------- Fillers --------------------
    // Solutions worse than every case's, as many as fill the ranking without the other miner's,
    // all claimed in one call and then all revealed in one.
    const baitHash = hashOf(bait);
    const held = (await selection.ranking(epoch)).filter((entry) => entry.solutionHash !== baitHash).length;
    const fillers = Array.from({ length: places - held }, () => mineFor(miner.address, fillerBound, caseBound));
    const filling = fillers.map((filler) => ({ nonce: filler.nonce, payout: miner.address }));
    await selection.waitPast(await selection.claim(miner, epoch, filling));
    await selection.reveal(miner, epoch, filling.map((solution) => ({ ...solution, keyRoot: newRoot(miner) })));
    const filled = await selection.ranking(epoch);
    if (filled.length !== places || filled.some((entry) => entry.solutionHash === baitHash)) {
      throw new Error("The fillers did not fill the ranking without the other miner's solution");
    }

    // -------------------- 4. A reveal in the window --------------------
    const late = mineFor(miner.address, caseBound);
    const lateClaimedIn = await selection.claim(miner, epoch, [{ nonce: late.nonce, payout: miner.address }]);
    const pushedOutHash = (await selection.ranking(epoch)).at(-1)!.solutionHash;
    const closesAt = await selection.miningClosesAt(epoch);
    log(`Case 4: claimed a solution while mining is open, and ${test ? 'moving the clock' : 'waiting'} to ${closesAt}, when it closes`);
    await reach(closesAt);
    let lateClaimRefused = false;
    try {
      await selection.claim(miner, epoch, [{ nonce: mineFor(miner.address, target).nonce, payout: miner.address }]);
    } catch (err) {
      lateClaimRefused = /Selection__MiningClosed/.test((err as Error).message);
    }
    await selection.waitPast(lateClaimedIn);
    await selection.reveal(miner, epoch, [{ nonce: late.nonce, payout: miner.address, keyRoot: newRoot(miner) }]);
    const afterWindow = await selection.ranking(epoch);
    const revealedHolds = afterWindow.some((entry) => entry.solutionHash === hashOf(late));
    const pushedOutGone = !afterWindow.some((entry) => entry.solutionHash === pushedOutHash);
    log(`Case 4: after mining closed, a claim was ${lateClaimRefused ? 'refused' : 'TAKEN'}, and a solution claimed before the close was revealed and pushed ${pushedOutHash} out`);

    // -------------------- The epoch opens, and the next signs with its credit --------------------
    // Epoch 1 has no draw and fails as it opens. Its ranking is the credit that epoch 2's draw picks
    // from: the owners check in once epoch 2's ranking is full, and epoch 2's committee signs.
    await reach(await selection.revealsCloseAt(epoch));
    await client.advance(watcher);
    await verifyRanking(selection, epoch);
    const verified = { claims: (await selection.claims(epoch)).length, reveals: (await selection.reveals(epoch)).length };
    log(`The depositor's check rebuilt the ranking from ${verified.claims} claims and ${verified.reveals} reveals, and it matches the contract`);

    const signing = epoch + 1n;
    const nextSeed = await selection.seed(signing);
    const nextTarget = await selection.target(signing);
    let fromNonce = 0n;
    while (!(await selection.isFull(signing))) {
      const solution = mineSolution({ seed: nextSeed, epoch: signing, payout: miner.address, target: nextTarget, fromNonce });
      fromNonce = solution.nonce + 1n;
      await selection.claimAndReveal(miner, signing, solution.nonce, keys.create(miner.address, signing, window));
    }
    const checkInsCloseAt = await checkInDraw(selection, signing, watcher, [finder, copier, other, signerAccount, miner], keys);
    const revealsCloseAt = await selection.revealsCloseAt(signing);
    await reach(revealsCloseAt > checkInsCloseAt ? revealsCloseAt : checkInsCloseAt);
    await client.advance(watcher);
    log(`Epoch ${signing} opened with its committee drawn from epoch ${epoch}'s credit`);

    const ranking = await selection.drawn(signing);
    const ranked = await drawnSigners(selection, signing, keys, [finder, copier, other, signerAccount, miner]);
    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId: BigInt(await evm.publicClient.getChainId()),
      watcher,
      log,
    };
    const outcome = await runEpochCeremony(env, signing, ranked);
    if (!outcome.completed) throw new Error(`Epoch ${signing}'s ceremony did not complete`);

    // -------------------- Every place is paid --------------------
    const payees = [...new Set([...ranking.map((entry) => entry.miner), pool, watcher.address].map((a) => a.toLowerCase() as Address))];
    const before = new Map<Address, bigint>();
    for (const address of payees) before.set(address, await client.earned(address));
    const expected = new Map<Address, bigint>(payees.map((address) => [address, 0n]));
    const add = (address: Address, amount: bigint): void => {
      const key = address.toLowerCase() as Address;
      expected.set(key, expected.get(key)! + amount);
    };
    const rewards = await Promise.all(
      ranking.map(async (entry, rank) => {
        const { amount } = await client.rewardOf(signing, rank);
        add(entry.miner, amount);
        return amount;
      }),
    );
    await client.claimRewards(
      watcher,
      signing,
      ranking.map((_, rank) => rank),
    );
    const earned: Stage2Step7aReport['earned'] = [];
    for (const address of payees) {
      earned.push({ address, expected: expected.get(address)!, actual: (await client.earned(address)) - before.get(address)! });
    }
    const poolRank = ranking.findIndex((entry) => entry.solutionHash === hashOf(pooled));
    if (poolRank < 0) throw new Error("The pool's place left the committee");
    const paidToPool = earned.find((e) => e.address === pool.toLowerCase())!.actual;
    log(`The place mined for the pool, rank ${poolRank}, earned ${formatEther(rewards[poolRank]!)} tAZAD, and the pool's address was paid ${formatEther(paidToPool)}`);

    // Every list passes its key for the epoch, which can then not be made again (rule 9).
    keys.pass(signing);

    return {
      ceremony: client.address,
      selection: selection.selection,
      copy: {
        finder: finder.address,
        copier: copier.address,
        solutionHash: hashOf(copied),
        finderClaim,
        copierClaim,
        heldAfterCopy,
        heldAfterFinder,
        displaced: displaced && { miner: displaced.miner, claimNumber: displaced.claimNumber },
      },
      pool: {
        address: pool,
        rank: poolRank,
        miner: ranking[poolRank]!.miner,
        reward: rewards[poolRank]!,
        paidToPool,
      },
      copiedRoot: { events, root: copiedRoot, reveal, copied: byOther, heldRoot },
      window: { lateClaimRefused, revealedHash: hashOf(late), pushedOutHash, revealedHolds, pushedOutGone },
      verified,
      outcome,
      earned,
    };
  } finally {
    await relay.stop();
  }
}

/** What the signer client logs in case 3: its reveal goes in, whatever another miner copied from it. */
const COPIED_ROOT_EVENTS = ['solutions claimed', 'solutions revealed'];

/**
 * What a run showed, one line for each case and one for the signing and the payments, each
 * with whether it came out as the rules say.
 */
export function stage2Step7aSummary(report: Stage2Step7aReport, config: Config): { line: string; held: boolean }[] {
  const same = (a: Address | undefined, b: Address): boolean => a !== undefined && a.toLowerCase() === b.toLowerCase();
  const { copy, pool, copiedRoot, window, verified, outcome, earned } = report;
  const paidInFull = earned.filter((e) => e.actual === e.expected).length;
  return [
    {
      line:
        `Case 1, a copied solution: the copier revealed it first, under claim ${copy.copierClaim}, and held its place. ` +
        `The finder's reveal, under the earlier claim ${copy.finderClaim}, took the place back`,
      held:
        copy.finderClaim > 0n &&
        copy.finderClaim < copy.copierClaim &&
        same(copy.heldAfterCopy, copy.copier) &&
        same(copy.heldAfterFinder, copy.finder) &&
        same(copy.displaced?.miner, copy.copier) &&
        copy.displaced?.claimNumber === copy.copierClaim,
    },
    {
      line:
        `Case 2, a place mined for a pool: rank ${pool.rank} earned ${formatEther(pool.reward)} tAZAD for the finder, which claimed, ` +
        `revealed and signed for it, and the pool's address ${pool.address} was paid ${formatEther(pool.paidToPool)}`,
      held: same(pool.miner, copy.finder) && pool.reward > 0n && pool.paidToPool === 0n,
    },
    {
      line:
        `Case 3, a copied root: the other miner attached the root of the signer client's reveal to its own solution, ` +
        `and the client's reveal was ${copiedRoot.reveal}. The client logged: ${copiedRoot.events.join('; ')}`,
      held:
        copiedRoot.events.join('\n') === COPIED_ROOT_EVENTS.join('\n') &&
        copiedRoot.reveal === 'accepted' &&
        copiedRoot.copied &&
        copiedRoot.heldRoot === copiedRoot.root,
    },
    {
      line:
        `Case 4, the reveal window: after mining closed, a new claim was ${window.lateClaimRefused ? 'refused' : 'taken'}. ` +
        `A solution claimed before the close was revealed, ${window.revealedHolds ? 'held a place' : 'held no place'} ` +
        `and ${window.pushedOutGone ? 'pushed the worst one out' : 'pushed nothing out'}`,
      held: window.lateClaimRefused && window.revealedHolds && window.pushedOutGone,
    },
    {
      line:
        `The depositor's check rebuilt the ranking from ${verified.claims} claims and ${verified.reveals} reveals. ` +
        `The committee ${outcome.completed ? 'signed' : 'did not sign'} the epoch, and ${paidInFull} of ` +
        `${earned.length} addresses were paid what their places earned`,
      held: verified.claims >= verified.reveals && outcome.completed && outcome.committee.length === config.seats && paidInFull === earned.length,
    },
  ];
}
