/**
 * Ordered storage for recorded actions.
 *
 * Actions used to live in a single `actions` array, so every append and every
 * screenshot binding rewrote the entire list. Measured on a 41-step session,
 * that was 3.8 MB of writes to persist 67 KB of data, and the cost grew with
 * the square of the step count.
 *
 * Each action now owns the key `action:<id>` and `actionOrder` holds only ids,
 * so binding a screenshot writes one action and appending writes one action
 * plus a list of ids. Readers still get a plain ordered array.
 */
import { INTENT_KEY, intentAfterInsertion, intentAfterRemoval, intentAfterReorder } from "./intent.js";

const ORDER_KEY = "actionOrder";
const ACTION_PREFIX = "action:";
export const INSERT_BEFORE_KEY = "insertBeforeActionId";

function storageKey(id) {
  return `${ACTION_PREFIX}${id}`;
}

export async function readOrder() {
  const data = await chrome.storage.local.get(ORDER_KEY);
  return Array.isArray(data[ORDER_KEY]) ? data[ORDER_KEY] : [];
}

/** Ordered actions. Ids without a stored record are skipped rather than faked. */
export async function readActions() {
  const order = await readOrder();
  if (order.length === 0) return [];
  const stored = await chrome.storage.local.get(order.map(storageKey));
  return order.map(id => stored[storageKey(id)]).filter(Boolean);
}

export async function countActions() {
  return (await readOrder()).length;
}

export async function readAction(id) {
  if (!id) return null;
  const stored = await chrome.storage.local.get(storageKey(id));
  return stored[storageKey(id)] || null;
}

export async function appendAction(action, extraWrites = {}, { beforeActionId } = {}) {
  const existing = await readOrder();
  const order = existing.filter(id => id !== action.id);
  const beforeIndex = beforeActionId ? order.indexOf(beforeActionId) : -1;
  const insertIndex = beforeIndex < 0 ? order.length : beforeIndex;
  const annotation = beforeIndex >= 0 && existing.length === order.length
    ? await intentAfterInsertion(insertIndex, order.length)
    : {};
  order.splice(insertIndex, 0, action.id);
  await chrome.storage.local.set({
    ...extraWrites,
    ...annotation,
    [storageKey(action.id)]: action,
    [ORDER_KEY]: order
  });
}

export async function moveAction(actionId, direction, extraWrites = {}) {
  const order = await readOrder();
  const index = order.indexOf(actionId);
  if (index === -1) return { moved: false, reason: "not-found" };
  const targetIndex = direction === "up" ? index - 1 : direction === "down" ? index + 1 : -1;
  if (targetIndex < 0 || targetIndex >= order.length) return { moved: false, reason: "out-of-bounds" };

  return commitMove(order, index, targetIndex, extraWrites);
}

export async function reorderAction(actionId, target, extraWrites = {}) {
  const order = await readOrder();
  const fromIndex = order.indexOf(actionId);
  if (fromIndex === -1) return { moved: false, reason: "not-found" };

  let targetIndex = -1;
  if (typeof target === "number") {
    if (!Number.isInteger(target) || target < 0 || target >= order.length) {
      return { moved: false, reason: "out-of-bounds" };
    }
    targetIndex = target;
  } else if (target && typeof target === "object") {
    if (Number.isInteger(target.toIndex)) {
      if (target.toIndex < 0 || target.toIndex >= order.length) {
        return { moved: false, reason: "out-of-bounds" };
      }
      targetIndex = target.toIndex;
    } else if (typeof target.targetActionId === "string"
      && (target.position === "before" || target.position === "after")) {
      if (target.targetActionId === actionId) {
        return { moved: false, reason: "unchanged", fromIndex, toIndex: fromIndex };
      }
      const anchorIndex = order.indexOf(target.targetActionId);
      if (anchorIndex === -1) return { moved: false, reason: "target-not-found" };
      const anchorAfterRemoval = anchorIndex > fromIndex ? anchorIndex - 1 : anchorIndex;
      targetIndex = target.position === "after" ? anchorAfterRemoval + 1 : anchorAfterRemoval;
    } else {
      return { moved: false, reason: "invalid-target" };
    }
  } else {
    return { moved: false, reason: "invalid-target" };
  }

  if (targetIndex === fromIndex) {
    return { moved: false, reason: "unchanged", fromIndex, toIndex: fromIndex };
  }

  return commitMove(order, fromIndex, targetIndex, extraWrites);
}

async function commitMove(order, fromIndex, targetIndex, extraWrites) {
  const nextOrder = [...order];
  nextOrder.splice(fromIndex, 1);
  nextOrder.splice(targetIndex, 0, order[fromIndex]);
  const annotation = await intentAfterReorder(order, nextOrder);
  if (!annotation) return { moved: false, reason: "intent-conflict" };
  await chrome.storage.local.set({
    ...extraWrites,
    ...annotation,
    [ORDER_KEY]: nextOrder
  });
  return { moved: true, fromIndex, toIndex: targetIndex };
}

