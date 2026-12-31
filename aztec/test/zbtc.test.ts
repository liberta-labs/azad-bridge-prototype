// zBTC, the fee reserve and the fee credit on Aztec's local network, with the portal on its Anvil.
//
// Each case starts from the state the earlier ones left, in the order written: one deployment serves
// the whole file, because a deployment takes minutes on the local network.

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import {
  Contract,
  type ContractFunctionInteraction,
  type SendInteractionOptions,
} from '@aztec-labs/aztec.js/contracts';
import type { FeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { type Fq, Fr } from '@aztec-labs/aztec.js/fields';
import { ExecutionPayload, type TxHash, type TxReceipt } from '@aztec-labs/aztec.js/tx';
import { BaseWallet } from '@aztec-labs/wallet-sdk/base-wallet';
import { Schnorr } from '@aztec-labs/foundation/crypto/schnorr';
import { computeFeePayerBalanceLeafSlot } from '@aztec-labs/protocol-contracts/fee-juice';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import type { Gas, GasFees } from '@aztec-labs/stdlib/gas';
import { queryAllPrivateLogsByTags } from '@aztec-labs/stdlib/logs';
import { TxEffect } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import {
  type BurnRecord,
  type BurnTarget,
  burnFromRecord,
  burnLogFields,
  burnLogTag,
  burnRecordMetadata,
  findBurns,
} from '../client/burns.ts';
import {
  type BurnSecret,
  type Caps,
  NO_FROM,
  type Setup,
  TEST_SEED,
  UNIT,
  artifacts,
  bridgeFeeJuice,
  bringBurn,
  creditGas,
  feeJuiceOf,
  feeLimitOf,
  log,
  newBurnSecret,
  newClaimSecret,
  newUser,
  newUserWithKeys,
  paddedScript,
  reserveGas,
  segwitScript,
  sendMint,
  sendRefund,
  setUp,
} from './harness.ts';

/** Pays a transaction from the sender's credit in the fee credit contract. */
class CreditPayment implements FeePaymentMethod {
  private readonly credit: Contract;
  constructor(credit: Contract) {
    this.credit = credit;
  }
  getAsset(): Promise<AztecAddress> {
    throw new Error('A credit is Fee Juice');
  }
  getFeePayer(): Promise<AztecAddress> {
    return Promise.resolve(this.credit.address);
  }
  async getExecutionPayload(): Promise<ExecutionPayload> {
    const p = await this.credit.methods.pay_fee().request();
    return new ExecutionPayload(p.calls, p.authWitnesses, p.capsules, p.extraHashedArgs, this.credit.address);
  }
  getGasSettings() {
    return undefined;
  }
}

/**
 * The reserve's caps: gas limits of about twice what a claim or a burn uses, kept below the most the
 * network admits so that a limit over a cap reaches the reserve's own check, and fees per unit of gas
 * at four times the network's current minimum, which leaves room for the minimum to move during the
 * run. Priority fees get a small allowance.
 */
const capsFor = (minFees: GasFees, maxTxGas: Gas): Caps => ({
  daGas: Math.min(4_000, maxTxGas.daGas - 1),
  l2Gas: Math.min(1_100_000, maxTxGas.l2Gas - 1),
  feePerDaGas: 4n * minFees.feePerDaGas + 1n,
  feePerL2Gas: 4n * minFees.feePerL2Gas + 1n,
  priorityFeePerDaGas: 1n,
  priorityFeePerL2Gas: 1n,
});

let s: Setup;

/** The burn made in setup by a transaction whose public part then reverted, for the log's cases. */
let revertedBurn: { txHash: string; refundHash: string } | undefined;

async function balanceOf(owner: AztecAddress): Promise<bigint> {
  const { result } = await s.zbtc.methods.balance_of(owner).simulate({ from: owner });
  return BigInt(result);
}

async function creditOf(owner: AztecAddress): Promise<bigint> {
  const { result } = await s.credit.methods.credit_of(owner).simulate({ from: owner });
  return BigInt(result);
}

/** Claims a fresh deposit's unit for `recipient` through the reserve. */
async function claimThroughReserve(recipient: AztecAddress, measure = false) {
  const { secret, claimHash } = await newClaimSecret();
  const { index } = await sendMint(s, claimHash);
  const claim = s.reserve.methods.claim(recipient, secret, index);
  const options = {
    from: NO_FROM,
    additionalScopes: [recipient],
    sendMessagesAs: recipient,
    fee: { gasSettings: reserveGas(s) },
  } as const;
  if (measure) logGas('claim', (await claim.simulate({ ...options, includeMetadata: true })).gasUsed);
  return await claim.send(options);
}

/** Logs the gas a transaction used, which the reserve's gas caps must leave room for. */
function logGas(what: string, gasUsed: unknown) {
  log.info(`${what} gas used: ${JSON.stringify(gasUsed, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
}

/**
 * Sends a transaction whose public part reverts, and returns its receipt. The embedded wallet simulates
 * every transaction before it sends it and refuses one that reverts, so this sends through the wallet's
 * base class, which proves and submits without that step.
 */
async function sendExpectingRevert(interaction: ContractFunctionInteraction, options: SendInteractionOptions) {
  await (s.wallet as unknown as { pxe: { sync(): Promise<void> } }).pxe.sync();
  const payload = await interaction.request(options);
  return (await BaseWallet.prototype.sendTx.call(s.wallet, payload, {
    ...options,
    wait: { dontThrowOnRevert: true },
  })) as { receipt: TxReceipt };
}

/**
 * Burns one of `from`'s units through the reserve, with `from`'s authorization of the reserve, under the
 * burn secret given or a new one, which it returns with the transaction.
 */
async function burnThroughReserve(
  from: AztecAddress,
  script: `0x${string}`,
  fee: bigint,
  { measure = false, secret: given }: { measure?: boolean; secret?: BurnSecret } = {},
) {
  const { bytes, length } = paddedScript(script);
  const secret = given ?? (await newBurnSecret());
  const nonce = Fr.random();
  const action = s.zbtc.methods.burn(from, bytes, length, fee, secret.secret, secret.nonce, nonce);
  const witness = await s.wallet.createAuthWit(from, { caller: s.reserve.address, call: await action.getFunctionCall() });
  const burn = s.reserve.methods.burn(from, bytes, length, fee, secret.secret, secret.nonce, nonce);
  const options = {
    from: NO_FROM,
    authWitnesses: [witness],
    additionalScopes: [from],
    sendMessagesAs: from,
    fee: { gasSettings: reserveGas(s) },
  } as const;
  if (measure) logGas('burn', (await burn.simulate({ ...options, includeMetadata: true })).gasUsed);
  return { ...(await burn.send(options)), secret };
}

/** Claims a refund of `amount` for `recipient` through the reserve, with the burn's secret. */
async function claimRefundThroughReserve(recipient: AztecAddress, amount: bigint, secret: Fr, index: bigint) {
  return await s.reserve.methods.claim_refund(recipient, amount, secret, index).send({
    from: NO_FROM,
    additionalScopes: [recipient],
    sendMessagesAs: recipient,
    fee: { gasSettings: reserveGas(s) },
  });
}

before(async () => {
  s = await setUp(capsFor);
  const funding = await bridgeFeeJuice(s, s.reserve.address);
  await s.reserve.methods.fund(funding.claimAmount, funding.claimSecret, funding.messageLeafIndex).send({
    from: NO_FROM,
    fee: { gasSettings: reserveGas(s) },
  });
  log.info(`reserve funded: ${await feeJuiceOf(s, s.reserve.address)}`);
});

describe('a deposit claimed through the reserve', () => {
  it('gives the recipient one unit, paid from common Fee Juice', async () => {
    const alice = await newUser(s);
    const before = await feeJuiceOf(s, s.reserve.address);
    const { receipt } = await claimThroughReserve(alice, true);
    assert.equal(await balanceOf(alice), UNIT);
    assert.equal(await feeJuiceOf(s, alice), 0n);
    assert.equal(await feeJuiceOf(s, s.reserve.address), before - receipt.transactionFee!);
    log.info(`claim fee: ${receipt.transactionFee}`);
  });
});

describe('a transfer paid from a credit', () => {
  it('loads a credit from Fee Juice bridged to the credit contract, and spends it on a transfer', async () => {
    const alice = await newUser(s);
    const bob = await newUser(s);
    await claimThroughReserve(alice);

    const bridged = await bridgeFeeJuice(s, s.credit.address);
    const p = await s.credit.methods
      .load_credit(bridged.claimAmount, bridged.claimSecret, bridged.messageLeafIndex)
      .request();
    await s.wallet.sendTx(new ExecutionPayload(p.calls, p.authWitnesses, p.capsules, p.extraHashedArgs, s.credit.address), {
      from: alice,
      fee: { gasSettings: creditGas(s) },
    });
    const feeLimit = feeLimitOf(creditGas(s));
    assert.equal(await creditOf(alice), bridged.claimAmount - feeLimit);

    const reserveBefore = await feeJuiceOf(s, s.reserve.address);
    const creditBefore = await feeJuiceOf(s, s.credit.address);
    const transfer = s.zbtc.methods.transfer(bob, 1_000n);
    const paid = { from: alice, fee: { paymentMethod: new CreditPayment(s.credit), gasSettings: creditGas(s) } };
    logGas('transfer', (await transfer.simulate({ ...paid, includeMetadata: true })).gasUsed);
    const { receipt } = await transfer.send(paid);
    assert.equal(await balanceOf(bob), 1_000n);
    assert.equal(await balanceOf(alice), UNIT - 1_000n);
    assert.equal(await creditOf(alice), bridged.claimAmount - 2n * feeLimit);
    assert.equal(await feeJuiceOf(s, s.credit.address), creditBefore - receipt.transactionFee!);
    assert.equal(await feeJuiceOf(s, s.reserve.address), reserveBefore);
    log.info(`transfer fee: ${receipt.transactionFee}, charged to the credit: ${feeLimit}`);
  });

  it('keeps the two apart: a transfer never draws on the reserve, nor a claim on the credits', async () => {
    const carol = await newUser(s);
    await claimThroughReserve(carol);
    const reserveBefore = await feeJuiceOf(s, s.reserve.address);
    const creditBefore = await feeJuiceOf(s, s.credit.address);
    // Carol has no credit, so nothing pays for her transfer.
    await assert.rejects(
      s.zbtc.methods.transfer(carol, 1n).send({
        from: carol,
        fee: { paymentMethod: new CreditPayment(s.credit), gasSettings: creditGas(s) },
      }),
      /Balance too low/,
    );
    assert.equal(await feeJuiceOf(s, s.reserve.address), reserveBefore);
    assert.equal(await feeJuiceOf(s, s.credit.address), creditBefore);

    const { receipt } = await claimThroughReserve(carol);
    assert.equal(await feeJuiceOf(s, s.reserve.address), reserveBefore - receipt.transactionFee!);
    assert.equal(await feeJuiceOf(s, s.credit.address), creditBefore);
  });
});

describe('a burn through the reserve', () => {
  it('spends one unit, and someone other than the user brings its message to L1', async () => {
    const dave = await newUser(s);
    await claimThroughReserve(dave);
    const script = segwitScript();
    const { receipt, secret } = await burnThroughReserve(dave, script, 10_000n, { measure: true });
    assert.equal(await balanceOf(dave), 0n);
    log.info(`burn fee: ${receipt.transactionFee}`);

    // The portal took the message under the hashes worked out here, so zBTC made the same ones.
    const id = await bringBurn(s, receipt.txHash, script, 10_000n, secret);
    const burn = (await s.l1.publicClient.readContract({
      address: s.portal.address,
      abi: s.portal.abi,
      functionName: 'burnOf',
      args: [id],
    })) as { fee: bigint; script: `0x${string}`; refundHash: `0x${string}`; secretHash: `0x${string}` };
    assert.equal(burn.fee, 10_000n);
    assert.equal(burn.script, script);
    assert.equal(burn.refundHash, secret.refundHash);
    assert.equal(burn.secretHash, secret.secretHash);
  });

  it('checks the script and the fee in private, before anything is spent', async () => {
    const erin = await newUser(s);
    await claimThroughReserve(erin);
    const before = await feeJuiceOf(s, s.reserve.address);
    await assert.rejects(burnThroughReserve(erin, '0x6a00', 10_000n), /Not a standard output script/);
    await assert.rejects(burnThroughReserve(erin, segwitScript(), UNIT), /Fee too high/);
    assert.equal(await balanceOf(erin), UNIT);
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);
  });
});

describe('a refund claimed through the reserve', () => {
  it('gives the amount to whoever shows the secret, once, and nothing for the cancel key', async () => {
    const heidi = await newUser(s);
    const burn = await newBurnSecret();
    const amount = UNIT + 12_500n;
    const { index } = await sendRefund(s, burn.secretHash, amount);
    const before = await feeJuiceOf(s, s.reserve.address);

    // The cancel key, which a cancel makes public on L1, is not the secret.
    await assert.rejects(claimRefundThroughReserve(heidi, amount, Fr.fromString(burn.cancelKey), index));
    // A refund is claimed for the amount its message names.
    await assert.rejects(claimRefundThroughReserve(heidi, amount - 1n, burn.secret, index));
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);

    const { receipt } = await claimRefundThroughReserve(heidi, amount, burn.secret, index);
    assert.equal(await balanceOf(heidi), amount);
    log.info(`refund claim fee: ${receipt.transactionFee}`);
    await assert.rejects(claimRefundThroughReserve(heidi, amount, burn.secret, index));
  });

  it('is not a mint: a refund message does not claim as one, nor a mint as a refund', async () => {
    const ivan = await newUser(s);
    const burn = await newBurnSecret();
    const { index } = await sendRefund(s, burn.secretHash, UNIT);
    await assert.rejects(
      s.reserve.methods.claim(ivan, burn.secret, index).send({
        from: NO_FROM,
        additionalScopes: [ivan],
        sendMessagesAs: ivan,
        fee: { gasSettings: reserveGas(s) },
      }),
    );
    const { secret, claimHash } = await newClaimSecret();
    const mint = await sendMint(s, claimHash);
    await assert.rejects(claimRefundThroughReserve(ivan, UNIT, secret, mint.index));
    assert.equal(await balanceOf(ivan), 0n);
  });
});

describe('what a claim or burn uses up and gives', () => {
  it('is never paid by the reserve when it is not the first call', async () => {
    const frank = await newUser(s);
    const { secret, claimHash } = await newClaimSecret();
    const { index } = await sendMint(s, claimHash);
    const before = await feeJuiceOf(s, s.reserve.address);
    // The deployer pays from its own Fee Juice and calls the reserve from its account, so the reserve
    // is not the transaction's first call.
    await assert.rejects(
      s.reserve.methods.claim(frank, secret, index).send({ from: s.deployer }),
      /first call/,
    );
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);
    // The message is still there to claim.
    await s.reserve.methods.claim(frank, secret, index).send({
      from: NO_FROM,
      additionalScopes: [frank],
      sendMessagesAs: frank,
      fee: { gasSettings: reserveGas(s) },
    });
    assert.equal(await balanceOf(frank), UNIT);
  });

  it('stays when a later part reverts, so a claim cannot be replayed and a burn still reaches L1', async () => {
    // TEST ONLY: this contract makes the claim or burn in setup and then reverts in public, which no
    // transaction the reserve pays can do.
    const { contract: tail } = await Contract.deploy(s.wallet, artifacts.setupThenRevert, []).send({
      from: s.deployer,
    });
    const funding = await bridgeFeeJuice(s, tail.address);
    await tail.methods.fund(funding.claimAmount, funding.claimSecret, funding.messageLeafIndex).send({
      from: NO_FROM,
      fee: { gasSettings: reserveGas(s) },
    });

    const grace = await newUser(s);
    const { secret, claimHash } = await newClaimSecret();
    const { index } = await sendMint(s, claimHash);
    const { receipt } = await sendExpectingRevert(tail.methods.claim_then_revert(s.zbtc.address, grace, secret, index), {
      from: NO_FROM,
      additionalScopes: [grace],
      sendMessagesAs: grace,
      fee: { gasSettings: reserveGas(s) },
    });
    assert.equal(receipt.executionResult, 'reverted');
    assert.equal(await balanceOf(grace), UNIT);

    const before = await feeJuiceOf(s, s.reserve.address);
    await assert.rejects(
      s.reserve.methods.claim(grace, secret, index).send({
        from: NO_FROM,
        additionalScopes: [grace],
        sendMessagesAs: grace,
        fee: { gasSettings: reserveGas(s) },
      }),
    );
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);

    const script = segwitScript();
    const { bytes, length } = paddedScript(script);
    const burnSecret = await newBurnSecret();
    const nonce = Fr.random();
    const action = s.zbtc.methods.burn(grace, bytes, length, 20_000n, burnSecret.secret, burnSecret.nonce, nonce);
    const witness = await s.wallet.createAuthWit(grace, { caller: tail.address, call: await action.getFunctionCall() });
    const burn = await sendExpectingRevert(
      tail.methods.burn_then_revert(s.zbtc.address, grace, bytes, length, 20_000n, burnSecret.secret, burnSecret.nonce, nonce),
      {
        from: NO_FROM,
        authWitnesses: [witness],
        additionalScopes: [grace],
        sendMessagesAs: grace,
        fee: { gasSettings: reserveGas(s) },
      },
    );
    assert.equal(burn.receipt.executionResult, 'reverted');
    assert.equal(await balanceOf(grace), 0n);
    await bringBurn(s, burn.receipt.txHash, script, 20_000n, burnSecret);
    revertedBurn = { txHash: burn.receipt.txHash.toString(), refundHash: burnSecret.refundHash };
  });
});

describe('what the reserve refuses for nothing', () => {
  it('pays nothing for a wrong secret or a spent message', async () => {
    const heidi = await newUser(s);
    const { secret, claimHash } = await newClaimSecret();
    const { index } = await sendMint(s, claimHash);
    const send = (sec: Fr) =>
      s.reserve.methods.claim(heidi, sec, index).send({
        from: NO_FROM,
        additionalScopes: [heidi],
        sendMessagesAs: heidi,
        fee: { gasSettings: reserveGas(s) },
      });

    const before = await feeJuiceOf(s, s.reserve.address);
    await assert.rejects(send(Fr.random()));
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);

    const { receipt } = await send(secret);
    const afterClaim = await feeJuiceOf(s, s.reserve.address);
    assert.equal(afterClaim, before - receipt.transactionFee!);
    await assert.rejects(send(secret));
    assert.equal(await feeJuiceOf(s, s.reserve.address), afterClaim);
  });

  it('refuses gas or fees over its caps', async () => {
    const ivan = await newUser(s);
    const { secret, claimHash } = await newClaimSecret();
    const { index } = await sendMint(s, claimHash);
    const send = (gasSettings: ReturnType<typeof reserveGas>) =>
      s.reserve.methods.claim(ivan, secret, index).send({
        from: NO_FROM,
        additionalScopes: [ivan],
        sendMessagesAs: ivan,
        fee: { gasSettings },
      });

    const before = await feeJuiceOf(s, s.reserve.address);
    await assert.rejects(send(reserveGas(s, { feePerL2Gas: s.caps.feePerL2Gas + 1n })), /L2 gas fee over the cap/);
    await assert.rejects(send(reserveGas(s, { feePerDaGas: s.caps.feePerDaGas + 1n })), /DA gas fee over the cap/);
    await assert.rejects(send(reserveGas(s, { l2Gas: s.caps.l2Gas + 1 })), /L2 gas limit over the cap/);
    await assert.rejects(send(reserveGas(s, { daGas: s.caps.daGas + 1 })), /DA gas limit over the cap/);
    await assert.rejects(
      send(reserveGas(s, { priorityFeePerL2Gas: s.caps.priorityFeePerL2Gas + 1n })),
      /L2 priority fee over the cap/,
    );
    await assert.rejects(send(reserveGas(s, { teardownL2Gas: 1 })), /No teardown/);
    assert.equal(await feeJuiceOf(s, s.reserve.address), before);

    await send(reserveGas(s));
    assert.equal(await balanceOf(ivan), UNIT);
  });
});

/** Where the burns' messages go. The STUB portal takes them in the gate's place. */
function burnTarget(): BurnTarget {
  return { zbtc: s.zbtc.address, recipient: EthAddress.fromString(s.portal.address), rollupVersion: s.rollupVersion, chainId: s.l1.chainId };
}

/** The one burn log a transaction posted, tag first, as the node serves it to anyone. */
async function burnLogOf(txHash: TxHash): Promise<Fr[]> {
  const [logs = []] = await queryAllPrivateLogsByTags(s.node, { tags: [await burnLogTag(s.zbtc.address)], txHash });
  assert.equal(logs.length, 1);
  return logs[0]!.logData;
}

/**
 * Everything public about an account, each as a field that could appear in a transaction's data: its
 * address, the partial address and public keys the address is made from, the key that signs for it, and
 * the slot where its Fee Juice balance would be written had it paid a fee.
 */
async function tracesOf(account: CompleteAddress, signingKey: Fq): Promise<[string, Fr][]> {
  const signing = await new Schnorr().computePublicKey(signingKey);
  const traces: [string, Fr][] = [
    ['address', account.address.toField()],
    ['partial address', account.partialAddress],
    ['public keys hash', await account.publicKeys.hash()],
    ['signing key x', signing.x],
    ['signing key y', signing.y],
    ['Fee Juice balance slot', await computeFeePayerBalanceLeafSlot(account.address)],
  ];
  const isField = (v: unknown): v is Fr => typeof (v as Fr | undefined)?.toBigInt === 'function';
  for (const [name, key] of Object.entries(account.publicKeys)) {
    if (isField(key)) traces.push([name, key]);
    else if (isField(key?.x) && isField(key?.y)) traces.push([`${name} x`, key.x], [`${name} y`, key.y]);
  }
  return traces;
}

/** How many of each thing a transaction published, for the log. */
function shapeOf(e: TxEffect): string {
  return [
    `${e.noteHashes.length} note hashes`,
    `${e.nullifiers.length} nullifiers`,
    `${e.l2ToL1Msgs.length} messages to L1`,
    `${e.publicDataWrites.length} public data writes`,
    `private logs of ${e.privateLogs.map((l) => l.emittedLength).join(', ')} fields`,
    `${e.publicLogs.length} public logs`,
  ].join(', ');
}

describe("a burn's public log", () => {
  it('shows what the burn names, so someone who is not the burner can bring it to the portal', async () => {
    const kim = await newUser(s);
    await claimThroughReserve(kim);
    const script = segwitScript();
    const { receipt, secret } = await burnThroughReserve(kim, script, 15_000n);

    const { burns } = await findBurns(s.node, burnTarget(), receipt.blockNumber);
    const found = burns.find((b) => b.txHash === receipt.txHash.toString());
    assert.ok(found, 'the burn is found from its log');
    assert.deepEqual(
      { script: found.script, fee: found.fee, refundHash: found.refundHash, secretHash: found.secretHash },
      { script, fee: 15_000n, refundHash: secret.refundHash, secretHash: secret.secretHash },
    );

    // The bringer, who is nobody's user, works from the log alone, and the portal takes the burn.
    const id = await bringBurn(s, receipt.txHash, found.script, found.fee, found);
    const recorded = (await s.l1.publicClient.readContract({
      address: s.portal.address,
      abi: s.portal.abi,
      functionName: 'burnOf',
      args: [id],
    })) as { refundHash: `0x${string}`; secretHash: `0x${string}` };
    assert.equal(recorded.refundHash, secret.refundHash);
    assert.equal(recorded.secretHash, secret.secretHash);
  });

  it('is there for a burn whose transaction reverted after setup, as its message is', async () => {
    assert.ok(revertedBurn, 'the reverted burn was made');
    const { burns } = await findBurns(s.node, burnTarget());
    assert.ok(burns.some((b) => b.txHash === revertedBurn!.txHash && b.refundHash === revertedBurn!.refundHash));
  });

  it('is the same whoever burns: two accounts burning the same values post the same log', async () => {
    const lee = await newUser(s);
    const max = await newUser(s);
    await claimThroughReserve(lee);
    await claimThroughReserve(max);
    const script = segwitScript();
    // TEST ONLY: one secret for two burns, which a real user never does, since its holder could cancel
    // both and claim both refunds.
    const secret = await newBurnSecret();
    const first = await burnThroughReserve(lee, script, 12_000n, { secret });
    const second = await burnThroughReserve(max, script, 12_000n, { secret });

    const a = await burnLogOf(first.receipt.txHash);
    const b = await burnLogOf(second.receipt.txHash);
    assert.deepEqual(a.map(String), b.map(String));
    assert.equal(String(a[0]), String((await burnLogTag(s.zbtc.address)).value));
    const values = { script, fee: 12_000n, refundHash: secret.refundHash, secretHash: secret.secretHash };
    assert.deepEqual(a.slice(1).map(String), burnLogFields(values).map(String));
  });

  it('leaves no trace of the burner in anything the burn publishes', async () => {
    const { account: nia, signingKey } = await newUserWithKeys(s);
    // A refund of more than a unit gives the burner one note that the burn spends in part, so the burn
    // also makes a note for the change and posts that note's encrypted log to the burner.
    const funds = await newBurnSecret();
    const { index } = await sendRefund(s, funds.secretHash, UNIT + 7_000n);
    await claimRefundThroughReserve(nia.address, UNIT + 7_000n, funds.secret, index);
    const script = segwitScript();
    const { receipt, secret } = await burnThroughReserve(nia.address, script, 18_000n);
    assert.equal(await balanceOf(nia.address), 7_000n);
    const { txEffect } = await s.node.getTxReceipt(receipt.txHash, { includeTxEffect: true });
    assert.equal(txEffect.noteHashes.length, 1, 'the change note');
    // Every field the burn posts to Ethereum as Aztec's block data.
    const published = txEffect.toBlobFields();
    log.info(`the burn published ${published.length} fields: ${shapeOf(txEffect)}`);

    const traces = await tracesOf(nia, signingKey);
    log.info(`looked for the burner's ${traces.map(([what]) => what).join(', ')}`);
    for (const [what, value] of traces) {
      assert.ok(!published.some((f) => f.equals(value)), `the burner's ${what} is in what the burn published`);
    }

    // The reserve paid the fee, so its Fee Juice balance is written and the burner's is not.
    const written = txEffect.publicDataWrites.map((w) => w.leafSlot.toString());
    assert.ok(written.includes((await computeFeePayerBalanceLeafSlot(s.reserve.address)).toString()));

    // Outside its log the burn shows none of what it names: the message to L1 is one hash of it all. The
    // fee and the script's length are small numbers that could match anything, so the check takes the
    // script and the two hashes.
    const tag = (await burnLogTag(s.zbtc.address)).value;
    const withoutLog = new TxEffect(
      txEffect.revertCode,
      txEffect.txHash,
      txEffect.transactionFee,
      txEffect.noteHashes,
      txEffect.nullifiers,
      txEffect.l2ToL1Msgs,
      txEffect.publicDataWrites,
      txEffect.privateLogs.filter((l) => !l.fields[0]!.equals(tag)),
      txEffect.publicLogs,
      txEffect.contractClassLogs,
    ).toBlobFields();
    log.info(`the log adds ${published.length - withoutLog.length} fields to the burn's block data`);
    assert.ok(published.length - withoutLog.length >= 1 + 7, 'the log adds at least its tag and seven fields');
    const named = burnLogFields({ script, fee: 18_000n, refundHash: secret.refundHash, secretHash: secret.secretHash }).slice(2);
    for (const value of named) {
      assert.ok(published.some((f) => f.equals(value)), 'the log shows it');
      assert.ok(!withoutLog.some((f) => f.equals(value)), 'nothing else shows it');
    }
  });
});

