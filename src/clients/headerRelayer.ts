// STUB: the header relayer (SPEC.md section 5.6). It holds the one key the stub header
// source trusts, and vouches for each block its Bitcoin node reports. Nothing checks it: the
// portal believes whatever this key says a block's Merkle root is. A Bitcoin light client
// replaces it in stage 4.
import type { HDAccount } from 'viem/accounts';
import { blockHash } from '../bitcoinProof.ts';
import { bytesToHex, hexToBytes } from '../bytes.ts';
import type { PortalClient } from '../portalClient.ts';
import type { BitcoinRpc } from '../rpc.ts';
import type { ClientLog } from './common.ts';

export type HeaderRelayerOptions = {
  portal: PortalClient;
  bitcoin: BitcoinRpc;
  /** STUB: the relayer's account, which the header source was deployed with. */
  account: HDAccount;
  log: ClientLog;
};

/**
 * How far back the relayer compares its reports with the node, to notice a reorganization.
 * testnet4 lets a block whose time is 20 minutes past its parent's be mined at difficulty 1, so
 * rival miners of such blocks keep branches apart for many blocks before one gets ahead.
 */
const REORG_DEPTH = 48;
/** The most blocks vouched for in one turn when catching up. A relayer that was away longer starts again near the tip. */
const MAX_CATCH_UP = 24;

export class HeaderRelayer {
  readonly #options: HeaderRelayerOptions;
  /** The node's tip and the source's tip after the last turn that finished, so a turn with nothing new does nothing. */
  #seen: { tipHash: string; reported: number } | undefined;

  constructor(options: HeaderRelayerOptions) {
    this.#options = options;
  }

  async tick(): Promise<void> {
    const { portal, bitcoin, account, log } = this.#options;
    const tip = await bitcoin.call<number>('getblockcount');
    const tipHash = await bitcoin.call<string>('getblockhash', [tip]);
    const reported = await portal.tipHeight();
    if (this.#seen?.tipHash === tipHash && this.#seen.reported === reported) return;

    // Before its first report the relayer starts at the node's tip: no deposit of this run is older.
    let from = reported === 0 ? tip : reported + 1;
    const lowest = reported === 0 ? tip : Math.max(1, Math.min(reported, tip) - REORG_DEPTH + 1);
    // The turn reads the node's chain once, back from the tip along each block's parent, and both
    // compares and reports from that read. Its reports are then of one branch even when the node
    // switches branches while they are sent, one transaction after another.
    const chain = await this.#chain(tipHash, tip, Math.min(lowest, tip));
    // Reports the node's chain no longer agrees with are made again, from the lowest one up. The
    // header source keeps one hash per height and does not link a block to its parent, so the
    // whole branch down to the block both agree on is made again: a report left below a
    // matching tip would stay on the source and deny its block's confirmations. Every report in
    // the window is compared, from the lowest up, at every turn that sees a new tip on either side:
    // a relayer started again cannot know what an earlier one left, and a report of another branch
    // can sit below reports the node agrees with.
    if (reported > 0) {
      for (let height = lowest; height <= Math.min(reported, tip); height++) {
        if (await this.#differs(height, chain.get(height)!)) {
          from = height;
          if (height === lowest && lowest > 1) log('reorganization deeper than the window', { from, reported, tip });
          break;
        }
      }
    }
    // A node whose chain got shorter has a lower tip than the last report. Its tip is reported again.
    if (reported > tip && from > tip) from = tip;
    if (from <= tip) {
      if (from > reported && tip - from >= MAX_CATCH_UP) from = tip - MAX_CATCH_UP + 1;
      // Each report makes its block the tip, so they go in ascending order.
      for (let height = from; height <= tip; height++) {
        const header = chain.get(height)!;
        await portal.vouch(account, header, height);
        log('header vouched', { height, blockHash: bytesToHex(Uint8Array.from(blockHash(header)).reverse()) });
      }
    }
    this.#seen = { tipHash, reported: from <= tip ? tip : reported };
  }

  /**
   * The node's block headers from `low` up to the block `tipHash` at height `tip`, read back from
   * the tip along each block's parent, so that a branch switch while they are read cannot mix two
   * branches.
   */
  async #chain(tipHash: string, tip: number, low: number): Promise<Map<number, Uint8Array>> {
    const chain = new Map<number, Uint8Array>();
    let hash = tipHash;
    for (let height = tip; height >= low; height--) {
      const header = hexToBytes(await this.#options.bitcoin.call<string>('getblockheader', [hash, false]));
      chain.set(height, header);
      // The parent's hash follows the version, in hashing order; the node names a block by it reversed.
      hash = bytesToHex(Uint8Array.from(header.subarray(4, 36)).reverse());
    }
    return chain;
  }

  /** Whether the source holds a report at `height` that is not `header`, the node's block there. */
  async #differs(height: number, header: Uint8Array): Promise<boolean> {
    const ours = (await this.#options.portal.hashAt(height)).slice(2);
    if (/^0+$/.test(ours)) return false;
    return bytesToHex(blockHash(header)) !== ours;
  }
}
