/* ═══════════════════════════════════════════════════════════════════════════
   MontClip server — zero-dependency Node.js
   Run:  node server.js   →  http://localhost:7777

   Adds to the browser editor:
     • persistent project      ./project.json      (GET/PUT /api/project)
     • media library folder    ./media/            (served at /media/*, POST /api/upload,
                                                    POST /api/import-url)
     • live reload             GET /api/events     (SSE: event "change" for
                                                    project/media/library;
                                                    event "profiles" for
                                                    encoding-profiles.json)

   Automation: any tool (e.g. Claude Code) can edit project.json or drop files
   into ./media — the browser UI reloads instantly. Schema: see CLAUDE.md.
   ═══════════════════════════════════════════════════════════════════════════ */
"use strict";
const POST_PATCH_OPS = Object.freeze([
  "addClip", "updateClip", "removeClip", "replaceTrack", "replaceCaptions", "duplicateToOverlay",
]);
const PUT_PATCH_OPS = Object.freeze([
  "addClip", "updateClip", "removeClip", "replaceTrack", "replaceCaptions",
  "duplicateToOverlay", "split", "rippleDelete", "closeGap", "lift", "extract",
  "rippleTrim", "roll", "slip", "slide", "insert", "overwrite", "crossfade",
  "addMedia", "updateMedia", "removeMedia", "relinkMedia", "replaceMedia", "setAudioTrack", "setSongs",
  "setCollection", "removeCollection", "setProject", "setTrack", "removeTrack", "setBus", "removeBus",
  "setFx", "setFxKeys", "setGrade", "setGradeLayer", "setMask", "removeMask", "setMaskKeys", "setMatte",
  "setShape", "removeShape", "setParent", "setMotionPath", "setTextPath",
  "addComp", "updateComp", "removeComp", "precompose", "inComp", "applyPreset", "addTemplate", "setTemplate",
  "addSequence", "openSequence", "updateSequence", "removeSequence", "inSequence",
]);
module.exports = { POST_PATCH_OPS, PUT_PATCH_OPS };
if (process.env.MONTCLIP_EXPORTS_ONLY === "1") return;
const http = require("http");
const crypto = require("crypto");
const stream = require("stream");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ownedProcesses = process.env.MONTCLIP_DESKTOP === "1"
  ? require("./owned-processes").trackOwnedProcesses(require("child_process")) : null;
const { spawn, spawnSync, execFile } = require("child_process");
const FF = require("./ffmpeg-path");
const X = require("./external-ffmpeg");
/* Where a chosen FFmpeg is saved: the desktop app names its own file; otherwise it lives with the user's data, so the
   web / server mode and the Cindy plugin keep a choice across restarts too (JJ P1). */
if (!process.env.MONTCLIP_EXTERNAL_FFMPEG_SETTINGS)
  process.env.MONTCLIP_EXTERNAL_FFMPEG_SETTINGS = path.join(require("./paths").DATA_DIR, "external-ffmpeg.json");
const Redact = require("../problem-redact");   // 〔复制问题信息〕: viewers, keys and user folders out
const ProblemFiles = require("./problem-files");   // 〔复制问题信息〕: a named file's size, by its name only (#161)
/* A local FFmpeg with libx264 for H.264 export (external-ffmpeg.js): the user's choice, the server's variable, or PATH. */
const externalFfmpeg = X.createExternal();

const { analyze, frame, frameGrid } = require("./analyze");
const {
  PROFILES_FILE,
  loadEncodeProfiles,
  invalidateEncodeProfiles,
  resolveProfile,
  listProfilesPublic,
  profileSummary,
  buildExportArgs,
  proresProjectEnd,
  proresFilterPlan,
  dryRunProfile,
} = require("./encode-profiles");
const { downloadImportUrl, maybeFaststart } = require("./import-url");
const UrlImportPolicy = require("./url-import-policy");
const { prepareMedia, publicPreparationError } = require("./prepare-media");
const { pruneCache } = require("./frame-cache");
const { createExportJobs, checkExportSpan, exportRequestBody } = require("./export-jobs");
const AudioWindow = require("./audio-window");
const { denoiseFile, AMOUNT_IDS: DENOISE_AMOUNTS } = require("./denoise");

const {
  APP_DIR, DATA_DIR, MEDIA_DIR, EXPORTS_DIR, PREVIEWS_DIR, REVIEWS_DIR, ANALYSIS_DIR, LIBRARY_DIR,
  hashFile, resolveSafeUnderRoot, resolveControlledMediaPath,
  resolveSafeExportTarget, writeSafeExportFiles,
  PROJECT_FILE, LIBRARY_SUBDIRS, FRAMES_DIR, PROXIES_DIR, ensureDirs, readSaved, writeSaved,
} = require("./paths");
/** Uploads arrive here first (same volume as media/; a dot folder, so never served). At start only .part files older than
 *  24 hours are removed (left over from a crash): another server on the same DATA_DIR may be receiving an upload (QQ). */
const UPLOADS_DIR = path.join(DATA_DIR, ".uploads");
try {
  const stale = Date.now() - 24 * 3600 * 1000;
  for (const f of fs.readdirSync(UPLOADS_DIR)) {
    if (!f.endsWith(".part")) continue;
    const file = path.join(UPLOADS_DIR, f);
    try { if (fs.statSync(file).mtimeMs < stale) fs.rmSync(file, { force: true }); } catch {}
  }
} catch {}
const Templates = require("../templates");
const { probeFile, infoForEntry } = require("./media-probe");
const MakeEditable = require("./make-editable");
const repairJobs = MakeEditable.createJobs({ prefix: "r_" });
const MediaLib = require("../media-lib");
const Scenes = require("../scenes");          // montclip.scenes: integer-tick export / import (#395)
const { createProxies, PROXY_H264 } = require("./proxy");
const { createTranscripts } = require("./transcripts");
const Delivery = require("../delivery");
const NleExport = require("../nle-export");
const ExportCleanup = require("./export-cleanup");
const { createPreviewStore } = require("./preview-store");
const ExportCheck = require("./export-check");
const { createProjects } = require("./projects");
const ProjectOps = require("./project-ops");
const { createHistory } = require("./history");
const { createEmbed, sameSecret, TASK_ID_RE } = require("./embed");

/* Static app files are served from the install dir; everything the user creates
   lives under DATA_DIR. The two are the same unless MONTCLIP_DATA_DIR is set. */
const ROOT = APP_DIR;
/** What the static route hands out (#281 AS.1): the editor page's own code (app/), its icons, the Cindy plugin's pages
 *  (cindy/, copied in by its build), and files at the root with a page file's extension (index.html, style.css, the
 *  scripts the page and the server share, favicon.svg). Media, library, exports and proxies have their own routes. */
const PAGE_DIRS = new Set(["app", "icons", "cindy"]);
const PAGE_ROOT_EXT = new Set([".html", ".js", ".css", ".svg", ".png", ".ico"]);
const PORT = process.env.PORT || 7777;
const HOST = process.env.HOST || "127.0.0.1";
const DESKTOP = process.env.MONTCLIP_DESKTOP === "1";
const DESKTOP_TOKEN = process.env.MONTCLIP_SESSION_TOKEN;
if (DESKTOP && (HOST !== "127.0.0.1" || !/^[a-f0-9]{64}$/.test(DESKTOP_TOKEN || "")))
  throw new Error("Desktop requires loopback binding and a fresh session token");
/* Embedded in Cindy (MONTCLIP_HOST=cindy, the MontClip-Cindy plugin): only requests carrying the plugin's session
   token get in — X-MontClip-Session, or the cookie a page load with ?token= trades for (embed.js). Unset, nothing
   here changes. */
const EMBED = process.env.MONTCLIP_HOST === "cindy";
if (EMBED && (DESKTOP || HOST !== "127.0.0.1"))
  throw new Error("Embedding in Cindy requires loopback binding (HOST=127.0.0.1) and cannot run in desktop mode");
let boundPort = PORT;
const serverOrigin = () => `http://127.0.0.1:${boundPort}`;

/* Requests must come from the local machine (or an explicitly allowed host).
   The Host check stops DNS rebinding; the Origin check stops malicious web
   pages firing blind cross-origin writes at the API. Opt into LAN use with
   HOST=0.0.0.0 and MONTCLIP_ALLOWED_HOSTS=192.168.1.20,mybox.local */
const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", HOST.toLowerCase()]);
for (const h of (process.env.MONTCLIP_ALLOWED_HOSTS || "").split(","))
  if (h.trim()) ALLOWED_HOSTS.add(h.trim().toLowerCase());

function hostAllowed(value) {
  if (!value) return false;
  // strip a :port suffix, but not the colons inside a bare IPv6 address
  const host = value.replace(/^(\[[^\]]*\]|[^:]+)(:\d+)?$/, "$1").toLowerCase();
  return ALLOWED_HOSTS.has(host);
}
const embed = EMBED ? createEmbed({ token: process.env.MONTCLIP_EMBED_TOKEN, hostAllowed }) : null;
function requestAllowed(req) {
  if (DESKTOP) {
    if (req.headers.host !== `127.0.0.1:${boundPort}` ||
        req.headers["x-montclip-session"] !== DESKTOP_TOKEN) return false;
    return !req.headers.origin || req.headers.origin === serverOrigin();
  }
  if (!hostAllowed(req.headers.host)) return false;
  if (embed && !embed.authorized(req)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try { return hostAllowed(new URL(origin).host); } catch { return false; }
  }
  return true;
}

/* ffmpeg powers preview niceties (proxies, frames, conversions) and export. Everything else works without it:
   browsing media and marking clips never need it. Which program runs is ffmpeg-path.js's answer (bundled → PATH →
   the user's choice); FFMPEG_MISSING says in plain words why it is unavailable. detectFfmpeg() runs again for
   「重新检测」 and after a choice, without a restart. */
let HAS_FFMPEG = false, FFMPEG_MISSING = "", FFMPEG_MISSING_CODE = "ffmpegDev";
/* Never start a program from a folder this server writes: an upload named ffmpeg.exe lands in media/ (QQ, 2026-11-05).
   The plugin's download folder (MONTCLIP_FFMPEG_DIR, under the data folder) is the one allowed place. */
FF.setPlaces({ deny: [MEDIA_DIR, LIBRARY_DIR, UPLOADS_DIR, ANALYSIS_DIR, PROXIES_DIR, FRAMES_DIR, EXPORTS_DIR, PREVIEWS_DIR, path.join(DATA_DIR, "projects")],
  allow: [process.env.MONTCLIP_FFMPEG_DIR] });
function detectFfmpeg() {
  FF.refresh();
  HAS_FFMPEG = false;
  FFMPEG_MISSING = FF.reason("ffmpeg");
  /* the page says "ffmpegMissing" in its language; the English reasons of a development setup stay English */
  FFMPEG_MISSING_CODE = FF.missingCode({ source: FF.source("ffmpeg"), tooOld: !!FF.status().ffmpeg.tooOld });
  if (!FFMPEG_MISSING) {
    try { HAS_FFMPEG = spawnSync(FF.path("ffmpeg"), ["-version"], { stdio: "ignore", timeout: 15000, windowsHide: true }).status === 0; } catch {}
    if (!HAS_FFMPEG) FFMPEG_MISSING = `The ffmpeg MontClip found (${X.maskUserPath(FF.path("ffmpeg"))}) could not be started.`;
  }
}
/** What every "no usable FFmpeg" answer carries: the reason, its code, and for FFMPEG_TOO_OLD the version (no path). */
function ffmpegMissingBody() {
  const f = FF.status().ffmpeg;
  return { error: FFMPEG_MISSING, code: FFMPEG_MISSING_CODE, ...(f.tooOld ? { version: f.version || null, why: f.why || "options" } : {}) };
}
detectFfmpeg();

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".mkv": "video/x-matroska", ".m4v": "video/mp4", ".flv": "video/x-flv",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
};
/** On-device transcription (#70, asr-local.js): the engine and the VAD in the package's resources/asr (MONTCLIP_ASR_DIR,
 *  set by desktop/main.js), else vendor/asr in a checkout; the user's downloaded or imported models in
 *  MONTCLIP_ASR_MODELS_DIR (userData/asr-models in the desktop app), else <data dir>/asr-models. */
const ASR_DIR = path.resolve(process.env.MONTCLIP_ASR_DIR || path.join(APP_DIR, "vendor", "asr"));
const ASR_MODELS_DIR = path.resolve(process.env.MONTCLIP_ASR_MODELS_DIR || path.join(DATA_DIR, "asr-models"));
let asrLocal = null;
const asr = () => asrLocal || (asrLocal = require("./asr-local").createAsr({ asrDir: ASR_DIR, modelsDir: ASR_MODELS_DIR, ffmpeg: () => FF.path("ffmpeg"), cacheDir: path.join(DATA_DIR, "asr-cache") }));
/** The speech engine's front, or null when this copy of MontClip cannot even load it (P8: a copy without
 *  desktop/asr-manifest.json threw here and took the whole server down). Never throws. */
let asrLoadError = null, asrLoadCode = null;
const AsrStatus = require("./asr-status");
const asrOrNull = () => {
  try { return asr(); }
  catch (e) {
    asrLoadError = AsrStatus.hidePaths(String((e && e.message) || e).split("\n")[0]).slice(0, 200);   // never a local path
    asrLoadCode = /asr-manifest\.json/.test(asrLoadError) ? "ASR_MANIFEST_MISSING" : "ASR_ENGINE_MISSING";
    return null;
  }
};
const ASR_NONE = { ready: false, where: null, missing: [], bad: [] };
const asrJob = { running: null };

ensureDirs();
/* One engine writes a data folder (writer-lock.js): the Windows app and the Cindy plugin share this
   engine, and two of them on one folder would save over each other. MONTCLIP_SHELL names the shell. */
const SHELL = process.env.MONTCLIP_SHELL || (DESKTOP ? "desktop" : "server");
let writerLock;
try { writerLock = require("./writer-lock").acquire(DATA_DIR, { shell: SHELL }); }
catch (e) {
  // the shell that started this server (the Windows app) tells the user who has the folder: one line it can read
  if (e.code === "DATA_DIR_IN_USE") console.error("MONTCLIP_DATA_DIR_IN_USE " + JSON.stringify({ shell: e.holder?.shell || null, port: e.holder?.port || null }));
  throw e;
}
/* #369 / #366: the MCP client's key (mcp-key.js), new each run, in a data-folder file no page can read. It is what makes a request an
   agent's at /api/review/, and what /api/frame?path= needs */
const McpKey = require("./mcp-key");
const MCP_KEY = McpKey.issue(DATA_DIR);
const projects = createProjects({ dataDir: DATA_DIR, projectFile: PROJECT_FILE, libraryDir: LIBRARY_DIR });
const undoStacks = require("./undo-stacks").createUndoStacks({ dir: path.join(ANALYSIS_DIR, "undo") });
const history = createHistory({
  projects,
  autoMinutes: Number(process.env.MONTCLIP_AUTO_VERSION_MIN) || 10,
  hasUnsavedDraft: (pid) => hasUnsavedEditorDraft(pid),
});
/* project.json that can't be read at startup (a crash mid-write by another tool, a
   bad hand edit): keep it aside and put back the newest good copy. */
if (fs.existsSync(PROJECT_FILE)) {
  try { JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^﻿/, "")); }
  catch (e) {
    const r = history.recover(PROJECT_FILE);
    console.warn(`  ⚠ project.json could not be read (${e.message}); kept as ${path.basename(r.aside)}` +
      (r.recovered ? ` and restored from ${r.from}` : " — starting a new project"));
  }
}
if (!fs.existsSync(PROJECT_FILE)) {
  fs.writeFileSync(PROJECT_FILE, JSON.stringify({
    name: "未命名项目", width: 1280, height: 720, fps: 30,
    revision: 0, media: [], clips: [],
  }, null, 2));
}

/* ── SSE clients + file watching ── */
const sseClients = new Set();
const uiCommands = new Map();   // /api/ui/command id → resolve, until a tab answers or 4 s pass
/* Embedded in Cindy, an editor connection may be bound to one task (embed.js taskTicket / redeemTask, POST
   /api/embed/claim): res.montclipTask = {project, session}, in memory only, gone with the connection. Something meant
   for one task (its UI commands, its export tickets) goes only to the connections bound to it. */
const boundTo = (res, task) => !!res.montclipTask && res.montclipTask.session === task.session &&
  (!task.project || res.montclipTask.project === task.project);
const editorsFor = (task) => task ? [...sseClients].filter((res) => boundTo(res, task)) : [...sseClients];
function broadcast(event = "change", data = event, task = null) {
  const payload = `event: ${event}\ndata: ${data}\n\n`;
  for (const res of editorsFor(task)) res.write(payload);
}
/* Proxies are H.264 (ADR 2026-11-02 as amended 2026-11-05): the bundled build's own encoder; with none (Linux, LGPL,
   no graphics card), the local FFmpeg (chosen, MONTCLIP_EXTERNAL_FFMPEG or PATH) makes the proxy. Each program is
   probed itself — its own -encoders, and a 2-frame test encode with the proxy's arguments — so an encoder is never
   taken from one program and run on another. encoder() answers {encoder, bin}; proxy.js runs that bin. */
const proxyTrials = new Map();
function proxyTrial(bin, e) {
  let key = `${bin}|${e}`;
  try { const st = fs.statSync(bin); key += `|${st.size}|${st.mtimeMs}`; } catch { return Promise.resolve(false); }
  if (!proxyTrials.has(key)) proxyTrials.set(key, runFfmpeg(["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x144:r=30:d=0.1",
    "-frames:v", "2", ...PROXY_H264[e], "-f", "null", "-"], 15000, bin).then((r) => r.code === 0));
  return proxyTrials.get(key);
}
async function proxyEncoder() {
  for (const e of Delivery.encodersFor("h264", await bundledEncoders()))
    if (PROXY_H264[e] && await proxyTrial(FF.path("ffmpeg"), e)) return { encoder: e, bin: FF.path("ffmpeg") };
  const ext = await externalFfmpeg.current();
  if (!ext.ok) return null;
  // its own -encoders, then a 2-frame test of each H.264 one (and nothing else: no HEVC or other test encodes on it)
  const listed = Delivery.parseEncoders((await runFfmpeg(["-hide_banner", "-encoders"], 15000, ext.path)).stdout);
  for (const e of Delivery.encodersFor("h264", listed))
    if (PROXY_H264[e] && await proxyTrial(ext.path, e)) return { encoder: e, bin: ext.path };
  return null;
}
const proxies = createProxies({ dir: PROXIES_DIR, resolveSrc, probe: probeFile, ffmpeg: () => FF.path("ffmpeg"), broadcast: (ev, data) => broadcast(ev, data),
  encoder: proxyEncoder,
  noEncoder: () => X.noH264Reason({ mediaFoundation: hasMediaFoundation() }) });
/* Word transcripts, one per version of a file (montclip_transcribe, the Transcript tab). */
const transcripts = createTranscripts({ dir: path.join(ANALYSIS_DIR, "transcripts"), resolveSrc });
// P2 highlight signals: each file's loudness, read once by ffmpeg as a stream and cached per file version
const signals = require("./signals").createSignals({ dir: path.join(ANALYSIS_DIR, "signals"), ffmpeg: () => FF.path("ffmpeg") });
// P2 songs: each file read in segments, each kept as it is read (analysis/songs/), so a stopped scan carries on
const Songs = require("../songs");
const songScan = require("./song-scan").createSongScan({ dir: path.join(ANALYSIS_DIR, "songs"), ffmpeg: () => FF.path("ffmpeg") });
const songJobs = new Map();   // src (+ "|a<track>" for another audio stream) → {state, done, total, ctrl, error, code}
/* Which audio stream of a file is analysed — songs, loudness, the transcript: `given` (a request's
   `track`) when there is one, else the open project's media entry for that src (its audioTrack, media-lib.js
   audioTrackOf), else 0. One answer for every reader, so they never read different streams
   (docs/validation/2026-11-05-audio-tracks). → an integer, or NaN for a `given` that is not one. */
function audioTrackFor(src, given) {
  if (given != null && given !== "") { const n = Number(given); return Number.isInteger(n) && n >= 0 && n < 64 ? n : NaN; }
  try {
    const doc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
    const m = (Array.isArray(doc.media) ? doc.media : []).find((x) => x && x.src === src);
    return m ? MediaLib.audioTrackOf(m) : 0;
  } catch { return 0; }
}
const BAD_TRACK = { error: "track is an audio stream number: 0 for the first", code: "BAD_TRACK" };
const songJobKey = (src, track) => (track > 0 ? src + "|a" + track : src);
// the drive the song analysis is written to ("C" on Windows), for 「{drive} 盘空间不够」 — never the path
const songDrive = () => { const root = path.parse(path.resolve(ANALYSIS_DIR)).root; return /^[A-Za-z]:/.test(root) ? root[0].toUpperCase() : root; };
async function startSongScan(src, file, again, track = 0) {
  const old = songJobs.get(songJobKey(src, track));
  if (old && old.state === "running") return old;
  if (again) songScan.forget(file, track);
  let total = null;
  try { const info = await probeFile(file); if (info && info.duration > 0) total = Math.max(1, Math.ceil(info.duration / songScan.SEGMENT)); } catch { /* unknown length */ }
  const job = { state: "running", done: songScan.cached(file, track).done, total, ctrl: new AbortController(), error: null };
  songJobs.set(songJobKey(src, track), job);
  const tell = () => broadcast("songs", JSON.stringify({ src, track, state: job.state, done: job.done, total: job.total }));
  songScan.scan(file, { signal: job.ctrl.signal, track, onSegment: (i) => { job.done = i + 1; tell(); } })
    .then((r) => { job.state = r.complete ? "done" : "stopped"; job.done = songScan.cached(file, track).done; })
    .catch((e) => { job.state = e.code === "SONGS_STOPPED" ? "stopped" : "failed"; job.error = X.maskUserPath(String(e.message)); job.code = e.code === "ENOSPC" ? "ENOSPC" : "SONGS_FAILED"; })
    .finally(tell);
  return job;
}
let debounce = null;
let profilesDebounce = null;
function onFsChange() {
  clearTimeout(debounce);
  debounce = setTimeout(() => broadcast("change"), 150);
}
function onProfilesChange() {
  invalidateEncodeProfiles();
  clearTimeout(profilesDebounce);
  profilesDebounce = setTimeout(() => broadcast("profiles"), 150);
}
/* watch the directory, not the file — atomic tmp+rename writes would detach a
   direct file watcher on Windows */
if (process.env.MONTCLIP_NO_FS_WATCH !== "1") {
  try { fs.watch(DATA_DIR, (ev, f) => { if (f === "project.json") onFsChange(); }); } catch {}
  try {
    fs.watch(ROOT, (ev, f) => {
      if (f === path.basename(PROFILES_FILE)) onProfilesChange();
    });
  } catch {}
  try { fs.watch(MEDIA_DIR, onFsChange); } catch {}
  for (const d of LIBRARY_SUBDIRS) {
    try { fs.watch(path.join(LIBRARY_DIR, d), onFsChange); } catch {}
  }
}

/* ── Helpers ── */
/* An exported file's name keeps Chinese (Delivery.fileSafeName); other names stay as safeName makes them. */
function exportName(name) { return Delivery.fileSafeName(String(name || ""), "export"); }
function safeName(name) {
  return name.replace(/[^\w.\- ()\[\]]+/g, "_").slice(0, 120) || "file";
}
function sendJSON(res, code, obj) {
  const req = res.req;
  if (req && req.tooLarge) {
    code = 413; obj = { error: "request body too large", code: "BODY_TOO_LARGE", limit: req.bodyLimit || MAX_BODY };
    // answer once the rest of the body has been read (and dropped): closing earlier resets the connection while the
    // client is still sending, and it never sees the 413
    if (!req.complete) { req.resume(); if (!req.tooLargeAnswer) { req.tooLargeAnswer = true; req.once("end", () => sendJSON(res, code, obj)); } return; }
  }
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(body);
}
/** Writes a request body straight to a file as it arrives (uploads, the export audio), instead of holding it in memory
 *  like readBody: a multi-GB recording used to cost the server about twice its size (Deja, 2026-11-03: a server.js that
 *  ran 9 hours held 54 GB). Resolves with the byte count; on a dropped request or a write error the file is removed. */
function bodyToFile(req, file) {
  let bytes = 0;
  req.on("data", (c) => { bytes += c.length; });
  return stream.promises.pipeline(req, fs.createWriteStream(file, { flags: "wx" })).then(() => bytes, (e) => {
    try { fs.rmSync(file, { force: true }); } catch {}
    throw e;
  });
}
/* Request bodies held in memory (readBody) are limited (QQ/Deja after #67: one large POST to a small JSON route could take
   the server's memory with it). 1 MB, except the routes that really carry more. Uploads and the export audio stream to
   disk instead (bodyToFile) and have no such limit. */
const MAX_BODY = 1024 * 1024;
const BODY_LIMITS = {
  "PUT /api/project": 64 * 1048576,              // the project document
  "POST /api/versions/conflict": 128 * 1048576,  // dual-snapshot conflict backup (local draft + external doc)
  "POST /api/scenes": 64 * 1048576,              // a montclip.scenes package (every sequence of a project)
  "POST /api/projects": 128 * 1048576,           // an imported project or backup, with its versions
  "POST /api/transcript": 16 * 1048576,          // the words of a long recording
  "PUT /api/ui/undo-stack": 64 * 1048576,        // up to 100 undo + redo snapshots of the timeline
  "POST /api/export/frame": 8192 * 8192 * 4 + MAX_BODY, // one raw RGBA frame of the largest canvas (with what came before it)
};
const STREAMED = new Set(["POST /api/upload", "POST /api/export/audio"]); // bodyToFile: straight to disk
const bodyLimit = (req, p) => (STREAMED.has(req.method + " " + p) ? Infinity : BODY_LIMITS[req.method + " " + p] || MAX_BODY);
/** Refused for size: 413 with code BODY_TOO_LARGE. sendJSON gives that answer for a request marked tooLarge, whatever the
 *  route's own catch asked for, so every caller of readBody answers 413 without its own handling. */
function readBody(req) {
  const limit = req.bodyLimit || MAX_BODY;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      if (req.tooLarge) return;                 // drained, not kept
      size += c.length;
      if (size > limit) { req.tooLarge = true; chunks.length = 0; reject(Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" })); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!req.tooLarge) resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}
/** Claim final + sibling `.part` paths with exclusive create (`wx`) so concurrent
 *  exports cannot pick the same free name before either file exists. */
function reserveExportPaths(dir, baseName, ext) {
  const base = baseName.replace(/\.(mp4|mov|m4v|mkv|webm)$/i, "");
  let i = 0;
  for (;;) {
    const stem = i === 0 ? base : `${base}_${i}`;
    i++;
    const outPath = path.join(dir, stem + ext);
    const partPath = path.join(dir, stem + ".part" + ext);
    if (fs.existsSync(outPath)) continue;
    try {
      fs.closeSync(fs.openSync(partPath, "wx")); // exclusive create — claim the name
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    if (fs.existsSync(outPath)) {
      try { fs.rmSync(partPath, { force: true }); } catch { }
      continue;
    }
    return { outPath, partPath };
  }
}
/* #321: a quick sample is written to previews/, under its own name (preview_<id>), and never overwrites a file.
   #325 (QQ, Rea): only what this exporter registered is ever removed — not files that merely look like a sample.
   preview-store.js keeps the registry (finished samples with their size and mtime; fablecut-* work folders and .part
   files while they are written). Pruned before a sample starts and again after it is saved, so at most PREVIEW_KEEP stay
   and none older than a day; a crash leftover goes after an hour. */
const PREVIEW_KEEP = 20, PREVIEW_MAX_AGE_MS = 24 * 3600 * 1000, PREVIEW_WORKDIR_MS = 3600 * 1000;
/* #325 R1b: a sample is a quick look — at most this many seconds (Deja may change it) */
const PREVIEW_MAX_SEC = 30;
const previewStore = createPreviewStore(PREVIEWS_DIR, { keep: PREVIEW_KEEP, maxAgeMs: PREVIEW_MAX_AGE_MS, workMs: PREVIEW_WORKDIR_MS, log: logPreviewRemoval });
/** Work folders and .part files that running sample exports still use: never pruned. */
function livePreviewNames() {
  const live = new Set();
  for (const s of exportSessions.values()) {
    if (!s.preview) continue;
    if (s.dir) live.add(path.basename(s.dir));
    if (s.partPath) live.add(path.basename(s.partPath));
    for (const o of s.outputs || []) if (o.partPath) live.add(path.basename(o.partPath));
  }
  return live;
}
function prunePreviews() {
  try { previewStore.prune({ live: livePreviewNames() }); } catch (e) { console.error("preview cleanup:", X.maskUserPath(String(e.message || e))); }
}
/** Registers what a sample export has just created in previews/ (its work folder, its .part files). */
function registerPreviewWork(dir, parts) {
  previewStore.registerRun(path.basename(dir), parts.filter(Boolean).map((p) => path.basename(p)));   // a registry that cannot be written removes what was just made
}
/** A sample has been saved under its own name: record it as ours, then keep the newest PREVIEW_KEEP. */
function registerPreviewFile(outPath, partPath) {
  try { previewStore.addFile(path.basename(outPath), { replaces: partPath ? path.basename(partPath) : null }); }
  catch (e) { console.error("preview registry:", X.maskUserPath(String(e.message || e))); }
  prunePreviews();
}
const exportSrc = (sess, file) => (sess.preview ? "/previews/" : "/exports/") + encodeURIComponent(file);
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1 << 24 }, (err, _out, stderr) =>
      err ? reject(new Error((stderr || String(err)).slice(-800))) : resolve());
  });
}

/** A "/media/…" or "/library/…" src → an existing file inside that root, or null.
 *  Every src-accepting endpoint resolves through here: basename alone is not
 *  enough (library has subfolders) and a bare join is a traversal hole. */
function resolveSrc(src) {
  let p;
  try { p = decodeURIComponent(String(src || "").split("?")[0]); } catch { return null; }
  const [root, rel, checkData] = p.startsWith("/media/") ? [MEDIA_DIR, p.slice(7), DATA_DIR]
    : p.startsWith("/library/") ? [LIBRARY_DIR, p.slice(9), null] : [null, null, null];
  if (!root || !rel) return null;
  return resolveSafeUnderRoot(root, rel, { dataDir: checkData });
}

/** An explicit absolute/relative path argument → an existing file, or null.
 *  Used by /api/frame only. This deliberately reaches outside media/ and
 *  library/: looking at a clip must not require putting it in the project
 *  folder. The caller is the local MCP server or the user's own fetch, both
 *  already able to read any file the user can — and unlike resolveSrc() it
 *  never turns a request string into a path *inside* a served root, so there
 *  is no traversal to defend. It is deliberately NOT how a src is resolved. */
