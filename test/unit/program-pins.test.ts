// The program keys the stage 2 deploy settings pin (contracts/script/HelperConfigStage2.s.sol), against
// the sources each program is built from. A key names one program byte for byte, and working one out
// again takes a build inside SP1's Docker image. So contracts/script/config/program-pins.json lists,
// beside each key, the files its program is built from and a fingerprint of them, and the tests here
// work every fingerprint out again. A change to a program's sources fails them until the program is
// built again and its key and its fingerprint are pinned together.
//
// The testnet run's proven round reads the key and two settings of the reduced proof program's build for
// the deployment's deposit unit from the pin file and the program's sources before it starts
// (`programBuildFor` in src/withdrawalProof.ts), and refuses a build the deployment or the run cannot
// use, or a program WITHDRAWAL_PROGRAM names that takes another finality key or is built for another
// unit. Some tests here check that.
//
// A fingerprint is the SHA-256 of one line for each file, in the order of the files' paths: the file's
// SHA-256 in hex, two spaces, the file's path from the repository's root, and a line feed. A folder
// among the sources stands for every file under it. A text file counts with LF line ends, whichever a
// checkout gave it, and a file that holds a zero byte counts as it is.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, type Hex } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildRefusal,
  checkWithdrawalProgram,
  finalityProbe,
  programBuild,
  programBuildFor,
  programRefusal,
  stubFinalityAddress,
} from '../../src/withdrawalProof.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** What stands for no key and for no fingerprint. */
const NONE = `0x${'00'.repeat(32)}`;

type Pin = {
  /** The command that builds the program. */
  build: string;
  /** The program's file in the folder the build writes. */
  file: string;
  /** The program's key, or NONE while no build of it is pinned. */
  key: string;
  /** The fingerprint of the sources the key's program was built from, or NONE with no key. */
  fingerprint: string;
  /** The files and folders the program is built from, as paths from the repository's root. */
  sources: string[];
};
const pins = (JSON.parse(readFileSync(join(ROOT, 'contracts/script/config/program-pins.json'), 'utf8')) as { programs: Record<string, Pin> }).programs;

/** Every file that is one of `sources` or under one, as paths from `root`, in order. Throws for a source that is not there. */
function filesOf(root: string, sources: readonly string[]): string[] {
  const files = new Set<string>();
  const walk = (path: string): void => {
    if (!statSync(join(root, path)).isDirectory()) {
      files.add(path);
      return;
    }
    for (const name of readdirSync(join(root, path))) walk(`${path}/${name}`);
  };
  for (const source of sources) walk(source);
  return [...files].sort();
}

const sha256Hex = (data: string, encoding: 'latin1' | 'utf8'): string => createHash('sha256').update(data, encoding).digest('hex');

/** The fingerprint of `sources` under `root`. */
function fingerprintOf(root: string, sources: readonly string[]): string {
  const lines = filesOf(root, sources).map((path) => {
    // Read as Latin-1, a file's bytes are its characters, one for one.
    const bytes = readFileSync(join(root, path), 'latin1');
    const counted = bytes.includes('\0') ? bytes : bytes.replaceAll('\r\n', '\n');
    return `${sha256Hex(counted, 'latin1')}  ${path}\n`;
  });
  return `0x${sha256Hex(lines.join(''), 'utf8')}`;
}

