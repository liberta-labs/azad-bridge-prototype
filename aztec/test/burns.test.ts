// A burn's public log and record without a network: the fields zBTC's `burn_log` makes for known values,
// how the client decodes them and what it refuses, which logs the burn finder takes, and how a seed
// makes a burn's secret again from its record.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxHash } from '@aztec-labs/aztec.js/tx';
import {
  BURN_LOG_LEN,
  type BurnValues,
  burnFromRecord,
  burnLogFields,
  burnLogTag,
  burnMessageLeaf,
  burnSecret,
  burnSecretFrom,
  decodeBurnLog,
  findBurns,
} from '../client/burns.ts';

type Hex = `0x${string}`;

/** The values zBTC's own unit test of `burn_log` uses, with both halves of the script and of the refund hash in use. */
const values: BurnValues = {
  script: `0x0014${'11'.repeat(20)}`,
  fee: 10_000n,
  refundHash: `0xcc${'00'.repeat(29)}aaaa`,
  secretHash: new Fr(0xbbbbn).toString() as Hex,
};

describe("a burn log's fields", () => {
  it("are the ones zBTC's burn_log makes for the same values", () => {
    assert.deepEqual(
      burnLogFields(values).map((f) => f.toBigInt()),
      [
        10_000n,
        22n,
        0x0014111111111111111111111111111111n,
        0x1111111111000000000000000000000000n,
        0xcc000000000000000000000000000000n,
        0xaaaan,
        0xbbbbn,
      ],
    );
  });

  it('decode to the values they were made from, for each standard script', () => {
    const scripts: Hex[] = [
      `0x76a914${'ab'.repeat(20)}88ac`,
      `0xa914${'cd'.repeat(20)}87`,
      `0x0014${'ef'.repeat(20)}`,
      `0x0020${'12'.repeat(32)}`,
      `0x5120${'34'.repeat(32)}`,
    ];
    for (const script of scripts) {
      const v = { ...values, script, refundHash: `0x${'5a'.repeat(32)}` as Hex };
      const fields = burnLogFields(v);
      assert.equal(fields.length, BURN_LOG_LEN);
      assert.deepEqual(decodeBurnLog(fields), v);
    }
  });

  it('decode to nothing that no burn could have posted', () => {
    const good = burnLogFields(values);
    const with_ = (i: number, f: Fr) => good.map((g, j) => (j === i ? f : g));
    assert.equal(decodeBurnLog(good.slice(0, BURN_LOG_LEN - 1)), undefined);
    assert.equal(decodeBurnLog([...good, Fr.ZERO]), undefined);
    assert.equal(decodeBurnLog(with_(0, new Fr(1n << 64n))), undefined, 'a fee wider than 64 bits');
    assert.equal(decodeBurnLog(with_(1, new Fr(35n))), undefined, 'a script longer than any standard one');
    assert.equal(decodeBurnLog(with_(1, new Fr(21n))), undefined, 'a script whose padding is not zero');
    assert.equal(decodeBurnLog(with_(2, new Fr(1n << 136n))), undefined, 'a script half wider than 17 bytes');
    assert.equal(decodeBurnLog(with_(5, new Fr(1n << 128n))), undefined, 'a refund half wider than 16 bytes');
  });
});

describe('the burn finder', () => {
  it('takes a log only when its transaction sent the message its values make', async () => {
    const target = { zbtc: await AztecAddress.random(), recipient: EthAddress.random(), rollupVersion: 7n, chainId: 31337 };
    const tag = (await burnLogTag(target.zbtc)).value;
    const burnTx = TxHash.random();
    const otherTx = TxHash.random();
    const leaf = await burnMessageLeaf(target, values);
    const logIn = (txHash: TxHash, fields: Fr[], logIndexWithinTx: number) => ({
      logData: [tag, ...fields],
      blockNumber: 5,
      txHash,
      txIndexWithinBlock: 0,
      logIndexWithinTx,
    });
    const node = {
      getPrivateLogsByTags: async () => [
        [
          logIn(burnTx, burnLogFields(values), 0),
          // Values that make no message of the transaction: a different fee.
          logIn(burnTx, burnLogFields({ ...values, fee: values.fee + 1n }), 1),
          // The same values in a transaction that sent no message.
          logIn(otherTx, burnLogFields(values), 0),
          // Fields that are no burn's.
          logIn(otherTx, [Fr.ZERO], 1),
        ],
      ],
      getTxReceipt: async (txHash: TxHash) => ({
        txEffect: { l2ToL1Msgs: txHash.toString() === burnTx.toString() ? [leaf] : [] },
      }),
    };
    const { burns, unmatched } = await findBurns(node as never, target);
    assert.deepEqual(burns, [{ ...values, txHash: burnTx.toString(), blockNumber: 5 }]);
    assert.equal(unmatched, 3);
  });
});

describe("a burn's secret from the seed", () => {
  it('is the same for the same seed and number, and differs when either does', () => {
    const nonce = new Fr(42n);
    assert.ok(burnSecretFrom('seed one', nonce).equals(burnSecretFrom('seed one', nonce)));
    assert.ok(!burnSecretFrom('seed one', nonce).equals(burnSecretFrom('seed two', nonce)));
    assert.ok(!burnSecretFrom('seed one', nonce).equals(burnSecretFrom('seed one', new Fr(43n))));
  });

  it('comes back from the burn record with the seed, and not with another seed', async () => {
    const made = await burnSecret('seed one', new Fr(7n));
    const script: Hex = `0x0014${'ab'.repeat(20)}`;
    const [, , scriptHigh, scriptLow] = burnLogFields({ ...made, script, fee: 9_000n }).map((f) => f.toBigInt());
    const record = {
      secret_nonce: 7n,
      secret_hash: BigInt(made.secretHash),
      fee: 9_000n,
      script_len: 22n,
      script_high: scriptHigh!,
      script_low: scriptLow!,
    };
    const back = await burnFromRecord(record, 'seed one');
    assert.ok(back);
    assert.deepEqual(
      { ...back, secret: back.secret.toString(), nonce: back.nonce.toString() },
      { ...made, secret: made.secret.toString(), nonce: made.nonce.toString(), script, fee: 9_000n },
    );
    assert.equal(await burnFromRecord(record, 'seed two'), undefined);
    assert.equal(await burnFromRecord({ ...record, script_len: 21n }, 'seed one'), undefined, 'padding that is not zero');
  });
});