function resolvePathArg(p) {
  if (!p || typeof p !== "string") return null;
  let file = path.resolve(p);
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

/* Remux MP4-family uploads with `+faststart` so the moov atom leads the file —
   without it <video> stalls for seconds probing over Range requests. */
function faststart(file, opts) { return maybeFaststart(file, opts); }

/* ── Export sessions ──
   Two modes share the same HTTP session API:
     jpeg   — browser streams JPEGs (one POST may concatenate several);
              ffmpeg encodes via an encoding profile (Fast)
     annexb — browser streams Annex-B H.264 (one POST may concatenate several AUs);
              ffmpeg stream-copies (WebCodecs)
   Both spawn on the FIRST frame, not here: the audio mix is uploaded between
   /begin and the first frame, and a one-pass encode needs it on disk. */
const exportSessions = new Map();
/* Container + bitstream BT.709/tv for the WebCodecs (annexb) path.
   `-c copy` alone drops the colr atom; the bsf writes VUI so players see
   primaries/transfer, not "unknown". JPEG Fast export uses profile.color instead. */
const COLOR_TAGS = [
  "-colorspace", "bt709", "-color_primaries", "bt709",
  "-color_trc", "bt709", "-color_range", "tv",
];
const COLOR_BSF = "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0";
const EXPORT_IDLE_MS = 10 * 60 * 1000; // abandon sessions with no successful activity
/* #302 follow-up: a host that destroys the whole editor view gives the page no pagehide, but its SSE connection closes.
   Sessions begun by that editor are cleaned after this grace, unless the same Cindy task reconnects first. */
const EXPORT_OWNER_GRACE_MS = +process.env.MONTCLIP_OWNER_GRACE_MS > 0 ? +process.env.MONTCLIP_OWNER_GRACE_MS : 15 * 1000;   // tests shorten it
const EXPORT_SWEEP_MS = 60 * 1000;
let exportSweepTimer = null;
function touchExport(sess) {
  if (sess) sess.lastTouch = Date.now();
}
function attachProc(sess, proc) {
  sess.proc = proc;
  sess.stderr = "";
  proc.stderr.on("data", (d) => { sess.stderr = (sess.stderr + d).slice(-2000); });
  proc.stdin.on("error", () => {}); // EPIPE if ffmpeg dies mid-stream
  sess.done = new Promise((res) => proc.on("close", res));
}
/* Delivery presets (delivery.js) — structured settings instead of raw args.
   Which encoders exist: `ffmpeg -encoders`, and for the hardware ones a 2-frame
   test encode, because a build lists h264_nvenc / _qsv / _amf whether or not
   this machine has the GPU. Asked once, in the background, on first use. */
/** What the page's FFmpeg card shows (ffmpeg-card.js): one of ready · missing · noProbe · noH264, the same answer in
 *  every run mode. No paths: only where each tool came from. */
async function ffmpegStatus() {
  const probe = FF.status().ffprobe, found = FF.status().ffmpeg, tooOld = !HAS_FFMPEG && !!found.tooOld;
  const h264 = HAS_FFMPEG ? Delivery.encodersFor("h264", await deliveryEncoders()) : [];
  // tooOld: the FFmpeg named in MONTCLIP_FFMPEG, or found with no bundled build, fails the gate (ffmpeg-path.js): FFMPEG_TOO_OLD
  const state = HAS_FFMPEG ? (probe.ok ? (h264.length ? "ready" : "noH264") : "noProbe") : tooOld ? "tooOld" : "missing";
  return { state, platform: process.platform, setup: externalFfmpeg.setup, picker: false,
    ffmpeg: { ok: HAS_FFMPEG, source: FF.source("ffmpeg"), ...(tooOld ? { code: "FFMPEG_TOO_OLD", version: found.version || null, why: found.why || "options" } : {}) }, ffprobe: { ok: probe.ok, source: probe.source }, encoder: h264[0] || null };
}
/** 「重新检测」: look again, forget the encoder list, answer the new state. */
async function redetectFfmpeg() {
  detectFfmpeg();   // encodersOf() probes again only a program it hasn't seen (path, size, time)
  return ffmpegStatus();
}
function runFfmpeg(args, timeout = 15000, bin = FF.path("ffmpeg")) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") }));
  });
}
/** Encoders an export may use: the picked program's own (libx264 included when it has it), plus libx264 from the
 *  user's x264 choice / MONTCLIP_EXTERNAL_FFMPEG while that checks out. */
async function deliveryEncoders() {
  if (!HAS_FFMPEG) return new Set();
  const own = await bundledEncoders();
  return externalFfmpeg.available(own, { ownX264: own.has("libx264") });
}
/** The general program's encoders: the bundled build (or, with none, the FFmpeg used for everything). */
function bundledEncoders() { return encodersOf(FF.path("ffmpeg")); }
/* One program's usable encoders: `ffmpeg -encoders`, and for the hardware ones a 2-frame test encode, because a build
   lists h264_nvenc / _qsv / _amf whether or not this machine has the GPU. Kept per program (path, size, time), so
   「重新检测」 with the same programs answers at once and a new one is probed. */
const encoderCache = new Map();
function encodersOf(bin) {
  let key = bin;
  try { const st = fs.statSync(bin); key += `|${st.size}|${st.mtimeMs}`; } catch { }
  if (encoderCache.has(key)) return encoderCache.get(key);
  const p = (async () => {
    let listed = Delivery.parseEncoders((await runFfmpeg(["-hide_banner", "-encoders"], 15000, bin)).stdout);
    // test/export-h264-precheck.test.js: a computer whose bundled build has no H.264 encoder (Linux with the LGPL build,
    // no graphics card). Only the bundled program: a local FFmpeg keeps its libx264 (proxies probe it here too).
    if (process.env.MONTCLIP_TEST_NO_H264 === "1" && bin === FF.path("ffmpeg")) listed = new Set([...listed].filter((e) => !Delivery.encodersFor("h264", new Set([e])).length));
    const usable = new Set([...listed].filter((e) => !Delivery.ENCODERS[e]?.hw));
    await Promise.all([...listed].filter((e) => Delivery.ENCODERS[e]?.hw).map(async (e) => {
      const r = await runFfmpeg(["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x144:r=30:d=0.1",
        "-frames:v", "2", "-c:v", e, "-pix_fmt", Delivery.ENCODERS[e].hw === "nvenc" ? "yuv420p" : "nv12", "-f", "null", "-"], 15000, bin);
      if (r.code === 0) usable.add(e);
    }));
    return usable;
  })();
  encoderCache.set(key, p);
  return p;
}
/** Windows has Media Foundation (missing on "N" editions without the Media Feature Pack). */
const hasMediaFoundation = () => process.platform !== "win32" ||
  fs.existsSync(path.join(process.env.SystemRoot || "C:/Windows", "System32", "mfplat.dll"));
/** What the no-encoder reason may point at: Settings on the desktop, MONTCLIP_EXTERNAL_FFMPEG in web / server mode. */
function noH264Where() { return { mediaFoundation: hasMediaFoundation(), setup: externalFfmpeg.setup }; }
/** The program that encodes an export: the user's local FFmpeg only for libx264, else the bundled one. */
async function exportBinary(useX264) {
  if (!useX264) return FF.path("ffmpeg");
  const ext = await externalFfmpeg.current();
  if (ext.ok) return ext.path;
  if ((await bundledEncoders()).has("libx264")) return FF.path("ffmpeg");   // no bundled build: the full FFmpeg used for everything
  const setup = externalFfmpeg.setup, how = {
    settings: "choose it in Settings",
    server: "start the MontClip server with MONTCLIP_EXTERNAL_FFMPEG set to its full path",
    plugin: "in Cindy, name it for MontClip to use",
  }[setup] || "choose it in Settings";
  throw Object.assign(new Error(ext.reason === "none"
    ? `libx264 is only available from your own FFmpeg: ${how}, or use a delivery preset (MontClip then uses the graphics card or Windows' own H.264 encoder).`
    : "Your local FFmpeg cannot be used: " + X.maskUserPath(ext.reason)),
  { status: 400, code: ext.reason === "none" ? "extNeeded" : ext.code, ...(setup !== "settings" ? { setup } : {}) });
}
/** No H.264 encoder at all (bundled, graphics card or the user's x264): the refusal, before anything renders (ADR 2026-11-02, 3). */
async function noH264Error() {
  if (Delivery.encodersFor("h264", await deliveryEncoders()).length) return null;
  return Object.assign(new Error(X.noH264Reason(noH264Where())), { status: 400, ...X.noH264(noH264Where()) });
}
/** What H.264 export will use here, for the export dialog and agents. */
async function h264Status() {
  const available = await deliveryEncoders();
  const list = Delivery.encodersFor("h264", available);
  const ext = await externalFfmpeg.current();
  return { encoder: list[0] || null, encoders: list, setup: externalFfmpeg.setup,
    external: ext.ok ? { ok: true, source: ext.source } : { ok: false, code: ext.code },
    reason: list.length ? null : X.noH264(noH264Where()) };
}
/** Saved delivery presets: library/delivery/<id>.json, each a spec plus a label. */
function savedDeliveryPresets() { return Delivery.savedPresets(readSaved("delivery")); }
/* One render, several files: `deliveries:[{delivery, name}, …]` (up to 8) or a
   single `delivery` + name. Every output gets its own ffmpeg, fed the same
   frames; the browser renders each frame once. Frames are raw RGBA when any
   output needs more than 4:2:0 8-bit, else JPEG at the highest quality asked. */
const MAX_OUTPUTS = 8;
async function beginDeliveryExport(rate, name, hasAudio, extra) {
  const available = await deliveryEncoders();
  const presets = savedDeliveryPresets();
  const list = Array.isArray(extra.deliveries) ? extra.deliveries : [{ delivery: extra.delivery, name }];
  if (!list.length) throw new Error("deliveries is empty");
  if (list.length > MAX_OUTPUTS) throw new Error(`at most ${MAX_OUTPUTS} outputs per render`);
  const canvasW = extra.canvasW | 0, canvasH = extra.canvasH | 0;
  if (canvasW < 2 || canvasH < 2 || canvasW > 16384 || canvasH > 16384) throw new Error("export width/height required (canvasW, canvasH)");
  const r = extra.region;
  const region = r && typeof r === "object" && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0 &&
    r.x >= 0 && r.y >= 0 && r.x + r.w <= canvasW + 0.5 && r.y + r.h <= canvasH + 0.5 ? r : null;
  const outs = list.map((d) => {
    const input = d && d.delivery !== undefined ? d.delivery : d;
    let avail = available, { spec, notes } = Delivery.normalize(input, { available: avail, presets });
    let frame = Delivery.reframe(spec, canvasW, canvasH, region);
    // an encoder with a minimum frame size (NVENC) gives way when the picture comes out smaller
    for (let min; (min = Delivery.ENCODERS[spec.video.encoder]?.min) && (frame.outW < min[0] || frame.outH < min[1]);) {
      avail = new Set([...avail].filter((e) => e !== spec.video.encoder));
      ({ spec, notes } = Delivery.normalize(input, { available: avail, presets }));
      frame = Delivery.reframe(spec, canvasW, canvasH, region);
    }
    if (avail !== available && !avail.has(spec.video.encoder))
      throw Object.assign(new Error(`The exported picture (${frame.outW}×${frame.outH}) is smaller than this computer's H.264 encoder accepts (${[...available].filter((e) => Delivery.ENCODERS[e]?.min).map((e) => Delivery.ENCODERS[e].label + " needs " + Delivery.ENCODERS[e].min.join("×")).join(", ")}). Export a larger size, or choose another format.`), { status: 400, code: "frameTooSmall",
        // n: the smallest side the page names (JJ: one number for width and height): the largest minimum of the encoders refused
        params: { w: frame.outW, h: frame.outH, n: Math.max(...[...available].map((e) => Delivery.ENCODERS[e]?.min || []).flat()) } });
    return { spec, notes, noteCodes: [], name: d && typeof d.name === "string" ? d.name : name, frame };
  });
  // one render has one frame rate: an output asking for another needs a render of its own
  const off = outs.map((o, i) => [o, i]).filter(([o]) => o.spec.fps != null && Math.abs(o.spec.fps - rate) > 0.01);
  if (off.length) throw new Error(off.map(([o, i]) => `output ${i + 1} asks for ${o.spec.fps} fps but this render is ${rate} fps`).join("; ") + " — render each frame rate separately");
  const input = outs.some((o) => Delivery.frameInput(o.spec) === "rgba") ? "rgba" : "jpeg";
  // H.264 with no encoder at all: say why now, not after the render
  const noH264 = outs.some((o) => o.spec.video.codec === "h264") && await noH264Error();
  if (noH264) throw noH264;
  const ext = await externalFfmpeg.current();
  for (const o of outs) {
    o.binary = await exportBinary(X.isExternalJob(o.spec));
    if (o.spec.video.codec === "h264" && !X.isExternalJob(o.spec) && ext.reason !== "none" && !ext.ok) {
      o.notes.push("Your local FFmpeg is not used (" + X.maskUserPath(ext.reason) + ") — using " + (Delivery.ENCODERS[o.spec.video.encoder]?.label || o.spec.video.encoder));
      o.noteCodes.push({ code: "extNotUsedNote", params: { reason: ext.code, encoder: o.spec.video.encoder } });
    }
  }
  // check every output on a 0.1 s synthetic canvas before the browser renders anything
  const dryDir = fs.mkdtempSync(path.join(os.tmpdir(), "fablecut-dry-"));
  try {
    const dry = await Promise.all(outs.map((o, i) => runFfmpeg(Delivery.ffmpegArgs(o.spec, { fps: rate, input, canvasW, canvasH, frame: o.frame,
      hasAudio, dry: true, outPath: path.join(dryDir, `probe${i}` + Delivery.CONTAINERS[o.spec.container].ext) }), 30000, o.binary)));
    const bad = dry.map((d, i) => [d, outs[i]]).filter(([d]) => d.code !== 0);
    if (bad.length) {
      throw new Error(bad.map(([d, o]) => {
        const why = d.stderr.trim().split("\n").filter(Boolean).slice(-3).map((l) => l.trim()).join(" · ");
        return `ffmpeg rejected these settings (${Delivery.describe(o.spec)}): ${X.maskUserPath(why) || "exit " + d.code}`;
      }).join("\n"));
    }
  } finally { try { fs.rmSync(dryDir, { recursive: true, force: true }); } catch {} }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const outDir = extra.preview ? PREVIEWS_DIR : EXPORTS_DIR;
  if (extra.preview) prunePreviews();
  const dir = fs.mkdtempSync(path.join(outDir, "fablecut-"));
  if (extra.preview) registerPreviewWork(dir, []);
  const duration = Number.isFinite(+extra.duration) && +extra.duration > 0 ? +extra.duration : null;
  for (const o of outs) {
    const ext = Delivery.CONTAINERS[o.spec.container].ext;
    Object.assign(o, reserveExportPaths(outDir, exportName(extra.preview ? "preview_" + id : o.name || "export"), ext), { proc: null, stderr: "", done: null, failed: null });
    if (extra.preview) registerPreviewWork(dir, [o.partPath]);
    o.err = () => o.stderr.trim().split("\n").filter(Boolean).slice(-3).map((l) => l.trim()).join(" · ");
  }
  const sess = {
    mode: "jpeg", proc: null, fps: rate, outputs: outs, input, canvasW, canvasH, duration,
    hasAudio: !!hasAudio, panIntent: !!extra.panIntent, preview: !!extra.preview, dir, wav: null, partPath: null, outPath: null,
    stderr: "", done: null, lastTouch: Date.now(), err: () => "",
  };
  sess.writeLock = Promise.resolve();
  exportSessions.set(id, sess);
  const jpegQuality = Math.max(...outs.map((o) => Delivery.jpegQuality(o.spec)));
  const view = outs.map((o) => ({ file: path.basename(o.outPath), spec: o.spec, notes: o.notes, noteCodes: o.noteCodes, summary: Delivery.describe(o.spec), size: { w: o.frame.outW, h: o.frame.outH } }));
  // the single-output fields stay as they were for one delivery
  return { id, mode: "jpeg", input, jpegQuality, outputs: view, ...view[0] };
}
/** Integrated loudness and true peak of a file's first audio stream (ffmpeg ebur128). */
async function measureLoudness(file, timeout = 10 * 60 * 1000) {
  const r = await runFfmpeg(Delivery.LOUDNESS_ARGS(file), timeout);   // the bundled build (ADR 2026-11-05 supplement)
  return r.code === 0 ? Delivery.parseEbur128(r.stderr) : null;
}
/** Each channel's level (dB) of a file's first audio stream, or null. */
async function measureChannelLevels(file, timeout = 10 * 60 * 1000) {
  const r = await runFfmpeg(Delivery.CHANNEL_LEVEL_ARGS(file), timeout);
  return r.code === 0 ? Delivery.parseChannelLevels(r.stderr) : null;
}
function ffprobeJSON(file) {
  return new Promise((resolve) => {
    execFile(FF.path("ffprobe"), ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => { try { resolve(err ? null : JSON.parse(stdout)); } catch { resolve(null); } });
  });
}
/** Check a finished output against its spec: size, frames, fps, codecs, length, loudness, file size. */
const VERIFY_LOUDNESS_MS = 120 * 1000;   // the file is already saved; a long re-measure must not hold the reply
async function verifyDeliveryOutput(sess, o, file) {
  const failed = (text) => ({ ok: false, checks: [{ ok: false, text }], line: "⚠ " + text });
  try {
    const loudWanted = o.spec.audio.codec !== "none" && !!sess.wav;
    const [probe, loud, channelLevels] = await Promise.all([ffprobeJSON(file), loudWanted ? measureLoudness(file, VERIFY_LOUDNESS_MS) : null,
      loudWanted && o.spec.audio.channels === 2 ? measureChannelLevels(file, VERIFY_LOUDNESS_MS) : null]);
    o.loud = loud;   // the self-check reads its silence (blankCheck)
    if (!probe) return failed("could not read the file back to check it (ffprobe)");
    let size = 0;
    try { size = fs.statSync(file).size; } catch {}
    return Delivery.verify(o.spec, probe, {
      fps: sess.fps, frames: sess.frames || (sess.duration ? Math.round(sess.duration * sess.fps) : null), duration: sess.duration,
      size, loud, loudWanted, frame: o.frame, hasAudio: !!sess.wav, channelLevels, panIntent: sess.panIntent,
    });
  } catch (e) { return failed("could not check the file: " + (e.message || e)); }
}
/** The self-check of a finished file (export-check.js): null when it may be called done, else {code, error, check}.
 *  `loud`: the file's measured loudness (a delivery report), when there is one; `soundless`: the output was asked to
 *  have no sound (a delivery with audio codec none), so its silence is not checked. */
async function blankCheck(sess, file, loud, soundless = false) {
  const plan = sess.check && (soundless ? { ...sess.check, audio: [], silent: [] } : sess.check);
  if (!plan || (!plan.video.length && !plan.audio.length && !plan.silent.length)) return null;
  try {
    const r = await ExportCheck.check({ ffmpeg: FF.path("ffmpeg"), file, plan, resolve: resolveSrc,
      silent: !sess.wav ? true : ExportCheck.silentFromLoudness(loud), mix: sess.wav,
      // tests (and nothing else) shorten the time one read may take, to stand in for a slow disk
      ...(+process.env.MONTCLIP_EXPORT_CHECK_TIMEOUT_MS > 0 ? { timeoutMs: +process.env.MONTCLIP_EXPORT_CHECK_TIMEOUT_MS } : {}) });
    if (process.env.MONTCLIP_EXPORT_CHECK_LOG) console.log("[export-check] " + JSON.stringify(r));
    sess.quiet = r.quiet;   // pieces silent in their files too: a warning in the report (ExportCheck.withQuiet)
    sess.unchecked = r.unchecked;   // pieces whose file took too long to read: the file is kept, with a warning
    sess.uncheckedPicture = !!r.uncheckedPicture;   // part of the picture could not be read (#463): not a pass, file kept
    sess.unreadTimes = r.unreadTimes || [];
    sess.originalsMissing = !!r.originalsMissing;
    sess.checkIncomplete = false;
    /* #463 (Deja): ok:false means "not a pass", which is not the same as "the export is broken". An export whose check
       ran out of time still produced its file and gets a warning in the report; only a measured failure (black picture,
       lost sound, an unreadable piece) is an error here. Reading ok as the error switch turned 未检 into 静音. */
    const failed = r.picture || r.sound || (r.lost && r.lost.length > 0);
    return failed ? { code: ExportCheck.failCode(r), params: ExportCheck.failParams(r), error: ExportCheck.failText(r), check: r } : null;
  } catch {
    /* #463 (Deja / JJ 7510877360): a check that crashes or cannot run must never look like a clean pass.
       Keep the exported file and attach EXPORT_CHECK_INCOMPLETE (ok: false) to the report. */
    sess.checkIncomplete = true;
    return { ok: false, code: "EXPORT_CHECK_INCOMPLETE", incomplete: true };
  }
}
/** Spawn one ffmpeg per output of a delivery session. */
function startDeliveryEncoders(sess) {
  for (const o of sess.outputs) {
    const proc = spawn(o.binary || FF.path("ffmpeg"), Delivery.ffmpegArgs(o.spec, {
      fps: sess.fps, input: sess.input, canvasW: sess.canvasW, canvasH: sess.canvasH, frame: o.frame,
      wavPath: sess.wav, outPath: o.partPath, duration: sess.duration, loudnorm: o.loudnorm,
    }), { stdio: ["pipe", "ignore", "pipe"] });
    proc.stderr.on("data", (d) => { o.stderr = (o.stderr + d).slice(-2000); });
    proc.stdin.on("error", () => { });
    o.proc = proc;
    o.done = new Promise((res) => proc.on("close", res));
  }
  sess.proc = sess.outputs[0].proc; // "started"
}
/** The same frames to every output still running. One that fails is marked and
 *  left behind; the render goes on for the rest, and fails only when none is left. */
async function writeDeliveryFrame(sess, body) {
  const live = sess.outputs.filter((o) => !o.failed);
  await Promise.all(live.map((o) => writeExportFrame(o, body).catch((e) => { o.failed = String(e.message || e); })));
  if (!sess.outputs.some((o) => !o.failed))
    throw new Error(sess.outputs.map((o) => `${path.basename(o.outPath)}: ${o.failed}`).join(" · "));
}
async function beginExport(fps, name, profileId, hasAudio, mode, extra = {}) {
  const m = mode === "annexb" ? "annexb" : "jpeg";
  const rate = Number(fps);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("export fps required (pass project.fps)");
  }
  const pixelFormat = extra.pixelFormat === "rgba" ? "rgba" : "jpeg";
  const width = Math.max(0, extra.width | 0);
  const height = Math.max(0, extra.height | 0);
  if (pixelFormat === "rgba" && (width < 2 || height < 2)) {
    throw new Error("export width/height required for rgba");
  }
  if (m === "jpeg" && (extra.delivery || extra.deliveries)) return beginDeliveryExport(rate, name, hasAudio, extra);
  if (m === "jpeg") {
    const rawProfile = resolveProfile(profileId);
    if (proresProjectEnd(rawProfile, { fps: rate, frames: extra.frames, pixelFormat }))
      proresFilterPlan(rawProfile.args, !!hasAudio);
  }
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const safe = exportName(extra.preview ? "preview_" + id : name || "export");
  const outDir = extra.preview ? PREVIEWS_DIR : EXPORTS_DIR;
  if (extra.preview) prunePreviews();
  // Same filesystem as the finished file so renameSync(partPath, out) cannot EXDEV.
  const dir = fs.mkdtempSync(path.join(outDir, "fablecut-"));
  if (extra.preview) registerPreviewWork(dir, []);

  if (m === "annexb") {
    const { outPath, partPath } = reserveExportPaths(outDir, safe, ".mp4");
    if (extra.preview) registerPreviewWork(dir, [partPath]);
    const sess = {
      mode: m, fps: rate, proc: null, dir,
      name: safe, hasAudio: !!hasAudio, preview: !!extra.preview,
      wav: null, partPath, outPath,
      stderr: "", done: null, lastTouch: Date.now(),
      err: () => sess.stderr.trim().split("\n").filter(Boolean).slice(-3)
        .map((l) => l.trim()).join(" · "),
    };
    sess.writeLock = Promise.resolve();
    exportSessions.set(id, sess);
    return { id, mode: m };
  }

  const profile = resolveProfile(profileId);
  const never = Delivery.forbiddenEncoder(profile.args);
  if (never) throw Object.assign(new Error(`profile "${profile.id}" encodes with ${never}, which MontClip never uses`), { status: 400 });
  // a raw H.264 profile on a computer with no H.264 encoder at all: say why, not "choose your own FFmpeg" for x264 alone
  const noH264 = X.argsUseH264(profile.args) && await noH264Error();
  if (noH264) throw noH264;
  // a raw profile that encodes with libx264 needs the user's local FFmpeg
  const binary = await exportBinary(X.argsUseX264(profile.args));
  const dry = await dryRunProfile(profile, { fps: rate, hasAudio, bin: binary });
  if (!dry.ok) throw new Error(`profile "${profile.id}" was rejected by ffmpeg: ${X.maskUserPath(dry.error)}`);
  // Reserve the output name now (not at first frame) so concurrent exports
  // cannot both see the same free path. The empty .part file is overwritten by ffmpeg (-y).
  const { outPath, partPath } = reserveExportPaths(outDir, safe, profile.extension);
  if (extra.preview) registerPreviewWork(dir, [partPath]);
  const sess = {
    mode: m, proc: null, fps: rate, profile, name: safe, hasAudio: !!hasAudio, preview: !!extra.preview, binary,
    pixelFormat, width, height, frames: extra.frames,
    dir, wav: null, partPath, outPath,
    stderr: "", done: null, lastTouch: Date.now(),
    err: () => sess.stderr.trim().split("\n").filter(Boolean).slice(-3)
      .map((l) => l.trim()).join(" · "),
  };
  sess.writeLock = Promise.resolve();
  exportSessions.set(id, sess);
  return { id, mode: m, profile: profile.id, label: profile.label, summary: profileSummary(profile) };
}
/* Encode into the paths reserved at /begin; rename .part → final on clean exit
   so an aborted render never leaves something that looks like a finished file. */
function startEncoder(sess) {
  if (sess.outputs) return startDeliveryEncoders(sess);
  const args = buildExportArgs(sess.profile, {
    fps: sess.fps, frames: sess.frames, wavPath: sess.wav, outPath: sess.partPath,
    pixelFormat: sess.pixelFormat, width: sess.width, height: sess.height,
  });
  const proc = spawn(sess.binary || FF.path("ffmpeg"), args, { stdio: ["pipe", "ignore", "pipe"] });
  proc.stderr.on("data", (d) => { sess.stderr = (sess.stderr + d).slice(-2000); });
  // EPIPE on end()/late writes is normal once ffmpeg has exited; writeExportFrame
  // attaches its own error listener while a backpressured write is in flight.
  proc.stdin.on("error", () => { });
  sess.proc = proc;
  sess.done = new Promise((res) => proc.on("close", res));
  return proc;
}
/** Write one frame (JPEG or Annex-B NAL) to ffmpeg stdin. If the pipe is full,
 *  wait for drain — but also reject if ffmpeg exits or the stdin errors, so the
 *  HTTP request cannot hang forever after a failed encode. */
function writeExportFrame(sess, body) {
  const proc = sess.proc;
  return new Promise((resolve, reject) => {
    if (!proc || proc.exitCode !== null || proc.killed)
      return reject(new Error("ffmpeg exited: " + sess.err()));

    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      proc.off("close", onClose);
      proc.stdin.off("error", onErr);
      proc.stdin.off("drain", onDrain);
      fn(arg);
    };
    const onClose = () => finish(reject, new Error("ffmpeg exited: " + (sess.err() || "closed")));
    const onErr = (e) => finish(reject, new Error(e?.message || "ffmpeg stdin error"));
    const onDrain = () => finish(resolve);

    proc.once("close", onClose);
    proc.stdin.once("error", onErr);
    let ok;
    try { ok = proc.stdin.write(body); }
    catch (e) { return finish(reject, e); }
    if (proc.exitCode !== null)
      return finish(reject, new Error("ffmpeg exited: " + sess.err()));
    if (ok) finish(resolve);
    else proc.stdin.once("drain", onDrain);
  });
}
/* One-pass mux for WebCodecs: H.264 elementary stream on stdin + optional WAV.
   Use input `-r` (not only `-framerate`): HW encoders stamp AUs with µs-rounded
   durations (e.g. 33333µs ≈ 1/30), which otherwise become avg_frame_rate
   1000000/33333. `-r` forces CFR PTS so the MP4 matches project.fps exactly. */
function startAnnexbEncoder(sess) {
  const fps = sess.fps;
  const args = [
    "-y", "-hide_banner",
    "-fflags", "+genpts",
    "-f", "h264", "-r", String(fps), "-i", "pipe:0",
  ];
  if (sess.wav) args.push("-i", sess.wav);
  args.push("-map", "0:v:0", "-c:v", "copy", "-bsf:v", COLOR_BSF, ...COLOR_TAGS);
  // do not use -shortest: with unset/generated PTS it drops the audio track
  if (sess.wav) args.push("-map", "1:a:0", "-c:a", "aac", "-b:a", "192k");
  args.push("-movflags", "+faststart+write_colr", sess.partPath);
  attachProc(sess, spawn(FF.path("ffmpeg"), args, { stdio: ["pipe", "ignore", "pipe"] }));
  return sess.proc;
}
/* Stops a session's ffmpeg and deletes its half-finished files and fablecut-XXXX folder (export-cleanup.js: what
   ffmpeg still holds open is deleted once it has exited, for up to 5 s). shutdown() waits for these. */
const pendingCleanups = new Set();
/** Base names of the files /api/export/end put in exports/ while this server runs: the only ones
 *  /api/export/delete-unsaved may delete (the close prompt's 删掉它们并关闭). */
