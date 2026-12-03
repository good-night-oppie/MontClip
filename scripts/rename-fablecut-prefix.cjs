'use strict';
/* Idempotent rename of the two prefixed name families (issue #383,
   docs/decisions/2026-12-03-rename-tool-and-env-prefix.md):

     fablecut_<tool>   →  montclip_<tool>    the tools agents call (montclip_export, montclip_get_project, …)
     FABLECUT_<NAME>   →  MONTCLIP_<NAME>    the launch parameters (MONTCLIP_DATA_DIR, MONTCLIP_PORT, …)

   Only a name followed by ONE underscore is rewritten. Everything without that
   underscore stays exactly as it is, because it holds data already on users'
   machines or credits the upstream project:

     - the default data folder `~/FableCut`
     - the browser settings keys and audio processor names `fablecut-*`
     - the request headers `X-FableCut-*`
     - the `fablecut` command and the registration name `fablecut` — so
       `mcp__fablecut__fablecut_frame` becomes `mcp__fablecut__montclip_frame`
     - the upstream's name, links and licence notices

   Never rewritten, even where they carry the old names:

     - history: CHANGELOG.md, docs/decisions/, docs/backlog/, docs/validation/,
       and the dated investigation notes of the Cindy plugin repository
     - licence and notice files (LICENSE*, LICENSES*, NOTICE*), skipped whole
     - this script, the earlier rename script and this script's test
     - any line carrying `fablecut-keep` (the same marker the earlier script reads)

   Usage — at the root of a clean checkout, or of a branch that merged main afterwards:

       node scripts/rename-fablecut-prefix.cjs             rename, then rebuild the generated docs
       node scripts/rename-fablecut-prefix.cjs --left      only list where an old name is still written
       node scripts/rename-fablecut-prefix.cjs --root DIR  rename another repository (the Cindy plugin:
                                                           node engine/scripts/rename-fablecut-prefix.cjs --root .)

   A second run changes nothing. Run on a branch that merged main after this
   rename, it resolves that branch's conflicts with it: keep the branch's side of
   each conflict, then run the script once.
*/
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// [old, new]. `(?!_)`: a second underscore means the registration name (mcp__fablecut__…), which stays.
const RULES = [
  [/fablecut_(?!_)/g, 'montclip_'],
  [/FABLECUT_(?!_)/g, 'MONTCLIP_'],
];
const OLD = /fablecut_(?!_)|FABLECUT_(?!_)/;

const EXCLUDE_DIRS = ['docs/decisions/', 'docs/backlog/', 'docs/validation/'];
const EXCLUDE_FILES = new Set([
  'CHANGELOG.md',
  'scripts/rename-fablecut-prefix.cjs',
  'scripts/rename-fablecut-globals.cjs',
  'test/rename-prefix-script.test.js',
  // MontClip-Cindy: a dated investigation note that quotes the code as it was.
  'docs/ISSUE-43-INVESTIGATION.md',
]);
// Licence and notice files credit the upstream by name; never rewritten.
const LICENCE_RE = /(^|\/)(LICEN[CS]ES?|NOTICE)(\.[a-z]+)?$/i;
// A line carrying this word is left exactly as it is.
const KEEP = 'fablecut-keep';

const skipped = (f) => EXCLUDE_FILES.has(f) || EXCLUDE_DIRS.some((d) => f.startsWith(d)) || LICENCE_RE.test(f);

/** One file's text renamed; lines marked `fablecut-keep` stay → {text, count}. */
function renameText(src) {
  let count = 0;
  const text = src.split('\n').map((line) => {
    if (!OLD.test(line) || line.includes(KEEP)) return line;
    let l = line;
    for (const [from, to] of RULES) l = l.replace(from, () => { count += 1; return to; });
    return l;
  }).join('\n');
  return { text, count };
}

/** The tracked files of `root` as [path, text]. Read byte for byte (latin1), so line ends, a BOM and every
    character outside the renamed names are written back untouched. Binary files and submodules are left out. */
