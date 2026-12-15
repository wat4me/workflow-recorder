const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");

function loadGenerator() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "ui", "lib", "doc-generator.js"), "utf8"), context);
  return context.window.StepDocGenerator;
}

function loadContentMainHelpers() {
  const listeners = new Map();
  class Element {
    constructor(tag = "div", attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.classList = [];
      this.parentElement = null;
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    hasAttribute(name) { return name in this.attrs; }
    matches() { return false; }
  }
  const sent = [];
  const context = {
    Element,
    console,
    Date,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    location: { href: "https://example.test/app" },
    document: {
      title: "App",
      body: new Element("body"),
      documentElement: new Element("html"),
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); }
    },
    chrome: {
      storage: {
        local: { get: (_, cb) => cb({ isRecording: false }) },
        onChanged: { addListener() {} }
      },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: (msg, cb) => { sent.push(msg); cb?.({ success: true }); }
      }
    },
    RecorderPageStability: {
      create: () => ({
        start() {}, stop() {},
        getEffectVersion: () => 0,
        traceClick: () => "clk_1",
        confirmClickInputClear: () => false
      })
    },
    RecorderScreencastFramePrimer: { create: () => ({ dispose() {} }) },
    RecorderDragRecorder: {
      create: () => ({
        shouldSuppressClick: () => false,
        handleMouseMove() {}, handlePointerDown() {}, handlePointerMove() {},
        handlePointerUp() {}, handlePointerCancel() {}, handleMouseDown() {},
        handleMouseUp() {}, handleNativeDragStart() {}, handleNativeDragOver() {},
        handleNativeDrop() {}, handleNativeDragEnd() {}, reset() {}
      })
    },
    RecorderInputRecorder: {
      create: () => ({
        flush() {}, flushClickClear() {}, reset() {},
        handleBeforeInput() {}, handleFocus() {}, handleBlur() {},
        handleChange() {}, handleInput() {}, markUserTouched() {},
        scheduleCommittedCheck() {}
      })
    },
    SemanticElementAnalyzer: { analyze: el => ({ tagName: el.tagName.toLowerCase() }) },
    getComputedStyle: () => ({ cursor: "auto" })
  };
  context.window = context;
  context.top = context;
  context.globalThis = context;
  context.addEventListener = () => {};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "shared", "protocol.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "content", "targeting.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "content", "main.js"), "utf8"), context);
  return { formatShortcutKey: context.RecorderKeyFormatting.formatShortcutKey, targeting: context.RecorderTargeting };
}

test("formatShortcutKey captures workflow shortcuts while skipping ordinary typing and DevTools chords", () => {
  const { formatShortcutKey } = loadContentMainHelpers();
  assert.equal(formatShortcutKey({ key: "Enter" }, true), "Enter");
  assert.equal(formatShortcutKey({ key: "Tab", shiftKey: true }, true), "Shift+Tab");
  assert.equal(formatShortcutKey({ key: "Enter", ctrlKey: true }, true), "Ctrl+Enter");
  assert.equal(formatShortcutKey({ key: "s", ctrlKey: true }, true), "Ctrl+S");
  assert.equal(formatShortcutKey({ key: "s", metaKey: true }, false), "Meta+S");
  assert.equal(formatShortcutKey({ key: "z", ctrlKey: true, shiftKey: true }, true), "Ctrl+Shift+Z");

  // Copy/paste/select-all skipped inside editable fields, captured outside (e.g. tables/grids).
  assert.equal(formatShortcutKey({ key: "c", ctrlKey: true }, true), null);
  assert.equal(formatShortcutKey({ key: "v", ctrlKey: true }, true), null);
  assert.equal(formatShortcutKey({ key: "a", ctrlKey: true }, true), null);
  assert.equal(formatShortcutKey({ key: "c", ctrlKey: true }, false), "Ctrl+C");
  assert.equal(formatShortcutKey({ key: "v", ctrlKey: true }, false), "Ctrl+V");

  // Navigation and deletion keys recorded outside editable fields only.
  assert.equal(formatShortcutKey({ key: "Delete" }, true), null);
  assert.equal(formatShortcutKey({ key: "Delete" }, false), "Delete");
  assert.equal(formatShortcutKey({ key: "ArrowDown" }, true), null);
  assert.equal(formatShortcutKey({ key: "ArrowDown" }, false), "ArrowDown");
  assert.equal(formatShortcutKey({ key: "F2" }, false), "F2");

  // Ignored: IME composing, standalone modifiers, AltGr, DevTools, plain letters, repeat combos.
  assert.equal(formatShortcutKey({ key: "Enter", isComposing: true }, true), null);
  assert.equal(formatShortcutKey({ key: "Control", ctrlKey: true }, false), null);
  assert.equal(formatShortcutKey({ key: "q", ctrlKey: true, altKey: true }, true), null);
  assert.equal(formatShortcutKey({ key: "F12" }, false), null);
  assert.equal(formatShortcutKey({ key: "i", ctrlKey: true, shiftKey: true }, false), null);
  assert.equal(formatShortcutKey({ key: "a" }, false), null);
  assert.equal(formatShortcutKey({ key: "s", ctrlKey: true, repeat: true }, false), null);
});

test("readCheckableState reads native checkbox/radio and ARIA switch states", () => {
  const { targeting } = loadContentMainHelpers();
  assert.equal(targeting.readCheckableState({ tagName: "INPUT", getAttribute: k => (k === "type" ? "checkbox" : null), checked: true }), true);
  assert.equal(targeting.readCheckableState({ tagName: "INPUT", getAttribute: k => (k === "type" ? "checkbox" : null), checked: false, indeterminate: true }), "mixed");
  assert.equal(targeting.readCheckableState({ tagName: "BUTTON", getAttribute: k => ({ role: "switch", "aria-checked": "false" }[k] ?? null) }), false);
  assert.equal(targeting.readCheckableState({ tagName: "BUTTON", getAttribute: () => null }), undefined);
});

