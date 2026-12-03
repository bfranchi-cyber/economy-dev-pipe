import { raiseAskHuman } from '../engine/ask-human.js';
import type { State } from '../engine/schemas.js';
import { DEFAULT_GRAPH } from '../engine/stage-graph.js';
import { appendMemlog } from '../store/append-log.js';
import type { FileLayer } from '../store/file-layer.js';
import { loadSettings } from './tool-support.js';

/**
 * The Memlog row id of a Loop Checkpoint the tool layer raises for a validate Persona or an escalation Run. Neither
 * has a Stage Graph row for the raise, so the entry names the checkpoint itself.
 */
export const LOOP_CHECKPOINT_ROW_ID = 'loop_checkpoint';

/** The failed Runs a tool-layer Persona may make before Ask Human `loop_checkpoint` is raised (`checkpoint.n`). */
export async function checkpointLimitOf(root: string): Promise<number> {
  return (await loadSettings(root)).checkpoint.n;
}

/**
 * The one place the tool layer raises `loop_checkpoint` for a failed Persona Run that reached the limit. The caller
 * decides when (its failure count reached `checkpoint.n`) and resets its own count; this logs the raise and returns
 * the State with the Ask Human Gate open.
 */
export async function raiseLoopCheckpoint(
  state: State,
  memlog: { readonly path: string; readonly now: string; readonly fileLayer?: FileLayer },
  message: string,
): Promise<State> {
  const raised = raiseAskHuman(state, 'loop_checkpoint', DEFAULT_GRAPH);
  await appendMemlog(
    memlog.path,
    { timestamp: memlog.now, row_id: LOOP_CHECKPOINT_ROW_ID, message },
    memlog.fileLayer,
  );
  return raised.state;
}
