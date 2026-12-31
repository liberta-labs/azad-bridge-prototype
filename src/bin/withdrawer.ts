// The user's withdrawal as its own process (SPEC.md section 5.6): one withdrawal, from the
// request until the user's Bitcoin node shows the payment, then it exits.
//
// It withdraws the private token unless the settings choose the public one (SPEC.md section 8,
// settled):
//   AZAD_WITHDRAWAL_TOKEN      "private", the default: one unit of zBTC, burned on Aztec from the
//                              account of zBTC's client; or "public": one unit of the public test
//                              token, locked from the depositor's account. A stage 1 deployment
//                              takes public withdrawals alone.
//   AZAD_ZBTC_CLIENT           the command that runs zBTC's client (aztec/scripts/client.sh), which a
//                              private withdrawal needs, for example
//                              "wsl -e env ZBTC_NETWORK=testnet bash
//                              <the checkout, as WSL names it>/aztec/scripts/client.sh".
//                              It burns the unit, finds the burn's message in Aztec's outbox, and
//                              claims what the desk sends back to Aztec for the request.
//   AZAD_BURN_ID               a private withdrawal to carry on: the name zBTC's client keeps its
//                              burn under, which the tool logs before it burns. With it the tool
//                              burns nothing new and takes the withdrawal up where it stopped.
//                              Default: a new burn.
//   AZAD_WITHDRAWAL_FEE_SATS   what the operator keeps, in satoshis. Default 2000. A burn carried
//                              on keeps the fee it was made with.
//   AZAD_BRING_AFTER_SECONDS   how long a private withdrawal waits for an operator to bring its burn
//                              to the desk, from when the burn's message can be taken from Aztec's
//                              outbox. After that the tool brings it itself, from the depositor's
//                              account, which then shows beside the withdrawal. "never" waits for an
//                              operator alone. Default 1800.
// The withdrawal is paid to the depositor's own Bitcoin wallet. A public withdrawal's request goes to
// Ethereum from the depositor's account, as does a private one's when the tool brings the burn
// itself. The settings every client shares are described in network.ts.
import { clientAztecSide } from '../aztecSide.ts';
import { bringAfterSetting, jsonLog, newZbtcId, reason, stopSignal, tokenSetting } from '../clients/common.ts';
import { WithdrawalCancelledError, WithdrawerClient } from '../clients/withdrawerClient.ts';
import { Depositor } from '../depositor.ts';
import { connectBitcoin, connectClient, depositorBitcoinKey, ROLES } from '../network.ts';
import { PortalClient } from '../portalClient.ts';

/** The command that runs zBTC's client, which a private withdrawal needs. */
function zbtcClientCommand(): string {
  const command = process.env.AZAD_ZBTC_CLIENT?.trim();
  if (!command) {
    throw new Error("A private withdrawal needs AZAD_ZBTC_CLIENT, the command that runs zBTC's client. AZAD_WITHDRAWAL_TOKEN=public withdraws the public token instead.");
  }
  return command;
}

const log = jsonLog('withdrawer');
try {
  const token = tokenSetting('AZAD_WITHDRAWAL_TOKEN', process.env.AZAD_WITHDRAWAL_TOKEN);
  const bringAfterMs = bringAfterSetting('AZAD_BRING_AFTER_SECONDS', process.env.AZAD_BRING_AFTER_SECONDS);
  const aztec = token === 'private' ? clientAztecSide(zbtcClientCommand()) : undefined;
  const net = await connectClient();
  const client = new WithdrawerClient({
    portal: await PortalClient.attach(net.evm, net.deployment.portal),
    bitcoin: await connectBitcoin(net.evm),
    account: net.evm.account(ROLES.depositor),
    pollMs: net.pollMs,
    log,
  });
  const script = new Depositor(depositorBitcoinKey(net.evm)).wallet(net.bitcoinNetwork).script;
  const feeSats = BigInt(process.env.AZAD_WITHDRAWAL_FEE_SATS ?? 2000);
  const signal = stopSignal();
  log('started', { token });
  const result = aztec
    ? await client.withdrawPrivately({
        aztec,
        burnId: process.env.AZAD_BURN_ID?.trim() || newZbtcId('withdrawal'),
        script,
        feeSats,
        ...(bringAfterMs === undefined ? {} : { bringAfterMs }),
        signal,
      })
    : await client.withdraw({ script, feeSats, signal });
  log('withdrawal complete', result);
} catch (err) {
  if (err instanceof WithdrawalCancelledError) {
    log('withdrawal cancelled', { withdrawalId: err.withdrawalId, refundedSats: err.refundedSats });
  } else {
    log('withdrawal failed', { reason: reason(err) });
  }
  process.exitCode = 1;
}
