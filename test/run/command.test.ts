import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveCommand } from '../../src/run/command.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** The npm CLI shipped beside the running Node executable (Windows layout). */
const NPM_CLI = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
let project: string;
let shimDir: string;

async function writePackage(
  relativeDir: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<void> {
  const dir = join(project, 'node_modules', relativeDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

beforeAll(async () => {
  project = await mkdtemp(join(tmpdir(), 'agentflow-command-'));
  shimDir = join(project, 'bin');
  await mkdir(shimDir, { recursive: true });
  await writeFile(join(shimDir, 'fakecmd.cmd'), '@echo off\r\n');
  await writeFile(join(shimDir, 'fakeexe.exe'), '');
  await writePackage(
    'alpha',
    { name: 'alpha', bin: { alpha: './cli/alpha.js' } },
    { 'cli/alpha.js': '' },
  );
  await writePackage('beta', { name: 'beta', bin: './beta.js' }, { 'beta.js': '' });
  await writePackage(
    '@scope/gamma',
    { name: '@scope/gamma', bin: { gamma: './g.js' } },
    { 'g.js': '' },
  );
  await writePackage(
    'shared-one',
    { name: 'shared-one', bin: { shared: './s.js' } },
    { 's.js': '' },
  );
  await writePackage(
    'shared-two',
    { name: 'shared-two', bin: { shared: './s.js' } },
    { 's.js': '' },
  );
  await writePackage('evil', { name: 'evil', bin: { evil: '../outside.js' } });
  await writeFile(join(project, 'outside.js'), '');
  await writePackage('broken', { name: 'broken', bin: { broken: './missing.js' } });
});

afterAll(async () => {
  await rm(project, { recursive: true, force: true });
});

describe('run.command npx resolution', () => {
  it('resolves an installed npx bin to Node plus its package entry point, keeping trailing arguments', () => {
    const resolved = resolveCommand(['npx', 'alpha', '--flag', 'value'], {
      cwd: project,
      platform: 'win32',
    });

    expect(resolved).toEqual([
      process.execPath,
      join(project, 'node_modules', 'alpha', 'cli', 'alpha.js'),
      '--flag',
      'value',
    ]);
  });

  it('resolves a string-form bin through its package name and a scoped package bin by scanning node_modules', () => {
    expect(resolveCommand(['npx', 'beta'], { cwd: project })[1]).toBe(
      join(project, 'node_modules', 'beta', 'beta.js'),
    );
    expect(resolveCommand(['npx', 'gamma'], { cwd: project })[1]).toBe(
      join(project, 'node_modules', '@scope', 'gamma', 'g.js'),
    );
  });

  it('uses an explicit --package to pick between packages that expose the same bin', () => {
    const withLongFlag = resolveCommand(['npx', '--package=shared-two', 'shared'], {
      cwd: project,
    });
    const withShortFlag = resolveCommand(['npx', '-p', 'shared-one', 'shared', 'x'], {
      cwd: project,
    });

    expect(withLongFlag[1]).toBe(join(project, 'node_modules', 'shared-two', 's.js'));
    expect(withShortFlag).toEqual([
      process.execPath,
      join(project, 'node_modules', 'shared-one', 's.js'),
      'x',
    ]);
  });

  it('refuses an ambiguous bin, an unknown bin, a bin escaping its package and a missing entry', () => {
    expect(() => resolveCommand(['npx', 'shared'], { cwd: project })).toThrow(
      /E_UNRESOLVED_COMMAND.*--package/,
    );
    expect(() => resolveCommand(['npx', 'no-such-bin'], { cwd: project })).toThrow(
      /E_UNRESOLVED_COMMAND/,
    );
    expect(() => resolveCommand(['npx', 'evil'], { cwd: project })).toThrow(/E_UNRESOLVED_COMMAND/);
    expect(() => resolveCommand(['npx', 'broken'], { cwd: project })).toThrow(
      /E_UNRESOLVED_COMMAND/,
    );
  });

  it('passes direct executables through unchanged, as a copy, and finds node_modules in an ancestor of cwd', async () => {
    const direct: [string, ...string[]] = [process.execPath, '-e', 'process.exit(0)'];
    const nested = join(project, 'deep', 'nested');
    await mkdir(nested, { recursive: true });

    expect(resolveCommand(direct, { cwd: project })).toEqual(direct);
    expect(resolveCommand(['npx', 'alpha'], { cwd: nested })[1]).toBe(
      join(project, 'node_modules', 'alpha', 'cli', 'alpha.js'),
    );
  });

  it('refuses yarn, pnpm and corepack on win32 before any spawn, since their Windows entry is a shim', () => {
    for (const manager of ['yarn', 'pnpm', 'corepack', 'yarn.exe']) {
      expect(() =>
        resolveCommand([manager, '--version'], { cwd: project, platform: 'win32' }),
      ).toThrow(/E_UNRESOLVED_COMMAND/);
    }
  });

  it('refuses a Windows shim named without its extension when PATH resolves it to a .cmd file', () => {
    const pathEnv = { PATH: shimDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };

    expect(() =>
      resolveCommand(['fakecmd', '--flag'], { cwd: project, platform: 'win32', env: pathEnv }),
    ).toThrow(/E_UNRESOLVED_COMMAND.*shim/);
    expect(() =>
      resolveCommand([join(shimDir, 'fakecmd')], { cwd: project, platform: 'win32', env: pathEnv }),
    ).toThrow(/E_UNRESOLVED_COMMAND.*shim/);
    expect(() =>
      resolveCommand([join(shimDir, 'fakecmd.cmd')], {
        cwd: project,
        platform: 'win32',
        env: pathEnv,
      }),
    ).toThrow(/E_UNRESOLVED_COMMAND.*shim/);
  });

  it('keeps direct native executables and the running Node binary unchanged on win32', () => {
    const pathEnv = { PATH: shimDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const direct: [string, ...string[]] = [process.execPath, '-e', 'process.exit(0)'];

    expect(resolveCommand(direct, { cwd: project, platform: 'win32', env: pathEnv })).toEqual(
      direct,
    );
    expect(
      resolveCommand(['fakeexe', 'x'], { cwd: project, platform: 'win32', env: pathEnv }),
    ).toEqual(['fakeexe', 'x']);
  });

  it('resolves npm run to the Node executable plus the installed npm CLI, never to npm itself', () => {
    const resolved = resolveCommand(['npm', 'run', 'test'], { cwd: REPO_ROOT });

    expect(resolved[0]).toBe(process.execPath);
    expect(resolved[1]).toBe(NPM_CLI);
    expect(resolved.slice(2)).toEqual(['run', 'test']);
    expect(resolved).not.toContain('npm');
  });

  it('refuses npm with E_UNRESOLVED_COMMAND, before any spawn, when no npm CLI is installed', () => {
    const missing = join(project, 'no-such-npm', 'npm-cli.js');

    expect(() =>
      resolveCommand(['npm', 'run', 'test'], { cwd: project, npmCliCandidates: [missing] }),
    ).toThrow(/E_UNRESOLVED_COMMAND.*npm CLI/);
  });

  it('resolves the repository Vitest and refuses the repository tsc, which two installed packages both expose', () => {
    const vitest = resolveCommand(['npx', 'vitest', 'run'], { cwd: REPO_ROOT });

    expect(vitest).toEqual([
      process.execPath,
      join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
    ]);
    expect(() => resolveCommand(['npx', 'tsc', '--noEmit'], { cwd: REPO_ROOT })).toThrow(
      /E_UNRESOLVED_COMMAND/,
    );
  });
});
