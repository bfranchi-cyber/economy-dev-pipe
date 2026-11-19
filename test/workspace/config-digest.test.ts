import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';

const directories: string[] = [];

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agentflow-config-digest-test-'));
  directories.push(directory);
  return directory;
}

/** Writes files by workspace-relative `/` path, creating folders as needed. */
async function writeFixture(workspace: string, files: Record<string, string>): Promise<void> {
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(workspace, ...path.split('/'));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, contents, 'utf8');
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('configuration digest', () => {
  it('hashes the specified config files with normalized relative paths and exact bytes', async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, '.agentflow', 'tools'), { recursive: true });
    await mkdir(join(workspace, '.agentflow', 'prompts'), { recursive: true });
    await writeFile(join(workspace, '.agentflow', 'config.yml'), 'name: app\n', 'utf8');
    await writeFile(join(workspace, '.agentflow', 'tools', 'build.yml'), 'run: test\n', 'utf8');
    await writeFile(join(workspace, '.agentflow', 'prompts', 'review.md'), 'Review.\n', 'utf8');
    await writeFile(join(workspace, '.agentflow', 'ignored.txt'), 'not included', 'utf8');

    const digest = await calculateConfigDigest(workspace);

    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await calculateConfigDigest(workspace)).toBe(digest);
  });

  it('changes when an included file changes, is added, or is removed', async () => {
    const workspace = await createWorkspace();
    const config = join(workspace, '.agentflow', 'config.yml');
    await mkdir(join(workspace, '.agentflow'), { recursive: true });
    await writeFile(config, 'line: one\n', 'utf8');
    const initial = await calculateConfigDigest(workspace);

    await writeFile(config, 'line: two\n', 'utf8');
    const changed = await calculateConfigDigest(workspace);
    await writeFile(join(workspace, '.agentflow', 'personas.yml'), 'name: reviewer\n', 'utf8');
    const added = await calculateConfigDigest(workspace);
    await rm(config);
    const removed = await calculateConfigDigest(workspace);

    expect(new Set([initial, changed, added, removed]).size).toBe(4);
  });

  it('returns a stable digest for an absent config folder and preserves CRLF bytes', async () => {
    const workspace = await createWorkspace();
    const absent = await calculateConfigDigest(workspace);
    expect(await calculateConfigDigest(workspace)).toBe(absent);
    await mkdir(join(workspace, '.agentflow'), { recursive: true });
    const file = join(workspace, '.agentflow', 'config.yml');
    await writeFile(file, Buffer.from('line: one\r\n'));
    const crlf = await calculateConfigDigest(workspace);
    await writeFile(file, Buffer.from('line: one\n'));

    expect(await calculateConfigDigest(workspace)).not.toBe(crlf);
  });

  it('ignores files outside the FR-10 set and includes tools YAML, prompts and templates', async () => {
    const workspace = await createWorkspace();
    await writeFixture(workspace, {
      '.agentflow/config.yml': 'name: app\n',
      '.agentflow/tools/build.yml': 'run: test\n',
      '.agentflow/prompts/review.md': 'Review.\n',
      '.agentflow/templates/spec.md': 'Spec.\n',
    });
    const baseline = await calculateConfigDigest(workspace);

    await writeFixture(workspace, {
      '.agentflow/ignored.txt': 'outside the set',
      '.agentflow/tools/notes.txt': 'not YAML',
    });
    expect(await calculateConfigDigest(workspace)).toBe(baseline);

    for (const path of [
      '.agentflow/tools/build.yml',
      '.agentflow/prompts/review.md',
      '.agentflow/templates/spec.md',
    ]) {
      const before = await calculateConfigDigest(workspace);
      await writeFixture(workspace, { [path]: 'changed\n' });
      expect(await calculateConfigDigest(workspace), path).not.toBe(before);
    }
  });

  it('is SHA-256 over code-unit-sorted paths and their exact bytes', async () => {
    const workspace = await createWorkspace();
    // Code-unit order puts 'B.md' before 'a.md'; locale collation would reverse them.
    const files: Array<[string, string]> = [
      ['.agentflow/config.yml', 'name: app\r\n'],
      ['.agentflow/prompts/a.md', 'lower\n'],
      ['.agentflow/prompts/B.md', 'upper\n'],
    ];
    await writeFixture(workspace, Object.fromEntries(files));

    // The digest is stored in record.yml, so this framing (path, NUL, bytes, NUL) is a contract.
    const expected = createHash('sha256');
    for (const [path, bytes] of [files[0], files[2], files[1]] as Array<[string, string]>) {
      expected.update(path, 'utf8').update('\0', 'utf8').update(bytes, 'utf8').update('\0', 'utf8');
    }

    expect(await calculateConfigDigest(workspace)).toBe(expected.digest('hex'));
  });

  it('gives the same digest for the same files whatever order they were written in', async () => {
    const forward = await createWorkspace();
    const reverse = await createWorkspace();
    const fixtures = {
      '.agentflow/config.yml': 'name: app\n',
      '.agentflow/prompts/a.md': 'lower\n',
      '.agentflow/prompts/B.md': 'upper\n',
      '.agentflow/templates/spec.md': 'Spec.\n',
    };
    await writeFixture(forward, fixtures);
    await writeFixture(reverse, Object.fromEntries(Object.entries(fixtures).reverse()));

    expect(await calculateConfigDigest(reverse)).toBe(await calculateConfigDigest(forward));
  });
});
