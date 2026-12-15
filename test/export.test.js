/** Paired before/after screenshot export. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { strFromU8, strToU8, unzipSync } = require("fflate");

function loadExport(blobs, settings = {}, generator = { generate: () => "# Recorded workflow\n" }) {
  let downloaded = null;
  const anchor = {
    click() {},
    remove() {},
    href: "",
    download: ""
  };
  const context = {
    chrome: { storage: { local: { get: async key => ({ [key]: settings[key] }) } } },
    Blob,
    Uint8Array,
    URL: {
      createObjectURL(blob) {
        downloaded = { blob, filename: anchor.download };
        return "blob:test";
      },
      revokeObjectURL() {}
    },
    document: {
      body: { appendChild() {} },
      createElement() { return anchor; }
    },
    setTimeout(callback) { callback(); },
    fflate: require("fflate"),
    RecorderI18n: { t: (key, subs, fallback) => fallback },
    RecorderBridge: { getBlob: async key => blobs.get(key) || null },
    StepDocGenerator: generator
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "ui", "lib", "archive-stream.js"), "utf8"), context);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "ui", "lib", "export.js"), "utf8"),
    context
  );
  return {
    api: context.RecorderExport,
    downloaded: () => downloaded && { ...downloaded, filename: anchor.download }
  };
}

test("one step exports its before and after frames as a labelled pair", async () => {
  const blobs = new Map([
    ["before-key", new Blob(["before-frame"], { type: "image/jpeg" })],
    ["after-key", new Blob(["after-frame"], { type: "image/jpeg" })]
  ]);
  const { api, downloaded } = loadExport(blobs);

  await api.exportWorkflow([{
    id: "step_1",
    type: "click",
    screenshotBeforeKey: "before-key",
    screenshotKey: "after-key"
  }], "paired-capture");

  const archive = downloaded();
  assert.ok(archive);
  assert.equal(archive.filename, "paired-capture.zip");
  const files = unzipSync(new Uint8Array(await archive.blob.arrayBuffer()));
  assert.equal(strFromU8(files["paired-capture/screenshots/step-001-click-before.jpg"]), "before-frame");
  assert.equal(strFromU8(files["paired-capture/screenshots/step-001-click-after.jpg"]), "after-frame");

  const markdown = strFromU8(files["paired-capture/paired-capture.md"]);
  assert.match(markdown, /Step 1 before: screenshots\/step-001-click-before\.jpg/);
  assert.match(markdown, /Step 1 after: screenshots\/step-001-click-after\.jpg/);
});

test("a legacy step with one frame still exports cleanly", async () => {
  const blobs = new Map([
    ["after-key", new Blob(["after-frame"], { type: "image/jpeg" })]
  ]);
  const { api, downloaded } = loadExport(blobs);

  await api.exportWorkflow([{
    id: "step_1",
    type: "navigate",
    screenshotKey: "after-key"
  }], "legacy-capture");

  const files = unzipSync(new Uint8Array(await downloaded().blob.arrayBuffer()));
  assert.ok(files["legacy-capture/screenshots/step-001-navigate-after.jpg"]);
  assert.equal(files["legacy-capture/screenshots/step-001-navigate-before.jpg"], undefined);
});

test("a recording made without screenshots still exports its document", async () => {
  const { api, downloaded } = loadExport(new Map());

  await api.exportWorkflow([
    { id: "step_1", type: "navigate", pageName: "page1", url: "https://example.test/", screenshotSkippedReason: "capture-disabled" },
    { id: "step_2", type: "click", pageName: "page1", screenshotSkippedReason: "capture-disabled" }
  ], "no-screenshots");

  const files = unzipSync(new Uint8Array(await downloaded().blob.arrayBuffer()));
  // The document is the whole point of the export, so it has to be there even when
  // there is not a single image to reference.
  const markdown = strFromU8(files["no-screenshots/no-screenshots.md"]);
  assert.match(markdown, /Recorded workflow/);
  assert.doesNotMatch(markdown, /## Step screenshots/);
  assert.deepEqual(Object.keys(files).filter(name => name.includes("/screenshots/")), []);
});

test("the saved preference skips screenshot reads in both single and batch document exports", async () => {
  const { api, downloaded } = loadExport({
    get() { assert.fail("a text-only export should not read screenshots"); }
  }, { exportScreenshots: false });
  const actions = [{ type: "click", screenshotBeforeKey: "before-key", screenshotKey: "after-key" }];

  await api.exportWorkflow(actions, "single");
  const single = unzipSync(new Uint8Array(await downloaded().blob.arrayBuffer()));
  assert.deepEqual(Object.keys(single), ["single/single.md"]);
  assert.equal(strFromU8(single["single/single.md"]), "# Recorded workflow\n");

  await api.exportWorkflowBatch([{ name: "first", actions }, { name: "second", actions }], "batch");
  const batch = unzipSync(new Uint8Array(await downloaded().blob.arrayBuffer()));
  assert.deepEqual(Object.keys(batch), ["first/first.md", "second/second.md"]);
  for (const document of Object.values(batch)) {
    assert.equal(strFromU8(document), "# Recorded workflow\n");
  }
});

test("batch export keeps cases whose names collide with generated ZIP directories", async () => {
  const { api, downloaded } = loadExport(new Map(), {}, { generate: actions => actions[0].id });
  const longName = "长".repeat(120);
  const names = ["审批", "审批", "审批-2", "Report", "report", longName, longName];
  await api.exportWorkflowBatch(names.map((name, index) => ({ name, actions: [{ id: `case-${index}` }] })), "batch", false);

  const files = unzipSync(new Uint8Array(await downloaded().blob.arrayBuffer()));
  const folders = ["审批", "审批-3", "审批-2", "Report", "report-2", longName, `${longName.slice(0, 118)}-2`];
  assert.deepEqual(Object.keys(files), folders.map(folder => `${folder}/${folder}.md`));
  for (const [index, folder] of folders.entries()) {
    assert.equal(strFromU8(files[`${folder}/${folder}.md`]), `case-${index}`);
  }
});
