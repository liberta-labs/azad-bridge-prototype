import { describe, expect, it } from 'vitest';
import { bytesToHex } from '../../src/bytes.ts';
import { DEFAULT_CONFIG, LOCAL_SELECTION, REGTEST, makeConfig, stubOperatorScripts } from '../../src/config.ts';
import { buildCommittee } from '../../src/committee.ts';
import { Depositor, verifyOnchainRecord, type CommitteeRecord, type OnchainRecord } from '../../src/depositor.ts';
import { finalSignatureItems } from '../../src/hints.ts';
import { splitItems } from '../../src/merkle.ts';
import { runCeremony } from '../../src/ceremony.ts';
import { buildTransactionSet } from '../../src/txset.ts';
import { REQUEST_ID, depositor, makeSigners, params, request } from './fixtures.ts';

const MAINNET = { bech32: 'bc', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80 };

describe('config', () => {
  it('defaults to the one-month cut: 5 seats, 5 standbys with 2 in the ready pool, 0.01 BTC, 3 operators', () => {
    const config = makeConfig();
    expect(config.seats).toBe(5);
    expect(config.standbys).toBe(5);
    expect(config.ceremony.readyPool).toBe(2);
    expect(config.depositUnitSats).toBe(1_000_000n);
    expect(config.operatorScripts).toHaveLength(3);
  });

  it('keeps the stub operator addresses fixed from run to run', () => {
    const a = stubOperatorScripts(3, REGTEST).map(bytesToHex);
    const b = stubOperatorScripts(3, REGTEST).map(bytesToHex);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(3);
    expect(DEFAULT_CONFIG.operatorScripts.map(bytesToHex)).toEqual(a);
  });

  it('takes the operator list from configuration', () => {
    expect(makeConfig({ operatorScripts: stubOperatorScripts(7, REGTEST) }).operatorScripts).toHaveLength(7);
    expect(() => makeConfig({ operatorScripts: [] })).toThrow(/At least one operator/);
    const [first] = stubOperatorScripts(1, REGTEST);
    expect(() => makeConfig({ operatorScripts: [first!, first!] })).toThrow(/repeats/);
  });

  it('refuses a deposit unit or ticket too small to relay, a bad verifier key and a bad waiting period', () => {
    expect(() => makeConfig({ depositUnitSats: 500n })).toThrow(/dust limit/);
    expect(() => makeConfig({ ticketSats: 329n })).toThrow(/ticketSats/);
    expect(() => makeConfig({ verifierKey: new Uint8Array(32).fill(0xff) })).toThrow(/curve point/);
    expect(() => makeConfig({ waitingBlocks: 0 })).toThrow(/waitingBlocks/);
    expect(makeConfig({ waitingBlocks: 144 }).waitingBlocks).toBe(144);
  });

  it('takes as many picks to a draw as the contract does', () => {
    const picks = (signerPicks: number): number => makeConfig({ selection: { ...LOCAL_SELECTION, signerPicks } }).selection.signerPicks;
    expect(makeConfig().selection.signerPicks).toBe(40);
    for (const taken of [1, 120]) expect(picks(taken)).toBe(taken);
    for (const refused of [0, 121, 40.5]) expect(() => picks(refused)).toThrow(/signerPicks/);
  });

  it('refuses mainnet', () => {
    expect(() => makeConfig({ network: MAINNET })).toThrow(/mainnet/);
    expect(() => stubOperatorScripts(3, MAINNET)).toThrow(/mainnet/);
  });
});

