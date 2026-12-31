// Deposit requests and ceremony messages in the form the contracts use.
//
// A request is posted to the ceremony contract as a claim value and bytes. The
// StubWithdrawalSet contract derives the messages a committee signs from the two, so the
// encoding here and the checks in `validateRequest` must match that contract exactly.
import { decodeAbiParameters, encodeAbiParameters, hexToBytes as viemHexToBytes, keccak256, type Hex } from 'viem';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, concatBytes, hexToBytes, numberToBytesBE } from './bytes.ts';
import type { DepositRequest } from './txset.ts';

const REQUEST_ABI = [
  {
    type: 'tuple[]',
    components: [
      { name: 'txid', type: 'bytes32' },
      { name: 'vout', type: 'uint32' },
      { name: 'amount', type: 'uint64' },
      { name: 'script', type: 'bytes' },
    ],
  },
  { type: 'bytes' },
  { type: 'uint64' },
  { type: 'bool' },
] as const;

/** The most funding inputs one request may name. */
export const MAX_FUNDING_INPUTS = 16;
/** A script this long or shorter has a one-byte length prefix in a transaction. */
const MAX_SCRIPT_SIZE = 252;
/** Bitcoin's money supply in satoshis: 21 million bitcoin. No transaction can spend more. */
export const MAX_MONEY_SATS = 2_100_000_000_000_000n;

export type RequestRules = {
  /** What the deposit transaction pays besides its fee: the deposit unit and every operator's ticket. */
  depositCostSats: bigint;
  dustLimitSats: bigint;
};

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** The largest element of Aztec's field: a private request's claim hash must fit it. */
export const AZTEC_MAX_FIELD_VALUE = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000n;

/**
 * The claim value of a private request: the claim hash, Aztec's hash of the depositor's secret, which
 * the mint message to zBTC carries, as a 32-byte word of hex.
 */
export function claimForAztec(claimHash: string): string {
  const raw = claimHash.startsWith('0x') ? claimHash.slice(2) : claimHash;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('The claim hash must be 32 bytes of hex');
  const value = BigInt(`0x${raw}`);
  if (value === 0n || value > AZTEC_MAX_FIELD_VALUE) throw new Error("The claim hash must be a non-zero element of Aztec's field");
  return raw.toLowerCase();
}

/**
 * The claim value of a stage 1 request: the Ethereum address that receives the test token,
 * as a 32-byte word of hex.
 */
export function claimForRecipient(recipient: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) throw new Error('The recipient must be an Ethereum address');
  return `${'00'.repeat(12)}${recipient.slice(2).toLowerCase()}`;
}

/** The address a stage 1 claim value names. */
export function recipientOfClaim(claim: string): Hex {
  if (!isRecipientClaim(claim)) throw new Error('The claim value is not an Ethereum address as a 32-byte word');
  return `0x${claim.slice(24)}`;
}

/** An Ethereum address as a 32-byte word, and not the zero address. */
function isRecipientClaim(claim: string): boolean {
  return /^0{24}[0-9a-f]{40}$/.test(claim) && !/^0{64}$/.test(claim);
}

/** Encodes a request's data as the bytes posted to the ceremony contract. The claim value is posted beside them. */
export function encodeRequest(request: DepositRequest): Uint8Array {
  const inputs = request.fundingInputs.map((input) => ({
    txid: `0x${input.txid}` as Hex,
    vout: input.vout,
    amount: BigInt(input.amountSats),
    script: `0x${input.script}` as Hex,
  }));
  return viemHexToBytes(
    encodeAbiParameters(REQUEST_ABI, [inputs, `0x${request.changeScript}` as Hex, BigInt(request.depositFeeSats), request.isPrivate ?? false]),
  );
}

/** Decodes a posted request from its claim value and its bytes. Throws when the bytes are not a request. */
export function decodeRequest(data: Uint8Array, claim: string): DepositRequest {
  const [inputs, changeScript, depositFee, isPrivate] = decodeAbiParameters(REQUEST_ABI, hex(data));
  return {
    claim: claim.replace(/^0x/, '').toLowerCase(),
    fundingInputs: inputs.map((input) => ({
      txid: input.txid.slice(2),
      vout: input.vout,
      amountSats: input.amount.toString(),
      script: input.script.slice(2),
    })),
    changeScript: changeScript.slice(2),
    depositFeeSats: depositFee.toString(),
    isPrivate,
  };
}

