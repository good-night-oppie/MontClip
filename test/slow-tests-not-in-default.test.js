// Guards the split between the fast suite (`npm test`) and the slow FLV sweeps
// (`npm run test:slow`). See #437: the two sweeps take 17-21 minutes on a machine
// with ffmpeg, which is longer than the default 300 s per-test timeout, so they were
// cancelled on every full run instead of reporting pass or fail.
//
// The split only holds while the slow files stay out of `node --test`'s default
// discovery. That discovery is name-based (`**/*.test.js`, `**/*-test.js`,
// `**/test-*.js`, `**/test.js`) plus "anything inside a directory named `test`".
// If someone renames a sweep back to `*.test.js`, or moves it under `test/`, it
// silently rejoins the fast suite and starts timing out again — this test catches that.

const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SLOW_DIR = path.join(ROOT, "slow-tests");
const SWEEPS = ["flv-packet-scan.slow.js", "flv-truth-v2.slow.js"];

// Mirrors node's default test-file patterns for a file that is not inside a
// directory named `test`.
const DEFAULT_PATTERNS = [
  /\.test\.(?:js|mjs|cjs)$/,
  /-test\.(?:js|mjs|cjs)$/,
  /^test-.*\.(?:js|mjs|cjs)$/,
  /^test\.(?:js|mjs|cjs)$/,
];

test("the slow FLV sweeps still exist where npm run test:slow looks for them", () => {
  for (const name of SWEEPS) {
    const file = path.join(SLOW_DIR, name);
    assert.ok(fs.existsSync(file), `${name} is missing from slow-tests/`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["test:slow"], "node --test --test-timeout=0 slow-tests/flv-packet-scan.slow.js slow-tests/flv-truth-v2.slow.js",
    "npm run test:slow must point at slow-tests/ so the sweeps stay reachable");
});

test("no file in slow-tests/ is picked up by the default `node --test` discovery", () => {
  for (const name of fs.readdirSync(SLOW_DIR)) {
    if (!name.endsWith(".js")) continue;
    for (const pattern of DEFAULT_PATTERNS) {
      assert.doesNotMatch(name, pattern,
        `${name} matches a default discovery pattern; it would rejoin npm test and time out`);
    }
  }
});

test("the slow sweeps are not also living under test/", () => {
  const testDir = path.join(ROOT, "test");
  for (const name of fs.readdirSync(testDir)) {
    assert.ok(!SWEEPS.includes(name),
      `${name} is under test/, which node --test always scans; keep it in slow-tests/`);
  }
});
