// The draws of a run that drives the chain itself (SPEC.md section 8, settled): every epoch's
// committee is drawn from the credit the rankings before it earned. The run stores each draw's
// seed from its seed block's header, checks its own accounts in for the picks that take the places,
// each with its credit's key for the draw, and moves the chain's clock past the check-ins before the
// epoch opens. Its key store holds every list its reveals registered (keyStore.ts). A run whose
// parties are processes leaves this to the signer and helper clients.
import type { HDAccount } from 'viem/accounts';
import { blockHeaderRlp } from './blockHeader.ts';
import { Status, type CeremonyClient } from './ceremonyClient.ts';
import { countedPicks, picksOf } from './draw.ts';
import { RankedSigner, type Fault } from './epochCeremony.ts';
import type { KeyStore } from './keyStore.ts';
import type { OwnCheckIn, SelectionClient } from './selection.ts';

/**
 * The check-ins that fill the places of the draw of `epoch`, whose seed is stored: those for the first
 * of its picks, as many as it has places or else `most`, that landed on a credit whose list `keys`
 * holds and that is not in `skip`. Each comes with the address that owns the credit.
 */
export async function fillingCheckIns(
  selection: SelectionClient,
  epoch: bigint,
  keys: KeyStore,
  skip: ReadonlySet<bigint> = new Set(),
  most?: number,
): Promise<(OwnCheckIn & { owner: string })[]> {
  const { seed, places } = await selection.drawInfo(epoch);
  const cancelled = new Set((await selection.cancellations()).map((c) => c.credit));
  const counted = countedPicks(picksOf(seed, epoch, await selection.drawRules()), cancelled);
  const entries = await selection.entriesOf(counted.map((c) => c.credit), false);
  return counted
    .flatMap(({ pick, credit }, i) => {
      const key = keys.shown(entries[i]!.keyRoot, epoch);
      return key && !skip.has(credit) ? [{ pick, credit, key, owner: entries[i]!.miner.toLowerCase() }] : [];
    })
    .slice(0, most ?? places);
}

/**
 * Stores the seed of the draw of `epoch`, the epoch being mined, once the chain is past its seed
 * block, and checks `owners` in for the picks that fill its places (`fillingCheckIns`), each owner for
 * all of its own in one call. Returns when the check-ins close, or 0 for an epoch with no draw.
 */
export async function checkInDraw(
  selection: SelectionClient,
  epoch: bigint,
  sender: HDAccount,
  owners: HDAccount[],
  keys: KeyStore,
  skip: ReadonlySet<bigint> = new Set(),
): Promise<bigint> {
  let info = await selection.drawInfo(epoch);
  if (info.seedBlock === 0n) return 0n;
  if (info.seededAt === 0n) {
    await selection.waitPast(info.seedBlock);
    await selection.fixDrawSeed(sender, await blockHeaderRlp(selection.evm, info.seedBlock));
    info = await selection.drawInfo(epoch);
  }
  const filling = await fillingCheckIns(selection, epoch, keys, skip);
  for (const owner of owners) {
    const own = filling.filter((c) => c.owner === owner.address.toLowerCase());
    if (own.length > 0) await selection.checkIn(owner, epoch, own);
  }
  return info.seededAt + (await selection.checkInWindow());
}

/**
 * The signers of an epoch's drawn places, best first, for a run whose accounts in `accounts` hold
 * them all: each with the account that mined its credit and the credit's key for the epoch, from
 * `keys`, and the faults `faultsOf` gives its rank.
 */
export async function drawnSigners(
  selection: SelectionClient,
  epoch: bigint,
  keys: KeyStore,
  accounts: HDAccount[],
  faultsOf: (rank: number) => Fault[] = () => [],
): Promise<RankedSigner[]> {
  return (await selection.drawn(epoch)).map((place, rank) => {
    const account = accounts.find((a) => a.address.toLowerCase() === place.miner.toLowerCase());
    if (!account || !keys.has(place.keyRoot)) throw new Error(`Nobody in this run holds rank ${rank} of epoch ${epoch}`);
    return new RankedSigner(rank, account, keys.signer(place.keyRoot, epoch), new Set(faultsOf(rank)));
  });
}

