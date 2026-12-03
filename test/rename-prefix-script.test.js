'use strict';
// #383 (docs/decisions/2026-12-03-rename-tool-and-env-prefix.md): the tools agents call are montclip_*, the launch
// parameters are MONTCLIP_*, and the old names are gone with no alias. scripts/rename-fablecut-prefix.cjs does the
// rename and can be run again at any time; this file checks the script, that the repository holds no old name the
// script would still rewrite, and that a launcher still setting the old data-folder parameter is refused.
// This file is skipped by the script: its fixtures hold the old names on purpose.
const test = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const R = require('../scripts/rename-fablecut-prefix.cjs');

function repo(t, files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-prefix-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); }
  execFileSync('git', ['init', '-q'], { cwd: d, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: d, stdio: 'ignore' });
  return d;
}
const quiet = { regenerate: false, log() {} };

test('tool names and launch parameters are renamed; what holds users\' data or credits the upstream stays', (t) => {
  const stays = [
    'const dir = path.join(os.homedir(), "FableCut"); // ~/FableCut',
    'localStorage.getItem("fablecut-export-preset"); registerProcessor("fablecut-limiter", L);',
    'res.setHeader("X-FableCut-Project", id);',
    '{ "mcpServers": { "fablecut": { "command": "npx", "args": ["-y", "fablecut", "mcp"] } } }',
    'based on FableCut by ronak-create — https://github.com/ronak-create/FableCut, docs.fablecut.space',
  ].join('\n');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, ...Buffer.from('fablecut_frame')]);
  const d = repo(t, {
    'server/tools.js': 'const TOOLS = ["fablecut_export", "fablecut_get_project"];\nif (name.startsWith("fablecut_")) run();\nconst port = process.env.FABLECUT_PORT || 7777;\n',
    'docs/mcp.md': 'Call `fablecut_frame` (Claude Code shows it as `mcp__fablecut__fablecut_frame`). Set `FABLECUT_DATA_DIR`, or any `FABLECUT_*`.\r\nSecond line, CRLF kept.\r\n',
    'server/keep.js': stays + '\n',
    'server/guard.js': 'const OLD = "FABLECUT_"; // fablecut-keep: read only to refuse it\nconst NEW = process.env.FABLECUT_CHROME;\n',
    'CHANGELOG.md': '- `fablecut_export` gained `preset`.\n',
    'docs/decisions/2026-11-04-x.md': 'Kept: `fablecut_*`, `FABLECUT_*`.\n',
    'docs/validation/run.log': 'ok fablecut_status\n',
    'LICENSE': 'fablecut_ FABLECUT_ (never rewritten)\n',
    'media/shot.png': png,
  });
  const read = (f) => fs.readFileSync(path.join(d, f), 'utf8');
  const first = R.renameTree({ root: d, ...quiet });
  a.deepEqual(first, { changed: 3, occurrences: 9 });
  a.equal(read('server/tools.js'), 'const TOOLS = ["montclip_export", "montclip_get_project"];\nif (name.startsWith("montclip_")) run();\nconst port = process.env.MONTCLIP_PORT || 7777;\n');
  a.equal(read('docs/mcp.md'), 'Call `montclip_frame` (Claude Code shows it as `mcp__fablecut__montclip_frame`). Set `MONTCLIP_DATA_DIR`, or any `MONTCLIP_*`.\r\nSecond line, CRLF kept.\r\n',
    'the registration name between the double underscores stays; line ends are untouched');
  a.equal(read('server/keep.js'), stays + '\n', 'data folder, settings keys, processor names, headers, command, registration name and upstream credit');
  a.equal(read('server/guard.js'), 'const OLD = "FABLECUT_"; // fablecut-keep: read only to refuse it\nconst NEW = process.env.MONTCLIP_CHROME;\n', 'a marked line stays, the next one is renamed');
  a.equal(read('CHANGELOG.md'), '- `fablecut_export` gained `preset`.\n', 'history');
  a.equal(read('docs/decisions/2026-11-04-x.md'), 'Kept: `fablecut_*`, `FABLECUT_*`.\n', 'history');
  a.equal(read('docs/validation/run.log'), 'ok fablecut_status\n', 'history');
  a.equal(read('LICENSE'), 'fablecut_ FABLECUT_ (never rewritten)\n');
  a.ok(fs.readFileSync(path.join(d, 'media/shot.png')).equals(png), 'a binary file is not read as text');
  // a second run changes nothing, and what is left is all accounted for
  a.deepEqual(R.renameTree({ root: d, ...quiet }), { changed: 0, occurrences: 0 });
  const { kept, unexplained } = R.left({ root: d });
  a.deepEqual(unexplained, []);
  a.deepEqual(kept.map((k) => k.file + ':' + k.why).sort(), ['CHANGELOG.md:history', 'LICENSE:licence', 'docs/decisions/2026-11-04-x.md:history', 'docs/validation/run.log:history', 'server/guard.js:marked']);
});

