// How much test ETH the `fund` commands of the testnet runs top each account up to, and what they say
// when the funder holds too little (src/bin/testnet.ts, src/bin/testnet-stage2.ts and
// src/bin/testnet-step7a.ts). Testnets only.
import { formatEther, parseEther, type Address } from 'viem';
import { sepolia } from 'viem/chains';

/**
 * The runs' targets are sized for Hoodi's fees. Sepolia's fees have been a small fraction of Hoodi's,
 * so a run there tops its accounts up to this fraction of each target and the funder keeps the same
 * fraction. If Sepolia's fees rise, "fund" tops the accounts up again, and AZAD_FUND_DIVISOR sets
 * another fraction.
 */
export const SEPOLIA_TARGET_DIVISOR = 20n;

/** The divisor AZAD_FUND_DIVISOR sets, or undefined where it is unset. Throws unless it is a whole number of 1 or more. */
function divisorSetting(env: NodeJS.ProcessEnv): bigint | undefined {
  const value = env.AZAD_FUND_DIVISOR?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value) || BigInt(value) < 1n) throw new Error(`AZAD_FUND_DIVISOR must be a whole number of 1 or more, not "${value}"`);
  return BigInt(value);
}

/** What the targets are divided by on chain `chainId`: AZAD_FUND_DIVISOR where it is set, SEPOLIA_TARGET_DIVISOR on Sepolia, and 1 elsewhere. */
export function fundDivisor(chainId: number, env: NodeJS.ProcessEnv = process.env): bigint {
  return divisorSetting(env) ?? (chainId === sepolia.id ? SEPOLIA_TARGET_DIVISOR : 1n);
}

/**
 * A target of `targetEth` in wei on chain `chainId`: divided by fundDivisor, and not below `leastEth`
 * where one is given. A divisor the tester sets is taken as it is, with no least amount.
 */
export function targetWei(targetEth: string, chainId: number, leastEth = '0', env: NodeJS.ProcessEnv = process.env): bigint {
  const target = parseEther(targetEth) / fundDivisor(chainId, env);
  const least = divisorSetting(env) === undefined ? parseEther(leastEth) : 0n;
  return target > least ? target : least;
}

/** An amount of wei in ETH, rounded up to four decimals. */
function ethRoundedUp(wei: bigint): string {
  const unit = parseEther('0.0001');
  return formatEther(((wei + unit - 1n) / unit) * unit);
}

/** What a funder that must send `total` and keep `keeps`, all in wei, tells the tester, or undefined where it holds enough. */
export function funderShort(funder: Address, chainName: string, held: bigint, total: bigint, keeps: bigint): string[] | undefined {
  const missing = total + keeps - held;
  if (missing <= 0n) return undefined;
  return [
    `The funder ${funder} holds ${formatEther(held)} ETH. The top-ups take ${formatEther(total)}, and it keeps ${formatEther(keeps)}.`,
    `Send about ${ethRoundedUp(missing)} ETH more to ${funder} on ${chainName}, and run this again.`,
  ];
}
