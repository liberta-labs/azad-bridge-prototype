import { describe, expect, it } from 'vitest';
import { RawTx, SigHash, TAPROOT_UNSPENDABLE_KEY } from '@scure/btc-signer';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '../../src/bytes.ts';
import { runCeremony } from '../../src/ceremony.ts';
import { buildCommittee } from '../../src/committee.ts';
import { DUST_LIMIT_SATS, MAX_OPERATORS } from '../../src/config.ts';
import { claimForRecipient, validateRequest } from '../../src/requests.ts';
import {
  ANCHOR_SCRIPT,
  buildTransactionSet,
  CANCEL_DATA_SCRIPT,
  depositCostSats,
  makeClaimTx,
  signCancelAsVerifier,
  signedCancel,
  signedClaim,
  signedPayout,
  type DepositRequest,
} from '../../src/txset.ts';
import {
  FUNDING_TXID,
  RECIPIENT,
  REQUEST_ID,
  depositor,
  legacyScript,
  makeSigners,
  operatorScript,
  operatorSecret,
  params,
  request,
  verifierSecret,
} from './fixtures.ts';

const signers = makeSigners(5);
const keys = signers.map((s) => s.publicKey);
const committee = buildCommittee(keys);
const hex = bytesToHex;

/** The committee's signatures for every message of a set, from a real MuSig2 round. */
function signAll(messages: Uint8Array[], round: string): Uint8Array[] {
  const fresh = makeSigners(5);
  return runCeremony(fresh, committee, round, messages.map((msg, i) => ({ label: `m${i}`, msg }))).map((r) => r.signature);
}

