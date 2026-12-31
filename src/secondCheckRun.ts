// The second check of an epoch whose whole committee lied, end to end on regtest and a local chain
// (SPEC.md section 8, settled; section 12, step 7u).
//
// One run:
//   1. Three deposit requests are queued, and the first epoch after the credit window takes them. Its
//      committee signs every request's transactions, and then gives its word for false records: the
//      first request's mints to somebody else, and the blob holds a signature of the second's that does
//      not hold. The third's is right. The ceremony contract takes the word, as it checks nothing
//      under it, and the epoch completes.
//   2. The false record mints nothing while the check window lasts. The second check (secondCheck.ts)
//      finds both wrong deposits from public data. The first is worked out again by the portal, and the
//      second refused with its signature.
//   3. The window passes. The false record still mints nothing. The depositors of the first and the
//      third request send their coins on Bitcoin, and each mints to the address its request names: the
//      first on the record the portal found, the third on the committee's word. The second cannot mint
//      any more.
//
// STUB: the operators and their circuits are stand-ins (stage2Step4.ts), and one trusted key vouches
// for Bitcoin's blocks.
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import type { Hex } from 'viem';
import { SIGNATURE_SIZE, type SignedRecord } from './batchRecords.ts';
import { BatchSource, stage2Batch } from './batchSource.ts';
import { inclusionOf, type Inclusion } from './bitcoinProof.ts';
import { bytesToHex } from './bytes.ts';
import { batchedRequest, CeremonyClient } from './ceremonyClient.ts';
import { ticketSats, type ChallengeSetParams } from './challengeSet.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { runEpochCeremony, type CeremonyEnv, type CeremonyOptions } from './epochCeremony.ts';
import { connectAnvil, revertedWith } from './evm.ts';
import { KeyStore } from './keyStore.ts';
import { mine as mineSolution } from './miner.ts';
import { PortalClient } from './portalClient.ts';
import { fundAddress, mine, prepareRegtest } from './regtest.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { encodeRequest } from './requests.ts';
import { BitcoinRpc } from './rpc.ts';
import { drawnSigners, runFirstWindow, warpToOpening } from './runDraws.ts';
import { checkEpoch, stopWrong } from './secondCheck.ts';
import { readSignedStage2 } from './signedSet.ts';
import { deployStage2, type Stage2Operator } from './stage2Contracts.ts';
import { mineOperatorPlaces, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';

const MINERS = 3;
const OPERATORS = 4;
/** The second request's message whose signature in the blob does not hold. */
export const BAD_SIGNATURE = 4;

export type SecondCheckReport = {
  /** The requests of the batch, in order. */
  requests: bigint[];
  /** What the second check found wrong: each request, and its signature that does not hold where one does not. */
  wrong: { id: bigint; badSignature?: number }[];
  /** Whether a request's false record was refused while the check window lasted, and after the portal had worked the deposit out. */
  falseRecordWaits: boolean;
  falseRecordRefused: boolean;
  /** What the requests' own recipient and the one the false record names were minted, in satoshis. */
  mintedSats: bigint;
  stolenSats: bigint;
  /** Where each request stands at the end (RequestState). */
  states: number[];
  /** Whether the depositor of the request with the bad signature found it, and sent nothing. */
  badSignatureFound: boolean;
};

/** Runs a batch whose whole committee lies, and the second check of it. */
export async function runSecondCheck(config: Config, log: (line: string) => void = () => {}): Promise<SecondCheckReport> {
  const s = STAGE2_STEP4_SETTINGS;
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const relay = await RelayServer.start();
  const network = config.network;
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(MINERS + 1);
    const depositorAccount = evm.account(MINERS + 2);
    const relayer = evm.account(MINERS + 3);
    const thief = evm.account(MINERS + 4 + OPERATORS).address;
    // STUB: stand-in operators whose Bitcoin keys come from public labels.
    const operators: Stage2Operator[] = Array.from({ length: OPERATORS }, (_, i) => {
      const key = pubSchnorr(stubOperatorSecret(i));
      return { account: evm.account(MINERS + 4 + i), key, script: p2tr(key, undefined, network).script };
    });
    const addresses = await deployStage2(evm, deployer, config, s, relayer.address);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const portal = await PortalClient.attach(evm, addresses.portal);
    const selection = client.selection;
    await stockOperators(evm, addresses, operators, s, watcher, relayer, log);

    // ---- 1. Three requests, and a committee that lies about two ----
    const depositor = new Depositor();
    const params: Pick<ChallengeSetParams, 'coinSats'> = { coinSats: s.coinSats };
    const cost = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats(params);
    for (let i = 0; i < 3; i++) {
      const coin = await fundAddress(rt, depositor.wallet(network).address, cost + config.depositFeeSats + 500_000n);
      const request = depositor.makeRequest([coin], config.depositFeeSats, network, depositorAccount.address);
      await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request));
    }
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();
    const places = config.selection.rankedPlaces;
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), epoch);
      const [seed, target] = [await selection.seed(epoch), await selection.target(epoch)];
      while (!(await selection.isFull(epoch))) {
        for (const miner of miners) {
          const solution = mineSolution({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
          nextNonce.set(miner.address, solution.nonce + 1n);
          const ranking = await selection.ranking(epoch);
          if (ranking.length === places && solution.hash >= BigInt(ranking[places - 1]!.solutionHash)) continue;
          await selection.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        }
      }
    };
    const batches = new BatchSource(client, network);
    const env: CeremonyEnv = {
      client,
      channel: new RelayChannel(relay.url),
      config,
      chainId: BigInt(await evm.publicClient.getChainId()),
      watcher,
      log,
      ...stage2Batch(batches),
    };
    const sign = async (epoch: bigint, options: CeremonyOptions = {}): Promise<void> => {
      const outcome = await runEpochCeremony(env, epoch, await drawnSigners(selection, epoch, keys, miners), options);
      if (!outcome.completed) throw new Error(`Epoch ${epoch}'s ceremony did not complete`);
    };
    await client.start(deployer);
    const { first: epoch, checkInsCloseAt } = await runFirstWindow({ client, watcher, miners, keys, mine: mineEpoch, sign, log });
    await warpToOpening(selection, epoch, checkInsCloseAt);
    await client.advance(watcher);
    await mineEpoch(epoch + 1n);

    const stolen: Hex = `0x${'00'.repeat(12)}${thief.slice(2).toLowerCase()}`;
    let lies: SignedRecord[] = [];
    await sign(epoch, {
      falseRecords: ([first, second, ...rest]) => {
        const signatures = Uint8Array.from(second!.signatures);
        signatures[BAD_SIGNATURE * SIGNATURE_SIZE + 33]! ^= 1;
        lies = [
          { ...first!, record: { ...first!.record, claim: stolen } },
          { ...second!, signatures, record: { ...second!.record, signatures: `0x${bytesToHex(keccak_256(signatures))}` } },
          ...rest,
        ];
        return lies;
      },
    });
    const requests = lies.map((r) => r.id);
    if (requests.length !== 3) throw new Error(`Epoch ${epoch} took ${requests.length} requests, not the three queued`);
    log(`Epoch ${epoch}'s whole committee gave its word for false records of requests ${requests[0]} and ${requests[1]}`);

    // ---- 2. Nothing mints yet, and the second check stops both ----
    // The portal refuses the false record before it looks for a deposit on Bitcoin.
    const nowhere: Inclusion = { header: new Uint8Array(80), blockHash: new Uint8Array(32), height: 0, index: 0, proof: [] };
    const refusedWith = async (call: Promise<Hex>, errorName: string): Promise<boolean> => {
      try {
        await call;
        return false;
      } catch (err) {
        if (!revertedWith(err, errorName)) throw err;
        return true;
      }
    };
    const falseRecordWaits = await refusedWith(portal.mintOnRecord(watcher, epoch, lies[0]!, [], nowhere), 'ChallengePortal__MintNotOpen');
    const found = await checkEpoch(client, batches, epoch);
    if (!found) throw new Error(`Epoch ${epoch} did not end on its committee's word`);
    for (const wrong of found.wrong) {
      const gas = await client.gasUsed(await stopWrong(portal, watcher, wrong, found.blob, client.prover));
      log(`Request ${wrong.request.id} ${wrong.bad ? `refused for its signature ${wrong.bad.index}` : 'worked out again by the portal'}, using ${gas} gas`);
    }

    // ---- 3. What is right mints, and nothing else ----
    await selection.warpTo(await portal.mintOpens(requests[0]!, epoch));
    const falseRecordRefused = await refusedWith(portal.mintOnRecord(watcher, epoch, lies[0]!, [], nowhere), 'ChallengePortal__WrongRecord');
    const queued = await client.requests();
    const signedFor = (id: bigint): ReturnType<typeof readSignedStage2> => readSignedStage2(client, network, batchedRequest(queued, id)!, epoch);
    const badSignatureFound = await signedFor(requests[1]!).then(
      () => false,
      (err: Error) => {
        if (!/signature 4 of the transaction set is invalid/.test(err.message)) throw err;
        return true;
      },
    );
    const right = [await signedFor(requests[0]!), await signedFor(requests[2]!)];
    if (right[0]!.proof || !right[1]!.proof) throw new Error('The root should hold the record of the third request, and the portal that of the first');
    for (const signed of right) {
      const deposit = depositor.signDeposit(signed.request, signed.set, signed.params);
      await rt.node.call('sendrawtransaction', [bytesToHex(deposit.raw)]);
    }
    const before = await rt.node.call<number>('getblockcount');
    await mine(rt, Number(s.minConfirmations));
    for (let height = before - 10; height <= before + Number(s.minConfirmations); height++) {
      const hash = await rt.node.call<string>('getblockhash', [height]);
      await portal.vouch(relayer, Buffer.from(await rt.node.call<string>('getblockheader', [hash, false]), 'hex'), height);
    }
    for (const signed of right) {
      const { blockhash } = await rt.node.call<{ blockhash: string }>('getrawtransaction', [signed.set.depositTxid, true]);
      const hash = await portal.mintOnRecord(depositorAccount, epoch, signed.record, signed.proof ?? [], await inclusionOf(rt.node, signed.set.depositTxid, blockhash));
      log(`Request ${signed.requestId} minted on ${signed.proof ? "its committee's word" : 'the record the portal found'}, using ${await client.gasUsed(hash)} gas`);
    }
    return {
      requests,
      wrong: found.wrong.map(({ request, bad }) => ({ id: request.id, ...(bad ? { badSignature: bad.index } : {}) })),
      falseRecordWaits,
      falseRecordRefused,
      mintedSats: await portal.balanceOf(depositorAccount.address),
      stolenSats: await portal.balanceOf(thief),
      states: await Promise.all(requests.map((id) => portal.requestState(id))),
      badSignatureFound,
    };
  } finally {
    await relay.stop();
  }
}
