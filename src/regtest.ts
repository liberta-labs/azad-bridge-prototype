// Regtest helpers for the test harness: a funded wallet, mining, and funding coins.
import type { BitcoinRpc } from './rpc.ts';
import type { FundingInput } from './txset.ts';

export const HARNESS_WALLET = 'harness';

export type Regtest = { node: BitcoinRpc; wallet: BitcoinRpc; minerAddress: string };

/** Checks the node is on regtest, loads or creates the harness wallet, and makes sure it has coins. */
export async function prepareRegtest(node: BitcoinRpc): Promise<Regtest> {
  const info = await node.call<{ chain: string }>('getblockchaininfo');
  if (info.chain !== 'regtest') throw new Error(`Expected a regtest node, got ${info.chain}`);

  const loaded = await node.call<string[]>('listwallets');
  if (!loaded.includes(HARNESS_WALLET)) {
    try {
      await node.call('loadwallet', [HARNESS_WALLET]);
    } catch {
      await node.call('createwallet', [HARNESS_WALLET]);
    }
  }
  const wallet = node.wallet(HARNESS_WALLET);
  const minerAddress = await wallet.call<string>('getnewaddress', ['', 'bech32m']);
  const balance = await wallet.call<number>('getbalance');
  // 101 blocks so the first coinbase is mature.
  if (balance < 1) await node.call('generatetoaddress', [101, minerAddress]);
  return { node, wallet, minerAddress };
}

export async function mine(rt: Regtest, blocks = 1): Promise<void> {
  await rt.node.call('generatetoaddress', [blocks, rt.minerAddress]);
}

/** Sends `sats` to `address` from the harness wallet, mines it, and returns the coin. */
export async function fundAddress(rt: Regtest, address: string, sats: bigint): Promise<FundingInput> {
  const txid = await rt.wallet.call<string>('sendtoaddress', [address, satsToBtcString(sats)]);
  await mine(rt);
  const tx = await rt.node.call<{ vout: { n: number; value: number; scriptPubKey: { hex: string; address?: string } }[] }>(
    'getrawtransaction',
    [txid, true],
  );
  const out = tx.vout.find((o) => o.scriptPubKey.address === address);
  if (!out) throw new Error(`Funding transaction ${txid} has no output to ${address}`);
  if (BigInt(Math.round(out.value * 1e8)) !== sats) throw new Error('Funding output has an unexpected amount');
  return { txid, vout: out.n, amountSats: sats.toString(), script: out.scriptPubKey.hex };
}

export function satsToBtcString(sats: bigint): string {
  const whole = sats / 100_000_000n;
  const frac = (sats % 100_000_000n).toString().padStart(8, '0');
  return `${whole}.${frac}`;
}
