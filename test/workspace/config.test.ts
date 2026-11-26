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
