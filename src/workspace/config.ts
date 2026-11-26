import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { fail, ok, type ToolEnvelope } from '../engine/schemas.js';
import { isMissingFile } from '../store/fs-error.js';

/** The settings the Ticket intake and git tools read. Later Bolts extend this shape. */
export interface AgentflowConfig {
  jira: { jql: string };
  git: { base: string; protected: string[] };
}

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
  };
}

async function readConfigFile(root: string, name: string): Promise<ToolEnvelope<ConfigFile>> {
  const file = `.agentflow/${name}`;
  let text: string;
  try {
    text = await readFile(join(root, '.agentflow', name), 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return ok({});
    throw error;
  }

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

/** The first line of a parser error: YAML errors may quote the surrounding source, which can hold a secret. */
function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0] ?? '';
}