function* trackedText(root) {
  root = fs.realpathSync(root);
  const files = execFileSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8', cwd: root, maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
  for (const file of files) {
    if (!/^100(?:644|755) /.test(file)) continue; // only regular files in the index
    const f = file.slice(file.indexOf('\t') + 1), full = path.join(root, f);
    let buf;
    try {
      if (!fs.lstatSync(full).isFile() || fs.realpathSync(full) !== full) continue;
      buf = fs.readFileSync(full);
    } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (buf.subarray(0, 8000).includes(0)) continue;
    yield [f, buf.toString('latin1')];
  }
}

// The generators also write untracked outputs. Check both output trees before the first write.
function checkedGenerators(root) {
  const generators = ['docs/docs/build.js', 'docs/demo/sync.js'].filter(g => fs.existsSync(path.join(root, g)));
  function check(full) {
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || fs.realpathSync(full) !== full) {
      throw new Error('Unsafe generator path: ' + path.relative(root, full));
    }
    if (stat.isDirectory()) for (const name of fs.readdirSync(full)) check(path.join(full, name));
  }
  for (const g of generators) check(path.dirname(path.join(root, g)));
  return generators;
}

/** root: the repository to rewrite (default this one); regenerate: rebuild its generated docs afterwards (default yes). */
function renameTree({ root = ROOT, regenerate = true, log = console.log } = {}) {
  root = fs.realpathSync(root);
  const generators = regenerate ? checkedGenerators(root) : [];
  let changed = 0;
  let occurrences = 0;
  for (const [f, src] of trackedText(root)) {
    if (skipped(f) || !OLD.test(src)) continue;
    const { text, count } = renameText(src);
    if (!count) continue;
    fs.writeFileSync(path.join(root, f), text, 'latin1');
    changed += 1;
    occurrences += count;
  }
  log(`renamed ${occurrences} occurrence(s) across ${changed} file(s)`);
  if (generators.length) {
    log(`regenerating docs (${generators.join(', ')}) …`);
    for (const g of generators) execFileSync(process.execPath, [g], { stdio: 'inherit', cwd: root });
  }
  return { changed, occurrences };
}

/** Where an old name is still written → [{file, lines, why}]; why is 'history', 'licence', 'script' or 'marked'.
    After a run every entry has a reason; `unexplained` (a line the script would still rewrite) is then empty. */
function left({ root = ROOT } = {}) {
  const kept = [];
  const unexplained = [];
  for (const [f, src] of trackedText(root)) {
    if (!OLD.test(src)) continue;
    const lines = src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => OLD.test(l));
    if (skipped(f)) {
      const why = LICENCE_RE.test(f) ? 'licence' : f.startsWith('scripts/rename-') || f === 'test/rename-prefix-script.test.js' ? 'script' : 'history';
      kept.push({ file: f, lines: lines.length, why });
      continue;
    }
    const marked = lines.filter(([, l]) => l.includes(KEEP));
    if (marked.length) kept.push({ file: f, lines: marked.length, why: 'marked' });
    const open = lines.filter(([, l]) => !l.includes(KEEP));
    if (open.length) unexplained.push({ file: f, lines: open.map(([n]) => n) });
  }
  return { kept, unexplained };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--root');
  const root = at >= 0 ? path.resolve(args[at + 1] || '.') : ROOT;
  if (args.includes('--left')) {
    const { kept, unexplained } = left({ root });
    for (const k of kept) console.log(`kept (${k.why}): ${k.file} — ${k.lines} line(s)`);
    for (const u of unexplained) console.log(`NOT RENAMED: ${u.file} — line(s) ${u.lines.join(', ')}`);
    console.log(`${kept.length} file(s) keep an old name on purpose; ${unexplained.length} file(s) still need the rename`);
    process.exit(unexplained.length ? 1 : 0);
  }
  renameTree({ root, regenerate: !args.includes('--no-regenerate') });
}
module.exports = { renameTree, renameText, left, RULES, EXCLUDE_FILES, EXCLUDE_DIRS, LICENCE_RE, KEEP };
