import { parse } from 'yaml';
import { z } from 'zod';
import { fail, ok, type ToolEnvelope } from '../engine/schemas.js';
import { firstLine, readAgentflowFile } from './agentflow-file.js';

export const RUNNER_KINDS = ['vitest'] as const;
export const CHECK_KINDS = ['lint', 'typecheck', 'format', 'test'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** The test runner the server invokes; the runner appends its own JSON reporter flags. */
export interface RunnerConfig {
  readonly kind: (typeof RUNNER_KINDS)[number];
  readonly version: string;
  readonly argv: readonly string[];
  readonly timeout_seconds: number;
}

/** One configured Check command, run as argv with no shell. */
export interface CheckConfig {
  readonly id: string;
  readonly kind: CheckKind;
  readonly argv: readonly string[];
}

/** The settings the Ticket, Git, Run and Check tools read. Later Bolts extend this shape. */
export interface AgentflowConfig {
  jira: { jql: string };
  git: { base: string; protected: string[] };
  checkpoint: { n: number };
  failures: { max: number };
  /** Review Bundle size cap in tokens, per Reviewer Tier name (FR-22); a Tier with no entry is refused. */
  review: { bundle_tokens: Record<string, number> };
  /** Absent until configured; the tools that need it refuse with E_CONFIG_INVALID. */
  runner?: RunnerConfig;
  /** Absent until configured; the tools that need it refuse with E_CONFIG_INVALID. */
  checks?: CheckConfig[];
  /** Tier name to model ids. A layer replaces a tier's whole list; lists are never concatenated. */
  tiers: Record<string, string[]>;
  /** Persona id to Tier name, overriding the Tier that personas.yml gives that Persona. */
  persona_tiers: Record<string, string>;
}

/** The tier overrides the config layers contribute; `resolveTierModels` applies them over personas.yml. */
export type TierSettings = Pick<AgentflowConfig, 'tiers' | 'persona_tiers'>;

const POSITIVE_INTEGER = z.number().int().positive();

/** Flags that would change what the runner reports or where it writes; the server controls those. */
const RESERVED_FLAGS: readonly string[] = [
  '--watch',
  '--watchAll',
  '-w',
  '--reporter',
  '--outputFile',
  '--output-file',
];

/**
 * Shell programs that would interpret argv as a script. Denied by name, after stripping any directory
 * and `.exe`. This is a denylist on purpose: the set of programs a project may run is not closed here.
 * Resolving package-manager shims (npm, npx) is the runner's job, not config's.
 */
const SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'cmd',
  'powershell',
  'pwsh',
]);

function isReservedFlag(arg: string): boolean {
  return RESERVED_FLAGS.some(
    (flag) => arg === flag || (flag.startsWith('--') && arg.startsWith(`${flag}=`)),
  );
}

function isShellExecutable(executable: string): boolean {
  const base = executable.split(/[\\/]/).pop() ?? '';
  return SHELL_EXECUTABLES.has(base.toLowerCase().replace(/\.exe$/, ''));
}

/** A direct program and its arguments, run without a shell. */
const ArgvSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(500)
      .regex(/^[^\r\n\0]*$/, 'must not contain line breaks or NUL bytes'),
  )
  .min(1, 'must be a non-empty list of arguments')
  .refine(
    (argv) => !isShellExecutable(argv[0] ?? ''),
    'must not run a shell; name the program directly',
  )
  .refine(
    (argv) => !argv.some(isReservedFlag),
    'must not name a watch, reporter or output flag; the runner adds its own reporter flags',
  );

/** Tier names are lowercase words; persona names are the Persona ids in personas.yml. */
export const TIER_NAME = /^[a-z][a-z0-9_]*$/;
export const PERSONA_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * A Copilot model id is an opaque string. A placeholder left by a template (`<...>`) is named as such,
 * so an unconfigured install fails with an explicit message instead of a pattern mismatch.
 */
export const ModelIdSchema = z.string().superRefine((value, context) => {
  if (value.startsWith('<')) {
    context.addIssue({
      code: 'custom',
      message: 'is an unconfigured placeholder; set an opaque Copilot model id',
    });
  } else if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(value)) {
    context.addIssue({
      code: 'custom',
      message: 'must be an opaque model id of letters, digits and . _ : / -',
    });
  }
});

const RunnerSchema = z
  .object({
    kind: z.enum(RUNNER_KINDS),
    version: z.string().min(1),
    argv: ArgvSchema,
    timeout_seconds: POSITIVE_INTEGER,
  })
  .strict();

const CheckSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
    kind: z.enum(CHECK_KINDS),
    argv: ArgvSchema,
  })
  .strict();

