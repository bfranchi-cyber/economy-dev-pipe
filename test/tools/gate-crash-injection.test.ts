import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerRecord, Spec } from '../../src/engine/schemas.js';
import { renderSpec } from '../../src/engine/docs.js';
import { nodeFileLayer, type FileLayer } from '../../src/store/file-layer.js';
import { commitRecord, loadRecord } from '../../src/store/record.js';
import { createGateTools, type GateElicit } from '../../src/tools/gate.js';
import { FAKE_TICKET_KEY } from '../../src/tools/fake-ticket.js';
import { calculateConfigDigest } from '../../src/workspace/config-digest.js';
import { writeDocument } from '../../src/workspace/documents.js';
import { getRepoPaths } from '../../src/workspace/paths.js';
import { makeRecord } from '../store/record-fixtures.js';

const REPO = 'repo-a';
const KEY = FAKE_TICKET_KEY;
const SETUP_TIME = '2026-11-19T12:00:00.000Z';
const ELICITATION = { elicitation: { form: {} } };
const directories: string[] = [];

const SPEC: Spec = {
  acs: [
    {
      id: 'AC-1',
      given: 'a user',
      when: 'opens the page',
      then: 'sees a dashboard',
      source: ['description'],
    },
  ],
  out_of_scope: [],
};

/** The simulated power cut: thrown by the fault layer at the planned file operation. */
class SimulatedCrash extends Error {
  constructor(point: string) {
    super(`simulated crash ${point}`);
    this.name = 'SimulatedCrash';
  }
}

interface CrashPlan {
  crashAt: number;
  when: 'before' | 'after';
  operations: string[];
}

/** Stable operation labels: temporary files carry random tokens, so their names are not compared. */
function label(path: string): string {
  return path.endsWith('.tmp') ? 'temporary file' : basename(path);
}

/** Performs every file operation through the real file system and crashes at the planned one. */
function killableLayer(plan: CrashPlan): FileLayer {
  async function step<T>(name: string, perform: () => Promise<T>): Promise<T> {
    plan.operations.push(name);
    const hit = plan.operations.length === plan.crashAt;
    const point = `${plan.when} ${name} (operation ${plan.crashAt})`;
    if (hit && plan.when === 'before') throw new SimulatedCrash(point);
    let result: T;
    try {
      result = await perform();
    } catch (error) {
      // A failed read (a missing Memlog, say) is still the killed operation, so the kill must land here.
      if (hit) throw new SimulatedCrash(point);
      throw error;
    }
    if (hit) throw new SimulatedCrash(point);
    return result;
  }
  return {
    appendFile: (path, contents, encoding) =>
      step(`appendFile ${label(path)}`, () => nodeFileLayer.appendFile(path, contents, encoding)),
    mkdir: (path, options) => step('mkdir', () => nodeFileLayer.mkdir(path, options)),
    truncate: (path, length) =>
      step(`truncate ${label(path)}`, () => nodeFileLayer.truncate(path, length)),
    readFile: (path, encoding) =>
      step(`readFile ${label(path)}`, () => nodeFileLayer.readFile(path, encoding)),
    readBytes: (path) => step(`readBytes ${label(path)}`, () => nodeFileLayer.readBytes(path)),
    rename: (source, destination) =>
      step(`rename ${label(source)} -> ${label(destination)}`, () =>
        nodeFileLayer.rename(source, destination),
      ),
    rm: (path, options) => step(`rm ${label(path)}`, () => nodeFileLayer.rm(path, options)),
    writeFile: (path, contents, encoding) =>
      step(`writeFile ${label(path)}`, () => nodeFileLayer.writeFile(path, contents, encoding)),
    writeBytes: (path, bytes) =>
      step(`writeBytes ${label(path)}`, () => nodeFileLayer.writeBytes(path, bytes)),
  };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** Gate ids and channel refs come from a counter that restarts for each tool instance, like a fresh process. */
function idSource(): () => string {
  let counter = 0;
  return () => `ID-${++counter}`;
}

const approve: GateElicit = async () => ({ action: 'accept', content: { decision: 'approve' } });

/**
 * One workspace shared by every run (the decision prompt names its path, so runs must agree on it)
 * with a valid Spec on disk. Each run gets its own home: one Ticket record and Memlog.
 */
async function makeWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentflow-gate-crash-'));
  directories.push(root);
  await writeDocument(root, KEY, 'requirements.md', renderSpec(SPEC));
  return root;
}

