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

const sampleActions = [
  { type: "navigate", pageName: "page1", timestamp: 1700000000000, url: "https://example.test/form", title: "审批表单" },
  { type: "click", pageName: "page1", timestamp: 1700000001000, url: "https://example.test/form", target: { tagName: "button", role: "button", accessibleName: "提交" } },
  { type: "assert", pageName: "page1", timestamp: 1700000002000, url: "https://example.test/form", target: { tagName: "span", role: "status" }, assertion: { visible: true, text: "已提交", note: "出现成功提示" } }
];

test("automation and bugReport templates frame the same workflow evidence for different AI goals", () => {
  const generator = loadGenerator();
  for (const lang of ["zh_CN", "en"]) {
    const auto = generator.generateTask("提交审批", sampleActions, lang, null, "automation");
    assert.match(auto, /Playwright/);
    assert.match(auto, /verify page outcome/);
    assert.match(auto, /AX/);

    const bug = generator.generateTask("提交审批", sampleActions, lang, null, "bugReport");
    assert.match(bug, /Bug/);
    assert.match(bug, /verify page outcome/);
  }
});

test("SOP template produces a clean human-readable step guide with intent sections", () => {
  const generator = loadGenerator();
  const intent = { steps: [{ id: "s1", start: 1, end: 3, title: "提交表单", goal: "完成一次提交" }] };
  const zhSop = generator.generateTask("提交审批", sampleActions, "zh_CN", intent, "sop");
  assert.match(zhSop, /^# 提交审批/m);
  assert.match(zhSop, /### 1\. 提交表单/);
  assert.match(zhSop, /> 目标：完成一次提交/);
  assert.match(zhSop, /1\. 打开页面：审批表单/);
  assert.match(zhSop, /预期结果：出现成功提示/);
  assert.doesNotMatch(zhSop, /AXTree \(browser-computed\)|dom context:/);

  const enSop = generator.generateTask("Submit approval", sampleActions, "en", intent, "sop");
  assert.match(enSop, /^# Submit approval/m);
  assert.match(enSop, /## Pages/);
  assert.match(enSop, /Expected: 出现成功提示/);
});