/** One file's settings, as written: every key optional, unknown keys rejected. */
const ConfigFileSchema = z
  .object({
    jira: z
      .object({ jql: z.string().min(1).optional() })
      .strict()
      .optional(),
    git: z
      .object({
        base: z.string().min(1).optional(),
        protected: z.array(z.string().min(1)).min(1).optional(),
      })
      .strict()
      .optional(),
    checkpoint: z.object({ n: POSITIVE_INTEGER.optional() }).strict().optional(),
    failures: z.object({ max: POSITIVE_INTEGER.optional() }).strict().optional(),
    review: z
      .object({
        bundle_tokens: z
          .record(z.string().regex(TIER_NAME, 'must be a tier name'), POSITIVE_INTEGER)
          .optional(),
      })
      .strict()
      .optional(),
    runner: RunnerSchema.optional(),
    checks: z.array(CheckSchema).optional(),
    tiers: z
      .record(z.string().regex(TIER_NAME, 'must be a tier name'), z.array(ModelIdSchema).min(1))
      .optional(),
    persona_tiers: z
      .record(
        z.string().regex(PERSONA_NAME, 'must be a persona name'),
        z.string().regex(TIER_NAME, 'must be a tier name'),
      )
      .optional(),
  })
  .strict();
type ConfigFile = z.infer<typeof ConfigFileSchema>;

/** Read in this order, so `config.local.yml` wins over `config.yml`. */
const CONFIG_FILES = ['config.yml', 'config.local.yml'] as const;

/** Secrets belong in environment variables; a key that names one is refused with a hint. */
const SECRET_NAME = /token|secret|password|credential|api_?key/i;

function defaultConfig(): AgentflowConfig {
  return {
    jira: { jql: 'assignee = currentUser() AND status = "In Execution"' },
    git: { base: 'main', protected: ['main', 'master', 'develop'] },
    checkpoint: { n: 3 },
    failures: { max: 20 },
    // Placeholder until OQ-5 measures the cheap model's window; set per Tier in config.yml.
    review: { bundle_tokens: { cheap: 8000 } },
    tiers: {},
    persona_tiers: {},
  };
}

/**
 * Loads `<root>/.agentflow/config.yml`, then `config.local.yml`, over the documented defaults.
 * A missing file is an empty layer. Any unknown key, wrong type or unreadable YAML returns
 * `E_CONFIG_INVALID` naming the file and the key; secret values are never echoed.
 */
export async function loadConfig(root: string): Promise<ToolEnvelope<AgentflowConfig>> {
  let config = defaultConfig();
  for (const name of CONFIG_FILES) {
    const layer = await readConfigFile(root, name);
    if (!layer.ok) return layer;
    config = mergeLayer(config, layer.data);
  }
  return ok(config);
}

function mergeLayer(base: AgentflowConfig, layer: ConfigFile): AgentflowConfig {
  return {
    jira: { ...base.jira, ...layer.jira },
    git: { ...base.git, ...layer.git },
    checkpoint: { ...base.checkpoint, ...layer.checkpoint },
    failures: { ...base.failures, ...layer.failures },
    review: {
      bundle_tokens: { ...base.review.bundle_tokens, ...layer.review?.bundle_tokens },
    },
    runner: layer.runner ?? base.runner,
    checks: layer.checks ?? base.checks,
    tiers: { ...base.tiers, ...layer.tiers },
    persona_tiers: { ...base.persona_tiers, ...layer.persona_tiers },
  };
}

async function readConfigFile(root: string, name: string): Promise<ToolEnvelope<ConfigFile>> {
  const file = `.agentflow/${name}`;
  const text = await readAgentflowFile(root, name);
  if (text === undefined) return ok({});

  let document: unknown;
  try {
    document = parse(text) ?? {};
  } catch (error) {
    return fail({
      code: 'E_CONFIG_INVALID',
      message: `${file} is not valid YAML: ${firstLine(error)}`,
    });
  }

  const parsed = ConfigFileSchema.safeParse(document);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => describeIssue(file, issue)).join('; ');
    return fail({ code: 'E_CONFIG_INVALID', message });
  }
  return ok(parsed.data);
}

function describeIssue(file: string, issue: z.ZodError['issues'][number]): string {
  const path = issue.path.map(String);
  if (issue.code === 'unrecognized_keys') {
    return issue.keys
      .map((key) => {
        const hint = SECRET_NAME.test(key)
          ? ' (secrets are read only from environment variables)'
          : '';
        return `${file}: unknown key "${[...path, key].join('.')}"${hint}`;
      })
      .join('; ');
  }
  return `${file}: ${path.join('.') || '(file)'} ${issue.message}`;
}
