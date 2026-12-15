const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

function createMockChromeStorage(initial = {}) {
  const storage = { ...initial };
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === "string") return { [keys]: storage[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, storage[k]]));
          return { ...storage };
        },
        async set(values) { Object.assign(storage, values); },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete storage[k]; }
      }
    }
  };
  return storage;
}

function loadRedundantSteps() {
  const context = {};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "ui", "lib", "redundant-steps.js"), "utf8"), context);
  return context.RecorderRedundantSteps;
}

test("insert-point recording inserts multiple steps in order, merges typing before anchor, and shifts intents", async () => {
  const storage = createMockChromeStorage({
    isRecording: true,
    recordingTabIds: [1],
    tabsMapping: { 1: "page1" },
    nextPageNumber: 2,
    actionOrder: ["s1", "s2", "s3"],
    "action:s1": { id: "s1", type: "click", pageName: "page1", url: "https://example.test", timestamp: 1000 },
    "action:s2": { id: "s2", type: "click", pageName: "page1", url: "https://example.test", timestamp: 2000 },
    "action:s3": { id: "s3", type: "click", pageName: "page1", url: "https://example.test", timestamp: 3000 },
    workspaceIntent: {
      steps: [
        { id: "g1", start: 1, end: 1, title: "Before" },
        { id: "g2", start: 2, end: 3, title: "After" }
      ]
    }
  });
  const { createActionLog } = await import(`../background/recording/action-log.js?t=${Date.now()}`);
  const actionLog = createActionLog({
    t: (_, __, fb) => fb,
    scope: { findBrowserContextChange: () => null },
    screenshots: { snapshotFrameData: () => null, beforeKeyFor: () => null, storeFrameBlob: async () => null, schedule() {} },
    mediaCleanup: { deleteUnreferenced: async () => ({ deleted: 0 }) },
    notifyStepsUpdated() {}
  });

  // Set insert point after s1 (before s2).
  assert.equal((await actionLog.setInsertPoint("s2")).success, true);
  assert.equal(storage.insertBeforeActionId, "s2");

  const tab = { id: 1, url: "https://example.test" };
  await actionLog.log({
    id: "x1", type: "type", url: tab.url, timestamp: 4000, value: "hel",
    target: { tagName: "input", domPath: "form > input#name" }
  }, tab);
  // Continuing to type in insert mode merges into x1 (before s2), not s3.
  await actionLog.log({
    id: "x2", type: "type", url: tab.url, timestamp: 4100, value: "hello",
    target: { tagName: "input", domPath: "form > input#name" }
  }, tab);
  // A second distinct action inserts right after x1 and still before s2.
  await actionLog.log({
    id: "x3", type: "click", url: tab.url, timestamp: 4300,
    target: { tagName: "button", domPath: "form > button" }
  }, tab);

  assert.deepEqual(storage.actionOrder, ["s1", "x1", "x3", "s2", "s3"]);
  assert.equal(storage["action:x1"].value, "hello");
  assert.equal(storage.workspaceIntent.steps[0].start, 1);
  assert.equal(storage.workspaceIntent.steps[0].end, 1);
  assert.equal(storage.workspaceIntent.steps[1].start, 4);
  assert.equal(storage.workspaceIntent.steps[1].end, 5);

  // Deleting the anchor step clears insertBeforeActionId automatically.
  await actionLog.deleteSteps(["s2"]);
  assert.equal(storage.insertBeforeActionId, null);
});

test("moves keep annotations with their actions and reject splits and open range expansion", async () => {
  const storage = createMockChromeStorage({
    activeCaseId: "saved",
    actionOrder: ["a", "b", "c", "d"],
    workspaceIntent: { steps: [
      { id: "one", start: 1, end: 1, title: "Login" },
      { id: "two", start: 2, end: 3, title: "Submit" },
      { id: "three", start: 4, end: 4, open: true, title: "Verify" }
    ] }
  });
  const { createActionLog } = await import("../background/recording/action-log.js");
  const log = createActionLog({ t: (_, __, fallback) => fallback, notifyStepsUpdated() {} });
  const original = structuredClone(storage);
  assert.equal((await log.moveStep("a", "down")).success, false);
  assert.equal((await log.reorderStep("d", 0)).success, false);
  assert.deepEqual(storage, original);
  assert.equal((await log.reorderStep("a", { targetActionId: "c", position: "after" })).success, true);
  assert.deepEqual(storage.actionOrder, ["b", "c", "a", "d"]);
  assert.deepEqual(storage.workspaceIntent.steps.map(s => [s.id, s.start, s.end]), [
    ["two", 1, 2], ["one", 3, 3], ["three", 4, 4]
  ]);
  assert.equal((await log.moveStep("c", "up")).success, true);
  assert.deepEqual(storage.actionOrder, ["c", "b", "a", "d"]);
  assert.equal(storage.workspaceIntent.steps[2].open, true);
});

