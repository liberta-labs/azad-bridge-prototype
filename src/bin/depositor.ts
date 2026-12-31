// The depositor tool as its own process (SPEC.md section 5.5): one deposit, from the request
// to the mint, then it exits.
//
// The deposit mints the private token unless the settings choose the public one (SPEC.md
// section 8, settled):
//   AZAD_DEPOSIT_TOKEN      "private", the default: zBTC on Aztec, claimed into the account of
//                           zBTC's client; or "public": the public test token, minted to the
//                           depositor's own address on Ethereum.
//   AZAD_ZBTC_CLIENT        the command that runs zBTC's client (aztec/scripts/client.sh), which a
//                           private deposit needs, for example
//                           "wsl -e env ZBTC_NETWORK=testnet bash
//                           <the checkout, as WSL names it>/aztec/scripts/client.sh".
//                           It makes the deposit's secret, keeps it, and claims the unit with it.
//   AZAD_DEPOSIT_COIN       the coin to spend, as "txid:vout". Default: the smallest coin of the
//                           depositor's wallet that covers a deposit.
//   AZAD_DEPOSIT_FEE_SATS   the fee of the deposit transaction. Default 1000.
//   AZAD_DEPOSIT_RESUME     the queue ID of a request an earlier run of the tool queued, which that
//                           run logged as "request queued". The tool then makes no request: it
//                           carries that one through to its mint, sending its deposit only if
//                           Bitcoin does not have it. Default: unset, and the tool makes a new deposit.
// zBTC's client keeps a private deposit's secret under the claim ID the tool logs first. If the
// tool stops after the mint and before the claim, zBTC's client claims the unit with that ID and
// the index and key the tool logs as it starts claiming: claim --id <ID> --index <n> --key <hash>.
// A run that carries an earlier request on claims nothing on Aztec. For a private request it logs the
// mint message's index and key with "deposit complete", and zBTC's client claims the unit the same way.
//
// Before it sends its coins the tool puts the blob of its batch's signatures in a folder, where a run
// that is started again finds it whatever the beacon nodes do: the folder its connection names
// (AZAD_BLOB_FOLDER), or else one of its own for the deployment, .state/<chain ID>-<portal>/depositor/blobs
// in the project. On a local chain, whose own node serves its blobs and whose runs are thrown away, it
// keeps a blob only in a folder its connection names.
// The settings every client shares are described in network.ts.
import { clientAztecSide } from '../aztecSide.ts';
import { CeremonyClient } from '../ceremonyClient.ts';
import { jsonLog, newZbtcId, reason, stopSignal, tokenSetting } from '../clients/common.ts';
import { DepositCancelledError, DepositorClient, DepositTakenError, ownBlobFolder, resumeSetting } from '../clients/depositorClient.ts';
import { Depositor } from '../depositor.ts';
import type { Evm } from '../evm.ts';
import { connectBitcoin, connectClient, depositorBitcoinKey, ROLES } from '../network.ts';
import { PortalClient } from '../portalClient.ts';

/** The command that runs zBTC's client, which a private deposit needs. */
function zbtcClientCommand(): string {
  const command = process.env.AZAD_ZBTC_CLIENT?.trim();
  if (!command) {
    throw new Error("A private deposit needs AZAD_ZBTC_CLIENT, the command that runs zBTC's client. AZAD_DEPOSIT_TOKEN=public deposits for the public token instead.");
  }
  return command;
}

const log = jsonLog('depositor');
try {
  const token = tokenSetting('AZAD_DEPOSIT_TOKEN', process.env.AZAD_DEPOSIT_TOKEN);
  const resumed = resumeSetting('AZAD_DEPOSIT_RESUME', process.env.AZAD_DEPOSIT_RESUME);
  const aztec = token === 'private' && resumed === undefined ? clientAztecSide(zbtcClientCommand()) : undefined;
  const net = await connectClient();
  // A batch's blob is kept in, and found in, the folder of the connection the tool's clients are given.
  const blobFolder = net.evm.blobFolder ?? ownBlobFolder(net.evm.chain.id, net.deployment.portal);
  const evm: Evm = blobFolder ? { ...net.evm, blobFolder } : net.evm;
  const client = new DepositorClient({
    ceremony: await CeremonyClient.attach(evm, net.deployment.ceremony),
    portal: await PortalClient.attach(evm, net.deployment.portal),
    bitcoin: await connectBitcoin(evm),
    network: net.bitcoinNetwork,
    depositor: new Depositor(depositorBitcoinKey(evm)),
    account: evm.account(ROLES.depositor),
    depositFeeSats: BigInt(process.env.AZAD_DEPOSIT_FEE_SATS ?? 1000),
    pollMs: net.pollMs,
    log,
  });
  const named = process.env.AZAD_DEPOSIT_COIN?.split(':');
  const coin = named?.length === 2 ? { txid: named[0]!, vout: Number(named[1]) } : undefined;
  const signal = stopSignal();
  log('started', { wallet: client.address, token, blobFolder: evm.blobFolder, ...(resumed !== undefined ? { resumed } : {}) });
  const result =
    resumed !== undefined
      ? await client.resume(resumed, signal)
      : aztec
        ? await client.depositPrivately({ aztec, claimId: newZbtcId('deposit'), coin, signal })
        : await client.deposit({ coin, signal });
  log('deposit complete', result);
} catch (err) {
  if (err instanceof DepositCancelledError) {
    log('deposit cancelled', { requestId: err.requestId, depositTxid: err.depositTxid, cancelTxid: err.cancelTxid });
  } else if (err instanceof DepositTakenError) {
    log('deposit taken', { requestId: err.requestId, depositTxid: err.depositTxid, reason: reason(err) });
  } else {
    log('deposit failed', { reason: reason(err) });
  }
  process.exitCode = 1;
}
