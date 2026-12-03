import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitRunner } from '../../src/git/git.js';
import { createRepo, type Repo } from '../../src/git/repo.js';
import { createDocTools } from '../../src/tools/doc.js';
import { createHandoffTools } from '../../src/tools/handoff.js';
import { createRunTools } from '../../src/tools/run.js';
import { createTicketTools } from '../../src/tools/ticket.js';
import type { StageRunners } from '../../src/tools/chain.js';
import type { InternalSeams } from '../../src/tools/ticket.js';
import { createTempGitRepo, type TempGitRepo } from './git-repo.js';
import { FakeTicketSource } from './ticket-harness.js';

/** The project's installed Vitest 5.1.0 entry point, run with node so no shell is involved. */
export const VITEST_ENTRY = fileURLToPath(
  new URL('../../node_modules/vitest/vitest.mjs', import.meta.url),
);

export const ACCEPTANCE_REPO_ID = 'acceptance-repo';
export const ACCEPTANCE_BOOT_ID = 'boot-acceptance';
export const ACCEPTANCE_KEY = 'PROJ-1';

/** Wired tool surfaces of one temporary repository, the way bin/mcp-server.ts wires them. */
export interface AcceptanceWorkspace {
  readonly repo: TempGitRepo;
  readonly home: string;
  readonly gitRepo: Repo;
  readonly ticket: ReturnType<typeof createTicketTools>;
  readonly run: ReturnType<typeof createRunTools>;
  readonly doc: ReturnType<typeof createDocTools>;
  readonly handoff: ReturnType<typeof createHandoffTools>;
  cleanup(): Promise<void>;
}

/**
 * What a demo adds to the acceptance configuration. `profile: 'validate'` is the B7 profile: the reviewer and
 * synthesizer Personas (read-only tool sets), a high Tier, and handoff_create on the Goal Personas.
 * `reviewBundleTokens` is the Reviewer Tier's Review Bundle budget, small enough to split a Goal by file.
 */
export interface AcceptanceOptions {
  readonly profile?: 'validate';
  readonly reviewBundleTokens?: number;
}

const PERSONA_TOOLS = ['bundle_get', 'doc_scaffold', 'ask_human', 'run_report'] as const;
const READ_ONLY_PERSONA_TOOLS = ['bundle_get', 'run_report'] as const;
const EXECUTOR_TOOLS = [
  'bundle_get',
  'edit',
  'read',
  'search',
  'run_tests',
  'run_checks',
  'commit_prepare',
  'ask_human',
  'run_report',
] as const;

/** YAML is a superset of JSON, so the configuration is written as JSON text and parsed by the real loader. */
function acceptanceConfig(options: AcceptanceOptions): string {
  const node = process.execPath;
  const review =
    options.reviewBundleTokens === undefined
      ? {}
      : { review: { bundle_tokens: { cheap: options.reviewBundleTokens } } };
  return `${JSON.stringify(
    {
      runner: {
        kind: 'vitest',
        version: '5.1.0',
        argv: [node, VITEST_ENTRY, 'run'],
        timeout_seconds: 120,
      },
      checks: [
        { id: 'lint', kind: 'lint', argv: [node, '-e', 'process.exit(0)'] },
        { id: 'typecheck', kind: 'typecheck', argv: [node, '-e', 'process.exit(0)'] },
        { id: 'test', kind: 'test', argv: [node, VITEST_ENTRY, 'run'] },
      ],
      ...review,
    },
    null,
    2,
  )}\n`;
}

