import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RunInputError } from './argv.js';
import type { Environment } from './env-profiles.js';

type Argv = readonly [string, ...string[]];

interface PackageManifest {
  name?: string;
  bin?: unknown;
}

interface BinMatch {
  packageDir: string;
  entry: string;
}

/** npx flags that change only installation behaviour, not which executable runs. */
const IGNORED_NPX_FLAGS: ReadonlySet<string> = new Set(['-y', '--yes', '--no', '--no-install']);

function unresolved(message: string): RunInputError {
  return new RunInputError('E_UNRESOLVED_COMMAND', message);
}

function readManifest(packageDir: string): PackageManifest | undefined {
  const manifestPath = join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
}

/** The bin map of a manifest. A string bin is named after the package's own name. */
function binEntries(manifest: PackageManifest): Map<string, string> {
  const entries = new Map<string, string>();
  if (typeof manifest.bin === 'string' && manifest.name !== undefined) {
    entries.set(manifest.name.split('/').pop() ?? manifest.name, manifest.bin);
  } else if (typeof manifest.bin === 'object' && manifest.bin !== null) {
    for (const [name, target] of Object.entries(manifest.bin)) {
      if (typeof target === 'string') entries.set(name, target);
    }
  }
  return entries;
}

/** Every installed package directory directly under a node_modules folder, including scoped ones. */
function installedPackageDirs(nodeModules: string): string[] {
  const dirs: string[] = [];
  for (const name of readdirSync(nodeModules)) {
    const dir = join(nodeModules, name);
    if (name.startsWith('@')) {
      for (const scoped of readdirSync(dir)) dirs.push(join(dir, scoped));
    } else {
      dirs.push(dir);
    }
  }
  return dirs;
}

/** Each node_modules folder from cwd upward, nearest first, as npm's resolution would walk them. */
function nodeModulesFolders(cwd: string): string[] {
  const folders: string[] = [];
  let directory = resolve(cwd);
  for (;;) {
    const candidate = join(directory, 'node_modules');
    if (existsSync(candidate)) folders.push(candidate);
    const parent = dirname(directory);
    if (parent === directory) return folders;
    directory = parent;
  }
}

function matchesIn(nodeModules: string, bin: string, packageName: string | undefined): BinMatch[] {
  if (packageName !== undefined) {
    const packageDir = join(nodeModules, ...packageName.split('/'));
    const manifest = readManifest(packageDir);
    const target = manifest === undefined ? undefined : binEntries(manifest).get(bin);
    return target === undefined ? [] : [{ packageDir, entry: target }];
  }
  const direct = join(nodeModules, bin);
  const directTarget = readManifest(direct);
  const directEntry = directTarget === undefined ? undefined : binEntries(directTarget).get(bin);
  if (directEntry !== undefined) return [{ packageDir: direct, entry: directEntry }];

  const matches: BinMatch[] = [];
  for (const packageDir of installedPackageDirs(nodeModules)) {
    const manifest = readManifest(packageDir);
    const target = manifest === undefined ? undefined : binEntries(manifest).get(bin);
    if (target !== undefined) matches.push({ packageDir, entry: target });
  }
  return matches;
}

/** Resolves a bin to its real JavaScript entry point inside the installed package, refusing anything ambiguous or outside it. */
function resolveBinEntry(cwd: string, bin: string, packageName: string | undefined): string {
  for (const nodeModules of nodeModulesFolders(cwd)) {
    const matches = matchesIn(nodeModules, bin, packageName);
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      throw unresolved(`bin "${bin}" is exposed by several packages; name one with --package`);
    }
    const [match] = matches;
    if (match === undefined) continue;
    const target = resolve(match.packageDir, match.entry);
    const inside = relative(match.packageDir, target);
    if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
      throw unresolved(`bin "${bin}" points outside its package`);
    }
    if (!existsSync(target)) throw unresolved(`bin "${bin}" entry does not exist: ${target}`);
    return target;
  }
  throw unresolved(`bin "${bin}" is not installed in ${cwd} or an ancestor node_modules`);
}

interface ParsedNpx {
  packageName: string | undefined;
  bin: string;
  args: string[];
}

function parseNpx(rest: readonly string[]): ParsedNpx {
  let packageName: string | undefined;
  let index = 0;
  while (index < rest.length) {
    const token = rest[index] ?? '';
    if (token === '-p' || token === '--package') {
      packageName = rest[index + 1];
      if (packageName === undefined) throw unresolved('--package needs a package name');
      index += 2;
    } else if (token.startsWith('--package=')) {
      packageName = token.slice('--package='.length);
      index += 1;
    } else if (IGNORED_NPX_FLAGS.has(token)) {
      index += 1;
    } else {
      break;
    }
  }
  const bin = rest[index];
  if (bin === undefined || bin.startsWith('-') || bin.includes('/') || bin.includes('\\')) {
    throw unresolved('npx needs a plain bin name');
  }
  return { packageName, bin, args: rest.slice(index + 1) };
}

