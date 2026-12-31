import { describe, expect, it } from 'vitest';
import { RawTx, SigHash, Transaction } from '@scure/btc-signer';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, equalBytes } from '../../src/bytes.ts';
import { REGTEST, TAPROOT_DUST_SATS } from '../../src/config.ts';
import { OperatorWallet, spendCoins, tagScript } from '../../src/operatorWallet.ts';
import { operatorSecret, secretKey } from './fixtures.ts';

const wallet = new OperatorWallet(operatorSecret(1), REGTEST);
const coin = (label: string, amountSats: bigint) => ({
  txid: bytesToHex(secretKey(`coin ${label}`)),
  vout: 1,
  amountSats,
  script: wallet.script,
  secret: operatorSecret(1),
});
const user = { script: Uint8Array.of(0x00, 0x14, ...new Uint8Array(20).fill(0x11)), amountSats: 998_000n };
const tag = sha256(Uint8Array.of(7));

describe('an operator payment', () => {
  it('pays the user, carries the tag, returns the change, and pays the fee rate', () => {
    const payment = wallet.pay([coin('a', 1_010_000n)], user, tag, 2);
    const tx = RawTx.decode(payment.raw);
    expect(tx.outputs).toHaveLength(3);
    expect(equalBytes(tx.outputs[0]!.script, user.script)).toBe(true);
    expect(tx.outputs[0]!.amount).toBe(user.amountSats);
    expect(equalBytes(tx.outputs[1]!.script, tagScript(tag))).toBe(true);
    expect(tx.outputs[1]!.amount).toBe(0n);
    expect(equalBytes(tx.outputs[2]!.script, wallet.script)).toBe(true);
    const fee = 1_010_000n - user.amountSats - tx.outputs[2]!.amount;
    expect(fee).toBeGreaterThanOrEqual(BigInt(2 * payment.vsize));
    expect(fee).toBeLessThan(BigInt(3 * payment.vsize));
  });

  it('gives the portal the form without witnesses, whose hash is the ID', () => {
    const payment = wallet.pay([coin('a', 1_010_000n)], user, tag, 2);
    const id = bytesToHex(Uint8Array.from(sha256(sha256(payment.unsigned))).reverse());
    expect(id).toBe(payment.txid);
    expect(RawTx.decode(payment.unsigned).segwitFlag).toBe(false);
  });

  it('signs every input by the Taproot key path of the wallet key', () => {
    const coins = [coin('a', 600_000n), coin('b', 500_000n)];
    const payment = wallet.pay(coins, user, tag, 2);
    const tx = Transaction.fromRaw(payment.raw, { allowUnknownOutputs: true });
    expect(tx.inputsLength).toBe(2);
    const prevScripts = coins.map((c) => c.script);
    const amounts = coins.map((c) => c.amountSats);
    const outputKey = wallet.script.subarray(2);
    for (let i = 0; i < tx.inputsLength; i++) {
      const [signature] = tx.getInput(i).finalScriptWitness!;
      expect(schnorr.verify(signature!, tx.preimageWitnessV1(i, prevScripts, SigHash.DEFAULT, amounts), outputKey)).toBe(true);
    }
  });

  it('spends the fewest coins, largest first, and leaves out change too small to relay', () => {
    const one = wallet.pay([coin('small', 5_000n), coin('big', 1_010_000n), coin('mid', 600_000n)], user, tag, 2);
    expect(RawTx.decode(one.raw).inputs).toHaveLength(1);
    // A little more than the payment and its fee, but less than a relayable change output:
    // all of it goes to the fee.
    const exact = wallet.pay([coin('exact', user.amountSats + 400n)], user, tag, 2);
    const outputs = RawTx.decode(exact.raw).outputs;
    expect(outputs).toHaveLength(2);
    expect(400n - BigInt(2 * exact.vsize)).toBeLessThan(TAPROOT_DUST_SATS);
  });

  it('refuses when the coins cannot cover the payment and its fee', () => {
    expect(() => wallet.pay([coin('a', user.amountSats)], user, tag, 2)).toThrow(/do not cover/);
    expect(() => tagScript(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe('a spend of coins of several wallets', () => {
  const other = new OperatorWallet(operatorSecret(2), REGTEST);
  const otherCoin = { txid: bytesToHex(secretKey('coin other')), vout: 0, amountSats: 400_000n, script: other.script, secret: operatorSecret(2) };
  const outputs = [
    { script: user.script, amountSats: 700_000n },
    { script: other.script, amountSats: 50_000n },
  ];

  it('pays the outputs in their order, then the change, and signs each coin with its own key', () => {
    const coins = [coin('a', 600_000n), otherCoin];
    const spent = spendCoins(coins, outputs, 1_000n, wallet.script);
    const paid = RawTx.decode(spent.raw).outputs;
    expect(paid.map((o) => o.amount)).toEqual([700_000n, 50_000n, 1_000_000n - 750_000n - 1_000n]);
    expect(equalBytes(paid[0]!.script, user.script)).toBe(true);
    expect(equalBytes(paid[1]!.script, other.script)).toBe(true);
    expect(equalBytes(paid[2]!.script, wallet.script)).toBe(true);
    const tx = Transaction.fromRaw(spent.raw);
    const prevScripts = coins.map((c) => c.script);
    const amounts = coins.map((c) => c.amountSats);
    for (let i = 0; i < tx.inputsLength; i++) {
      const [signature] = tx.getInput(i).finalScriptWitness!;
      expect(schnorr.verify(signature!, tx.preimageWitnessV1(i, prevScripts, SigHash.DEFAULT, amounts), coins[i]!.script.subarray(2))).toBe(true);
    }
  });

  it('leaves out change too small to relay', () => {
    const spent = spendCoins([coin('a', 751_000n + TAPROOT_DUST_SATS - 1n)], outputs, 1_000n, wallet.script);
    expect(RawTx.decode(spent.raw).outputs).toHaveLength(2);
  });

  it('refuses coins that do not cover the outputs and the fee', () => {
    expect(() => spendCoins([coin('a', 750_999n)], outputs, 1_000n, wallet.script)).toThrow(/do not cover/);
  });
});
