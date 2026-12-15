const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");

test("package script includes runtime directories and excludes development files", () => {
  const source = fs.readFileSync(path.join(root, "scripts", "package.js"), "utf8");

  for (const directory of ["_locales", "background", "content", "shared", "ui", "icons", "vendor"]) {
    assert.match(source, new RegExp(`collectFiles\\(\"${directory}\"\\)`));
  }
  assert.doesNotMatch(source, /collectFiles\("(?:test|e2e|docs|scripts|node_modules)"\)/);
  assert.match(source, /validateManifestFiles\(\)/);
  assert.match(source, /fs\.rmSync\(outputRoot/);
  assert.match(source, /const archiveRoot = "workflow-recorder"/);
  assert.match(source, /path\.posix\.join\(relativeDirectory, entry\.name\)/);
  assert.match(source, /archiveFiles\[`\$\{archiveRoot\}\/\$\{relativePath\}`\]/);
  // Programmatically injected content scripts are invisible to the manifest, so
  // the packager validates them separately.
  assert.match(source, /collectInjectedFiles\(\)/);
});

test("both release ZIPs are reproducible across time zones", t => {
  const tempParent = fs.realpathSync(os.tmpdir());
  const tempRoot = fs.mkdtempSync(path.join(tempParent, "workflow-recorder-package-"));
  t.after(() => {
    const resolved = fs.realpathSync(tempRoot);
    assert.equal(resolved, tempRoot);
    assert.equal(path.dirname(resolved), tempParent);
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  for (const file of ["manifest.json", "LICENSE", "_locales", "background", "content", "shared", "ui", "icons", "vendor", "scripts/package.js"]) {
    fs.cpSync(path.join(root, file), path.join(tempRoot, file), { recursive: true });
  }
  const nodePath = [path.join(root, "node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  const files = new Map();
  for (const timeZone of ["Etc/UTC", "Asia/Shanghai"]) {
    execFileSync(process.execPath, ["scripts/package.js"], {
      cwd: tempRoot,
      env: { ...process.env, TZ: timeZone, NODE_PATH: nodePath }
    });
    const dist = path.join(tempRoot, "dist");
    const { packageName, webStorePackageName } = JSON.parse(fs.readFileSync(path.join(dist, "package-manifest.json"), "utf8"));
    for (const name of [packageName, webStorePackageName]) {
      const bytes = fs.readFileSync(path.join(dist, `${name}.zip`));
      if (files.has(name)) assert.ok(files.get(name).equals(bytes), `${name}.zip differs by time zone`);
      else files.set(name, bytes);
    }
  }
});

test("every programmatically injected content script exists", () => {
  const injection = fs.readFileSync(
    path.join(root, "background", "recording", "injection.js"),
    "utf8"
  );
  const batches = /export const INJECTION_BATCHES\s*=\s*\[([\s\S]*?)\n\];/.exec(injection);
  assert.ok(batches, "INJECTION_BATCHES must stay statically readable for the packager");

  const files = [...batches[1].matchAll(/"([^"]+)"/g)].map(match => match[1]);
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(root, file)), `injected file is missing: ${file}`);
  }
});

test("project declares Node 20 and reproducible verification commands", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  assert.equal(pkg.engines.node, ">=20");
  assert.equal(pkg.scripts.build, "npm run package");
  assert.equal(pkg.scripts.lint, "node scripts/check-js.js");
  assert.equal(pkg.scripts.package, "node scripts/package.js");
});

test("extension, npm package and lockfile versions stay in sync", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  // npm accepts a UTF-8 BOM in lockfiles; normalize it for JSON.parse as well.
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8").replace(/^\uFEFF/, ""));
  assert.equal(pkg.version, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
});
