"use strict";
// MontClip#436: a test may not require a path that does not exist. export-dialog-light-title.test.js
// required "../export-jobs" (one level short) inside a swallow-all catch, so the missing module read as
// "no Chrome / Edge" and the contrast suite was skipped instead of failing. A require written inside a
// fixture string or template literal is source text, not a load.
const test = require("node:test"), a = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");

/** Comments and every string/template body blanked (offsets kept); the string literals are listed so a
 *  real require's spec survives while a fixture's require(...) disappears with its text. */
function scan(src) {
  const out = src.split(""), literals = [];
  let i = 0, mode = null, quote = "", buf = "", start = -1;
  const blank = () => { out[i] = src[i] === "\n" ? "\n" : " "; i++; };   // newlines stay: line numbers must match the file
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (mode === null) {
      if (c === "/" && n === "/") { mode = "line"; blank(); blank(); continue; }
      if (c === "/" && n === "*") { mode = "block"; blank(); blank(); continue; }
      if (c === "`") { mode = "tpl"; blank(); continue; }
      if (c === '"' || c === "'") { mode = "str"; quote = c; buf = ""; start = i; blank(); continue; }
      i++; continue;
    }
    if (mode === "line") { if (c === "\n") { mode = null; i++; continue; } blank(); continue; }
    if (mode === "block") { if (c === "*" && n === "/") { blank(); blank(); mode = null; continue; } blank(); continue; }
    if (mode === "tpl") { if (c === "\\") { blank(); blank(); continue; } if (c === "`") { blank(); mode = null; continue; } blank(); continue; }
    if (c === "\\") { buf += n || ""; blank(); blank(); continue; }
    if (c === quote) { literals.push({ start, value: buf }); blank(); mode = null; continue; }
    buf += c; blank();
  }
  return { code: out.join(""), literals };
}

/** Relative require specs of a source text that resolve to no file, as "file:line require(\"spec\")". */
function unresolvedIn(dir, file, src) {
  const { code, literals } = scan(src), bad = [];
  for (const m of code.matchAll(/require\s*\(/g)) {
    const after = m.index + m[0].length;
    const lit = literals.find((l) => l.start >= after && /^\s*$/.test(src.slice(after, l.start)));
    if (!lit || !lit.value.startsWith(".")) continue;
    const target = path.resolve(dir, lit.value);
    if (!["", ".js", ".json", ".cjs", ".mjs"].some((ext) => fs.existsSync(target + ext)))
      bad.push(file + ":" + code.slice(0, m.index).split("\n").length + ' require("' + lit.value + '")');
  }
  return bad;
}

test("every relative require in test/*.js names a file that exists", () => {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).sort();
  a.ok(files.length > 100, "the test folder is there");
  const bad = files.flatMap((f) => unresolvedIn(__dirname, f, fs.readFileSync(path.join(__dirname, f), "utf8")));
  a.deepEqual(bad, [], "these requires point at nothing:\n" + bad.join("\n"));
});

test("that check sees the #436 short path, and not a fixture's source text", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "req436-"));
  fs.writeFileSync(path.join(dir, "real.js"), "module.exports = 1;\n");
  const src = 'const a = require("../real");\nconst b = require("./real");\n' +
    'const q = a.includes(\'require("./nope")\');\nconst page = `x = require("./nope")`;\n';
  a.deepEqual(unresolvedIn(dir, "short.test.js", src), ['short.test.js:1 require("../real")']);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* The other half of #436: the sites whose paths were correct. They were skipped not because a file was
   missing but because `try { … require(…) … } catch { return null }` answered "no Chrome / Edge" (or "no
   ffmpeg") for a load that had failed. A resolvable-path check cannot see that, so this one looks at the
   shape: a one-line try whose body loads a relative module and whose catch swallows the answer. */
test("no test loads a relative module inside a try whose catch swallows it", () => {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.js")).sort();
  const bad = [];
  for (const f of files) {
    if (f === "test-requires-resolve.test.js") continue;   // this file's fixtures are the shapes it refuses
    const raw = fs.readFileSync(path.join(__dirname, f), "utf8").split("\n");
    let tpl = false;   // inside a multi-line template literal: source text, not a load
    raw.forEach((line, i) => {
      const ticks = (line.match(/`/g) || []).length;
      const wasTpl = tpl;
      if (ticks % 2 === 1) tpl = !tpl;
      if (wasTpl) return;
      if (!/\btry\s*\{/.test(line) || !/\}\s*catch\b/.test(line)) return;
      if (/require\s*\(\s*['"]\.[^'"]*['"]\s*\)/.test(line)) bad.push(f + ":" + (i + 1));
    });
  }
  a.deepEqual(bad, [], "these lines swallow a module load:\n" + bad.join("\n"));
});
