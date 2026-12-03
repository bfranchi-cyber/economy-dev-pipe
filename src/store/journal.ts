import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  PendingEffectSchema,
  type DiscardRefPayload,
  type PendingEffect,
  type RestoreSnapshotPayload,
  type ServerRecord,
} from '../engine/schemas.js';
import { memlogEntryCount, reconcileMemlog } from './append-log.js';
import { nodeFileLayer, type FileLayer } from './file-layer.js';
import { withTicketMutex } from './mutex.js';
import { commitRecord, isMissingRecord, loadRecord } from './record.js';

/** A journal row as stored and handed to an executor: a typed row or a generic legacy row. */
export type JournalEffect = PendingEffect;

/**
 * An effect a transition asks the journal to record. A discard or restore request carries its typed
 * payload; any other kind is a generic row and carries none.
 */
export type JournalEffectRequest =
  | { kind: 'discard_ref'; payload: DiscardRefPayload }
  | { kind: 'restore_snapshot'; payload: RestoreSnapshotPayload }
  | { kind: string };

export interface JournalOptions {
  home: string;
  repoId: string;
  execute(effect: JournalEffect): Promise<void>;
  makeKey?: () => string;
  fileLayer?: FileLayer;
  /** The Ticket's Memlog: its line count is recorded at each commit and reconciled on resume. */
  memlogPath?: (ticketKey: string) => string;
}

/**
 * A transition the journal refuses before any write. Its `code` is always E_INVALID_TRANSITION, so
 * a caller can tell a lost race from corruption or a failed effect.
 */
export class JournalRefusedError extends Error {
  readonly code = 'E_INVALID_TRANSITION';

  constructor(message: string) {
    super(message);
    this.name = 'JournalRefusedError';
  }
}

export interface Journal {
  /**
   * Records a transition and its effects, then runs them. With `expected`, the stored record must
   * deep-equal it (the record as the caller loaded it) under the Ticket mutex, or nothing is
   * written and JournalRefusedError is thrown. Unfinished rows already in the journal are kept, in
   * order, before the new effects, so a crashed effect is never dropped.
   */
  commitTransition(
    ticketKey: string,
    state: ServerRecord,
    effects: ReadonlyArray<JournalEffectRequest>,
    expected?: ServerRecord,
  ): Promise<void>;
  resumePending(ticketKey: string): Promise<void>;
}

/**
 * The stored row for a request. A typed kind without its payload throws here, before any write.
 */
function pendingEntry(request: JournalEffectRequest, key: string): PendingEffect {
  const base = { kind: request.kind, key, done: false };
  const entry = 'payload' in request ? { ...base, payload: request.payload } : base;
  return PendingEffectSchema.parse(entry);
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
    async commitTransition(ticketKey, state, effects, expected): Promise<void> {
      await withTicketMutex(`${options.repoId}/${ticketKey}`, async () => {
        const current = await loadCurrent(ticketKey);
        if (expected !== undefined && !isDeepStrictEqual(current, expected)) {
          throw new JournalRefusedError(
            `The Ticket record of ${ticketKey} changed since it was read; the transition was not applied.`,
          );
        }
        const unfinished = current?.pending.filter((entry) => !entry.done) ?? [];
        const pending = [
          ...unfinished,
          ...effects.map((request) => pendingEntry(request, makeKey())),
        ];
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