describe('depositor verification', () => {
  const signers = makeSigners(5);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  const set = buildTransactionSet(committee, request(), REQUEST_ID, params);
  const records = runCeremony(
    signers,
    committee,
    'round-1',
    set.messages.map((msg, i) => ({ label: `message-${i}`, msg })),
  );
  const record: CommitteeRecord = {
    memberKeys: signers.map((s) => bytesToHex(s.publicKey)),
    depositAddress: set.depositAddress,
    setHash: bytesToHex(set.setHash),
    signatures: records.map((r) => bytesToHex(r.signature)),
  };
  const d: Depositor = depositor();

  it('accepts a record with a valid signature for every operator', () => {
    expect(d.verify(record, request(), REQUEST_ID, params).depositTxid).toBe(set.depositTxid);
  });

  it('rejects a record that is missing an operator signature', () => {
    const short = { ...record, signatures: record.signatures.slice(0, 2) };
    expect(() => d.verify(short, request(), REQUEST_ID, params)).toThrow(/one signature per message/);
  });

  it('rejects a record where one operator signature is wrong, naming it', () => {
    const swapped = { ...record, signatures: record.signatures.map((sig, i) => (i === 1 ? record.signatures[2]! : i === 2 ? record.signatures[1]! : sig)) };
    expect(() => d.verify(swapped, request(), REQUEST_ID, params)).toThrow(/signature 1 of the transaction set is invalid/);
  });

  it('rejects a record for a different committee or transaction set', () => {
    const others = makeSigners(5, 'other');
    expect(() => d.verify({ ...record, memberKeys: others.map((s) => bytesToHex(s.publicKey)) }, request(), REQUEST_ID, params)).toThrow(
      /Deposit address does not match/,
    );
    expect(() => d.verify(record, request({ depositFeeSats: '2000' }), REQUEST_ID, params)).toThrow(/set hash does not match/);
    expect(() => d.verify(record, request(), REQUEST_ID + 1n, params)).toThrow(/set hash does not match/);
  });
});

describe('depositor verification against the ceremony contract\'s log', () => {
  const signers = makeSigners(5);
  const committee = buildCommittee(signers.map((s) => s.publicKey));
  // A batch of two requests: the same coins and recipient under two IDs.
  const mine = buildTransactionSet(committee, request(), REQUEST_ID, params);
  const other = buildTransactionSet(committee, request(), REQUEST_ID + 1n, params);
  const messages = [...mine.messages, ...other.messages];
  const signatures = runCeremony(
    makeSigners(5),
    committee,
    'round-1',
    messages.map((msg, i) => ({ label: `message-${i}`, msg })),
  ).map((r) => r.signature);
  const logged = finalSignatureItems(messages, signatures);
  const record: OnchainRecord = {
    requestId: REQUEST_ID,
    memberKeys: signers.map((s) => bytesToHex(s.publicKey)),
    outputKey: bytesToHex(committee.outputKey),
    finalItems: logged,
  };

  it('finds the request\'s signatures by its messages, wherever the log has them', () => {
    const verified = verifyOnchainRecord(record, request(), params);
    expect(verified.set.depositTxid).toBe(mine.depositTxid);
    expect(verified.signatures.map(bytesToHex)).toEqual(signatures.slice(0, mine.messages.length).map(bytesToHex));
    // What a mint is shown: this request's items, in the order of its messages.
    expect(splitItems(verified.items, 128).map((item) => bytesToHex(item.subarray(0, 32)))).toEqual(mine.messages.map(bytesToHex));
    // The other request of the batch has signatures of its own.
    const others = verifyOnchainRecord({ ...record, requestId: REQUEST_ID + 1n }, request(), params);
    expect(others.signatures.map(bytesToHex)).toEqual(signatures.slice(mine.messages.length).map(bytesToHex));
  });

  it('rejects a log that is missing one of the request\'s signatures', () => {
    const missing = bytesToHex(mine.messages[4]!);
    const short = splitItems(logged, 128).filter((item) => bytesToHex(item.subarray(0, 32)) !== missing);
    expect(() => verifyOnchainRecord({ ...record, finalItems: Uint8Array.from(short.flatMap((item) => [...item])) }, request(), params)).toThrow(
      /no final signature for message 4/,
    );
    // A request the epoch did not sign for has none of its messages in the log.
    expect(() => verifyOnchainRecord({ ...record, requestId: REQUEST_ID + 2n }, request(), params)).toThrow(/no final signature for message 0/);
  });

  it('rejects a signature that does not verify, and a committee that is not the mined one', () => {
    const forged = Uint8Array.from(logged);
    const at = splitItems(logged, 128).findIndex((item) => bytesToHex(item.subarray(0, 32)) === bytesToHex(mine.messages[2]!));
    forged[at * 128 + 70] = forged[at * 128 + 70]! ^ 1;
    expect(() => verifyOnchainRecord({ ...record, finalItems: forged }, request(), params)).toThrow(/signature 2 of the transaction set is invalid/);
    const others = makeSigners(5, 'other');
    expect(() => verifyOnchainRecord({ ...record, memberKeys: others.map((s) => bytesToHex(s.publicKey)) }, request(), params)).toThrow(
      /not the aggregate of the mined committee/,
    );
  });
});
