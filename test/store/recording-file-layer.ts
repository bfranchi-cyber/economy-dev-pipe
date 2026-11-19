import { nodeFileLayer, type FileLayer } from '../../src/store/file-layer.js';

export interface FileOperation {
  op: 'writeBytes' | 'writeFile' | 'rename';
  path: string;
  destination?: string;
}

/** Delegates to the real file system and records every write and rename in order. */
export function recordingFileLayer(operations: FileOperation[]): FileLayer {
  return {
    ...nodeFileLayer,
    writeBytes: async (path, bytes) => {
      operations.push({ op: 'writeBytes', path });
      return nodeFileLayer.writeBytes(path, bytes);
    },
    writeFile: async (path, contents, encoding) => {
      operations.push({ op: 'writeFile', path });
      return nodeFileLayer.writeFile(path, contents, encoding);
    },
    rename: async (source, destination) => {
      operations.push({ op: 'rename', path: source, destination });
      return nodeFileLayer.rename(source, destination);
    },
  };
}
