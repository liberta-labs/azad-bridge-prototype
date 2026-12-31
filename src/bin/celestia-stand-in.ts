// STUB: the stand-in for a Celestia network as its own process (src/celestiaStandIn.ts). It runs
// until it is stopped.
//
//   CELESTIA_STAND_IN          the program built from rust/celestia-stand-in, or "wsl -e <its path
//                              in WSL>". Required.
//   AZAD_CELESTIA_DIR          the folder each block's square and roots are written to. Required.
//   AZAD_CELESTIA_PORT         the port to listen on; 0 picks a free one. Default 26658.
//   AZAD_CELESTIA_BLOCK_MS     the time between blocks while blobs wait, in milliseconds. Default 1000.
import { CelestiaStandIn, standInProgram } from '../celestiaStandIn.ts';
import { jsonLog, reason, stopSignal } from '../clients/common.ts';

const log = jsonLog('celestia');
try {
  const folder = process.env.AZAD_CELESTIA_DIR;
  if (!folder) throw new Error('Set AZAD_CELESTIA_DIR');
  const node = await CelestiaStandIn.start(
    {
      program: standInProgram(),
      folder,
      blockMs: Number(process.env.AZAD_CELESTIA_BLOCK_MS ?? 1000),
      onBlock: (block) => log('block', block),
    },
    Number(process.env.AZAD_CELESTIA_PORT ?? 26658),
  );
  log('listening', { url: node.url });
  stopSignal().addEventListener('abort', () => void node.stop());
} catch (err) {
  log('stand-in failed', { reason: reason(err) });
  process.exitCode = 1;
}
