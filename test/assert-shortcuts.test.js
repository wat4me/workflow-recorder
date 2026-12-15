const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

function loadShortcuts() {
  const context = {};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "shared", "shortcuts.js"), "utf8"), context);
  return context.RecorderShortcuts;
}

function loadGenerator() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "ui", "lib", "doc-generator.js"), "utf8"), context);
  return context.window.StepDocGenerator;
}

test("shortcuts normalize, validate, and match across Windows and macOS Option keycodes", () => {
  const shortcuts = loadShortcuts();
  assert.deepEqual({ ...shortcuts.normalizeShortcuts(null) }, { hover: "Alt+H", assert: "Alt+A" });
  assert.equal(shortcuts.normalizeShortcut("shift+ctrl+v", "Alt+A"), "Ctrl+Shift+V");
  assert.equal(shortcuts.normalizeShortcut("a", "Alt+A"), "Alt+A");
  assert.equal(shortcuts.normalizeShortcut("", "Alt+A"), "");

  assert.deepEqual({ ...shortcuts.shortcutFromEvent({ key: "a", altKey: true, code: "KeyA" }) }, {
    valid: true, shortcut: "Alt+A"
  });
  // macOS Option+A reports event.key === "å" while event.code === "KeyA".
  assert.equal(shortcuts.matchesShortcut({ key: "å", code: "KeyA", altKey: true }, "Alt+A"), true);
  assert.equal(shortcuts.matchesShortcut({ key: "a", code: "KeyA", ctrlKey: true }, "Alt+A"), false);
  assert.equal(shortcuts.shortcutFromEvent({ key: "k" }).reason, "modifier-required");
  assert.equal(shortcuts.shortcutFromEvent({ key: "Shift", shiftKey: true }).reason, "modifier-only");
});

test("assert evidence collector reads visibility, text, form values, and checked/disabled state", () => {
  const context = {
    window: {
      getComputedStyle: el => el.style,
      SemanticElementAnalyzer: { getElementText: el => el.textContent }
    },
    RecorderTargeting: { readCheckableState: el => el.checkedState }
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "content", "assert-picker.js"), "utf8"), context);
  const { readAssertionEvidence } = context.RecorderAssertPicker;

  const toast = {
    isConnected: true,
    tagName: "DIV",
    textContent: "  审批已通过  ",
    style: { display: "block", visibility: "visible", opacity: "1" },
    getBoundingClientRect: () => ({ width: 120, height: 32 }),
    getAttribute: () => null
  };
  assert.deepEqual(JSON.parse(JSON.stringify(readAssertionEvidence(toast))), {
    visible: true,
    text: "审批已通过"
  });

  const disabledBox = {
    isConnected: true,
    tagName: "INPUT",
    textContent: "",
    disabled: true,
    checkedState: true,
    style: { display: "inline-block", visibility: "visible", opacity: "1" },
    getBoundingClientRect: () => ({ width: 16, height: 16 }),
    getAttribute: name => (name === "type" ? "checkbox" : null)
  };
  assert.deepEqual(JSON.parse(JSON.stringify(readAssertionEvidence(disabledBox))), {
    visible: true,
    checked: true,
    disabled: true
  });
});

test("doc-generator renders assert checkpoints with semantic outcomes, multi-check items, and tester notes", () => {
  const generator = loadGenerator();
  // Legacy single-element assert format stays supported and avoids DOM-coupled wording.
  const legacyDoc = generator.generate([{
    type: "assert",
    pageName: "page1",
    target: { tagName: "span", className: "status-badge", role: "status", accessibleName: "审批状态" },
    accessibility: { status: "captured", role: "status", name: "审批已通过", properties: {} },
    assertion: { visible: true, text: "审批已通过", note: "提交后状态应变为已通过" }
  }]);

  assert.match(legacyDoc, /1\. \[page1\] verify page outcome \(1 check\): "提交后状态应变为已通过"/);
  assert.match(legacyDoc, /Check 1 \[text\]: "审批状态" should display "审批已通过" \| locator hint: status "审批状态"/);
  assert.match(legacyDoc, /AXTree \(browser-computed\): \{"role":"status","name":"审批已通过","properties":\{\}\}/);
  assert.match(legacyDoc, /Expected outcome \(tester note\): "提交后状态应变为已通过"/);
  assert.doesNotMatch(legacyDoc, /verify DOM/);
  assert.equal(generator.getActionLabel("assert"), "断言");

  // Multi-item checkpoint mixes visible, text, nonEmpty sample, and custom checks.
  const multiDoc = generator.generate([{
    type: "assert",
    pageName: "page1",
    target: { tagName: "span", role: "status", accessibleName: "订单状态" },
    assertion: {
      note: "核对下单结果",
      checks: [
        { id: "c1", mode: "text", label: "订单状态", expected: "待发货", sample: "待发货", target: { tagName: "span", role: "status", accessibleName: "订单状态" } },
        { id: "c2", mode: "nonEmpty", label: "订单号", expected: "", sample: "ORD-20260401-001", target: { tagName: "span", id: "order-no" } },
        { id: "c3", mode: "visible", label: "支付按钮", expected: "", target: { tagName: "button", accessibleName: "去支付" } },
        { id: "c4", mode: "custom", expected: "页面不应出现报错提示" }
      ]
    }
  }]);
  assert.match(multiDoc, /1\. \[page1\] verify page outcome \(4 checks\): "核对下单结果"/);
  assert.match(multiDoc, /Check 1 \[text\]: "订单状态" should display "待发货"/);
  assert.match(multiDoc, /Check 2 \[data present \/ non-empty\]: "订单号" should contain non-empty data \(recorded sample: "ORD-20260401-001"\)/);
  assert.match(multiDoc, /Check 3 \[element visible\]: "支付按钮" should be visible/);
  assert.match(multiDoc, /Check 4 \[expected outcome\]: 页面不应出现报错提示/);

  const multiDesc = generator.describeStep({
    type: "assert",
    pageName: "page1",
    target: { tagName: "span", role: "status", accessibleName: "订单状态" },
    assertion: {
      checks: [
        { id: "c1", mode: "text", label: "订单状态", expected: "待发货", sample: "待发货" },
        { id: "c2", mode: "nonEmpty", label: "订单号", expected: "", sample: "ORD-20260401-001" },
        { id: "c3", mode: "visible", label: "支付按钮", expected: "" },
        { id: "c4", mode: "custom", expected: "页面不应出现报错提示" }
      ]
    }
  });
  assert.match(multiDesc.tooltip, /1\. 显示「待发货」/);
  assert.match(multiDesc.tooltip, /2\. 订单号有值（非空，样本：ORD-20260401-001）/);
  assert.match(multiDesc.tooltip, /3\. 支付按钮存在且可见/);
  assert.match(multiDesc.tooltip, /4\. 页面不应出现报错提示/);
  assert.doesNotMatch(multiDesc.tooltip, /…|\.\.\./);
});