test("doc-generator renders upload, double-click, right-click, and checked states clearly", () => {
  const generator = loadGenerator();
  const doc = generator.generate([
    {
      type: "upload",
      pageName: "page1",
      target: { tagName: "input", id: "attachment", type: "file", accessibleName: "附件" },
      files: [
        { name: "contract.pdf", size: 131072, type: "application/pdf" },
        { name: "notes.txt", size: 512, type: "text/plain" }
      ]
    },
    {
      type: "upload",
      pageName: "page1",
      target: { tagName: "input", id: "attachment", type: "file" },
      files: []
    },
    {
      type: "dblclick",
      pageName: "page1",
      target: { tagName: "tr", className: "row-item", role: "row", accessibleName: "采购申请 #102", roleSource: "HTML tag", accessibleNameSource: "element text" },
      accessibility: { status: "captured", role: "row", name: "采购申请 #102", properties: {} }
    },
    {
      type: "rightClick",
      pageName: "page1",
      target: { tagName: "div", className: "file-card", accessibleName: "月度报表" },
      customTargetName: "报表卡片"
    },
    {
      type: "click",
      pageName: "page1",
      target: { tagName: "input", id: "agree", type: "checkbox", role: "checkbox", accessibleName: "同意协议", roleSource: "input[type]", accessibleNameSource: "label[for]" },
      checkedState: true
    }
  ]);

  assert.match(doc, /1\. \[page1\] upload <input id="attachment" type="file"> -> \["contract\.pdf" \(128 KB, application\/pdf\), "notes\.txt" \(512 B, text\/plain\)\]/);
  assert.match(doc, /2\. \[page1\] clear files on <input id="attachment" type="file">/);
  assert.match(doc, /3\. \[page1\] double-click DOM <tr class="row-item"> -> row "采购申请 #102"/);
  assert.match(doc, /4\. \[page1\] right-click DOM <div class="file-card"> -> "月度报表"/);
  assert.match(doc, /User modified name: "月度报表" -> "报表卡片"/);
  assert.match(doc, /5\. \[page1\] click DOM <input id="agree" type="checkbox"> -> checkbox "同意协议"/);
  assert.match(doc, /State after click: checked/);

  assert.equal(generator.getActionLabel("upload"), "上传");
  assert.equal(generator.getActionLabel("dblclick"), "双击");
  assert.equal(generator.getActionLabel("rightClick"), "右键");
});

test("dblclick folds immediately preceding same-target clicks and preserves the earliest before-frame", async () => {
  const storage = {
    isRecording: true,
    recordingTabIds: [1],
    tabsMapping: { 1: "page1" },
    nextPageNumber: 2,
    actionOrder: []
  };
  const deletedKeys = [];
  const storedFrames = [];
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
    scope: { findBrowserContextChange: () => null },
    screenshots: {
      snapshotFrameData: () => ({ data: "frame" }),
      beforeKeyFor: id => `screenshot:${id}:b1`,
      storeFrameBlob: async key => { storedFrames.push(key); return key; },
      schedule() {}
    },
    mediaCleanup: {
      deleteUnreferenced: async keys => { deletedKeys.push(...keys); return { deleted: keys.length }; }
    },
    notifyStepsUpdated() {}
  });

  const tab = { id: 1, url: "https://example.test/list" };
  const target = { tagName: "tr", domPath: "table > tbody > tr:nth-child(2)" };
  await actionLog.log({ id: "c1", type: "click", url: tab.url, timestamp: 1000, target }, tab);
  await actionLog.log({ id: "c2", type: "click", url: tab.url, timestamp: 1180, target }, tab);
  await actionLog.log({ id: "d1", type: "dblclick", url: tab.url, timestamp: 1210, target }, tab);

  assert.deepEqual(storage.actionOrder, ["d1"]);
  assert.equal(storage["action:d1"].type, "dblclick");
  assert.equal(storage["action:d1"].screenshotBeforeKey, "screenshot:c1:b1");
  assert.ok(deletedKeys.includes("screenshot:c2:b1"));
  assert.ok(!deletedKeys.includes("screenshot:c1:b1"));

  // A click from much earlier (> 800ms) is not folded.
  await actionLog.log({ id: "c3", type: "click", url: tab.url, timestamp: 5000, target }, tab);
  await actionLog.log({ id: "d2", type: "dblclick", url: tab.url, timestamp: 6500, target }, tab);
  assert.deepEqual(storage.actionOrder, ["d1", "c3", "d2"]);
});

test("step signatures include upload files and checkedState", async () => {
  const { signatureOf } = await import(`../background/store/step-signature.js?t=${Date.now()}`);
  const a = signatureOf({ type: "upload", target: { tagName: "input" }, files: [{ name: "a.pdf", size: 10, type: "application/pdf" }] });
  const b = signatureOf({ type: "upload", target: { tagName: "input" }, files: [{ name: "b.pdf", size: 10, type: "application/pdf" }] });
  assert.notEqual(a, b);

  const c1 = signatureOf({ type: "click", target: { tagName: "input", type: "checkbox" }, checkedState: true });
  const c2 = signatureOf({ type: "click", target: { tagName: "input", type: "checkbox" }, checkedState: false });
  assert.notEqual(c1, c2);
});
