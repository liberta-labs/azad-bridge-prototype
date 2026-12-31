// An operator's bringing of zBTC's burns to the desk (SPEC.md section 8, settled).
//
// A burn's message to the desk is only a hash on Aztec, but zBTC's burn also posts what it names in a
// public log. The operator reads the logs through zBTC's client and brings the burns it means to serve:
// it takes each to the desk and reserves it in one call (`requestPrivateWithdrawalAndReserve`), so the
// operator that brings a burn is the one that serves it, and the gas of bringing is paid back by the
// withdrawal's fee. If the reservation fails, the desk records the request all the same. Burns the
// operator does not serve it leaves alone: anyone may bring those by the plain call, the user's own
// client among them. Before it sends anything it asks Aztec's outbox whether the burn's message was
// taken already, by another operator, by the user or by a cancel, so it never pays for a call the desk
// would refuse.
//
// The gate refuses a burn while what it has sent to Aztec and not taken back is short of a unit, which
// on a sound Aztec never happens (SPEC.md section 8, settled). A burn it refuses is dropped and said
// once, and never brought again in a loop: what is refused stays refused for the bringer.
//
// Which burns it serves, and with which deposit, comes from its plan, as every withdrawal it serves
// does (src/stage2OperatorClient.ts).
import type { Hex } from 'viem';
import { BurnRefused, type AztecSide, type LoggedBurn, type OutboxProof } from './aztecSide.ts';
import { reason, type ClientLog } from './clients/common.ts';

/**
 * How often the logs are read, at most. Each read runs zBTC's client, and a burn waits far longer than
 * this for its epoch to be proven.
 */
export const BURN_LOOK_MS = 60_000;

/**
 * A burn an operator's plan has it bring, named by its refund hash. With `deposit`, a minted deposit the
 * operator serves, as Bitcoin Core shows its ID, it reserves the burn with that deposit in the same call;
 * without, it only brings it.
 */
export type BurnPlan = { refundHash: Hex; deposit?: string };

export type BurnBringerOptions = {
  aztec: Pick<AztecSide, 'burnLogs'>;
  /** The burns the operator brings, read again at each look. */
  plan(): BurnPlan[];
  /** Whether Aztec's outbox has given up the message at this place already. */
  taken(proof: OutboxProof): Promise<boolean>;
  /**
   * Sends the burn to the desk as a private withdrawal request, and reserves it with `deposit` in the same call when one is
   * named. Throws `BurnRefused`, having sent nothing, when the gate would refuse the burn.
   */
  bring(burn: LoggedBurn, proof: OutboxProof, deposit: string | undefined): Promise<void>;
  /** How often the logs are read, at most. Default `BURN_LOOK_MS`. */
  lookMs?: number;
  now?: () => number;
  log: ClientLog;
};

export class BurnBringer {
  readonly #o: BurnBringerOptions;
  /** The burns whose message the outbox has given up, or that the gate refused, by refund hash: there is nothing more to do for them. */
  readonly #done = new Set<string>();
  /** What was last said of each burn still waiting, so a wait is said once. */
  readonly #said = new Map<string, string>();
  /** The first Aztec block holding a burn not done, where the next read starts. */
  #from?: number;
  #lastLook?: number;

  constructor(options: BurnBringerOptions) {
    this.#o = options;
  }

  /**
   * Reads the logs, unless the plan names no burn or it read them less than `lookMs` ago, and brings
   * every burn the plan names whose epoch is proven and whose message is still in the outbox. A burn it
   * fails to bring is tried again at the next read, unless the gate refused it. Returns how many it
   * brought.
   */
  async look(): Promise<number> {
    const { aztec, taken, bring, log } = this.#o;
    const planned = new Map(this.#o.plan().map((p) => [p.refundHash.toLowerCase(), p]));
    if (planned.size === 0) return 0;
    const now = (this.#o.now ?? Date.now)();
    if (this.#lastLook !== undefined && now - this.#lastLook < (this.#o.lookMs ?? BURN_LOOK_MS)) return 0;
    this.#lastLook = now;
    const burns = await aztec.burnLogs(this.#from);
    let from: number | undefined;
    // A burn not done keeps the next read at its block: a plan may name it later, or its epoch be proven.
    const keep = (burn: LoggedBurn, why?: string): void => {
      from = Math.min(from ?? burn.blockNumber, burn.blockNumber);
      const key = burn.refundHash.toLowerCase();
      if (why === undefined || this.#said.get(key) === why) return;
      this.#said.set(key, why);
      log('burn not brought', { txHash: burn.txHash, refundHash: burn.refundHash, reason: why });
    };
    let brought = 0;
    for (const burn of burns) {
      const key = burn.refundHash.toLowerCase();
      if (this.#done.has(key)) continue;
      const entry = planned.get(key);
      if (!burn.proof) {
        keep(burn, entry ? 'its epoch is not proven yet' : undefined);
        continue;
      }
      try {
        if (await taken(burn.proof)) {
          this.#done.add(key);
          continue;
        }
        if (!entry) {
          keep(burn);
          continue;
        }
        await bring(burn, burn.proof, entry.deposit);
        this.#done.add(key);
        brought++;
        log('burn brought', { txHash: burn.txHash, refundHash: burn.refundHash, feeSats: burn.fee, ...(entry.deposit ? { deposit: entry.deposit } : {}) });
      } catch (err) {
        if (err instanceof BurnRefused) {
          this.#done.add(key);
          log('burn refused', { txHash: burn.txHash, refundHash: burn.refundHash, onAztecSats: err.onAztecSats, unitSats: err.unitSats });
          continue;
        }
        keep(burn, reason(err));
      }
    }
    // With every burn read done, the next read starts past the last block it saw.
    this.#from = from ?? (burns.length > 0 ? Math.max(...burns.map((b) => b.blockNumber)) + 1 : this.#from);
    return brought;
  }
}