/** One Ticket home holding one pending spec Gate (GR-1) that nothing has decided yet. */
async function setupTicket(root: string, run: string): Promise<string> {
  const home = join(root, `home-${run}`);
  await commitRecord(
    home,
    REPO,
    KEY,
    makeRecord({
      boot_id: 'boot-a',
      state: { stage: 'spec', waits: ['gate_spec'], runs: {} },
      config_digest: await calculateConfigDigest(root),
    }),
  );
  const pending = createGateTools({
    home,
    repoId: REPO,
    bootId: 'boot-a',
    workspaceRoot: root,
    now: () => SETUP_TIME,
    ids: idSource(),
    capabilities: ELICITATION,
    elicit: async () => ({ action: 'cancel' }),
  });
  const requested = await pending.gate_request({ key: KEY });
  if (!requested.ok)
    throw new Error(`Setup could not open the pending Gate: ${requested.error.message}`);
  return home;
}

function decisionTools(root: string, home: string, fileLayer: FileLayer) {
  return createGateTools({
    home,
    repoId: REPO,
    bootId: 'boot-a',
    workspaceRoot: root,
    now: () => SETUP_TIME,
    ids: idSource(),
    capabilities: ELICITATION,
    elicit: approve,
    fileLayer,
  });
}

async function readRecord(home: string): Promise<ServerRecord> {
  const loaded = await loadRecord(home, REPO, KEY);
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.data;
}

async function readMemlog(home: string): Promise<string> {
  return readFile(getRepoPaths(home, REPO, KEY).memlog, 'utf8').catch(() => '');
}

describe('gate decision crash injection', () => {
  it('a crash at every file operation of a Gate decision leaves a valid, consistent record, and repeating the call ends where an uninterrupted run ends', async () => {
    const root = await makeWorkspace();
    const referenceHome = await setupTicket(root, 'reference');
    const probe: CrashPlan = { crashAt: Number.POSITIVE_INFINITY, when: 'after', operations: [] };
    const reference = await decisionTools(root, referenceHome, killableLayer(probe)).gate_request({
      key: KEY,
    });
    expect(reference).toMatchObject({ ok: true });
    const expectedRecord = await readRecord(referenceHome);
    const expectedMemlog = await readMemlog(referenceHome);
    expect(expectedRecord).toMatchObject({
      state: { stage: 'plan' },
      gate_records: [{ id: 'GR-1', decision: 'approve' }],
      pending_gates: [],
    });

    for (const when of ['before', 'after'] as const) {
      for (let crashAt = 1; crashAt <= probe.operations.length; crashAt += 1) {
        const home = await setupTicket(root, `${when}-${crashAt}`);
        const crashed: CrashPlan = { crashAt, when, operations: [] };
        let message = 'completed';
        try {
          const result = await decisionTools(root, home, killableLayer(crashed)).gate_request({
            key: KEY,
          });
          if (!result.ok) message = result.error.message;
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        const point = `${when} ${crashed.operations[crashAt - 1]}`;
        expect(message, `the call was killed at ${point}`).toContain('simulated crash');

        const afterCrash = await readRecord(home);
        if (afterCrash.gate_records.some(({ id }) => id === 'GR-1')) {
          expect(afterCrash.state.stage, `a decided Gate has its State after ${point}`).toBe(
            'plan',
          );
          expect(
            afterCrash.approved_versions.spec,
            `a decided Gate has its Approved Version after ${point}`,
          ).toMatch(/^[a-f0-9]{64}$/);
        } else {
          const repeated = await decisionTools(root, home, nodeFileLayer).gate_request({
            key: KEY,
          });
          expect(repeated, `repeating the call after ${point} succeeds`).toMatchObject({
            ok: true,
          });
        }

        expect(await readRecord(home), `final record after ${point}`).toEqual(expectedRecord);
        expect(await readMemlog(home), `final Memlog after ${point}`).toBe(expectedMemlog);
      }
    }
  }, 120_000);
});
