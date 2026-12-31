// The challenger a stage 2 operator's process can run beside the operator (AZAD_OPERATOR_CHALLENGER in
// src/bin/stage2-operator.ts): whether the process runs one, with which Bitcoin coins, with which mints
// and fee rates, with which beacon node, and in which loops. The process is run in the test's own, with
// every part that reaches a network a stand-in: what is tested is how it puts the two clients together.
// And the key of that challenger's coins (network.ts).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mnemonicToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANVIL_MNEMONIC, type Evm } from '../../src/evm.ts';
import { challengerBitcoinKey, operatorBitcoinKey, operatorChallengerBitcoinKey } from '../../src/network.ts';

const fake = vi.hoisted(() => ({
  /** The chain the process connects to. */
  chainId: 31337,
  /** The options each client was made with, and each client that looked, in order. */
  operator: undefined as Record<string, unknown> | undefined,
  challenger: undefined as Record<string, unknown> | undefined,
  looked: [] as string[],
  /** Each loop the process started: its pace, its stop signal, and whose log it reports to. */
  loops: [] as { pollMs: number; signal: AbortSignal; role: string }[],
  signals: 0,
  /** The beacon settings the process checked, and everything it logged. */
  beaconChecks: [] as (string | undefined)[],
  logs: [] as { role: string; event: string; details: Record<string, unknown> }[],
}));

vi.mock('../../src/network.ts', async (original) => ({
  ...(await original<typeof import('../../src/network.ts')>()),
  connectClient: async () => ({
    evm: { chain: { id: fake.chainId, name: 'the stand-in chain' }, account: (index: number) => ({ address: `0x${index.toString(16).padStart(40, '0')}` }) },
    bitcoinNetwork: {},
    deployment: { ceremony: `0x${'11'.repeat(20)}`, portal: `0x${'22'.repeat(20)}` },
    relayUrl: '',
    pollMs: 4_000,
  }),
  connectBitcoin: async () => ({}),
}));
vi.mock('../../src/ceremonyClient.ts', async (original) => {
  const real = await original<typeof import('../../src/ceremonyClient.ts')>();
  return {
    ...real,
    CeremonyClient: { attach: async () => ({}) },
    requireBeaconNode: (evm: Parameters<typeof real.requireBeaconNode>[0], setting: string | undefined) => {
      fake.beaconChecks.push(setting);
      real.requireBeaconNode(evm, setting);
    },
  };
});
vi.mock('../../src/challenger.ts', () => ({
  Challenger: class {
    readonly address = 'the challenger wallet';
    constructor(options: Record<string, unknown>) {
      fake.challenger = options;
    }
    async look(): Promise<void> {
      fake.looked.push('challenger');
    }
  },
}));
vi.mock('../../src/stage2OperatorClient.ts', () => ({
  Stage2OperatorClient: class {
    readonly wallet = { address: 'the operator wallet' };
    constructor(options: Record<string, unknown>) {
      fake.operator = options;
    }
    async look(): Promise<void> {
      fake.looked.push('operator');
    }
  },
}));
vi.mock('../../src/judge.ts', async (original) => ({
  ...(await original<typeof import('../../src/judge.ts')>()),
  judgeOf: async () => ({ kind: 'stand-in' }),
  judgeTools: async () => ({}),
}));
vi.mock('../../src/circuitProgram.ts', async (original) => ({
  ...(await original<typeof import('../../src/circuitProgram.ts')>()),
  circuitProgram: () => ({}),
}));
vi.mock('../../src/celestiaLightNode.ts', async (original) => ({
  ...(await original<typeof import('../../src/celestiaLightNode.ts')>()),
  celestiaNodeFromEnv: () => ({}),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2Contracts: async () => ({ portal: `0x${'22'.repeat(20)}`, circuitCheck: `0x${'33'.repeat(20)}` }),
}));
// Each loop looks once and returns, and what the process logs is kept.
vi.mock('../../src/clients/common.ts', async (original) => ({
  ...(await original<typeof import('../../src/clients/common.ts')>()),
  jsonLog: (role: string) => Object.assign((event: string, details: Record<string, unknown> = {}) => void fake.logs.push({ role, event, details }), { role }),
  stopSignal: () => {
    fake.signals++;
    return new AbortController().signal;
  },
  runLoop: async (tick: () => Promise<void>, pollMs: number, signal: AbortSignal, log: unknown) => {
    fake.loops.push({ pollMs, signal, role: (log as { role: string }).role });
    await tick();
  },
}));

/** The process's connection to a local chain, as the key functions read it. */
const LOCAL = { chain: { id: 31337 } } as unknown as Evm;
/** The settings the test changes, and what they were before it. */
const SETTINGS = [
  'AZAD_OPERATOR',
  'AZAD_STATE_DIR',
  'AZAD_OPERATOR_CHALLENGER',
  'AZAD_MINT_LEAD_SECONDS',
  'AZAD_MINTS_PER_LOOK',
  'AZAD_CHALLENGE_FEE_RATE_CAP',
  'AZAD_BEACON_URL',
  'AZAD_ZBTC_CLIENT',
] as const;
const before = new Map(SETTINGS.map((name): [string, string | undefined] => [name, process.env[name]]));
const exitCode = process.exitCode;

