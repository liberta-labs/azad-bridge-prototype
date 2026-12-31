// What a committee signs for an epoch's batch, for whichever bridge version the ceremony was built
// with: stage 1's stub transaction set, or stage 2's, where each request has operators and
// circuits of its own (SPEC.md section 12). The signer and the helper both take a batch's messages
// from here, and the records a stage 2 committee gives its word for, and the helper also takes what an
// accusation of one of the messages carries.
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { recordOf, type SignedRecord } from './batchRecords.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { batchedRequest, type BatchedRequest, type CeremonyClient, type CeremonyState } from './ceremonyClient.ts';
import { batchOf, messagesOf } from './ceremonyParts.ts';
import type { Committee } from './committee.ts';
import type { CeremonyEnv } from './epochCeremony.ts';
import { decodeRequest } from './requests.ts';
import { readBatch, readStage2, stage2Request, type OpenedBatch, type Stage2Request, type Stage2View } from './stage2Chain.ts';

export class BatchSource {
  #stage2: Promise<Stage2View> | undefined;
  /** Batches by their first request, and stage 2 requests by committee key and ID: each is read from the logs once. */
  readonly #batches = new Map<bigint, Promise<OpenedBatch>>();
  readonly #requests = new Map<string, Promise<Stage2Request>>();

  constructor(
    readonly ceremony: CeremonyClient,
    readonly network: BTC_NETWORK,
  ) {}

  /** The messages a committee signs for an epoch's batch, or the heartbeat when the batch is empty. */
  async messages(epoch: bigint, state: CeremonyState, committee: Committee): Promise<Uint8Array[]> {
    const protocol = await this.ceremony.protocol();
    if (protocol.stage === 1 || state.batchCount === 0) return messagesOf(protocol, this.network, epoch, await this.#queued(epoch, state), committee);
    return (await this.requests(epoch, state, committee)).flatMap((r) => r.set.messages);
  }

  /** The requests of a stage 2 epoch's batch, in order, with their transactions and what the contracts take to work them out. */
  async requests(epoch: bigint, state: CeremonyState, committee: Committee): Promise<(Stage2Request & { queued: BatchedRequest })[]> {
    const requests: (Stage2Request & { queued: BatchedRequest })[] = [];
    for (const queued of await this.#queued(epoch, state)) requests.push({ ...(await this.#stage2Request(state, committee, queued)), queued });
    return requests;
  }

  /**
   * Whether the committee of an epoch at `state` ends it by giving its word for the batch's records
   * (batchRecords.ts): only where there are deposits, and only in stage 2, whose portal mints on one.
   */
  async givesWord(state: CeremonyState): Promise<boolean> {
    return state.batchCount !== 0 && (await this.ceremony.protocol()).stage === 2;
  }

  /**
   * The records of a stage 2 epoch's batch, in order, from the batch's final signatures in message
   * order. They are right only where the signatures are, which the caller has checked.
   */
  async records(epoch: bigint, state: CeremonyState, committee: Committee, signatures: Uint8Array[]): Promise<SignedRecord[]> {
    const { signaturesPerRequest } = await this.ceremony.protocol();
    const requests = await this.requests(epoch, state, committee);
    if (signatures.length !== requests.length * signaturesPerRequest) throw new Error(`Epoch ${epoch}'s batch has ${requests.length * signaturesPerRequest} messages, and ${signatures.length} signatures came for it`);
    return requests.map((r, i) =>
      recordOf(decodeRequest(r.queued.data, r.queued.claim), r.set, r.operators, signatures.slice(i * signaturesPerRequest, (i + 1) * signaturesPerRequest)),
    );
  }

  async #queued(epoch: bigint, state: CeremonyState): Promise<BatchedRequest[]> {
    const batch = batchOf(state, await this.ceremony.requests());
    if (batch.length !== state.batchCount) throw new Error(`The event log does not hold every request of epoch ${epoch}'s batch yet`);
    return batch;
  }

  /**
   * What an accusation of message `index` of the batch carries besides its request
   * (ITransactionSet.message): nothing in stage 1, and in stage 2 the request's assignment, its
   * circuits' entries and the products its outputs' keys need.
   */
  async accusationContext(state: CeremonyState, committee: Committee, index: number): Promise<Uint8Array> {
    const protocol = await this.ceremony.protocol();
    if (protocol.stage === 1 || state.batchCount === 0) return new Uint8Array(0);
    const id = BigInt(state.batchStart + Math.floor(index / protocol.signaturesPerRequest));
    const queued = batchedRequest(await this.ceremony.requests(), id);
    if (!queued) throw new Error(`Request ${id} is not in the event log yet`);
    const built = await this.#stage2Request(state, committee, queued);
    return hexToBytes(built.context.slice(2));
  }

  #stage2Request(state: CeremonyState, committee: Committee, queued: BatchedRequest): Promise<Stage2Request> {
    const key = `${bytesToHex(committee.outputKey)}/${queued.id}`;
    let built = this.#requests.get(key);
    if (!built) {
      built = (async (): Promise<Stage2Request> => {
        const view = await this.#view();
        const batch = await this.#batch(BigInt(state.batchStart));
        return stage2Request(this.ceremony.evm, view.addresses, view.roster, committee, decodeRequest(queued.data, queued.claim), queued.id, batch, view.params);
      })();
      this.#requests.set(key, built);
      // A log that is behind fails the read, and a later turn reads again.
      built.catch(() => this.#requests.delete(key));
    }
    return built;
  }

  #batch(first: bigint): Promise<OpenedBatch> {
    let batch = this.#batches.get(first);
    if (!batch) {
      batch = (async (): Promise<OpenedBatch> => readBatch(this.ceremony.evm, (await this.#view()).addresses.challengeSet, first))();
      this.#batches.set(first, batch);
      batch.catch(() => this.#batches.delete(first));
    }
    return batch;
  }

  /** The stage 2 contracts as the chain shows them. Read once, and again after a read that failed. */
  #view(): Promise<Stage2View> {
    this.#stage2 ??= readStage2(this.ceremony.evm, this.ceremony.transactions, this.network);
    this.#stage2.catch(() => (this.#stage2 = undefined));
    return this.#stage2;
  }
}

/** What a stage 2 epoch's ceremony takes of its batch when one process runs every signer of it (epochCeremony.ts). */
export function stage2Batch(batches: BatchSource): Required<Pick<CeremonyEnv, 'batchMessages' | 'batchRecords' | 'accusationContext'>> {
  return {
    batchMessages: (epoch, state, committee) => batches.messages(epoch, state, committee),
    batchRecords: (epoch, state, committee, signatures) => batches.records(epoch, state, committee, signatures),
    accusationContext: (state, committee, index) => batches.accusationContext(state, committee, index),
  };
}