describe('transaction set', () => {
  it('is identical when built independently from the same data', () => {
    const a = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const b = buildTransactionSet(buildCommittee([...keys].reverse()), JSON.parse(JSON.stringify(request())) as DepositRequest, REQUEST_ID, params);
    expect(hex(b.depositTx)).toBe(hex(a.depositTx));
    expect(b.operators.map((o) => [hex(o.claim.tx), hex(o.payout.tx), hex(o.cancel.tx)])).toEqual(a.operators.map((o) => [hex(o.claim.tx), hex(o.payout.tx), hex(o.cancel.tx)]));
    expect(b.messages.map(hex)).toEqual(a.messages.map(hex));
    expect(hex(b.setHash)).toBe(hex(a.setHash));
  });

  it('predicts the deposit txid before the depositor signs', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    expect(depositor().signDeposit(request(), set, params).txid).toBe(set.depositTxid);
  });

  it('pays one unit to the deposit address, a ticket to each operator, and the rest as change', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const tx = RawTx.decode(set.depositTx);
    expect(tx.outputs).toHaveLength(6);
    expect(tx.outputs[0]!.amount).toBe(1_000_000n);
    expect(hex(tx.outputs[0]!.script)).toBe(hex(set.depositScript));
    for (let i = 0; i < 3; i++) {
      expect(tx.outputs[2 + i]!.amount).toBe(330n);
      expect(hex(tx.outputs[2 + i]!.script)).toBe(hex(params.operatorScripts[i]!));
      expect(set.operators[i]!.ticketVout).toBe(2 + i);
    }
    expect(tx.outputs[5]!.amount).toBe(1_501_000n - 1_000_000n - 3n * 330n - 1_000n);
    expect(hex(tx.outputs[5]!.script)).toBe(request().changeScript);
  });

  it('carries the claim value and the request ID in output 1, with no coins in it', () => {
    const tx = RawTx.decode(buildTransactionSet(committee, request(), REQUEST_ID, params).depositTx);
    expect(tx.outputs[1]!.amount).toBe(0n);
    // OP_RETURN, a push of 40 bytes, then the recipient address as a 32-byte word and the ID in 8 bytes.
    expect(hex(tx.outputs[1]!.script)).toBe(`6a28${claimForRecipient(RECIPIENT)}0000000000000007`);
  });

  it('shares no transaction and no message with the same request under another ID', () => {
    const mine = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const copy = buildTransactionSet(committee, request(), REQUEST_ID + 1n, params);
    expect(copy.depositTxid).not.toBe(mine.depositTxid);
    expect(copy.operators.map((o) => o.claim.txid)).not.toEqual(mine.operators.map((o) => o.claim.txid));
    // The contract takes each message once, so two requests must never have one in common.
    expect(new Set([...mine.messages, ...copy.messages].map(hex)).size).toBe(mine.messages.length + copy.messages.length);
  });

  it('writes an ID in exactly 8 bytes', () => {
    const tx = RawTx.decode(buildTransactionSet(committee, request(), 2n ** 64n - 1n, params).depositTx);
    expect(hex(tx.outputs[1]!.script)).toBe(`6a28${claimForRecipient(RECIPIENT)}${'ff'.repeat(8)}`);
    expect(() => buildTransactionSet(committee, request(), 2n ** 64n, params)).toThrow(/8 bytes/);
    expect(() => buildTransactionSet(committee, request(), -1n, params)).toThrow(/8 bytes/);
  });

  it('is a different transaction for the same coins under another claim value', () => {
    const mine = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const copy = buildTransactionSet(committee, request({ claim: claimForRecipient(`0x${'c0'.repeat(20)}`) }), REQUEST_ID, params);
    expect(copy.depositTxid).not.toBe(mine.depositTxid);
    expect(copy.messages.map(hex)).not.toEqual(mine.messages.map(hex));
    expect(() => buildTransactionSet(committee, request({ claim: 'ab'.repeat(31) }), REQUEST_ID, params)).toThrow(/32 bytes/);
  });

  it('gives each operator a claim of its ticket into a connector, which pays no fee', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    for (const op of set.operators) {
      const tx = RawTx.decode(op.claim.tx);
      expect(tx.version).toBe(3);
      expect(tx.inputs).toHaveLength(1);
      expect(hex(tx.inputs[0]!.txid)).toBe(set.depositTxid);
      expect(tx.inputs[0]!.index).toBe(op.ticketVout);
      expect(tx.outputs.map((o) => [hex(o.script), o.amount])).toEqual([
        [hex(set.connector.script), 330n],
        [hex(ANCHOR_SCRIPT), 0n],
      ]);
    }
  });

  it('gives each operator a payout of the deposit and its connector, after the waiting period', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    for (const [i, op] of set.operators.entries()) {
      const tx = RawTx.decode(op.payout.tx);
      expect(tx.version).toBe(3);
      expect(tx.inputs.map((input) => [hex(input.txid), input.index])).toEqual([
        [set.depositTxid, 0],
        [op.claim.txid, 0],
      ]);
      // The connector input carries the waiting period as a relative timelock in blocks.
      expect(tx.inputs[1]!.sequence).toBe(3);
      expect(tx.outputs.map((o) => [hex(o.script), o.amount])).toEqual([
        [hex(params.operatorScripts[i]!), 1_000_330n],
        [hex(ANCHOR_SCRIPT), 0n],
      ]);
    }
  });

  it('gives each operator a cancel that destroys its connector and keeps the coins in its anchor', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    for (const op of set.operators) {
      const tx = RawTx.decode(op.cancel.tx);
      expect(tx.inputs.map((input) => [hex(input.txid), input.index])).toEqual([[op.claim.txid, 0]]);
      expect(tx.outputs.map((o) => [hex(o.script), o.amount])).toEqual([
        [hex(ANCHOR_SCRIPT), 330n],
        [hex(CANCEL_DATA_SCRIPT), 0n],
      ]);
    }
  });

  it('has the committee sign three different messages per operator', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    expect(set.messages).toHaveLength(9);
    expect(new Set(set.messages.map(hex)).size).toBe(9);
    set.operators.forEach((op, i) => {
      expect(set.messages.slice(3 * i, 3 * i + 3).map(hex)).toEqual([hex(op.payout.sighashes[0]), hex(op.payout.sighashes[1]), hex(op.cancel.sighash)]);
    });
  });

  it('builds a connector with no key path whose two paths name the committee key', () => {
    const { connector } = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const q = hex(committee.outputKey);
    // The payout path: the waiting period, then the committee key.
    expect(hex(connector.payoutLeaf.script)).toBe(`53b27520${q}ac`);
    // The cancel path: the committee key, then the verifier's key.
    expect(hex(connector.cancelLeaf.script)).toBe(`20${q}ad20${hex(params.verifierKey)}ac`);
    // The output key is the unspendable internal key plus the tweak times the generator.
    const internal = schnorr.Point.fromHex(`02${hex(TAPROOT_UNSPENDABLE_KEY)}`);
    const output = internal.add(schnorr.Point.BASE.multiply(connector.tweak));
    expect(hex(connector.outputKey)).toBe(output.toAffine().x.toString(16).padStart(64, '0'));
    expect(hex(connector.script)).toBe(`5120${hex(connector.outputKey)}`);
  });

  it('assembles a payout and a cancel from the committee signatures, and refuses wrong ones', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const sigs = signAll(set.messages, 'assemble');
    for (const [i, msg] of set.messages.entries()) expect(schnorr.verify(sigs[i]!, msg, committee.outputKey)).toBe(true);

    const payout = signedPayout(set, 1, [sigs[3]!, sigs[4]!]);
    const decoded = RawTx.decode(payout);
    expect(decoded.witnesses![0]).toHaveLength(1);
    // Signature, payout script, control block.
    expect(decoded.witnesses![1]!.map(hex)).toEqual([hex(sigs[4]!), hex(set.connector.payoutLeaf.script), hex(set.connector.payoutLeaf.controlBlock)]);
    expect(() => signedPayout(set, 1, [sigs[4]!, sigs[3]!])).toThrow(/does not verify/);

    const verifierSig = signCancelAsVerifier(set, 2, verifierSecret);
    expect(schnorr.verify(verifierSig, set.operators[2]!.cancel.sighash, params.verifierKey)).toBe(true);
    const cancel = RawTx.decode(signedCancel(set, 2, sigs[8]!, verifierSig));
    // The verifier's signature, then the committee's, then the cancel script and its control block.
    expect(cancel.witnesses![0]!.map(hex)).toEqual([hex(verifierSig), hex(sigs[8]!), hex(set.connector.cancelLeaf.script), hex(set.connector.cancelLeaf.controlBlock)]);
    expect(() => signedCancel(set, 2, sigs[5]!, verifierSig)).toThrow(/does not verify/);
    expect(() => signedPayout(set, 3, [sigs[0]!, sigs[1]!])).toThrow(/no operator 3/);
    // A real MuSig2 round for nine messages takes a few seconds.
  }, 60_000);

  it('has a claim whose ID is known before the operator signs it, and only its key makes it valid', () => {
    const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
    const op = set.operators[0]!;
    const sighash = makeClaimTx(set.depositTxid, op.ticketVout, params.operatorScripts[0]!, set.connector, params).preimageWitnessV1(
      0,
      [params.operatorScripts[0]!],
      SigHash.DEFAULT,
      [params.ticketSats],
    );
    // The operator's ticket is a key-path Taproot output, so its output key checks the signature.
    const operatorKey = params.operatorScripts[0]!.subarray(2);
    const signatureOf = (raw: Uint8Array): Uint8Array => RawTx.decode(raw).witnesses![0]![0]!;

    const mine = signedClaim(set, params, 0, operatorSecret(0));
    const someoneElse = signedClaim(set, params, 0, operatorSecret(1));
    expect(mine.txid).toBe(op.claim.txid);
    expect(someoneElse.txid).toBe(op.claim.txid);
    expect(schnorr.verify(signatureOf(mine.raw), sighash, operatorKey)).toBe(true);
    expect(schnorr.verify(signatureOf(someoneElse.raw), sighash, operatorKey)).toBe(false);
  });

  it('changes when any part of the request changes', () => {
    const base = hex(buildTransactionSet(committee, request(), REQUEST_ID, params).setHash);
    expect(hex(buildTransactionSet(committee, request({ depositFeeSats: '2000' }), REQUEST_ID, params).setHash)).not.toBe(base);
    expect(hex(buildTransactionSet(committee, request({ fundingInputs: [{ ...request().fundingInputs[0]!, vout: 2 }] }), REQUEST_ID, params).setHash)).not.toBe(base);
  });

  it('changes when the operators, the verifier or the waiting period change', () => {
    const hashFor = (overrides: Partial<typeof params>) => hex(buildTransactionSet(committee, request(), REQUEST_ID, { ...params, ...overrides }).setHash);
    const [a, b, c] = params.operatorScripts as [Uint8Array, Uint8Array, Uint8Array];
    const base = hashFor({});
    expect(hashFor({ operatorScripts: [b, a, c] })).not.toBe(base);
    expect(hashFor({ operatorScripts: [a, b] })).not.toBe(base);
    expect(hashFor({ operatorScripts: [a, b, operatorScript(3)] })).not.toBe(base);
    expect(hashFor({ verifierKey: committee.outputKey })).not.toBe(base);
    expect(hashFor({ waitingBlocks: 4 })).not.toBe(base);
  });

  it('works with a single operator and with many', () => {
    const one = buildTransactionSet(committee, request(), REQUEST_ID, { ...params, operatorScripts: [operatorScript(0)] });
    const ten = buildTransactionSet(committee, request({ fundingInputs: [{ ...request().fundingInputs[0]!, amountSats: '1600000' }] }), REQUEST_ID, {
      ...params,
      operatorScripts: Array.from({ length: 10 }, (_, i) => operatorScript(i)),
    });
    expect(one.messages).toHaveLength(3);
    expect(ten.messages).toHaveLength(30);
  });

  it('refuses a bad operator list, a ticket too small to relay, a bad verifier key and a bad waiting period', () => {
    const build = (overrides: Partial<typeof params>) => () => buildTransactionSet(committee, request(), REQUEST_ID, { ...params, ...overrides });
    expect(build({ operatorScripts: [] })).toThrow(/At least one operator/);
    expect(build({ operatorScripts: [operatorScript(0), operatorScript(0)] })).toThrow(/repeats/);
    expect(build({ operatorScripts: [operatorScript(0), new Uint8Array([0xff, 0xff, 0xff])] })).toThrow(/Taproot output script/);
    // A SegWit version 0 key hash is a standard script, but not one an operator signs a claim with.
    const keyHash = Uint8Array.of(0x00, 0x14, ...new Uint8Array(20).fill(0xaa));
    expect(build({ operatorScripts: [operatorScript(0), keyHash] })).toThrow(/Taproot output script/);
    expect(build({ operatorScripts: Array.from({ length: MAX_OPERATORS + 1 }, (_, i) => operatorScript(i)) })).toThrow(/At most 249/);
    expect(build({ ticketSats: 329n })).toThrow(/ticketSats/);
    expect(build({ verifierKey: new Uint8Array(31) })).toThrow(/32-byte/);
    expect(build({ verifierKey: new Uint8Array(32).fill(0xff) })).toThrow(/curve point/);
    expect(build({ waitingBlocks: 0 })).toThrow(/waitingBlocks/);
    expect(build({ waitingBlocks: 65_536 })).toThrow(/waitingBlocks/);
  });

  it('refuses non-SegWit funding inputs', () => {
    const r = request({ fundingInputs: [{ txid: FUNDING_TXID, vout: 0, amountSats: '1501000', script: legacyScript }] });
    expect(() => buildTransactionSet(committee, r, REQUEST_ID, params)).toThrow(/not SegWit/);
  });

  it('refuses funding that does not cover the unit, the tickets and the fee', () => {
    const coin = request().fundingInputs[0]!;
    // 1,000,000 + 3 * 330 + 1,000 is needed.
    expect(() => buildTransactionSet(committee, request({ fundingInputs: [{ ...coin, amountSats: '1001989' }] }), REQUEST_ID, params)).toThrow(/do not cover/);
    expect(() => buildTransactionSet(committee, request({ fundingInputs: [{ ...coin, amountSats: '1001990' }] }), REQUEST_ID, params)).not.toThrow();
  });

  it('leaves the dust rule to the request check, with the deployment\'s own limit', () => {
    // Change of 100 sats: the builder builds it, and the check every request passes before it is
    // queued refuses it.
    const dusty = request({ fundingInputs: [{ ...request().fundingInputs[0]!, amountSats: '1002090' }] });
    expect(() => buildTransactionSet(committee, dusty, REQUEST_ID, params)).not.toThrow();
    expect(() => validateRequest(dusty, { depositCostSats: depositCostSats(params), dustLimitSats: DUST_LIMIT_SATS })).toThrow(/dust/);
  });

  it('refuses mainnet', () => {
    const mainnet = { ...params, network: { bech32: 'bc', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80 } };
    expect(() => buildTransactionSet(committee, request(), REQUEST_ID, mainnet)).toThrow(/mainnet/);
  });
});

