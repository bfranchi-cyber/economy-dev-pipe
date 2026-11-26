import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const gateSource = resolve(projectRoot, 'src/gates');
const sourceFiles = readdirSync(gateSource).filter((file) => file.endsWith('.ts'));

const importPattern = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

describe('gates import boundary', () => {
  it('imports only engine modules and MCP SDK packages', () => {
    const dependencies = sourceFiles.flatMap((file) => {
      const source = readFileSync(resolve(gateSource, file), 'utf8');
      return [...source.matchAll(importPattern)].map((match) => match[1] ?? '');
    });
    expect(
      dependencies.every(
        (dependency) =>
          dependency.startsWith('./') ||
          dependency.startsWith('../engine/') ||
          dependency.startsWith('@modelcontextprotocol/sdk/') ||
          dependency.startsWith('node:'),
      ),
      `Unexpected import(s): ${dependencies
        .filter(
          (dependency) =>
            !dependency.startsWith('./') &&
            !dependency.startsWith('../engine/') &&
            !dependency.startsWith('@modelcontextprotocol/sdk/') &&
            !dependency.startsWith('node:'),
        )
        .join(', ')}`,
    ).toBe(true);
    expect(
      dependencies.some((dependency) =>
        /(?:^|\/)(?:store|workspace|tools)(?:\/|$)/.test(dependency),
      ),
    ).toBe(false);
  });
});