test("editing an inherited anchor preserves the insertion point", async () => {
  const storage = createMockChromeStorage({
    actionOrder: ["a", "b", "c"],
    "action:b": { id: "b", type: "type", value: "before" },
    workspaceOrigin: { caseId: "parent", originalActions: [{ actionId: "b" }] }
  });
  const { createActionLog } = await import("../background/recording/action-log.js");
  const { appendAction } = await import("../background/store/actions.js");
  const log = createActionLog({ notifyStepsUpdated() {} });
  await log.setInsertPoint("b");
  await log.editInputValue("b", "after");
  const copyId = storage.actionOrder[1];
  assert.notEqual(copyId, "b");
  await appendAction({ id: "x" }, {}, { beforeActionId: storage.insertBeforeActionId });
  assert.deepEqual(storage.actionOrder, ["a", "x", copyId, "c"]);
});

test("editing an assertion note preserves all 31 checks", async () => {
  const checks = Array.from({ length: 31 }, (_, i) => ({ id: String(i), mode: "visible", expected: "" }));
  const storage = createMockChromeStorage({
    actionOrder: ["a"], "action:a": { id: "a", type: "assert", assertion: { checks } }
  });
  const { createActionLog } = await import("../background/recording/action-log.js");
  const log = createActionLog({ notifyStepsUpdated() {} });
  assert.equal((await log.editAssertNote("a", "updated", checks)).success, true);
  assert.deepEqual(storage["action:a"].assertion, { checks, note: "updated" });
});

test("moveStep reorders adjacent steps and clears activeCaseId", async () => {
  const storage = createMockChromeStorage({
    activeCaseId: "case_1",
    actionOrder: ["a", "b", "c"],
    "action:a": { id: "a", type: "click" },
    "action:b": { id: "b", type: "type" },
    "action:c": { id: "c", type: "click" }
  });
  const { createActionLog } = await import(`../background/recording/action-log.js?t=${Date.now() + 1}`);
  const actionLog = createActionLog({
    t: (_, __, fb) => fb,
    scope: {},
    screenshots: {},
    mediaCleanup: {},
    notifyStepsUpdated() {}
  });

  assert.equal((await actionLog.moveStep("a", "up")).success, false);
  assert.equal((await actionLog.moveStep("b", "up")).success, true);
  assert.deepEqual(storage.actionOrder, ["b", "a", "c"]);
  assert.equal(storage.activeCaseId, null);

  assert.equal((await actionLog.moveStep("a", "down")).success, true);
  assert.deepEqual(storage.actionOrder, ["b", "c", "a"]);
  assert.equal((await actionLog.moveStep("a", "down")).success, false);
});

