// Client for the portal, and for the stub header source it reads Bitcoin through. In stage 1 the
// portal is the stub of SPEC.md section 5.6: the test token goes to an address the request names
// in public, and the operators are a fixed list. In stage 2 it is `ChallengePortal` (section
// 12), which mints the same way for a public request, sends a private request's unit to zBTC on
// Aztec through its gate, and leaves withdrawals to `WithdrawalDesk`, where this client's
// withdrawal calls go. The header source is a STUB in both: one trusted key vouches for block
// headers.
import { createWalletClient, http, parseEventLogs, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { BurnRefused, type OutboxProof } from './aztecSide.ts';
import type { SignedRecord } from './batchRecords.ts';
import type { Inclusion } from './bitcoinProof.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { hasFunction, loadArtifact, sendCall, type Evm } from './evm.ts';

/** A queued deposit request, the epoch whose committee signed for it, and that committee's signatures. */
export type SignedRequest = {
  id: bigint;
  epoch: bigint;
  depositor: Address;
  /** The request's claim value: the public token's recipient as a 32-byte word, or a private request's claim hash. */
  claim: Hex;
  data: Uint8Array;
  /**
   * The committee's final signature for each of the request's messages, in the order of those
   * messages, 128 bytes each: the message, r, s, and the y coordinate of R.
   */
  signatures: Uint8Array;
};

/** Where a stage 2 request stands at the portal, numbered as the contract numbers them. */
export const RequestState = { Open: 0, Minted: 1, Lapsed: 2, Refused: 3 } as const;

/** Where a withdrawal request stands, numbered as the contract numbers them. */
export const WithdrawalStatus = { None: 0, Open: 1, Paid: 2, Cancelled: 3 } as const;

export type Withdrawal = {
  id: bigint;
  /** The address that locked the tokens, which gets them back on a cancel. Zero for a private request, whose unit was burned on Aztec. */
  owner: Address;
  /** What the operator keeps, in satoshis. It pays the user one deposit unit less this. */
  feeSats: bigint;
  status: number;
  /**
   * The stub portal: the last moment, in seconds of the EVM chain's clock, the current reservation
   * holds. Zero before any, and always zero from the desk, whose reservations run in Bitcoin blocks.
   */
  reservedUntil: bigint;
  /**
   * The desk: the Bitcoin height a reservation that holds now must be paid by, before its grace.
   * Zero while none holds, and always zero from the stub portal.
   */
  dueHeight: bigint;
  /** The operator holding or last holding a reservation. Meaningless while neither of the two above is set. */
  reservedBy: number;
  /** The stub portal: whether the operator that paid it has claimed a deposit for it. Always false from the desk, whose claims the portal keeps. */
  claimed: boolean;
  /** The operators that let a reservation of it run out, as a bitmap. */
  blocked: bigint;
  /** The Bitcoin output script the user is paid to. */
  script: Uint8Array;
};

/**
 * A deposit the portal minted for, and what it minted, in satoshis: of the public test token, or
 * of zBTC on Aztec for a private request, whose recipient is the zero address.
 */
export type Mint = { requestId: bigint; depositTxid: Uint8Array; recipient: Address; amount: bigint };

/** A mint message the gate sent Aztec: its hash, and its place in Aztec's L1-to-L2 message tree. */
export type MintMessage = { key: Hex; index: bigint };

/** A refund the desk sent back to Aztec for a private withdrawal: its amount, in satoshis, and the gate's message for it. */
export type RefundMessage = MintMessage & { amount: bigint };

/** The operator that claimed a deposit, and the withdrawal it paid. */
export type DepositClaim = { claimed: boolean; operator: number; withdrawalId: bigint };

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

export class PortalClient {
  readonly #abi: Abi;
  readonly #headersAbi = loadArtifact('StubHeaderSource').abi;
  readonly #tokenAbi = loadArtifact('StubBridgedToken').abi;
  readonly #gateAbi = loadArtifact('AztecGate').abi;
  readonly #deskAbi = loadArtifact('WithdrawalDesk').abi;

  private constructor(
    readonly evm: Evm,
    readonly address: Address,
    /** STUB: the header source the portal reads Bitcoin through. */
    readonly headers: Address,
    /** STUB: the public test token the portal mints, taBTC, which stands in for aBTC's own contract. */
    readonly token: Address,
    /**
     * 1 for the stub portal. 2 for `ChallengePortal`, which mints on a request's record and leaves
     * withdrawals to its desk.
     */
    readonly stage: 1 | 2,
    /** Stage 2's withdrawal desk, which the withdrawal calls below go to. Undefined for the stub portal, which keeps withdrawals itself. */
    readonly desk?: Address,
  ) {
    this.#abi = portalAbi(stage);
  }

  /**
   * Deploys the stub header source and the stub portal for a ceremony contract. The portal
   * deploys the test token itself.
   * @param operators STUB: the operators' addresses, one for each operator of the transaction set, in its order
   * @param reservationTimeSec How long a withdrawal reservation holds
   */
  static async deploy(
    evm: Evm,
    deployer: HDAccount,
    ceremony: Address,
    relayer: Address,
    minConfirmations: number,
    operators: Address[],
    reservationTimeSec: number,
  ): Promise<PortalClient> {
    const wallet = createWalletClient({ account: deployer, chain: evm.chain, transport: http(evm.url) });
    const deployOne = async (name: string, args: unknown[]): Promise<Address> => {
      const { abi, bytecode } = loadArtifact(name);
      const hash = await wallet.deployContract({ abi, bytecode, args });
      const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed`);
      return receipt.contractAddress;
    };
    const headers = await deployOne('StubHeaderSource', [relayer]);
    const portal = await deployOne('StubPortal', [ceremony, headers, BigInt(minConfirmations), operators, BigInt(reservationTimeSec)]);
    return PortalClient.attach(evm, portal);
  }

  /** Connects to a deployed portal of either stage and reads which header source, token and desk it uses. */
  static async attach(evm: Evm, portal: Address): Promise<PortalClient> {
    const stage = (await hasFunction(evm, portal, 'ChallengePortal', 'CHALLENGES')) ? 2 : 1;
    const abi = portalAbi(stage);
    const read = (functionName: string): Promise<unknown> => evm.publicClient.readContract({ address: portal, abi, functionName });
    const desk = stage === 2 ? ((await read('DESK')) as Address) : undefined;
    return new PortalClient(evm, portal, (await read('HEADERS')) as Address, (await read('TOKEN')) as Address, stage, desk);
  }

  // -------------------- the relayer --------------------

  /** STUB: the trusted relayer vouches for a Bitcoin block header, which makes its block the tip. */
  vouch(relayer: HDAccount, header: Uint8Array, height: number): Promise<Hex> {
    return this.#send(relayer, this.headers, this.#headersAbi, 'vouch', [hex(header), BigInt(height)]);
  }

  /** STUB: the one address the header source lets vouch for headers. */
  async relayer(): Promise<Address> {
    return (await this.#read(this.headers, this.#headersAbi, 'RELAYER', [])) as Address;
  }

  /** The height of the last block the relayer reported. */
  async tipHeight(): Promise<number> {
    return Number(await this.#read(this.headers, this.#headersAbi, 'tipHeight', []));
  }

  /** The hash of the block the header source holds at a height, in hashing order. Zeros when it holds none. */
  async hashAt(height: number): Promise<Hex> {
    return (await this.#read(this.headers, this.#headersAbi, 'hashAt', [BigInt(height)])) as Hex;
  }

  /** How many confirmations the header source counts for a block. Zero for a block that is not on its chain. */
  async confirmations(blockHash: Uint8Array): Promise<number> {
    return Number(await this.#read(this.headers, this.#headersAbi, 'confirmations', [hex(blockHash)]));
  }

  // -------------------- the mint --------------------

  /**
   * Stage 1: asks the portal to mint for a deposit that has confirmed. Anyone may send it, and the
   * token goes to the recipient the request names. The portal checks the committee's signature for
   * each of the request's messages itself.
   */
  mint(from: HDAccount, request: SignedRequest, inclusion: Inclusion): Promise<Hex> {
    if (this.stage === 2) throw new Error("A stage 2 portal mints on a request's record");
    return this.#send(from, this.address, this.#abi, 'mint', [depositArg(request), hex(request.signatures), inclusionArg(inclusion)]);
  }

  /**
   * Stage 2: asks the portal to mint for a deposit that has confirmed, on its request's record. Anyone
   * may send it, and the unit goes to the record's claim. The record is proven under the root the epoch
   * ended on, or is the one `check` found, and then no proof is needed. The signatures it names are
   * logged with the mint.
   */
  mintOnRecord(from: HDAccount, epoch: bigint, signed: SignedRecord, proof: Hex[], inclusion: Inclusion): Promise<Hex> {
    this.#requireStage2();
    return this.#send(from, this.address, this.#abi, 'mint', [signed.id, epoch, signed.record, hex(signed.signatures), proof, inclusionArg(inclusion)]);
  }

  /**
   * Stage 2: has the portal work a request's deposit out again in full and check every one of its
   * signatures, so the record it finds is the only one the request can mint on. Anyone may send it.
   * @param context What the request's messages follow from besides the request (ChallengeSet.Context)
   */
  check(from: HDAccount, request: SignedRequest, context: Uint8Array): Promise<Hex> {
    this.#requireStage2();
    return this.#send(from, this.address, this.#abi, 'check', [depositArg(request), hex(context), hex(request.signatures)]);
  }

  /**
   * Stage 2: shows the portal a signature in the blob of the request's epoch that does not hold, which
   * refuses the request for good. Anyone may send it.
   * @param index Which of the request's messages the signature is for
   * @param signature The r and s the blob has there
   * @param opening What shows that it has them there (blobOpening)
   */
  refuse(from: HDAccount, request: Omit<SignedRequest, 'signatures'>, context: Uint8Array, index: number, signature: Uint8Array, opening: Uint8Array): Promise<Hex> {
    this.#requireStage2();
    const [r, s] = [hex(signature.subarray(0, 32)), hex(signature.subarray(32, 64))];
    return this.#send(from, this.address, this.#abi, 'refuse', [depositArg(request), hex(context), BigInt(index), r, s, hex(opening)]);
  }

  /** Stage 2: the hash of the record `check` found for a request, as `recordLeaf` makes one, or zero before. */
  async checkedRecord(id: bigint): Promise<Hex> {
    this.#requireStage2();
    return (await this.#read(this.address, this.#abi, 'checkedRecord', [id])) as Hex;
  }

  /** Stage 2: where a request stands, as one of `RequestState`. */
  async requestState(id: bigint): Promise<number> {
    this.#requireStage2();
    return (await this.#read(this.address, this.#abi, 'requestState', [id])) as number;
  }

  /** Stage 2: the first moment, in the EVM chain's time, a request's deposit may mint. `epoch` is as for `mintDeadline`. */
  async mintOpens(id: bigint, epoch: bigint): Promise<bigint> {
    this.#requireStage2();
    return (await this.#read(this.address, this.#abi, 'opensAt', [id, epoch])) as bigint;
  }

  /** Stage 2: how long after an epoch that ended on its committee's word none of its deposits mints, in seconds. */
  async checkWindow(): Promise<bigint> {
    this.#requireStage2();
    return (await this.#read(this.address, this.#abi, 'CHECK_WINDOW', [])) as bigint;
  }

  /** Whether a deposit transaction, by its ID in hashing order, has minted. */
  async minted(depositTxid: Uint8Array): Promise<boolean> {
    if (this.stage === 1) return (await this.#read(this.address, this.#abi, 'minted', [hex(depositTxid)])) as boolean;
    // A stage 2 deposit's record is made by its mint and keeps a status other than None after.
    const record = (await this.#read(this.address, this.#abi, 'depositOf', [hex(depositTxid)])) as { status: number };
    return record.status !== 0;
  }

  /**
   * Stage 2: the last moment, in the EVM chain's time, a request's deposit may mint. `epoch` is
   * the epoch that completed with the request in its batch.
   */
  async mintDeadline(id: bigint, epoch: bigint): Promise<bigint> {
    this.#requireStage2();
    return (await this.#read(this.address, this.#abi, 'deadlineOf', [id, epoch])) as bigint;
  }

  /** Every deposit the portal has minted for, oldest first. */
  async mints(): Promise<Mint[]> {
    const logs = (await this.#events('Minted')) as { args: { id: bigint; depositTxid: Hex; recipient: Address; amount: bigint } }[];
    return logs.map((l) => ({ requestId: l.args.id, depositTxid: hexToBytes(l.args.depositTxid.slice(2)), recipient: l.args.recipient, amount: l.args.amount }));
  }

  /** The gate to zBTC on Aztec the portal sends a private request's mint through, or undefined for a portal with none. */
  async gate(): Promise<Address | undefined> {
    if (this.stage === 1) return undefined;
    const gate = (await this.#read(this.address, this.#abi, 'AZTEC', [])) as Address;
    return gate === zeroAddress ? undefined : gate;
  }

  /**
   * The mint message the gate sent Aztec for a private deposit under `claimHash`: its hash and its
   * place in Aztec's L1-to-L2 message tree, which the unit's claim on Aztec names. It is the one the
   * gate logged in the transaction that minted the deposit. Undefined until the deposit has minted,
   * and for a portal with no gate.
   */
  async mintMessage(depositTxid: Uint8Array, claimHash: Hex): Promise<MintMessage | undefined> {
    const gate = await this.gate();
    if (!gate) return undefined;
    const wanted = hex(depositTxid).toLowerCase();
    const minted = ((await this.#events('Minted')) as { transactionHash: Hex; args: { depositTxid: Hex } }[]).find(
      (l) => l.args.depositTxid.toLowerCase() === wanted,
    );
    if (!minted) return undefined;
    const sent = parseEventLogs({ abi: this.#gateAbi as Abi, logs: await this.evm.logs(gate), eventName: 'MintSent' }) as unknown as {
      transactionHash: Hex;
      args: { claimHash: Hex; key: Hex; index: bigint };
    }[];
    const message = sent.find(
      (l) => l.transactionHash.toLowerCase() === minted.transactionHash.toLowerCase() && l.args.claimHash.toLowerCase() === claimHash.toLowerCase(),
    );
    return message && { key: message.args.key, index: message.args.index };
  }

  async minConfirmations(): Promise<number> {
    return Number(await this.#read(this.address, this.#abi, 'MIN_CONFIRMATIONS', []));
  }

  // -------------------- withdrawals --------------------

  /**
   * Locks one deposit unit of the sender's tokens and asks for it to be paid to `script` on
   * Bitcoin, less `feeSats` for the operator. Returns the withdrawal's number.
   */
  async requestWithdrawal(from: HDAccount, script: Uint8Array, feeSats: bigint): Promise<bigint> {
    const at = this.#withdrawals();
    // The desk takes the unit with an allowance; the stub portal takes it without one.
    if (this.stage === 2) await this.#send(from, this.token, this.#tokenAbi, 'approve', [at.address, await this.depositUnit()]);
    const hash = await this.#send(from, at.address, at.abi, 'requestWithdrawal', [hex(script), feeSats]);
    return this.#numberIn(hash, at, 'WithdrawalRequested');
  }

  /** Gives the locked tokens back to their owner, which only the owner may ask while no reservation holds. */
  cancelWithdrawal(from: HDAccount, id: bigint): Promise<Hex> {
    const at = this.#withdrawals();
    return this.#send(from, at.address, at.abi, 'cancelWithdrawal', [id]);
  }

  /**
   * What the gate has sent to Aztec and not taken back, in satoshis (`AztecGate.onAztec`), or
   * undefined for a portal with no gate. The gate refuses a burn while this is short of a unit.
   */
  async sentToAztec(): Promise<bigint | undefined> {
    const gate = await this.gate();
    return gate && ((await this.#read(gate, this.#gateAbi, 'onAztec', [])) as bigint);
  }

  /**
   * Takes a burn of zBTC from Aztec's outbox to the desk as a private withdrawal request, and
   * returns the withdrawal's number. The request goes in the waiting list at the place `placeFor`
   * gives its fee, so the call fails if the list changes between the two. It throws `BurnRefused`,
   * and sends nothing, while the gate's total is short of a unit, since the gate would refuse it.
   * @param burn The burn's refund hash and Aztec's hash of its secret, as the burn named them
   * @param proof Where the burn's message sits in Aztec's outbox
   */
  async requestPrivateWithdrawal(from: HDAccount, script: Uint8Array, feeSats: bigint, burn: { refundHash: Hex; secretHash: Hex }, proof: OutboxProof): Promise<bigint> {
    if (this.stage === 1) throw new Error('The stub portal takes no private withdrawals');
    const [onAztec, unit] = [await this.sentToAztec(), await this.depositUnit()];
    if (onAztec !== undefined && onAztec < unit) throw new BurnRefused(onAztec, unit);
    const at = this.#withdrawals();
    const place = (await this.#read(at.address, at.abi, 'placeFor', [feeSats])) as bigint;
    const hash = await this.#send(from, at.address, at.abi, 'requestPrivateWithdrawal', [hex(script), feeSats, burn.refundHash, burn.secretHash, proof, place]);
    return this.#numberIn(hash, at, 'PrivateWithdrawalRequested');
  }

  /** The private withdrawal a burn became, found by the burn's refund hash. Undefined while nobody has brought the burn to the desk. */
  async privateWithdrawalOf(refundHash: Hex): Promise<bigint | undefined> {
    if (this.stage === 1) return undefined;
    const logs = (await this.#events('PrivateWithdrawalRequested', this.#withdrawals())) as { args: { id: bigint; refundHash: Hex } }[];
    return logs.find((l) => l.args.refundHash.toLowerCase() === refundHash.toLowerCase())?.args.id;
  }

  /**
   * What the desk sent back to Aztec for private withdrawal `id`, whose burn named `secretHash`:
   * each refund, with the gate's message for it, which its claim on Aztec names. The desk sends
   * one when the request is paid and has collected bonds, and one when it is cancelled.
   */
  async refunds(id: bigint, secretHash: Hex): Promise<RefundMessage[]> {
    const gate = await this.gate();
    if (!gate) return [];
    const sent = ((await this.#events('RefundSent', this.#withdrawals())) as { transactionHash: Hex; args: { id: bigint; amount: bigint } }[]).filter(
      (l) => l.args.id === id,
    );
    if (sent.length === 0) return [];
    const messages = parseEventLogs({ abi: this.#gateAbi as Abi, logs: await this.evm.logs(gate), eventName: 'RefundSent' }) as unknown as {
      transactionHash: Hex;
      args: { secretHash: Hex; amount: bigint; key: Hex; index: bigint };
    }[];
    return sent.map((s) => {
      const message = messages.find(
        (m) =>
          m.transactionHash.toLowerCase() === s.transactionHash.toLowerCase() &&
          m.args.secretHash.toLowerCase() === secretHash.toLowerCase() &&
          m.args.amount === s.args.amount,
      );
      if (!message) throw new Error(`The gate logged no message for withdrawal ${id}'s refund in ${s.transactionHash}`);
      return { amount: s.args.amount, key: message.args.key, index: message.args.index };
    });
  }

  /** Reserves an open withdrawal for the sending operator. */
  reserve(from: HDAccount, id: bigint): Promise<Hex> {
    return this.#send(from, this.address, this.#abi, 'reserve', [id]);
  }

  /**
   * Proves the sending operator has paid a withdrawal it holds the reservation of.
   * @param payment The Bitcoin payment, serialized without witnesses
   */
  provePayment(from: HDAccount, id: bigint, payment: Uint8Array, inclusion: Inclusion): Promise<Hex> {
    return this.#send(from, this.address, this.#abi, 'provePayment', [id, hex(payment), inclusionArg(inclusion)]);
  }

  /** Picks the deposit, by its ID in hashing order, the sending operator will claim for a withdrawal it paid. */
  claimDeposit(from: HDAccount, withdrawalId: bigint, depositTxid: Uint8Array): Promise<Hex> {
    return this.#send(from, this.address, this.#abi, 'claimDeposit', [withdrawalId, hex(depositTxid)]);
  }

  async withdrawal(id: bigint): Promise<Withdrawal> {
    const at = this.#withdrawals();
    if (this.stage === 2) {
      const w = (await this.#read(at.address, at.abi, 'withdrawal', [id])) as {
        owner: Address;
        fee: bigint;
        status: number;
        reserved: boolean;
        operator: number;
        deadlineHeight: bigint;
        blocked: bigint;
        script: Hex;
      };
      return {
        id,
        owner: w.owner,
        feeSats: w.fee,
        status: w.status,
        reservedUntil: 0n,
        dueHeight: w.reserved ? w.deadlineHeight : 0n,
        reservedBy: w.operator,
        claimed: false,
        blocked: w.blocked,
        script: hexToBytes(w.script.slice(2)),
      };
    }
    const w = (await this.#read(at.address, at.abi, 'withdrawal', [id])) as {
      owner: Address;
      fee: bigint;
      status: number;
      reservedUntil: bigint;
      reservedBy: number;
      claimed: boolean;
      blocked: bigint;
      script: Hex;
    };
    return {
      id,
      owner: w.owner,
      feeSats: w.fee,
      status: w.status,
      reservedUntil: w.reservedUntil,
      dueHeight: 0n,
      reservedBy: w.reservedBy,
      claimed: w.claimed,
      blocked: w.blocked,
      script: hexToBytes(w.script.slice(2)),
    };
  }

  /** The number of withdrawal requests ever made. Their numbers run from zero. */
  async withdrawalCount(): Promise<bigint> {
    const at = this.#withdrawals();
    return (await this.#read(at.address, at.abi, 'withdrawalCount', [])) as bigint;
  }

  /** The 32 bytes a payment of a withdrawal by one operator carries in its data output. */
  async withdrawalTag(id: bigint, operator: number): Promise<Uint8Array> {
    const at = this.#withdrawals();
    return hexToBytes(((await this.#read(at.address, at.abi, 'withdrawalTag', [id, BigInt(operator)])) as Hex).slice(2));
  }

  /** The operator and the Bitcoin payment, by its ID in hashing order, proven for each paid withdrawal, by withdrawal number. */
  async payments(): Promise<Map<bigint, { operator: number; paymentTxid: Uint8Array }>> {
    const logs = (await this.#events('WithdrawalPaid', this.#withdrawals())) as { args: { id: bigint; operator: number | bigint; paymentTxid: Hex } }[];
    return new Map(logs.map((l) => [l.args.id, { operator: Number(l.args.operator), paymentTxid: hexToBytes(l.args.paymentTxid.slice(2)) }]));
  }

  /** The operator that claimed a deposit, by its ID in hashing order, and the withdrawal it paid. */
  async claimOf(depositTxid: Uint8Array): Promise<DepositClaim> {
    const [claimed, operator, withdrawalId] = (await this.#read(this.address, this.#abi, 'claimOf', [hex(depositTxid)])) as [boolean, number, bigint];
    return { claimed, operator, withdrawalId };
  }

  /** How long a reservation holds, in seconds. */
  /** What one deposit mints and one withdrawal locks, in satoshis. */
  async depositUnit(): Promise<bigint> {
    return (await this.#read(this.address, this.#abi, 'DEPOSIT_UNIT', [])) as bigint;
  }

  async reservationTime(): Promise<bigint> {
    return (await this.#read(this.address, this.#abi, 'RESERVATION_TIME', [])) as bigint;
  }

  /** STUB: the operators' addresses, in the order of the transaction set's operators. */
  async operatorAddresses(): Promise<Address[]> {
    const count = Number(await this.#read(this.address, this.#abi, 'operatorCount', []));
    return Promise.all(Array.from({ length: count }, async (_, i) => (await this.#read(this.address, this.#abi, 'operatorAddress', [BigInt(i)])) as Address));
  }

  // -------------------- the test token --------------------

  /** A balance of the test token, in satoshis. */
  async balanceOf(owner: Address): Promise<bigint> {
    return (await this.#read(this.token, this.#tokenAbi, 'balanceOf', [owner])) as bigint;
  }

  async totalSupply(): Promise<bigint> {
    return (await this.#read(this.token, this.#tokenAbi, 'totalSupply', [])) as bigint;
  }

  // -------------------- internals --------------------

  #requireStage2(): void {
    if (this.stage === 1) throw new Error('The stub portal of stage 1 keeps no records of requests');
  }

  #read(address: Address, abi: ReturnType<typeof loadArtifact>['abi'], functionName: string, args: unknown[]): Promise<unknown> {
    return this.evm.publicClient.readContract({ address, abi, functionName, args });
  }

  #send(from: HDAccount, address: Address, abi: ReturnType<typeof loadArtifact>['abi'], functionName: string, args: unknown[]): Promise<Hex> {
    return sendCall(this.evm, from, { address, abi, functionName, args });
  }

  /** The events of one name a contract logged, by default the portal. */
  async #events(eventName: string, at: { address: Address; abi: Abi } = { address: this.address, abi: this.#abi }): Promise<unknown[]> {
    const logs = await this.evm.logs(at.address);
    return parseEventLogs({ abi: at.abi, logs, eventName }) as unknown[];
  }

  /** Where withdrawals are kept: the stub portal itself, or stage 2's desk. */
  #withdrawals(): { address: Address; abi: Abi } {
    if (this.stage === 1) return { address: this.address, abi: this.#abi };
    if (!this.desk) throw new Error('The portal names no withdrawal desk');
    return { address: this.desk, abi: this.#deskAbi };
  }

  /** The withdrawal number the event `eventName` of contract `at` reported in the transaction `hash`. */
  async #numberIn(hash: Hex, at: { address: Address; abi: Abi }, eventName: string): Promise<bigint> {
    const receipt = await this.evm.publicClient.getTransactionReceipt({ hash });
    const logs = receipt.logs.filter((l) => l.address.toLowerCase() === at.address.toLowerCase());
    const [requested] = parseEventLogs({ abi: at.abi, logs, eventName }) as unknown as { args: { id: bigint } }[];
    if (!requested) throw new Error('The withdrawal request reported no number');
    return requested.args.id;
  }
}

function portalAbi(stage: 1 | 2): Abi {
  return loadArtifact(stage === 1 ? 'StubPortal' : 'ChallengePortal').abi;
}

function depositArg(request: Omit<SignedRequest, 'signatures'>): { id: bigint; epoch: bigint; depositor: Address; claim: Hex; request: Hex } {
  return { id: request.id, epoch: request.epoch, depositor: request.depositor, claim: request.claim, request: hex(request.data) };
}

function inclusionArg(inclusion: Inclusion): { blockHash: Hex; index: bigint; proof: Hex[] } {
  return { blockHash: hex(inclusion.blockHash), index: BigInt(inclusion.index), proof: inclusion.proof.map(hex) };
}