const exportedThisRun = new Set();
function cleanupExport(id) {
  const s = exportSessions.get(id);
  if (!s) return;
  s.discarded = true;   // a queued frame/audio write must not start ffmpeg after this
  exportSessions.delete(id);
  const job = ExportCleanup.stopSessions([s], { timeoutMs: 5000, log: logCleanupLeft });
  pendingCleanups.add(job); job.finally(() => { pendingCleanups.delete(job); if (s.preview) prunePreviews(); });   // #325: forget the work removed
}
/** What the preview cleanup removed, and why (QQ, #325): DATA_DIR/logs/export-cleanup.log, local only, names only. */
function logPreviewRemoval(msg) {
  const line = `${new Date().toISOString()} previews/: ${X.maskUserPath(String(msg))}
`;
  try { fs.mkdirSync(path.join(DATA_DIR, "logs"), { recursive: true }); fs.appendFileSync(path.join(DATA_DIR, "logs", "export-cleanup.log"), line); } catch {}
}
/** Paths an export cleanup could not delete, kept in DATA_DIR/logs/export-cleanup.log (local only). */
function logCleanupLeft(left) {
  const line = left.map((p) => `${new Date().toISOString()} not removed: ${X.maskUserPath(p)}`).join("\n") + "\n";   // no user name (QQ)
  console.error(line.trim());
  try { fs.mkdirSync(path.join(DATA_DIR, "logs"), { recursive: true }); fs.appendFileSync(path.join(DATA_DIR, "logs", "export-cleanup.log"), line); } catch {}
}
const ownerCleanups = new Map();   // closed editor connection → {timer, task, tabId, conn}
function scheduleOwnerCleanup(conn, task, tabId) {
  if (!conn) return;
  const prev = ownerCleanups.get(conn); if (prev) clearTimeout(prev.timer);
  const record = { timer: null, task, tabId, conn };
  const check = () => {
    ownerCleanups.delete(conn);
    // the same Cindy tab reconnected inside the grace (same task + same tab id): its export stays
    const alive = task && (tabId
      ? [...sseClients].some((r) => r.montclipTask && r.montclipTask.session === task.session && r.montclipTabId === tabId)
      : editorsFor(task).length > 0);
    if (alive) return;
    // A closed event stream is not a gone page: a page that still pushed a frame inside the last grace keeps its export
    // (MontClip-Cindy#79: task switch / a dropped stream); it is asked again after another grace, so once the frames stop
    // the export is cleaned as before.
    let stillPushing = false;
    for (const [id, s] of [...exportSessions]) {
      if (!(s.ownerConn === conn || (task && s.ownerSession === task.session && s.ownerTabId === tabId))) continue;
      if (Date.now() - (s.lastFrameAt || 0) < EXPORT_OWNER_GRACE_MS) stillPushing = true;
      else cleanupExport(id);
    }
    if (stillPushing) arm();
  };
  const arm = () => {
    record.timer = setTimeout(check, EXPORT_OWNER_GRACE_MS);
    record.timer.unref?.();
    ownerCleanups.set(conn, record);
  };
  arm();
}
function sweepIdleExports() {
  const now = Date.now();
  for (const [id, s] of [...exportSessions]) {
    if (now - (s.lastTouch || 0) > EXPORT_IDLE_MS) cleanupExport(id);
  }
}
function startExportSweep() {
  if (exportSweepTimer) return;
  exportSweepTimer = setInterval(sweepIdleExports, EXPORT_SWEEP_MS);
}
function stopExportSweep() {
  if (!exportSweepTimer) return;
  clearInterval(exportSweepTimer);
  exportSweepTimer = null;
}

/* The files /api/export/end made since this server started, until the desktop app claims one (after its Save dialog
   saved it): only these may lose their copy in exports/ (QQ, 0a2c13b). */
const freshExports = new Set();
const Idempotency = require("./idempotency");
const idempotency = Idempotency.createIdempotencyLedger({ dataDir: DATA_DIR });
const sanitizeHttp = (v) => Idempotency.sanitizeReceipt(v, { dataDir: DATA_DIR });
const RuntimeApproval = require("./runtime-approval");
const approvalGate = RuntimeApproval.createApprovalGate({ dataDir: DATA_DIR });
const singleJobCallbacks = new Map();
const segmentedJobs = new Map();
const inFlightExports = new Map();
const inFlightPatches = new Map();

function viewSegmentedJob(sj) {
  if (!sj) return null;
  return sanitizeHttp({
    id: sj.id, project: sj.project, session: sj.session, kind: "export", status: sj.status, via: sj.via,
    range: null, preview: false, profile: sj.profile, preset: sj.preset, time: null, progress: sj.progress,
    src: sj.src, result: sj.result, error: sj.error, code: sj.code, created: sj.created, updated: sj.updated, memUnknown: null,
  });
}

/* Agent-requested exports: handed to an open editor tab over SSE, or to a
   headless browser the server starts (export-jobs.js). */
const exportJobs = createExportJobs({
  allowHeadless: !DESKTOP,
  // #247: the sentence names the program she opened — Cindy (the plugin), MontClip (the Windows app), else "this program"
  host: EMBED ? "cindy" : DESKTOP ? "montclip" : "",
  // embedded: a one-time ticket the page trades for the session cookie — the token itself stays off the command line
  url: (id) => `${DESKTOP ? serverOrigin() : `http://localhost:${boundPort}`}/?exportJob=${encodeURIComponent(id)}${embed ? "&token=" + embed.launchTicket() : ""}`,
  broadcast,
  editors: (task) => editorsFor(task).length,
  // a task's job is claimed only by an editor connection bound to that task (the connection id came over its own
  // stream); a headless page has its one-time launch ticket instead
  claimAllowed: (j, body) => !j.session || j.via === "headless" ||
    editorsFor(j).some((res) => typeof body.conn === "string" && sameSecret(body.conn, res.montclipConn)),
  activeProject: () => projects.peekActive(),
  editorConnected: (id) => [...sseClients].some((res) => res.montclipTabId === id),
  // a job that failed or was cancelled stops its encode now: ffmpeg and the half-finished file did wait for the
  // 10-minute idle sweep, while a retry was already writing the next file (P11, europa 2026-11-05)
  onEnd: (j) => { for (const [id, s] of [...exportSessions]) if (s.job === j.id) cleanupExport(id); },
  onSettled: (j) => { const cb = singleJobCallbacks.get(j.id); singleJobCallbacks.delete(j.id); if (cb) cb(j); },
  // an export is done when its file is in exports/ under its own name (the .part is renamed only after ffmpeg exits)
  finished: (src) => {
    let name = "";
    const sample = String(src).startsWith("/previews/");
    try { name = decodeURIComponent(String(src).split("?")[0].replace(/^\/(?:exports|previews)\//, "")); } catch { return false; }
    if (!name || name !== path.basename(name) || /\.part\.[^.]+$/i.test(name)) return false;
    try { return fs.statSync(path.join(sample ? PREVIEWS_DIR : EXPORTS_DIR, name)).isFile(); } catch { return false; }
  },
});

/* #321: checking a stretch of the timeline with the video bridge (review-service.js; the records are in reviews/, apart from
   project.json). Built when first used. */
let reviewSvc = null, reviewStoreInst = null;
function reviewStore() { return reviewStoreInst || (reviewStoreInst = require("./review-store").createReviewStore({ dir: REVIEWS_DIR })); }
const liveProject = () => { try { return JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^﻿/, "")); } catch { return {}; } };
function reviews() {
  if (reviewSvc) return reviewSvc;
  /* prores422 is the one profile every build can encode: the x264 ones ("draft") need the user's own FFmpeg. The sample is heavy but
     short and is deleted as soon as it was sent or cancelled; what leaves is the compact copy video-bridge.js makes of it. */
  const sampleProfile = () => "prores422";
  reviewSvc = require("./review-service").createReviewService({
    store: reviewStore(), bridge: require("./video-bridge"), readProject: liveProject, activeProject: () => projects.peekActive(),
    /* the same checks as /api/export/request: an end past the timeline, or a sample over the preview limit, is refused with its reason */
    requestSample: ({ project, range, where, revision }) => {
      const bad = checkExportSpan({ project: liveProject(), range, preview: true, maxPreviewSec: PREVIEW_MAX_SEC });
      if (bad) throw Object.assign(new Error(bad.error), { status: 400, code: bad.errorCode });
      return exportJobs.request({ project, range, preview: true, profile: sampleProfile(), where, revision });
    },
    getJob: (id) => exportJobs.get(id), cancelJob: (id) => exportJobs.cancel(id),
    sampleFile: (src) => { const n = path.basename(decodeURIComponent(String(src).split("?")[0])); const f = path.join(PREVIEWS_DIR, n); try { return fs.statSync(f).isFile() ? f : null; } catch { return null; } },
    ffmpeg: () => FF.path("ffmpeg"), ffprobe: () => FF.path("ffprobe"),
    /* the streamer's switch and the sender are the desktop main process's: it holds the key and makes the one HTTPS call */
    sendSwitch: () => reviewSendSwitch, sender: process.parentPort ? reviewSender : null, cancelSend: (id) => { try { process.parentPort?.postMessage({ type: "review-cancel", reviewId: id }); } catch { } },
    onChange: (r) => { try { broadcast("review", JSON.stringify({ id: r.id, state: r.state })); } catch { } },
  });
  return reviewSvc;
}
/* #321 (ADR #341): the request is sent by the desktop main process, which holds the key; this server only hands it the body, after the
   ledger counted it. One message out, one answer back, matched by a one-off id. The main process decides whether it may go (the
   streamer's click let that prepared check go, or the owner's dev-side switch is on), and it sends only a body it would build itself; this
   server cannot make it send anything else. */
let reviewSendSwitch = false;   // off until the main process says the streamer switched it on
const reviewPending = new Map();
function reviewSender(body, { reviewId, kind, agent }) {
  return new Promise((resolve) => {
    const reqId = crypto.randomBytes(12).toString("hex");
    reviewPending.set(reqId, resolve);
    try { process.parentPort.postMessage({ type: "review-send", reqId, reviewId, kind, agent: !!agent, body: new Uint8Array(body) }); }
    catch { reviewPending.delete(reqId); resolve({ ok: false, reason: "FAILED" }); }
  });
}
process.parentPort?.on("message", ({ data }) => {
  if (data?.type === "review-switch") reviewSendSwitch = data.on === true;
  else if (data?.type === "review-sent" && reviewPending.has(data.reqId)) { const r = reviewPending.get(data.reqId); reviewPending.delete(data.reqId); r(data.result && typeof data.result === "object" ? data.result : { ok: false, reason: "FAILED" }); }
});
/* Who sends? Only the main process, after the streamer's click: it alone knows this secret (given at start through the environment, like the page's). */
const REVIEW_MAIN_SECRET = /^[a-f0-9]{64}$/.test(process.env.MONTCLIP_REVIEW_MAIN_SECRET || "") ? process.env.MONTCLIP_REVIEW_MAIN_SECRET : null;
delete process.env.MONTCLIP_REVIEW_MAIN_SECRET;
const isMainReq = (req) => { const h = req.headers["x-montclip-main"]; return !!REVIEW_MAIN_SECRET && typeof h === "string" && h.length === REVIEW_MAIN_SECRET.length && sameSecret(h, REVIEW_MAIN_SECRET); };
/* Who is the editor page? Not whoever writes Origin / Sec-Fetch-Site (a local process can put any header on a request), and not whoever shows a cookie the server
   handed out (a script that makes one more request would get it too: QQ, #328). The page is the Electron window: the desktop main process mints a secret at every
   start, gives it to this server only through its environment, and adds it as X-MontClip-Page to the editor window's own requests to /api/review/. It is never
   sent over HTTP to anyone. A server started any other way (no secret) has no page: every caller is an agent, so no send token is ever shown and nothing is sent
   from there by a click; an agent's own send:true still goes, with every other check. The review's other doors (the destination checked at prepare and
   again at the moment of sending, the local record, the size limits) do not depend on this one. */
const REVIEW_PAGE_SECRET = /^[a-f0-9]{64}$/.test(process.env.MONTCLIP_REVIEW_PAGE_SECRET || "") ? process.env.MONTCLIP_REVIEW_PAGE_SECRET : null;
delete process.env.MONTCLIP_REVIEW_PAGE_SECRET;   // nothing this server starts inherits it
const isPageReq = (req) => { const h = req.headers["x-montclip-page"]; return !!REVIEW_PAGE_SECRET && typeof h === "string" && h.length === REVIEW_PAGE_SECRET.length && sameSecret(h, REVIEW_PAGE_SECRET) && !(embed && embed.worker(req)); };
/* #369 (QQ review 5928897982 and its follow-up): who is an agent is said positively, never worked out from a missing page secret. An agent
   is the MCP client (mcp-server.js, run on its own or inside the Cindy plugin's worker): it alone can read the key this server wrote into
   the data folder when it started (mcp-key.js) and sends it as X-MontClip-Mcp. Everything else — the editor page, a worker, an iframe,
   a page script, another program that does not have the key — is treated like the page: send:true needs the streamer's click. */
const isAgentReq = (req) => McpKey.matches(req, MCP_KEY);
const isLoopback = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket && req.socket.remoteAddress);
const findUiChannelClient = (req) => {
  if (isAgentReq(req) || (embed && embed.worker(req))) return null;
  const h = req.headers["x-montclip-ui-channel"];
  if (typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h)) return null;
  for (const c of sseClients) if (typeof c.montclipUiToken === "string" && sameSecret(h, c.montclipUiToken)) return c;
  return null;
};
const hasUnsavedEditorDraft = (pid) => !!pid && [...sseClients].some((c) => c.montclipDraft && c.montclipDraft.project === pid);
const getSettledDraftSeq = (client, pid) => {
  if (!client || !pid || !client.montclipDraftSettled) return -1;
  const v = client.montclipDraftSettled.get(pid);
  return Number.isSafeInteger(v) ? v : -1;
};
const noteSettledDraftSeq = (client, pid, seq) => {
  if (!client || !pid || !Number.isSafeInteger(seq) || seq < 0) return;
  if (!client.montclipDraftSettled) client.montclipDraftSettled = new Map();
  if (seq > getSettledDraftSeq(client, pid)) client.montclipDraftSettled.set(pid, seq);
};
const isVerifiedUiChannel = (req) => {
  if (isAgentReq(req) || (embed && embed.worker(req))) return false;
  if (isPageReq(req) || isMainReq(req)) return true;
  return !!findUiChannelClient(req);
};
const approvalChannelOf = (req) => (isVerifiedUiChannel(req) ? "ui" : "non_ui");

/* Static file with HTTP Range support (required for <video> seeking) */
/* #366 (QQ 6930008236 ③): the editor page's own policy, the desktop window's (desktop/main.js) plus only what the browser
   editor fetches after the streamer agrees to it: Google Fonts (stylesheet fetched, then a blob: stylesheet; fonts.gstatic.com
   font files) and MediaPipe (cdn.jsdelivr.net, checked and run from blob: URLs, WebAssembly). No inline script, no eval, no
   other site; workers only from the app's own files (app/ruler-worker.js, app/jpeg-worker.js — #369 took the last blob: worker
   out; MediaPipe runs on the page, not in a worker). An HTML fragment that ends up in the page (a project value written into innerHTML) cannot run anything. */
const PAGE_CSP = "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' blob:; img-src 'self' blob: data:; " +
  "media-src 'self' blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' blob: https://fonts.googleapis.com https://fonts.gstatic.com https://cdn.jsdelivr.net; " +
  "worker-src 'self'; object-src 'none'; frame-src 'self'; base-uri 'none'; form-action 'none'";
/* #366 ④: what a data folder (media/, library/, exports/, previews/, proxies) hands out keeps its own type only when it is
   footage, a picture or a font; anything else (a script, a page, a style sheet, JSON, an unknown name) goes out as bytes
   the browser will not run or render. */
