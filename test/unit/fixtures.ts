// Deterministic test fixtures: fixed keys and a fixed deposit request, no node needed.
import { p2pkh, p2tr } from '@scure/btc-signer';
import { pubECDSA, pubSchnorr } from '@scure/btc-signer/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { bytesToHex } from '../../src/bytes.ts';
import { REGTEST } from '../../src/config.ts';
import { Depositor } from '../../src/depositor.ts';
import { Signer } from '../../src/signer.ts';
import type { DepositRequest, TxSetParams } from '../../src/txset.ts';

export const secretKey = (label: string): Uint8Array => sha256(utf8ToBytes(`azad-test/${label}`));

export const makeSigners = (n: number, prefix = 'signer'): Signer[] =>
  Array.from({ length: n }, (_, i) => new Signer(secretKey(`${prefix}-${i}`)));

export const depositor = () => new Depositor(secretKey('depositor'));

export const operatorSecret = (i: number): Uint8Array => secretKey(`operator-${i}`);

export const operatorScript = (i: number): Uint8Array => p2tr(pubSchnorr(operatorSecret(i)), undefined, REGTEST).script;

/** The stub verifier of the tests. */
export const verifierSecret = secretKey('verifier');

/** Three stand-in operators, as in the default config. */
export const params: TxSetParams = {
  depositUnitSats: 1_000_000n,
  ticketSats: 330n,
  operatorScripts: [0, 1, 2].map(operatorScript),
  verifierKey: pubSchnorr(verifierSecret),
  waitingBlocks: 3,
  network: REGTEST,
};

export const FUNDING_TXID = 'aa'.repeat(32);
/** The ID the test request has in the ceremony contract's queue. */
export const REQUEST_ID = 7n;
/** The Ethereum address the test request names as the recipient of the test token. */
export const RECIPIENT = `0x${'5e'.repeat(20)}`;

export function request(overrides: Partial<DepositRequest> = {}): DepositRequest {
  const d = depositor();
  return {
    ...d.makeRequest(
      [{ txid: FUNDING_TXID, vout: 1, amountSats: '1501000', script: bytesToHex(d.wallet(REGTEST).script) }],
      1_000n,
      REGTEST,
      RECIPIENT,
    ),
    ...overrides,
  };
}

/** A legacy (non-SegWit) script, which the deposit must refuse as a funding input. */
export const legacyScript = bytesToHex(p2pkh(pubECDSA(secretKey('legacy')), REGTEST).script);
