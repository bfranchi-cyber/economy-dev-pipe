import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolEnvelope } from '../../src/engine/schemas.js';
import {
  authorizeToolCall,
  composeFramework,
  loadPersonas,
  resolveTierModels,
  type PersonaConfig,
} from '../../src/workspace/personas.js';

const directories: string[] = [];
const TEMPLATE_DIR = fileURLToPath(new URL('../../template/agentflow', import.meta.url));

const VALID_PERSONAS = [
  'base_prompt: prompts/_senior-base.md',
  'tiers:',
  '  cheap: [haiku-5.5, luna-6]',
  '  medium: [medium-model]',
  'personas:',
  '  conductor:',
  '    prompt: prompts/conductor.md',
  '    default: cheap',
  '    tools: [state_get, state_advance, gate_request, gate_confirm, start_ticket, stop_ticket, skip_ticket, subagent]',
  '  intake:',
  '    prompt: prompts/intake.md',
  '    default: cheap',
  '    tools: [bundle_get, doc_scaffold, ask_human, run_report]',
  '  implementer:',
  '    prompt: prompts/implementer.md',
  '    default: cheap',
  '    tools: [bundle_get, edit, read, search, run_tests, run_checks, commit_prepare, handoff_create, ask_human, run_report]',
  '',
].join('\n');

const VALID_FILES: Record<string, string> = {
  'personas.yml': VALID_PERSONAS,
  'prompts/_senior-base.md': 'Senior base.',
  'prompts/conductor.md': 'Conductor.',
  'prompts/intake.md': 'Intake.',
  'prompts/implementer.md': 'Implementer.',
};

/** Creates a repository root whose `.agentflow/` folder holds the given files. */
async function createRoot(files: Record<string, string> = VALID_FILES): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-personas-test-'));
  directories.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, '.agentflow', name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, 'utf8');
  }
  return root;
}

/** Narrows a successful envelope, failing the test with the refusal message otherwise. */
function requireOk<T>(envelope: ToolEnvelope<T>): T {
  if (!envelope.ok)
    throw new Error(`Expected ok, got ${envelope.error.code}: ${envelope.error.message}`);
  return envelope.data;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('loadPersonas', () => {
  it('loads prompts, tiers and tool allowlists from personas.yml', async () => {
    const config = requireOk(await loadPersonas(await createRoot()));

    expect(config.basePrompt).toEqual({ path: 'prompts/_senior-base.md', text: 'Senior base.' });
    expect(config.tiers).toEqual({ cheap: ['haiku-5.5', 'luna-6'], medium: ['medium-model'] });
    expect(config.personas.get('implementer')).toEqual({
      id: 'implementer',
      prompt: { path: 'prompts/implementer.md', text: 'Implementer.' },
      tier: 'cheap',
      tools: [
        'bundle_get',
        'edit',
        'read',
        'search',
        'run_tests',
        'run_checks',
        'commit_prepare',
        'handoff_create',
        'ask_human',
        'run_report',
      ],
    });
  });

  it('fails closed when personas.yml is absent instead of falling back to a built-in roster', async () => {
    const root = await createRoot({ 'prompts/_senior-base.md': 'Senior base.' });

    expect(await loadPersonas(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.yml') as string,
      },
    });
  });

  it('rejects unknown and missing fields and names the key path', async () => {
    const unknownKey = VALID_PERSONAS.replace(
      '    prompt: prompts/intake.md\n',
      '    prompt: prompts/intake.md\n    model: haiku-5.5\n',
    );
    const missingDefault = VALID_PERSONAS.replace(
      '    prompt: prompts/intake.md\n    default: cheap\n',
      '    prompt: prompts/intake.md\n',
    );

    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': unknownKey })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.intake.model') as string,
      },
    });
    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': missingDefault })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.intake.default') as string,
      },
    });
  });

  it('rejects a tier that tiers does not define and a model id that is still a placeholder', async () => {
    const undefinedTier = VALID_PERSONAS.replace(
      'default: cheap\n    tools: [bundle_get, doc',
      'default: senior\n    tools: [bundle_get, doc',
    );
    const placeholder = VALID_PERSONAS.replace(
      'medium: [medium-model]',
      'medium: [<medium-model-id>]',
    );

    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': undefinedTier })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.intake.default') as string,
      },
    });
    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': placeholder })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('tiers.medium') as string,
      },
    });
  });

  it('enforces the FR-40 tool rules: logical names only, Conductor-only tools, run tools and workspace limits', async () => {
    const intakeTools = 'tools: [bundle_get, doc_scaffold, ask_human, run_report]';
    const cases: Array<{ tools: string; expected: string }> = [
      {
        tools: 'tools: [bundle_get, doc_scaffold, ask_human, run_report, teleport]',
        expected: 'personas.intake.tools',
      },
      {
        tools: 'tools: [bundle_get, doc_scaffold, ask_human, run_report, stop_ticket]',
        expected: 'stop_ticket',
      },
      { tools: 'tools: [bundle_get, doc_scaffold, ask_human]', expected: 'run_report' },
      { tools: 'tools: [bundle_get, doc_scaffold, ask_human, run_report, edit]', expected: 'edit' },
    ];

    for (const { tools, expected } of cases) {
      const yaml = VALID_PERSONAS.replace(intakeTools, tools);
      expect(
        await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': yaml })),
      ).toMatchObject({
        ok: false,
        error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining(expected) as string },
      });
    }
  });

  it('rejects duplicate persona keys and prompt references that leave .agentflow or do not exist', async () => {
    const duplicate = `${VALID_PERSONAS}  intake:\n    prompt: prompts/intake.md\n    default: cheap\n    tools: [bundle_get, run_report]\n`;
    const escaping = VALID_PERSONAS.replace('prompt: prompts/intake.md', 'prompt: ../outside.md');
    const missingFiles: Record<string, string> = { ...VALID_FILES };
    delete missingFiles['prompts/intake.md'];

    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': duplicate })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.yml') as string,
      },
    });
    expect(
      await loadPersonas(await createRoot({ ...VALID_FILES, 'personas.yml': escaping })),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.intake.prompt') as string,
      },
    });
    expect(await loadPersonas(await createRoot(missingFiles))).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('personas.intake.prompt') as string,
      },
    });
  });

  it('packages the PRD roster as a template that fails closed until B9 writes real model ids', async () => {
    const root = await createRoot({});
    await cp(TEMPLATE_DIR, join(root, '.agentflow'), { recursive: true });

    expect(await loadPersonas(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('tiers.medium') as string,
      },
    });

    const yaml = await readFile(join(root, '.agentflow', 'personas.yml'), 'utf8');
    await writeFile(
      join(root, '.agentflow', 'personas.yml'),
      yaml.replace('<medium-model-id>', 'medium-model').replace('<high-model-id>', 'high-model'),
      'utf8',
    );
    const config = requireOk(await loadPersonas(root));

    expect([...config.personas.keys()].sort()).toEqual([
      'conductor',
      'curator',
      'escalation',
      'implementer',
      'intake',
      'planner',
      'refactorer',
      'reviewer',
      'synthesizer',
      'walkthrough',
    ]);
    expect(config.personas.get('planner')?.tier).toBe('medium');
    expect(config.personas.get('escalation')?.tier).toBe('high');
    expect(config.personas.has('developer')).toBe(false);
  });
});