/** The Personas of the acceptance repository; the B7 profile adds the validate Personas and handoff_create. */
function acceptancePersonas(options: AcceptanceOptions): string {
  const b7 = options.profile === 'validate';
  const goalTools = b7 ? [...EXECUTOR_TOOLS, 'handoff_create'] : [...EXECUTOR_TOOLS];
  return `${JSON.stringify(
    {
      base_prompt: 'prompts/_senior-base.md',
      tiers: b7
        ? { cheap: ['model-cheap-test'], medium: ['model-medium-test'], high: ['model-high-test'] }
        : { cheap: ['model-cheap-test'] },
      personas: {
        intake: { prompt: 'prompts/intake.md', default: 'cheap', tools: [...PERSONA_TOOLS] },
        planner: { prompt: 'prompts/planner.md', default: 'cheap', tools: [...PERSONA_TOOLS] },
        implementer: { prompt: 'prompts/implementer.md', default: 'cheap', tools: goalTools },
        refactorer: { prompt: 'prompts/refactorer.md', default: 'cheap', tools: goalTools },
        escalation: {
          prompt: 'prompts/escalation.md',
          default: b7 ? 'high' : 'cheap',
          tools: goalTools,
        },
        reviewer: {
          prompt: 'prompts/reviewer.md',
          default: 'cheap',
          tools: [...READ_ONLY_PERSONA_TOOLS],
        },
        synthesizer: {
          prompt: 'prompts/synthesizer.md',
          default: b7 ? 'medium' : 'cheap',
          tools: [...READ_ONLY_PERSONA_TOOLS],
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** Vitest finds its tests without importing `vitest`, because the temporary repository has no node_modules. */
const VITEST_CONFIG = `export default { test: { globals: true, environment: 'node', include: ['test/**/*.test.mjs'] } };\n`;

/**
 * A temporary git repository on main with a committed project and an untracked `.agentflow/` folder that
 * holds the real runner, checks, personas and prompts. Nothing here touches the developer's project.
 */
export async function prepareAcceptanceRepo(options: AcceptanceOptions = {}): Promise<TempGitRepo> {
  const repo = await createTempGitRepo();
  try {
    // The deployment .gitignore: the pipeline folder is git-ignored (FR-43), so it is never tracked.
    await repo.writeFile('.gitignore', 'node_modules/\n.agentflow/\n');
    await repo.writeFile('vitest.config.mjs', VITEST_CONFIG);
    await repo.writeFile('.agentflow/config.yml', acceptanceConfig(options));
    await repo.writeFile('.agentflow/personas.yml', acceptancePersonas(options));
    for (const name of [
      '_senior-base',
      'intake',
      'planner',
      'implementer',
      'refactorer',
      'escalation',
      'reviewer',
      'synthesizer',
    ]) {
      await repo.writeFile(`.agentflow/prompts/${name}.md`, `# ${name}\n`);
    }
    // The pipeline folder stays untracked: Snapshots exclude it (FR-43), so only project files are committed.
    await repo.git(['add', '.gitignore', 'vitest.config.mjs']);
    await repo.git(['commit', '-m', 'Acceptance setup']);
    return repo;
  } catch (error) {
    await repo.cleanup();
    throw error;
  }
}

/**
 * A real temporary repository with the AgentFlow configuration files, and the same tool wiring the MCP
 * server builds. The repository, its git configuration and the AgentFlow home are all temporary.
 */
export async function createAcceptanceWorkspace(
  stageRunners?: StageRunners,
  internal?: InternalSeams,
  options: AcceptanceOptions = {},
): Promise<AcceptanceWorkspace> {
  const repo = await prepareAcceptanceRepo(options);
  const home = await mkdtemp(join(tmpdir(), 'agentflow-acceptance-home-'));
  try {
    const source = new FakeTicketSource();
    source.add(ACCEPTANCE_KEY);
    let sequence = 0;
    const ids = () => `R-${++sequence}`;
    const now = () => '2026-12-01T10:00:00.000Z';
    const gitRepo = createRepo(repo.root, createGitRunner({ environment: repo.environment }));
    const ticket = createTicketTools({
      home,
      ...(stageRunners === undefined ? {} : { stageRunners }),
      ...(internal === undefined ? {} : { internal }),
      repoId: ACCEPTANCE_REPO_ID,
      bootId: ACCEPTANCE_BOOT_ID,
      workspaceRoot: repo.root,
      source,
      gitEnvironment: repo.environment,
      now,
      ids,
    });
    const run = createRunTools({
      home,
      repoId: ACCEPTANCE_REPO_ID,
      bootId: ACCEPTANCE_BOOT_ID,
      workspaceRoot: repo.root,
      repo: gitRepo,
      now,
    });
    const doc = createDocTools({
      home,
      repoId: ACCEPTANCE_REPO_ID,
      bootId: ACCEPTANCE_BOOT_ID,
      workspaceRoot: repo.root,
      now,
    });
    const handoff = createHandoffTools({
      home,
      repoId: ACCEPTANCE_REPO_ID,
      bootId: ACCEPTANCE_BOOT_ID,
      workspaceRoot: repo.root,
      repo: gitRepo,
      now,
    });
    return {
      repo,
      home,
      gitRepo,
      ticket,
      run,
      doc,
      handoff,
      cleanup: async () => {
        await repo.cleanup();
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (error) {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}
