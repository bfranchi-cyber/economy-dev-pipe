import { parse } from 'yaml';
import { z } from 'zod';
import { fail, ok, type ToolEnvelope } from '../engine/schemas.js';
import { firstLine, readAgentflowFile } from './agentflow-file.js';
import { ModelIdSchema, PERSONA_NAME, TIER_NAME, type TierSettings } from './config.js';

/** The closed vocabulary of logical tool names a Persona allowlist may use (FR-40); host names map elsewhere. */
export const LOGICAL_TOOLS = [
  'state_get',
  'state_advance',
  'gate_request',
  'gate_confirm',
  'start_ticket',
  'stop_ticket',
  'skip_ticket',
  'subagent',
  'bundle_get',
  'doc_scaffold',
  'ask_human',
  'run_report',
  'edit',
  'read',
  'search',
  'run_tests',
  'run_checks',
  'commit_prepare',
  'handoff_create',
] as const;

export type LogicalTool = (typeof LOGICAL_TOOLS)[number];

export interface PromptFile {
  readonly path: string;
  readonly text: string;
}

export interface Persona {
  readonly id: string;
  readonly prompt: PromptFile;
  /** The Tier name; the models it lists are resolved from `PersonaConfig.tiers`. */
  readonly tier: string;
  readonly tools: readonly LogicalTool[];
}

export interface PersonaConfig {
  readonly basePrompt: PromptFile;
  readonly tiers: Readonly<Record<string, readonly string[]>>;
  readonly personas: ReadonlyMap<string, Persona>;
}

const PERSONAS_FILE = 'personas.yml';
const CONDUCTOR = 'conductor';

/** Tools only the Conductor may hold; no Run Persona can call them. */
const CONDUCTOR_ONLY: ReadonlySet<LogicalTool> = new Set([
  'state_get',
  'state_advance',
  'gate_request',
  'gate_confirm',
  'start_ticket',
  'stop_ticket',
  'skip_ticket',
  'subagent',
]);

const WORKSPACE_TOOLS: readonly LogicalTool[] = ['edit', 'read', 'search'];
const EXECUTION_TOOLS: readonly LogicalTool[] = ['run_tests', 'run_checks', 'commit_prepare'];

/** FR-40: which Personas must not hold which tools. Keyed by persona name, checked after the schema. */
const FORBIDDEN_TOOLS: Readonly<Record<string, readonly LogicalTool[]>> = {
  intake: ['edit', ...EXECUTION_TOOLS],
  planner: ['edit', ...EXECUTION_TOOLS],
  reviewer: [...WORKSPACE_TOOLS, ...EXECUTION_TOOLS],
  synthesizer: [...WORKSPACE_TOOLS, ...EXECUTION_TOOLS],
};

const PROMPT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*\.md$/;

function isInsideAgentflow(path: string): boolean {
  return PROMPT_PATH.test(path) && !path.split('/').includes('..');
}

const PROMPT_PATH_MESSAGE = 'must be a relative .md path inside .agentflow';

const PersonaEntrySchema = z
  .object({
    prompt: z.string().refine(isInsideAgentflow, PROMPT_PATH_MESSAGE),
    default: z.string().regex(TIER_NAME, 'must name a tier'),
    tools: z.array(z.enum(LOGICAL_TOOLS)),
  })
  .strict();

const PersonasFileSchema = z
  .object({
    base_prompt: z.string().refine(isInsideAgentflow, PROMPT_PATH_MESSAGE),
    tiers: z.record(
      z.string().regex(TIER_NAME, 'must be a tier name'),
      z.array(ModelIdSchema).min(1),
    ),
    personas: z.record(
      z.string().regex(PERSONA_NAME, 'must be a persona name'),
      PersonaEntrySchema,
    ),
  })
  .strict();
type PersonasFile = z.infer<typeof PersonasFileSchema>;

/**
 * Loads `<root>/.agentflow/personas.yml` strictly and reads every prompt it names.
 * A missing or invalid file, an unknown or missing key, a Tier with no models, a tool outside the
 * logical vocabulary, a FR-40 rule breach or a prompt that is missing fails closed with
 * `E_CONFIG_INVALID` naming the key. There is no built-in roster to fall back to.
 */
export async function loadPersonas(root: string): Promise<ToolEnvelope<PersonaConfig>> {
  const text = await readAgentflowFile(root, PERSONAS_FILE);
  if (text === undefined) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `.agentflow/${PERSONAS_FILE} is missing; personas are required`,
    });
  }

  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `.agentflow/${PERSONAS_FILE} is not valid YAML: ${firstLine(error)}`,
    });
  }

  const parsed = PersonasFileSchema.safeParse(document);
  if (!parsed.success) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: parsed.error.issues.map(describeIssue).join('; '),
    });
  }

  const problems = ruleProblems(parsed.data);
  if (problems.length > 0) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: problems.map((problem) => `${PERSONAS_FILE}: ${problem}`).join('; '),
    });
  }

  return readPrompts(root, parsed.data);
}