const folders: string[] = [];
beforeEach(() => {
  Object.assign(fake, { chainId: 31337, operator: undefined, challenger: undefined, looked: [], loops: [], signals: 0, beaconChecks: [], logs: [] });
});
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.exitCode = exitCode;
});

/** Runs operator 2's process up to its loops, with these settings and no other of those the test changes. */
async function run(settings: Partial<Record<(typeof SETTINGS)[number], string>>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'operator-challenger-'));
  folders.push(folder);
  const all: Record<string, string | undefined> = { AZAD_OPERATOR: '2', AZAD_STATE_DIR: folder, ...settings };
  for (const name of SETTINGS) {
    const value = all[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
  await import('../../src/bin/stage2-operator.ts');
}

describe("an operator's process with a challenger beside it", () => {
  it('runs none unless asked to', async () => {
    await run({});
    expect(fake.challenger).toBeUndefined();
    expect(fake.loops.map((l) => l.role)).toEqual(['operator-2']);
    expect(fake.looked).toEqual(['operator']);
    expect(fake.beaconChecks).toEqual([]);
    expect(fake.logs.filter((l) => l.event === 'operator failed')).toEqual([]);
  });

  it("looks with it in a loop of its own, at the operator's pace and on its stop signal, from coins of its own key, and mints near no deadline unless asked to", async () => {
    await run({ AZAD_OPERATOR_CHALLENGER: '1' });
    expect(fake.logs.filter((l) => l.event === 'operator failed')).toEqual([]);
    expect(fake.loops.map((l) => l.role)).toEqual(['operator-2', 'operator-2-challenger']);
    expect(fake.looked).toEqual(['operator', 'challenger']);
    expect(fake.signals).toBe(1);
    expect(fake.loops[1]!.signal).toBe(fake.loops[0]!.signal);
    expect(fake.loops[1]!.pollMs).toBe(fake.loops[0]!.pollMs);
    const challenger = fake.challenger!;
    expect(challenger.secret).toEqual(operatorChallengerBitcoinKey(LOCAL, 2));
    expect(challenger.secret).not.toEqual(challengerBitcoinKey(LOCAL));
    expect(challenger.secret).not.toEqual(fake.operator!.secret);
    // It sends its calls from the operator's account, which each challenge names.
    expect(challenger.account).toEqual(fake.operator!.account);
    expect(challenger.mintLeadSec).toBe(0n);
    // On a local chain no beacon node is needed, but the process asked.
    expect(fake.beaconChecks).toEqual([undefined]);
  });

  it('mints a deposit as its deadline nears where the setting asks for it', async () => {
    await run({ AZAD_OPERATOR_CHALLENGER: '1', AZAD_MINT_LEAD_SECONDS: '3600' });
    expect(fake.challenger!.mintLeadSec).toBe(3_600n);
  });

  it("takes the challenger's settings of its mints a look and its highest fee rate where they are set, and leaves its own defaults otherwise", async () => {
    await run({ AZAD_OPERATOR_CHALLENGER: '1' });
    expect([fake.challenger!.mintsPerLook, fake.challenger!.challengeFeeRateCap]).toEqual([undefined, undefined]);
    await run({ AZAD_OPERATOR_CHALLENGER: '1', AZAD_MINTS_PER_LOOK: '5', AZAD_CHALLENGE_FEE_RATE_CAP: '40' });
    expect(fake.logs.filter((l) => l.event === 'operator failed')).toEqual([]);
    expect([fake.challenger!.mintsPerLook, fake.challenger!.challengeFeeRateCap]).toEqual([5, 40]);
  });

  it('refuses to start off a local chain without a beacon node', async () => {
    fake.chainId = 11_155_111;
    await run({ AZAD_OPERATOR_CHALLENGER: '1' });
    const failed = fake.logs.filter((l) => l.event === 'operator failed');
    expect(failed).toHaveLength(1);
    expect(String(failed[0]!.details.reason)).toMatch(/AZAD_BEACON_URL/);
    expect(fake.operator).toBeUndefined();
    expect(fake.challenger).toBeUndefined();
    expect(fake.loops).toEqual([]);
  });
});

describe("the key of an operator's own challenger", () => {
  it("is the seed phrase's at a path of its own for each operator, apart from the challenger's and the operators' own", () => {
    const key = (index: number): Uint8Array => operatorChallengerBitcoinKey(LOCAL, index);
    expect(key(2)).toEqual(mnemonicToAccount(ANVIL_MNEMONIC, { path: "m/86'/1'/4'/0/2" as `m/44'/60'/${string}` }).getHdKey().privateKey);
    expect(key(0)).not.toEqual(key(1));
    for (const index of [0, 1, 2]) {
      expect(key(index)).not.toEqual(challengerBitcoinKey(LOCAL));
      expect(key(index)).not.toEqual(operatorBitcoinKey(LOCAL, index));
    }
  });

  it('comes from the run\'s seed phrase off a local chain, which it needs there', () => {
    const sepolia = { chain: { id: 11_155_111 } } as unknown as Evm;
    expect(operatorChallengerBitcoinKey(sepolia, 1, { AZAD_SEED_PHRASE: ANVIL_MNEMONIC })).toEqual(operatorChallengerBitcoinKey(LOCAL, 1));
    expect(() => operatorChallengerBitcoinKey(sepolia, 1, {})).toThrow(/seed phrase/);
  });
});
