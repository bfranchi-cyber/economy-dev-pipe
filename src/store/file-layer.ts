import { appendFile, mkdir, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';

export interface FileLayer {
  appendFile(path: string, contents: string, encoding: 'utf8'): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  truncate(path: string, length: number): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  readBytes(path: string): Promise<Buffer>;
  rename(source: string, destination: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
  writeFile(path: string, contents: string, encoding: 'utf8'): Promise<void>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
}

export const nodeFileLayer: FileLayer = {
  appendFile: async (path, contents, encoding) => appendFile(path, contents, encoding),
  mkdir: async (path, options) => mkdir(path, options),
  truncate: async (path, length) => truncate(path, length),
  readFile: async (path, encoding) => readFile(path, encoding),
  readBytes: async (path) => readFile(path),
  rename: async (source, destination) => rename(source, destination),
  rm: async (path, options) => rm(path, options),
  writeFile: async (path, contents, encoding) => writeFile(path, contents, encoding),
  writeBytes: async (path, bytes) => writeFile(path, bytes),
};
