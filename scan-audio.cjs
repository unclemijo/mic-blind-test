#!/usr/bin/env node
"use strict";

// Read-only, local-only validator. Requires Node.js 18 or newer; no dependencies.
// Only checks FLAC magic bytes, not full decoding, loudness, or playback.
const fs = require("node:fs");
const path = require("node:path");

const HELP = `Usage: node scan-audio.cjs [SITE_ROOT] [--json]

Validate audio referenced by index.html without executing its JavaScript.
SITE_ROOT defaults to the current directory. Reports go to stdout only.
--json emits a machine-readable report instead of the terminal summary.

Configuration: one const declaration each for AUDIO_FOLDER, AUDIO_EXT,
and SINGERS. Supports double-quoted JSON strings, arrays, objects with
bare or double-quoted keys, comments, and trailing commas. Computed
JavaScript configuration is rejected. Singers need a nonempty name and
nonempty rounds of nonempty clip-code strings; counts are not hardcoded.
Only relative local folder paths ending in / and the .flac extension
are supported. Configuration declarations must start on their own lines.

Checks: duplicate clip codes, safe paths, exact filename case, readable
nonempty files, FLAC magic bytes, and unreferenced FLAC files (warnings).
Referenced paths resolving outside SITE_ROOT are rejected and never read.
Inventory does not traverse directory symlinks.
No files are modified; there is no network access or automatic repair.

Exit codes: 0 = passed (possibly warnings), 1 = validation failed,
2 = scan incomplete or invalid command arguments.
`;

// Deliberately limited data parser: never eval, import, or run site code.
function literalParser(source, start) {
  let pos = start;
  function skip() {
    while (pos < source.length) {
      const match = /^(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)/.exec(source.slice(pos));
      if (!match) break;
      pos += match[0].length;
    }
  }
  function string() {
    const match = /^"(?:[^"\\\r\n]|\\.)*"/.exec(source.slice(pos));
    if (!match) throw new Error("Expected a double-quoted string");
    pos += match[0].length;
    return JSON.parse(match[0]);
  }
  function value(depth = 0) {
    if (depth > 20) throw new Error("Configuration nesting is too deep");
    skip();
    if (source[pos] === '"') return string();
    const open = source[pos++];
    if (open !== "[" && open !== "{") throw new Error("Expected a literal string, array, or object");
    const close = open === "[" ? "]" : "}";
    const result = open === "[" ? [] : Object.create(null);
    skip();
    while (source[pos] !== close) {
      if (open === "[") {
        result.push(value(depth + 1));
      } else {
        skip();
        let key;
        if (source[pos] === '"') key = string();
        else {
          const match = /^[A-Za-z_$][\w$]*/.exec(source.slice(pos));
          if (!match) throw new Error("Expected an object key");
          key = match[0];
          pos += key.length;
        }
        skip();
        if (source[pos++] !== ":") throw new Error("Expected ':' after object key");
        if (Object.hasOwn(result, key)) throw new Error(`Duplicate configuration key: ${key}`);
        result[key] = value(depth + 1);
      }
      skip();
      if (source[pos] === close) break;
      if (source[pos++] !== ",") throw new Error("Expected ',' between literal values");
      skip();
    }
    pos++;
    return result;
  }
  const result = value();
  skip();
  if (source[pos] !== ";") throw new Error("Expected ';' after configuration literal");
  return result;
}

function configuration(html) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(match => match[1]).join("\n");
  // Mask comments and string contents, preserving offsets and line boundaries.
  const declarations = scripts.replace(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    match => match.replace(/[^\r\n]/g, " ")
  );
  const config = {};
  for (const name of ["AUDIO_FOLDER", "AUDIO_EXT", "SINGERS"]) {
    const matches = [...declarations.matchAll(new RegExp(`^[ \\t]*const\\s+${name}\\s*=`, "gm"))];
    if (matches.length !== 1) throw new Error(`Expected exactly one const ${name} declaration`);
    const match = matches[0];
    config[name] = literalParser(scripts, match.index + match[0].length);
  }
  if (typeof config.AUDIO_FOLDER !== "string" || !config.AUDIO_FOLDER.endsWith("/")) {
    throw new Error("AUDIO_FOLDER must be a folder string ending in /");
  }
  if (config.AUDIO_EXT !== ".flac") throw new Error("AUDIO_EXT must be .flac");
  if (!Array.isArray(config.SINGERS) || !config.SINGERS.length) {
    throw new Error("SINGERS must be a nonempty array");
  }
  for (const singer of config.SINGERS) {
    if (!singer || typeof singer.name !== "string" || !singer.name.trim() ||
        !Array.isArray(singer.rounds) || !singer.rounds.length ||
        singer.rounds.some(round => !Array.isArray(round) || !round.length ||
          round.some(code => typeof code !== "string" || !code.trim()))) {
      throw new Error("Each singer needs a name and nonempty rounds of clip-code strings");
    }
  }
  return config;
}

