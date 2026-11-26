import type { ErrorCode } from '../engine/schemas.js';
import type { Environment } from '../run/env-profiles.js';
import { exec, type ExecOptions, type ExecResult } from '../run/exec.js';

/** A git outcome: the value, or a typed error carrying git's own message. */
export type GitResult<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; message: string };

export type ExecFunction = (
  argv: readonly [string, ...string[]],
  options: ExecOptions,
) => Promise<ExecResult>;

/** Pinned on every call so tree hashes do not depend on the user's line-ending config. */
const PINNED_GIT_CONFIG = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'] as const;

/** Total attempts for a git call that fails only because `index.lock` is held. */
export const INDEX_LOCK_ATTEMPTS = 5;

const GIT_TIMEOUT_MS = 60_000;
const INDEX_LOCK_BACKOFF_MS = 25;
const INDEX_LOCK_PATTERN = /index\.lock/;

export interface GitCall {
  cwd: string;
  args: readonly string[];
  /** Variables added to the base environment for this call only, for example GIT_INDEX_FILE. */
  environment?: Environment;
}

export type GitRunner = (call: GitCall) => Promise<GitResult<string>>;

export interface GitRunnerOptions {
  /** The process environment git runs in. Defaults to `process.env`. */
  environment?: Environment;
  timeoutMs?: number;
  exec?: ExecFunction;
  sleep?: (milliseconds: number) => Promise<void>;
}

export function gitOk<T>(value: T): GitResult<T> {
  return { ok: true, value };
}

export function gitFailure(code: ErrorCode, message: string): GitResult<never> {
  return { ok: false, code, message };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * The one runner for git. It runs `git` through `run.exec` with the `git` environment profile,
 * prepends the pinned config, and retries only `index.lock` contention with bounded backoff.
 */
export function createGitRunner(options: GitRunnerOptions = {}): GitRunner {
  const baseEnvironment = options.environment ?? process.env;
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const execute = options.exec ?? exec;
  const sleep = options.sleep ?? wait;

  return async ({ cwd, args, environment }) => {
    const argv: [string, ...string[]] = ['git', ...PINNED_GIT_CONFIG, ...args];
    const execOptions: ExecOptions = {
      cwd,
      timeoutMs,
      envProfile: 'git',
      env: { ...baseEnvironment, ...environment },
    };

    for (let attempt = 1; ; attempt += 1) {
      const result = await execute(argv, execOptions);
      if (result.timedOut) {
        return gitFailure('E_GIT_FAILED', `git timed out after ${timeoutMs} ms.`);
      }
      if (result.exitCode === 0) return gitOk(result.stdout);

      const message =
        result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.exitCode}.`;
      if (!INDEX_LOCK_PATTERN.test(result.stderr) || attempt >= INDEX_LOCK_ATTEMPTS) {
        return gitFailure('E_GIT_FAILED', message);
      }
      await sleep(INDEX_LOCK_BACKOFF_MS * 2 ** attempt);
    }
  };
}
