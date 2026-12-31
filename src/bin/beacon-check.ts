// Checks that each beacon node a testnet run reads its blobs from serves them (src/beaconCheck.ts).
//
//   npm run testnet:beacon
//
// It reads .env, which "npm run testnet -- init" makes: AZAD_BEACON_URL, which names one beacon node or
// several, apart by commas or white space, AZAD_EVM_URL for the chain, and AZAD_SEED_PHRASE, which a
// client needs to connect and which signs nothing here. None of the three is printed. Every request
// only reads. Testnets only.
import { checkBeaconNode } from '../beaconCheck.ts';
import { sharedBlobProver } from '../blobKzg.ts';
import { beaconUrlsOf } from '../blobs.ts';
import { reason } from '../clients/common.ts';
import { connectEvm } from '../evm.ts';
import { loadEnvFile } from '../network.ts';

const print = (what: string, answer: string): void => console.log(`  ${what.padEnd(42)} ${answer}`);

async function main(): Promise<void> {
  loadEnvFile();
  const { AZAD_EVM_URL: url, AZAD_SEED_PHRASE: seedPhrase, AZAD_BEACON_URL: beaconSetting } = process.env;
  const beaconUrls = beaconUrlsOf(beaconSetting);
  if (!url || beaconUrls.length === 0) throw new Error('Set AZAD_EVM_URL and AZAD_BEACON_URL in .env');
  const evm = await connectEvm({ url, seedPhrase, fromBlock: 0n });
  // The clients ask the nodes in turn, so each is checked on its own, and one that fails stops no other's check.
  for (const [i, beaconUrl] of beaconUrls.entries()) {
    const name = beaconUrls.length === 1 ? 'The beacon node of AZAD_BEACON_URL' : `Beacon node ${i + 1} of the ${beaconUrls.length} of AZAD_BEACON_URL`;
    console.log(`${name}, on ${evm.chain.name}:`);
    const check = await checkBeaconNode(evm, beaconUrl, sharedBlobProver()).catch((err: unknown): undefined => {
      print('serves a blob by its versioned hash', `no: ${reason(err)}`);
      process.exitCode = 1;
      return undefined;
    });
    if (!check) continue;
    print('serves a blob by its versioned hash', `yes: the first and the last of the ${check.blobs} of block ${check.block}`);
    print('serves one blob of a block alone', check.servesOne === undefined ? 'not seen: no new block carries two' : check.servesOne ? 'yes' : 'no: every blob of the block, which the clients take too');
    for (const { days, served } of check.ages) print(`serves a blob ${days} day${days === 1 ? '' : 's'} old`, served ? 'yes' : 'no');
    const { clients, posts, failed, ms } = check.atOnce;
    print(`serves ${clients} clients, ${posts} blobs each, at once`, failed === 0 ? `yes, in ${(ms / 1000).toFixed(1)} s` : `no: ${failed} of them failed`);
    if (failed > 0) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(reason(err));
  process.exitCode = 1;
});
