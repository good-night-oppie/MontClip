/* ═══════════════════════════════════════════════════════════════════════════
   Where things live.

   Two roots, because they have different lifetimes:

     APP_DIR   the checked-out code and the assets that ship with it. Read-only
               in practice. When MontClip is installed as a Claude Code plugin
               this directory is pinned to a commit and REPLACED on every update.

     DATA_DIR  the user's work — project.json, imported media, exports, cached
               analysis. Must outlive an update.

   Standalone (`node server.js`) they are the same directory, which is exactly
   how MontClip has always behaved. Set MONTCLIP_DATA_DIR to split them; the
   plugin sets it to ${CLAUDE_PLUGIN_DATA}. Installed from npm (the code sits
   under node_modules, e.g. the npx cache) the default is ~/FableCut.
   ═══════════════════════════════════════════════════════════════════════════ */
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const APP_DIR = path.resolve(__dirname, "..");
const FROM_NPM = APP_DIR.split(path.sep).includes("node_modules");

/* #383: the launch parameters were renamed to MONTCLIP_* and the old names are no longer read.
   A launcher that still sets the old data-folder parameter would be ignored without a word, and
   the editor would open on another, empty folder. So that one refuses to start and says what to
   change; nothing is opened, created or moved. Any other old-named parameter is named on stderr. */
const OLD_PREFIX = "FABLECUT_"; // fablecut-keep: read only to refuse it
const oldNamed = [...new Set(Object.keys(process.env).map((k) => (process.platform === "win32" ? k.toUpperCase() : k)))]
  .filter((k) => k.startsWith(OLD_PREFIX) && process.env[k] && !process.env["MONTCLIP_" + k.slice(OLD_PREFIX.length)]?.trim());
if (oldNamed.includes(OLD_PREFIX + "DATA_DIR")) {
  throw new Error(OLD_PREFIX + "DATA_DIR is set, but this version reads MONTCLIP_DATA_DIR. Nothing was opened or changed. " +
    "Set MONTCLIP_DATA_DIR to the same folder and start again.");
}
for (const k of oldNamed) console.error("MontClip: " + k + " is not read any more; set MONTCLIP_" + k.slice(OLD_PREFIX.length) + " instead.");
if (process.env.MONTCLIP_DATA_DIR && !process.env.MONTCLIP_DATA_DIR.trim()) throw new Error("MONTCLIP_DATA_DIR must name a folder.");
const DATA_DIR = process.env.MONTCLIP_DATA_DIR
  ? path.resolve(process.env.MONTCLIP_DATA_DIR)
  : FROM_NPM ? path.join(os.homedir(), "FableCut") : APP_DIR;
const SPLIT = DATA_DIR !== APP_DIR;

const MEDIA_DIR = path.join(DATA_DIR, "media");
const EXPORTS_DIR = path.join(DATA_DIR, "exports");
/* #321: quick small samples (a few seconds of the timeline, for a look before the whole export) live here, never in exports/ */
const PREVIEWS_DIR = path.join(DATA_DIR, "previews");
/* #321: the record of the checks each project has had (reviews/<projectId>.json), apart from project.json */
const REVIEWS_DIR = path.join(DATA_DIR, "reviews");
const ANALYSIS_DIR = path.join(DATA_DIR, "analysis");
const LIBRARY_DIR = path.join(DATA_DIR, "library");
/* Grabs of single frames / contact sheets (GET /api/frame). Disposable render
   cache, so it lives inside analysis/ rather than becoming a fifth top-level
   folder users have to think about. */
const FRAMES_DIR = path.join(ANALYSIS_DIR, "frames");
/* Proxies (light copies of heavy footage the editor plays while editing).
   A regenerable cache too, so also inside analysis/. */
const PROXIES_DIR = path.join(ANALYSIS_DIR, "proxies");
const IDEMPOTENCY_FILE = path.join(ANALYSIS_DIR, "idempotency-ledger.json");
const PROJECT_FILE = path.join(DATA_DIR, "project.json");
const LIBRARY_SUBDIRS = ["sfx", "elements", "svg", "fonts", "presets", "templates"];

/* The asset library ships with the repo but users also drop their own files in
   (library/sfx is gitignored precisely for that). When the data dir is split
   off, copy the shipped assets across once so the library is populated, then
   leave it alone — a later update re-copies only what the user deleted or has
   never seen, and never clobbers a file they put there. */