/**
 * Turns a supported `npx <bin>` command into `node <package entry point>` so it can run without
 * a shell. Any other command is returned as a copy, unchanged. Unresolvable and ambiguous commands
 * throw; they are never handed to a shell.
 */
/** Where npm's CLI lives relative to the running Node executable: Windows installs beside it, POSIX installs under lib. */
export function defaultNpmCliCandidates(execPath: string): string[] {
  const installDir = dirname(execPath);
  return [
    join(installDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(installDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
}

function resolveNpmCli(candidates: readonly string[]): string {
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw unresolved(
      'npm CLI (npm-cli.js) was not found next to the Node executable; refusing to run npm',
    );
  }
  return found;
}

export interface ResolveOptions {
  cwd: string;
  /** Candidate npm CLI paths in order. Defaults to the installs beside `process.execPath`. */
  npmCliCandidates?: readonly string[];
  /** Platform whose executable lookup applies. Defaults to the running platform. */
  platform?: NodeJS.Platform;
  /** Environment used for PATH and PATHEXT lookup. Defaults to `process.env`. */
  env?: Environment;
}

const SHIM_EXTENSIONS: ReadonlySet<string> = new Set(['.cmd', '.bat', '.ps1']);
/** Package managers whose Windows entry point is a script shim; unsupported on win32 until explicitly added. */
const UNSUPPORTED_WINDOWS_MANAGERS: ReadonlySet<string> = new Set(['yarn', 'pnpm', 'corepack']);
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function envValue(environment: Environment, name: string): string | undefined {
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : environment[key];
}

function extensionOf(base: string): string {
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** The file a Windows lookup of a bare or pathed name would run, in PATH then PATHEXT order. */
function locateWindowsExecutable(command: string, environment: Environment): string | undefined {
  const extensions = (envValue(environment, 'PATHEXT') ?? DEFAULT_PATHEXT)
    .split(';')
    .filter((extension) => extension.length > 0);
  const directories = /[\\/]/.test(command)
    ? [dirname(command)]
    : (envValue(environment, 'PATH') ?? '').split(';').filter((entry) => entry.length > 0);
  const name = /[\\/]/.test(command) ? basenameOf(command) : command;
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, name + extension);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function basenameOf(command: string): string {
  return command.split(/[\\/]/).pop() ?? command;
}

/**
 * On win32, refuses any command whose executable is a script shim, whether named with its extension,
 * by a pathed name, or extensionless and found on PATH as .cmd/.bat/.ps1. Native executables pass.
 * A name no lookup finds passes through and fails at spawn as a tool failure.
 */
function assertDirectWindowsExecutable(command: string, environment: Environment): void {
  const base = basenameOf(command);
  const stem = base.toLowerCase().replace(/\.exe$/, '');
  if (UNSUPPORTED_WINDOWS_MANAGERS.has(stem)) {
    throw unresolved(`${stem} is not supported on win32 until it has a verified Node entry point`);
  }
  const explicit = extensionOf(base);
  const located = explicit === '' ? locateWindowsExecutable(command, environment) : command;
  if (located === undefined) return;
  if (SHIM_EXTENSIONS.has(extensionOf(basenameOf(located)))) {
    throw unresolved(
      `"${command}" resolves to a script shim (${extensionOf(basenameOf(located))}); shims cannot run without a shell`,
    );
  }
}

/**
 * Turns a supported command into a direct `node <entry point>` invocation so it runs without a shell:
 * `npx <bin>` becomes the bin's package entry, and `npm` becomes the installed npm CLI. Any other command
 * is returned as a copy, unchanged. Unresolvable and ambiguous commands throw before anything spawns.
 */
export function resolveCommand(argv: Argv, options: ResolveOptions): Argv {
  const [command, ...rest] = argv;
  const stem = basenameOf(command).toLowerCase();
  if (stem === 'npm') {
    const cli = resolveNpmCli(
      options.npmCliCandidates ?? defaultNpmCliCandidates(process.execPath),
    );
    return [process.execPath, cli, ...rest];
  }
  if (stem === 'npx') {
    const parsed = parseNpx(rest);
    const entry = resolveBinEntry(options.cwd, parsed.bin, parsed.packageName);
    return [process.execPath, entry, ...parsed.args];
  }
  if ((options.platform ?? process.platform) === 'win32') {
    assertDirectWindowsExecutable(command, options.env ?? process.env);
  }
  return [...argv];
}
