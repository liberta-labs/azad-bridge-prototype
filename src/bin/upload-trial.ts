// The upload trial of build step 7 as a command (src/stage2UploadTrial.ts). It prints a line for
// each copy built and each blob published, then the report as JSON. Testnets only.
//
//   AZAD_CELESTIA_RPC      a Celestia node's JSON-RPC URL (src/celestiaLightNode.ts), whose key
//                          pays for the blobs.
//   AZAD_BLOB_GAS_PRICE    the gas price of the blobs on that node, in utia. Default 0.004.
//   AZAD_CELESTIA_URL      STUB: the stand-in's URL (src/celestiaStandIn.ts), in place of a node.
//                          One of the two is required.
//   AZAD_UPLOAD_COPIES     the kept copies to publish. Default 1.
//   AZAD_STATE_DIR         the folder the copies are built and downloaded in. Required.
//   CIRCUIT_PROGRAM        the circuit program (src/circuitProgram.ts). Required.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CelestiaLightNode, celestiaNodeFromEnv } from '../celestiaLightNode.ts';
import { circuitProgram } from '../circuitProgram.ts';
import { STAND_IN_STATEMENT } from '../stage2Step3.ts';
import { runUploadTrial } from '../stage2UploadTrial.ts';

const stateDir = process.env.AZAD_STATE_DIR;
if (!stateDir) throw new Error('Set AZAD_STATE_DIR');
const copies = Number(process.env.AZAD_UPLOAD_COPIES ?? 1);
if (!Number.isInteger(copies) || copies < 1) throw new Error('Set AZAD_UPLOAD_COPIES to a whole number of copies');
const celestia = celestiaNodeFromEnv();
const program = circuitProgram();
mkdirSync(stateDir, { recursive: true });
// STUB: the copies are built for the stand-in statement, whose test key the trial writes once.
const keyFile = join(stateDir, 'stand-in-key.bin');
if (!existsSync(keyFile)) await STAND_IN_STATEMENT.writeKey(program, keyFile);
const report = await runUploadTrial({
  tools: { program, statement: STAND_IN_STATEMENT, keyFile },
  celestia,
  balance: celestia instanceof CelestiaLightNode ? () => celestia.balance() : undefined,
  copies,
  folder: stateDir,
  log: (line) => console.log(line),
});
console.log(JSON.stringify(report, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 1));