test('a file that is not valid UTF-8 keeps every other byte', (t) => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('caf\xe9 fablecut_docs \xff\xfe\n', 'latin1')]);
  const d = repo(t, { 'notes.txt': bytes });
  R.renameTree({ root: d, ...quiet });
  a.ok(fs.readFileSync(path.join(d, 'notes.txt')).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('caf\xe9 montclip_docs \xff\xfe\n', 'latin1')])));
});

test('index symlink entries are skipped even in a checkout with regular link placeholders', t => {
  const d = repo(t, { link: 'fablecut_docs' });
  const blob = execFileSync('git', ['rev-parse', ':link'], { cwd: d, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-index', '--cacheinfo', '120000,' + blob + ',link'], { cwd: d });
  a.deepEqual(R.renameTree({ root: d, ...quiet }), { changed: 0, occurrences: 0 });
  a.equal(fs.readFileSync(path.join(d, 'link'), 'utf8'), 'fablecut_docs');
});

test('default CLI preflights both output trees before rewriting or running either generator', t => {
  const stub = 'require("fs").appendFileSync("generator-runs", "ran")';
  const d = repo(t, { 'docs/docs/build.js': stub, 'docs/demo/sync.js': stub,
    'saved/index.html': 'original bytes', 'source.txt': 'fablecut_frame' });
  const link = path.join(d, 'docs/demo/app');
  fs.symlinkSync(path.join(d, 'saved'), link, 'junction');
  try {
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/rename-fablecut-prefix.cjs'), '--root', d], { encoding: 'utf8' });
    a.notEqual(run.status, 0);
    a.match(run.stderr, /Unsafe generator path/);
    a.equal(fs.existsSync(path.join(d, 'generator-runs')), false);
    a.equal(fs.readFileSync(path.join(d, 'saved/index.html'), 'utf8'), 'original bytes');
    a.equal(fs.readFileSync(path.join(d, 'source.txt'), 'utf8'), 'fablecut_frame');
  } finally { fs.unlinkSync(link); }
});

// The acceptance of #383, kept as a test: outside history, licence files, the two rename scripts, this test and
// lines marked fablecut-keep, no tracked file writes an old name. A branch that brings one back fails here; running
// the script on it once puts it right.
test('this repository: no old tool name or launch parameter is left for the script to rename', () => {
  const { kept, unexplained } = R.left({ root: ROOT });
  a.deepEqual(unexplained, [], 'run: node scripts/rename-fablecut-prefix.cjs');
  const marked = kept.filter((k) => k.why === 'marked').map((k) => k.file);
  a.deepEqual(marked, ['server/paths.js', 'server/tool-tasks.js'], 'startup guard and durable receipt identity');
  for (const k of kept.filter((x) => x.why === 'history')) a.match(k.file, /^(CHANGELOG\.md$|docs\/(decisions|backlog|validation)\/)/, k.file);
});

test('the tools the server offers and the manifest lists are all montclip_*', () => {
  const man = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  a.ok(man.tools.length > 20);
  for (const t of man.tools) a.match(t.name, /^montclip_[a-z_]+$/);
  a.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).bin.fablecut, 'server/cli.js', 'the command keeps its name');
  const mcp = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8'));
  a.deepEqual(Object.keys(mcp.mcpServers), ['fablecut'], 'the registration name stays');
  a.deepEqual(mcp.mcpServers.fablecut.env, { MONTCLIP_DATA_DIR: '${CLAUDE_PLUGIN_DATA}' }, 'the plugin still hands the same folder to the server, under the new parameter name');
});