function seedLibrary() {
  if (!SPLIT) return;
  const src = path.join(APP_DIR, "library");
  if (!fs.existsSync(src)) return;
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name), b = path.join(to, e.name);
      if (e.isDirectory()) walk(a, b);
      else if (!fs.existsSync(b) || superseded(path.relative(src, a), b)) fs.copyFileSync(a, b);
    }
  };
  walk(src, LIBRARY_DIR);
}

/* Shipped files that a later release replaced. Seeding never overwrites, so
   an old copy has to be recognised to be swapped out: one still byte-identical
   to what we shipped (sha256, first 16 hex) was never edited by the user.
   The fonts in 1.0-1.9.0 were the wrong Unicode subset, with no basic Latin. */
const SUPERSEDED = {
  "fonts/Abril Fatface.woff2": "c7cc6ab22643e87e",
  "fonts/Anton.woff2": "82cc85bd416dc825",
  "fonts/Archivo Black.woff2": "a69dfe4ff8ea7fd2",
  "fonts/Bangers.woff2": "3275f18f37839309",
  "fonts/Barlow.woff2": "d9bb523921d15e2b",
  "fonts/Bebas Neue.woff2": "16c95ce45a2922f5",
  "fonts/Bungee.woff2": "73d615497987a45a",
  "fonts/Caveat.woff2": "f225d05db8fd2872",
  "fonts/DM Sans.woff2": "6406eb05e2eb5077",
  "fonts/Inter.woff2": "1c2db92d3cd9b237",
  "fonts/Lato.woff2": "3a5797f440bc67b5",
  "fonts/Montserrat.woff2": "5cdc3c54c076ef8c",
  "fonts/Oswald.woff2": "cbcfd4dce7316ca4",
  "fonts/Pacifico.woff2": "566fd7603618daf7",
  "fonts/Playfair Display.woff2": "cfbfb0e36791f824",
  "fonts/Poppins.woff2": "58dba357cb1e89bf",
  "fonts/Righteous.woff2": "5cdd7df84db547c5",
  "fonts/Roboto.woff2": "a99e7e70a8225591",
  "fonts/Rubik.woff2": "f60c6ef1b75cff9c",
  "fonts/Teko.woff2": "facad9bed4914ede",
};
function superseded(rel, file) {
  const old = SUPERSEDED[rel.split(path.sep).join("/")];
  if (!old) return false;
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").startsWith(old);
  } catch { return false; }
}

/* Create the writable tree. Safe to call from both servers; whoever runs first
   wins and the other no-ops. */
function ensureDirs() {
  for (const d of [DATA_DIR, MEDIA_DIR, EXPORTS_DIR, PREVIEWS_DIR, REVIEWS_DIR, ANALYSIS_DIR, FRAMES_DIR, PROXIES_DIR])
    fs.mkdirSync(d, { recursive: true });
  for (const d of LIBRARY_SUBDIRS)
    fs.mkdirSync(path.join(LIBRARY_DIR, d), { recursive: true });
  seedLibrary();
}

/* Saved animation presets and templates: one JSON file each in library/presets/
   and library/templates/ (templates.js validates them). Unreadable files are skipped. */
function readSaved(kind) {
  const dir = path.join(LIBRARY_DIR, kind);
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json")).sort(); } catch { return []; }
  const out = [];
  for (const f of names) {
    try { out.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8").replace(new RegExp("^\\uFEFF"), "")) }); } catch { }
  }
  return out;
}
function writeSaved(kind, id, data) {
  const dir = path.join(LIBRARY_DIR, kind);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, String(id).replace(/[^a-z0-9-]+/gi, "-").slice(0, 60) + ".json");
  // tmp + rename, like the project file: a crash mid-write never leaves half a preset
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;   // unique: the editor and the MCP server may save at once
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return file;
}

/* Async streaming SHA-256 for media import/relink tool surfaces (never called inside patch gates).
 * Bounded 256-entry LRU cache keyed by:
 *   (fs.realpath, st.size, st.mtimeNs, st.ctimeNs, sha256(first 4 KiB + last 4 KiB))
 * Boundary behavior:
 *   - Uses BigInt nanosecond timestamps (mtimeNs + ctimeNs) plus 4 KiB head/tail content sampling so even
 *     coarse-mtime filesystems or same-second, same-byte-length in-place overwrites invalidate stale entries
 *     whenever header/trailer bytes or metadata timestamps change.
 *   - Files <= 8 KiB are hashed directly from the single sample read with zero extra stream open.
 *   - Files > 8 KiB stream in 64 KiB chunks via fs.createReadStream so multi-GB recordings keep O(1) heap
 *     and never block the Node event loop. */
