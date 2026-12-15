/**
 * The intent draft of the open workspace.
 *
 * Recording is incremental: steps are written one at a time, and the tester's
 * annotations have to survive pause/resume, a service-worker restart and a
 * draft switch. They therefore live beside the workspace state (drafts snapshot
 * the key together with the steps) and are copied onto the case record when the
 * workspace is saved.
 *
 * Values are normalised on the way in, so nothing downstream has to trust what
 * a storage write or an older build left behind.
 */
import { sanitizeIntent } from "./case-store.js";

export const INTENT_KEY = "workspaceIntent";

/** The annotation draft, or null when the workspace was never annotated. */
export async function readIntent(stepCount) {
  const stored = await chrome.storage.local.get(INTENT_KEY);
  return sanitizeIntent(stored[INTENT_KEY], stepCount);
}

// An annotation owns a contiguous range of actions. A permutation may move
// that range, but cannot split it or extend an open range over unrelated actions.
export async function intentAfterReorder(order, nextOrder) {
  const intent = await readIntent(order.length);
  if (!intent?.steps?.length) return {};
  const positions = new Map(nextOrder.map((id, index) => [id, index + 1]));
  for (const step of intent.steps) {
    if (step.end < step.start) continue; // Empty placeholder for future recording.
    let start = Infinity;
    let end = 0;
    for (let i = step.start - 1; i < step.end; i++) {
      const position = positions.get(order[i]);
      start = Math.min(start, position);
      end = Math.max(end, position);
    }
    if (end - start !== step.end - step.start || (step.open && end !== order.length)) return null;
    Object.assign(step, { start, end });
  }
  intent.steps.sort((a, b) => a.start - b.start);
  if (intent.steps.some((step, i) => i && step.start <= intent.steps[i - 1].end)) return null;
  return { [INTENT_KEY]: intent };
}

/**
 * Stores a normalised copy and returns it. An empty annotation removes the key
 * rather than storing null: "never annotated" and "annotated with nothing" must
 * look the same to the document writer.
 */
export async function writeIntent(intent, stepCount) {
  const clean = sanitizeIntent(intent, stepCount);
  if (clean) await chrome.storage.local.set({ [INTENT_KEY]: clean });
  else await chrome.storage.local.remove(INTENT_KEY);
  return clean;
}

/**
 * Moves the boundaries after recorded steps were deleted.
 *
 * A boundary is an index into the recording, so deleting one step shifts every
 * later test step by one. `positions` are the 0-based indexes that were removed;
 * a test step that loses every recorded action is removed. A placeholder
 * waiting for recording stays at the end.
 */
export async function intentAfterRemoval(positions, stepCount) {
  const stored = await chrome.storage.local.get(INTENT_KEY);
  if (!stored[INTENT_KEY]) return {};
  const intent = sanitizeIntent(stored[INTENT_KEY], stepCount);
  const nextCount = stepCount - positions.length;
  const shift = boundary => positions.filter(index => index < boundary).length;

  const steps = (intent?.steps || []).flatMap(step => {
    const start = step.start - shift(step.start - 1);
    const end = step.end - shift(step.end);
    const pending = step.open && step.start === stepCount + 1;
    return start <= end || pending ? [{ ...step, start, end }] : [];
  });
  return { [INTENT_KEY]: sanitizeIntent({ ...intent, steps }, nextCount) };
}

/**
 * Shifts boundaries after a step is inserted at 0-based `insertIndex` into a
 * recording of `previousCount` steps.
 */
export async function intentAfterInsertion(insertIndex, previousCount) {
  if (!Number.isInteger(insertIndex) || insertIndex < 0 || insertIndex >= previousCount) return {};
  const stored = await chrome.storage.local.get(INTENT_KEY);
  if (!stored[INTENT_KEY]) return {};
  const intent = sanitizeIntent(stored[INTENT_KEY], previousCount);
  const nextCount = previousCount + 1;
  const insertPos = insertIndex + 1; // 1-based position of the newly inserted step

  const steps = (intent?.steps || []).map(step => {
    if (step.start >= insertPos) {
      return { ...step, start: step.start + 1, end: step.end + 1 };
    }
    if (step.open || step.end >= insertPos) {
      return { ...step, end: step.end + 1 };
    }
    return step;
  });
  return { [INTENT_KEY]: sanitizeIntent({ ...intent, steps }, nextCount) };
}
