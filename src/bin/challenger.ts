// A stage 2 challenger as its own process (SPEC.md section 12, "Stage 2 build order", step 6). It
// runs until it is stopped.
//
//   AZAD_STATE_DIR           the folder its downloaded copies and the revealed proofs go to, and
//                            where it keeps its scan of Bitcoin's blocks. Required.
//   AZAD_CELESTIA_RPC        a Celestia node's JSON-RPC URL (src/celestiaLightNode.ts). The program
//                            CELESTIA_STAND_IN names makes its place proofs.
//   AZAD_CELESTIA_URL        STUB: the stand-in's URL (src/celestiaStandIn.ts), in place of a node.
//                            One of the two is required.
//   AZAD_CHALLENGER_PLAN     the plan file it reads at each look (src/challenger.ts).
//   AZAD_FEE_RATE            the fee rate of its cancels and timeouts, and of the first challenge of
//                            a claim while more than CAP_BLOCKS_LEFT (src/challenger.ts) blocks of its
//                            first wait are left, in sat/vB. Default 2.
//   AZAD_CHALLENGE_FEE_RATE_CAP
//                            the highest fee rate a challenge pays, in sat/vB. Each challenge of a
//                            claim after the first pays twice the rate of the one before, up to this,
//                            and one that waits through a block unmined is replaced so on its own
//                            coin. With CAP_BLOCKS_LEFT blocks of the claim's first wait left, or
//                            fewer, a challenge pays this. Default 100.
//   AZAD_SCAN_BACK_BLOCKS    how many blocks under Bitcoin's tip its scan for claims starts when the
//                            folder keeps none. A deposit in a block under that start it finds by its
//                            coin instead, once, by working out every request that can still mint.
//                            Default 1008.
//   AZAD_SCAN_REORG_BLOCKS   how many of the latest blocks scanned keep their hash, which is how deep
//                            a reorganization the scan notices. At least 1. Default 144.
//   AZAD_MINT_LEAD_SECONDS   how long before a request's deadline it mints a deposit nobody has
//                            minted. Default 86400.
//   AZAD_MINTS_PER_LOOK      how many deposits it mints in one look at most. Default 3.
//   CIRCUIT_PROGRAM          the circuit program (src/circuitProgram.ts). Required.
// Its Ethereum account and its Bitcoin key are the run's challenger's (network.ts). The settings
// every client shares are described in network.ts.
//
// The blob of each batch's signatures it keeps in a folder: the one its connection names
// (AZAD_BLOB_FOLDER), or else `blobs` in AZAD_STATE_DIR. Until a deposit mints, the signature that
// challenges a claim on it can be in that blob alone, and off a local chain only a beacon node serves
// it, so a challenger there refuses to start without AZAD_BEACON_URL.
import { join } from 'node:path';
import { celestiaNodeFromEnv } from '../celestiaLightNode.ts';
import { CeremonyClient, requireBeaconNode } from '../ceremonyClient.ts';
import { Challenger } from '../challenger.ts';
import { circuitProgram } from '../circuitProgram.ts';
import { DEFAULT_FEE_RATE } from '../claims.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import type { Evm } from '../evm.ts';
import { judgeOf, judgeTools } from '../judge.ts';
import { challengerBitcoinKey, connectBitcoin, connectClient, ROLES } from '../network.ts';
import { readStage2Contracts } from '../stage2Chain.ts';

const log = jsonLog('challenger');
try {
  const stateDir = required('AZAD_STATE_DIR');
  const net = await connectClient();
  // A claim on a deposit that has not minted is challenged with a signature from its batch's blob.
  requireBeaconNode(net.evm, process.env.AZAD_BEACON_URL);
  // The ceremony client keeps a batch's blob in the folder of the connection it is given.
  const evm: Evm = { ...net.evm, blobFolder: net.evm.blobFolder ?? join(stateDir, 'blobs') };
  const contracts = await readStage2Contracts(evm, net.deployment.portal);
  // The circuits are built for the statement the circuit check's judge names. The challenger
  // evaluates them on the proofs operators reveal, and reads no proof from a folder.
  const judge = await judgeOf(evm, contracts.circuitCheck);
  const tools = await judgeTools(circuitProgram(), judge, stateDir, join(stateDir, 'sp1-proofs'));
  const account = evm.account(ROLES.challenger);
  const mintLead = wholeNumber('AZAD_MINT_LEAD_SECONDS');
  const challenger = new Challenger({
    evm,
    ceremony: await CeremonyClient.attach(evm, net.deployment.ceremony),
    portal: contracts.portal,
    circuitCheck: contracts.circuitCheck,
    bitcoin: await connectBitcoin(evm),
    network: net.bitcoinNetwork,
    account,
    secret: challengerBitcoinKey(evm),
    feeRate: Number(process.env.AZAD_FEE_RATE ?? DEFAULT_FEE_RATE),
    tools,
    celestia: celestiaNodeFromEnv(join(stateDir, 'celestia')),
    folder: stateDir,
    planPath: process.env.AZAD_CHALLENGER_PLAN || undefined,
    scanBackBlocks: wholeNumber('AZAD_SCAN_BACK_BLOCKS'),
    scanReorgBlocks: wholeNumber('AZAD_SCAN_REORG_BLOCKS'),
    mintLeadSec: mintLead === undefined ? undefined : BigInt(mintLead),
    mintsPerLook: wholeNumber('AZAD_MINTS_PER_LOOK'),
    challengeFeeRateCap: wholeNumber('AZAD_CHALLENGE_FEE_RATE_CAP'),
    log,
  });
  log('started', { account: account.address, wallet: challenger.address, judge: judge.kind, blobFolder: evm.blobFolder });
  await runLoop(() => challenger.look(), net.pollMs, stopSignal(), log);
} catch (err) {
  log('challenger failed', { reason: reason(err) });
  process.exitCode = 1;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

/** A setting that is a whole number, or undefined where it is not set. */
function wholeNumber(name: string): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return Number(value);
}
