// Stage 2, build order step 4, with every party as its own process (SPEC.md section 12). The
// relay, signer, helper, header relayer and depositor processes of stage 1's step 4 run
// src/step4.ts's plan against the stage 2 contracts, with one epoch more: a deposit signed
// off-chain, a deposit whose silent seat sends the ceremony to its on-chain round, a deposit whose
// committee signs and then gives no word for it, and an empty batch.
//
// The processes find the stage from the contracts. The signers and the helper work each
// request's messages out from the operators and circuits its epoch's opening drew for it. The first
// two epochs end on their committee's word for the batch's records, which the helper checks once
// more, and in the third the contract checks every signature itself. The depositor checks the
// signatures and its record, sends a deposit with the request's operators' tickets, and mints on the
// record. For the third deposit it has the portal work the record out first.
//
// Before the processes start, stand-in operators register, take their first bonds from the test
// token's stand-in mint, clear made-up circuits through the circuit check and post their epoch
// bonds (src/stage2Step4.ts). STUB: the circuits are made up, and the first bonds are minted backed
// by no bitcoin.
//
// STUB: no operator runs a client of its own here. While the processes run, this process mines the
// places of each epoch's operator list for the stand-in operators, so an opening has operators to
// draw from.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { CeremonyClient } from './ceremonyClient.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { connectAnvil } from './evm.ts';
import { operatorAccounts, ROLES } from './network.ts';
import { deployStage2, type Stage2Addresses, type Stage2Operator } from './stage2Contracts.ts';
import { mineOperatorPlacesEachEpoch, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';
import { runStep4Local, STEP4_PLAN, type Step4EpochPlan, type Step4Report } from './step4.ts';

/** Step 4's plan, with an epoch before the empty batch whose committee signs the batch and gives no word for it. */
export const STAGE2_STEP4_PLAN: Step4EpochPlan[] = [
  ...STEP4_PLAN.slice(0, -1),
  { title: 'a seat that keeps back its word: the contract checks every signature', deposit: true, wordlessRank: 1 },
  STEP4_PLAN.at(-1)!,
];

/** Stand-in operators. Each request draws three of them. */
export const STAGE2_PROCESS_OPERATORS = 4;

export type Stage2ProcessesReport = Step4Report & {
  addresses: Stage2Addresses;
  /** The block the contracts were deployed in. Event logs are read from here. */
  fromBlock: bigint;
};

/** Deploys the stage 2 contracts on the local chain, readies the operators, and runs step 4's plan with its processes. */
export async function runStage2Step4Processes(config: Config, log: (line: string) => void = () => {}): Promise<Stage2ProcessesReport> {
  const s = STAGE2_STEP4_SETTINGS;
  const evm = await connectAnvil(config.evm);
  const deployer = evm.account(ROLES.funder);
  // STUB: stand-in operators whose Bitcoin keys come from public labels.
  const operators: Stage2Operator[] = operatorAccounts(evm, STAGE2_PROCESS_OPERATORS).map((account, i) => {
    const key = pubSchnorr(stubOperatorSecret(i));
    return { account, key, script: p2tr(key, undefined, config.network).script };
  });
  const addresses = await deployStage2(evm, deployer, config, s, evm.account(ROLES.headerRelayer).address);
  log(`Stage 2 deployed: transaction set ${addresses.challengeSet}, circuit check ${addresses.circuitCheck}`);
  await stockOperators(evm, addresses, operators, s, deployer, evm.account(ROLES.headerRelayer), log);
  const deployment = { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: addresses.ceremony, portal: addresses.portal };
  const selection = (await CeremonyClient.attach(evm, addresses.ceremony)).selection;
  const operatorMining = mineOperatorPlacesEachEpoch(selection, addresses.challengeSet, operators.map((o) => o.account), log);
  try {
    return { ...(await runStep4Local(config, log, deployment, STAGE2_STEP4_PLAN)), addresses, fromBlock: evm.fromBlock };
  } finally {
    await operatorMining.stop();
  }
}