const HASH_CACHE_MAX = 256;
const HASH_SAMPLE_BYTES = 4096;
const hashFileCache = new Map();

async function readExactRange(fh, buf, offset, length, position) {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, offset + done, length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return done;
}

async function hashFile(file) {
  const real = await fs.promises.realpath(file);
  const st = await fs.promises.stat(real, { bigint: true });
  if (!st.isFile()) throw new Error("hashFile requires a regular file");
  const sizeNum = Number(st.size);
  let sampleHex = "";
  let directDigest = null;
  const fh = await fs.promises.open(real, "r");
  try {
    if (sizeNum <= HASH_SAMPLE_BYTES * 2) {
      const all = Buffer.allocUnsafe(sizeNum);
      const n = sizeNum > 0 ? await readExactRange(fh, all, 0, sizeNum, 0) : 0;
      const slice = n === sizeNum ? all : all.subarray(0, n);
      directDigest = crypto.createHash("sha256").update(slice).digest("hex");
      sampleHex = directDigest.slice(0, 32);
    } else {
      const sampleBuf = Buffer.allocUnsafe(HASH_SAMPLE_BYTES * 2);
      const nHead = await readExactRange(fh, sampleBuf, 0, HASH_SAMPLE_BYTES, 0);
      const nTail = await readExactRange(fh, sampleBuf, HASH_SAMPLE_BYTES, HASH_SAMPLE_BYTES, sizeNum - HASH_SAMPLE_BYTES);
      sampleHex = crypto.createHash("sha256")
        .update(sampleBuf.subarray(0, nHead))
        .update(sampleBuf.subarray(HASH_SAMPLE_BYTES, HASH_SAMPLE_BYTES + nTail))
        .digest("hex")
        .slice(0, 32);
    }
  } finally {
    await fh.close();
  }
  const cacheKey = `${real}\0${st.size.toString()}\0${st.mtimeNs.toString()}\0${st.ctimeNs.toString()}\0${sampleHex}`;
  if (hashFileCache.has(cacheKey)) {
    const cached = hashFileCache.get(cacheKey);
    hashFileCache.delete(cacheKey);
    hashFileCache.set(cacheKey, cached);
    return cached;
  }
  const digest = directDigest !== null ? directDigest : await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const rs = fs.createReadStream(real, { highWaterMark: 65536 });
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", reject);
    rs.on("end", () => resolve(hash.digest("hex")));
  });
  if (hashFileCache.size >= HASH_CACHE_MAX) {
    const oldest = hashFileCache.keys().next().value;
    if (oldest !== undefined) hashFileCache.delete(oldest);
  }
  hashFileCache.set(cacheKey, digest);
  return digest;
}

