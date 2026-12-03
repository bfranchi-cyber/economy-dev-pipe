import { describe, expect, it } from 'vitest';
import { validateArgv } from '../../src/run/argv.js';

describe('run.argv validation', () => {
  it('accepts an executable path with arguments and returns a copy of the array', () => {
    const input = [process.execPath, 'node_modules/vitest/vitest.mjs', 'run'];

    const argv = validateArgv(input, 'linux');

    expect(argv).toEqual(input);
    expect(argv).not.toBe(input);
  });

  it('rejects an empty argv, non-string entries, empty strings and NUL characters', () => {
    expect(() => validateArgv([], 'linux')).toThrow(/E_INVALID_ARGV/);
    expect(() => validateArgv(['node', 42], 'linux')).toThrow(/E_INVALID_ARGV/);
    expect(() => validateArgv(['node', ''], 'linux')).toThrow(/E_INVALID_ARGV/);
    expect(() => validateArgv(['node', 'a\u0000b'], 'linux')).toThrow(/E_INVALID_ARGV/);
    expect(() => validateArgv('npx vitest run', 'linux')).toThrow(/E_INVALID_ARGV/);
  });

  it('rejects shell executables by basename, with or without a directory or .exe suffix', () => {
    for (const shell of [
      'sh',
      '/bin/bash',
      'C:\\Windows\\System32\\cmd.exe',
      'powershell',
      'pwsh.exe',
    ]) {
      expect(() => validateArgv([shell, 'run'], 'win32')).toThrow(/E_INVALID_ARGV/);
    }
  });

  it('rejects Windows batch and PowerShell shims because they cannot run without a shell', () => {
    for (const shim of ['C:\\tools\\npx.cmd', 'vitest.bat', 'tool.ps1']) {
      expect(() => validateArgv([shim, 'run'], 'win32')).toThrow(/E_INVALID_ARGV/);
    }
  });

  it('accepts a Windows executable path containing spaces, because no shell re-parses it', () => {
    const argv = validateArgv(['C:\\Program Files\\nodejs\\node.exe', 'run one & two'], 'win32');

    expect(argv).toEqual(['C:\\Program Files\\nodejs\\node.exe', 'run one & two']);
  });
});
