// A checker of operators' circuits as its own process (SPEC.md section 12, "Stage 2 build order",
// step 6). It runs until it is stopped.
//
//   AZAD_STATE_DIR         the folder it writes the key the circuits are built for to. Required.
//   AZAD_SP1_PROOFS        where the judge checks SP1's proofs, the folder it reads SP1's proofs of
//                          rebuilds from. A proof it lacks is logged as proof-needed, with the
//                          prover's job that makes it. Default: sp1-proofs in the state folder.
//   AZAD_CHECKER_IGNORE    operators, by Ethereum address, separated by commas, whose commits it
//                          leaves alone: a run sets it to stage a bad copy nobody catches.
//   CIRCUIT_PROGRAM        the circuit program (src/circuitProgram.ts). Required.
// Its Ethereum account is the run's checker's, and STUB: the key the stand-in mismatch judge
// trusts is the run's judge relayer's (network.ts). The settings every client shares are
// described in network.ts.
import { join } from 'node:path';
import { getAddress, type Address, type Hex } from 'viem';
import { hexToBytes } from '../bytes.ts';
import { Checker } from '../checker.ts';
import { circuitProgram } from '../circuitProgram.ts';
import { jsonLog, reason, runLoop, stopSignal } from '../clients/common.ts';
import { loadArtifact } from '../evm.ts';
import { judgeOf, judgeTools } from '../judge.ts';
import { connectClient, ROLES } from '../network.ts';
import { readStage2Contracts } from '../stage2Chain.ts';

const log = jsonLog('checker');
try {
  const stateDir = process.env.AZAD_STATE_DIR;
  if (!stateDir) throw new Error('Set AZAD_STATE_DIR');
  const proofs = process.env.AZAD_SP1_PROOFS || join(stateDir, 'sp1-proofs');
  const net = await connectClient();
  const { evm } = net;
  const contracts = await readStage2Contracts(evm, net.deployment.portal);
  const program = circuitProgram();
  // The circuits are built for the statement the circuit check's judge names.
  const judge = await judgeOf(evm, contracts.circuitCheck);
  const abi = loadArtifact('ChallengeSet').abi;
  const account = evm.account(ROLES.checker);
  const checker = new Checker({
    evm,
    circuitCheck: contracts.circuitCheck,
    account,
    judge,
    judgeRelayer: judge.kind === 'stand-in' ? evm.account(ROLES.judgeRelayer) : undefined,
    proofs,
    tools: await judgeTools(program, judge, stateDir, proofs),
    // The key an operator registered with the transaction set, which its copies' reveal scripts carry.
    operatorKey: async (operator: Address) => {
      const slot = (await evm.publicClient.readContract({ address: contracts.challengeSet, abi, functionName: 'operatorSlot', args: [operator] })) as bigint;
      if (slot === 0n) throw new Error(`${operator} has not registered`);
      const registered = (await evm.publicClient.readContract({ address: contracts.challengeSet, abi, functionName: 'operatorAt', args: [slot - 1n] })) as { key: Hex };
      return hexToBytes(registered.key.slice(2));
    },
    ignore: (process.env.AZAD_CHECKER_IGNORE ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a.length > 0)
      .map((a) => getAddress(a)),
    log,
  });
  log('started', { account: account.address, judge: judge.kind });
  await runLoop(() => checker.look(), net.pollMs, stopSignal(), log);
} catch (err) {
  log('checker failed', { reason: reason(err) });
  process.exitCode = 1;
}
