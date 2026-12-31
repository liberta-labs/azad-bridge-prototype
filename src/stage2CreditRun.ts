// Stage 2 with its committees drawn from credit and its operators drawn from operator credit, with
// every party as its own process (SPEC.md section 12, stage 2 build order steps 7j, 7k and 7l).
// It is 7j's run (src/creditRun.ts) on stage 2's contracts, for that run's first three epochs:
//
//   1. No draw yet: the epoch has no committee and fails as it opens.
//   2. The first window: the committee drawn from ranking 1's credit signs the heartbeat, and no
//      deposit is taken.
//   3. One deposit, signed off-chain by the committee drawn from rankings 1 and 2, for a request
//      whose operators the epoch's opening drew from operator credit. The depositor's tool checks
//      the signatures, sends the deposit on regtest with a ticket for each of those operators, and
//      mints.
//
// How many operators each request draws is the run's to set: three, as deployed, or five.
//
// Before the processes start, stand-in operators register, take their first bonds from the test
// token's stand-in mint, clear made-up circuits through the circuit check and post their epoch
// bonds (src/stage2Step4.ts). STUB: the circuits are made up, and the first bonds are minted backed
// by no bitcoin.
//
// STUB: no operator runs a client of its own here. While the processes run, this process mines
// the places of each epoch's operator list for the stand-in operators.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import type { Address } from 'viem';
import { CeremonyClient } from './ceremonyClient.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { CREDIT_RUN_PLAN, CREDIT_RUN_SELECTION, runCreditLocal, type CreditRunReport } from './creditRun.ts';
import { connectAnvil } from './evm.ts';
import { operatorAccounts, ROLES } from './network.ts';
import { deployStage2, type Stage2Addresses, type Stage2Operator, type Stage2Settings } from './stage2Contracts.ts';
import { mineOperatorPlacesEachEpoch, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';

/** Stand-in operators: five for a request, and two more the draws can pass over. */
export const STAGE2_CREDIT_OPERATORS = 7;

/** The first three epochs of 7j's plan: no draw, the first window's heartbeat, and one deposit. */
export const STAGE2_CREDIT_PLAN = CREDIT_RUN_PLAN.slice(0, 3);

export type Stage2CreditReport = CreditRunReport & {
  addresses: Stage2Addresses;
  operatorsPerRequest: number;
  /** The stand-in operators' accounts, by their number, which is their position in the transaction set. */
  operators: Address[];
};

/** The run's settings: step 4's, with `operatorsPerRequest` operators to a request. */
export function stage2CreditSettings(operatorsPerRequest: number): Stage2Settings {
  return { ...STAGE2_STEP4_SETTINGS, operatorsPerRequest };
}

/**
 * Deploys the stage 2 contracts with credit on the local chain, readies the stand-in operators,
 * and runs the plan with every party as its own process.
 */
export async function runStage2Credit(config: Config, log: (line: string) => void = () => {}, operatorsPerRequest = STAGE2_STEP4_SETTINGS.operatorsPerRequest): Promise<Stage2CreditReport> {
  const s = stage2CreditSettings(operatorsPerRequest);
  const runConfig: Config = { ...config, selection: CREDIT_RUN_SELECTION };
  const evm = await connectAnvil(config.evm);
  const deployer = evm.account(ROLES.funder);
  // STUB: stand-in operators whose Bitcoin keys come from public labels.
  const operators: Stage2Operator[] = operatorAccounts(evm, STAGE2_CREDIT_OPERATORS).map((account, i) => {
    const key = pubSchnorr(stubOperatorSecret(i));
    return { account, key, script: p2tr(key, undefined, config.network).script };
  });
  const addresses = await deployStage2(evm, deployer, runConfig, s, evm.account(ROLES.headerRelayer).address);
  log(`Stage 2 deployed with ${s.operatorsPerRequest} operators to a request and a credit window of ${runConfig.selection.creditWindow}: transaction set ${addresses.challengeSet}`);
  await stockOperators(evm, addresses, operators, s, deployer, evm.account(ROLES.headerRelayer), log);
  const deployment = { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: addresses.ceremony, portal: addresses.portal };
  const selection = (await CeremonyClient.attach(evm, addresses.ceremony)).selection;
  const operatorMining = mineOperatorPlacesEachEpoch(selection, addresses.challengeSet, operators.map((o) => o.account), log);
  try {
    const report = await runCreditLocal(runConfig, log, { deployed: deployment, plan: STAGE2_CREDIT_PLAN });
    return { ...report, addresses, operatorsPerRequest: s.operatorsPerRequest, operators: operators.map((o) => o.account.address) };
  } finally {
    await operatorMining.stop();
  }
}