describe('authorizeToolCall and composeFramework', () => {
  async function loadFixture(): Promise<PersonaConfig> {
    return requireOk(await loadPersonas(await createRoot()));
  }

  it('authorizes a tool only from the allowlist of the active Run persona', async () => {
    const config = await loadFixture();

    expect(authorizeToolCall(config, { persona: 'implementer' }, 'commit_prepare')).toMatchObject({
      ok: true,
    });
    expect(authorizeToolCall(config, { persona: 'intake' }, 'commit_prepare')).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
    expect(authorizeToolCall(config, { persona: 'missing' }, 'run_report')).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
    expect(authorizeToolCall(config, { persona: 'intake' }, 'not_a_tool')).toMatchObject({
      ok: false,
      error: { code: 'E_NOT_AUTHORIZED' },
    });
  });

  it('composes the framework text as the base prompt followed by the Persona prompt', async () => {
    const config = await loadFixture();

    expect(composeFramework(config, 'implementer')).toEqual({
      ok: true,
      data: 'Senior base.\n\nImplementer.',
    });
    expect(composeFramework(config, 'missing')).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT' },
    });
  });
});

describe('resolveTierModels (FR-39 project and local overrides)', () => {
  const NO_OVERRIDES = { tiers: {}, persona_tiers: {} };

  it('uses the personas.yml tiers when no override is configured', async () => {
    const config = requireOk(await loadPersonas(await createRoot()));

    const resolved = requireOk(resolveTierModels(config, NO_OVERRIDES));

    expect(resolved.personas.get('implementer')).toEqual({
      tier: 'cheap',
      models: ['haiku-5.5', 'luna-6'],
    });
  });

  it('applies tier-list and persona-tier overrides deterministically, replacing whole lists', async () => {
    const config = requireOk(await loadPersonas(await createRoot()));
    const settings = {
      tiers: { cheap: ['valid-model'] },
      persona_tiers: { implementer: 'medium' },
    };

    const first = requireOk(resolveTierModels(config, settings));
    const second = requireOk(resolveTierModels(config, settings));

    expect(first).toEqual(second);
    expect(first.tiers).toEqual({ cheap: ['valid-model'], medium: ['medium-model'] });
    expect(first.personas.get('implementer')).toEqual({ tier: 'medium', models: ['medium-model'] });
    expect(first.personas.get('intake')).toEqual({ tier: 'cheap', models: ['valid-model'] });
  });

  it('refuses an override for a persona that personas.yml does not define, and a persona tier no table defines', async () => {
    const config = requireOk(await loadPersonas(await createRoot()));

    expect(
      resolveTierModels(config, { tiers: {}, persona_tiers: { developer: 'cheap' } }),
    ).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining('developer') as string },
    });
    expect(
      resolveTierModels(config, { tiers: {}, persona_tiers: { intake: 'senior' } }),
    ).toMatchObject({
      ok: false,
      error: { code: 'E_CONFIG_INVALID', message: expect.stringContaining('senior') as string },
    });
  });

  it('fails explicitly with a placeholder message until the template model ids are configured', async () => {
    const root = await createRoot({});
    await cp(TEMPLATE_DIR, join(root, '.agentflow'), { recursive: true });

    expect(await loadPersonas(root)).toMatchObject({
      ok: false,
      error: {
        code: 'E_CONFIG_INVALID',
        message: expect.stringContaining('placeholder') as string,
      },
    });
  });
});