function contained(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeRelative(value) {
  return !/^[\\/]|[:\\%?#\x00-\x1f\x7f]/.test(value) &&
    !value.split("/").some(part => part === ".." || part === ".");
}

function scan(siteRoot = process.cwd()) {
  const report = { status: "passed", expected: 0, checked: 0, findings: [] };
  let incomplete = false;
  function finding(severity, code, file, message) {
    report.findings.push({ severity, code, path: file, message });
  }
  function io(error, file) {
    incomplete = true;
    finding("error", "io_error", file, `Cannot inspect path (${error.code || "I/O error"})`);
  }
  let root;
  // Compare directory entries explicitly; existsSync alone is insufficient on macOS.
  function locate(relative) {
    let current = root;
    for (const part of relative.split("/").filter(Boolean)) {
      const entries = fs.readdirSync(current);
      if (!entries.includes(part)) {
        const wrongCase = entries.find(entry => entry.toLowerCase() === part.toLowerCase());
        finding("error", wrongCase ? "case_mismatch" : "missing", relative,
          wrongCase ? `Expected "${part}", found "${wrongCase}"` : `Missing path component "${part}"`);
        return null;
      }
      current = path.join(current, part);
      const resolved = fs.realpathSync(current);
      if (!contained(root, resolved)) {
        finding("error", "outside_root", relative, "Path resolves outside the site root");
        return null;
      }
    }
    return current;
  }
  try {
    root = fs.realpathSync(path.resolve(siteRoot));
    report.root = root;
    const index = locate("index.html");
    if (index) {
      let config;
      const html = fs.readFileSync(index, "utf8");
      try { config = configuration(html); }
      catch (error) { finding("error", "invalid_configuration", "index.html", error.message); }
      if (config) {
        const folder = config.AUDIO_FOLDER.replace(/\/+$/, "");
        const codes = config.SINGERS.flatMap(singer => singer.rounds.flat());
        report.expected = codes.length;
        const expected = new Set();
        const seen = new Set();
        if (!folder || !safeRelative(folder)) {
          finding("error", "invalid_path", "index.html", "AUDIO_FOLDER must be a safe relative local directory");
        } else {
          for (const code of codes) {
            if (seen.has(code)) {
              finding("error", "duplicate_code", "index.html", `Clip code "${code}" is referenced more than once`);
              continue;
            }
            seen.add(code);
            if (!safeRelative(code) || code.includes("/")) {
              finding("error", "invalid_path", "index.html", "Clip codes must be safe single-component filenames");
              continue;
            }
            const relative = `${folder}/${code}${config.AUDIO_EXT}`;
            expected.add(relative);
            try {
              const file = locate(relative);
              if (!file) continue;
              const stat = fs.statSync(file);
              if (!stat.isFile()) {
                finding("error", "not_file", relative, "Expected a regular audio file");
                continue;
              }
              const descriptor = fs.openSync(file, "r");
              const header = Buffer.alloc(4);
              let bytes;
              try { bytes = fs.readSync(descriptor, header, 0, 4, 0); }
              finally { fs.closeSync(descriptor); }
              report.checked++;
              if (!stat.size) finding("error", "empty_file", relative, "Audio file is empty");
              else if (bytes !== 4 || !header.equals(Buffer.from("fLaC"))) {
                finding("error", "invalid_flac_header", relative, "Missing FLAC magic bytes; full decoding is not checked");
              }
            } catch (error) { io(error, relative); }
          }
          function inventory(directory, relative) {
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
              const name = `${relative}/${entry.name}`;
              if (entry.isDirectory()) inventory(path.join(directory, entry.name), name);
              // Do not traverse directory symlinks, even those inside the root.
              else if (/\.flac$/i.test(entry.name) && !expected.has(name)) {
                finding("warning", "unreferenced_audio", name, "FLAC file is not referenced by the site configuration");
              }
            }
          }
          try {
            const directory = locate(folder);
            if (directory) inventory(directory, folder);
          } catch (error) { io(error, folder); }
        }
      }
    }
  } catch (error) { io(error, "index.html"); }
  report.findings.sort((a, b) => {
    const left = `${a.path}\0${a.code}\0${a.message}`;
    const right = `${b.path}\0${b.code}\0${b.message}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  report.exitCode = incomplete ? 2 : report.findings.some(item => item.severity === "error") ? 1 : 0;
  report.status = incomplete ? "incomplete" : report.exitCode ? "failed" : "passed";
  return report;
}

function main(args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const roots = args.filter(arg => arg !== "--json");
  if (roots.length > 1 || roots.some(arg => arg.startsWith("-"))) {
    process.stderr.write("Invalid arguments. Use --help for usage.\n");
    return 2;
  }
  const report = scan(roots[0]);
  if (args.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`Audio scan ${report.status}: ${report.checked}/${report.expected} referenced files checked.\n`);
    for (const item of report.findings) {
      process.stdout.write(`${item.severity.toUpperCase()} [${item.code}] ${JSON.stringify(item.path)}: ${item.message}\n`);
    }
    process.stdout.write("FLAC headers only; decoding, loudness, and playback were not verified.\n");
  }
  return report.exitCode;
}

module.exports = { scan, configuration };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