test("reorderStep moves steps across arbitrary positions by target action or index and handles no-ops", async () => {
  const storage = createMockChromeStorage({
    activeCaseId: "case_2",
    actionOrder: ["a", "b", "c", "d"],
    "action:a": { id: "a", type: "click" },
    "action:b": { id: "b", type: "type" },
    "action:c": { id: "c", type: "click" },
    "action:d": { id: "d", type: "assert" }
  });
  let updates = 0;
  const { createActionLog } = await import(`../background/recording/action-log.js?t=${Date.now() + 2}`);
  const actionLog = createActionLog({
    t: (_, __, fb) => fb,
    scope: {},
    screenshots: {},
    mediaCleanup: {},
    notifyStepsUpdated() { updates++; }
  });

  // Dropping onto the same effective slot is a no-op and does not clear activeCaseId.
  const noOp = await actionLog.reorderStep("b", { targetActionId: "a", position: "after" });
  assert.equal(noOp.success, true);
  assert.equal(noOp.moved, false);
  assert.deepEqual(storage.actionOrder, ["a", "b", "c", "d"]);
  assert.equal(storage.activeCaseId, "case_2");
  assert.equal(updates, 0);

  // Dragging step 4 ("d") before step 2 ("b") -> ["a", "d", "b", "c"].
  const forward = await actionLog.reorderStep("d", { targetActionId: "b", position: "before" });
  assert.deepEqual(forward, { success: true, moved: true, fromIndex: 3, toIndex: 1 });
  assert.deepEqual(storage.actionOrder, ["a", "d", "b", "c"]);
  assert.equal(storage.activeCaseId, null);
  assert.equal(updates, 1);

  // Dragging step 1 ("a") after step 3 ("b") -> ["d", "b", "a", "c"].
  const backward = await actionLog.reorderStep("a", { targetActionId: "b", position: "after" });
  assert.deepEqual(backward, { success: true, moved: true, fromIndex: 0, toIndex: 2 });
  assert.deepEqual(storage.actionOrder, ["d", "b", "a", "c"]);
  assert.equal(updates, 2);

  // Reordering directly by index moves "c" to the front.
  const byIndex = await actionLog.reorderStep("c", 0);
  assert.deepEqual(byIndex, { success: true, moved: true, fromIndex: 3, toIndex: 0 });
  assert.deepEqual(storage.actionOrder, ["c", "d", "b", "a"]);

  // Invalid source or target returns an error without mutating order.
  assert.equal((await actionLog.reorderStep("missing", { targetActionId: "a", position: "before" })).success, false);
  assert.equal((await actionLog.reorderStep("a", { targetActionId: "missing", position: "before" })).success, false);
  assert.equal((await actionLog.reorderStep("a", 99)).success, false);
  assert.deepEqual(storage.actionOrder, ["c", "d", "b", "a"]);
});

test("findRedundantSteps flags duplicate rapid clicks and unchanged repeats while sparing real interactions", () => {
  const { findRedundantSteps } = loadRedundantSteps();
  const btn = { tagName: "button", id: "save", domPath: "form > button#save" };
  const box = { tagName: "input", type: "checkbox", domPath: "form > input#agree" };
  const actions = [
    { id: "1", type: "click", pageName: "page1", url: "https://a.test", timestamp: 1000, target: btn },
    { id: "2", type: "click", pageName: "page1", url: "https://a.test", timestamp: 1400, target: btn }, // redundant rapid click
    { id: "3", type: "click", pageName: "page1", url: "https://a.test", timestamp: 5000, target: btn }, // spaced >1.5s -> keep
    { id: "4", type: "click", pageName: "page1", url: "https://a.test", timestamp: 5200, target: box, checkedState: true },
    { id: "5", type: "click", pageName: "page1", url: "https://a.test", timestamp: 5400, target: box, checkedState: false }, // toggle -> keep
    { id: "6", type: "hover", pageName: "page1", url: "https://a.test", timestamp: 6000, target: btn },
    { id: "7", type: "hover", pageName: "page1", url: "https://a.test", timestamp: 6500, target: btn }, // duplicate hover
    { id: "8", type: "select", pageName: "page1", url: "https://a.test", timestamp: 7000, target: { tagName: "select", id: "r", domPath: "select#r" }, value: "1", label: "One" },
    { id: "9", type: "select", pageName: "page1", url: "https://a.test", timestamp: 7200, target: { tagName: "select", id: "r", domPath: "select#r" }, value: "1", label: "One" }, // duplicate select
    { id: "10", type: "pressKey", pageName: "page1", url: "https://a.test", timestamp: 8000, target: btn, key: "ArrowDown" },
    { id: "11", type: "pressKey", pageName: "page1", url: "https://a.test", timestamp: 8100, target: btn, key: "ArrowDown" } // intentional nav -> keep
  ];

  const found = findRedundantSteps(actions);
  assert.deepEqual(Array.from(found, item => item.actionId), ["2", "7", "9"]);
});
