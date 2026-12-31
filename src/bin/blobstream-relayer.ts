// STUB: the Blobstream relayer as its own process (src/clients/blobstreamRelayer.ts). It holds the
// one key the stub light client trusts for Celestia's data roots, and runs until it is stopped.
//
//   AZAD_CELESTIA_RPC      a Celestia node's JSON-RPC URL (src/celestiaLightNode.ts).
//   AZAD_CELESTIA_URL      STUB: the stand-in's URL (src/celestiaStandIn.ts), in place of a node.
//                          One of the two is required.
//   AZAD_BLOBSTREAM_FROM   the height the first range starts at. Default 1, the stand-in's first
//                          block. A node's ranges start no earlier than the first header it holds.
//   AZAD_BLOBSTREAM_EVERY  the least time between two ranges, in seconds. Default 0: a range at
//                          every look that finds new blocks.
// Its account is the run's Celestia relayer's (network.ts). The settings every client shares are
// described in network.ts.
import type { Address } from 'viem';
import { celestiaNodeFromEnv } from '../celestiaLightNode.ts';
import { BlobstreamRelayer } from '../clients/blobstreamRelayer.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { loadArtifact } from '../evm.ts';
import { connectClient, ROLES } from '../network.ts';
import { readStage2Contracts } from '../stage2Chain.ts';

const log = jsonLog('blobstream-relayer');
try {
  const celestia = celestiaNodeFromEnv();
  const from = process.env.AZAD_BLOBSTREAM_FROM || undefined;
  if (from !== undefined && !/^[1-9]\d*$/.test(from)) throw new Error('Set AZAD_BLOBSTREAM_FROM to a block height');
  const every = process.env.AZAD_BLOBSTREAM_EVERY || '0';
  if (!/^\d+$/.test(every)) throw new Error('Set AZAD_BLOBSTREAM_EVERY to a number of seconds');
  const net = await connectClient();
  const contracts = await readStage2Contracts(net.evm, net.deployment.portal);
  const account = net.evm.account(ROLES.celestiaRelayer);
  const trusted = (await net.evm.publicClient.readContract({ address: contracts.lightClient, abi: loadArtifact('StubBlobstream').abi, functionName: 'RELAYER' })) as Address;
  if (trusted.toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(`The light client takes ranges from ${trusted}, not from the run's Celestia relayer ${account.address}`);
  }
  const relayer = new BlobstreamRelayer({
    evm: net.evm,
    lightClient: contracts.lightClient,
    celestia,
    firstBlock: from === undefined ? undefined : BigInt(from),
    everyMs: Number(every) * 1000,
    account,
    log,
  });
  log('started', { address: account.address });
  await runLoop(() => relayer.tick(), net.pollMs, stopSignal(), log);
} catch (err) {
  // Reported through `reason`, which keeps a provider's URL, and any key in it, out of the log.
  log('blobstream relayer failed', { reason: reason(err) });
  process.exitCode = 1;
}
