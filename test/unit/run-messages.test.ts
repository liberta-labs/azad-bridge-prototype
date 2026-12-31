// What the run commands tell a tester whose node does not answer (src/network.ts and src/evm.ts), and
// where a run keeps each miner's signing keys (src/keyStore.ts).
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { unreachable } from '../../src/evm.ts';
import { signerKeyFile } from '../../src/keyStore.ts';
import { howToStart, publicBitcoinNetwork } from '../../src/network.ts';

describe('how to start a node', () => {
  it('names the npm script and the compose profile of each network', () => {
    expect(howToStart('testnet4')).toBe(
      'From a checkout: "npm run testnet4:up". For the run image\'s workbench, on the host: "docker compose -f docker/run/compose.yaml --profile testnet4 up -d".',
    );
    expect(howToStart('signet', 'mocha')).toContain('"npm run signet:up" and "npm run mocha:up"');
    expect(howToStart('signet', 'mocha')).toContain('--profile signet --profile mocha up -d');
  });

  it('is for the network AZAD_BITCOIN_NETWORK names, signet where it is unset', () => {
    expect(publicBitcoinNetwork({})).toBe('signet');
    expect(publicBitcoinNetwork({ AZAD_BITCOIN_NETWORK: ' testnet4 ' })).toBe('testnet4');
    expect(() => publicBitcoinNetwork({ AZAD_BITCOIN_NETWORK: 'regtest' })).toThrow(/"signet" or "testnet4"/);
  });
});

describe('an EVM node that does not answer', () => {
  it('is to be started where its URL is local', () => {
    for (const url of ['http://127.0.0.1:8545', 'http://localhost:8545', 'http://[::1]:8545']) {
      expect(unreachable(url, new Error('refused')).message, url).toMatch(/run "npm run regtest:up" first\. \(refused\)$/);
    }
  });

  it('is named by its setting where its URL is not, without the key the URL carries', () => {
    const { message } = unreachable('https://rpc.example/v2/FAKE-API-KEY-123', new Error('HTTP 503'));
    expect(message).toContain('https://rpc.example/…');
    expect(message).toMatch(/the URL in AZAD_EVM_URL did not answer\. \(HTTP 503\)$/);
    expect(message).not.toContain('regtest:up');
    expect(message).not.toContain('FAKE-API-KEY-123');
  });
});

describe("a run's key files", () => {
  it('are apart for two miners and for two deployments', () => {
    expect(signerKeyFile('a', 0)).toBe(join('a', 'signer-0-keys.json'));
    expect(new Set([signerKeyFile('a', 0), signerKeyFile('a', 1), signerKeyFile('b', 0)]).size).toBe(3);
  });
});
