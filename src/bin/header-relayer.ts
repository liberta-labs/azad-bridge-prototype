// STUB: the header relayer as its own process (SPEC.md section 5.6). It holds the one key the
// stub header source trusts for Bitcoin block headers.
// The settings every client shares are described in network.ts.
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { HeaderRelayer } from '../clients/headerRelayer.ts';
import { connectBitcoin, connectClient, ROLES } from '../network.ts';
import { PortalClient } from '../portalClient.ts';

const log = jsonLog('header-relayer');
try {
  const net = await connectClient();
  const account = net.evm.account(ROLES.headerRelayer);
  const relayer = new HeaderRelayer({
    portal: await PortalClient.attach(net.evm, net.deployment.portal),
    bitcoin: await connectBitcoin(net.evm),
    account,
    log,
  });
  log('started', { address: account.address });
  await runLoop(() => relayer.tick(), net.pollMs, stopSignal(), log);
} catch (err) {
  // Reported through `reason`, which keeps a provider's URL, and any key in it, out of the log.
  log('header relayer failed', { reason: reason(err) });
  process.exitCode = 1;
}
