// STUB: the stub verifier, and the stub challenger, as its own process (SPEC.md section 5.6).
// It runs until it is stopped.
//
//   AZAD_CANCEL_FEE_RATE   the fee rate of a cancel and its child, in sat/vB. The cancel's own
//                          anchor pays it, so it must stay low. Default 1.
// The settings every client shares are described in network.ts.
import { CeremonyClient } from '../ceremonyClient.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { VerifierClient } from '../clients/verifierClient.ts';
import { connectBitcoin, connectClient, verifierBitcoinKey } from '../network.ts';
import { PortalClient } from '../portalClient.ts';

const log = jsonLog('verifier');
try {
  const net = await connectClient();
  const client = new VerifierClient({
    ceremony: await CeremonyClient.attach(net.evm, net.deployment.ceremony),
    portal: await PortalClient.attach(net.evm, net.deployment.portal),
    bitcoin: await connectBitcoin(net.evm),
    network: net.bitcoinNetwork,
    secret: verifierBitcoinKey(net.evm),
    feeRate: Number(process.env.AZAD_CANCEL_FEE_RATE ?? 1),
    log,
  });
  log('started', {});
  await runLoop(() => client.tick(), net.pollMs, stopSignal(), log);
} catch (err) {
  log('verifier failed', { reason: reason(err) });
  process.exitCode = 1;
}
