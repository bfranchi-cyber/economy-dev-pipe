import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Environment } from '../../src/run/env-profiles.js';
import { exec } from '../../src/run/exec.js';

export const TEST_IDENTITY = { name: 'Test Identity', email: 'test@example.invalid' } as const;

/** A real git repository in the OS temp folder, with its own global and system config files. */
export interface TempGitRepo {
  /** The repository's working directory. */
  readonly root: string;
  /**
   * The environment every git call in this test runs with: the test identity from a temporary
   * global config, an empty temporary system config, and fake Jira and GitHub secrets that the
   * `git` environment profile must keep out of the child process.
   */
  readonly environment: Environment;
  /** Runs git in the repository and returns its stdout. Throws when git fails. */
  git(args: readonly string[]): Promise<string>;
  /** Writes a file under the repository, creating its folders. */
  writeFile(relativePath: string, content: string): Promise<void>;
  /** Removes the temporary directory and everything in it. */
  cleanup(): Promise<void>;
}

export interface TempGitRepoOptions {
  /** Whether to create one commit of README.md on `main`. Defaults to true. */
  initialCommit?: boolean;
}

const GLOBAL_CONFIG = `[user]
\tname = ${TEST_IDENTITY.name}
\temail = ${TEST_IDENTITY.email}
`;

export async function createTempGitRepo(options: TempGitRepoOptions = {}): Promise<TempGitRepo> {
  const base = await mkdtemp(join(tmpdir(), 'agentflow-git-'));
  const root = join(base, 'repo');
  const globalConfig = join(base, 'gitconfig-global');
  const systemConfig = join(base, 'gitconfig-system');
  await mkdir(root);
  await writeFile(globalConfig, GLOBAL_CONFIG);
  await writeFile(systemConfig, '');

  const environment: Environment = {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: systemConfig,
    JIRA_BASE_URL: 'https://jira.invalid',
    JIRA_EMAIL: 'test@example.invalid',
    JIRA_API_TOKEN: 'test-jira-secret',
    GITHUB_TOKEN: 'test-github-secret',
  };

  const repo: TempGitRepo = {
    root,
    environment,
    async git(args) {
      const result = await exec(['git', ...args], {
        cwd: root,
        timeoutMs: 60_000,
        envProfile: 'git',
        env: environment,
      });
      if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
      }
      return result.stdout;
    },
    async writeFile(relativePath, content) {
      const target = join(root, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    },
    async cleanup() {
      await rm(base, { recursive: true, force: true, maxRetries: 5 });
    },
  };

  await repo.git(['init', '-b', 'main']);
  if (options.initialCommit ?? true) {
    await repo.writeFile('README.md', '# Test repository\n');
    await repo.git(['add', 'README.md']);
    await repo.git(['commit', '-m', 'Initial commit']);
  }
  return repo;
}