test('a renamed mutation reuses its durable receipt by key or by ticket', async t => {
  const { createToolTasks } = require('../server/tool-tasks');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let revision = 0;
  const mutate = () => ++revision;
  const old = { scope: 'editing', name: 'fablecut_patch_project', args: { value: 1 }, key: 'edit-1', waitForCompletion: true };
  const before = await createToolTasks({ dir }).call(old, mutate);
  const next = { ...old, name: 'montclip_patch_project' }, tasks = createToolTasks({ dir });
  for (const options of [next, { ...next, taskId: before.taskId }]) {
    const result = await tasks.call(options, mutate);
    a.equal(result.taskId, before.taskId);
    a.equal(result.result, before.result);
    a.equal(result.name, next.name);
  }
  await a.rejects(tasks.call({ ...next, args: { value: 2 } }, mutate), /different arguments/);
  a.equal(revision, 1);
});

// Her work must not move. A launcher that still sets only the old data-folder parameter would be ignored and the
// editor would open on another folder; paths.js refuses to start instead, before anything is created.
test('a launcher that still sets the old data-folder parameter is refused; the new one opens the same folder', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-olddir-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const data = path.join(d, 'her work');
  const run = (extra) => {
    const env = { ...process.env, ...extra };
    for (const k of Object.keys(env)) if (/^(FABLECUT|MONTCLIP)_/i.test(k) && !(k in extra)) delete env[k];
    return spawnSync(process.execPath, ['-e', 'const p = require("./server/paths"); process.stdout.write(p.DATA_DIR)'], { cwd: ROOT, env, encoding: 'utf8' });
  };
  const old = run({ FABLECUT_DATA_DIR: data });
  a.notEqual(old.status, 0, 'does not start');
  a.match(old.stderr, /FABLECUT_DATA_DIR is set, but this version reads MONTCLIP_DATA_DIR\. Nothing was opened or changed\. Set MONTCLIP_DATA_DIR to the same folder and start again\./);
  a.ok(!old.stderr.includes(d), 'the folder itself is not printed');
  a.equal(old.stdout, '');
  a.ok(!fs.existsSync(data), 'nothing was created');

  for (const extra of [{ MONTCLIP_DATA_DIR: '   ' }, { FABLECUT_DATA_DIR: data, MONTCLIP_DATA_DIR: '   ' }, { FABLECUT_DATA_DIR: '   ' }]) {
    a.notEqual(run(extra).status, 0);
    a.ok(!fs.existsSync(data));
  }
  a.equal(run({ FABLECUT_DATA_DIR: '' }).status, 0);
  const now = run({ MONTCLIP_DATA_DIR: data });
  a.equal(now.status, 0, now.stderr);
  a.equal(now.stdout, path.resolve(data));
  a.equal(now.stderr, '');

  const both = run({ FABLECUT_DATA_DIR: path.join(d, 'elsewhere'), MONTCLIP_DATA_DIR: data });
  a.equal(both.status, 0, both.stderr);
  a.equal(both.stdout, path.resolve(data), 'with both set the new name decides and nothing is refused');

  const other = run({ MONTCLIP_DATA_DIR: data, FABLECUT_PORT: '7999' });
  a.equal(other.status, 0, other.stderr);
  a.match(other.stderr, /^MontClip: FABLECUT_PORT is not read any more; set MONTCLIP_PORT instead\.\r?\n$/, 'another old-named parameter is named, not obeyed');
});