describe('a fingerprint of sources', () => {
  const folder = mkdtempSync(join(tmpdir(), 'program-pins-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  /** A folder of its own that holds `files`, each under its path. */
  const tree = (name: string, files: Record<string, string | Uint8Array>): string => {
    const root = join(folder, name);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  };

  it('is the SHA-256 of a line for each file, in the order of the paths: its SHA-256, two spaces, its path', () => {
    // Worked out apart from this code: SHA-256 of "abc" and of "x\ny\n", each on its line.
    const root = tree('known', { 'b/c.txt': 'x\r\ny\r\n', 'a.txt': 'abc' });
    expect(fingerprintOf(root, ['b', 'a.txt'])).toBe('0xa900aaed278e8528d1d1e743fe9b3779ae4a485ec2ead23d4cad73950a5d01b6');
  });

  it('takes a folder for every file under it, however the sources are named and ordered', () => {
    const root = tree('folders', { 'Cargo.toml': '[package]\n', 'src/lib.rs': 'pub mod deep;\n', 'src/deep/mod.rs': 'pub fn two() {}\n' });
    const all = fingerprintOf(root, ['Cargo.toml', 'src']);
    expect(fingerprintOf(root, ['src', 'Cargo.toml'])).toBe(all);
    expect(fingerprintOf(root, ['src/lib.rs', 'src/deep', 'Cargo.toml', 'src'])).toBe(all);
    expect(fingerprintOf(root, ['src'])).not.toBe(all);
  });

  it('is the same whichever line ends a checkout gave a text file', () => {
    const lf = tree('lf', { 'src/lib.rs': 'one\ntwo\n' });
    const crlf = tree('crlf', { 'src/lib.rs': 'one\r\ntwo\r\n' });
    expect(fingerprintOf(crlf, ['src'])).toBe(fingerprintOf(lf, ['src']));
  });

  it('changes with a byte of a file, with a file\'s name and with a file added under a folder', () => {
    const before = fingerprintOf(tree('before', { 'src/lib.rs': 'one\n' }), ['src']);
    expect(fingerprintOf(tree('byte', { 'src/lib.rs': 'onf\n' }), ['src'])).not.toBe(before);
    expect(fingerprintOf(tree('name', { 'src/main.rs': 'one\n' }), ['src'])).not.toBe(before);
    expect(fingerprintOf(tree('added', { 'src/lib.rs': 'one\n', 'src/more.rs': '' }), ['src'])).not.toBe(before);
  });

  it('takes a file that holds a zero byte as it is', () => {
    const withCr = fingerprintOf(tree('binary-cr', { 'key.bin': Uint8Array.from([0, 13, 10, 7]) }), ['key.bin']);
    const without = fingerprintOf(tree('binary', { 'key.bin': Uint8Array.from([0, 10, 7]) }), ['key.bin']);
    expect(withCr).not.toBe(without);
  });

  it('fails for a source that is not there', () => {
    const root = tree('missing', { 'a.txt': 'abc' });
    expect(() => fingerprintOf(root, ['a.txt', 'b.txt'])).toThrow();
  });
});

describe("the reduced proof program's two pinned builds, which the proven round checks before its deposit", () => {
  const folder = mkdtempSync(join(tmpdir(), 'program-build-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const KEY: Hex = `0x${'ab'.repeat(32)}`;
  const FULL_KEY: Hex = `0x${'cd'.repeat(32)}`;
  const STUB_KEY: Hex = `0x${'ef'.repeat(32)}`;
  /** STUB: the finality key every build names, whose secret is public. */
  const SIGNER = getAddress('0x0875e3e5e9a4ebb6e618b2aa7d8f16b9fbcb4bd0');
  const OTHER_SIGNER = getAddress('0x8bb863126dd822d6af3577f1e8e3918d8a33527f');
  /** A repository with a pin file and the program's settings, laid out as the real ones are, the default build's unit first. */
  const repository = (name: string): string => {
    const root = join(folder, name);
    mkdirSync(join(root, 'contracts/script/config'), { recursive: true });
    mkdirSync(join(root, 'rust/circuit-check/withdrawal-check/src'), { recursive: true });
    const programs = { claim: { key: STUB_KEY }, withdrawal: { key: FULL_KEY }, withdrawalTestnet4: { key: KEY } };
    writeFileSync(join(root, 'contracts/script/config/program-pins.json'), JSON.stringify({ programs }));
    const settings = [
      '/// The deposit unit.',
      '#[cfg(not(feature = "testnet4-run"))]',
      'pub const DEPOSIT_UNIT: u64 = 5_000_000;',
      '',
      '/// The testnet4 run\'s deposit unit.',
      '#[cfg(feature = "testnet4-run")]',
      'pub const DEPOSIT_UNIT: u64 = 200_000;',
      '',
      '/// STUB: the finality key.',
      `pub const FINALITY_SIGNER: [u8; 20] = hex!("${SIGNER.slice(2).toLowerCase()}");`,
      '',
    ].join('\n');
    writeFileSync(join(root, 'rust/circuit-check/withdrawal-check/src/settings.rs'), settings);
    return root;
  };

  it("takes each build's pinned key and the deposit unit under its own attribute, and finds a build by its unit", () => {
    const root = repository('made-up');
    expect(programBuild('withdrawalTestnet4', root)).toEqual({ key: KEY, finalitySigner: SIGNER, depositUnitSats: 200_000n });
    expect(programBuild('withdrawal', root)).toEqual({ key: FULL_KEY, finalitySigner: SIGNER, depositUnitSats: 5_000_000n });
    expect(programBuildFor(200_000n, root)?.key).toBe(KEY);
    expect(programBuildFor(5_000_000n, root)?.key).toBe(FULL_KEY);
    expect(programBuildFor(300_000n, root)).toBeUndefined();
  });

  it("reads the repository's own pins and settings: a build for 0.05 BTC and one for 0.002, under the one finality key", () => {
    const small = programBuild('withdrawalTestnet4');
    expect(small.key).toBe(pins.withdrawalTestnet4!.key);
    expect(small.depositUnitSats).toBe(200_000n);
    const full = programBuild('withdrawal');
    expect(full.key).toBe(pins.withdrawal!.key);
    expect(full.depositUnitSats).toBe(5_000_000n);
    expect(full.key).not.toBe(small.key);
    // STUB: both take Ethereum's state roots from the key whose secret is public, which the runs vouch with.
    expect(small.finalitySigner).toBe(SIGNER);
    expect(full.finalitySigner).toBe(SIGNER);
    expect(stubFinalityAddress()).toBe(SIGNER);
    // STUB: neither is the stand-in claim program.
    expect([small.key, full.key]).not.toContain(pins.claim!.key);
  });

  it("refuses a unit with no build, a build that is not pinned, or one whose key, finality key or unit is not the deployment's and the run's", () => {
    const build = { key: KEY, finalitySigner: SIGNER, depositUnitSats: 200_000n };
    const run = { claimKey: KEY, finality: SIGNER, depositUnitSats: 200_000n };
    expect(buildRefusal(build, run)).toBeUndefined();
    expect(buildRefusal(undefined, { ...run, depositUnitSats: 300_000n })).toMatch(/no build for a deposit unit of 300000 sats/);
    expect(buildRefusal({ ...build, key: NONE as Hex }, { ...run, claimKey: NONE as Hex })).toMatch(/No build .* is pinned/);
    expect(buildRefusal(build, { ...run, claimKey: FULL_KEY })).toMatch(/judge takes proofs of program/);
    // STUB: a judge that takes the stand-in claim program is refused as any other program's.
    expect(buildRefusal(build, { ...run, claimKey: STUB_KEY })).toMatch(/judge takes proofs of program.*made from other sources/);
    expect(buildRefusal(build, { ...run, finality: OTHER_SIGNER })).toMatch(/state roots/);
    expect(buildRefusal(build, { ...run, depositUnitSats: 5_000_000n })).toMatch(/deposit unit/);
  });

});

describe('the program the proven round checks its input in', () => {
  const folder = mkdtempSync(join(tmpdir(), 'program-probe-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  /** What the program says to a state root its finality key has not signed, and to the probe once the key is its own. */
  const OTHER_KEY = 'the state root is not signed by the finality key';
  const OWN_KEY = "no deployment has its circuit check this early in its deployer's transactions";
  const SIGNATURE: Hex = `0x${'5a'.repeat(65)}`;

  it("is refused where it does not take the run's finality key, with what to do", () => {
    expect(programRefusal({ refused: OTHER_KEY })).toMatch(/unset WITHDRAWAL_PROGRAM.*testnet4-run/);
    expect(programRefusal({ refused: OWN_KEY })).toBeUndefined();
    expect(programRefusal({ id: NONE as Hex })).toBeUndefined();
  });

  it("is asked with an input that carries the finality key's word, for a local chain, and nothing else", async () => {
    const asked: unknown[][] = [];
    const probe = await finalityProbe(async (...args) => (asked.push(args), SIGNATURE));
    expect(asked).toEqual([[31337n, 0n, NONE]]);
    expect(probe.chainId).toBe(31337);
    expect(probe.finality).toEqual({ blockNumber: 0, stateRoot: NONE, signature: SIGNATURE });
    expect(probe.circuitCheckNonce).toBe(0);
    expect(probe.accounts).toEqual([]);
  });

  it('is run on that input on this machine alone, without the executor', async () => {
    // A stand-in for the program: it takes the word SIGNATURE and no other.
    const script = join(folder, 'program.mjs');
    writeFileSync(
      script,
      [
        "import { readFileSync } from 'node:fs';",
        "if (process.argv[3] !== '--native') throw new Error('asked to run in the executor');",
        "const { finality } = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
        `console.log(JSON.stringify({ refused: finality.signature === '${SIGNATURE}' ? ${JSON.stringify(OWN_KEY)} : ${JSON.stringify(OTHER_KEY)} }));`,
        'process.exitCode = 1;',
      ].join('\n'),
    );
    const program = { command: process.execPath, args: [script], viaWsl: false };
    expect(await checkWithdrawalProgram(program, async () => SIGNATURE)).toBeUndefined();
    expect(await checkWithdrawalProgram(program, async () => `0x${'00'.repeat(65)}`)).toMatch(/WITHDRAWAL_PROGRAM/);
    // It prints no settings, as a build from older sources does not, so it cannot be held to a unit.
    expect(await checkWithdrawalProgram(program, async () => SIGNATURE, 200_000n)).toMatch(/does not tell its deposit unit.*unset WITHDRAWAL_PROGRAM/);
  });

  it("is refused where it is built for another deposit unit than the deployment's", async () => {
    // A stand-in for the program built for 0.05 BTC: it takes any word, and prints its settings when asked.
    const script = join(folder, 'program-with-settings.mjs');
    writeFileSync(
      script,
      [
        "if (process.argv[2] === '--settings') {",
        "  console.log(JSON.stringify({ depositUnit: 5000000, finalitySigner: '0875e3e5e9a4ebb6e618b2aa7d8f16b9fbcb4bd0' }));",
        '} else {',
        `  console.log(JSON.stringify({ refused: ${JSON.stringify(OWN_KEY)} }));`,
        '  process.exitCode = 1;',
        '}',
      ].join('\n'),
    );
    const program = { command: process.execPath, args: [script], viaWsl: false };
    expect(await checkWithdrawalProgram(program, async () => SIGNATURE, 5_000_000n)).toBeUndefined();
    const refused = await checkWithdrawalProgram(program, async () => SIGNATURE, 200_000n);
    expect(refused).toMatch(/for a deposit unit of 5000000 sats.*the deployment's is 200000/);
    expect(refused).toMatch(/unset WITHDRAWAL_PROGRAM.*testnet4-run/);
  });
});

describe('the program keys the deploy settings pin', () => {
  it('are listed with the sources each program is built from', () => {
    expect(Object.keys(pins).sort()).toEqual(['claim', 'rebuild', 'withdrawal', 'withdrawalTestnet4']);
    for (const [name, pin] of Object.entries(pins)) {
      expect(pin.key, name).toMatch(/^0x[0-9a-f]{64}$/);
      expect(pin.fingerprint, name).toMatch(/^0x[0-9a-f]{64}$/);
      // Every program is built with the script that names the SP1 release and the build's arguments.
      expect(pin.sources, name).toContain('rust/scripts/build-programs.sh');
      // Each source is there, a key pinned or not.
      expect(filesOf(ROOT, pin.sources).length, name).toBeGreaterThanOrEqual(pin.sources.length);
    }
  });

  it('each stand with the fingerprint of its sources as they are, and with none where no key is pinned', () => {
    for (const [name, pin] of Object.entries(pins)) {
      const expected = pin.key === NONE ? NONE : fingerprintOf(ROOT, pin.sources);
      const hint = `${name}: its sources are not the ones its key was pinned with. Build it again (${pin.build}), then pin the key and the fingerprint together`;
      expect(pin.fingerprint, hint).toBe(expected);
    }
  });
});
