// One signer client as its own process (SPEC.md sections 5.4 and 7.1): a miner address that
// mines places and signs for the ones it holds.
//
//   AZAD_MINER             which of the run's miners this is, from 0. Default 0.
//   AZAD_KEY_FILE          where the miner's signing keys are kept through a restart, readable by
//                          its owner alone (src/keyStore.ts). Unset, they live in this process
//                          only, and a client that is restarted cannot sign for places it holds.
//   AZAD_HASHES_PER_TURN   puzzle hashes tried per turn of the loop that mines. Default 2000.
//   AZAD_SILENT            fault injection: places to take no part for, as "epoch:rank,epoch:rank".
//   AZAD_WORDLESS          fault injection: places to sign the batch for and give no word of the
//                          committee's for, in the same form.
//   AZAD_AWAY              fault injection: epochs whose draws not to check in for, as "6,7".
//   AZAD_MINE_EPOCHS       test hook: the only epochs to mine, as "4,5". Every epoch when unset.
//
// How its posts in blobs and its check-ins are paid for and timed, each with the client's own
// default when unset (`SignerClientOptions` in src/clients/signerClient.ts). A check-in is priced
// again while it waits as a post is, with the end of its window for its deadline:
//
//   AZAD_POST_TIP_CAP_WEI      the most one post, or one check-in, pays its block's builder in
//                              tips, in wei.
//   AZAD_EPOCH_TIP_BUDGET_WEI  the most the miner's posts of one epoch, and its check-ins while that
//                              epoch is signed, take in tips together, in wei.
//   AZAD_CAP_LEAD_SECONDS      how long before its deadline a post or a check-in offers its cap, in
//                              seconds.
//   AZAD_POST_WAIT_MS          how long after its deadline a post or a check-in is still waited
//                              for, in milliseconds.
//   AZAD_BLOCK_SECONDS         the chain's time between blocks, in seconds. With it, an epoch's first
//                              nonce post is sent just before its nonce phase opens, and a check-in's
//                              ladder ends with the last block before its window ends.
//   AZAD_EARLY_POST_GAS        the gas limit of a nonce post sent that early.
//   AZAD_SEED_WAIT_BLOCKS      how many blocks the mining seed is left to others to store.
//   AZAD_SETTLED_BLOCKS        how many blocks deep a cancelled credit must be before its keys go.
// The settings every client shares are described in network.ts.
import { loadCellProofs } from '../blobKzg.ts';
import { CeremonyClient, requireBeaconNode } from '../ceremonyClient.ts';
import { jsonLog, reason, stopSignal } from '../clients/common.ts';
import { SignerClient } from '../clients/signerClient.ts';
import { KeyStore } from '../keyStore.ts';
import { connectClient, ROLES } from '../network.ts';
import { RelayChannel } from '../relay.ts';

/** A whole number a setting holds, or undefined when it is unset. */
const whole = (name: string): bigint | undefined => {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return BigInt(value);
};

const miner = Number(process.env.AZAD_MINER ?? 0);
const log = jsonLog(`signer-${miner}`);
try {
  const net = await connectClient();
  // A signer reads the other members' posts from blobs before it signs in an on-chain round.
  requireBeaconNode(net.evm, process.env.AZAD_BEACON_URL);
  const account = net.evm.account(ROLES.firstMiner + miner);
  if (net.evm.fusaka) loadCellProofs();
  const ceremony = await CeremonyClient.attach(net.evm, net.deployment.ceremony);
  const keyFile = process.env.AZAD_KEY_FILE;
  const keys = keyFile
    ? KeyStore.open(keyFile, { chainId: net.evm.chain.id, selection: ceremony.selection.selection, miner: account.address }, (event, why) => log(event, { reason: why }))
    : KeyStore.inMemory();
  const postWaitMs = whole('AZAD_POST_WAIT_MS');
  const client = new SignerClient({
    ceremony,
    account,
    channel: new RelayChannel(net.relayUrl),
    network: net.bitcoinNetwork,
    hashesPerTurn: Number(process.env.AZAD_HASHES_PER_TURN ?? 2000),
    silent: new Set((process.env.AZAD_SILENT ?? '').split(',').filter((place) => place !== '')),
    wordless: new Set((process.env.AZAD_WORDLESS ?? '').split(',').filter((place) => place !== '')),
    away: new Set((process.env.AZAD_AWAY ?? '').split(',').filter((epoch) => epoch !== '').map((epoch) => BigInt(epoch))),
    ...(process.env.AZAD_MINE_EPOCHS ? { mineEpochs: new Set(process.env.AZAD_MINE_EPOCHS.split(',').map((epoch) => BigInt(epoch))) } : {}),
    keys,
    postTipCap: whole('AZAD_POST_TIP_CAP_WEI'),
    epochTipBudget: whole('AZAD_EPOCH_TIP_BUDGET_WEI'),
    capLeadSeconds: whole('AZAD_CAP_LEAD_SECONDS'),
    postWaitMs: postWaitMs === undefined ? undefined : Number(postWaitMs),
    blockSeconds: whole('AZAD_BLOCK_SECONDS'),
    earlyPostGas: whole('AZAD_EARLY_POST_GAS'),
    seedWaitBlocks: whole('AZAD_SEED_WAIT_BLOCKS'),
    settledBlocks: whole('AZAD_SETTLED_BLOCKS'),
    log,
  });
  log('started', { address: account.address, listsKept: keys.size, keyFile: keyFile !== undefined });
  await client.run(net.pollMs, stopSignal());
} catch (err) {
  // Reported through `reason`, which keeps a provider's URL, and any key in it, out of the log.
  log('signer failed', { reason: reason(err) });
  process.exitCode = 1;
}
