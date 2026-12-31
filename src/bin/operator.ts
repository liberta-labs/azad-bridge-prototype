// A STUB operator as its own process (SPEC.md section 5.6). It runs until it is stopped.
//
//   AZAD_OPERATOR          the operator's position in the deployment's operator list. Required.
//   AZAD_OPERATOR_FAULT    fault injection: offline-after-reserve or claim-without-paying.
//   AZAD_MIN_FEE_SATS      the lowest withdrawal fee, in satoshis, the operator takes. Default 0.
//   AZAD_FEE_RATE          the fee rate of its payments and packages, in sat/vB. Default 2.
//   AZAD_STATE_DIR         the folder it keeps the payments it has sent in. Without one, they
//                          are kept in memory only, and a restart could pay a withdrawal twice.
// The settings every client shares are described in network.ts.
import { join } from 'node:path';
import { CeremonyClient } from '../ceremonyClient.ts';
import { DEFAULT_FEE_RATE } from '../claims.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { OPERATOR_FAULTS, OperatorClient, type OperatorFault } from '../clients/operatorClient.ts';
import { connectBitcoin, connectClient, operatorBitcoinKey, ROLES } from '../network.ts';
import { PortalClient } from '../portalClient.ts';

const index = Number(process.env.AZAD_OPERATOR);
const log = jsonLog(`operator-${process.env.AZAD_OPERATOR ?? '?'}`);
try {
  if (!process.env.AZAD_OPERATOR || !Number.isInteger(index) || index < 0) throw new Error('Set AZAD_OPERATOR to the operator\'s position in the operator list');
  const fault = process.env.AZAD_OPERATOR_FAULT || undefined;
  if (fault !== undefined && !(OPERATOR_FAULTS as readonly string[]).includes(fault)) {
    throw new Error(`AZAD_OPERATOR_FAULT must be one of: ${OPERATOR_FAULTS.join(', ')}`);
  }
  const net = await connectClient();
  const account = net.evm.account(ROLES.firstOperator + index);
  const client = new OperatorClient({
    ceremony: await CeremonyClient.attach(net.evm, net.deployment.ceremony),
    portal: await PortalClient.attach(net.evm, net.deployment.portal),
    bitcoin: await connectBitcoin(net.evm),
    network: net.bitcoinNetwork,
    index,
    account,
    secret: operatorBitcoinKey(net.evm, index),
    minFeeSats: BigInt(process.env.AZAD_MIN_FEE_SATS ?? 0),
    feeRate: Number(process.env.AZAD_FEE_RATE ?? DEFAULT_FEE_RATE),
    statePath: process.env.AZAD_STATE_DIR ? join(process.env.AZAD_STATE_DIR, `operator-${index}.json`) : undefined,
    fault: fault as OperatorFault | undefined,
    log,
  });
  await client.check();
  log('started', { account: account.address, wallet: client.wallet.address, fault: fault ?? 'none' });
  await runLoop(() => client.tick(), net.pollMs, stopSignal(), log);
} catch (err) {
  log('operator failed', { reason: reason(err) });
  process.exitCode = 1;
}
