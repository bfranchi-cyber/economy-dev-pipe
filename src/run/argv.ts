export type RunInputCode = 'E_INVALID_ARGV' | 'E_INVALID_RUN_INPUT' | 'E_UNRESOLVED_COMMAND';

/** Raised for invalid command input. Invalid input is a configuration error, so it is thrown rather than reported as a run result. */
export class RunInputError extends Error {
  readonly code: RunInputCode;

  constructor(code: RunInputCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RunInputError';
    this.code = code;
  }
}

/** Shell interpreters are never a fallback: a command that needs one must be a direct executable. */
const SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
]);

/** Windows shims are batch or script wrappers that Node cannot spawn without a shell. */
const WINDOWS_SHIM_EXTENSIONS: readonly string[] = ['.cmd', '.bat', '.ps1'];

function isArgvEntry(entry: unknown): entry is string {
  return typeof entry === 'string' && entry.length > 0 && !entry.includes('\u0000');
}

function executableStem(command: string): { base: string; stem: string } {
  const base = (command.split(/[\\/]/).pop() ?? command).toLowerCase();
  return { base, stem: base.endsWith('.exe') ? base.slice(0, -4) : base };
}

/**
 * Validates a command as an argv array for direct, shell-free execution. Returns a copy so callers
 * cannot mutate the validated command afterwards.
 */
export function validateArgv(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): readonly [string, ...string[]] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RunInputError('E_INVALID_ARGV', 'argv must be a non-empty array of strings');
  }
  const entries: string[] = [];
  for (const entry of value as unknown[]) {
    if (!isArgvEntry(entry)) {
      throw new RunInputError(
        'E_INVALID_ARGV',
        'argv entries must be non-empty strings without NUL',
      );
    }
    entries.push(entry);
  }
  const [command, ...rest] = entries;
  if (command === undefined) {
    throw new RunInputError('E_INVALID_ARGV', 'argv must name an executable');
  }
  const { base, stem } = executableStem(command);
  if (SHELL_EXECUTABLES.has(stem)) {
    throw new RunInputError(
      'E_INVALID_ARGV',
      'shell executables are not allowed; name the tool directly',
    );
  }
  if (
    platform === 'win32' &&
    WINDOWS_SHIM_EXTENSIONS.some((extension) => base.endsWith(extension))
  ) {
    throw new RunInputError(
      'E_INVALID_ARGV',
      'Windows script shims cannot run without a shell; use the Node entry point instead',
    );
  }
  return [command, ...rest];
}
