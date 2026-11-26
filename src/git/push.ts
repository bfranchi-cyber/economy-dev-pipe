import { gitFailure, gitOk, type GitResult } from './git.js';
import { featureBranchName, requireUnprotected, type Repo } from './repo.js';

const COMMIT_ID = /^[0-9a-f]{40,64}$/;

export interface PushOptions {
  /** Branches that must never be written, from config `git.protected`. */
  protectedBranches: readonly string[];
  /** The remote to push to, normally `origin`. */
  remote: string;
}

export type PushOutcome =
  | { status: 'pushed'; sha: string; ref: string }
  | { status: 'up-to-date'; sha: string; ref: string };

/**
 * The sha the remote holds for `ref`, from `git ls-remote` output, or undefined when it has none.
 * Each line is `<sha>\t<ref>`; only an exact ref name matches.
 */
function remoteShaFor(listing: string, ref: string): string | undefined {
  for (const line of listing.split('\n')) {
    const [sha, name] = line.trim().split('\t');
    if (name === ref && sha !== undefined) return sha;
  }
  return undefined;
}

/**
 * Pushes an exact commit to `refs/heads/agentflow/<KEY>` on the remote. This is the only push
 * primitive: it has no force option, and git refuses a non-fast-forward push on its own, which is
 * returned as E_GIT_FAILED with git's message. Pushing a SHA the remote already has changes
 * nothing.
 */
export async function pushFastForward(
  repo: Repo,
  sha: string,
  key: string,
  options: PushOptions,
): Promise<GitResult<PushOutcome>> {
  if (!COMMIT_ID.test(sha)) {
    return gitFailure('E_BAD_INPUT', `"${sha}" is not a commit id.`);
  }
  if (options.remote.length === 0 || options.remote.startsWith('-')) {
    return gitFailure('E_BAD_INPUT', `Remote name "${options.remote}" is not valid.`);
  }

  const branch = featureBranchName(key);
  const unprotected = requireUnprotected(branch, options.protectedBranches);
  if (!unprotected.ok) return unprotected;

  const ref = `refs/heads/${branch}`;
  const listing = await repo.run(['ls-remote', '--refs', options.remote, ref]);
  if (!listing.ok) return listing;
  if (remoteShaFor(listing.value, ref) === sha) {
    return gitOk({ status: 'up-to-date', sha, ref });
  }

  const pushed = await repo.run(['push', options.remote, `${sha}:${ref}`]);
  if (!pushed.ok) return pushed;
  return gitOk({ status: 'pushed', sha, ref });
}
