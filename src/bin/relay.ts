// The relay server as its own process (SPEC.md section 7.1): the off-chain channel the seats
// sign over. It is not trusted: it can drop or delay messages, which only makes an epoch
// fall back to the on-chain round. It keeps a post only with the signature of the place it is
// posted for, so nobody else posts under a place's name.
//
//   AZAD_RELAY_PORT   the port to listen on; 0 picks a free one. Default 8787.
import { jsonLog, stopSignal } from '../clients/common.ts';
import { RelayServer } from '../relay.ts';

const log = jsonLog('relay');
const relay = await RelayServer.start(Number(process.env.AZAD_RELAY_PORT ?? 8787));
log('listening', { url: relay.url });
stopSignal().addEventListener('abort', () => void relay.stop());