function normCase(p) {
  return process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function isStrictlyInside(rootDir, targetPath) {
  const rel = path.relative(normCase(rootDir), normCase(targetPath));
  return Boolean(rel) && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Synchronous lexical + lstat + realpath check that `relPath` stays strictly inside `rootDir`
 *  with no symlink or Windows directory junction anywhere along `rootDir` or its descendants. */
function resolveSafeUnderRoot(rootDir, relPath, { dataDir } = {}) {
  if (typeof relPath !== "string" || !relPath || relPath.includes("\0")) return null;
  const normRel = relPath.replace(/\\/g, "/");
  if (normRel.startsWith("/") || /^[A-Za-z]:/.test(normRel)) return null;
  const parts = normRel.split("/").filter(Boolean);
  if (!parts.length || parts.some((seg) => seg === "." || seg === "..")) return null;
  const rootResolved = path.resolve(rootDir);
  const candidate = path.resolve(rootResolved, ...parts);
  if (!isStrictlyInside(rootResolved, candidate)) return null;
  try {
    if (fs.lstatSync(rootResolved).isSymbolicLink()) return null;
    const realRoot = fs.realpathSync(rootResolved);
    if (dataDir) {
      const realData = fs.realpathSync(path.resolve(dataDir));
      if (normCase(realRoot) !== normCase(realData) && !isStrictlyInside(realData, realRoot)) return null;
    }
    let cur = rootResolved;
    for (const seg of parts) {
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) return null;
    }
    const realFile = fs.realpathSync(candidate);
    if (!isStrictlyInside(realRoot, realFile)) return null;
    return fs.statSync(realFile).isFile() ? realFile : null;
  } catch {
    return null;
  }
}

/** Async dual-side fs.promises.realpath validation for /api/media/relink targets.
 *  Never echoes any host absolute path or system username in its error fields. */
async function resolveControlledMediaPath(mediaDir, rawInput, { dataDir } = {}) {
  if (typeof rawInput !== "string" || !rawInput.trim() || rawInput.includes("\0")) {
    return { ok: false, status: 400, code: "INVALID_MEDIA_PATH", message: "A relative media path under /media/ is required" };
  }
  const raw = rawInput.trim();
  if (/[?#]/.test(raw) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith("//") || raw.startsWith("\\\\") || raw.includes(":")) {
    return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
  }
  let decoded;
  try { decoded = decodeURIComponent(raw); }
  catch { return { ok: false, status: 400, code: "INVALID_MEDIA_PATH", message: "Malformed media path encoding" }; }
  if (!decoded || decoded.includes("\0") || decoded.includes(":") || decoded.startsWith("//") || decoded.startsWith("\\\\")) {
    return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
  }
  const slash = decoded.replace(/\\/g, "/");
  let rel;
  if (slash.startsWith("/")) {
    if (!slash.startsWith("/media/")) {
      return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
    }
    rel = slash.slice("/media/".length);
  } else {
    rel = slash.startsWith("media/") ? slash.slice("media/".length) : slash;
  }
  const rawSegments = rel.split("/");
  if (!rel || rawSegments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
  }
  const rootResolved = path.resolve(mediaDir);
  const candidate = path.resolve(rootResolved, ...rawSegments);
  if (!isStrictlyInside(rootResolved, candidate)) {
    return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
  }
  let realRoot;
  try {
    const rootLstat = await fs.promises.lstat(rootResolved);
    if (rootLstat.isSymbolicLink()) {
      return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
    }
    realRoot = await fs.promises.realpath(rootResolved);
    if (dataDir) {
      const realData = await fs.promises.realpath(path.resolve(dataDir));
      if (normCase(realRoot) !== normCase(realData) && !isStrictlyInside(realData, realRoot)) {
        return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
      }
    }
  } catch {
    return { ok: false, status: 404, code: "MEDIA_FILE_NOT_FOUND", message: "Project media directory is unavailable" };
  }

  let cur = rootResolved;
  for (let i = 0; i < rawSegments.length; i++) {
    cur = path.join(cur, rawSegments[i]);
    let lst;
    try { lst = await fs.promises.lstat(cur); }
    catch (err) {
      if (err && err.code === "ENOENT") {
        return { ok: false, status: 404, code: "MEDIA_FILE_NOT_FOUND", message: "Target media file does not exist in the project media directory" };
      }
      return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
    }
    const realCur = await fs.promises.realpath(cur);
    if (!isStrictlyInside(realRoot, realCur)) {
      return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
    }
  }

  let realTarget, st;
  try {
    realTarget = await fs.promises.realpath(candidate);
    st = await fs.promises.stat(realTarget);
  } catch {
    return { ok: false, status: 404, code: "MEDIA_FILE_NOT_FOUND", message: "Target media file does not exist in the project media directory" };
  }
  if (!isStrictlyInside(realRoot, realTarget)) {
    return { ok: false, status: 403, code: "MEDIA_PATH_OUTSIDE_ROOT", message: "Target media path must stay inside the project media directory" };
  }
  if (!st.isFile()) {
    return { ok: false, status: 400, code: "INVALID_MEDIA_PATH", message: "Target media path must name a file" };
  }
  return {
    ok: true,
    file: realTarget,
    size: st.size,
    src: "/media/" + rawSegments.map(encodeURIComponent).join("/"),
  };
}

module.exports = {
  APP_DIR, DATA_DIR, SPLIT,
  MEDIA_DIR, EXPORTS_DIR, PREVIEWS_DIR, REVIEWS_DIR, ANALYSIS_DIR, LIBRARY_DIR, PROJECT_FILE,
  LIBRARY_SUBDIRS, FRAMES_DIR, PROXIES_DIR, IDEMPOTENCY_FILE, ensureDirs, readSaved, writeSaved,
  hashFile, isStrictlyInside, resolveSafeUnderRoot, resolveControlledMediaPath,
};
