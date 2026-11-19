import { randomUUID } from 'node:crypto';
import type { ServerRecord } from '../engine/schemas.js';
import { memlogEntryCount, reconcileMemlog } from './append-log.js';
import { nodeFileLayer, type FileLayer } from './file-layer.js';
import { withTicketMutex } from './mutex.js';
import { commitRecord, isMissingRecord, loadRecord } from './record.js';

export interface JournalEffect {
  kind: string;
  key: string;
  done?: boolean;
}

export interface JournalOptions {
  home: string;
  repoId: string;
  execute(effect: JournalEffect): Promise<void>;
  makeKey?: () => string;
  fileLayer?: FileLayer;
  /** The Ticket's Memlog: its line count is recorded at each commit and reconciled on resume. */
  memlogPath?: (ticketKey: string) => string;
}

export interface Journal {
  commitTransition(
    ticketKey: string,
    state: ServerRecord,
    effects: Array<{ kind: string }>,
  ): Promise<void>;
  resumePending(ticketKey: string): Promise<void>;
}

export function createJournal(options: JournalOptions): Journal {
  const makeKey = options.makeKey ?? (() => `E-${randomUUID()}`);
  const fileLayer = options.fileLayer ?? nodeFileLayer;

  async function commitOrThrow(ticketKey: string, record: ServerRecord): Promise<void> {
    const committed = await commitRecord(options.home, options.repoId, ticketKey, record, {
      fileLayer,
    });
    if (!committed.ok) throw new Error(committed.error.message);
  }

  /** The record as stored, or undefined when the Ticket has no record yet. */
  async function loadCurrent(ticketKey: string): Promise<ServerRecord | undefined> {
    const loaded = await loadRecord(options.home, options.repoId, ticketKey, fileLayer);
    if (loaded.ok) return loaded.data;
    if (isMissingRecord(loaded.error)) return undefined;
    throw new Error(loaded.error.message);
  }

  async function resumePending(ticketKey: string): Promise<void> {
    await withTicketMutex(`${options.repoId}/${ticketKey}`, async () => {
      const initial = await loadCurrent(ticketKey);
      if (!initial) return;
      if (options.memlogPath) {
        await reconcileMemlog(options.memlogPath(ticketKey), initial.memlog_entries, fileLayer);
      }
      for (;;) {
        const current = await loadCurrent(ticketKey);
        const pendingIndex = current?.pending.findIndex((effect) => !effect.done) ?? -1;
        if (!current || pendingIndex === -1) return;
        const effect = current.pending[pendingIndex];
        if (!effect) return;
        await options.execute(effect);
        const pending = current.pending.map((entry, index) =>
          index === pendingIndex ? { ...entry, done: true } : entry,
        );
        await commitOrThrow(ticketKey, { ...current, pending });
      }
    });
  }

  return {
    async commitTransition(ticketKey, state, effects): Promise<void> {
      await withTicketMutex(`${options.repoId}/${ticketKey}`, async () => {
        const pending = effects.map(({ kind }) => ({ kind, key: makeKey(), done: false }));
        const memlog_entries = options.memlogPath
          ? await memlogEntryCount(options.memlogPath(ticketKey), fileLayer)
          : state.memlog_entries;
        await commitOrThrow(ticketKey, { ...state, memlog_entries, pending });
      });
      await resumePending(ticketKey);
    },
    resumePending,
  };
}
