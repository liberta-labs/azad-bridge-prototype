// The reduced proof program on regtest and a local chain (SPEC.md section 2.7, item 6; section 12,
// stage 2 build order step 7b): a real paid withdrawal, gathered as the program's input, and inputs
// the program must refuse, each written to a file for `withdrawal` to run in SP1's executor.
//
// One run, on stage 2's contracts as step 4 runs them (src/stage2Step4.ts):
//   1. Four stand-in operators clear made-up circuits and post their bonds. Two deposit requests
//      are queued, one epoch draws three operators for each, its committee signs, and both
//      deposits mint. Operator X is one that serves both.
//   2. The depositor asks for two withdrawals. X reserves the first naming the first deposit,
//      pays it on Bitcoin, and the payment is proven: the match is final.
//   3. Payments that must not count are mined too: one a satoshi short, one to another script,
//      one with another operator's tag.
//   4. The program's input for the paid withdrawal is gathered and written, with copies that each
//      change one thing: the payment, the blocks, the match, the deployment, the finality key.
//   5. X claims the first deposit, is challenged and posts no proof, and its proof coin is timed
//      out. Another operator Y of that deposit claims it too and takes it by its quick payout. Once
//      the challenge and the timeout are 144 blocks deep, the portal takes the failed claim, and Y's
//      payout as a theft, so X may match the paid withdrawal to the second deposit. Its input shows
//      how the first match ended: by the failed claim, or by Y's payout.
//
// STUB: the circuits are made up and the stand-in operators' keys come from public labels, as in
// step 4. The finality key is the STUB one, whose secret is public. Bitcoin headers reach the
// contracts through the STUB header source.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { p2tr, p2wpkh, Transaction } from '@scure/btc-signer';
import { pubSchnorr, randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import type { Address, Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { anchorChild, submitPackage, type Built, type FeeCoin } from './anchors.ts';
import { BatchSource, stage2Batch } from './batchSource.ts';
import { blockHash, inclusionOf, toShown } from './bitcoinProof.ts';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { batchedRequest, CeremonyClient } from './ceremonyClient.ts';
import {
  completedChallenge,
  depositParams,
  PROOF_COINS,
  SIGNATURES_PER_OPERATOR,
  signedClaim,
  signedQuickPayout,
  timeoutBlocks,
  ticketSats,
  timeoutTx,
  type ChallengeSetParams,
  type FeeSource,
} from './challengeSet.ts';
import { stubOperatorSecret, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { RankedSigner, runEpochCeremony, type CeremonyEnv } from './epochCeremony.ts';
import { connectAnvil, loadArtifact, sendCall } from './evm.ts';
import { merkleProof, splitItems } from './merkle.ts';
import { mine as mineSolution } from './miner.ts';
import { PortalClient } from './portalClient.ts';
import { fundAddress, mine, prepareRegtest, satsToBtcString } from './regtest.ts';
import { RelayChannel, RelayServer } from './relay.ts';
import { encodeRequest } from './requests.ts';
import { BitcoinRpc } from './rpc.ts';
import { readSignedStage2, type SignedStage2 } from './signedSet.ts';
import { placesOf, readBatch, rosterOf } from './stage2Chain.ts';
import { deployStage2, type Stage2Operator } from './stage2Contracts.ts';
import type { DepositRequest } from './txset.ts';
import { mineOperatorPlaces, STAGE2_STEP4_SETTINGS, stockOperators } from './stage2Step4.ts';
import { KeyStore } from './keyStore.ts';
import { drawnSigners, runFirstWindow, warpToOpening } from './runDraws.ts';
import {
  bytesSlots,
  FAILURE_CONFIRMATIONS,
  gatherWithdrawalProof,
  hashAtSlot,
  inclusionWithBlocks,
  operatorEntrySlot,
  PAYMENT_CONFIRMATIONS,
  proveAccount,
  vouchForStateRoot,
  withdrawalSlots,
  withoutWitnesses,
  type InclusionInput,
  type WithdrawalProofContracts,
  type WithdrawalProofInput,
} from './withdrawalProof.ts';

const hex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const FEE_RATE = 2;
const CLAIM_ANCHOR_VOUT = 1 + PROOF_COINS;
const PAYOUT_ANCHOR_VOUT = 1;
const MAX_FEE_RATE_BTC_PER_KVB = 0.1;
const MINERS = 3;
const OPERATORS = 4;
/** What the user's withdrawal leaves the operator, in satoshis. */
const WITHDRAWAL_FEE = 20_000n;

/** An input written for the program, and what the program must answer to it. */
export type WithdrawalProofCase = { name: string; file: string; expect: { id: Hex } | { refusal: string } };

export type WithdrawalProofRunReport = {
  cases: WithdrawalProofCase[];
  /** X, the operator that paid, by position in the register. */
  operator: number;
};

export async function runWithdrawalProof(config: Config, folder: string, log: (line: string) => void = () => {}): Promise<WithdrawalProofRunReport> {
  const s = STAGE2_STEP4_SETTINGS;
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const relay = await RelayServer.start();
  const network = config.network;
  mkdirSync(folder, { recursive: true });
  const cases: WithdrawalProofCase[] = [];
  const write = (name: string, input: WithdrawalProofInput, expect: WithdrawalProofCase['expect']): void => {
    const file = join(folder, `${name}.json`);
    writeFileSync(file, JSON.stringify(input, null, 1));
    cases.push({ name, file, expect });
  };
  try {
    const deployer = evm.account(0);
    const miners = Array.from({ length: MINERS }, (_, i) => evm.account(i + 1));
    const watcher = evm.account(MINERS + 1);
    const depositorAccount = evm.account(MINERS + 2);
    const relayer = evm.account(MINERS + 3);
    const secrets = Array.from({ length: OPERATORS }, (_, i) => stubOperatorSecret(i));
    const operators: Stage2Operator[] = secrets.map((secret, i) => ({
      account: evm.account(MINERS + 4 + i),
      key: pubSchnorr(secret),
      script: p2tr(pubSchnorr(secret), undefined, network).script,
    }));
    const params: Omit<ChallengeSetParams, 'operatorScripts' | 'operatorKeys'> = {
      depositUnitSats: s.depositUnitSats,
      coinSats: s.coinSats,
      firstWaitBlocks: s.firstWaitBlocks,
      secondWaitBlocks: s.secondWaitBlocks,
      proofDeadlineBlocks: s.proofDeadlineBlocks,
      challengeBurnSats: s.challengeBurnSats,
      labelHash: 'sha256',
      network,
    };
    const addresses = await deployStage2(evm, deployer, config, s, relayer.address);
    const contracts: WithdrawalProofContracts = {
      circuitCheck: addresses.circuitCheck,
      headers: addresses.headers,
      challengeSet: addresses.challengeSet,
      portal: addresses.portal,
      desk: addresses.desk,
    };
    const roster = rosterOf(evm, addresses.challengeSet, s.operatorsPerRequest);
    const client = await CeremonyClient.attach(evm, addresses.ceremony);
    const selection = client.selection;
    const call = (from: HDAccount, address: Address, contract: string, functionName: string, args: unknown[]): Promise<Hex> =>
      sendCall(evm, from, { address, abi: loadArtifact(contract).abi, functionName, args });
    const read = async (address: Address, contract: string, functionName: string, args: unknown[] = []): Promise<unknown> =>
      evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName, args });
    log(`Stage 2 deployed by ${deployer.address}: circuit check ${addresses.circuitCheck}, portal ${addresses.portal}, desk ${addresses.desk}`);

    // ---- 1. Two deposits that share an operator ----
    await stockOperators(evm, addresses, operators, s, watcher, relayer, log);
    const depositor = new Depositor();
    const cost = s.depositUnitSats + BigInt(s.operatorsPerRequest) * ticketSats(params);
    const requests: { id: bigint; request: DepositRequest }[] = [];
    for (let i = 0; i < 2; i++) {
      const coin = await fundAddress(rt, depositor.wallet(network).address, cost + config.depositFeeSats + 500_000n);
      const request = depositor.makeRequest([coin], config.depositFeeSats, network, depositorAccount.address);
      requests.push({ id: await client.request(depositorAccount, `0x${request.claim}`, encodeRequest(request)), request });
    }
    log(`Deposit requests ${requests.map((r) => r.id).join(' and ')} queued`);

    // The list of keys each miner registered with a revealed solution (rule 9).
    const keys = KeyStore.inMemory();
    const window = await selection.creditWindow();
    const nextNonce = new Map<string, bigint>();
    const places = config.selection.rankedPlaces;
    const mineEpoch = async (epoch: bigint): Promise<void> => {
      await mineOperatorPlaces(selection, addresses.challengeSet, operators.map((o) => o.account), epoch);
      const seed = await selection.seed(epoch);
      const target = await selection.target(epoch);
      while (!(await selection.isFull(epoch))) {
        for (const miner of miners) {
          const solution = mineSolution({ seed, epoch, payout: miner.address, target, fromNonce: nextNonce.get(miner.address) ?? 0n });
          nextNonce.set(miner.address, solution.nonce + 1n);
          const ranking = await selection.ranking(epoch);
          const worst = ranking.length === places ? BigInt(ranking[places - 1]!.solutionHash) : undefined;
          if (worst !== undefined && solution.hash >= worst) continue;
          // A list of keys is made only for a solution that is revealed.
          await selection.claimAndReveal(miner, epoch, solution.nonce, keys.create(miner.address, epoch, window));
        }
      }
    };
    // An epoch's places are its draw's, each held by a credit of a ranking before it.
    const rankedSigners = (epoch: bigint): Promise<RankedSigner[]> => drawnSigners(selection, epoch, keys, miners);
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

    // The first credit window takes no deposits: its epochs sign heartbeats, once a draw has
    // credit, and the requests wait for the first epoch after it.
    await client.start(deployer);
    const { first: epoch, checkInsCloseAt } = await runFirstWindow({
      client,
      watcher,
      miners,
      keys,
      mine: mineEpoch,
      sign: async (heartbeat) => {
        if (!(await runEpochCeremony(env, heartbeat, await rankedSigners(heartbeat))).completed) throw new Error(`Epoch ${heartbeat}'s heartbeat did not complete`);
      },
      log,
    });
    await warpToOpening(selection, epoch, checkInsCloseAt);
    await client.advance(watcher);
    const opened = await client.stateOf(epoch);
    if (opened.batchCount !== 2) throw new Error(`Epoch ${epoch} opened with ${opened.batchCount} requests, not the two queued`);
    const batch = await readBatch(evm, addresses.challengeSet, BigInt(opened.batchStart));
    await mineEpoch(epoch + 1n);
    const outcome = await runEpochCeremony(env, epoch, await rankedSigners(epoch));
    if (!outcome.completed) throw new Error(`Epoch ${epoch}'s ceremony did not complete`);
    let vouchedTo = 0;
    const vouchToTip = async (): Promise<void> => {
      const tip = await rt.node.call<number>('getblockcount');
      if (vouchedTo === 0) vouchedTo = tip - 10;
      for (let h = vouchedTo + 1; h <= tip; h++) {
        const hash = await rt.node.call<string>('getblockhash', [h]);
        await call(relayer, addresses.headers, 'StubHeaderSource', 'vouch', [`0x${await rt.node.call<string>('getblockheader', [hash, false])}`, BigInt(h)]);
      }
      vouchedTo = tip;
    };
    const mineAndVouch = async (blocks: number): Promise<void> => {
      await mine(rt, blocks);
      await vouchToTip();
    };
    const inclusion = async (txidShown: string): Promise<{ blockHash: Hex; index: bigint; proof: Hex[] }> => {
      const tx = await rt.node.call<{ blockhash: string }>('getrawtransaction', [txidShown, true]);
      const at = await inclusionOf(rt.node, txidShown, tx.blockhash);
      return { blockHash: hex(at.blockHash), index: BigInt(at.index), proof: at.proof.map(hex) };
    };

    type Minted = SignedStage2 & { id: bigint; depositTxid: Hex };
    const minted: Minted[] = [];
    for (const { id, request } of requests) {
      const queued = batchedRequest(await client.requests(), id);
      if (!queued) throw new Error(`Request ${id} is not in the log`);
      const built = await readSignedStage2(client, network, queued, epoch);
      if (!built.proof) throw new Error(`The record of request ${id} is not under the root its epoch ended on`);
      const opParams = { ...params, operatorKeys: built.operators.map((i) => operators[i]!.key), operatorScripts: built.operators.map((i) => operators[i]!.script) };
      const signed = depositor.signDeposit(request, built.set, depositParams(opParams));
      await rt.node.call('sendrawtransaction', [bytesToHex(signed.raw)]);
      minted.push({ ...built, id, depositTxid: hex(hexToBytes(built.set.depositTxid).reverse()) });
    }
    await mineAndVouch(Number(s.minConfirmations));
    const portal = await PortalClient.attach(evm, addresses.portal);
    await selection.warpTo(await portal.mintOpens(minted[0]!.id, epoch));
    for (const m of minted) {
      const at = await rt.node.call<{ blockhash: string }>('getrawtransaction', [m.set.depositTxid, true]);
      await portal.mintOnRecord(depositorAccount, epoch, m.record, m.proof!, await inclusionOf(rt.node, m.set.depositTxid, at.blockhash));
    }
    const [d1, d2] = [minted[0]!, minted[1]!];
    const x = d1.operators.find((o) => d2.operators.includes(o));
    if (x === undefined) throw new Error('No operator serves both deposits');
    const placeX1 = d1.operators.indexOf(x);
    const y = d1.operators.find((o) => o !== x)!;
    const placeY1 = d1.operators.indexOf(y);
    const accountX = operators[x]!.account;
    log(`Both deposits minted. Operator ${x} serves both; operator ${y} serves the first`);
    const paramsOf = (m: Minted): ChallengeSetParams => ({
      ...params,
      operatorKeys: m.operators.map((i) => operators[i]!.key),
      operatorScripts: m.operators.map((i) => operators[i]!.script),
    });
    const expectedId = async (m: Minted, place: number): Promise<Hex> => {
      const circuit = (await placesOf(roster, batch, Number(m.id - batch.first)))[place]!;
      return (await read(addresses.circuitCheck, 'CircuitCheck', 'circuitId', [accountX.address, circuit.number, circuit.position])) as Hex;
    };

    // ---- 2. Two withdrawals; X reserves and pays the first, naming the first deposit ----
    const userScript = p2wpkh(secp256k1.getPublicKey(randomPrivateKeyBytes(), true), network).script;
    await call(depositorAccount, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, 2n * s.depositUnitSats]);
    await call(depositorAccount, addresses.desk, 'WithdrawalDesk', 'requestWithdrawal', [hex(userScript), WITHDRAWAL_FEE]);
    await call(depositorAccount, addresses.desk, 'WithdrawalDesk', 'requestWithdrawal', [hex(userScript), WITHDRAWAL_FEE]);
    const [w1, w2] = [0n, 1n];
    await call(accountX, addresses.token, 'StubBridgedToken', 'approve', [addresses.desk, s.reservationBondSats]);
    await call(accountX, addresses.desk, 'WithdrawalDesk', 'reserve', [w1, d1.depositTxid]);

    const coinOf = async (secret: Uint8Array, sats: bigint): Promise<FeeCoin> => {
      const wallet = p2tr(pubSchnorr(secret), undefined, network);
      const funded = await fundAddress(rt, wallet.address!, sats);
      return { txid: funded.txid, vout: funded.vout, amountSats: sats, script: wallet.script, secret };
    };
    const amount = s.depositUnitSats - WITHDRAWAL_FEE;
    /** A payment from X's coins: `sats` to `script`, with `tag` in its data output. */
    const pay = async (script: Uint8Array, sats: bigint, tag: Hex): Promise<string> => {
      const coin = await coinOf(secrets[x]!, sats + 100_000n);
      const payment = new Transaction({ allowUnknownOutputs: true });
      payment.addInput({ txid: coin.txid, index: coin.vout, witnessUtxo: { script: coin.script, amount: coin.amountSats }, tapInternalKey: pubSchnorr(secrets[x]!) });
      payment.addOutput({ script, amount: sats });
      payment.addOutput({ script: concatBytes(Uint8Array.of(0x6a, 0x20), hexToBytes(tag.slice(2))), amount: 0n });
      payment.addOutput({ script: coin.script, amount: coin.amountSats - sats - 1_000n });
      payment.signIdx(secrets[x]!, 0);
      payment.finalize();
      await rt.node.call('sendrawtransaction', [bytesToHex(payment.extract())]);
      return payment.id;
    };
    const tagOf = async (id: bigint, operator: number): Promise<Hex> => (await read(addresses.desk, 'WithdrawalDesk', 'withdrawalTag', [id, BigInt(operator)])) as Hex;
    const paymentId = await pay(userScript, amount, await tagOf(w1, x));
    await mineAndVouch(Number(s.paymentConfirmations));
    const paymentRaw = hexToBytes(await rt.node.call<string>('getrawtransaction', [paymentId]));
    await call(watcher, addresses.desk, 'WithdrawalDesk', 'provePayment', [w1, BigInt(x), hex(withoutWitnesses(paymentRaw)), await inclusion(paymentId)]);
    log(`Operator ${x} paid withdrawal ${w1} on Bitcoin and the payment was proven: its match with the first deposit is final`);

    // ---- 3. Payments that must not count ----
    const otherScript = p2wpkh(secp256k1.getPublicKey(randomPrivateKeyBytes(), true), network).script;
    const wrongPayments = {
      short: await pay(userScript, amount - 1n, await tagOf(w1, x)),
      otherScript: await pay(otherScript, amount, await tagOf(w1, x)),
      otherTag: await pay(userScript, amount, await tagOf(w1, y)),
    };
    // Enough blocks on top of every payment, and two more, so a block past the last one asked for
    // is on the header source's chain too.
    await mineAndVouch(PAYMENT_CONFIRMATIONS + 2);

    // ---- 4. The paid withdrawal's input, and copies the program must refuse ----
    const sources = { evm, bitcoin: rt.node, contracts, deployer: deployer.address };
    const paid = await gatherWithdrawalProof(sources, w1);
    const at = BigInt(paid.finality.blockNumber);
    write('paid', paid, { id: await expectedId(d1, placeX1) });
    log(`Gathered the program's input for withdrawal ${w1} at block ${at}`);

    /** A copy of `input` whose account at `address` is proven again with `slots` besides its own. */
    const reproven = async (input: WithdrawalProofInput, address: Address, slots: Hex[]): Promise<WithdrawalProofInput> => {
      const account = input.accounts.find((a) => a.address.toLowerCase() === address.toLowerCase())!;
      const all = [...new Set([...account.storage.map((x) => x.slot), ...slots])];
      const fresh = await proveAccount(evm, address, all, BigInt(input.finality.blockNumber));
      return { ...input, accounts: input.accounts.map((a) => (a === account ? fresh : a)) };
    };
    const withPayment = async (input: WithdrawalProofInput, payment: InclusionInput): Promise<WithdrawalProofInput> =>
      reproven({ ...input, payment }, contracts.headers, [hashAtSlot(payment.height + payment.headers.length - 1)]);

    for (const [name, txid] of Object.entries(wrongPayments)) {
      const payment = (await inclusionWithBlocks(rt.node, txid, PAYMENT_CONFIRMATIONS)).input;
      const refusal = name === 'otherTag' ? "carry the withdrawal's tag" : "pay the user's script";
      write(`payment-${name}`, await withPayment(paid, payment), { refusal });
    }
    write('blocks-tooFew', { ...paid, payment: { ...paid.payment, headers: paid.payment.headers.slice(0, PAYMENT_CONFIRMATIONS - 1) } }, { refusal: 'where 6 are needed' });
    write('blocks-notTheChains', await withPayment(paid, { ...paid.payment, height: paid.payment.height + 1 }), { refusal: "not the header source's block" });
    write('blocks-notMined', { ...paid, payment: { ...paid.payment, headers: [unmined(paid.payment.headers[0]!), ...paid.payment.headers.slice(1)] } }, { refusal: 'was not mined' });
    // Another sibling at the lowest level. Flipping the position would not do: a transaction that
    // Bitcoin's tree pairs with itself is in the block at the position beside its own too.
    const [first, ...rest] = paid.payment.siblings;
    const moved: Hex = `0x${(BigInt(first!) ^ 1n).toString(16).padStart(64, '0')}`;
    write('blocks-notInTheBlock', { ...paid, payment: { ...paid.payment, siblings: [moved, ...rest] } }, { refusal: 'not in the block' });

    const unpaid = await reproven({ ...paid, withdrawal: Number(w2) }, contracts.desk, Object.values(withdrawalSlots(w2)));
    write('match-unpaid', unpaid, { refusal: `withdrawal ${w2} is not paid` });
    const d2Raw = withoutWitnesses(hexToBytes(await rt.node.call<string>('getrawtransaction', [toShown(hexToBytes(d2.depositTxid.slice(2)))])));
    write('match-otherDeposit', { ...paid, depositTx: hex(d2Raw) }, { refusal: 'not the matched deposit' });
    const d2Part = await gatherPart(d2);
    write('match-otherAssignment', { ...paid, assignment: d2Part.assignment, assignmentProof: d2Part.assignmentProof }, { refusal: "not the request's" });
    write('deployment-otherNonce', { ...paid, circuitCheckNonce: paid.circuitCheckNonce + 1 }, { refusal: 'no proof of account' });
    const forged = await vouchForStateRoot(BigInt(paid.chainId), at, paid.finality.stateRoot, randomPrivateKeyBytes());
    write('finality-otherKey', { ...paid, finality: { ...paid.finality, signature: forged } }, { refusal: 'not signed by the finality key' });

    // ---- 5. X's claim on the first deposit fails, and Y's payout takes that deposit ----
    const withChild = async (parent: Built, anchorVout: number, fees: FeeCoin): Promise<void> => {
      const child = anchorChild({ anchor: { txid: parent.txid, vout: anchorVout, amountSats: 0n }, vsize: parent.vsize }, [fees], fees.script, FEE_RATE);
      await submitPackage(rt.node, parent.raw, child.raw);
    };
    const p1 = paramsOf(d1);
    await withChild(signedClaim(d1.set, p1, placeX1, secrets[x]!), CLAIM_ANCHOR_VOUT, await coinOf(secrets[x]!, 50_000n));
    await withChild(signedClaim(d1.set, p1, placeY1, secrets[y]!), CLAIM_ANCHOR_VOUT, await coinOf(secrets[y]!, 50_000n));
    await mine(rt);
    const claimHeight = await rt.node.call<number>('getblockcount');
    const challengerSecret = randomPrivateKeyBytes();
    const challengerScript = p2tr(pubSchnorr(challengerSecret), undefined, network).script;
    const challengeCoin = await coinOf(challengerSecret, 50_000n);
    const challengeSignature = d1.signatures[placeX1 * SIGNATURES_PER_OPERATOR + 1]!;
    const pays = (c: FeeCoin, vsize: number): FeeSource => ({ coin: c, changeScript: challengerScript, feeSats: BigInt(vsize * FEE_RATE) });
    const payee = hexToBytes(watcher.address.slice(2));
    const sized = completedChallenge(d1.set, p1, placeX1, challengeSignature, pays(challengeCoin, 200), payee);
    const challenge = completedChallenge(d1.set, p1, placeX1, challengeSignature, pays(challengeCoin, sized.vsize), payee);
    await rt.node.call('sendrawtransaction', [bytesToHex(challenge.raw), MAX_FEE_RATE_BTC_PER_KVB, satsToBtcString(s.challengeBurnSats)]);
    await mine(rt);
    const now = await rt.node.call<number>('getblockcount');
    if (now < claimHeight + s.firstWaitBlocks) await mine(rt, claimHeight + s.firstWaitBlocks - now);
    const quick = signedQuickPayout(d1.set, placeY1, d1.signatures[placeY1 * SIGNATURES_PER_OPERATOR]!, secrets[y]!);
    await withChild(quick, PAYOUT_ANCHOR_VOUT, { txid: quick.txid, vout: 0, amountSats: s.depositUnitSats + s.coinSats, script: operators[y]!.script, secret: secrets[y]! });
    await mine(rt);
    const deadline = claimHeight + timeoutBlocks(params);
    const tip = await rt.node.call<number>('getblockcount');
    if (tip < deadline) await mine(rt, deadline - tip);
    const timeout = timeoutTx(d1.set, p1, placeX1, pays(await coinOf(challengerSecret, 50_000n), 200));
    await rt.node.call('sendrawtransaction', [bytesToHex(timeout.raw)]);
    await mineAndVouch(FAILURE_CONFIRMATIONS + 1);
    log(`Operator ${x}'s claim on the first deposit was challenged and timed out, and operator ${y}'s quick payout took that deposit`);

    const inputOrder = (txid: string): Hex => hex(hexToBytes(txid).reverse());
    const transactions = { claimTxids: d1.set.operators.map((o) => inputOrder(o.claim.txid)), proofTxids: d1.set.operators.map((o) => inputOrder(o.proof.txid)) };
    await call(watcher, addresses.portal, 'ChallengePortal', 'proveFailedClaim', [
      d1.depositTxid,
      BigInt(placeX1),
      transactions,
      {
        challenge: hex(withoutWitnesses(challenge.raw)),
        challengeAt: await inclusion(challenge.txid),
        end: hex(withoutWitnesses(timeout.raw)),
        endAt: await inclusion(timeout.txid),
      },
    ]);
    await call(watcher, addresses.portal, 'ChallengePortal', 'proveSpend', [d1.depositTxid, transactions, hex(withoutWitnesses(quick.raw)), await inclusion(quick.txid)]);
    await call(accountX, addresses.desk, 'WithdrawalDesk', 'matchDeposit', [w1, d2.depositTxid]);
    log(`The portal took operator ${x}'s failed claim and operator ${y}'s theft, and operator ${x} matched withdrawal ${w1} to the second deposit`);

    const rematched = await gatherWithdrawalProof(sources, w1);
    write('rematched-claimFailed', rematched, { id: await expectedId(d2, d2.operators.indexOf(x)) });
    const spend = (await inclusionWithBlocks(rt.node, quick.txid, FAILURE_CONFIRMATIONS)).input;
    const bySpend = await reproven(
      { ...rematched, earlier: [{ ...rematched.earlier[0]!, end: { depositSpent: { spend } } }] },
      contracts.headers,
      [hashAtSlot(spend.height + spend.headers.length - 1)],
    );
    const registered = (await read(addresses.challengeSet, 'ChallengeSet', 'operatorAt', [BigInt(x)])) as { script: Hex };
    const payoutSlots = bytesSlots(operatorEntrySlot(x, 3n), (registered.script.length - 2) / 2);
    const spentInput = await reproven(bySpend, contracts.challengeSet, payoutSlots);
    write('rematched-depositSpent', spentInput, { id: await expectedId(d2, d2.operators.indexOf(x)) });
    write('rematched-noHistory', { ...rematched, earlier: [] }, { refusal: "not the withdrawal's history" });
    const failed = rematched.earlier[0]!.end as { claimFailed: { challenge: InclusionInput; end: InclusionInput } };
    write(
      'rematched-endIsTheChallenge',
      { ...rematched, earlier: [{ ...rematched.earlier[0]!, end: { claimFailed: { challenge: failed.claimFailed.challenge, end: failed.claimFailed.challenge } } }] },
      { refusal: 'neither cancels nor times out' },
    );
    const timeoutSpend = failed.claimFailed.end;
    write(
      'rematched-spendOfAnotherCoin',
      { ...spentInput, earlier: [{ ...spentInput.earlier[0]!, end: { depositSpent: { spend: timeoutSpend } } }] },
      { refusal: 'does not spend the earlier deposit' },
    );
    log(`Wrote ${cases.length} inputs to ${folder}`);
    return { cases, operator: x };

    /** The request's part of the batch's assignment and its proof, as the gatherer gives them. */
    async function gatherPart(m: Minted): Promise<{ assignment: Hex; assignmentProof: Hex[] }> {
      const opened = batch;
      const parts = splitItems(opened.assignment, opened.assignment.length / opened.count);
      const index = Number(m.id - opened.first);
      return { assignment: hex(parts[index]!), assignmentProof: merkleProof(parts, index).map(hex) };
    }
  } finally {
    await relay.stop();
  }
}

/** A header whose nonce is moved until its hash is above regtest's limit, so its work fails. */
function unmined(header: Hex): Hex {
  const bytes = hexToBytes(header.slice(2));
  for (let nonce = 0; ; nonce++) {
    bytes.set([nonce & 0xff, (nonce >> 8) & 0xff, (nonce >> 16) & 0xff, (nonce >>> 24) & 0xff], 76);
    // The hash is a number written least significant byte first: its last byte is its highest.
    if (blockHash(bytes)[31]! >= 0x80) return hex(bytes);
  }
}