const DATA_TYPES = new Set([".mp4", ".webm", ".mov", ".mkv", ".m4v", ".flv", ".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".ttf", ".otf", ".woff", ".woff2"]);
function responseClosed(res) {
  return !res || Boolean(res.destroyed || res.closed || res.writableEnded || res.writableFinished || res.socket?.destroyed);
}
function pipeFileStream(rs, res, onDone) {
  let notified = false;
  const notify = () => {
    if (notified) return;
    notified = true;
    if (onDone) onDone();
  };
  const closeStream = () => {
    if (!rs.destroyed) rs.destroy();
    if (rs.closed) notify();
    else rs.once("close", notify);
  };
  rs.on("error", () => {});
  if (responseClosed(res)) { closeStream(); return; }
  try {
    stream.pipeline(rs, res, closeStream);
  } catch {
    closeStream();
    if (!responseClosed(res)) { try { res.destroy(); } catch {} }
  }
}
function serveFile(req, res, filePath, opts = {}) {
  if (responseClosed(res)) return;
  fs.stat(filePath, (err, st) => {
    if (responseClosed(res) || res.headersSent) return;
    if (err || !st.isFile()) { res.writeHead(404); res.end("Not found"); return; }
    const ext = path.extname(filePath).toLowerCase();
    const type = opts.data && !DATA_TYPES.has(ext) ? "application/octet-stream" : (MIME[ext] || "application/octet-stream");
    const extra = opts.data ? { "X-Content-Type-Options": "nosniff" } : {};
    if (!opts.data && ext === ".html") { extra["Content-Security-Policy"] = PAGE_CSP; extra["X-Content-Type-Options"] = "nosniff"; }
    if (ext === ".svg") {
      extra["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
      extra["X-Content-Type-Options"] = "nosniff";
    }
    const range = req.method === "GET" && req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      let start = -1, end = -1;
      if (m && st.size > 0 && (m[1] || m[2])) {
        // Keep the decimal bounds exact until they have been clipped to the file.
        const size = BigInt(st.size);
        const last = size - 1n;
        if (!m[1]) {
          const suffix = BigInt(m[2]);
          if (suffix > 0n) {
            start = suffix >= size ? 0 : Number(size - suffix);
            end = Number(last);
          }
        } else {
          const rawStart = BigInt(m[1]);
          const rawEnd = m[2] ? BigInt(m[2]) : last;
          if (rawStart < size && rawStart <= rawEnd) {
            start = Number(rawStart);
            end = Number(rawEnd < last ? rawEnd : last);
          }
        }
      }
      if (start < 0 || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${st.size}`, ...extra });
        res.end();
        return;
      }
      if (responseClosed(res)) return;
      res.writeHead(206, {
        "Content-Type": type, "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${st.size}`,
        "Content-Length": end - start + 1, ...extra,
      });
      pipeFileStream(fs.createReadStream(filePath, { start, end }), res);
    } else {
      if (responseClosed(res)) return;
      res.writeHead(200, {
        "Content-Type": type, "Content-Length": st.size,
        "Accept-Ranges": "bytes", "Cache-Control": "no-cache", ...extra,
      });
      if (req.method === "HEAD") { res.end(); return; }
      pipeFileStream(fs.createReadStream(filePath), res);
    }
  });
}

/* ── Server ── */
/* Every request's handler runs here: whatever it throws is answered (500, JSON) and logged, never left as an
   unhandled rejection that ends the process (P8: a missing speech manifest took the Cindy plugin's engine down). */
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    console.error("[montclip] request failed: " + req.method + " " + String(req.url).split("?")[0] + ": " + ((e && e.stack) || e));
    if (!res.headersSent) { try { sendJSON(res, 500, { code: "INTERNAL", error: String((e && e.message) || e) }); } catch { } }
    else { try { res.end(); } catch { } }
  });
});
const { nonCanonicalApi } = require("./api-path");
async function handleRequest(req, res) {
  if (embed) {
    res.setHeader("Referrer-Policy", "no-referrer");  // embedded pages never pass their address on
    if (embed.bootstrap(req, res)) return;
  }
  if (!requestAllowed(req)) {
    sendJSON(res, 403, { error: "forbidden: request must come from this machine (bad Host or Origin header)" });
    return;
  }
  /* an /api/ route is named by one plain spelling only (QQ, #326 review 5927365621): a percent-encoded (/api/%72eview/…), upper-case
     (/API/Review/…), doubled-slash (//api/…, /api//review/…), backslash or dot-segment (/api/x/../review/…) spelling could reach — or be
     mistaken for — a route by whoever reads the raw path differently from this server. Any request that could mean an /api/ route must
     already be in that spelling; nothing is guessed. None of the API's paths needs encoding. */
  if (nonCanonicalApi(req.url)) { sendJSON(res, 400, { code: "NONCANONICAL_PATH", error: "API paths must be plain: lower case, no encoding, no // or dot segments" }); return; }
  const url = new URL(req.url, "http://localhost");
  const p = decodeURIComponent(url.pathname);
  req.bodyLimit = bodyLimit(req, p);
  if (Number(req.headers["content-length"]) > req.bodyLimit) {
    req.tooLarge = true;                         // known too large before reading: refused, what arrives is dropped
    sendJSON(res, 413, {}); return;
  }
  // never serve dotfiles/dot-directories (.git, .gitignore, …)
  if (p.split(/[\\/]/).some((seg) => seg.startsWith("."))) { res.writeHead(403); res.end(); return; }
  // nor a ":" anywhere in the decoded path: NTFS reads "server::$INDEX_ALLOCATION" as the folder server and "x::$DATA" as
  // x, so a name check after it would be fooled (QQ on #323). No route takes one; a file name never needs one.
  if (p.includes(":")) { res.writeHead(403); res.end(); return; }

  /* API: project */
  if (p === "/api/project" && req.method === "GET") {
    // strip UTF-8 BOM some editors/PowerShell prepend, which breaks JSON.parse
    try {
      const doc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(new RegExp("^\\uFEFF"), ""));
      // which project this is, once there are several: the editor resets undo when it changes
      const id = projects.peekActive();
      res.setHeader("X-FableCut-Projects", "1");
      if (id) res.setHeader("X-FableCut-Project", id);
      sendJSON(res, 200, doc);
    }
    catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }

  /* API: projects — the dashboard. GET lists them (?archived=only|all) with the
     project templates; POST {action, …} creates, opens, duplicates, renames,
     archives, deletes, imports, and saves / deletes templates (projects.js).
     GET / PUT /api/projects/thumb?id= is a project's JPEG thumbnail. */
  if (p === "/api/projects" && req.method === "GET") {
    try {
      const archived = ["only", "all"].includes(url.searchParams.get("archived")) ? url.searchParams.get("archived") : "exclude";
      sendJSON(res, 200, projects.act({ action: "list", archived }));
    } catch (e) { sendJSON(res, 500, { error: e.message }); }
    return;
  }
  if (p === "/api/projects" && req.method === "POST") {
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON {action, …}" }); return; }
    try {
      // a backup file (a project with its versions) imports through history.js
      const out = a.action === "import" && a.project?.fablecut === "backup" ? history.importBackup(a.project, a) : projects.act(a);
      if (a.action === "delete" && out.deleted) try { undoStacks.remove(String(out.id || a.id)); } catch { }   // its undo history goes too
      broadcast("projects", JSON.stringify({ action: a.action, id: out.id || a.id || null, active: projects.activeId() }));
      // opening, or renaming the open project, rewrites ./project.json: reload the tabs now, watcher or not
      if (out.from || ((a.action === "update" || a.action === "rename") && out.project?.active)) onFsChange();
      sendJSON(res, 200, out);
    } catch (e) { sendJSON(res, /^no (project|saved template)/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  /* API: commands for the open editor tab — undo, redo, seek, state. The undo stack lives in the
     tab (one stack for the streamer and the agent), so an agent outside the tab asks the tab:
     POST {cmd, t?} is sent to the tabs as SSE `ui-command`; the first tab to answer on
     /api/ui/command/result wins, and its answer is this request's answer. No tab within 4 s → 409. */
  /* API (embedded in Cindy): bind an editor connection to its task (MontClip-Cindy#18, QQ option ①).
     POST /api/embed/ticket {project, session} — the worker only (X-MontClip-Session) — registers a one-time ticket
     (256 bits, 60 s) and returns {ticket, expiresInMs}; the parent page puts it once in the frame's first URL (?ticket=).
     POST /api/embed/claim {ticket, conn} — the page — trades it for its own event stream: that connection is bound to
     the task until it closes. A reused, expired or unknown ticket (another engine's) is 403 and binds nothing; so is a
     connection that is not open here or is already bound. The answer carries the task's BroadcastChannel suffix,
     {bound, channel} (embed.js channelFor, MontClip#215 E3).
     POST /api/embed/channel {ticket} — the side panel — trades a task ticket for that suffix alone, {channel}: no
     connection is bound and no UI command reaches it. Refused like a claim. */
  if (embed && p === "/api/embed/ticket" && req.method === "POST") {
    if (!embed.worker(req)) { sendJSON(res, 403, { error: "forbidden: only the plugin worker registers task tickets" }); return; }
    try { sendJSON(res, 200, embed.taskTicket(JSON.parse((await readBody(req)).toString("utf8") || "{}"))); }
    catch (e) { sendJSON(res, 400, { error: e.code === 400 ? e.message : "body must be JSON {project, session}" }); }
    return;
  }
  if (embed && p === "/api/embed/claim" && req.method === "POST") {
    let a = {};
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { }
    const task = embed.redeemTask(a.ticket);   // used up, whatever happens next
    const conn = task && [...sseClients].find((r) => typeof a.conn === "string" && sameSecret(a.conn, r.montclipConn));
    if (!task || !conn || conn.montclipTask) { sendJSON(res, 403, { error: "forbidden: wrong, used or expired task ticket", code: "TASK_TICKET_REFUSED" }); return; }
    conn.montclipTask = task;
    // an export that began before this claim finished: bind it to the same task and tab now
    for (const s of exportSessions.values())
      if (s.ownerConn === conn.montclipConn && !s.ownerSession) { s.ownerSession = task.session; s.ownerTabId = conn.montclipTabId; }
    sendJSON(res, 200, { bound: true, channel: embed.channelFor(task) });
    return;
  }
  if (embed && p === "/api/embed/channel" && req.method === "POST") {
    let a = {};
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { }
    const channel = embed.redeemChannel(a.ticket);   // used up, whatever happens next
    if (!channel) { sendJSON(res, 403, { error: "forbidden: wrong, used or expired task ticket", code: "TASK_TICKET_REFUSED" }); return; }
    sendJSON(res, 200, { channel });
    return;
  }
  if (p === "/api/ui/command" && req.method === "POST") {
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON {cmd, t?}" }); return; }
    if (!["undo", "redo", "seek", "state"].includes(a.cmd)) { sendJSON(res, 400, { error: "cmd must be undo, redo, seek or state" }); return; }
    if (a.cmd === "seek" && !(Number.isFinite(+a.t) && +a.t >= 0)) { sendJSON(res, 400, { error: "seek needs t (seconds, ≥ 0)" }); return; }
    /* Embedded (E5b, MontClip-Cindy#18): only the worker asks, and a command for a task goes only to the editor
       connections bound to it; none bound (or bound to another project) → 409 at once. The answer is taken by the
       one-time command id alone, never by a session or project the page says it has. */
    let task = null;
    if (embed) {
      if (!embed.worker(req)) { sendJSON(res, 403, { error: "forbidden: only the plugin worker sends editor commands" }); return; }
      if (a.session != null) {
        if (!TASK_ID_RE.test(String(a.session)) || (a.project != null && !TASK_ID_RE.test(String(a.project)))) {
          sendJSON(res, 400, { error: "session and project must be task ids (letters, digits, _ and -, at most 128)" }); return;
        }
        task = { session: String(a.session), project: a.project == null ? null : String(a.project) };
        if (!editorsFor(task).length) { sendJSON(res, 409, { error: "no editor of this task is open to run it", code: "NO_EDITOR" }); return; }
      }
    }
    const id = crypto.randomUUID();
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => { uiCommands.delete(id); resolve(null); }, 4000);
      uiCommands.set(id, (r) => { clearTimeout(timer); uiCommands.delete(id); resolve(r); });
      broadcast("ui-command", JSON.stringify({ id, cmd: a.cmd, ...(a.cmd === "seek" ? { t: +a.t } : {}) }), task);
    });
    if (!answer) sendJSON(res, 409, { error: "no editor tab is open to run it", code: "NO_EDITOR" });
    else sendJSON(res, 200, answer);
    return;
  }
  /* API: the open project's undo history, kept so a reloaded editor tab gets it back (undo-stacks.js).
     GET ?project= → the stack or null · PUT ?project= {sequence, revision, current, media, undo, redo, time}
     · POST /api/ui/undo-stack/time?project= {t} (a page going away: the playhead only). `project` is the
     X-FableCut-Project id, "default" before projects are used. */
  if (p === "/api/ui/undo-stack" || p === "/api/ui/undo-stack/time") {
    const id = url.searchParams.get("project") || "default";
    try {
      if (p === "/api/ui/undo-stack" && req.method === "GET") { sendJSON(res, 200, { stack: undoStacks.get(id) }); return; }
      if (p === "/api/ui/undo-stack" && req.method === "PUT") {
        const body = JSON.parse((await readBody(req)).toString("utf8") || "null");
        sendJSON(res, 200, undoStacks.put(id, body)); return;
      }
      if (p === "/api/ui/undo-stack/time" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        sendJSON(res, 200, { saved: undoStacks.setTime(id, +body.t) }); return;
      }
      sendJSON(res, 405, { error: "GET or PUT /api/ui/undo-stack, POST /api/ui/undo-stack/time" });
    } catch (e) { sendJSON(res, e.status || 400, { error: e.message }); }
    return;
  }
  if (p === "/api/ui/command/result" && req.method === "POST") {
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON {id, …}" }); return; }
    const done = uiCommands.get(a.id);
    if (done) done(a);
    sendJSON(res, done ? 200 : 409, { taken: !!done });
    return;
  }
  /* API: versions (history.js) — GET ?project= lists them (default: the open project);
     POST {action, project?, version?, …} saves, restores, compares, renames / marks
     final, deletes; GET /api/versions/file?project=&version= is one version's document.
     GET /api/projects/backup?id= is a project with all its versions, as one file. */
  if (p === "/api/versions" && req.method === "GET") {
    try { sendJSON(res, 200, history.list(url.searchParams.get("project") || null)); }
    catch (e) { sendJSON(res, /^no project/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  if (p === "/api/editor-draft" && req.method === "POST") {
    const client = findUiChannelClient(req);
    if (!client) { sendJSON(res, 403, { error: "editor ui channel required" }); return; }
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON" }); return; }
    if (!a || typeof a !== "object" || Array.isArray(a)) { sendJSON(res, 400, { error: "body must be a JSON object" }); return; }
    if (!Number.isSafeInteger(a.draftSeq) || a.draftSeq < 0) {
      sendJSON(res, 400, { error: "draftSeq must be a non-negative integer" });
      return;
    }
    const dirty = !!a.dirty;
    const draftSeq = a.draftSeq;
    let project = null;
    if (a.project !== undefined && a.project !== null) {
      if (typeof a.project !== "string" || !a.project.trim() || a.project === "?") {
        sendJSON(res, 400, { error: "project must be a valid project id" });
        return;
      }
      try { projects.mustExist(a.project); }
      catch (e) { sendJSON(res, /^no project/.test(e.message) ? 404 : 400, { error: e.message }); return; }
      project = a.project;
    } else if (dirty) {
      project = projects.peekActive();
      if (!project) { sendJSON(res, 404, { error: "no active project" }); return; }
      try { projects.mustExist(project); }
      catch (e) { sendJSON(res, /^no project/.test(e.message) ? 404 : 400, { error: e.message }); return; }
    }
    if (dirty) {
      const settledSeq = getSettledDraftSeq(client, project);
      const prevSeq = client.montclipDraft && client.montclipDraft.project === project && Number.isSafeInteger(client.montclipDraft.draftSeq)
        ? client.montclipDraft.draftSeq : -1;
      if (draftSeq > settledSeq && draftSeq >= prevSeq) {
        client.montclipDraft = {
          project,
          baseRevision: Number.isSafeInteger(a.baseRevision) && a.baseRevision >= 0 ? a.baseRevision : null,
          draftSeq,
          at: Date.now(),
        };
      }
    } else {
      const targetProj = project || (client.montclipDraft && client.montclipDraft.project) || projects.peekActive();
      if (targetProj) noteSettledDraftSeq(client, targetProj, draftSeq);
      if (client.montclipDraft) {
        const sameProject = !project || client.montclipDraft.project === project;
        const curSeq = Number.isSafeInteger(client.montclipDraft.draftSeq) ? client.montclipDraft.draftSeq : 0;
        if (sameProject && draftSeq >= curSeq) client.montclipDraft = null;
      }
    }
    sendJSON(res, 200, { ok: true, dirty: !!client.montclipDraft });
    return;
  }
  if (p === "/api/versions/conflict" && req.method === "POST") {
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON" }); return; }
    try {
      const out = history.saveConflict(a.project || null, {
        localDoc: a.localDoc, externalDoc: a.externalDoc,
        localName: a.localName, externalName: a.externalName,
      });
      broadcast("versions", JSON.stringify({ project: out.project, action: "save" }));
      sendJSON(res, 200, out);
    } catch (e) {
      const st = e && e.status ? e.status : (/^no project/.test(e && e.message || "") ? 404 : 400);
      sendJSON(res, st, { error: e && e.message ? e.message : String(e) });
    }
    return;
  }
  if (embed && p === "/api/mobile-cut" && req.method === "POST") {
    if (!embed.worker(req)) { sendJSON(res, 403, { error: "worker required" }); return; }
    let a, out;
    try { a = JSON.parse((await readBody(req)).toString("utf8")); }
    catch { sendJSON(res, 400, { error: "body must be JSON" }); return; }
    try { out = history.mobileCut(a); }
    catch (e) {
      const code = e.status ? e.code : "MOBILE_SAVE_FAILED";
      const extra = e.userMessage ? { message: e.userMessage, userMessage: e.userMessage, ...(e.messages ? { messages: e.messages } : {}) } : {};
      sendJSON(res, e.status || 500, { error: code, code, ...extra });
      return;
    }
    broadcast("versions", JSON.stringify({ project: out.project, action: "save" }));
    onFsChange();
    sendJSON(res, 200, out);
    return;
  }
  if (p === "/api/versions" && req.method === "POST") {
    let a;
    try { a = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { error: "body must be JSON {action, …}" }); return; }
    try {
      const out = history.act(a);
      if (a.action && a.action !== "list" && a.action !== "diff") broadcast("versions", JSON.stringify({ project: out.project, action: a.action }));
      const isOpen = out.project === projects.peekActive();
      if (a.action === "restore" && isOpen) onFsChange();   // the tabs load the restored document
      sendJSON(res, 200, a.action === "restore" ? { ...out, open: isOpen } : out);
    } catch (e) { sendJSON(res, /^no (project|version)/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  if (p === "/api/versions/file" && req.method === "GET") {
    try {
      const doc = history.get(url.searchParams.get("project") || null, url.searchParams.get("version"));
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${safeName(doc.name || "project")}-v${String(url.searchParams.get("version")).replace(/\D/g, "")}.json"` });
      res.end(JSON.stringify(doc, null, 2));
    } catch (e) { sendJSON(res, /^no (project|version)/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  if (p === "/api/scenes" && req.method === "GET") {
    /* The open project as one montclip.scenes package (#395): every sequence with its cut points in
       integer ticks (120000/s), media with size + SHA-256, project-level state. Read-only. */
    try {
      const doc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
      res.setHeader("Cache-Control", "no-store");
      sendJSON(res, 200, Scenes.exportScenes(doc));
    } catch (e) { sendJSON(res, 500, { ok: false, code: "SCENES_EXPORT_FAILED", error: String(e && e.message || e) }); }
    return;
  }
  if (p === "/api/scenes" && req.method === "POST") {
    /* Import a montclip.scenes package as the open project: the whole document is replaced in one save,
       a version is kept first, and baseRevision (header `x-montclip-base-revision` or the body) guards
       against overwriting an edit made meanwhile. Unknown extensions survive; __proto__ is refused. */
    const readCurrent = () => JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
    let pkg;
    try { pkg = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { ok: false, code: "INVALID_REQUEST", error: "body must be a montclip.scenes JSON object" }); return; }
    try {
      if (!pkg || typeof pkg !== "object" || Array.isArray(pkg))
        throw Object.assign(new Error("body must be a montclip.scenes JSON object"), { code: "INVALID_SCENES" });
      const current = readCurrent();
      const rawBase = req.headers["x-montclip-base-revision"] !== undefined ? req.headers["x-montclip-base-revision"]
        : url.searchParams.has("baseRevision") ? url.searchParams.get("baseRevision")
        : Object.hasOwn(pkg, "baseRevision") ? pkg.baseRevision : undefined;
      let baseRevision = null;
      if (rawBase !== undefined && rawBase !== null) {
        const parsed = typeof rawBase === "string" && /^\d+$/.test(rawBase.trim()) ? Number(rawBase.trim()) : rawBase;
        if (!Number.isSafeInteger(parsed) || parsed < 0) { sendJSON(res, 400, { ok: false, code: "INVALID_BASE_REVISION", error: "baseRevision must be a non-negative integer" }); return; }
        baseRevision = parsed;
      }
      const open = projects.peekActive();
      const imported = Scenes.importScenes(pkg);
      const nextDoc = imported.document;
      nextDoc.revision = (current.revision ?? 0) + 1;
      const guardRev = baseRevision === null ? (current.revision ?? 0) : baseRevision;
      require("./project-save").saveProject(PROJECT_FILE, nextDoc, {
        guard() {
          const latest = readCurrent();
          if (projects.peekActive() !== open) throw Object.assign(new Error("CONFLICT: active project changed before save"), { code: "PROJECT_CHANGED" });
          if ((latest.revision ?? 0) !== guardRev) throw Object.assign(new Error("CONFLICT: project revision changed before save"), { code: "CONFLICT" });
          history.beforeAgent("Before importing a montclip.scenes package");
        },
      });
      broadcast("change");
      sendJSON(res, 200, { ok: true, revision: nextDoc.revision, activeSequenceId: nextDoc.sequence || "main",
        addedMain: imported.addedMain, sequences: imported.sequences });
    } catch (err) {
      const code = err && err.code;
      if (code === "CONFLICT" || code === "PROJECT_CHANGED" || /^CONFLICT:/.test(String(err && err.message || ""))) {
        const latestRev = (() => { try { return readCurrent().revision ?? 0; } catch { return 0; } })();
        sendJSON(res, 409, { ok: false, code: code === "PROJECT_CHANGED" ? "PROJECT_CHANGED" : "CONFLICT",
          error: "the project changed since this import was prepared", currentRevision: latestRev });
        return;
      }
      sendJSON(res, 400, { ok: false, code: code === "PROTOTYPE_KEY" ? "PROTOTYPE_KEY" : "INVALID_SCENES",
        error: String(err && err.message || err) });
    }
    return;
  }
  if (p === "/api/projects/backup" && req.method === "GET") {
    try {
      const b = history.backup(url.searchParams.get("id") || null);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename="${safeName(b.name || "project")}.fablecut-backup.json"` });
      res.end(JSON.stringify(b));
    } catch (e) { sendJSON(res, /^no project/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  if (p === "/api/projects/thumb" && (req.method === "GET" || req.method === "PUT")) {
    const id = url.searchParams.get("id") || "";
    if (req.method === "GET") {
      if (responseClosed(res)) return;
      const file = projects.thumbPath(id);
      if (!file) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      pipeFileStream(fs.createReadStream(file), res);
      return;
    }
    try { sendJSON(res, 200, projects.setThumb(id, await readBody(req))); }
    catch (e) { sendJSON(res, /^no project/.test(e.message) ? 404 : 400, { error: e.message }); }
    return;
  }
  /* Runtime execution approval gate (#393): single-turn, exact-targetDigest, single-use, in-memory only.
     NON-SECURITY-BOUNDARY DISCLOSURE: Local HTTP API has no OS-process authentication; a malicious local process
     under the same OS user account can call local HTTP endpoints directly. This gate prevents accidental edits and
     unconfirmed AI force-edits and writes a zero-privacy audit log (analysis/approval-audit.jsonl, ui vs non_ui),
     not a security sandbox boundary against malicious same-user local processes. */
  if (p === "/api/approval" && req.method === "POST") {
    if (!isLoopback(req)) {
      sendJSON(res, 403, { ok: false, code: "FORBIDDEN", error: "loopback only" });
      return;
    }
    let body = null;
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch {
      approvalGate.audit("reject", "invalid_request", null, approvalChannelOf(req));
      sendJSON(res, 400, { ok: false, code: "INVALID_APPROVAL_REQUEST", error: "Approval body must be valid JSON" });
      return;
    }
    if (isAgentReq(req)) {
      const rawTd = body && typeof body === "object" ? (body.targetDigest ?? body.fingerprint ?? null) : null;
      approvalGate.audit("reject", "agent_forbidden", rawTd, "non_ui");
      sendJSON(res, 403, { ok: false, code: "AGENT_APPROVAL_FORBIDDEN", error: "MCP agent clients cannot issue approval tickets" });
      return;
    }
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")); } catch {}
    const activeProjectId = projects.peekActive() || "default";
    const channel = approvalChannelOf(req);
    const issued = approvalGate.issue({ body, activeProjectId, currentProject: cur, channel });
    if (!issued.ok) {
      sendJSON(res, issued.status || 400, sanitizeHttp({ ok: false, code: issued.code, error: issued.message, message: issued.message }));
      return;
    }
    broadcast("approval-settled", JSON.stringify({ targetDigest: issued.targetDigest, approved: issued.approved }));
    sendJSON(res, 200, issued);
    return;
  }
  if ((p === "/api/approval/claim" || p === "/api/approval/settle") && req.method === "POST") {
    if (!isAgentReq(req) || !isLoopback(req)) {
      sendJSON(res, 403, { ok: false, code: "FORBIDDEN", error: "internal endpoint" });
      return;
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch { sendJSON(res, 400, { ok: false, code: "INVALID_REQUEST", error: "invalid JSON" }); return; }
    if (p === "/api/approval/claim") {
      const claimed = approvalGate.claim({
        targetSpec: body.targetSpec,
        args: body.args,
        headerTicket: body.headerTicket,
        dryRun: body.dryRun === true,
        channel: "non_ui",
      });
      if (!claimed.ok && body.approvalRequired && typeof body.approvalRequired === "object") {
        broadcast("approval-required", JSON.stringify(body.approvalRequired));
      }
      sendJSON(res, 200, { ok: claimed.ok, claimId: claimed.claimId || null, dryRun: Boolean(claimed.dryRun), reason: claimed.reason || null });
      return;
    }
    sendJSON(res, 200, approvalGate.settle({ claimId: body.claimId, committed: body.committed === true }));
    return;
  }
  const prepareHttpPatchApproval = (current, patchArgs, projectId) => {
    if (!RuntimeApproval.requiresRuntimeApproval(patchArgs)) return { claimId: null };
    let targetSpec = null;
    try { targetSpec = RuntimeApproval.buildPatchTarget(current, patchArgs, { projectId }); }
    catch { return { claimId: null }; }
    const activeSeq = require("../sequences").activeId(current) || "default";
    const revMatches = !targetSpec.hasBaseRevision || targetSpec.baseRevision === (current.revision ?? 0);
    const hasOps = Array.isArray(patchArgs?.ops) && patchArgs.ops.length > 0;
    if (!hasOps || !revMatches || targetSpec.sequenceId !== activeSeq) {
      Object.defineProperty(patchArgs, RuntimeApproval.APPROVAL_GRANT, {
        value: { approved: false, targetSpec },
        enumerable: false,
        configurable: true,
      });
      return { claimId: null };
    }
    const claimed = approvalGate.claim({
      targetSpec,
      args: patchArgs,
      headerTicket: req.headers["x-montclip-ticket"],
      dryRun: Boolean(patchArgs.dryRun),
      channel: approvalChannelOf(req),
    });
    Object.defineProperty(patchArgs, RuntimeApproval.APPROVAL_GRANT, {
      value: { approved: Boolean(claimed.ok), targetSpec },
      enumerable: false,
      configurable: true,
    });
    return { claimId: claimed.ok ? claimed.claimId : null };
  };
  const evaluateServerPatch = async (current, patchArgs, allowedOps) => {
    const { evaluatePatch, failure } = require("./patch-transaction");
    const toProbe = new Set();
    const walkOps = (list) => {
      if (!Array.isArray(list)) return;
      for (const o of list) {
        if (!o || typeof o !== "object") continue;
        if ((o.op === "relinkMedia" || o.op === "replaceMedia") && /^\/(media|library)\//.test(String(o.src || ""))) toProbe.add(String(o.src));
        if (o.op === "addClip" && o.clip && o.clip.mediaId) {
          const m = (current.media || []).find((x) => x && x.id === o.clip.mediaId);
          if (m && /^\/(media|library)\//.test(String(m.src || ""))) toProbe.add(String(m.src));
        }
        if (Array.isArray(o.ops)) walkOps(o.ops);
      }
    };
    walkOps(patchArgs && patchArgs.ops);
    const probedBySrc = new Map();
    await Promise.all([...toProbe].map(async (src) => {
      const f = resolveSrc(src);
      probedBySrc.set(src, f ? await probeFile(f) : null);
    }));
    const result = evaluatePatch(current, patchArgs, {
      allowedOps,
      savedItems: (kind) => readSaved(kind).map((x) => (kind === "presets" ? Templates.normalizePreset(x.data) : Templates.normalizeTemplate(x.data))).filter(Boolean),
      audioChannels: (m) => {
        if (!m || !m.src) return null;
        const p = probedBySrc.get(m.src);
        if (p && Number.isInteger(p.audioChannels)) return p.audioChannels;
        return Number.isInteger(m.audioChannels) ? m.audioChannels : null;
      },
      mediaInfo: (src) => {
        if (probedBySrc.has(src)) {
          const p = probedBySrc.get(src);
          if (p === null) return null;
          if (p && p.duration > 0) return p;
          const known = (current.media || []).find((x) => x && x.src === src);
          if (known) return { ...(p || {}), ...(known.duration > 0 ? { duration: known.duration } : {}), ...(known.width > 0 ? { width: known.width, height: known.height } : {}) };
          return p;
        }
        return resolveSrc(src) ? undefined : null;
      },
      checkProfile: (id) => { const enc = loadEncodeProfiles(); if (!enc.profiles[id]) throw new Error("Unknown encoding profile: " + id); },
      deliveryPresets: savedDeliveryPresets(),
    });
    if (result.ok && result.toSave.length) {
      return failure(current, "INVALID_PATCH", "Project patches cannot save library items", null, patchArgs && (patchArgs.language || patchArgs.lang));
    }
    return result;
  };
  if (p === "/api/project/patch" && req.method === "POST") {
    const { needsBaseRevision, failure } = require("./patch-transaction");
    const readCurrent = () => JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
    try {
      const args = JSON.parse((await readBody(req)).toString("utf8"));
      Idempotency.assertNoForbiddenFields(args);
      const hasKey = Object.hasOwn(args || {}, "idempotencyKey") && args.idempotencyKey !== undefined;
      if (hasKey) {
        Idempotency.validateIdempotencyKey(args.idempotencyKey);
        Idempotency.requireIdempotentBaseRevision(args);
      }
      if (Object.hasOwn(args || {}, "dryRun") && typeof args.dryRun !== "boolean") {
        sendJSON(res, 400, { ok: false, code: "INVALID_PATCH", message: "dryRun must be boolean" });
        return;
      }
      const project = projects.peekActive();
      const current = readCurrent();
      if (!project || args.projectId !== project) {
        sendJSON(res, 409, sanitizeHttp(failure(current, "PROJECT_CHANGED", "Read the active project before retrying")));
        return;
      }
      const sequenceId = require("../sequences").activeId(current) || "default";
      const scope = hasKey && !args.dryRun
        ? { projectId: project, sequenceId, surface: "http:/api/project/patch", idempotencyKey: args.idempotencyKey }
        : null;
      let digestInfo = null;
      if (scope) {
        const existing = idempotency.get(scope);
        try { digestInfo = Idempotency.patchRequestDigest(args, { required: true }); }
        catch (err) {
          if (err.code === "BASE_REVISION_REQUIRED") {
            const fail = failure(current, "BASE_REVISION_REQUIRED", err.message);
            sendJSON(res, 400, sanitizeHttp({ ...fail, error: fail.message }));
            return;
          }
          const c = err.code === "INVALID_BASE_REVISION" ? "INVALID_BASE_REVISION" : "INVALID_PATCH";
          sendJSON(res, 409, sanitizeHttp(failure(current, c, err.message)));
          return;
        }
        const sKey = Idempotency.scopeKeyOf(scope);
        const inflight = inFlightPatches.get(sKey);
        if (inflight) {
          if (inflight.digest !== digestInfo.digest) {
            sendJSON(res, 409, sanitizeHttp(failure(current, "IDEMPOTENCY_CONFLICT", "idempotencyKey was already used with different patch parameters")));
            return;
          }
          const shared = await inflight.promise;
          if (!shared.ok) {
            sendJSON(res, shared.status, sanitizeHttp(shared.body));
            return;
          }
          sendJSON(res, 200, sanitizeHttp({ ...shared.body, replayed: true }));
          return;
        }
        if (existing) {
          if (existing.digest !== digestInfo.digest) {
            sendJSON(res, 409, sanitizeHttp(failure(current, "IDEMPOTENCY_CONFLICT", "idempotencyKey was already used with different patch parameters")));
            return;
          }
          if ((current.revision ?? 0) !== existing.committedRevision) {
            sendJSON(res, 409, sanitizeHttp(failure(current, "CONFLICT", "Project revision advanced past the committed receipt; re-read the timeline before retrying")));
            return;
          }
          sendJSON(res, 200, sanitizeHttp({ ...existing.receipt, replayed: true }));
          return;
        }
      }
      const execute = async () => {
        const { claimId } = prepareHttpPatchApproval(current, args, project);
        let committed = false;
        try {
          const result = await evaluateServerPatch(current, args, POST_PATCH_OPS);
          if (!result.ok) {
            if (result.code === "APPROVAL_REQUIRED" && result.approvalRequired) {
              broadcast("approval-required", JSON.stringify(result.approvalRequired));
            }
            return { status: 409, body: sanitizeHttp(result) };
          }
          let revision = result.currentRevision;
          if (result.changed && !args.dryRun) {
            result.document.revision = ++revision;
            require("./project-save").saveProject(PROJECT_FILE, result.document, { batchId: args.batchId || null, guard() {
              const latest = readCurrent();
              if (project !== projects.peekActive() || (latest.revision || 0) !== result.currentRevision)
                throw new Error("CONFLICT: project changed before save");
              history.beforeAgent("Before agent edits");
            } });
            committed = true;
            onFsChange();
          }
          const receipt = sanitizeHttp({
            ok: true,
            revision,
            dryRun: !!args.dryRun,
            ...(typeof args.batchId === "string" && args.batchId ? { batchId: args.batchId } : {}),
            ...(scope ? { replayed: false } : {}),
            changes: result.changes,
            notes: result.notes,
          });
          if (scope) {
            idempotency.savePatch({
              ...scope,
              digest: digestInfo.digest,
              hasBaseRevision: digestInfo.hasBaseRevision,
              committedRevision: revision,
              receipt,
            });
          }
          return { status: 200, body: receipt };
        } finally {
          if (claimId) approvalGate.settle({ claimId, committed });
        }
      };
      if (scope) {
        const sKey = Idempotency.scopeKeyOf(scope);
        let settle;
        const pShare = new Promise((r) => { settle = r; });
        inFlightPatches.set(sKey, { digest: digestInfo.digest, promise: pShare });
        try {
          const out = await execute();
          const body = sanitizeHttp(out.body);
          settle({ ok: out.status === 200, status: out.status, body });
          sendJSON(res, out.status, body);
        } catch (err) {
          let errStatus = 400;
          let errBody = { ok: false, code: "INVALID_PATCH", message: "Unable to apply project patch" };
          if (err && err.code === "BASE_REVISION_REQUIRED") {
            let cur = { revision: 0, clips: [] };
            try { cur = readCurrent(); } catch {}
            const fail = failure(cur, "BASE_REVISION_REQUIRED", err.message);
            errStatus = 400;
            errBody = sanitizeHttp({ ...fail, error: fail.message });
          } else if (err && (err.code === "UNKNOWN_FIELD" || err.code === "INVALID_IDEMPOTENCY_KEY")) {
            errStatus = err.status || 400;
            errBody = sanitizeHttp({ ok: false, code: err.code, message: err.message });
          } else if (err && (err.code === "WRITER_BUSY" || err.message === "CONFLICT: another writer is saving this project")) {
            let cur = { revision: 0, clips: [] };
            try { cur = readCurrent(); } catch {}
            errStatus = 409;
            errBody = sanitizeHttp(failure(cur, "WRITER_BUSY", err.message));
          } else if (err && typeof err.message === "string" && err.message.startsWith("CONFLICT:")) {
            let cur = { revision: 0, clips: [] };
            try { cur = readCurrent(); } catch {}
            errStatus = 409;
            errBody = sanitizeHttp(failure(cur, "CONFLICT", err.message));
          }
          settle({ ok: false, status: errStatus, body: errBody });
          sendJSON(res, errStatus, errBody);
        } finally {
          inFlightPatches.delete(sKey);
        }
      } else {
        const out = await execute();
        sendJSON(res, out.status, out.body);
      }
    } catch (err) {
      if (err && err.code === "BASE_REVISION_REQUIRED") {
        let cur = { revision: 0, clips: [] };
        try { cur = readCurrent(); } catch {}
        const fail = failure(cur, "BASE_REVISION_REQUIRED", err.message);
        sendJSON(res, 400, sanitizeHttp({ ...fail, error: fail.message }));
      } else if (err && (err.code === "UNKNOWN_FIELD" || err.code === "INVALID_IDEMPOTENCY_KEY")) {
        sendJSON(res, err.status || 400, sanitizeHttp({ ok: false, code: err.code, message: err.message }));
      } else if (err && (err.code === "WRITER_BUSY" || err.message === "CONFLICT: another writer is saving this project")) {
        let cur = { revision: 0, clips: [] };
        try { cur = readCurrent(); } catch {}
        sendJSON(res, 409, sanitizeHttp(failure(cur, "WRITER_BUSY", err.message)));
      } else if (err && typeof err.message === "string" && err.message.startsWith("CONFLICT:")) {
        let cur = { revision: 0, clips: [] };
        try { cur = readCurrent(); } catch {}
        sendJSON(res, 409, sanitizeHttp(failure(cur, "CONFLICT", err.message)));
      } else {
        sendJSON(res, 400, { ok: false, code: "INVALID_PATCH", message: "Unable to apply project patch" });
      }
    }
    return;
  }
  if (p === "/api/project" && req.method === "PUT") {
    const mapPutException = (e) => {
      if (e && (e.code === "UNKNOWN_FIELD" || e.code === "INVALID_IDEMPOTENCY_KEY" || e.code === "BASE_REVISION_REQUIRED")) {
        return { status: e.status || 400, body: sanitizeHttp({ ok: false, code: e.code, error: e.message, message: e.message }) };
      }
      if (e && e.code === "STALE_PLAN") {
        return { status: 409, body: sanitizeHttp({ ok: false, status: 409, code: "STALE_PLAN", error: e.userMessage, message: e.userMessage, userMessage: e.userMessage, messages: e.messages }) };
      }
      if (e && (e.code === "PROJECT_CHANGED" || e.code === "PROJECT_MISMATCH")) {
        return { status: 409, body: sanitizeHttp({ code: "PROJECT_CHANGED", error: e.message, revision: e.revision || 0, project: e.project }) };
      }
      if (e && (e.code === "STALE_REVISION" || e.code === "REVISION_CONFLICT")) {
        return { status: 409, body: sanitizeHttp({ code: "STALE_REVISION", error: e.message, revision: e.revision || 0 }) };
      }
      if (e && e.code === "WRITER_BUSY") {
        return { status: 409, body: sanitizeHttp({ code: "WRITER_BUSY", error: e.message }) };
      }
      return { status: (e && e.status) || 400, body: sanitizeHttp({ error: e && e.message ? e.message : String(e) }) };
    };
    try {
      const body = await readBody(req);
      const rawData = JSON.parse(body.toString("utf8")); // validate JSON
      if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) { sendJSON(res, 400, { error: "project body must be a JSON object" }); return; }
      Idempotency.assertNoForbiddenFields(rawData);
      const hasPutKey = Object.hasOwn(rawData, "idempotencyKey") && rawData.idempotencyKey !== undefined;
      if (hasPutKey) Idempotency.validateIdempotencyKey(rawData.idempotencyKey);
      const data = hasPutKey ? (() => { const copy = { ...rawData }; delete copy.idempotencyKey; return copy; })() : rawData;
      const meant = req.headers["x-fablecut-project"] || url.searchParams.get("projectId") || (typeof data.projectId === "string" ? data.projectId : null);
      const lang = url.searchParams.get("lang") || data.language || data.lang || req.headers["accept-language"] || "zh-CN";
      const rawBase = url.searchParams.has("baseRevision") ? url.searchParams.get("baseRevision")
        : req.headers["x-montclip-base-revision"] !== undefined ? req.headers["x-montclip-base-revision"]
        : Object.hasOwn(data, "baseRevision") ? data.baseRevision : undefined;
      let baseRevision = null;
      if (rawBase !== undefined && rawBase !== null) {
        const parsed = typeof rawBase === "string" && /^\d+$/.test(rawBase.trim()) ? Number(rawBase.trim()) : rawBase;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          if (hasPutKey && Array.isArray(data.ops) && !Array.isArray(data.clips)) {
            sendJSON(res, 400, sanitizeHttp({ ok: false, code: "INVALID_BASE_REVISION", error: "baseRevision must be a non-negative integer", message: "baseRevision must be a non-negative integer" }));
            return;
          }
          sendJSON(res, 400, { error: "baseRevision must be a non-negative integer" });
          return;
        }
        baseRevision = parsed;
      }
      // Patch payload ({ops, baseRevision?, batchId?}) routed through shared evaluatePatch transaction gate
      if (Array.isArray(data.ops) && !Array.isArray(data.clips)) {
        const { failure } = require("./patch-transaction");
        let cur = { revision: 0, media: [], clips: [] };
        try { cur = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")); } catch {}
        if (hasPutKey) {
          const baseArg = rawBase !== undefined ? { baseRevision: baseRevision !== null ? baseRevision : rawBase } : {};
          try { Idempotency.requireIdempotentBaseRevision(baseArg); }
          catch (err) {
            const fail = failure(cur, "BASE_REVISION_REQUIRED", err.message, null, lang);
            sendJSON(res, 400, sanitizeHttp({ ...fail, error: fail.message }));
            return;
          }
        }
        if (Object.hasOwn(data, "dryRun") && typeof data.dryRun !== "boolean") {
          sendJSON(res, 400, { ok: false, code: "INVALID_PATCH", error: "dryRun must be boolean", message: "dryRun must be boolean" });
          return;
        }
        if (data.batchId != null && (typeof data.batchId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(data.batchId))) {
          sendJSON(res, 400, { error: "batchId must be 1–128 letters, digits, _, ., : or -" });
          return;
        }
        const open = projects.peekActive();
        if (meant && meant !== "?" && meant !== open) {
          sendJSON(res, 409, { ok: false, code: "PROJECT_CHANGED", error: "another project is open now", revision: cur.revision || 0, project: open });
          return;
        }
        const patchArgs = {
          ...data,
          projectId: meant || open,
          language: lang,
          ...(rawBase !== undefined ? { baseRevision: baseRevision !== null ? baseRevision : rawBase } : {}),
        };
        const sequenceId = require("../sequences").activeId(cur) || "default";
        const putOpsScope = hasPutKey && !patchArgs.dryRun
          ? { projectId: open || projects.activeId() || "default", sequenceId, surface: "http:PUT:/api/project/ops", idempotencyKey: rawData.idempotencyKey }
          : null;
        let digestInfo = null;
        if (putOpsScope) {
          const existing = idempotency.get(putOpsScope);
          try { digestInfo = Idempotency.patchRequestDigest(patchArgs, { required: true }); }
          catch (err) {
            const c = err.code === "BASE_REVISION_REQUIRED"
              ? "BASE_REVISION_REQUIRED"
              : err.code === "INVALID_BASE_REVISION" ? "INVALID_BASE_REVISION" : "INVALID_PATCH";
            const fail = failure(cur, c, err.message, null, lang);
            sendJSON(res, 400, sanitizeHttp({ ...fail, error: fail.message }));
            return;
          }
          const sKey = Idempotency.scopeKeyOf(putOpsScope);
          const inflight = inFlightPatches.get(sKey);
          if (inflight) {
            if (inflight.digest !== digestInfo.digest) {
              const fail = failure(cur, "IDEMPOTENCY_CONFLICT", "idempotencyKey was already used with different patch parameters", null, lang);
              sendJSON(res, 409, sanitizeHttp({ ...fail, error: fail.message }));
              return;
            }
            const shared = await inflight.promise;
            if (!shared.ok) {
              sendJSON(res, shared.status, sanitizeHttp(shared.body));
              return;
            }
            sendJSON(res, 200, sanitizeHttp({ ...shared.body, replayed: true }));
            return;
          }
          if (existing) {
            if (existing.digest !== digestInfo.digest) {
              const fail = failure(cur, "IDEMPOTENCY_CONFLICT", "idempotencyKey was already used with different patch parameters", null, lang);
              sendJSON(res, 409, sanitizeHttp({ ...fail, error: fail.message }));
              return;
            }
            if ((cur.revision ?? 0) !== existing.committedRevision) {
              const fail = failure(cur, "CONFLICT", "Project revision advanced past the committed receipt; re-read the timeline before retrying", null, lang);
              sendJSON(res, 409, sanitizeHttp({ ...fail, error: fail.message }));
              return;
            }
            sendJSON(res, 200, sanitizeHttp({ ...existing.receipt, replayed: true }));
            return;
          }
        }
        const batchField = typeof data.batchId === "string" && data.batchId ? { batchId: data.batchId } : {};
        const executePutOps = async () => {
          const { claimId } = prepareHttpPatchApproval(cur, patchArgs, open || "default");
          let committed = false;
          try {
            const result = await evaluateServerPatch(cur, patchArgs, PUT_PATCH_OPS);
            if (!result.ok) {
              if (result.code === "APPROVAL_REQUIRED" && result.approvalRequired) {
                broadcast("approval-required", JSON.stringify(result.approvalRequired));
              }
              if (result.code === "CONFLICT") {
                return { status: 409, body: sanitizeHttp({ ...result, status: 409, code: "STALE_PLAN", error: result.userMessage, message: result.userMessage }) };
              }
              const status = result.code === "INVALID_PATCH" || result.code === "INVALID_BASE_REVISION" ? 400 : 409;
              return { status, body: sanitizeHttp({ ...result, error: result.message }) };
            }
            if (patchArgs.dryRun || !result.changed) {
              const noOpReceipt = sanitizeHttp({
                ok: true,
                revision: result.currentRevision,
                dryRun: !!patchArgs.dryRun,
                ...batchField,
                ...(putOpsScope ? { replayed: false } : {}),
                changes: result.changes,
                notes: result.notes,
              });
              if (putOpsScope) {
                idempotency.savePatch({
                  ...putOpsScope,
                  digest: digestInfo.digest,
                  hasBaseRevision: digestInfo.hasBaseRevision,
                  committedRevision: result.currentRevision,
                  receipt: noOpReceipt,
                });
              }
              return { status: 200, body: noOpReceipt };
            }
            result.document.revision = result.currentRevision + 1;
            projects.saveOpen(result.document, {
              projectId: meant,
              expectedRevision: result.currentRevision,
              baseRevision,
              language: lang,
              batchId: data.batchId || null,
            });
            committed = true;
            onFsChange();
            const receipt = sanitizeHttp({
              ok: true,
              revision: result.document.revision,
              ...batchField,
              ...(putOpsScope ? { replayed: false } : {}),
              changes: result.changes,
              notes: result.notes,
            });
            if (putOpsScope) {
              idempotency.savePatch({
                ...putOpsScope,
                digest: digestInfo.digest,
                hasBaseRevision: digestInfo.hasBaseRevision,
                committedRevision: result.document.revision,
                receipt,
              });
            }
            return { status: 200, body: receipt };
          } finally {
            if (claimId) approvalGate.settle({ claimId, committed });
          }
        };
        if (putOpsScope) {
          const sKey = Idempotency.scopeKeyOf(putOpsScope);
          let settle;
          const pShare = new Promise((r) => { settle = r; });
          inFlightPatches.set(sKey, { digest: digestInfo.digest, promise: pShare });
          try {
            const out = await executePutOps();
            const outBody = sanitizeHttp(out.body);
            settle({ ok: out.status === 200, status: out.status, body: outBody });
            sendJSON(res, out.status, outBody);
          } catch (e) {
            const mapped = mapPutException(e);
            settle({ ok: false, status: mapped.status, body: mapped.body });
            sendJSON(res, mapped.status, mapped.body);
          } finally {
            inFlightPatches.delete(sKey);
          }
        } else {
          const out = await executePutOps();
          sendJSON(res, out.status, out.body);
        }
        return;
      }
      if (data.batchId != null && (typeof data.batchId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(data.batchId))) {
        sendJSON(res, 400, { error: "batchId must be 1–128 letters, digits, _, ., : or -" });
        return;
      }
      const doc = { ...data };
      delete doc.baseRevision;
      delete doc.projectId;
      delete doc.batchId;
      delete doc.lastBatchId;
      let curDoc = {};
      try { curDoc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")); } catch {}
      const openProj = projects.peekActive();
      const forcePut = url.searchParams.get("force") === "1";
      const putBatchField = typeof data.batchId === "string" && data.batchId ? { batchId: data.batchId } : {};
      const putScope = hasPutKey && !data.dryRun
        ? { projectId: openProj || "default", sequenceId: require("../sequences").activeId(curDoc) || "default", surface: "http:/api/project", idempotencyKey: rawData.idempotencyKey }
        : null;
      const putDigest = putScope
        ? Idempotency.sha256Hex(Idempotency.canonicalJSON({ doc, baseRevision, batchId: data.batchId || null, force: forcePut }))
        : null;
      if (putScope) {
        if (meant && openProj && meant !== openProj) {
          sendJSON(res, 409, { code: "PROJECT_CHANGED", error: "another project is open now", revision: curDoc.revision || 0, project: openProj });
          return;
        }
        const existingPut = idempotency.get(putScope);
        if (existingPut) {
          if (existingPut.digest !== putDigest) {
            sendJSON(res, 409, { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "idempotencyKey was already used with a different project document", revision: curDoc.revision || 0 });
            return;
          }
          if ((curDoc.revision || 0) !== existingPut.committedRevision) {
            sendJSON(res, 409, { ok: false, code: "CONFLICT", error: "project revision advanced past the committed receipt", revision: curDoc.revision || 0 });
            return;
          }
          sendJSON(res, 200, sanitizeHttp({ ...existingPut.receipt, replayed: true }));
          return;
        }
      }
      projects.saveOpen(doc, {
        projectId: meant,
        baseRevision,
        force: forcePut,
        language: lang,
        batchId: data.batchId || null,
      });
      const uiClient = findUiChannelClient(req);
      if (uiClient) {
        const rawSeq = req.headers["x-montclip-draft-seq"];
        const putSeq = typeof rawSeq === "string" && /^\d+$/.test(rawSeq) ? Number(rawSeq) : null;
        const savedProj = meant && meant !== "?" ? meant : openProj;
        if (savedProj && Number.isSafeInteger(putSeq)) {
          noteSettledDraftSeq(uiClient, savedProj, putSeq);
        }
        if (uiClient.montclipDraft) {
          const sameProj = !savedProj || uiClient.montclipDraft.project === savedProj;
          if (sameProj && Number.isSafeInteger(putSeq) && putSeq >= (uiClient.montclipDraft.draftSeq || 0)) {
            uiClient.montclipDraft = null;
          }
        }
      }
      const putReceipt = sanitizeHttp({
        ok: true,
        revision: doc.revision,
        ...putBatchField,
        ...(putScope ? { replayed: false } : {}),
      });
      if (putScope) {
        idempotency.savePatch({
          ...putScope, digest: putDigest, hasBaseRevision: true, committedRevision: doc.revision || 0, receipt: putReceipt,
        });
      }
      sendJSON(res, 200, putReceipt);
    } catch (e) {
      const mapped = mapPutException(e);
      sendJSON(res, mapped.status, mapped.body);
    }
    return;
  }

  /* API: media library listing */
  if (p === "/api/media" && req.method === "GET") {
    try {
      const files = fs.readdirSync(MEDIA_DIR)
        .filter((f) => fs.statSync(path.join(MEDIA_DIR, f)).isFile())
        .map((f) => ({ name: f, src: "/media/" + encodeURIComponent(f), size: fs.statSync(path.join(MEDIA_DIR, f)).size }));
      sendJSON(res, 200, files);
    } catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }

  /* API: media metadata (ffprobe; size only without it).
       GET  /api/media-info?src=/media/x.mp4 → {src, info} (info null = file missing)
       POST /api/media-info {srcs:[…], stat?} → {info:{src: info | null}} — up to 2000 per call;
       stat:true answers {size, mtimeMs} without ffprobe (the editor's offline check) */
  if (p === "/api/signals/loudness" && req.method === "GET") {
    const file = resolveSrc(url.searchParams.get("src") || "");
    if (!file) { sendJSON(res, 404, { error: "no such file under media/ or library/" }); return; }
    const track = audioTrackFor(url.searchParams.get("src") || "", url.searchParams.get("track"));
    if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
    try { sendJSON(res, 200, { ...(await signals.loudness(file, { track })), track }); }
    catch (e) { sendJSON(res, 422, { error: X.maskUserPath(e.message), code: e.code || "SIGNALS_FAILED" }); }   // no local paths in the answer (QQ, #52)
    return;
  }
  /* API: headless highlight candidates (#461) — shares root highlight-candidates.js with showHighlightCandidates() in app/app.js. */
  if (p === "/api/highlight-candidates" && (req.method === "GET" || req.method === "POST")) {
    // bound here, before the first await (a POST body may take a while to arrive): the project open when the request
    // came in, and its revision; the service checks both when it reads the project and when it answers (#469, QQ 2nd review)
    const openId = () => projects.peekActive() || "default";
    const boundId = openId();
    let boundRevision = null;
    try {
      const text = fs.readFileSync(PROJECT_FILE, "utf8");
      const d = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);   // a leading byte-order mark is not JSON
      if (d && typeof d === "object" && !Array.isArray(d)) { const r = d.revision || 0; boundRevision = Number.isSafeInteger(r) && r >= 0 ? r : null; }
    } catch { boundRevision = null; }   // unreadable: the service reports it as before
    let rawArgs = {};
    if (req.method === "GET") {
      for (const [k, v] of url.searchParams.entries()) {
        if (k === "max") rawArgs.max = /^-?\d+$/.test(v) ? Number(v) : v;
        else if (k === "computeSignals") rawArgs.computeSignals = v === "true" ? true : (v === "false" ? false : v);
        else rawArgs[k] = v;
      }
    } else {
      const rawText = (await readBody(req)).toString("utf8").trim();
      if (rawText) {
        try { rawArgs = JSON.parse(rawText); }
        catch {
          sendJSON(res, 400, { ok: false, code: "INVALID_CANDIDATE_ARGS", error: "Request body is not valid JSON" });
          return;
        }
      }
    }
    try {
      // the project is the one open when the request arrived, as the server knows it — never what the caller says;
      // the service checks it is still open, at the same revision, before the result goes out (#469 review)
      const result = await require("./highlight-candidates-service").findHighlightCandidates(rawArgs, {
        projectFile: PROJECT_FILE,
        resolveSrc,
        signals,
        context: { projectId: boundId, revision: boundRevision, fileFor: (id) => (openId() === id ? PROJECT_FILE : null) },
      });
      sendJSON(res, 200, result);
    } catch (e) {
      const status = Number.isInteger(e && e.status) ? e.status : 400;
      const code = (e && e.code) || "HIGHLIGHT_CANDIDATES_FAILED";
      sendJSON(res, status, {
        ok: false,
        code,
        error: X.maskUserPath(String((e && e.message) || "Failed to compute highlight candidates")),
        ...(Array.isArray(e && e.skipped) ? { skipped: e.skipped } : {}),
      });
    }
    return;
  }
  /* API: the songs in a file (P2 「找出每首歌」; song-scan.js reads, songs.js finds).
       POST /api/songs {src, again?} → 202 {src, state, done, total} — starts the scan, or carries on from the first segment
                                       not read yet; again:true forgets what was read
       GET  /api/songs?src=          → {src, key, state, done, total, complete, scanned, songs} — songs in file seconds
       POST /api/songs/cancel {src}  → {src, state} — stops the scan; what was read is kept
     `track` (query or body) picks the audio stream; without it, the media entry's audioTrack (audioTrackFor).
     state: running · done · stopped (part read, nothing running) · failed · none. SSE event `songs` {src, state, done, total}. */
  if ((p === "/api/songs" || p === "/api/songs/cancel") && (req.method === "POST" || (req.method === "GET" && p === "/api/songs"))) {
    let src = url.searchParams.get("src") || "", body = {};
    if (req.method === "POST") {
      try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { sendJSON(res, 400, { error: "the body is not JSON" }); return; }
      if (!body || typeof body !== "object" || Array.isArray(body)) { sendJSON(res, 400, { error: "the body is {src}" }); return; }
      src = String(body.src || "");
    }
    const file = resolveSrc(src);
    if (!file || !fs.existsSync(file)) { sendJSON(res, 404, { error: "no such file under media/ or library/" }); return; }
    const track = audioTrackFor(src, body.track != null ? body.track : url.searchParams.get("track"));
    if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
    try {
      if (p === "/api/songs/cancel") {
        const job = songJobs.get(songJobKey(src, track));
        if (job && job.state === "running") job.ctrl.abort();
        sendJSON(res, 200, { src, state: job ? job.state : "none" });
        return;
      }
      if (req.method === "POST") {
        // P10: never hand song-scan's filter to an FFmpeg that can't run it (raw "Option 'measure' not found")
        if (!HAS_FFMPEG) { sendJSON(res, 503, ffmpegMissingBody()); return; }
        const job = await startSongScan(src, file, body.again === true, track);
        sendJSON(res, 202, { src, track, state: job.state, done: job.done, total: job.total });
        return;
      }
      const have = songScan.load(file, track), job = songJobs.get(songJobKey(src, track));
      const state = job && job.state === "running" ? "running" : have.complete ? "done" : job ? job.state : have.done ? "stopped" : "none";
      sendJSON(res, 200, { src, track, key: have.key, state, done: have.done, total: job ? job.total : null, complete: have.complete, scanned: have.scanned,
        songs: have.rows.length ? Songs.find(have.rows.map((r) => r[0]), { step: have.step, complete: have.complete }) : [],
        ...(job && job.state === "failed" ? { error: job.error, code: job.code, ...(job.code === "ENOSPC" ? { drive: songDrive() } : {}) } : {}) });
    } catch (e) { sendJSON(res, 422, { error: X.maskUserPath(e.message), code: e.code || "SONGS_FAILED", ...(e.code === "ENOSPC" ? { drive: songDrive() } : {}) }); }
    return;
  }
  if (p === "/api/media-info" && (req.method === "GET" || req.method === "POST")) {
    try {
      if (req.method === "GET") {
        const src = url.searchParams.get("src") || "";
        const file = resolveSrc(src);
        sendJSON(res, 200, { src, info: file ? await probeFile(file) : null });
        return;
      }
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const srcs = Array.isArray(body.srcs) ? body.srcs.slice(0, 2000).map(String) : [];
      const info = Object.create(null);   // any src is a plain key, "__proto__" too
      // probed side by side (media-probe.js caps how many ffprobes run at once)
      await Promise.all(srcs.map(async (src) => {
        const file = resolveSrc(src);
        if (!file) { info[src] = null; return; }
        // stat:true only asks "is it there?" (offline checks) — no ffprobe
        if (body.stat) { const st = await fs.promises.stat(file); info[src] = { size: st.size, mtimeMs: Math.round(st.mtimeMs) }; }
        else info[src] = await probeFile(file);
      }));
      sendJSON(res, 200, { info });
    } catch (e) { sendJSON(res, 400, { error: String(e.message || e) }); }
    return;
  }

  /* API: where might a missing file be now? Body {media:[{id, name, size?}]} →
     {candidates:{id:[{src, name, size, score, why}]}} — files under media/ and
     library/ ranked by name and size (MediaLib.relinkScore), best first, at most 5 each. */
  /* API: one-step controlled media relink (MontClip #396).
     Strictly validates target under MEDIA_DIR via dual-side fs.realpath (blocks .., external paths,
     drive escapes, symlinks and Windows junctions without leaking host paths), and saves atomically
     through server/project-save.js with projectId & baseRevision 409 optimistic concurrency checks. */
  if (p === "/api/media/relink" && req.method === "POST") {
    const readCurrent = () => JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
    let body;
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
    catch {
      sendJSON(res, 400, { ok: false, code: "INVALID_REQUEST", message: "Request body must be valid JSON" });
      return;
    }
    const mediaId = typeof (body?.mediaId ?? body?.id) === "string" ? String(body.mediaId ?? body.id).trim() : "";
    if (!mediaId) {
      sendJSON(res, 400, { ok: false, code: "INVALID_MEDIA_ID", message: "mediaId is required" });
      return;
    }
    const rawTarget = body?.src ?? body?.targetPath ?? body?.newSrc ?? body?.path;
    const resolved = await resolveControlledMediaPath(MEDIA_DIR, rawTarget, { dataDir: DATA_DIR });
    if (!resolved.ok) {
      sendJSON(res, resolved.status, { ok: false, code: resolved.code, message: resolved.message });
      return;
    }
    let current;
    try { current = readCurrent(); }
    catch {
      sendJSON(res, 500, { ok: false, code: "PROJECT_READ_FAILED", message: "Unable to read active project" });
      return;
    }
    const currentRevision = current.revision ?? 0;
    const open = projects.peekActive();
    const reqProjectId = Object.hasOwn(body, "projectId") && body.projectId != null
      ? body.projectId
      : (req.headers["x-fablecut-project"] || undefined);
    if (reqProjectId !== undefined && (typeof reqProjectId !== "string" || reqProjectId !== open)) {
      sendJSON(res, 409, { ok: false, code: "PROJECT_CHANGED", message: "Read the active project before retrying", currentRevision });
      return;
    }
    if (!Object.hasOwn(body, "baseRevision") || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 0) {
      sendJSON(res, 400, { ok: false, code: "INVALID_BASE_REVISION", message: "baseRevision must be a non-negative safe integer", currentRevision });
      return;
    }
    if (body.baseRevision !== currentRevision) {
      sendJSON(res, 409, { ok: false, code: "CONFLICT", message: "Stale baseRevision — project changed since it was read", currentRevision });
      return;
    }
    try {
      const existingEntry = (current.media || []).find((m) => m && m.id === mediaId);
      if (!existingEntry) {
        sendJSON(res, 404, { ok: false, code: "MEDIA_NOT_FOUND", message: "Media entry not found in project", currentRevision });
        return;
      }
      const probed = await probeFile(resolved.file);
      const info = {
        ...(probed ? infoForEntry(probed, {}) : { size: resolved.size }),
        ...(probed && probed.duration > 0 ? { duration: probed.duration } : {}),
        ...(probed && probed.width > 0 ? { width: probed.width, height: probed.height } : {}),
        size: resolved.size,
        sha256: await hashFile(resolved.file),
      };
      const nextDoc = structuredClone(current);
      const { notes } = require("./project-ops").applyPatch(
        nextDoc,
        [{ op: "relinkMedia", id: mediaId, src: resolved.src, ...(typeof body.name === "string" && body.name.trim() ? { name: body.name } : {}) }],
        { mediaInfo: () => info }
      );
      nextDoc.revision = currentRevision + 1;
      require("./project-save").saveProject(PROJECT_FILE, nextDoc, {
        guard() {
          const latest = readCurrent();
          if (projects.peekActive() !== open) {
            throw Object.assign(new Error("CONFLICT: active project changed before save"), { code: "PROJECT_CHANGED" });
          }
          if ((latest.revision ?? 0) !== currentRevision) {
            throw Object.assign(new Error("CONFLICT: project revision changed before save"), { code: "CONFLICT" });
          }
          history.beforeAgent("Before media relink");
        },
      });
      broadcast("change");
      const updated = nextDoc.media.find((m) => m && m.id === mediaId);
      sendJSON(res, 200, { ok: true, revision: nextDoc.revision, media: updated, notes });
    } catch (err) {
      if (err && (err.code === "CONFLICT" || err.code === "PROJECT_CHANGED" || /^CONFLICT:/.test(String(err.message || "")))) {
        const latestRev = (() => { try { return readCurrent().revision ?? 0; } catch { return currentRevision; } })();
        const code = err.code === "PROJECT_CHANGED" ? "PROJECT_CHANGED" : "CONFLICT";
        sendJSON(res, 409, { ok: false, code, message: "Project changed before relink could be saved", currentRevision: latestRev });
      } else {
        sendJSON(res, 400, { ok: false, code: "INVALID_RELINK", message: "Unable to relink media entry to target file" });
      }
    }
    return;
  }

  if (p === "/api/relink/candidates" && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const want = Array.isArray(body.media) ? body.media.slice(0, 2000) : [];
      const files = [];
      const walk = (root, prefix, d, depth) => {
        let list = [];
        try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of list) {
          if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
          const full = path.join(d, e.name);
          if (e.isDirectory()) { if (depth < 6 && !(root === LIBRARY_DIR && /^(presets|templates|fonts)$/.test(e.name) && depth === 0)) walk(root, prefix, full, depth + 1); continue; }
          let size = 0;
          try { size = fs.statSync(full).size; } catch { continue; }
          const rel = path.relative(root, full).split(path.sep).map(encodeURIComponent).join("/");
          files.push({ src: prefix + rel, name: e.name, size });
        }
      };
      walk(MEDIA_DIR, "/media/", MEDIA_DIR, 0);
      walk(LIBRARY_DIR, "/library/", LIBRARY_DIR, 0);
      const candidates = Object.create(null);
      for (const m of want) {
        if (!m || !m.id) continue;
        candidates[m.id] = files.map((f) => ({ ...f, ...MediaLib.relinkScore(m, f) }))
          .filter((f) => f.score > 0).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 5);
      }
      sendJSON(res, 200, { candidates });
    } catch (e) { sendJSON(res, 400, { error: String(e.message || e) }); }
    return;
  }

  /* API: word transcripts (transcripts.js) — one per version of a file, times in file seconds.
       GET  /api/transcript?src=          → {transcript} (null when there is none; 404 when the file is missing)
       POST /api/transcript?src=  {doc}   → {src, words} — saved by the tab that transcribed it
       POST /api/transcript/status {srcs} → {status:{src: {words, language, model, duration, created} | false | null}}
       POST /api/transcript/delete {src}  → {deleted}
     Saves and deletes also arrive as SSE event "transcript" ({src}). */
  if (p === "/api/transcript" && req.method === "GET") {
    const src = url.searchParams.get("src") || "";
    const track = audioTrackFor(src, url.searchParams.get("track"));
    if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
    const d = transcripts.get(src, track);
    if (d === null) { sendJSON(res, 404, { error: "no such file: " + src }); return; }
    if (d === false) { sendJSON(res, 200, { transcript: null }); return; }   // none yet: not an error
    sendJSON(res, 200, { transcript: d });
    return;
  }
  if ((p === "/api/transcript" || p === "/api/transcript/status" || p === "/api/transcript/delete") && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      if (p === "/api/transcript") {
        const src = url.searchParams.get("src") || body.src || "";
        const track = audioTrackFor(src, url.searchParams.get("track"));
        if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
        const d = transcripts.put(src, body, track);
        broadcast("transcript", JSON.stringify({ src }));
        sendJSON(res, 200, { src, words: d.words.length });
      } else if (p === "/api/transcript/delete") {
        const track = audioTrackFor(String(body.src || ""), body.track);
        if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
        const deleted = transcripts.remove(String(body.src || ""), track);
        if (deleted) broadcast("transcript", JSON.stringify({ src: String(body.src) }));
        sendJSON(res, 200, { deleted });
      } else {
        const status = {};
        for (const src of (Array.isArray(body.srcs) ? body.srcs.slice(0, 2000).map(String) : [])) {
          const track = audioTrackFor(src, body.tracks?.[src]);
          if (Number.isNaN(track)) throw new Error('invalid audio track');
          status[src] = transcripts.info(src, track);
        }
        sendJSON(res, 200, { status });
      }
    } catch (e) { sendJSON(res, e.code === 404 ? 404 : 400, { error: String(e.message || e) }); }
    return;
  }
  /* API: transcribe files (montclip_transcribe) — a "transcribe" job on the
     export-job queue; the tab that runs it saves each transcript. */
  if (p === "/api/transcribe/request" && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      exportJobs.assertWhere(opts.where);
      const t = opts.transcribe;
      if (!t || typeof t !== "object" || !Array.isArray(t.srcs) || !t.srcs.length || t.srcs.length > 200 || !t.srcs.every((x) => typeof x === "string")) {
        sendJSON(res, 400, { error: "transcribe must be {srcs: [\"/media/…\", …] (1–200), model?, language?, again?}" }); return;
      }
      const missing = t.srcs.find((x) => !resolveSrc(x));
      if (missing) { sendJSON(res, 404, { error: "no such file: " + missing }); return; }
      const TR = require("../transcribe.js");
      let spec;
      try {
        spec = { srcs: [...new Set(t.srcs)], model: TR.model(t.model), language: TR.language(t.language), again: t.again === true };
        spec.tracks = Object.fromEntries(spec.srcs.map(src => {
          const track = audioTrackFor(src, t.tracks?.[src]);
          if (Number.isNaN(track)) throw new Error('invalid audio track');
          return [src, track];
        }));
        // ranges: {src: [[from, to], …]} — a long file's clips are listened to in their windows only (P8)
        if (t.ranges != null) {
          if (!t.ranges || typeof t.ranges !== "object" || Array.isArray(t.ranges)) throw new Error("ranges must be {src: [[from, to], …]}");
          const out = {};
          for (const [src, list] of Object.entries(t.ranges)) {
            if (!spec.srcs.includes(src)) throw new Error("ranges for a file not in srcs: " + src);
            if (!Array.isArray(list) || !list.length || list.length > 500 || !list.every((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[0] >= 0 && x[1] > x[0]))
              throw new Error("ranges must be {src: [[from, to], …]} in file seconds (1–500 each), with to > from ≥ 0");
            out[src] = list.map((x) => [x[0], x[1]]);
          }
          if (Object.keys(out).length) spec.ranges = out;
        }
      } catch (e) { sendJSON(res, 400, { error: e.message }); return; }
      sendJSON(res, 200, exportJobs.request({ kind: "transcribe", where: opts.where, transcribe: spec }));
    } catch (e) {
      sendJSON(res, e.code === 409 || e.code === 400 ? e.code : 500, { code: e.errorCode, error: String(e.message || e), busy: e.busy });
    }
    return;
  }
  /* API: put a lyrics proposal on a new caption track (montclip_lyrics_apply) — a "lyrics" job on the export-job queue,
     open tabs only: the tab asks the streamer on a card and does it only when she agrees. */
  if (p === "/api/lyrics/request" && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const pr = opts.proposal;
      if (!pr || typeof pr !== "object" || pr.ok !== true || pr.code !== "OK" || typeof pr.id !== "string" || !Array.isArray(pr.lines) || !pr.lines.length || pr.lines.length > 300 || typeof pr.sig !== "string" || !Array.isArray(pr.clipIds)) {
        sendJSON(res, 400, { error: "proposal must be a montclip_lyrics proposal whose code is OK" }); return;
      }
      if (JSON.stringify(pr).length > 2_000_000) { sendJSON(res, 413, { error: "proposal too large" }); return; }
      sendJSON(res, 200, exportJobs.request({ kind: "lyrics", where: "tab", lyrics: pr }));
    } catch (e) {
      sendJSON(res, e.code === 409 || e.code === 400 ? e.code : 500, { code: e.errorCode, error: String(e.message || e) });
    }
    return;
  }
  /* API: proxies (see proxy.js).
       POST /api/proxy {srcs:[…], height?:540|720|1080} → {status:{src: status}} — queue them
       POST /api/proxy/status {srcs:[…]} → {status:{src: status | null}}
       POST /api/proxy/delete {srcs:[…]} → {deleted:{src: n}}
     Progress and results also arrive as SSE event "proxy". */
  if ((p === "/api/proxy" || p === "/api/proxy/status" || p === "/api/proxy/delete") && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const srcs = Array.isArray(body.srcs) ? body.srcs.slice(0, 2000).map(String) : [];
      if (p === "/api/proxy/delete") {
        const deleted = {};
        for (const src of srcs) deleted[src] = proxies.remove(src);
        sendJSON(res, 200, { deleted });
        return;
      }
      if (p === "/api/proxy" && !HAS_FFMPEG) { sendJSON(res, 503, ffmpegMissingBody()); return; }
      const status = {};
      for (const src of srcs) status[src] = p === "/api/proxy" ? await proxies.start(src, body.height) : await proxies.status(src);
      sendJSON(res, 200, { status });
    } catch (e) { sendJSON(res, 400, { error: String(e.message || e) }); }
    return;
  }

  /* API: default-asset library listing (./library/{sfx,elements,svg,fonts}) */
  if (p === "/api/library" && req.method === "GET") {
    const dir = url.searchParams.get("dir");
    if (!LIBRARY_SUBDIRS.includes(dir)) { sendJSON(res, 400, { error: "dir must be one of " + LIBRARY_SUBDIRS.join("|") }); return; }
    try {
      const base = path.join(LIBRARY_DIR, dir);
      const out = [];
      const walk = (d, rel) => {
        for (const f of fs.readdirSync(d)) {
          const full = path.join(d, f), r = rel ? rel + "/" + f : f;
          const st = fs.statSync(full);
          if (st.isDirectory()) walk(full, r);
          else out.push({
            name: f, rel: r, size: st.size,
            src: "/library/" + dir + "/" + r.split("/").map(encodeURIComponent).join("/"),
          });
        }
      };
      walk(base, "");
      sendJSON(res, 200, out);
    } catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }

  /* API: saved animation presets and templates (library/presets, library/templates).
       GET  /api/presets | /api/templates  → [ …validated items… ] (bad files skipped)
       POST /api/presets {preset} | /api/templates {template} → saved as library/<kind>/<id>.json */
  if ((p === "/api/presets" || p === "/api/templates") && (req.method === "GET" || req.method === "POST")) {
    const kind = p.slice(5), norm = kind === "presets" ? Templates.normalizePreset : Templates.normalizeTemplate;
    try {
      if (req.method === "GET") {
        sendJSON(res, 200, readSaved(kind).map((x) => norm(x.data)).filter(Boolean));
        return;
      }
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const item = Templates.asSaved(norm(kind === "presets" ? body.preset : body.template, true), kind);
      const file = writeSaved(kind, item.id, item);
      sendJSON(res, 200, { id: item.id, name: item.name, file: path.relative(DATA_DIR, file).split(path.sep).join("/") });
    } catch (e) { sendJSON(res, 400, { error: String(e.message || e) }); }
    return;
  }

  /* API: upload → saved into ./media */
  if (p === "/api/upload" && req.method === "POST") {
    try {
      let name = Delivery.mediaFileName(url.searchParams.get("name") || "upload.bin");   // Chinese kept (Deja)
      /* #366 ④: a script or page is never stored in media/ (served from this origin); refused before the body is read */
      if (/\.(?:[mc]?js|jsx|ts|x?html?|xht|shtml|xml|xslt?|svgz|css|wasm|map|php|hta|vbs|swf)$/i.test(name)) { if (typeof req.resume === "function") req.resume(); sendJSON(res, 415, { code: "UPLOAD_TYPE_REFUSED", error: "this kind of file is not media and is not kept" }); return; }
      let target = path.join(MEDIA_DIR, name);
      let i = 1;
      const ext = path.extname(name), base = path.basename(name, ext);
      // Streamed to a staging file first (never held in memory), then claimed under a free name: the link fails on an
      // existing name instead of replacing it, so another upload is never overwritten. A dropped upload leaves nothing.
      const staging = path.join(UPLOADS_DIR, crypto.randomBytes(8).toString("hex") + ".part");
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      await bodyToFile(req, staging);
      try {
        for (;;) {
          try { fs.linkSync(staging, target); break; }
          catch (error) {
            if (error.code === "EEXIST") { target = path.join(MEDIA_DIR, `${base}_${i++}${ext}`); continue; }
            // a file system without hard links: an exclusive copy keeps the same no-overwrite rule
            if (["EPERM", "ENOTSUP", "EXDEV", "EINVAL"].includes(error.code)) {
              try { fs.copyFileSync(staging, target, fs.constants.COPYFILE_EXCL); break; }
              catch (e2) { if (e2.code === "EEXIST") { target = path.join(MEDIA_DIR, `${base}_${i++}${ext}`); continue; } throw e2; }
            }
            throw error;
          }
        }
      } finally { try { fs.rmSync(staging, { force: true }); } catch {} }
      // the page's 「正在导入… n%」 for this file (?ticket= from importFiles): how far the faststart tidy is, over SSE
      const ticket = url.searchParams.get("ticket");
      await faststart(target, /^[A-Za-z0-9_-]{1,40}$/.test(ticket || "") ? { onProgress: (frac) => broadcast("upload", JSON.stringify({ ticket, frac })) } : undefined);
      const prepared = await prepareMedia(target);
      let sha256;
      try {
        const finalFile = (typeof resolveSrc === "function" ? resolveSrc(prepared.src) : null) || target;
        if (typeof hashFile === "function") sha256 = await hashFile(finalFile);
      } catch {}
      sendJSON(res, 200, { ok: true, ...prepared, ...(sha256 ? { sha256 } : {}) });
    } catch (e) { sendJSON(res, ["FLV_TRANSCODE_REQUIRED","FLV_READABLE_CONSENT_REQUIRED","FLV_TIMELINE_GAP"].includes(e.code) ? 409 : 500, publicPreparationError(e)); }
    return;
  }

  if (p === "/api/prepare-media" && req.method === "POST") {
    try {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      const file = resolveSrc(body.src);
      if (!file || !String(body.src).startsWith("/media/") || path.extname(file).toLowerCase() !== ".flv") {
        sendJSON(res, 400, { code:"FLV_SOURCE_REQUIRED", error:"FLV_SOURCE_REQUIRED" });
        return;
      }
      sendJSON(res, 200, { ok: true, ...await prepareMedia(file, {allowTranscode: body.allowTranscode, acceptReadable: body.acceptReadable, fixGaps: body.fixGaps}) });
    } catch (e) { sendJSON(res, ["FLV_TRANSCODE_REQUIRED","FLV_READABLE_CONSENT_REQUIRED","FLV_TIMELINE_GAP"].includes(e.code) ? 409 : 500, publicPreparationError(e)); }
    return;
  }

  /* API: download an HTTPS URL into ./media (same-origin src after import).
     Body {url}. Rejects http/file/local/private targets. Does not register
     project media — the client / MCP tool does that, matching /api/upload. */
  if (p === "/api/import-url" && req.method === "POST") {
    // #375: the same judgment as MCP's montclip_import_media (url-import-policy.js)
    const refused = UrlImportPolicy.urlImportRefusal({ env: process.env, dataDir: DATA_DIR });
    if (refused) { sendJSON(res, refused.status, { code: refused.code, error: refused.error }); return; }
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const ac = new AbortController();
      // IncomingMessage "close" also fires when the request body finishes, which
      // would abort a successful download. ServerResponse "close" with
      // writableEnded still false means the client dropped the connection.
      res.on("close", () => { if (!res.writableEnded) ac.abort(); });
      const { target, name } = await downloadImportUrl(opts.url, MEDIA_DIR, {
        signal: ac.signal,
        // test/rest-api.test.js: HTTP to 127.0.0.1 only (loopback fixture).
        // Does not disable SSRF for LAN / metadata / other private ranges.
        allowLoopback: process.env.MONTCLIP_TEST_IMPORT_ALLOW_PRIVATE === "1",
      });
      await faststart(target);
      sendJSON(res, 200, { ok: true, src: "/media/" + encodeURIComponent(name), name });
    } catch (e) {
      if (e && e.code === "ABORT_ERR") { try { res.end(); } catch {} return; }
      const msg = e && e.message ? e.message : String(e);
      const code = /must be https|invalid URL|blocked:|credentials|unsupported|too large|did not return/i.test(msg) ? 400 : 502;
      sendJSON(res, code, { error: msg });
    }
    return;
  }

  /* API: #375 (PG 6937788935) — embedded in Cindy, the assistant's URL import asks the streamer first: a card on her task's
     editor window, 「下载」 / 「不要」 (an "importurl" job on the editor's queue, open tabs only). Only the plugin worker asks
     (X-MontClip-Session), and only for its own task; the answer is the job's result {allowed}. Nothing is downloaded here:
     the caller downloads after a yes. Body {url, session?}. */
  if (p === "/api/import-url/confirm" && req.method === "POST") {
    if (!embed || !embed.worker(req)) { sendJSON(res, 403, { code: "FORBIDDEN", error: "only the Cindy plugin's worker asks the streamer about a URL import" }); return; }
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const refused = UrlImportPolicy.urlImportRefusal({ env: process.env, dataDir: DATA_DIR });
      if (refused) { sendJSON(res, refused.status, { code: refused.code, error: refused.error }); return; }
      const host = UrlImportPolicy.importHost(opts.url);
      if (!host || String(opts.url).length > 4096) { sendJSON(res, 400, { error: "url must be an https address" }); return; }
      const session = opts.session != null ? opts.session : null;
      /* QQ 5934907626: no session, no card — a question without its task would go to every editor window (every task's) */
      if (session === null) { sendJSON(res, 400, { code: "SESSION_REQUIRED", error: "the download question needs the task's session: it is shown only on that task's editor window" }); return; }
      if (typeof session !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
        sendJSON(res, 400, { error: "session must be the task's id (letters, digits, _ and -, at most 128)" }); return;
      }
      sendJSON(res, 200, exportJobs.request({ kind: "importurl", where: "tab", session, importUrl: { url: String(opts.url), host } }));
    } catch (e) {
      sendJSON(res, e.code === 409 || e.code === 400 ? e.code : 500, { code: e.errorCode, error: String(e.message || e), busy: e.busy });
    }
    return;
  }

  /* API: agent-requested export jobs (see export-jobs.js).
     POST /api/export/request {range? | start?+end?, preview?, profile?, preset?, delivery?, outputs?, where?} → job (any
     other field: 400 UNKNOWN_FIELD with its name, #337); GET /api/export/job?id=
     polls it; the editor tab claims, reports and finishes it. One job at a time on this queue (all four request
     endpoints): another unfinished one answers 409 {code:"JOB_BUSY", busy:{id, kind, status, …}, error} with the
     cancel call in error. */
  if (p === "/api/export/request" && req.method === "POST") {
    const getAnyExportJob = (jid) => {
      if (segmentedJobs.has(jid)) return viewSegmentedJob(segmentedJobs.get(jid));
      const g = exportJobs.get(jid);
      return g ? sanitizeHttp(g) : null;
    };
    try {
      let opts;
      try { opts = JSON.parse((await readBody(req)).toString("utf8") || "{}"); }
      catch { sendJSON(res, 400, { code: "BAD_BODY", error: "the body is not JSON — nothing was exported" }); return; }
      {
        const b = exportRequestBody(opts);
        if (b.error) { sendJSON(res, 400, sanitizeHttp(b.error)); return; }
        opts = b.opts;
      }
      const session = embed && embed.worker(req) && opts.session != null ? opts.session : null;
      if (session !== null && (typeof session !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(session))) {
        sendJSON(res, 400, { error: "session must be the task's id (letters, digits, _ and -, at most 128)" }); return;
      }
      if (opts.project != null && typeof opts.project !== "string") { sendJSON(res, 400, { error: "project must be a project id" }); return; }
      const exportProject = projects.peekActive();
      const checkProject = () => {
        if ((opts.project && opts.project !== exportProject) || projects.peekActive() !== exportProject)
          throw Object.assign(new Error("The export project changed."), { code: 409, errorCode: "EXPORT_PROJECT_CHANGED" });
      };
      checkProject();
      exportJobs.assertWhere(opts.where);
      if (opts.preview === true && (opts.outputs || opts.segments)) {
        sendJSON(res, 400, { error: "a preview is one quick file: pass profile or preset, not outputs or segments" }); return;
      }
      let doc = {};
        try { doc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^﻿/, "")); } catch {}
      if (Array.isArray(opts.segments)) {
        for (const seg of opts.segments) {
          const bad = checkExportSpan({ project: doc, range: { start: seg.start, end: seg.end }, preview: false, maxPreviewSec: PREVIEW_MAX_SEC });
          if (bad) { sendJSON(res, 400, { code: bad.errorCode, error: bad.error }); return; }
        }
      } else {
        const bad = checkExportSpan({ project: doc, range: opts.range, preview: opts.preview === true, maxPreviewSec: PREVIEW_MAX_SEC });
        if (bad) { sendJSON(res, 400, { code: bad.errorCode, error: bad.error }); return; }
      }
      if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }

      const currentRevision = Number.isFinite(doc.revision) ? doc.revision : null;
      const sequenceId = require("../sequences").activeId(doc) || "default";
      const hasKey = typeof opts.idempotencyKey === "string";
      const scope = hasKey
        ? { projectId: exportProject || "default", sequenceId, surface: "export", idempotencyKey: opts.idempotencyKey }
        : null;
      const digest = scope ? Idempotency.exportRequestDigest(opts).digest : null;

      if (scope) {
        const sKey = Idempotency.scopeKeyOf(scope);
        const inflight = inFlightExports.get(sKey);
        if (inflight) {
          if (inflight.digest !== digest) {
            sendJSON(res, 409, { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "idempotencyKey was already used with different export parameters" });
            return;
          }
          const started = await inflight.promise;
          const live = getAnyExportJob(started.id) || started;
          sendJSON(res, 200, sanitizeHttp({ ...live, replayed: true }));
          return;
        }
        const existing = idempotency.get(scope);
        if (existing) {
          if (existing.digest !== digest) {
            sendJSON(res, 409, { ok: false, code: "IDEMPOTENCY_CONFLICT", error: "idempotencyKey was already used with different export parameters" });
            return;
          }
          if (existing.revision !== null && currentRevision !== null && existing.revision !== currentRevision) {
            sendJSON(res, 409, { ok: false, code: "CONFLICT", error: "Project revision advanced since this export key was recorded" });
            return;
          }
          if (existing.jobId) {
            const live = getAnyExportJob(existing.jobId);
            if (live && (live.status === "pending" || live.status === "running")) {
              sendJSON(res, 200, sanitizeHttp({ ...live, replayed: true }));
              return;
            }
          }
          if (!Array.isArray(opts.segments)) {
            if (
              existing.status === "done" &&
              existing.receipt &&
              Array.isArray(existing.segments) &&
              existing.segments.length === 1 &&
              idempotency.verifySegmentFile(EXPORTS_DIR, PREVIEWS_DIR, existing.segments[0])
            ) {
              sendJSON(res, 200, sanitizeHttp({ ...existing.receipt, status: "done", replayed: true }));
              return;
            }
          } else {
            const prior = Array.isArray(existing.segments) ? existing.segments : [];
            const allVerified = opts.segments.every((_, idx) => {
              const found = prior.find((s) => s && s.index === idx);
              return found && idempotency.verifySegmentFile(EXPORTS_DIR, PREVIEWS_DIR, found);
            });
            const concatOk = !opts.concat || (
              existing.concatArtifact
                ? idempotency.verifySegmentFile(EXPORTS_DIR, PREVIEWS_DIR, existing.concatArtifact)
                : (existing.receipt?.src && idempotency.verifyArtifactExists(EXPORTS_DIR, PREVIEWS_DIR, existing.receipt.src))
            );
            if (existing.status === "done" && allVerified && concatOk && existing.receipt) {
              const reusedSegments = opts.segments.map((_, idx) => idx);
              sendJSON(res, 200, sanitizeHttp({
                ...existing.receipt,
                status: "done",
                replayed: true,
                result: { ...(existing.receipt.result || {}), encodedSegments: [], reusedSegments },
              }));
              return;
            }
          }
        }
      }

      const startWork = async () => {
        let localOpts = opts;
        let sampleNote = null;
        if (localOpts.preview === true && !localOpts.profile && !localOpts.preset && !localOpts.delivery && !localOpts.outputs) {
          if (Delivery.encodersFor("h264", await deliveryEncoders()).length) {
            localOpts = { ...localOpts, preset: "web", delivery: { width: null, height: null } };
            sampleNote = "sample: no encoding was named, so a light H.264 one (web preset, the picture's own size) is used; pass profile or preset to choose";
          } else {
            localOpts = { ...localOpts, profile: "prores422" };
            sampleNote = "sample: no encoding was named and this computer has no H.264 encoder, so ProRes 422 is used (large, but short); pass profile or preset to choose";
          }
        }
        if (localOpts.profile) resolveProfile(String(localOpts.profile));
        if (localOpts.profile && (localOpts.preset || localOpts.delivery || localOpts.outputs)) {
          throw Object.assign(new Error("pass a profile (raw ffmpeg args) or a preset / delivery spec / outputs, not both"), { code: 400 });
        }
        let deliveries = null, outNotes = [];
        if (localOpts.outputs) {
          let list = localOpts.outputs;
          if (list === true) {
            let proj = {};
            try { proj = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")); } catch {}
            list = (Array.isArray(proj.outputs) ? proj.outputs : []).filter((o) => o && o.on !== false);
            if (!list.length) throw Object.assign(new Error("the project has no checked batch outputs — pass outputs:[{preset…}, …], or add some with setProject {outputs}"), { code: 400 });
          }
          if (!Array.isArray(list) || !list.length) throw Object.assign(new Error("outputs is true or a list of delivery specs"), { code: 400 });
          if (list.length > 16) throw Object.assign(new Error("at most 16 outputs"), { code: 400 });
          const available = await deliveryEncoders(), presets = savedDeliveryPresets();
          deliveries = list.map((o, i) => {
            const n = Delivery.normalize(typeof o === "string" ? o : o, { available, presets });
            for (const note of n.notes) outNotes.push(`output ${i + 1}: ${note}`);
            return n.spec;
          });
        }
        let delivery = null, notes = [];
        if (localOpts.preset || localOpts.delivery) {
          const d = localOpts.delivery && typeof localOpts.delivery === "object" ? localOpts.delivery : {};
          const n = Delivery.normalize({ ...d, preset: localOpts.preset || d.preset || undefined },
            { available: await deliveryEncoders(), presets: savedDeliveryPresets() });
          delivery = n.spec; notes = n.notes;
        }
        if (sampleNote) notes = [...notes, sampleNote];
        let startRevision = currentRevision;
        try {
          const diskRev = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")).revision;
          if (Number.isFinite(diskRev)) startRevision = diskRev;
        } catch {}
        checkProject();

        if (Array.isArray(localOpts.segments)) {
          const busySeg = [...segmentedJobs.values()].find((x) => x.status === "pending" || x.status === "running");
          if (busySeg) {
            throw Object.assign(new Error(`export ${busySeg.id} is still ${busySeg.status}`), { code: 409, errorCode: "JOB_BUSY" });
          }
          const task = session ? { project: exportProject || null, session } : null;
          const tabs = editorsFor(task).length;
          if ((localOpts.where || "auto") === "tab" && !tabs) {
            throw Object.assign(new Error("no editor tab is open — open the editor, or use where:\"headless\""), { code: 409 });
          }
          const existing = scope ? idempotency.get(scope) : null;
          const prior = existing && (existing.revision === null || existing.revision === startRevision) && Array.isArray(existing.segments)
            ? existing.segments : [];
          const stateSegments = new Array(localOpts.segments.length).fill(null);
          const reusedSegments = [];
          const missingIndices = [];
          for (let i = 0; i < localOpts.segments.length; i++) {
            const found = prior.find((s) => s && s.index === i);
            if (found && idempotency.verifySegmentFile(EXPORTS_DIR, PREVIEWS_DIR, found)) {
              stateSegments[i] = found;
              reusedSegments.push(i);
            } else {
              missingIndices.push(i);
            }
          }
          const sj = {
            id: "xs_" + Math.random().toString(36).slice(2, 10),
            project: exportProject || null,
            session,
            status: "running",
            via: (localOpts.where || "auto") === "headless" || ((localOpts.where || "auto") === "auto" && !tabs) ? "headless" : "tab",
            profile: localOpts.profile || null,
            preset: delivery ? delivery.preset || "custom" : null,
            progress: reusedSegments.length / localOpts.segments.length,
            src: null,
            result: null,
            error: null,
            code: null,
            created: Date.now(),
            updated: Date.now(),
            currentSubJobId: null,
            cancelled: false,
          };
          segmentedJobs.set(sj.id, sj);
          if (scope) {
            idempotency.saveExport({
              ...scope, digest, status: "running", jobId: sj.id, revision: startRevision,
              segments: stateSegments.filter(Boolean), receipt: null,
            });
          }

          const encodedSegments = [];
          (async () => {
            try {
              for (const idx of missingIndices) {
                if (sj.cancelled) break;
                const seg = localOpts.segments[idx];
                const segStarted = Date.now();
                const sub = exportJobs.request({
                  project: exportProject, session,
                  range: { start: seg.start, end: seg.end },
                  preview: false,
                  profile: localOpts.profile,
                  delivery: deliveries ? null : delivery,
                  deliveries,
                  where: localOpts.where,
                  revision: startRevision,
                });
                sj.currentSubJobId = sub.id;
                sj.via = sub.via;
                const ended = await new Promise((resolve) => singleJobCallbacks.set(sub.id, resolve));
                sj.currentSubJobId = null;
                if (ended.status !== "done") {
                  sj.status = ended.status;
                  sj.error = ended.error;
                  sj.code = ended.code;
                  sj.updated = Date.now();
                  if (scope) {
                    idempotency.saveExport({
                      ...scope, digest, status: ended.status, jobId: sj.id, revision: startRevision,
                      segments: stateSegments.filter(Boolean), receipt: null,
                    });
                  }
                  return;
                }
                const artifact = idempotency.inspectSegmentArtifact(EXPORTS_DIR, PREVIEWS_DIR, {
                  index: idx,
                  start: seg.start,
                  end: seg.end,
                  src: ended.src,
                  outputs: ended.result && Array.isArray(ended.result.outputs) ? ended.result.outputs : null,
                  elapsedMs: Date.now() - segStarted,
                });
                if (!artifact) {
                  sj.status = "failed";
                  sj.code = "EXPORT_OUTPUT_MISSING";
                  sj.error = "segment output missing after completion";
                  sj.updated = Date.now();
                  if (scope) {
                    idempotency.saveExport({
                      ...scope, digest, status: "failed", jobId: sj.id, revision: startRevision,
                      segments: stateSegments.filter(Boolean), receipt: null,
                    });
                  }
                  return;
                }
                stateSegments[idx] = artifact;
                encodedSegments.push(idx);
                sj.progress = stateSegments.filter(Boolean).length / localOpts.segments.length;
                sj.updated = Date.now();
                if (scope) {
                  idempotency.saveExport({
                    ...scope, digest, status: "running", jobId: sj.id, revision: startRevision,
                    segments: stateSegments.filter(Boolean), receipt: null,
                  });
                }
              }
              if (sj.cancelled) {
                sj.status = "cancelled";
                sj.error = "cancelled";
                sj.updated = Date.now();
                if (scope) {
                  idempotency.saveExport({
                    ...scope, digest, status: "cancelled", jobId: sj.id, revision: startRevision,
                    segments: stateSegments.filter(Boolean), receipt: null,
                  });
                }
                return;
              }
              let finalSrc = null;
              if (localOpts.concat === true && stateSegments.length > 1) {
                const ext = path.extname(stateSegments[0].file) || ".mp4";
                const joinedName = `joined_${sj.id}${ext}`;
                const listFile = path.join(EXPORTS_DIR, `.concat-${sj.id}.txt`);
                const partFile = path.join(EXPORTS_DIR, `.part-${joinedName}`);
                const outFile = path.join(EXPORTS_DIR, joinedName);
                let mux = null;
                let concatOk = false;
                try {
                  const listText = stateSegments.map((s) => `file '${path.join(EXPORTS_DIR, s.file).replace(/'/g, "'\\''")}'`).join("\n") + "\n";
                  fs.writeFileSync(listFile, listText);
                  mux = require("node:child_process").spawnSync(
                    FF.path("ffmpeg"),
                    ["-hide_banner", "-v", "error", "-xerror", "-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", partFile],
                    { encoding: "utf8", timeout: 120000 }
                  );
                  if (!mux.error && mux.status === 0 && fs.existsSync(partFile)) {
                    const partStat = fs.statSync(partFile);
                    if (partStat.isFile() && partStat.size > 0) {
                      fs.renameSync(partFile, outFile);
                      if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
                        finalSrc = "/exports/" + encodeURIComponent(joinedName);
                        concatOk = true;
                      }
                    }
                  }
                } finally {
                  try { fs.rmSync(listFile, { force: true }); } catch {}
                  try { fs.rmSync(partFile, { force: true }); } catch {}
                }
                if (!concatOk) {
                  const rawReason = mux && mux.error
                    ? String(mux.error.message || mux.error)
                    : (mux && typeof mux.stderr === "string" && mux.stderr.trim()
                        ? mux.stderr.trim().split(/\r?\n/).slice(-2).join(" ")
                        : `ffmpeg concat exited with status ${mux ? mux.status : "unknown"}`);
                  sj.status = "failed";
                  sj.code = "EXPORT_CONCAT_FAILED";
                  sj.error = sanitizeHttp(`segmented export concat failed: ${rawReason}`);
                  sj.src = null;
                  sj.result = {
                    outputs: stateSegments.map((s) => ({ file: s.file, src: s.src, ok: true, index: s.index, elapsedMs: s.elapsedMs })),
                    segments: stateSegments,
                    encodedSegments,
                    reusedSegments,
                  };
                  sj.updated = Date.now();
                  if (scope) {
                    idempotency.saveExport({
                      ...scope, digest, status: "failed", jobId: sj.id, revision: startRevision,
                      segments: stateSegments.filter(Boolean), receipt: null,
                    });
                  }
                  return;
                }
              } else {
                finalSrc = stateSegments[stateSegments.length - 1].src;
              }
              sj.status = "done";
              sj.progress = 1;
              sj.src = finalSrc;
              sj.result = {
                outputs: stateSegments.map((s) => ({ file: s.file, src: s.src, ok: true, index: s.index, elapsedMs: s.elapsedMs })),
                segments: stateSegments,
                encodedSegments,
                reusedSegments,
              };
              sj.updated = Date.now();
              if (scope) {
                const concatArtifact = localOpts.concat === true && stateSegments.length > 1
                  ? idempotency.inspectSegmentArtifact(EXPORTS_DIR, PREVIEWS_DIR, { index: -1, src: finalSrc })
                  : null;
                const viewDone = viewSegmentedJob(sj);
                idempotency.saveExport({
                  ...scope, digest, status: "done", jobId: sj.id, revision: startRevision,
                  segments: stateSegments, concatArtifact, receipt: viewDone,
                });
              }
            } catch (err) {
              sj.status = "failed";
              sj.code = sj.code || "EXPORT_FAILED";
              sj.error = sanitizeHttp(String(err && err.message || err));
              sj.src = null;
              sj.updated = Date.now();
              if (scope) {
                idempotency.saveExport({
                  ...scope, digest, status: "failed", jobId: sj.id, revision: startRevision,
                  segments: stateSegments.filter(Boolean), receipt: null,
                });
              }
            }
          })();

          return { ...viewSegmentedJob(sj), ...(scope ? { replayed: false } : {}) };
        }

        const startedAt = Date.now();
        const job = exportJobs.request({
          project: exportProject, session, range: localOpts.range, preview: localOpts.preview === true,
          profile: localOpts.profile, delivery: deliveries ? null : delivery, deliveries, where: localOpts.where, revision: startRevision,
        });
        const decorated = deliveries ? { ...job, delivery: `${deliveries.length} outputs from one render`, notes: outNotes }
          : delivery ? { ...job, delivery: Delivery.describe(delivery), notes }
          : sampleNote ? { ...job, notes } : job;

        if (scope) {
          idempotency.saveExport({
            ...scope, digest, status: job.status, jobId: job.id, revision: startRevision, segments: [], receipt: null,
          });
          singleJobCallbacks.set(job.id, (ended) => {
            if (ended.status === "done") {
              const spanObj = localOpts.range && typeof localOpts.range === "object" ? localOpts.range : null;
              const seg = idempotency.inspectSegmentArtifact(EXPORTS_DIR, PREVIEWS_DIR, {
                index: 0,
                start: spanObj ? spanObj.start : null,
                end: spanObj ? spanObj.end : null,
                src: ended.src,
                outputs: ended.result && Array.isArray(ended.result.outputs) ? ended.result.outputs : null,
                elapsedMs: Date.now() - startedAt,
              });
              if (!seg) {
                idempotency.saveExport({
                  ...scope, digest, status: "failed", jobId: ended.id, revision: startRevision, segments: [], receipt: null,
                });
                return;
              }
              const doneReceipt = sanitizeHttp({
                ...ended,
                ...(decorated.delivery ? { delivery: decorated.delivery } : {}),
                ...(decorated.notes ? { notes: decorated.notes } : {}),
                result: { ...(ended.result || {}), encodedSegments: [0], reusedSegments: [] },
              });
              idempotency.saveExport({
                ...scope, digest, status: "done", jobId: ended.id, revision: startRevision,
                segments: [seg], receipt: doneReceipt,
              });
            } else {
              idempotency.saveExport({
                ...scope, digest, status: ended.status, jobId: ended.id, revision: startRevision, segments: [], receipt: null,
              });
            }
          });
        }

        return sanitizeHttp({ ...decorated, ...(scope ? { replayed: false } : {}) });
      };

      if (scope) {
        const sKey = Idempotency.scopeKeyOf(scope);
        const promise = startWork();
        promise.catch(() => {});
        inFlightExports.set(sKey, { digest, promise });
        try {
          const out = await promise;
          sendJSON(res, 200, out);
        } finally {
          inFlightExports.delete(sKey);
        }
      } else {
        sendJSON(res, 200, await startWork());
      }
    } catch (e) {
      const code = e.code === 409 || e.code === 400 ? e.code : /^Unknown encoding profile/.test(e.message || "") ? 400 : 500;
      sendJSON(res, code, sanitizeHttp({ code: e.errorCode, error: String(e.message || e), busy: e.busy }));
    }
    return;
  }
  /* API: check a stretch of the timeline with the video bridge (#321). Nothing here changes the project.
       POST /api/review/prepare {start, end, lead?, scope?: "window"|"full", where?, send?} → {reviewId, state: "rendering", …}
            renders a small sample (a preview export job). A person's page then gets state "ready" with willSend {what, to} and a one-time
            sendToken (from /api/review/status); only POST /api/review/send {id, token} sends it. An agent's request may pass send:true
            (the streamer asked for it in the chat): the sample is sent when it is ready and no token is involved.
       GET  /api/review/status?id= → the check now (result when done)         POST /api/review/cancel {id}
       GET  /api/review/records?limit= · /api/review/record?id=                POST /api/review/mark {id, finding?, mark: fixed|recheck_needed|note, note?}
       POST /api/review/correct {id, digest}                                   GET  /api/review/gate?start=&end= → {passed, recordId, …}
       GET  /api/review/taste · POST /api/review/taste/add {kind: positive|negative, aspect (fact|subtitle|pacing|packaging; required for positive), text} · /taste/remove {id}
       prepare also takes mode: "single" (default) | "two_pass" (a blind first look, then the full check: the same clip is sent in 2 requests).
       The same stretch of the same content, asked the same way, that already has a result answers {state:"done", reused:true, result} and sends
       nothing; only the page's recheck:true sends it again. Every request counts $1 (estimate) toward $2 a check and $10 a day: past that,
       409 DAILY_LIMIT (or CHECK_BUDGET) with the reason in plain words.
       An agent's send:true needs no owner switch any more (MONTCLIP_REVIEW_AGENT_SEND is gone: the owner, 2026-11-16, PG #321 6921163328); the
       streamer's own review-send switch, the destination, the record, the budget and the size checks still apply.
       "passed" is only ever written by a check that passed; mark refuses it (400). */
  if (p.startsWith("/api/review/")) {
    /* the review reaches this computer's own clips: only from this computer, whatever HOST the server was started with */
    if (!isLoopback(req)) { sendJSON(res, 403, { code: "NOT_LOCAL", error: "the review answers only to this computer" }); return; }
    const action = p.slice("/api/review/".length);
    const agent = isAgentReq(req);
    try {
      const svc = reviews(), store = reviewStore(), project = projects.peekActive();
      const body = req.method === "POST" ? JSON.parse((await readBody(req)).toString("utf8") || "{}") : {};
      const q = (k) => url.searchParams.get(k);
      if (action === "prepare" && req.method === "POST") {
        if (body.send === true && !agent) { sendJSON(res, 403, { code: "CLICK_REQUIRED", error: "only a person's click at the editor sends a sample" }); return; }
        sendJSON(res, 200, svc.prepare({ start: body.start, end: body.end, lead: body.lead, scope: body.scope, mode: body.mode, audio: body.audio == null ? true : body.audio, where: body.where, agent, autoSend: body.send === true,
          recheck: body.recheck === true && !agent }));   // 重新检查 is the streamer's, from the page only (#321 PG 6922461279)
      } else if (action === "status" && req.method === "GET") {
        const v = svc.status(q("id") || undefined);
        if ((isPageReq(req) || isMainReq(req)) && v.state === "ready") v.sendToken = svc.tokenFor(v.reviewId);   // the window's own page only
        sendJSON(res, 200, v);
      } else if (action === "send" && req.method === "POST") {
        /* the click goes through the main process (IPC montclip:review:send with the token and the hash); a request from the page, an agent or
           anything else that does not carry the main process's secret sends nothing */
        if (!isMainReq(req)) { sendJSON(res, 403, { code: "CLICK_REQUIRED", error: "only the streamer's click in the app sends a sample" }); return; }
        sendJSON(res, 200, await svc.send(String(body.id || ""), body.token, body.hash));
      } else if (action === "unblock" && req.method === "POST") {
        if (!isMainReq(req)) { sendJSON(res, 403, { code: "CLICK_REQUIRED", error: "only the streamer, in the app's own box, can allow sending again" }); return; }
        sendJSON(res, 200, svc.unblock());
      } else if (action === "cancel" && req.method === "POST") {
        sendJSON(res, 200, svc.cancel(String(body.id || "")));
      } else if (action === "records" && req.method === "GET") {
        sendJSON(res, 200, { records: store.list(project, Number(q("limit")) || 20) });
      } else if (action === "record" && req.method === "GET") {
        const rec = store.get(project, String(q("id") || ""));
        if (!rec) { sendJSON(res, 404, { code: "NO_SUCH_REVIEW", error: "no such check" }); return; }
        sendJSON(res, 200, rec);
      } else if (action === "mark" && req.method === "POST") {
        sendJSON(res, 200, store.mark(project, { id: String(body.id || ""), finding: body.finding ?? null, mark: body.mark, note: body.note }));
      } else if (action === "correct" && req.method === "POST") {
        sendJSON(res, 200, store.correct(project, { id: String(body.id || ""), digest: body.digest }));
      } else if (action === "taste" && req.method === "GET") {
        sendJSON(res, 200, { notes: store.tasteList(project), lost: store.tasteList(project).filter((x) => !x.textAvailable).length, max: 30, textMax: 200, notice: "文字只在本次运行保留，重启后需重新填写" });
      } else if (action === "taste/add" && req.method === "POST") {
        sendJSON(res, 200, store.tasteAdd(project, { kind: body.kind, aspect: body.aspect, text: body.text }));
      } else if (action === "taste/remove" && req.method === "POST") {
        sendJSON(res, 200, store.tasteRemove(project, String(body.id || "")));
      } else if (action === "bypass" && req.method === "POST") {
        const s = Number(body.start), e = Number(body.end);
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) { sendJSON(res, 400, { code: "BAD_RANGE", error: "start and end are seconds with 0 <= start < end" }); return; }
        sendJSON(res, 200, store.bypass(project, { start: s, end: e }));
      } else if (action === "gate" && req.method === "GET") {
        const s = Number(q("start")), e = Number(q("end"));
        if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) { sendJSON(res, 400, { code: "BAD_RANGE", error: "start and end are seconds with 0 <= start < end" }); return; }
        sendJSON(res, 200, store.gate(project, { key: store.contentKey(liveProject()), start: s, end: e }));
      } else { sendJSON(res, 404, { error: "unknown review endpoint" }); }
    } catch (e) {
      const code = Number.isInteger(e.status) ? e.status : e instanceof SyntaxError ? 400 : e.code === 409 || e.code === 400 ? e.code : 500;
      sendJSON(res, code, { code: e.errorCode || (typeof e.code === "string" ? e.code : undefined), error: String(e.message || e), busy: e.busy, destination: e.destination });
    }
    return;
  }
  /* API: measure the graded program frame (montclip_scopes) — a "scopes"
     job on the export-job queue, polled with GET /api/export/job?id=. */
  if (p === "/api/scopes/request" && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      exportJobs.assertWhere(opts.where);
      let revision = null;
      try { revision = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^﻿/, "")).revision ?? null; } catch {}
      const ok = typeof opts.time === "number" || (typeof opts.time === "string" && opts.time.trim() !== "" && Number.isFinite(Number(opts.time)));
      if (opts.time != null && !ok) { sendJSON(res, 400, { error: "time must be seconds ≥ 0" }); return; }
      const time = opts.time == null ? null : Number(opts.time);
      const m = opts.matte;
      if (m != null && (typeof m !== "object" || typeof m.clip !== "string" || !Number.isInteger(m.layer) || m.layer < 0)) {
        sendJSON(res, 400, { error: "matte must be {clip: \"<clip id>\", layer: <index ≥ 0>}" }); return;
      }
      const mk = opts.mask;
      if (mk != null && (typeof mk !== "object" || typeof mk.clip !== "string")) {
        sendJSON(res, 400, { error: "mask must be {clip: \"<clip id>\"}" }); return;
      }
      sendJSON(res, 200, exportJobs.request({ kind: "scopes", time, where: opts.where, revision, matte: m || null, mask: mk || null, image: opts.image === true }));
    } catch (e) {
      sendJSON(res, e.code === 409 || e.code === 400 ? e.code : 500, { code: e.errorCode, error: String(e.message || e), busy: e.busy });
    }
    return;
  }
  /* API: follow a region of a clip (montclip_track) — a "track" job on the
     same queue; the tab that runs it saves the track into the project. */
  if (p === "/api/track/request" && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      exportJobs.assertWhere(opts.where);
      let revision = null;
      try { revision = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^﻿/, "")).revision ?? null; } catch {}
      const t = opts.track;
      if (!t || typeof t !== "object" || Array.isArray(t) || typeof t.clip !== "string") { sendJSON(res, 400, { error: "track must be {clip: \"<clip id>\", …}" }); return; }
      const body = JSON.stringify(t);
      if (body.length > 8192) { sendJSON(res, 400, { error: "track spec too large" }); return; }
      sendJSON(res, 200, exportJobs.request({ kind: "track", where: opts.where, revision, track: JSON.parse(body) }));
    } catch (e) {
      sendJSON(res, e.code === 409 || e.code === 400 ? e.code : 500, { code: e.errorCode, error: String(e.message || e), busy: e.busy });
    }
    return;
  }
  if (p.startsWith("/api/export/job")) {
    const id = url.searchParams.get("id") || "";
    const action = p.slice("/api/export/job".length);
    let got = false;
    try {
      if (segmentedJobs.has(id) && (action === "" && req.method === "GET" || action === "/cancel" && req.method === "POST")) {
        const sj = segmentedJobs.get(id);
        if (action === "/cancel") {
          sj.cancelled = true;
          if (sj.currentSubJobId) exportJobs.cancel(sj.currentSubJobId);
          if (sj.status === "pending" || sj.status === "running") {
            sj.status = "cancelled";
            sj.error = "cancelled";
            sj.updated = Date.now();
          }
        }
        got = viewSegmentedJob(sj);
      } else {
        got = action === "" && req.method === "GET" ? exportJobs.get(id)
          : action === "/ticket" && req.method === "GET" ? exportJobs.ticket(id)
          : action === "/claim" && req.method === "POST" ? (exportJobs.claim(id, JSON.parse((await readBody(req)).toString("utf8") || "{}")) ? { ok: true } : undefined)
          : action === "/report" && req.method === "POST" ? exportJobs.report(id, JSON.parse((await readBody(req)).toString("utf8") || "{}"))
          : action === "/cancel" && req.method === "POST" ? exportJobs.cancel(id)
          : false;
      }
    } catch (e) { sendJSON(res, 400, sanitizeHttp({ error: String(e.message || e) })); return; }
    if (got === false) { sendJSON(res, 404, { error: "unknown export job endpoint" }); return; }
    if (got === undefined) { sendJSON(res, 409, { error: "job is not pending — another tab took it, or it ended" }); return; }
    if (got === null) { sendJSON(res, 404, { error: "no such export job" }); return; }
    sendJSON(res, 200, (action === "" || action === "/cancel") && got && got.kind === "export" ? sanitizeHttp(got) : got);
    return;
  }

  /* API: fast export (browser-rendered frames → ffmpeg encode) */
  /* API: the FFmpeg card (ffmpeg-card.js) — the state, 「重新检测」, and a path typed into the card where there is no file
     dialog (web / server mode, the plugin). The desktop app chooses through its own file dialog instead. */
  if (p === "/api/ffmpeg" && req.method === "GET") { sendJSON(res, 200, await ffmpegStatus()); return; }
  if (p === "/api/ffmpeg/detect" && req.method === "POST") { sendJSON(res, 200, await redetectFfmpeg()); return; }
  /* #115's self-check after a download (ADR 4): can THIS program export MP4? Nothing switches to it here; 「重新检测」
     (or the next start) picks it if it should be used. → {ok, ffprobe, h264, encoders} | {ok:false, code:"notFfmpeg"} */
  if (p === "/api/ffmpeg/check" && req.method === "POST") {
    // the desktop app chooses only in its main process's file dialog; nothing here starts a program for it
    if (DESKTOP) { sendJSON(res, 403, { error: "the desktop app checks FFmpeg in its own file dialog", code: "EXTERNAL_FFMPEG_FORBIDDEN" }); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { }
    const file = typeof body.path === "string" ? body.path.trim() : "";
    const r = await X.checkTool(file);
    if (!r.ok) { sendJSON(res, 200, { ok: false, code: r.code }); return; }
    const encoders = Delivery.encodersFor("h264", await encodersOf(file));
    const probe = path.join(path.dirname(file), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    sendJSON(res, 200, { ok: true, ffprobe: fs.existsSync(probe), h264: encoders.length > 0, encoders });
    return;
  }
  if (p === "/api/ffmpeg/choose" && req.method === "POST") {
    if (DESKTOP) { sendJSON(res, 403, { error: "the desktop app chooses FFmpeg in its own file dialog", code: "EXTERNAL_FFMPEG_FORBIDDEN" }); return; }
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { }
    const r = await X.saveTool(process.env.MONTCLIP_EXTERNAL_FFMPEG_SETTINGS, typeof body.path === "string" ? body.path.trim() : "");
    const st = await redetectFfmpeg();
    sendJSON(res, 200, { ...st, result: r.ok ? (st.state === "ready" ? "found" : st.state) : r.code });
    return;
  }
  if (p === "/api/export/ffmpeg" && req.method === "GET") {
    sendJSON(res, 200, HAS_FFMPEG ? { available: true } : { available: false, reason: FFMPEG_MISSING, ...ffmpegMissingBody() });
    return;
  }
  if (p === "/api/export/h264" && req.method === "GET") {
    sendJSON(res, 200, HAS_FFMPEG ? await h264Status() : { encoder: null, encoders: [], external: { ok: false, code: "none" }, reason: { code: FFMPEG_MISSING_CODE } });
    return;
  }
  if (p === "/api/export/profiles" && req.method === "GET") {
    try {
      const detail = url.searchParams.get("detail") === "1";
      sendJSON(res, 200, listProfilesPublic(detail));
    } catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }
  /* API: delivery presets — GET lists the saved ones and the encoders this
     ffmpeg can use (the built-in presets live in delivery.js, which the page
     loads too); POST {name, spec} saves one to library/delivery/; POST
     /api/export/presets/delete {id} removes it. */
  if (p === "/api/export/presets" && req.method === "GET") {
    const encoders = [...(await deliveryEncoders())].filter((e) => Delivery.ENCODERS[e]).sort();
    sendJSON(res, 200, { ffmpeg: HAS_FFMPEG, encoders, saved: savedDeliveryPresets(), builtin: Delivery.PRESET_IDS });
    return;
  }
  if ((p === "/api/export/presets" || p === "/api/export/presets/delete") && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      if (p.endsWith("/delete")) {
        const id = Delivery.presetId(opts.id);
        const file = path.join(LIBRARY_DIR, "delivery", id + ".json");
        if (!id || !fs.existsSync(file)) { sendJSON(res, 404, { error: "no saved delivery preset " + JSON.stringify(opts.id) }); return; }
        fs.unlinkSync(file);
        broadcast("delivery-presets");
        sendJSON(res, 200, { ok: true, id });
        return;
      }
      const label = String(opts.name || "").trim().slice(0, 60);
      const id = Delivery.presetId(label);
      if (!id) { sendJSON(res, 400, { error: "name the preset (letters or digits)" }); return; }
      if (Delivery.PRESETS[id]) { sendJSON(res, 400, { error: `"${label}" is a built-in preset — pick another name` }); return; }
      // what the spec leaves out comes from the preset it names (built-in or saved), not from Custom
      const { spec, notes } = Delivery.normalize(opts.spec || {}, { presets: savedDeliveryPresets() });
      delete spec.preset;
      writeSaved("delivery", id, { id, label, ...spec });
      broadcast("delivery-presets");
      sendJSON(res, 200, { ok: true, id, label, notes });
    } catch (e) { sendJSON(res, 400, { error: String(e.message || e) }); }
    return;
  }
  if (p === "/api/export/interchange" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    } catch {
      sendJSON(res, 400, { ok: false, code: "INVALID_JSON", error: "Request body must be valid JSON" });
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJSON(res, 400, { ok: false, code: "INVALID_JSON", error: "Request body must be a JSON object" });
      return;
    }
    const allowedFields = new Set(["format", "filename", "sequenceId", "range", "keepRanges", "dropFrame", "reelMode", "overwrite"]);
    for (const key of Object.keys(body)) {
      if (!allowedFields.has(key)) {
        sendJSON(res, 400, { ok: false, code: "UNKNOWN_FIELD", error: `Unknown field "${key}"` });
        return;
      }
    }
    try {
      // Pre-check exports/ realpath containment and explicit filename before touching project/timebase
      const probeName = body.filename !== undefined && body.filename !== null && body.filename !== ""
        ? body.filename
        : "__interchange_probe__.tmp";
      const pre = resolveSafeExportTarget(EXPORTS_DIR, probeName, { dataDir: DATA_DIR, overwrite: true });
      if (!pre.ok) {
        sendJSON(res, pre.status || 403, { ok: false, code: pre.code || "EXPORT_PATH_OUTSIDE_ROOT", error: X.maskUserPath(pre.message) });
        return;
      }
      const doc = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, ""));
      const rendered = NleExport.serializeInterchange(doc, {
        format: body.format,
        filename: body.filename,
        sequenceId: body.sequenceId,
        range: body.range,
        keepRanges: body.keepRanges,
        dropFrame: body.dropFrame,
        reelMode: body.reelMode,
      });
      const receipts = writeSafeExportFiles(EXPORTS_DIR, rendered.files, {
        dataDir: DATA_DIR,
        overwrite: body.overwrite === true,
      });
      for (const r of receipts) exportedThisRun.add(r.filename);
      sendJSON(res, 200, {
        ok: true,
        format: rendered.format,
        sequenceId: rendered.sequenceId,
        sequenceName: rendered.sequenceName,
        revision: rendered.revision,
        fps: rendered.fps,
        durationTicks: rendered.durationTicks,
        durationRational: rendered.durationRational,
        segmentCount: rendered.segmentCount,
        primarySegmentCount: rendered.primarySegmentCount,
        captionCount: rendered.captionCount,
        files: receipts,
      });
    } catch (e) {
      const status = Number.isInteger(e && e.status) ? e.status : 400;
      const code = (e && e.code) || "EXPORT_INTERCHANGE_FAILED";
      sendJSON(res, status, {
        ok: false,
        code,
        error: X.maskUserPath(String((e && e.message) || "Interchange export failed")),
        ...(e && e.recovery ? { recovery: e.recovery } : {}),
      });
    }
    return;
  }
  // the desktop close prompt (desktop/export-close.js) asks this: is an export session open (begun, not ended)?
  if (p === "/api/export/active" && req.method === "GET") { sendJSON(res, 200, { active: exportSessions.size }); return; }
  /* The close prompt's 删掉它们并关闭: deletes exported copies that were not saved. Only a bare file name that this server
     itself exported (exportedThisRun) is deleted, from exports/ and nowhere else — no folder is scanned, no other file is
     looked at. A name that is not such a file is refused and left alone; one that cannot be deleted (a player has it
     open) is reported as failed and stays on the list, so it can be tried again. */
  if (p === "/api/export/delete-unsaved" && req.method === "POST") {
    let files;
    try { files = JSON.parse((await readBody(req)).toString("utf8") || "{}").files; } catch { files = null; }
    if (!Array.isArray(files) || files.length > 200) { sendJSON(res, 400, { error: "files: a list of exported file names" }); return; }
    const out = { deleted: [], failed: [], refused: [] };
    for (const name of files) {
      const ok = typeof name === "string" && name === path.basename(name) && name !== "." && name !== ".." && exportedThisRun.has(name);
      if (!ok) { out.refused.push(String(name)); continue; }
      try { fs.rmSync(path.join(EXPORTS_DIR, name), { force: true }); exportedThisRun.delete(name); out.deleted.push(name); }
      catch { out.failed.push(name); }
    }
    sendJSON(res, 200, out);
    return;
  }
  if (p === "/api/export/begin" && req.method === "POST") {
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const mode = opts.mode === "annexb" ? "annexb" : "jpeg";
      if (mode !== "annexb" && opts.profile) resolveProfile(opts.profile); // 400, not 500, on a bad id — even without ffmpeg
      if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
      // who began it: the editor may close (or claim) while the precheck awaits
      const connKey = typeof opts.conn === "string" ? opts.conn : null;
      const liveOwner = connKey ? [...sseClients].find((r) => sameSecret(connKey, r.montclipConn)) : null;
      const closedOwner = !liveOwner && connKey ? ownerCleanups.get(connKey) : null;
      const ownerConn = liveOwner ? liveOwner.montclipConn : closedOwner ? connKey : null;
      // tests only: hold the precheck so a claim or a close lands between this snapshot and the new session (#302)
      if (+process.env.MONTCLIP_TEST_BEGIN_DELAY_MS > 0) await new Promise((r) => setTimeout(r, +process.env.MONTCLIP_TEST_BEGIN_DELAY_MS));
      // a sample is what the job says it is; a page cannot ask for previews/ by itself
      const jobRec = typeof opts.job === "string" && opts.job ? exportJobs.get(opts.job) : null;
      const begun = await beginExport(opts.fps, opts.name, opts.profile, opts.hasAudio !== false, mode, { ...opts, preview: !!(jobRec && jobRec.preview) });
      /* Read the owner again after the precheck: the page can claim or close while it runs. The snapshot above has
         no task when begin came before claim, and the close handler's record carries the task that snapshot lacks --
         using either older value would leave the tab unmatched, or overwrite that task with null. */
      const liveNow = connKey ? [...sseClients].find((r) => sameSecret(connKey, r.montclipConn)) : null;
      const closedNow = !liveNow && connKey ? ownerCleanups.get(connKey) : null;
      const ownerTask = (liveNow && liveNow.montclipTask) || (closedNow && closedNow.task) || (liveOwner && liveOwner.montclipTask) || (closedOwner && closedOwner.task) || null;
      const ownerTabId = (liveNow && liveNow.montclipTabId) || (closedNow && closedNow.tabId) || (liveOwner && liveOwner.montclipTabId) || (closedOwner && closedOwner.tabId) || null;
      const sess = exportSessions.get(begun.id);
      if (sess) sess.check = ExportCheck.cleanPlan(opts.check);   // what the finished file is checked against (export-check.js)
      // the agent's export job this encode belongs to (export-jobs.js): when that job ends without a file, so does this
      if (typeof opts.job === "string" && opts.job && exportSessions.has(begun.id)) exportSessions.get(begun.id).job = opts.job;
      /* #364 ②: the job can end while the precheck above runs (the export memory limit, a cancel, a crashed page). Its
         onEnd then found no session to stop, and this one — its own reserved .part file and work folder — would sit in
         exports/ until the 10-minute idle sweep. Same tick as the line above, so no end can slip between: an ended job's
         new session is removed now (only what this begin created) and the page is told the job is over. */
      const jobNow = typeof opts.job === "string" && opts.job ? exportJobs.get(opts.job) : null;
      if (jobNow && (jobNow.status === "failed" || jobNow.status === "cancelled" || jobNow.status === "done") && exportSessions.has(begun.id)) {
        cleanupExport(begun.id);
        sendJSON(res, 409, { error: `export job ${jobNow.id} has already ended (${jobNow.status}); nothing was exported`, code: jobNow.code || "JOB_ENDED" });
        return;
      }
      /* #302: an unfinished export can be discarded only by the page that began it: the page keeps this secret and
         sends it with its pagehide beacon, so a bare session id cannot stop another task's export. */
      const endToken = crypto.randomBytes(32).toString("hex");
      if (sess) {
        sess.endToken = endToken; begun.endToken = endToken;
        if (ownerConn) {
          sess.ownerConn = ownerConn;
          if (ownerTask) { sess.ownerSession = ownerTask.session; sess.ownerTabId = ownerTabId; }
          // the connection is gone now: use the same grace and same-tab reconnect rule as any close
          if (!liveNow) scheduleOwnerCleanup(ownerConn, ownerTask, ownerTabId);
        }
      }
      sendJSON(res, 200, begun);
    } catch (e) {
      // an unusable profile is the caller's problem, not a server fault
      const bad = /^Unknown encoding profile|was rejected by ffmpeg|ffmpeg rejected these settings|at most \d+ outputs|deliveries is empty|render each frame rate separately|export fps required|export width\/height required/.test(e.message || "");
      sendJSON(res, bad || e.status === 400 ? 400 : 500, { error: String(e.message || e), code: e.code, params: e.params, featurePack: e.featurePack, setup: e.setup });
    }
    return;
  }
  if (p === "/api/export/frame" && req.method === "POST") {
    const id = url.searchParams.get("id");
    const sess = exportSessions.get(id);
    if (!sess) { sendJSON(res, 404, { error: "no such export session" }); return; }
    try {
      const body = await readBody(req);
      if (sess.discarded || exportSessions.get(id) !== sess) { sendJSON(res, 410, { error: "export session was discarded" }); return; }
      if (!body || !body.length) throw new Error("empty frame");
      if (sess.hasAudio && !sess.wav) {
        sendJSON(res, 409, { error: "audio mix has not been uploaded yet" });
        return;
      }
      // queue behind any in-flight write so concurrent POSTs cannot interleave stdin
      const run = async () => {
        if (sess.discarded || exportSessions.get(id) !== sess) throw Object.assign(new Error("export session was discarded"), { code: "EXPORT_DISCARDED" });
        if (!sess.proc) sess.mode === "annexb" ? startAnnexbEncoder(sess) : startEncoder(sess);
        await (sess.outputs ? writeDeliveryFrame(sess, body) : writeExportFrame(sess, body));
      };
      const writeJob = sess.writeLock.then(run, run);
      sess.writeLock = writeJob.catch(() => {}); // keep the chain alive after a failed write
      await writeJob;
      touchExport(sess);
      sess.lastFrameAt = Date.now();   // the page is still alive: a closed event stream alone does not clean this export
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      if (e.code === "EXPORT_DISCARDED") { sendJSON(res, 410, { error: e.message }); return; }
      cleanupExport(id);
      sendJSON(res, 500, { error: String(e.message || e) });
    }
    return;
  }
  if (p === "/api/export/audio" && req.method === "POST") {
    const id = url.searchParams.get("id");
    const sess = exportSessions.get(id);
    if (!sess) { sendJSON(res, 404, { error: "no such export session" }); return; }
    try {
      const wavPath = path.join(sess.dir, "audio.wav");
      try { fs.rmSync(wavPath, { force: true }); } catch {}
      await bodyToFile(req, wavPath);   // streamed: a long mix is not held in memory
      if (sess.discarded || exportSessions.get(id) !== sess) {
        try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { }
        sendJSON(res, 410, { error: "export session was discarded" }); return;
      }
      // outputs that normalize loudness need the mix measured (loudnorm pass one) before ffmpeg starts
      const byTarget = new Map();
      for (const o of sess.outputs || []) {
        if (o.spec.audio.loudness == null || o.spec.audio.codec === "none") continue;
        const k = `${o.spec.audio.loudness}/${o.spec.audio.truePeak}`;
        if (!byTarget.has(k)) byTarget.set(k, runFfmpeg(Delivery.LOUDNORM_ARGS(wavPath, o.spec), 10 * 60 * 1000).then((r) => Delivery.parseLoudnorm(r.stderr)));
        o.loudnorm = await byTarget.get(k);
      }
      if (sess.discarded || exportSessions.get(id) !== sess) {
        try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { }
        sendJSON(res, 410, { error: "export session was discarded" }); return;
      }
      sess.wav = wavPath;
      touchExport(sess);
      sendJSON(res, 200, { ok: true });
    } catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }
  /* 〔复制问题信息〕 (JJ's table v2; #161): {text, language} → what is copied: its first line (the mail watcher's mark),
     then the text with viewers, keys, accounts and paths taken out, by the rules the page has too (problem-redact.js),
     with this computer's home folder and user name. */
  if (p === "/api/problem-details" && req.method === "POST") {
    let body;
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { sendJSON(res, 400, { error: "the body must be JSON: {text}" }); return; }
    const userName = () => { try { return os.userInfo().username; } catch { return ""; } };
    // the files the raw error names, as their type and size only (JJ, #161): looked up here, never copied by name
    // never a path the page sent, only a file name where the server keeps files (problem-files.js; QQ, #161)
    let srcs = [];
    try { srcs = (JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(/^\uFEFF/, "")).media || []).map((m) => m && m.src); } catch {}
    const where = { mediaDir: MEDIA_DIR, exportsDir: EXPORTS_DIR, srcs, resolve: resolveSrc };
    const sizeOf = (name) => ProblemFiles.sizeOf(name, where, fs.statSync);
    const files = Redact.fileMentions(String(body.log || "").slice(0, 8000)).map((f) => ({ ext: f.ext, size: sizeOf(f.name) }));
    // the version line (JJ / QQ, #161): package.json's version and the system's family only (problem-redact.js versionLine)
    const version = (() => { try { return require("../package.json").version; } catch { return ""; } })();
    const app = { version, platform: process.platform, release: os.release() };
    const p = { text: String(body.text || "").slice(0, 2000), code: body.code, files, app };
    sendJSON(res, 200, { text: Redact.problemDetails(p, { home: os.homedir(), platform: process.platform, user: userName(), language: body.language }) });
    return;
  }
  /* {fresh:true} once for a file this session exported (then forgotten); {fresh:false} for anything else */
  if (p === "/api/export/claim") {
    if (req.method !== "POST") { sendJSON(res, 405, { error: "POST only" }); return; }
    const name = url.searchParams.get("name") || "";
    sendJSON(res, 200, { fresh: freshExports.delete(name) });
    return;
  }
  if (p === "/api/export/end" && req.method === "POST") {
    const id = url.searchParams.get("id");
    const sess = exportSessions.get(id);
    if (!sess) { sendJSON(res, 404, { error: "no such export session" }); return; }
    try {
      if (url.searchParams.get("discard")) {
        if (!sess.endToken || !sameSecret(url.searchParams.get("token") || "", sess.endToken)) {
          sendJSON(res, 403, { error: "forbidden: this export session's token is required", code: "EXPORT_TOKEN_REFUSED" });
          return;
        }
        cleanupExport(id); sendJSON(res, 200, { ok: true }); return;
      }
      touchExport(sess); // keep alive through final mux
      if (!sess.proc) throw new Error("no frames were uploaded");
      if (sess.outputs) {
        // every output finishes on its own; the reply lists each file or why it failed
        const results = await Promise.all(sess.outputs.map(async (o) => {
          const file = path.basename(o.outPath);
          if (!o.failed) {
            o.proc.stdin.end();
            const code = await o.done;
            if (code !== 0) o.failed = "ffmpeg encode failed: " + o.err();
          }
          if (o.failed) return { file, ok: false, error: o.failed };
          // a file that cannot be put in place fails alone; the others keep finishing
          try { fs.renameSync(o.partPath, o.outPath); }
          catch (e) { return { file, ok: false, error: "could not save the file: " + (e.message || e) }; }
          const savedPart = o.partPath;
          o.partPath = null; // renamed — cleanup must not delete the finished file
          if (!sess.preview) { exportedThisRun.add(file); freshExports.add(file); }
          const report = await verifyDeliveryOutput(sess, o, o.outPath);
          const blank = await blankCheck(sess, o.outPath, o.loud, o.spec.audio.codec === "none");
          // MC-14: a piece whose sound was lost is not handed over — the file goes (「没有生成文件」)
          if (blank && blank.code === "EXPORT_AUDIO_FAILED") {
            try { fs.unlinkSync(o.outPath); } catch { }
            exportedThisRun.delete(file); freshExports.delete(file);
            return { file, ok: false, error: blank.error, code: blank.code, params: blank.params };
          }
          if (sess.preview) registerPreviewFile(o.outPath, savedPart);   // #325: ours from now on; keep the newest 20
          const blankFailed = blank && !blank.incomplete;
          if (blankFailed) return { file, ok: false, src: exportSrc(sess, file), error: blank.error, code: blank.code, ...(blank.params ? { params: blank.params } : {}), ...(report ? { report } : {}) };
          const checkExtra = { unreadTimes: sess.unreadTimes, originalsMissing: sess.originalsMissing, checkIncomplete: sess.checkIncomplete };
          /* `ok` here has always meant "the file was written", never "the self-check passed" (#463, Deja).
             The verdict is `report.ok`. `ok` stays for the callers that already read it; `exported` names the
             same thing without the ambiguity. Do not reuse `ok` for a verdict. */
          return { file, ok: true, exported: true, note: "ok means the file was written; the check's verdict is report.ok", src: exportSrc(sess, file), ...(report ? { report: ExportCheck.withQuiet(report, sess.quiet, sess.unchecked, sess.uncheckedPicture, checkExtra)  /* #463: the no-audio profile (codec "none") returned the report untouched, so an unchecked picture looked passed */ } : {}),
            ...(o.loudnorm ? { mixLoudness: o.loudnorm.input_i } : {}) };
        }));
        cleanupExport(id);
        const ok = results.filter((x) => x.ok);
        if (!ok.length) throw Object.assign(new Error(results.map((x) => `${x.file}: ${x.error}`).join(" · ")), { code: results.find((x) => x.code)?.code, params: results.find((x) => x.params)?.params });
        sendJSON(res, 200, { ok: true, src: ok[0].src, outputs: results });
        return;
      }
      sess.proc.stdin.end();
      const code = await sess.done;
      if (code !== 0) throw new Error("ffmpeg encode failed: " + sess.err());
      const out = sess.outPath;
      fs.renameSync(sess.partPath, out);
      const savedPart = sess.partPath;
      sess.partPath = null; // renamed — cleanup must not delete the finished file
      if (!sess.preview) { exportedThisRun.add(path.basename(out)); freshExports.add(path.basename(out)); }
      const blank = await blankCheck(sess, out, null);
      cleanupExport(id);
      if (blank && blank.code === "EXPORT_AUDIO_FAILED") { try { fs.unlinkSync(out); } catch { } exportedThisRun.delete(path.basename(out)); freshExports.delete(path.basename(out)); }
      else if (sess.preview) registerPreviewFile(out, savedPart);   // #325: ours from now on; keep the newest 20
      const blankFailed = blank && !blank.incomplete;
      if (blankFailed) throw Object.assign(new Error(`${path.basename(out)}: ${blank.error}`), { code: blank.code, params: blank.params });
      // a profile export has no delivery report: its warnings (a silent piece, one not checked in time) come on their own
      const warned = ExportCheck.warningReport(sess.quiet, sess.unchecked, sess.uncheckedPicture, { unreadTimes: sess.unreadTimes, originalsMissing: sess.originalsMissing, checkIncomplete: sess.checkIncomplete });
      /* Same two names as the delivery report above (#463, Deja): `ok` here means "the file was written", the
         verdict is `report.ok`. Without this, one path says "not a pass" and the other says a bare `ok: true`. */
      sendJSON(res, 200, { ok: true, exported: true, note: "ok means the file was written; the check's verdict is report.ok", src: exportSrc(sess, path.basename(out)), ...(warned ? { report: warned } : {}) });
    } catch (e) { cleanupExport(id); sendJSON(res, 500, { error: String(e), ...(e && e.code ? { code: e.code } : {}), ...(e && e.params ? { params: e.params } : {}) }); }
    return;
  }

  /* API: reference analysis → edit blueprint (shots, beats, BPM, energy, music).
     POST body {src:"/media/ref.mp4", threshold?, music?} runs the analysis
     (seconds to ~a minute — decode-bound); GET ?src= returns the cached result. */
  if (p === "/api/analyze" && req.method === "GET") {
    const src = decodeURIComponent(url.searchParams.get("src") || "");
    const f = path.join(ANALYSIS_DIR, path.basename(src, path.extname(src)) + ".json");
    if (!src || !fs.existsSync(f)) { sendJSON(res, 404, { error: "no cached analysis for that src — POST /api/analyze first" }); return; }
    try { sendJSON(res, 200, JSON.parse(fs.readFileSync(f, "utf8"))); }
    catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }
  if (p === "/api/analyze" && req.method === "POST") {
    if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const name = path.basename(decodeURIComponent(opts.src || ""));
      const file = path.join(MEDIA_DIR, name);
      if (!name || !fs.existsSync(file)) { sendJSON(res, 404, { error: "src must name an existing file under /media/" }); return; }
      const bp = await analyze(file, {
        threshold: opts.threshold,
        music: opts.music !== false,
        musicDir: MEDIA_DIR,
        srcUrl: "/media/" + encodeURIComponent(name),
      });
      if (bp.music) bp.music.src = "/media/" + encodeURIComponent(bp.music.name);
      fs.writeFileSync(path.join(ANALYSIS_DIR, path.basename(name, path.extname(name)) + ".json"),
        JSON.stringify(bp, null, 2));
      sendJSON(res, 200, bp);
    } catch (e) { sendJSON(res, 500, { error: String(e) }); }
    return;
  }

  /* API: where speech ends in a short window (#380): the sentence dialog's 〔试听到下一句说完〕 sends up to 5 s of mono
     16 kHz float32 PCM around the next caption's end; the local Silero VAD answers {end} (null: no speech). Read only. */
  if (p === "/api/sentence-tail" && req.method === "POST") {
    const bytes = Number(req.headers["content-length"]);
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > 320000 || bytes % 4) {
      sendJSON(res, 400, {error: "Expected up to five seconds of 16 kHz float32 PCM"}); return;
    }
    try {
      const end = require("./sentence-tail")(ASR_DIR, await readBody(req));
      sendJSON(res, 200, { end });
    } catch { sendJSON(res, 503, { end: null }); }
    return;
  }
  /* API: one frame of a source clip, or an N-up contact sheet across it —
     the "eyes" to go with /api/analyze's ears, so an agent can look at a
     moment instead of guessing from an energy number. JPEG in, JPEG out.

       GET /api/frame?src=/media/x.mp4&t=3.2[&w=768][&q=4]
       GET /api/frame?src=/media/x.mp4&frames=12[&cols=][&from=0][&to=30][&w=320]
     (cols omitted → the squarest layout: 6 frames give 3×2, 12 give 4×3)
       GET /api/frame?path=C:\clips\x.mp4&t=3.2

     `src` is a served /media/ or /library/ path. `path` is any readable path on
     this machine — it does NOT copy the file into media/, because looking at a
     clip must not change the user's project folder. `path` is answered only
     with the MCP client's key (`X-MontClip-Mcp`, mcp-key.js: drawn when the
     server starts, kept in a data-folder file no page can read; #369, #366):
     without it a web page — or a script injected into the editor page, which
     can set any header it likes — could probe which files exist (`onload` vs
     `onerror`), make ffmpeg decode them, and fill the cache below with junk. resolveSrc() remains the guard for anything that turns a
     request string into a path inside a served root.

     &text=1 returns JSON statistics instead of the image, for agents (or
     models) that cannot see one. Needs the bundled ffmpeg.

     Results are cached under analysis/frames/ by a hash of every argument, so
     polling the same timestamp costs nothing and the mtime/size of the cached
     file answers "did the source change underneath this?". The cache is capped
     (500 files / 128 MB, oldest mtime first — see frame-cache.js), so no
     combination of arguments can fill the disk. */
  /* API: part of a file's audio, for the fast-export mix. The page used to fetch and decode the whole file, which on a
     2-hour recording (8 GB) read gigabytes, ran the tab out of memory and exported no sound (europa, 2026-11-04).
     WAV, 32-bit float, the file's own channels, 48 kHz; at most an hour (the page falls back to the whole file). */
  if (p === "/api/audio-window" && req.method === "GET") {
    const file = resolveSrc(url.searchParams.get("src") || "");
    if (!file) { sendJSON(res, 404, { error: "src must name an existing file under /media/ or /library/" }); return; }
    if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
    const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to"));
    // the entry's track (media-lib.js audioTrackOf, 0 by default) — the exported sound is the one every other reader
    // reads (#397); `track` names another one to listen to, and wins over the project's pick
    const track = audioTrackFor(url.searchParams.get("src") || "", url.searchParams.get("track"));
    if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || to - from > 3600) {
      sendJSON(res, 400, { error: "from and to are seconds, 0 ≤ from < to, at most an hour apart" }); return;
    }
    if (responseClosed(res)) return;
    // written to a file (never held in memory: an hour of stereo is 1.4 GB), then streamed and removed
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "montclip-aw-")), out = path.join(tmpDir, "window.wav");
    const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { } };
    const proc = spawn(FF.path("ffmpeg"), AudioWindow.windowArgs(file, from, to - from, out, track), { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let err = "", gone = false;
    proc.stderr.on("data", (d) => { err = (err + d).slice(-1000); });
    proc.on("error", () => { cleanup(); if (!responseClosed(res) && !res.headersSent) sendJSON(res, 500, { error: "ffmpeg could not be started" }); });
    res.on("close", () => { gone = true; if (proc.exitCode === null) proc.kill(); });
    proc.on("close", (code) => {
      if (gone || responseClosed(res) || res.headersSent) { cleanup(); return; }
      let head = null, size = 0;
      try {
        size = fs.statSync(out).size;
        const fd = fs.openSync(out, "r"), buf = Buffer.alloc(Math.min(size, 64 * 1024));
        fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
        head = AudioWindow.wavChunks(buf);
      } catch { }
      if (code !== 0 || !head || head.data.size === 0) {
        cleanup();
        if (!responseClosed(res) && !res.headersSent) {
          sendJSON(res, 422, { error: "no audio in that part of the file: " + X.maskUserPath(err.trim().split("\n").pop() || "exit " + code) });
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": size, "Cache-Control": "no-store" });
      pipeFileStream(fs.createReadStream(out), res, cleanup);
    });
    return;
  }
  if (p === "/api/frame" && req.method === "GET") {
    const pathArg = url.searchParams.get("path");
    /* `path=` reads any file on this machine, so it is only answered for the
       local MCP client, which proves itself with a custom header. An <img> or
       <form> on a web page cannot set one, and a cross-site fetch() that sets
       one needs a CORS preflight this server never grants — so a page in the
       user's browser can neither render a frame nor probe which files exist
       (a missing header is refused before the path is even resolved, so the
       answer leaks nothing). `src=` needs no header: those files are already
       served over HTTP at /media/ and /library/. */
    if (pathArg && !McpKey.matches(req, MCP_KEY)) {
      /* the old X-FableCut-Client: mcp header no longer counts — a page can set it */
      sendJSON(res, 403, { code: "MCP_KEY_REQUIRED", error: "path= needs the MCP client's key (X-MontClip-Mcp) — only the local MCP client may read files outside media/ and library/" });
      return;
    }
    /* The path is resolved next: whether a file is readable never depends on
       whether ffmpeg happens to be installed. */
    const src = url.searchParams.get("src") || "";
    const file = pathArg ? resolvePathArg(pathArg) : resolveSrc(src);
    if (!file) {
      sendJSON(res, 404, { error: pathArg
        ? "path must be an existing file on this machine"
        : "src must name an existing file under /media/ or /library/" });
      return;
    }
    if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
    const num = (k, dflt) => {
      const raw = url.searchParams.get(k);
      if (raw === null || raw === "") return dflt;
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${k} must be a number`);
      return n;
    };
    try {
      fs.mkdirSync(FRAMES_DIR, { recursive: true });
      const isSheet = url.searchParams.get("frames") != null;
      const opts = isSheet
        ? { frames: num("frames"), cols: num("cols", null), from: num("from", 0), to: num("to", undefined), width: num("w", 320), quality: url.searchParams.get("q") }
        : { t: num("t", 0), width: num("w", 768), quality: url.searchParams.get("q") };
      // Key on the source's identity + size + mtime so an overwritten file
      // never serves a stale grab.
      const st = fs.statSync(file);
      const key = crypto.createHash("sha1")
        .update(JSON.stringify([file, st.size, Math.round(st.mtimeMs), opts])).digest("hex");
      const cache = path.join(FRAMES_DIR, key + ".jpg");
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(cache.replace(/\.jpg$/, ".json"), "utf8"));
      } catch { /* render below */ }
      // Self-healing: if the JPEG exists but meta doesn't, re-render so both are
      // written together. A partial write (JPEG with no meta) otherwise serves
      // 500 forever because meta stays null.
      if (!fs.existsSync(cache) || !meta) {
        const r = isSheet ? await frameGrid(file, opts) : await frame(file, opts);
        meta = isSheet
          ? { frames: r.frames, cols: r.cols, rows: r.rows, times: r.times, duration: r.duration, cellWidth: r.width, stats: r.stats }
          : { frames: 1, times: [r.time], stats: r.stats };
        meta.source = pathArg ? pathArg : src;
        const tmp = `${cache}.${process.pid}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(tmp, r.jpeg);
        fs.renameSync(tmp, cache); // atomic: a half-written jpeg never gets cached
        fs.writeFileSync(cache.replace(/\.jpg$/, ".json"), JSON.stringify(meta));
        /* Bound the cache: every distinct argument set mints a file, so cap
           the directory oldest-first rather than letting it grow forever. */
        try { pruneCache(FRAMES_DIR); } catch { /* a prune failure is not the request's problem */ }
      } else {
        // Refresh LRU order so hot entries survive the prune above.
        try { fs.utimesSync(cache, new Date(), new Date()); } catch {}
      }
      /* text=1 answers JSON measurements instead of the picture, for agents and
         models that cannot see one. Same decode, no pixels over the wire. */
      if (url.searchParams.get("text") === "1") {
        sendJSON(res, 200, {
          source: meta.source, frames: meta.frames, times: meta.times,
          cols: meta.cols || null, rows: meta.rows || null, duration: meta.duration ?? null,
          stats: meta.stats || null,
        });
        return;
      }
      if (responseClosed(res) || res.headersSent) return;
      const cacheSize = fs.statSync(cache).size;
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Content-Length": cacheSize,
        "Cache-Control": "no-cache",
        "X-FableCut-Frame-Times": (meta.times || []).join(","),
        "X-FableCut-Frame-Source": encodeURI(meta.source || src),
      });
      pipeFileStream(fs.createReadStream(cache), res);
    } catch (e) {
      if (responseClosed(res) || res.headersSent) return;
      const msg = e && e.message ? e.message : String(e);
      /* A bad argument, a missing file, or a timestamp past the end is the
         caller's problem; anything else is ours. */
      sendJSON(res, /must be|File not found|no video|no frame|past the end/.test(msg) ? 400 : 500, { error: msg });
    }
    return;
  }

  /* API: noise reduction — POST {src:"/media/…"|"/library/…", amount:"light"|"medium"|"strong"}
     writes a denoised FLAC of the whole file into media/ (reused if it exists)
     and returns {src, name, duration, channels}. Registering it is the caller's job. */
  if (p === "/api/denoise" && req.method === "POST") {
    if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
    try {
      const opts = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      if (!DENOISE_AMOUNTS.includes(opts.amount)) { sendJSON(res, 400, { error: `amount must be one of ${DENOISE_AMOUNTS.join(", ")}` }); return; }
      const file = resolveSrc(opts.src);
      if (!file) {
        sendJSON(res, 404, { error: "src must name an existing file under /media/ or /library/" });
        return;
      }
      const r = await denoiseFile(file, MEDIA_DIR, opts.amount);
      sendJSON(res, 200, { src: "/media/" + encodeURIComponent(r.name), name: r.name, duration: r.duration, channels: r.channels, cached: r.cached });
    } catch (e) { sendJSON(res, 500, { error: String(e.message || e) }); }
    return;
  }

  /* API: 〔帮我修好〕 (JJ, P3) — POST {src} starts a job (or joins the one running for that
     file) → {job, status, progress, phase}; GET /api/repair/job?id= → the same, with result {src, name, kind, duration,
     preparation, encoder?, …file details} once done, or error {code}; POST /api/repair/cancel?id= stops it. The new MP4
     is written into media/; the original is never touched. Swapping it into the project is the editor's job
     (MediaLib.swapMedia, one undo step), as montclip_repair_media does for agents. */
  if (p === "/api/repair" && req.method === "POST") {
    if (!HAS_FFMPEG) { sendJSON(res, 400, ffmpegMissingBody()); return; }
    let opts;
    try { opts = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { sendJSON(res, 400, { error: "body must be JSON {src}" }); return; }
    const file = resolveSrc(opts.src);
    if (!file) { sendJSON(res, 404, { error: "src must name an existing file under /media/ or /library/" }); return; }
    sendJSON(res, 200, repairJobs.start(file, async ({ signal, onProgress }) => {
      const r = await MakeEditable.makeEditable(file, { outDir: MEDIA_DIR, signal, onProgress });
      const name = path.basename(r.file);
      const out = { src: "/media/" + encodeURIComponent(name), name, kind: "video", duration: r.duration, preparation: r.preparation, ...(r.encoder ? { encoder: r.encoder } : {}) };
      return { ...infoForEntry(await probeFile(r.file), out), ...out };
    }));
    return;
  }
  if (p === "/api/repair/job" && req.method === "GET") {
    const j = repairJobs.get(url.searchParams.get("id"));
    if (!j) { sendJSON(res, 404, { error: "no such repair job" }); return; }
    sendJSON(res, 200, j);
    return;
  }
  if (p === "/api/repair/cancel" && req.method === "POST") {
    const j = repairJobs.cancel(url.searchParams.get("id"));
    if (!j) { sendJSON(res, 404, { error: "no such repair job" }); return; }
    sendJSON(res, 200, j);
    return;
  }

  /* API: lengths the agent read for files that had none (QQ, #152 review): POST {updates:[{id, src, duration?,
     durationFrom?, durationUnknown?}]}. With an editor open they go to it (SSE "media-backfill"): it puts them into the
     project it has open, an unsaved step included, and saves once — the agent no longer writes over that step. With
     none open they are merged onto the project on disk here, as a PUT would write it. → {via:"editor"|"server", changed?} */
  if (p === "/api/media-backfill" && req.method === "POST") {
    let body;
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { sendJSON(res, 400, { error: "body must be JSON {updates}" }); return; }
    const updates = body && Array.isArray(body.updates) ? body.updates.filter((u) => u && typeof u.id === "string" && typeof u.src === "string").slice(0, 2000) : null;
    if (!updates) { sendJSON(res, 400, { error: "updates must be a list of {id, src, duration | durationUnknown}" }); return; }
    if (sseClients.size) { broadcast("media-backfill", JSON.stringify({ updates })); sendJSON(res, 200, { via: "editor", editors: sseClients.size }); return; }
    try {
      const cur = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8").replace(new RegExp("^\\uFEFF"), ""));
      const prevRev = cur.revision || 0;
      const changed = MediaLib.applyBackfill(cur, updates);
      if (changed) {
        cur.revision = prevRev + 1;
        projects.saveOpen(cur, { projectId: projects.peekActive(), expectedRevision: prevRev });
        broadcast("change");
      }
      sendJSON(res, 200, { via: "server", changed, revision: cur.revision || 0 });
    } catch (e) { sendJSON(res, 500, { error: String(e.message || e) }); }
    return;
  }

  /* API: SSE live-reload channel */
  if (p === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write("data: hello\n\n");
    res.montclipTabId = url.searchParams.get("tabId") || null;
    res.montclipUiToken = crypto.randomBytes(32).toString("hex");
    res.write(`event: ui-channel\ndata: ${JSON.stringify({ uiChannelToken: res.montclipUiToken })}\n\n`);
    if (embed) {
      // this connection's own id, sent only on its stream: what the page hands in with its task ticket (/api/embed/claim)
      res.montclipConn = crypto.randomBytes(16).toString("hex");
      res.write(`event: conn\ndata: ${JSON.stringify({ conn: res.montclipConn })}\n\n`);
    }
    sseClients.add(res);
    req.on("close", () => {
    sseClients.delete(res);
    if (res.montclipTask) scheduleOwnerCleanup(res.montclipConn, res.montclipTask, res.montclipTabId);
  });
    return;
  }

  /* Media files (subfolders too — relinked footage can sit in one; symlinks/junctions blocked) */
  if (p.startsWith("/media/")) {
    const rel = p.slice("/media/".length);
    if (!rel || rel.replace(/\\/g, "/").split("/").some((s) => !s || s === "." || s === "..")) {
      res.writeHead(403); res.end(); return;
    }
    const candidate = path.resolve(MEDIA_DIR, ...rel.replace(/\\/g, "/").split("/"));
    let escaped = false;
    try {
      let cur = path.resolve(MEDIA_DIR);
      if (fs.lstatSync(cur).isSymbolicLink()) escaped = true;
      for (const seg of rel.replace(/\\/g, "/").split("/")) {
        if (escaped) break;
        cur = path.join(cur, seg);
        if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) escaped = true;
      }
    } catch {}
    if (escaped) { res.writeHead(403); res.end(); return; }
    const file = resolveSafeUnderRoot(MEDIA_DIR, rel, { dataDir: DATA_DIR });
    if (!file) { res.writeHead(fs.existsSync(candidate) ? 403 : 404); res.end(); return; }
    serveFile(req, res, file, { data: true });
    return;
  }

  /* Proxies (analysis/proxies) */
  if (p.startsWith("/proxies/")) {
    const file = proxies.file(p.slice("/proxies/".length));
    if (!file) { res.writeHead(404); res.end(); return; }
    serveFile(req, res, file, { data: true });
    return;
  }

  /* Finished exports */
  if (p.startsWith("/exports/")) {
    serveFile(req, res, path.join(EXPORTS_DIR, path.basename(p)), { data: true });
    return;
  }
  /* #321: quick samples (previews/), served the same way and by name only */
  if (p.startsWith("/previews/")) {
    // the registry and work files (dot / fablecut- names) are the server's own, not samples
    const base = path.basename(p);
    if (base.startsWith(".")) { res.writeHead(404); res.end(); return; }
    serveFile(req, res, path.join(PREVIEWS_DIR, base), { data: true });
    return;
  }

  /* API: on-device transcription (asr-local.js; #70). One file at a time; the transcript is saved like a tab's.
       GET  /api/asr/status            → {model, engine, vad, asr, punct}   (asr / punct: {ready, where, missing, bad})
       POST /api/asr/transcribe {src, ranges?, again?} → {src, status, gaps, gapSeconds, skippedSegments, words, duration, speech, punctuated, spans}
                                         (ranges: [[from, to], …] file seconds — only those parts are read and added to what the
                                         file's transcript already covers; spans: what it covers now, null = the whole file) once the
                                         transcript is saved; status complete or partial (gaps: how many parts could not
                                         be read, kept with the transcript); 500 {code: ASR_FAILED} when nothing could;
                                         progress as SSE "asr" ({src, frac}); 409 {code} when busy, when the model or the
                                         engine is missing, or when cancelled. Nothing is downloaded here.
       POST /api/asr/cancel            → {cancelled} */
  if (p === "/api/asr/status" && req.method === "GET") {
    const A = asrOrNull();
    const st = A ? A.status() : { model: null, engine: { ready: false, why: asrLoadError }, vad: { ready: false }, asr: ASR_NONE, punct: ASR_NONE };
    // code: why transcription cannot run here (asr-status.js), null when it can
    sendJSON(res, 200, { ...st, code: A ? AsrStatus.code(st) : asrLoadCode });
    return;
  }
  if (p === "/api/asr/cancel" && req.method === "POST") {
    const j = asrJob.running;
    if (j) j.ac.abort();
    sendJSON(res, 200, { cancelled: !!j });
    return;
  }
  if (p === "/api/asr/transcribe" && req.method === "POST") {
    let body;
    try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { sendJSON(res, 400, { error: "the body must be JSON: {src}" }); return; }
    const src = typeof body.src === "string" ? body.src : "", file = src ? resolveSrc(src) : null;
    if (!file || !fs.existsSync(file)) { sendJSON(res, 404, { error: "no such file: " + src }); return; }
    const track = audioTrackFor(src, body.track);
    if (Number.isNaN(track)) { sendJSON(res, 400, BAD_TRACK); return; }
    // ranges: [[from, to], …] file seconds — listen only there (a long recording's clips, P8); none: the whole file
    let ranges = null;
    if (body.ranges != null) {
      const ok = Array.isArray(body.ranges) && body.ranges.length >= 1 && body.ranges.length <= 500
        && body.ranges.every((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[0] >= 0 && x[1] > x[0]);
      if (!ok) { sendJSON(res, 400, { error: "ranges must be [[from, to], …] in file seconds (1–500), each with to > from ≥ 0" }); return; }
      ranges = body.ranges.map((x) => [x[0], x[1]]);
    }
    if (asrJob.running) { sendJSON(res, 409, { code: "ASR_BUSY", error: "already transcribing " + asrJob.running.src }); return; }
    const A = asrOrNull(), st = A ? A.status() : null;
    if (!st) { sendJSON(res, 409, { code: asrLoadCode, error: "the speech engine cannot be loaded in this copy of MontClip: " + asrLoadError }); return; }
    if (!st.engine.ready || !st.vad.ready) { sendJSON(res, 409, { code: "ASR_ENGINE_MISSING", error: "the speech engine is missing from this copy of MontClip" }); return; }
    if (!st.asr.ready) { sendJSON(res, 409, { code: "ASR_MODEL_MISSING", error: "no speech model yet: the user downloads it or imports it (USB drive / a file) in the Transcript tab; MontClip never fetches it by itself", missing: st.asr.missing, bad: st.asr.bad }); return; }
    const ac = new AbortController(), job = asrJob.running = { src, ac };
    res.on("close", () => { if (!res.writableFinished) ac.abort(); });   // the page went away: stop
    let last = 0;
    try {
      const TR = require("../transcribe.js");
      // the parts of the ranges this file's transcript (of this audio track, #177) has not listened to yet (all of them with again:true), read with a
      // pad either side; only each part's core is kept (Rea on #165: no lead-in doubled a word cut at the border)
      const had = ranges ? transcripts.get(src, track) || null : null;
      const info = await probeFile(file);
      const dur = info && info.duration;
      let plan = ranges ? TR.refillPlan(body.again === true ? null : had, ranges, { pad: 1.5, duration: dur }) : null;
      if (plan && !plan.read.length && !had) plan = { read: ranges, core: ranges };   // only slivers asked for, and nothing yet: read them as asked
      if (plan && !plan.read.length) {
        sendJSON(res, 200, { src, status: TR.status(had), gaps: had.gaps.length, gapSeconds: Math.round(had.gaps.reduce((t, g) => t + g[1] - g[0], 0) * 10) / 10,
          skippedSegments: 0, words: had.words.length, duration: had.duration, speech: 0, punctuated: null, spans: had.spans || null, already: true });
        return;
      }
      // #388: the seam counts describe one finished run; an older run's counts must not outlive a new one that fails
      transcripts.removeSeams(src, track);
      const r = await A.transcribe(file, { signal: ac.signal, duration: dur, ranges: plan ? plan.read : null, track,
        onCheckpoint: (part) => {
          let add = TR.validate({ ...part, src, model: TR.DEFAULT_MODEL, created: new Date().toISOString(), gaps: part.gaps.map(g => [g.start, g.end, g.reason]) });
          if (plan) add = TR.keepIn(add, plan.core);
          transcripts.put(src, TR.mergeDocs(transcripts.get(src, track) || null, add), track);
        },
        onProgress: (frac) => { const now = Date.now(); if (now - last > 250) { last = now; broadcast("asr", JSON.stringify({ src, frac })); } } });
      let add = TR.validate({ src, model: TR.DEFAULT_MODEL, language: r.language, duration: r.duration, created: new Date().toISOString(), words: r.words,
        gaps: r.gaps.map((g) => [g.start, g.end, g.reason]), ...(r.spans ? { spans: r.spans } : {}) });
      if (r.spans && plan) add = TR.keepIn(add, plan.core);
      // what was listened to before (other clips' windows of this file) stays; a new part replaces its own stretch
      const doc = transcripts.put(src, r.spans ? TR.mergeDocs(transcripts.get(src, track) || null, add) : add, track);
      // #388: seam counts beside the transcript (<transcript>.seams.json), only once it is saved: no file = not known, never 0
      try { transcripts.putSeams(src, { v: 1, src, model: r.model, created: new Date().toISOString(), spans: plan ? plan.read : null, seams: r.seams }, track); } catch { }
      broadcast("transcript", JSON.stringify({ src }));
      const gapSeconds = Math.round(doc.gaps.reduce((t, g) => t + g[1] - g[0], 0) * 10) / 10;
      sendJSON(res, 200, { src, status: TR.status(doc), gaps: doc.gaps.length, gapSeconds, skippedSegments: r.skippedSegments, words: doc.words.length, duration: doc.duration, speech: Math.round(r.speech * 10) / 10, punctuated: r.punctuated, spans: doc.spans || null });
    } catch (e) {
      const code = e.code === "ASR_CANCELLED" || ac.signal.aborted ? "ASR_CANCELLED" : e.code || "ASR_FAILED";
      const saved = transcripts.get(src, track)
        ? path.relative(DATA_DIR, transcripts.file(src, track)).split(path.sep).join('/') : null;
      if (!res.writableEnded) sendJSON(res, /^ASR_(CANCELLED|MODEL_MISSING|ENGINE_MISSING)$/.test(code) ? 409 : 500,
        require('./tool-error').toolError({ code, status: 'incomplete', saved, error: AsrStatus.incompleteText(e, saved) }, { dataDir: DATA_DIR }));
    } finally { if (asrJob.running === job) asrJob.running = null; }
    return;
  }

  /* Library assets (supports subfolders) */
  if (p.startsWith("/library/")) {
    const file = path.normalize(path.join(LIBRARY_DIR, p.slice("/library/".length)));
    if (!file.startsWith(LIBRARY_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
    serveFile(req, res, file, { data: true });
    return;
  }

  /* Static app files: an allow-list (#281 AS.2). Only the page's own folders and the root's page files are handed out;
     the local service's code (server/), config, docs, tests, the desktop shell and, in a checkout whose data folder is
     the install folder, project.json and the rest of the user's files are not. */
  let file = p === "/" ? "/index.html" : p;
  file = path.normalize(path.join(ROOT, file));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end(); return; }
  /* run from a clone, the data folder is the app folder: what this server keeps there is never served as an app file */
  if (["reviews", "previews"].includes(path.relative(ROOT, file).split(path.sep)[0])) { res.writeHead(404); res.end(); return; }
  // the path as the file system reads it (Windows: any case, trailing dots and spaces of a name dropped)
  const parts = path.relative(ROOT, file).split(path.sep).map((s) => s.toLowerCase().replace(/[. ]+$/, ""));
  const pageFile = parts.length > 1 ? PAGE_DIRS.has(parts[0]) : PAGE_ROOT_EXT.has(path.extname(parts[0]));
  if (!pageFile) { res.writeHead(403); res.end(); return; }
  serveFile(req, res, file);
}

/* Auto-save versions of the open project while it changes (every MONTCLIP_AUTO_VERSION_MIN
   minutes at most, default 10), whoever edits it: the editor, an agent, a script. */
setInterval(() => {
  try {
    const v = history.maybeAuto();
    if (v) broadcast("versions", JSON.stringify({ project: projects.peekActive(), action: "auto" }));
  } catch { }
}, 60_000).unref();

/** Web / server mode has no Settings dialog: say at start what H.264 export will use, and how to add x264. */
async function logH264AtStart() {
  if (DESKTOP || !HAS_FFMPEG || externalFfmpeg.setup !== "server") return;
  try {
    const st = await h264Status(), ext = await externalFfmpeg.current();
    const from = { settings: "the chosen FFmpeg", env: "MONTCLIP_EXTERNAL_FFMPEG", path: "FFmpeg on PATH" }[ext.source];
    if (st.encoder) console.log(`  H.264 export : ${st.encoder}${ext.ok && st.encoder === "libx264" && from ? ` (${from})` : ""}`);
    else console.log("  H.264 export : ⚠ none. Set MONTCLIP_EXTERNAL_FFMPEG to the full path of an FFmpeg with libx264 (e.g. /usr/bin/ffmpeg) and restart.");
    if (!ext.ok && ext.code === "extEnvUnusable") console.log(`                 ${X.maskUserPath(ext.reason)}`);
  } catch { }
}

server.listen(PORT, HOST, () => {
  boundPort = server.address().port;
  writerLock.update({ port: boundPort });
  console.log(`\n  MontClip running →  http://localhost:${boundPort}\n`);
  try { reviewStore().scrubAll(); } catch { }   // a review record from before the no-words rule is cleaned now, opened project or not
  const ready = { type: "montclip-ready", origin: serverOrigin() };
  if (DESKTOP) {
    process.parentPort?.postMessage(ready);
    if (process.send) process.send(ready);
  }
  if (!["127.0.0.1", "localhost", "::1"].includes(HOST))
    console.log(`  ⚠ WARNING: HOST=${HOST} exposes the editor (and its file APIs) to the network.\n`);
  console.log(`  project file : ${PROJECT_FILE}`);
  console.log(`  media folder : ${MEDIA_DIR}`);
  console.log(`  library      : ${LIBRARY_DIR} (${LIBRARY_SUBDIRS.join(", ")})`);
  if (DATA_DIR !== APP_DIR) console.log(`  app files    : ${APP_DIR}`);
  logH264AtStart();
  console.log(`  ffmpeg       : ${HAS_FFMPEG ? "found (fast export + faststart remux on)" : "not available (real-time export only) — " + FFMPEG_MISSING}`);
  const enc = loadEncodeProfiles(true);
  console.log(`  encode prof. : ${PROFILES_FILE} (${Object.keys(enc.profiles).join(", ")} · default ${enc.default})`);
  for (const issue of enc.issues || []) console.log(`     ⚠ ${issue}`);
  console.log("");
  startExportSweep();
});

let shuttingDown = false;
/* Quitting (desktop: before-quit gives this 4 s, then kills the process): running exports are stopped — ffmpeg
   first, then their half-finished files and fablecut-XXXX folders — within 3 s; what could not be deleted is
   logged, and the process exits either way. Exported files that were not saved yet are not touched. */
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 3700).unref?.();
  stopExportSweep();
  for (const record of ownerCleanups.values()) clearTimeout(record.timer);
  ownerCleanups.clear();
  const sessions = [...exportSessions.values()];
  exportSessions.clear();
  exportJobs.shutdown();
  ownedProcesses?.stop();
  try { await Promise.all([ExportCleanup.stopSessions(sessions, { timeoutMs: 3000, log: logCleanupLeft }), ...pendingCleanups]); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref?.();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
if (DESKTOP) {
  process.parentPort?.on("message", ({ data }) => { if (data?.type === "shutdown") shutdown(); });
  process.on("message", (data) => { if (data?.type === "shutdown") shutdown(); });
  process.on("disconnect", shutdown);
}