/** The burn records a wallet holds for `owner`, after a call of zBTC's has the wallet look for zBTC's messages to it. */
async function recordsIn(wallet: EmbeddedWallet, owner: AztecAddress) {
  await Contract.at(s.zbtc.address, artifacts.zbtc, wallet).methods.balance_of(owner).simulate({ from: owner });
  return await wallet.getPrivateEvents<BurnRecord>(await burnRecordMetadata(artifacts.zbtc), {
    contractAddress: s.zbtc.address,
    scopes: [owner],
  });
}

describe("a burn's record in the burner's wallet", () => {
  it('is kept for the burner alone, and holds no secret', async () => {
    const oli = await newUser(s);
    await claimThroughReserve(oli);
    const script = segwitScript();
    const { receipt, secret } = await burnThroughReserve(oli, script, 16_000n);

    const mine = (await recordsIn(s.wallet, oli)).filter((r) => r.metadata.txHash.toString() === receipt.txHash.toString());
    assert.equal(mine.length, 1);
    const record = mine[0]!.event;
    assert.equal(BigInt(record.secret_nonce), secret.nonce.toBigInt());
    assert.equal(new Fr(BigInt(record.secret_hash)).toString(), secret.secretHash);
    assert.equal(BigInt(record.fee), 16_000n);
    // A viewing key reads the record, so it must not hold what cancels the withdrawal or claims its refund.
    const fields = Object.values(record).map((v) => BigInt(v));
    assert.ok(!fields.includes(secret.secret.toBigInt()), 'the record holds the secret');
    assert.ok(!fields.includes(BigInt(secret.cancelKey)), 'the record holds the cancel key');
    // With the seed, the record gives the whole burn back.
    const burn = await burnFromRecord(record, TEST_SEED);
    assert.deepEqual(
      { script: burn?.script, cancelKey: burn?.cancelKey, refundHash: burn?.refundHash },
      { script, cancelKey: secret.cancelKey, refundHash: secret.refundHash },
    );

    // Another account in the same wallet gets no record of it.
    const other = await newUser(s);
    assert.ok(!(await recordsIn(s.wallet, other)).some((r) => r.metadata.txHash.toString() === receipt.txHash.toString()));
  });

  it("comes back to a new wallet given only the burner's keys and seed, whose secret claims a refund", async () => {
    const { account: pia, secret: accountSecret, salt, signingKey } = await newUserWithKeys(s);
    await claimThroughReserve(pia.address);
    const script = segwitScript();
    const { receipt, secret } = await burnThroughReserve(pia.address, script, 14_000n);

    // A wallet that has never seen the burn, as one restored from the seed would be.
    const restored = await EmbeddedWallet.create(s.node, { ephemeral: true, pxe: { proverEnabled: false } });
    const account = await restored.createSchnorrInitializerlessAccount(accountSecret, salt, signingKey);
    assert.equal(account.address.toString(), pia.address.toString());
    for (const [address, artifact] of [
      [s.zbtc.address, artifacts.zbtc],
      [s.reserve.address, artifacts.reserve],
    ] as const) {
      await restored.registerContract((await s.node.getContract(address))!, artifact);
    }

    const record = (await recordsIn(restored, pia.address)).find((r) => r.metadata.txHash.toString() === receipt.txHash.toString());
    assert.ok(record, 'the new wallet finds the record');
    const burn = await burnFromRecord(record.event, TEST_SEED);
    assert.ok(burn, 'the seed makes the secret the record names');
    assert.equal(burn.secretHash, secret.secretHash);
    assert.equal(burn.script, script);

    // The secret it made claims a refund that the portal sends under the burn's hash of it.
    const { index } = await sendRefund(s, secret.secretHash, 9_000n);
    await Contract.at(s.reserve.address, artifacts.reserve, restored)
      .methods.claim_refund(pia.address, 9_000n, burn.secret, index)
      .send({ from: NO_FROM, additionalScopes: [pia.address], sendMessagesAs: pia.address, fee: { gasSettings: reserveGas(s) } });
    const { result } = await Contract.at(s.zbtc.address, artifacts.zbtc, restored)
      .methods.balance_of(pia.address)
      .simulate({ from: pia.address });
    assert.equal(BigInt(result), 9_000n);
  });
});