/** Whether 32 bytes are the x coordinate of a point on secp256k1, as a Taproot key must be. */
function isCurveX(x: Uint8Array): boolean {
  try {
    schnorr.utils.lift_x(BigInt(`0x${bytesToHex(x)}`));
    return true;
  } catch {
    return false;
  }
}

/** A version 0 key hash or script hash, or a version 1 Taproot output whose key is a curve point. */
function isSegWit(script: Uint8Array): boolean {
  if (script.length === 22) return script[0] === 0x00 && script[1] === 0x14;
  if (script.length !== 34 || script[1] !== 0x20) return false;
  if (script[0] === 0x00) return true;
  return script[0] === 0x51 && isCurveX(script.subarray(2));
}

/** A key hash or script hash output, or one `isSegWit` accepts. */
function isStandardOutput(script: Uint8Array): boolean {
  if (script.length === 25) {
    return script[0] === 0x76 && script[1] === 0xa9 && script[2] === 0x14 && script[23] === 0x88 && script[24] === 0xac;
  }
  if (script.length === 23) return script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87;
  return isSegWit(script);
}

/**
 * Throws unless the contract would accept the request. Returns the change the deposit pays back.
 *
 * The contract accepts only requests the transaction builder can build: a request it accepts
 * that the builder refuses would stop every signer at the batch it sits in, and a failed batch
 * goes whole to the next epoch. The contract also refuses any encoding but the canonical one,
 * which `encodeRequest` always gives.
 */
export function validateRequest(request: DepositRequest, rules: RequestRules): bigint {
  if (request.isPrivate) {
    // A private request's claim value is a claim hash on Aztec's field, as `claimForAztec` checks it.
    claimForAztec(request.claim);
  } else if (!isRecipientClaim(request.claim)) {
    throw new Error('The claim value must be a non-zero Ethereum address as a 32-byte word');
  }
  const count = request.fundingInputs.length;
  if (count === 0 || count > MAX_FUNDING_INPUTS) throw new Error(`A request needs 1 to ${MAX_FUNDING_INPUTS} funding inputs`);
  if (request.changeScript.length / 2 > MAX_SCRIPT_SIZE) throw new Error(`Change script must be at most ${MAX_SCRIPT_SIZE} bytes`);
  let total = 0n;
  request.fundingInputs.forEach((input, i) => {
    if (!isSegWit(hexToBytes(input.script))) throw new Error(`Funding input ${i} is not SegWit`);
    total += BigInt(input.amountSats);
  });
  if (total > MAX_MONEY_SATS) throw new Error(`Funding inputs (${total} sats) are more than Bitcoin's money supply`);
  const needed = rules.depositCostSats + BigInt(request.depositFeeSats);
  if (total < needed) throw new Error(`Funding inputs (${total} sats) do not cover the deposit unit, the operators' tickets and the fee`);
  const change = total - needed;
  if (change !== 0n) {
    if (change < rules.dustLimitSats) throw new Error(`Change of ${change} sats is below the dust limit`);
    if (!isStandardOutput(hexToBytes(request.changeScript))) {
      throw new Error('Change script must be a key hash, script hash, SegWit or Taproot output');
    }
  }
  return change;
}

/** Whether posted request bytes are the canonical encoding of the request they decode to. */
export function isCanonicalRequest(data: Uint8Array, claim: string): boolean {
  try {
    return bytesToHex(encodeRequest(decodeRequest(data, claim))) === bytesToHex(data);
  } catch {
    return false;
  }
}

/** The hash the ceremony contract keeps for a request: of its depositor, claim value and data. */
export function requestHash(depositor: Hex, claim: Hex, data: Uint8Array): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }],
      [depositor, claim, keccak256(hex(data))],
    ),
  );
}

/**
 * The message a committee signs when its batch is empty. It is a tagged hash under a
 * tag of its own, so the signature can never be valid for a Bitcoin transaction.
 */
export function heartbeatMessage(chainId: bigint, ceremony: Hex, epoch: bigint): Uint8Array {
  return schnorr.utils.taggedHash(
    'azad-btc/heartbeat/v1',
    concatBytes(numberToBytesBE(chainId, 32), viemHexToBytes(ceremony), numberToBytesBE(epoch, 8)),
  );
}
