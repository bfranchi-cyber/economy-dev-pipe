import type { ServerRecord } from '../../src/engine/schemas.js';

export function makeRecord(overrides: Partial<ServerRecord> = {}): ServerRecord {
  return {
    state: { stage: 'spec', waits: [], runs: {} },
    boot_id: 'boot-1',
    counters: { phase: {}, goal: {}, ticket: { patch_loops: 0, ask_human: 0 }, gate: {} },
    next_ids: {},
    pending: [],
    memlog_entries: 0,
    approved_versions: {},
    config_digest: 'a'.repeat(64),
    gate_records: [],
    pending_gates: [],
    run_reports: {},
    snapshots: {},
    overrides: {},
    review_bundles: {},
    handoffs: {},
    ...overrides,
  };
}
