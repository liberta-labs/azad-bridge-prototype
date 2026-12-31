// TEST ONLY: zBTC's client for a dry run on a local chain, where Aztec's inbox and outbox are mocks
// beside the bridge (src/aztecSide.ts, mockAztecSide). It takes the commands of zBTC's client
// (aztec/client/zbtc-client.ts) that the user's tools call, and prints its result on the line that
// client prints it on, so the depositor and withdrawal commands run against the mocks as they run
// against Aztec. A claim needs nothing here, since the mock inbox delivers nowhere.
//
//   new-claim --id <name>
//   claim --id <name> --index <n> --key <hash>
//   burn --id <name> --script <hex> --fee <sats>
//   outbox-proof --id <name>
//   claim-refund --id <name> --amount <sats> --index <n> --key <hash>
//   burn-logs [--from <block>]    every burn the mock made, as operators read zBTC's public logs
//
//   AZAD_EVM_URL       the local chain, which must be Anvil
//   AZAD_MOCK_OUTBOX   the mock of Aztec's outbox
//   AZAD_MOCK_GATE     the bridge's gate to Aztec
//   AZAD_MOCK_STATE    the mock's state file, which the run that made the mocks shares
import type { Address, Hex } from 'viem';
import { mockAztecSide, RESULT_MARK } from '../aztecSide.ts';
import { ANVIL_CHAIN_ID, connectEvm } from '../evm.ts';
import { ROLES } from '../network.ts';

/** The setting `name`, which must be set. */
function setting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The value after `--name` among the command's arguments. */
function arg(args: string[], name: string): string {
  const at = args.indexOf(`--${name}`);
  const value = at >= 0 ? args[at + 1] : undefined;
  if (value === undefined) throw new Error(`--${name} is missing`);
  return value;
}

const print = (result: Record<string, unknown>): void => {
  console.log(`${RESULT_MARK}${JSON.stringify(result, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`);
};

const [command, ...args] = process.argv.slice(2);
try {
  const evm = await connectEvm({ url: setting('AZAD_EVM_URL'), fromBlock: 0n });
  if (evm.chain.id !== ANVIL_CHAIN_ID) throw new Error('The mock of zBTC runs on a local Anvil chain only');
  const aztec = mockAztecSide(evm, evm.account(ROLES.funder), setting('AZAD_MOCK_OUTBOX') as Address, setting('AZAD_MOCK_GATE') as Address, setting('AZAD_MOCK_STATE'));
  switch (command) {
    case 'new-claim':
      print({ claimHash: await aztec.newClaim(arg(args, 'id')) });
      break;
    case 'claim':
      await aztec.claim(arg(args, 'id'), BigInt(arg(args, 'index')), arg(args, 'key') as Hex);
      print({ balance: '0' });
      break;
    case 'burn':
      print(await aztec.burn(arg(args, 'id'), arg(args, 'script') as Hex, BigInt(arg(args, 'fee'))));
      break;
    case 'outbox-proof':
      print(await aztec.outboxProof(arg(args, 'id')));
      break;
    case 'claim-refund':
      await aztec.claimRefund(arg(args, 'id'), BigInt(arg(args, 'amount')), BigInt(arg(args, 'index')), arg(args, 'key') as Hex);
      print({ balance: '0' });
      break;
    case 'burn-logs':
      print({ burns: (await aztec.burnLogs()).map((b) => ({ ...b, proof: b.proof ?? null })), unmatched: 0 });
      break;
    default:
      throw new Error(`No command ${command}`);
  }
} catch (err) {
  print({ error: (err as Error).message.split('\n')[0] });
  process.exitCode = 1;
}