/**
 * Merges fields into one stored action. Returns false when the action is gone,
 * which is how a screenshot that finished after its step was deleted is
 * detected.
 *
 * `remove` deletes fields outright rather than setting them to null, because the
 * screenshot state is read as "is this field present": a successful capture that
 * left `screenshotError: null` behind would still look like a step that had
 * failed at some point.
 */
export async function patchAction(id, patch, { remove = [], extraWrites = {} } = {}) {
  const current = await readAction(id);
  if (!current) return null;
  const next = { ...current, ...patch };
  for (const field of remove) delete next[field];
  await chrome.storage.local.set({ ...extraWrites, [storageKey(id)]: next });
  // The record as it was. Callers test it for truthiness to detect a step that
  // was deleted mid-flight; a screenshot rebind also needs the key it replaced,
  // and reading it here saves that caller a second lookup.
  return current;
}

/**
 * Re-identifies one action in place, keeping its position.
 *
 * Used for copy-on-write: a step inherited from a saved case keeps that case's
 * action id, which is what marks it as shared. The moment its meaning changes it
 * is no longer that step, so it is given a fresh id and a back-reference. Order
 * and the new record go out together; the old record is dropped afterwards, so an
 * interruption leaves an unreferenced record rather than a gap in the list.
 */
export async function replaceActionId(previousId, nextAction, extraWrites = {}) {
  const order = await readOrder();
  const index = order.indexOf(previousId);
  if (index === -1 || !nextAction?.id) return false;

  const nextOrder = [...order];
  nextOrder[index] = nextAction.id;
  const stored = await chrome.storage.local.get(INSERT_BEFORE_KEY);
  await chrome.storage.local.set({
    ...(stored[INSERT_BEFORE_KEY] === previousId ? { [INSERT_BEFORE_KEY]: nextAction.id } : {}),
    ...extraWrites,
    [storageKey(nextAction.id)]: nextAction,
    [ORDER_KEY]: nextOrder
  });
  if (nextAction.id !== previousId) await chrome.storage.local.remove(storageKey(previousId));
  return true;
}

/** Replaces the whole list, dropping records the new list no longer references. */
export async function replaceActions(actions, extraWrites = {}) {
  const previousOrder = await readOrder();
  const nextOrder = actions.map(action => action.id).filter(Boolean);
  const retained = new Set(nextOrder);

  const writes = {
    ...(Object.hasOwn(extraWrites, INSERT_BEFORE_KEY) ? {} : { [INSERT_BEFORE_KEY]: null }),
    ...extraWrites,
    [ORDER_KEY]: nextOrder
  };
  for (const action of actions) {
    if (action.id) writes[storageKey(action.id)] = action;
  }
  await chrome.storage.local.set(writes);

  const stale = previousOrder.filter(id => !retained.has(id)).map(storageKey);
  if (stale.length > 0) await chrome.storage.local.remove(stale);
}

export async function clearActions() {
  await replaceActions([], { [INTENT_KEY]: null });
}

/** Removes one action by position, returning it so callers can free its media. */
export async function removeActionAt(index, extraWrites = {}) {
  const order = await readOrder();
  if (!Number.isInteger(index) || index < 0 || index >= order.length) return null;

  const [removed] = await removeFromOrder(order, new Set([order[index]]), extraWrites);
  return removed || null;
}

/** Removes several actions by id behind one order update. */
export async function removeActions(actionIds, extraWrites = {}) {
  const ids = new Set((actionIds || []).filter(Boolean));
  if (ids.size === 0) return [];

  return removeFromOrder(await readOrder(), ids, extraWrites);
}

async function removeFromOrder(order, ids, extraWrites) {
  const positions = [];
  const remaining = order.filter((id, index) => {
    if (!ids.has(id)) return true;
    positions.push(index);
    return false;
  });
  const removedIds = positions.map(index => order[index]);
  if (removedIds.length === 0) return [];
  const keys = removedIds.map(storageKey);
  const [stored, annotation] = await Promise.all([
    chrome.storage.local.get([...keys, INSERT_BEFORE_KEY]),
    intentAfterRemoval(positions, order.length)
  ]);
  const clearInsert = stored[INSERT_BEFORE_KEY] && ids.has(stored[INSERT_BEFORE_KEY])
    ? { [INSERT_BEFORE_KEY]: null } : {};
  await chrome.storage.local.set({ ...extraWrites, ...annotation, ...clearInsert, [ORDER_KEY]: remaining });
  await chrome.storage.local.remove(keys);
  return keys.map(key => stored[key]).filter(Boolean);
}

/**
 * Drops `action:` records that `actionOrder` no longer lists. Storage is shared
 * with saved cases, which keep their own copies, so nothing else can reclaim
 * these after an interrupted write.
 */
export async function removeOrphanActions() {
  // getKeys avoids deserializing every saved case just to inspect key names.
  // Older Chrome versions lack it; defer this optional cleanup on those builds.
  if (!chrome.storage.local.getKeys) return 0;
  const keys = await chrome.storage.local.getKeys();
  const order = new Set(await readOrder());
  const orphans = keys.filter(
    key => key.startsWith(ACTION_PREFIX) && !order.has(key.slice(ACTION_PREFIX.length))
  );
  if (orphans.length > 0) await chrome.storage.local.remove(orphans);
  return orphans.length;
}
