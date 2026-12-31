// The helper as its own process (SPEC.md section 7.1): it sends the calls anyone may send.
//
//   AZAD_HELPER_SECOND_ACCOUNT    which of the run's accounts, by its index, sends the helper's calls
//                                 while the committee's word for a batch waits for a block in a call of
//                                 the helper's own account (`HelperClientOptions.secondAccount`). It must
//                                 be an account no other client sends from, and the helper refuses one
//                                 that `ROLES` in network.ts gives another client. It needs ETH of its
//                                 own. Unset, there is none, and a turn that sends the word waits for it.
//   AZAD_HELPER_SEED_WAIT_BLOCKS  how many blocks the seed of the epoch being mined is left to the miners
//                                 to store.
//   AZAD_FINAL_CALL_BYTES         the most bytes of call data the final signatures are sent in with the
//                                 committee's keys beside them. Above it the key is stored first.
//
// How a call with the committee's word is paid for and timed, each with the client's own default when
// unset, under the names the signer client's posts use (src/bin/signer.ts):
//
//   AZAD_POST_TIP_CAP_WEI      the most one such call pays its block's builder in tips, in wei.
//   AZAD_EPOCH_TIP_BUDGET_WEI  the most such calls of one epoch take in tips together, in wei.
//   AZAD_CAP_LEAD_SECONDS      how long before its deadline such a call offers its cap, in seconds.
//   AZAD_POST_WAIT_MS          how long after its deadline such a call is still waited for, in
//                              milliseconds.
//
// The settings every client shares are described in network.ts.
import { loadCellProofs } from '../blobKzg.ts';
import { CeremonyClient, requireBeaconNode } from '../ceremonyClient.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { HelperClient, otherClientsRole } from '../clients/helperClient.ts';
import { connectClient, ROLES } from '../network.ts';
import { RelayChannel } from '../relay.ts';

/** A whole number a setting holds, or undefined when it is unset. */
const whole = (name: string): bigint | undefined => {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return BigInt(value);
};

const log = jsonLog('helper');
try {
  const net = await connectClient();
  // The helper reads every on-chain round's posts, and the blob of every batch it checks, from blobs.
  requireBeaconNode(net.evm, process.env.AZAD_BEACON_URL);
  const account = net.evm.account(ROLES.helper);
  const second = whole('AZAD_HELPER_SECOND_ACCOUNT');
  if (second === BigInt(ROLES.helper)) throw new Error("AZAD_HELPER_SECOND_ACCOUNT must name another account than the helper's own");
  // Another client's calls from the account would wait behind the helper's, and the helper's behind theirs.
  const taken = second === undefined ? undefined : otherClientsRole(ROLES, Number(second));
  if (taken !== undefined) throw new Error(`AZAD_HELPER_SECOND_ACCOUNT names account ${second}, which ROLES.${taken} gives another client of the run`);
  const secondAccount = second === undefined ? undefined : net.evm.account(Number(second));
  if (net.evm.fusaka) loadCellProofs();
  const postWaitMs = whole('AZAD_POST_WAIT_MS');
  const finalCallBytes = whole('AZAD_FINAL_CALL_BYTES');
  const client = new HelperClient({
    ceremony: await CeremonyClient.attach(net.evm, net.deployment.ceremony),
    account,
    secondAccount,
    channel: new RelayChannel(net.relayUrl),
    network: net.bitcoinNetwork,
    pollMs: net.pollMs,
    log,
    postTipCap: whole('AZAD_POST_TIP_CAP_WEI'),
    epochTipBudget: whole('AZAD_EPOCH_TIP_BUDGET_WEI'),
    capLeadSeconds: whole('AZAD_CAP_LEAD_SECONDS'),
    postWaitMs: postWaitMs === undefined ? undefined : Number(postWaitMs),
    seedWaitBlocks: whole('AZAD_HELPER_SEED_WAIT_BLOCKS'),
    finalCallBytes: finalCallBytes === undefined ? undefined : Number(finalCallBytes),
  });
  log('started', { address: account.address, ...(secondAccount ? { secondAddress: secondAccount.address } : {}) });
  await runLoop(() => client.tick(), net.pollMs, stopSignal(), log);
} catch (err) {
  // Reported through `reason`, which keeps a provider's URL, and any key in it, out of the log.
  log('helper failed', { reason: reason(err) });
  process.exitCode = 1;
}
