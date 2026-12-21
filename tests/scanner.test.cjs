const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { scan, configuration } = require("../scan-audio.cjs");

function fixture(t, codes = '["A1", "B2"]', folder = "audio/") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "audio-scanner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "audio"));
  fs.writeFileSync(path.join(root, "index.html"), `<script>
const AUDIO_FOLDER = ${JSON.stringify(folder)};
const AUDIO_EXT = ".flac";
const SINGERS = [
  { name: "Test", rounds: [${codes},], },
];
</script>`);
  for (const code of ["A1", "B2"]) fs.writeFileSync(path.join(root, "audio", `${code}.flac`), "fLaCtest");
  return root;
}

function has(report, code) {
  return report.findings.some(item => item.code === code);
}

test("valid fixture passes with deterministic results and no file changes", t => {
  const root = fixture(t);
  const files = ["index.html", "audio/A1.flac", "audio/B2.flac"];
  const before = files.map(file => fs.readFileSync(path.join(root, file)));
  const report = scan(root);
  assert.equal(report.exitCode, 0);
  assert.equal(report.expected, 2);
  assert.equal(report.checked, 2);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(scan(root), report);
  assert.deepEqual(files.map(file => fs.readFileSync(path.join(root, file))), before);
});

for (const scenario of [
  { name: "missing", code: "missing", change: file => fs.unlinkSync(file) },
  { name: "empty", code: "empty_file", change: file => fs.writeFileSync(file, "") },
  { name: "invalid header", code: "invalid_flac_header", change: file => fs.writeFileSync(file, "RIFFtest") },
  { name: "short header", code: "invalid_flac_header", change: file => fs.writeFileSync(file, "fLa") },
  { name: "high-bit header", code: "invalid_flac_header", change: file => fs.writeFileSync(file, Buffer.from([0xe6, 0xcc, 0xe1, 0xc3])) },
  { name: "directory in place of file", code: "not_file", change: file => { fs.unlinkSync(file); fs.mkdirSync(file); } },
  { name: "wrong case", code: "case_mismatch", change: file => fs.renameSync(file, file.replace("A1", "a1")) },
]) {
  test(`detects ${scenario.name}`, t => {
    const root = fixture(t);
    scenario.change(path.join(root, "audio/A1.flac"));
    const report = scan(root);
    assert.equal(report.exitCode, 1);
    assert.ok(has(report, scenario.code));
  });
}

test("unreferenced FLAC files are warnings, including nested and uppercase extensions", t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "audio/nested"));
  fs.writeFileSync(path.join(root, "audio/nested/extra.FLAC"), "fLaC");
  const report = scan(root);
  assert.equal(report.exitCode, 0);
  assert.ok(has(report, "unreferenced_audio"));
});

test("duplicate references fail validation", t => {
  assert.ok(has(scan(fixture(t, '["A1", "A1"]')), "duplicate_code"));
});

test("malformed and computed configuration is rejected without execution", t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "index.html"), `<script>
const AUDIO_FOLDER = "audio/";
const AUDIO_EXT = ".flac";
const SINGERS = process.exit(99);
</script>`);
  assert.ok(has(scan(root), "invalid_configuration"));
});

test("rejects missing declarations, invalid shapes, and duplicate keys", () => {
  for (const singers of ['[]', '[{name: "X", rounds: []}]', '[{name: "X", name: "Y", rounds: [["A"]]}]']) {
    assert.throws(() => configuration(`<script>
const AUDIO_FOLDER = "audio/";
const AUDIO_EXT = ".flac";
const SINGERS = ${singers};
</script>`));
  }
  assert.throws(() => configuration("<script></script>"));
});

test("comments and trailing commas are supported in literal configuration", t => {
  const root = fixture(t, '["A1", /* comment */ "B2",]');
  assert.equal(scan(root).exitCode, 0);
});

test("ignores commented-out declarations and declarations inside strings", t => {
  const root = fixture(t);
  const file = path.join(root, "index.html");
  const html = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, html.replace("<script>", `<script>
/*
const AUDIO_FOLDER = "wrong/";
*/
const example = \`
const SINGERS = [];
\`;
`));
  assert.equal(scan(root).exitCode, 0);
});

test("requires trailing folder slash to match browser URL concatenation", t => {
  assert.ok(has(scan(fixture(t, '["A1"]', "audio")), "invalid_configuration"));
});

test("rejects traversal, absolute paths, URLs, and unsafe clip codes", t => {
  for (const folder of ["../audio/", "/tmp/", "https://example.test/", "audio\\other/"]) {
    assert.ok(has(scan(fixture(t, '["A1"]', folder)), "invalid_path"));
  }
  for (const code of ["../A1", "/A1", "sub/A1", "A1?x", "A1\\x", "A%31"]) {
    assert.ok(has(scan(fixture(t, JSON.stringify([code]))), "invalid_path"));
  }
});

test("rejects external symlinks for audio files, audio directories, and index", t => {
  for (const relative of ["audio/A1.flac", "audio", "index.html"]) {
    const root = fixture(t);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-outside-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const target = path.join(root, relative);
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(outside, target);
    const report = scan(root);
    assert.equal(report.exitCode, 1);
    assert.ok(has(report, "outside_root"));
  }
});

test("missing index is a validation failure; unavailable root is incomplete", t => {
  const root = fixture(t);
  fs.unlinkSync(path.join(root, "index.html"));
  assert.equal(scan(root).exitCode, 1);
  assert.equal(scan(path.join(root, "nonexistent")).exitCode, 2);
});

test("unreadable asset I/O marks scan incomplete", t => {
  const root = fixture(t);
  const original = fs.openSync;
  fs.openSync = function (file, ...args) {
    if (file === path.join(fs.realpathSync(root), "audio/A1.flac")) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return original.call(this, file, ...args);
  };
  let report;
  try { report = scan(root); }
  finally { fs.openSync = original; }
  assert.equal(report.exitCode, 2);
  assert.ok(has(report, "io_error"));
});

test("CLI supports default root, explicit root, JSON, help, and exit codes", t => {
  const root = fixture(t);
  const script = path.resolve(__dirname, "../scan-audio.cjs");
  function run(args) {
    return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
  }
  assert.equal(run([]).status, 0);
  const json = run([root, "--json"]);
  assert.equal(json.status, 0);
  assert.equal(JSON.parse(json.stdout).status, "passed");
  assert.match(run(["--help"]).stdout, /Usage:/);
  assert.equal(run(["--unknown"]).status, 2);
  assert.equal(run([root, root]).status, 2);
  fs.unlinkSync(path.join(root, "audio/A1.flac"));
  assert.equal(run([]).status, 1);
  assert.equal(run([path.join(root, "missing")]).status, 2);
});