/**
 * Moves a local chain's clock to where the epoch being mined can open: past the end of its
 * reveals and of its draw's check-ins, which `checkInDraw` returned.
 */
export async function warpToOpening(selection: SelectionClient, epoch: bigint, checkInsCloseAt: bigint): Promise<void> {
  const revealsCloseAt = await selection.revealsCloseAt(epoch);
  await selection.warpTo(revealsCloseAt > checkInsCloseAt ? revealsCloseAt : checkInsCloseAt);
}

/**
 * The first epoch that takes deposits, the one after the first credit window, whose draw then has
 * a whole window of rankings of `ranked` places each to fill its `places` from. Throws when that is
 * too little credit.
 */
export function firstFullEpoch(window: number, ranked: number, places: number): bigint {
  if (window * ranked < places) throw new Error(`A window of ${window} rankings of ${ranked} places holds too little credit to fill ${places} places`);
  return BigInt(window) + 1n;
}

/** What a run that drives the chain itself does in each epoch of its first credit window. */
export type FirstWindowRun = {
  client: CeremonyClient;
  /** Sends the calls anyone may send: the draws' seeds and the openings. */
  watcher: HDAccount;
  /** The accounts that mine the rankings, which check in for every draw. */
  miners: HDAccount[];
  /** The lists of keys the rankings' reveals registered. */
  keys: KeyStore;
  /** Mines an epoch's ranking, and its operator list where it has one. */
  mine: (epoch: bigint) => Promise<void>;
  /** Signs the heartbeat of an epoch of the window that opened with a drawn committee. */
  sign: (epoch: bigint) => Promise<void>;
  log: (line: string) => void;
};

/**
 * Opens the epoch being mined once the clock is past its reveals and its draw's check-ins, which
 * close at `checkInsCloseAt`. Mining for the next epoch then runs, and that epoch's draw is checked in
 * for as soon as its ranking is full, while its seed block's header can still be proven. Returns when
 * the next draw's check-ins close.
 */
export async function openEpoch(run: FirstWindowRun, epoch: bigint, checkInsCloseAt: bigint): Promise<bigint> {
  const selection = run.client.selection;
  await warpToOpening(selection, epoch, checkInsCloseAt);
  await run.client.advance(run.watcher);
  await run.mine(epoch + 1n);
  return checkInDraw(selection, epoch + 1n, run.watcher, run.miners, run.keys);
}

/**
 * Runs the first credit window of a run that drives the chain itself, from the first epoch, which
 * its caller has started: none of its epochs takes deposits. Epoch 1 has no draw and fails as it
 * opens, and each epoch after it signs a heartbeat with its drawn committee. Returns the first
 * epoch after the window, mined and with its draw checked in for but not opened, and when its
 * check-ins close.
 */
export async function runFirstWindow(run: FirstWindowRun): Promise<{ first: bigint; checkInsCloseAt: bigint }> {
  const selection = run.client.selection;
  const window = BigInt(await selection.creditWindow());
  await run.mine(1n);
  let checkInsCloseAt = await checkInDraw(selection, 1n, run.watcher, run.miners, run.keys);
  for (let epoch = 1n; epoch <= window; epoch++) {
    checkInsCloseAt = await openEpoch(run, epoch, checkInsCloseAt);
    if ((await run.client.stateOf(epoch)).status === Status.Failed) {
      run.log(`Epoch ${epoch} has no draw yet, so no committee: it failed as it opened`);
      continue;
    }
    await run.sign(epoch);
    // The epoch's ceremony is over, so every list passes its key for it (rule 9).
    run.keys.pass(epoch);
    run.log(`Epoch ${epoch}, in the first credit window, signed a heartbeat with its drawn committee`);
  }
  return { first: window + 1n, checkInsCloseAt };
}