test("editAssertNote updates assertion note and checks via actionLog with copy-on-write safety", async () => {
  const storage = {
    actionOrder: ["a1"],
    "action:a1": { id: "a1", type: "assert", target: { tagName: "span" }, assertion: { visible: true, text: "OK" } },
    activeCaseId: "case_1"
  };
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
  const { createActionLog } = await import(`../background/recording/action-log.js?t=${Date.now()}`);
  const actionLog = createActionLog({
    t: (_, __, fb) => fb,
    scope: {},
    screenshots: {},
    mediaCleanup: {},
    notifyStepsUpdated() {}
  });
  const res = await actionLog.editAssertNote("a1", "确认提示出现");
  assert.equal(res.success, true);
  assert.equal(storage["action:a1"].assertion.note, "确认提示出现");
  assert.equal(storage.activeCaseId, null);

  const updatedChecks = await actionLog.editAssertNote("a1", "核对结果", [
    { id: "c1", mode: "nonEmpty", label: "单号", expected: "", sample: "NO-001" },
    { id: "c2", mode: "custom", expected: "页面无报错" }
  ]);
  assert.equal(updatedChecks.success, true);
  assert.equal(storage["action:a1"].assertion.checks.length, 2);
  assert.equal(storage["action:a1"].assertion.checks[0].mode, "nonEmpty");
  assert.equal(storage["action:a1"].assertion.checks[1].expected, "页面无报错");

  const emptyChecks = await actionLog.editAssertNote("a1", "", [{ id: "c3", mode: "custom", expected: "   " }]);
  assert.equal(emptyChecks.success, false);

  const cleared = await actionLog.editAssertNote("a1", "   ");
  assert.equal(cleared.success, true);
  assert.equal("note" in storage["action:a1"].assertion, false);
});

test("assert steps skip before-frame capture so they store only one clean screenshot", async () => {
  const storage = {
    isRecording: true,
    recordingTabIds: [1],
    tabsMapping: { 1: "page1" },
    nextPageNumber: 2,
    actionOrder: []
  };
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
  let storedBefore = 0;
  let scheduled = 0;
  const { createActionLog } = await import(`../background/recording/action-log.js?t=${Date.now() + 1}`);
  const actionLog = createActionLog({
    t: (_, __, fb) => fb,
    scope: { findBrowserContextChange: () => null },
    screenshots: {
      snapshotFrameData: () => "data:image/jpeg;base64,abc",
      beforeKeyFor: id => `before:${id}`,
      storeFrameBlob: async () => { storedBefore++; return "before:a"; },
      schedule() { scheduled++; }
    },
    mediaCleanup: { deleteUnreferenced: async () => ({ deleted: 0 }) },
    notifyStepsUpdated() {}
  });
  await actionLog.log({
    id: "assert-1",
    type: "assert",
    url: "https://example.test",
    timestamp: 1000,
    target: { tagName: "span", text: "OK" },
    assertion: { visible: true, text: "OK", checks: [{ id: "c1", mode: "text", expected: "OK" }] }
  }, { id: 1, url: "https://example.test" });

  assert.equal(storedBefore, 0);
  assert.equal(storage["action:assert-1"].screenshotBeforeKey, undefined);
  assert.equal(scheduled, 1);
});
