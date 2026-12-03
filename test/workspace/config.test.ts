import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/workspace/config.js';

const directories: string[] = [];

/** Creates a repository root whose `.agentflow/` folder holds the given files. */
async function createRoot(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-config-test-'));
  directories.push(root);
  await mkdir(join(root, '.agentflow'), { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(root, '.agentflow', name), contents, 'utf8');
  }
  return root;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('loadConfig', () => {
  it('returns the documented defaults when no config file exists', async () => {
    const root = await createRoot({});

    expect(await loadConfig(root)).toEqual({
      ok: true,
      data: {
        jira: { jql: 'assignee = currentUser() AND status = "In Execution"' },
        git: { base: 'main', protected: ['main', 'master', 'develop'] },
        checkpoint: { n: 3 },
        failures: { max: 20 },
        review: { bundle_tokens: { cheap: 8000 } },
        tiers: {},
        persona_tiers: {},
      },
    });
  });

  it('merges config.local.yml over config.yml and keeps the values it does not set', async () => {
    const root = await createRoot({
      'config.yml': 'git:\n  base: trunk\n  protected: [main]\n',
      'config.local.yml': 'git:\n  base: develop\n',
    });

    expect(await loadConfig(root)).toEqual({
      ok: true,
      data: {
        jira: { jql: 'assignee = currentUser() AND status = "In Execution"' },
        git: { base: 'develop', protected: ['main'] },
        checkpoint: { n: 3 },
        failures: { max: 20 },
        review: { bundle_tokens: { cheap: 8000 } },
        tiers: {},
        persona_tiers: {},
      },
    });
  });

  it('loads the Loop Checkpoint and failure limits, with the local layer winning', async () => {
    const root = await createRoot({
      'config.yml': 'checkpoint:\n  n: 5\nfailures:\n  max: 12\n',
      'config.local.yml': 'checkpoint:\n  n: 2\n',
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: true,
      data: { checkpoint: { n: 2 }, failures: { max: 12 } },
    });
  });

  it('loads the configured test runner and check commands as validated argv', async () => {
    const root = await createRoot({
      'config.yml': [
        'runner:',
        '  kind: vitest',
        '  version: 5.1.0',
        '  argv: [npx, vitest, run]',
        '  timeout_seconds: 600',
        'checks:',
        '  - { id: lint, kind: lint, argv: [npm, run, lint] }',
        '  - { id: types, kind: typecheck, argv: [npm, run, typecheck] }',
        '',
      ].join('\n'),
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: true,
      data: {
        runner: {
          kind: 'vitest',
          version: '5.1.0',
          argv: ['npx', 'vitest', 'run'],
          timeout_seconds: 600,
        },
        checks: [
          { id: 'lint', kind: 'lint', argv: ['npm', 'run', 'lint'] },
          { id: 'types', kind: 'typecheck', argv: ['npm', 'run', 'typecheck'] },
        ],
      },
    });
  });

  it('refuses argv that names a watch, reporter or output flag, or an executable other than npm or npx', async () => {
    const watchFlag = await createRoot({
      'config.yml':
        'runner:\n  kind: vitest\n  version: 5.1.0\n  argv: [npx, vitest, run, --watch]\n  timeout_seconds: 600\n',
    });
    const shellExecutable = await createRoot({
      'config.yml': 'checks:\n  - { id: lint, kind: lint, argv: [sh, -c, lint] }\n',
    });

    expect(await loadConfig(watchFlag)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('runner.argv') as string,
      },
    });
    expect(await loadConfig(shellExecutable)).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining('checks') as string },
    });
  });

  it('refuses a runner kind that has no parser yet, and a non-positive limit', async () => {
    const jest = await createRoot({
      'config.yml':
        'runner:\n  kind: jest\n  version: 29.0.0\n  argv: [npx, jest]\n  timeout_seconds: 600\n',
    });
    const zeroCheckpoint = await createRoot({ 'config.yml': 'checkpoint:\n  n: 0\n' });

    expect(await loadConfig(jest)).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID' },
    });
    expect(await loadConfig(zeroCheckpoint)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('checkpoint.n') as string,
      },
    });
  });

  it('accepts direct executables such as node, git and eslint, including an absolute Node entrypoint', async () => {
    const root = await createRoot({
      'config.yml': [
        'runner:',
        '  kind: vitest',
        '  version: 5.1.0',
        '  argv: [node, /opt/app/node_modules/vitest/vitest.mjs, run]',
        '  timeout_seconds: 600',
        'checks:',
        '  - { id: lint, kind: lint, argv: [eslint, .] }',
        '  - { id: status, kind: test, argv: [git, status] }',
        '',
      ].join('\n'),
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: true,
      data: {
        runner: { argv: ['node', '/opt/app/node_modules/vitest/vitest.mjs', 'run'] },
        checks: [
          { id: 'lint', argv: ['eslint', '.'] },
          { id: 'status', argv: ['git', 'status'] },
        ],
      },
    });
  });

  it('refuses every shell executable, by name or absolute path, as a check command', async () => {
    const shells = [
      ['sh', '-c', 'echo hi'],
      ['bash', '-lc', 'echo hi'],
      ['/bin/sh', '-c', 'echo hi'],
      ['cmd', '/c', 'dir'],
      ['C:\\Windows\\System32\\cmd.exe', '/c', 'dir'],
      ['powershell', '-Command', 'dir'],
      ['pwsh', '-c', 'dir'],
    ];

    for (const argv of shells) {
      const root = await createRoot({
        'config.yml': `checks:\n  - { id: lint, kind: lint, argv: ${JSON.stringify(argv)} }\n`,
      });
      expect(await loadConfig(root), argv.join(' ')).toMatchObject({
        ok: false,
        error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining('checks') as string },
      });
    }
  });

  it('refuses NUL bytes, non-string and empty arguments, and an empty argv', async () => {
    const cases = [
      'checks:\n  - { id: lint, kind: lint, argv: [node, "a\\0b"] }\n',
      'checks:\n  - { id: lint, kind: lint, argv: [node, 1] }\n',
      'checks:\n  - { id: lint, kind: lint, argv: [node, ""] }\n',
      'checks:\n  - { id: lint, kind: lint, argv: [] }\n',
    ];

    for (const yaml of cases) {
      const root = await createRoot({ 'config.yml': yaml });
      expect(await loadConfig(root), yaml).toMatchObject({
        ok: false,
        error: { code: 'E_CONFIG_INVALID' },
      });
    }
  });

  it('refuses reserved test flags written in the --flag=value form too', async () => {
    const root = await createRoot({
      'config.yml':
        'runner:\n  kind: vitest\n  version: 5.1.0\n  argv: [node, vitest.mjs, run, --reporter=json]\n  timeout_seconds: 600\n',
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('runner.argv') as string,
      },
    });
  });

  it('merges tier and persona-tier overrides: the local layer replaces a whole tier list, and nothing is concatenated', async () => {
    const root = await createRoot({
      'config.yml': 'tiers:\n  cheap: [alpha-1, beta-2]\npersona_tiers:\n  implementer: medium\n',
      'config.local.yml': 'tiers:\n  cheap: [gamma-3]\n',
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: true,
      data: { tiers: { cheap: ['gamma-3'] }, persona_tiers: { implementer: 'medium' } },
    });
  });

  it('refuses a placeholder or non-opaque model id in a tier override, naming the key', async () => {
    const placeholder = await createRoot({ 'config.yml': 'tiers:\n  high: ["<high-model-id>"]\n' });
    const spaced = await createRoot({ 'config.yml': 'tiers:\n  high: ["two words"]\n' });

    expect(await loadConfig(placeholder)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('placeholder') as string,
      },
    });
    expect(await loadConfig(spaced)).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining('tiers.high') as string },
    });
  });

  it('merges Review Bundle budgets per Tier, the local layer replacing only the Tier it names', async () => {
    const root = await createRoot({
      'config.yml': 'review:\n  bundle_tokens:\n    cheap: 6000\n    medium: 12000\n',
      'config.local.yml': 'review:\n  bundle_tokens:\n    cheap: 4000\n',
    });

    expect(await loadConfig(root)).toMatchObject({
      ok: true,
      data: { review: { bundle_tokens: { cheap: 4000, medium: 12000 } } },
    });
  });

  it('refuses a non-positive or non-integer Review Bundle budget, naming the key', async () => {
    const zero = await createRoot({ 'config.yml': 'review:\n  bundle_tokens:\n    cheap: 0\n' });
    const fractional = await createRoot({
      'config.yml': 'review:\n  bundle_tokens:\n    medium: 1.5\n',
    });

    expect(await loadConfig(zero)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('review.bundle_tokens.cheap') as string,
      },
    });
    expect(await loadConfig(fractional)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('review.bundle_tokens.medium') as string,
      },
    });
  });

  it('refuses a Review Bundle tier name that is not a tier name, and an unknown key under review', async () => {
    const badTier = await createRoot({
      'config.yml': 'review:\n  bundle_tokens:\n    Cheap: 100\n',
    });
    const unknownKey = await createRoot({
      'config.yml': 'review:\n  bundle_tokens:\n    cheap: 100\n  limit: 2\n',
    });

    expect(await loadConfig(badTier)).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID' },
    });
    expect(await loadConfig(unknownKey)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('review.limit') as string,
      },
    });
  });

  it('rejects an unknown key with E_CONFIG_INVALID naming the file and the key', async () => {
    const root = await createRoot({ 'config.yml': 'jira:\n  jql: "project = X"\n  board: 1\n' });

    expect(await loadConfig(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('config.yml') as string,
      },
    });
    expect(await loadConfig(root)).toMatchObject({
      error: { message: expect.stringContaining('jira.board') as string },
    });
  });

  it('refuses a secret written in a config file and never echoes its value', async () => {
    const root = await createRoot({
      'config.local.yml': 'jira:\n  api_token: hunter2\n',
    });

    const result = await loadConfig(root);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('jira.api_token') as string,
      },
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('rejects a value of the wrong type and names the key', async () => {
    const root = await createRoot({ 'config.yml': 'git:\n  protected: main\n' });

    expect(await loadConfig(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('git.protected') as string,
      },
    });
  });

  it('reports YAML that cannot be parsed as E_CONFIG_INVALID naming the file', async () => {
    const root = await createRoot({ 'config.yml': 'jira: [unclosed\n' });

    expect(await loadConfig(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('config.yml') as string,
      },
    });
  });
});