/** The allowlist check the runtime uses: the Persona comes from the active Run record, never from a tool argument. */
export function authorizeToolCall(
  config: PersonaConfig,
  activeRun: { readonly persona: string },
  tool: string,
): ToolEnvelope<{ readonly persona: string; readonly tool: LogicalTool }> {
  const persona = config.personas.get(activeRun.persona);
  const allowed = persona?.tools.find((candidate) => candidate === tool);
  if (persona === undefined || allowed === undefined) {
    return fail({
      code: 'E_NOT_AUTHORIZED',
      message: `${tool} is not in the tool allowlist of persona ${activeRun.persona}`,
    });
  }
  return ok({ persona: persona.id, tool: allowed });
}

export interface ResolvedPersona {
  readonly tier: string;
  readonly models: readonly string[];
}

export interface ResolvedTiers {
  readonly tiers: Readonly<Record<string, readonly string[]>>;
  readonly personas: ReadonlyMap<string, ResolvedPersona>;
}

/**
 * FR-39 resolution, applied in this fixed order: personas.yml is the base; the config layers (already
 * merged, local over project) replace a tier's model list or a Persona's Tier name as a whole, never by
 * concatenation. The result is the same for the same inputs. Unknown Personas, and Tiers no table
 * defines, fail with `E_CONFIG_INVALID` naming the value. Model ids are returned as opaque strings.
 */
export function resolveTierModels(
  config: PersonaConfig,
  settings: TierSettings,
): ToolEnvelope<ResolvedTiers> {
  for (const id of Object.keys(settings.persona_tiers)) {
    if (!config.personas.has(id)) {
      return fail({
        code: 'E_CONFIG_INVALID',
        message: `persona_tiers names persona ${id}, which personas.yml does not define`,
      });
    }
  }

  const tiers: Record<string, readonly string[]> = { ...config.tiers, ...settings.tiers };
  const personas = new Map<string, ResolvedPersona>();
  for (const persona of config.personas.values()) {
    const override = Object.hasOwn(settings.persona_tiers, persona.id)
      ? settings.persona_tiers[persona.id]
      : undefined;
    const tier = override ?? persona.tier;
    const models = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined;
    if (models === undefined) {
      return fail({
        code: 'E_CONFIG_INVALID',
        message: `persona ${persona.id} resolves to tier ${tier}, which no tiers table defines`,
      });
    }
    personas.set(persona.id, { tier, models });
  }
  return ok({ tiers, personas });
}

/** The framework text for a Persona: the base prompt, then the Persona's own prompt. */
export function composeFramework(config: PersonaConfig, personaId: string): ToolEnvelope<string> {
  const persona = config.personas.get(personaId);
  if (persona === undefined) {
    return fail({ code: 'E_BAD_INPUT', message: `no persona named ${personaId} in personas.yml` });
  }
  return ok(`${config.basePrompt.text}\n\n${persona.prompt.text}`);
}

async function readPrompts(root: string, file: PersonasFile): Promise<ToolEnvelope<PersonaConfig>> {
  const basePrompt = await readPrompt(root, file.base_prompt, 'base_prompt');
  if (!basePrompt.ok) return basePrompt;

  const personas = new Map<string, Persona>();
  for (const [id, entry] of Object.entries(file.personas)) {
    const prompt = await readPrompt(root, entry.prompt, `personas.${id}.prompt`);
    if (!prompt.ok) return prompt;
    personas.set(id, { id, prompt: prompt.data, tier: entry.default, tools: entry.tools });
  }
  return ok({ basePrompt: basePrompt.data, tiers: file.tiers, personas });
}

async function readPrompt(
  root: string,
  path: string,
  key: string,
): Promise<ToolEnvelope<PromptFile>> {
  const text = await readAgentflowFile(root, path);
  if (text === undefined) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `${PERSONAS_FILE}: ${key} refers to missing file ${path}`,
    });
  }
  return ok({ path, text });
}

/** Cross-field rules the schema cannot express: Tier references, and the FR-40 tool rules. */
function ruleProblems(file: PersonasFile): string[] {
  const problems: string[] = [];
  for (const [id, entry] of Object.entries(file.personas)) {
    const at = `personas.${id}`;
    if (!Object.hasOwn(file.tiers, entry.default)) {
      problems.push(`${at}.default names tier "${entry.default}", which tiers does not define`);
    }
    problems.push(...toolProblems(id, entry.tools));
  }
  return problems;
}

function toolProblems(id: string, tools: readonly LogicalTool[]): string[] {
  if (id === CONDUCTOR) return [];
  const at = `personas.${id}.tools`;
  const problems: string[] = [];
  for (const tool of tools) {
    if (CONDUCTOR_ONLY.has(tool))
      problems.push(`${at} lists ${tool}, which is reserved to the conductor`);
  }
  for (const required of ['bundle_get', 'run_report'] as const) {
    if (!tools.includes(required)) problems.push(`${at} must list ${required}`);
  }
  for (const forbidden of FORBIDDEN_TOOLS[id] ?? []) {
    if (tools.includes(forbidden)) problems.push(`${at} must not list ${forbidden} (FR-40)`);
  }
  return problems;
}

function describeIssue(issue: z.ZodError['issues'][number]): string {
  const dotted = issue.path.map(String).join('.');
  if (issue.code === 'unrecognized_keys') {
    return issue.keys
      .map(
        (key) =>
          `${PERSONAS_FILE}: ${[dotted, key].filter((part) => part !== '').join('.')} is not a known key`,
      )
      .join('; ');
  }
  return `${PERSONAS_FILE}: ${dotted || '(file)'} ${issue.message}`;
}
