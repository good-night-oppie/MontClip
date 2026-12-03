/* Desktop host for the existing editor and compositor. No renderer Node API. */
"use strict";
const { app, BrowserWindow, dialog, session, utilityProcess, ipcMain, safeStorage, Notification, shell } = require("electron");
const path = require("node:path");
const crypto = require("node:crypto");
const { createStore, allowed: settingsAllowed } = require("./view-settings");
const { nativeText, languageOf } = require("./native-text");
const { dataDirInUse, exitedAtStart, startFailureBox } = require("./startup-failure");
const { transcribeEnabled } = require("./features");
const { createCloseController } = require("./close-controller");
const External = require("../server/external-ffmpeg");
const { nonCanonicalApi } = require("../server/api-path");
const Capabilities = require("../capabilities");
const HostEmbed = require("../host-embed");   // ?host=cindy: the built-in assistant's requests are refused   // risk levels are fixed here; the page gets a read-only copy
const fs = require("node:fs");
let worker, win, stopping = false, closing = false, workerExited = false, flvImports = null, flvShutdown = null;
const smoke = !app.isPackaged && process.argv.includes("--montclip-smoke");
const faultTest = smoke && (process.argv.includes("--close-crash") ? "crash" : process.argv.includes("--close-timeout") ? "timeout" : null);

app.enableSandbox();
// Linux: the system keyring for the saved AI key, unless the user chose a --password-store (desktop/password-store.js).
{ const store = require("./password-store").passwordStoreSwitch(); if (store) app.commandLine.appendSwitch("password-store", store); }
app.setName("MontClip");
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => { if (win && !win.isDestroyed()) { win.restore(); win.focus(); } });
app.on("web-contents-created", (_, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-navigate", (event) => event.preventDefault());
});

async function start() {
  const token = crypto.randomBytes(32).toString("hex");
  const pageSecret = crypto.randomBytes(32).toString("hex");   // who the editor page is, for /api/review/ (QQ, #328): the server gets it in its environment, only this window's requests carry it
  const mainSecret = crypto.randomBytes(32).toString("hex");   // #321: who may make the server send a review sample — this process only, after the streamer's click (never on any page request)
  const env = { ...process.env, PORT: "0", HOST: "127.0.0.1", MONTCLIP_DESKTOP: "1",
    MONTCLIP_SESSION_TOKEN: token, MONTCLIP_REVIEW_PAGE_SECRET: pageSecret, MONTCLIP_REVIEW_MAIN_SECRET: mainSecret, MONTCLIP_DATA_DIR: path.join(app.getPath("userData"), "workspace") };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  // The server runs only the FFmpeg shipped in resources/ffmpeg once packaged
  // (see ffmpeg-path.js); development keeps MONTCLIP_FFMPEG* or vendor/.
  // the user's own FFmpeg (H.264 export only): chosen in Settings, stored here, read by the server
  env.MONTCLIP_EXTERNAL_FFMPEG_SETTINGS = path.join(app.getPath("userData"), "external-ffmpeg.json");
  delete env.MONTCLIP_FFMPEG_PACKAGED;
  // on-device transcription (#70): the user's downloaded or imported speech models
  env.MONTCLIP_ASR_MODELS_DIR = path.join(app.getPath("userData"), "asr-models");
  if (app.isPackaged) {
    delete env.MONTCLIP_FFMPEG;
    delete env.MONTCLIP_FFPROBE;
    env.MONTCLIP_FFMPEG_PACKAGED = "1";
    env.MONTCLIP_FFMPEG_DIR = path.join(process.resourcesPath, "ffmpeg");
    // the speech engine and the VAD (and, in the 完整版 package, the models) are in the package
    env.MONTCLIP_ASR_DIR = path.join(process.resourcesPath, "asr");
    // the FLV import runs prepareMedia here in the main process: the same FFmpeg, never PATH
    delete process.env.MONTCLIP_FFMPEG;
    delete process.env.MONTCLIP_FFPROBE;
    process.env.MONTCLIP_FFMPEG_PACKAGED = "1";
    process.env.MONTCLIP_FFMPEG_DIR = env.MONTCLIP_FFMPEG_DIR;
  }
  flvImports = require("./flv-import").createFlvImports({ mediaDir: path.join(env.MONTCLIP_DATA_DIR, "media") });
  // another MontClip (the one in Cindy) editing this data folder: say so, instead of a service that "stopped"
  const inUse = dataDirInUse(env.MONTCLIP_DATA_DIR, require("../server/writer-lock").holder);
  if (inUse) throw inUse;
  worker = utilityProcess.fork(path.join(__dirname, "..", "server", "server.js"), [], { env, stdio: "pipe" });
  worker.once("exit", () => { workerExited = true; });
  let startErr = "";   // what the server said before it was ready (the last 8 KB): why it stopped, if it does
  worker.stdout?.on("data", (data) => { if (!app.isPackaged) process.stdout.write(data); });
  worker.stderr?.on("data", (data) => { if (startErr !== null) startErr = (startErr + data).slice(-8192); if (!app.isPackaged) process.stderr.write(data); });
  const origin = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Object.assign(new Error("serviceStartTimeout"), { textKey: "serviceStartTimeout" })), 30000);
    // stderr may still be arriving when the process is reported gone: read it a moment later
    worker.once("exit", () => { clearTimeout(timeout); setTimeout(() => reject(exitedAtStart(startErr)), 100); });
    worker.on("message", (msg) => {
      if (msg?.type !== "montclip-ready" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(msg.origin)) return;
      clearTimeout(timeout); startErr = null; resolve(msg.origin);
    });
  });
  /* #321 (ADR #341): the review sender. The server hands over one request body at a time; this process holds the key, decides whether it may
     go (the streamer's box, or the owner's dev-side switch) and makes the one HTTPS call (desktop/review-sender.js). */
  const reviewSender = require("./review-sender").createReviewSender({ root: app.getPath("userData"), safeStorage, env: process.env, isPackaged: app.isPackaged, smoke });
  worker.postMessage({ type: "review-switch", on: reviewSender.switch.get().on });
  worker.on("message", async (msg) => {
    if (msg?.type === "review-cancel" && typeof msg.reviewId === "string") { reviewSender.cancel(msg.reviewId); return; }
    if (msg?.type !== "review-send" || typeof msg.reqId !== "string") return;
    let result;
    try { result = await reviewSender.send({ reviewId: msg.reviewId, agent: msg.agent === true, body: msg.body }); } catch { result = { ok: false, reason: "FAILED" }; }
    try { worker.postMessage({ type: "review-sent", reqId: msg.reqId, result }); } catch { }
  });
  /* the engine, asked by this process for a check it is about to confirm: the page's and this process's secrets (the session token too) */
  const engine = (method, p, body) => new Promise((resolve) => {
    const u = new URL(p, origin), data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = require("node:http").request({ hostname: "127.0.0.1", port: Number(u.port), path: u.pathname + u.search, method,
      headers: { "X-MontClip-Session": token, "X-MontClip-Page": pageSecret, "X-MontClip-Main": mainSecret, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { } resolve({ status: res.statusCode, json: j }); });
    });
    req.on("error", () => resolve({ status: 0, json: null }));
    req.end(data || undefined);
  });
  const ses = session.fromPartition("persist:montclip");
  ses.setPermissionRequestHandler((_, __, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  const local = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
  // The shell shows one of the workspace's own files in its folder: a name under exports/ or media/ or library/ of this
  // data dir, nothing else; the page never learns a path. (browser shell: no bridge — the buttons stay disabled / absent)
  const workspaceFile = (src) => {
    let p; try { p = decodeURIComponent(String(src || "").split("?")[0]); } catch { return null; }
    const [root, rel] = p.startsWith("/exports/") ? [path.join(env.MONTCLIP_DATA_DIR, "exports"), p.slice(9)]
      : p.startsWith("/media/") ? [path.join(env.MONTCLIP_DATA_DIR, "media"), p.slice(7)]
      : p.startsWith("/library/") ? [path.join(env.MONTCLIP_DATA_DIR, "library"), p.slice(9)] : [null, null];
    // subfolders are normal (media/archive/a.mp4, library/svg/x.svg); the prefix check below stops ".." escaping
    if (!root || !rel) return null;
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(path.normalize(root + path.sep))) return null;
    try {
      // Reject junctions/symlinks at the allowed root and every descendant, not just lexical traversal.
      let current = root;
      if (fs.lstatSync(current).isSymbolicLink()) return null;
      for (const part of path.relative(root, file).split(path.sep)) {
        current = path.join(current, part);
        if (fs.lstatSync(current).isSymbolicLink()) return null;
      }
      const realRoot = fs.realpathSync(root), realFile = fs.realpathSync(file);
      if (!realFile.startsWith(realRoot + path.sep)) return null;
      return fs.statSync(realFile).isFile() ? realFile : null;
    } catch { return null; }
  };
  // Native save receipts stay in this process. The page can only repeat the original export src.
  const savedExports = new Map();
  const rememberSavedExport = (copy, saved) => savedExports.set('/exports/' + encodeURIComponent(path.basename(copy)), saved);
  ipcMain.handle("montclip:reveal", (event, src) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "REVEAL_FORBIDDEN" };
    const file = savedExports.get(src) || workspaceFile(src);
    if (!file) return { ok: false, code: "REVEAL_NOT_FOUND" };
    try { if (!fs.statSync(file).isFile()) return { ok: false, code: "REVEAL_NOT_FOUND" }; }
    catch { return { ok: false, code: "REVEAL_NOT_FOUND" }; }
    shell.showItemInFolder(file);
    return { ok: true };
  });
  ses.webRequest.onBeforeRequest((details, callback) => {
    const embedded = /^(blob:|data:)/.test(details.url);
    /* an /api/ request spelt any way but the plain one is stopped here, by the very function the server uses (server/api-path.js), so
       this process and the server can never read one path two ways (QQ, #326 review 5927365621; Deja) */
    const offPath = local(details.url) && nonCanonicalApi(details.url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, ""));
    /* only the editor window itself (its frames and dedicated workers included, the background export's hidden page is one of
       its frames) talks to this computer's server through this session. A SharedWorker or a Service Worker — and a Service
       Worker's own script — belongs to no window: its requests come with no webContentsId and are stopped here, so a page script
       cannot reach the server from somewhere that carries no page secret (QQ, #369 review 5928897982). This process's own
       requests (engine()) go over Node's http and never pass this session. */
    const fromWindow = !!(win && !win.isDestroyed() && details.webContentsId === win.webContents.id);
    callback({ cancel: (!local(details.url) && !embedded) || offPath || (local(details.url) && !fromWindow) });
  });
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    if (local(details.url)) details.requestHeaders["X-MontClip-Session"] = token;
    /* the review's page secret goes on every request the editor window itself makes to this computer's server (a hidden export page or
       anything else gets none). Not filtered by path: a filter on the raw path missed /api/%72eview/…, which the server decodes to
       /api/review/… and then read as an agent's request (QQ, #326 review 5927365621) — whatever the page asks for, it is the page. */
    if (local(details.url) && win && !win.isDestroyed() && details.webContentsId === win.webContents.id) details.requestHeaders["X-MontClip-Page"] = pageSecret;
    callback({ requestHeaders: details.requestHeaders });
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    // the editor may frame only its own origin: the hidden page a background export renders in (MontClip#263, bg-export.js);
    // that page gets the same policy and frames nothing. Workers only from the app's own files (app/ruler-worker.js,
    // app/jpeg-worker.js): a page script cannot run one from a blob: or data: address (QQ, #369)
    if (local(details.url) && (details.resourceType === "mainFrame" || details.resourceType === "subFrame")) {
      const frames = details.resourceType === "mainFrame" ? "'self'" : "'none'";
      headers["Content-Security-Policy"] = ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' blob:; worker-src 'self'; object-src 'none'; frame-src " + frames + "; base-uri 'none'; form-action 'none'"];
    }
    callback({ responseHeaders: headers });
  });
  // the exports the editor page is about to download (its own export flow, not Open in the queue); one each
  const expectedExports = new Set(), exportDownloads = new Set();   // · the export files being downloaded now
  ipcMain.on("montclip:downloads:expect", (event, name) => { if (settingsAllowed(event, win, origin) && typeof name === "string" && name.length > 0 && name.length <= 255 && !/[\\/]/.test(name)) expectedExports.add(name); });
  ses.on("will-download", (event, item, contents) => {
    // Editor-owned exports only. Native save dialog remains the user's destination choice.
    const url = item.getURL();
    if (!win || contents !== win.webContents ||
        !(url.startsWith("blob:" + origin + "/") || local(url) && new URL(url).pathname.startsWith("/exports/"))) { event.preventDefault(); return; }
    // A plain title and file name in the interface language; this session's export loses its copy once it is saved.
    // one download of an export at a time: a second of the same file while the first is open is cancelled
    if (!require("./export-downloads").attach(item, { origin, exportsDir: path.join(env.MONTCLIP_DATA_DIR, "exports"), language: languageOf(settings.get()), downloadsDir: app.getPath("downloads"),
      busy: exportDownloads, take: (n) => expectedExports.delete(n),
      onSaved: rememberSavedExport,
      // the page hears the last folder's display name only (#283, #248): worked out here, the path stays here
      folderOf: (saved) => require("./export-downloads").savedFolder(saved, { language: languageOf(settings.get()), home: app.getPath("home"), user: require("node:os").userInfo().username,
        system: Object.fromEntries(["desktop", "downloads", "videos", "documents", "music", "pictures"].map((k) => { try { return [k, app.getPath(k)]; } catch { return [k, ""]; } })) }),
      claim: async (n) => { const r = await fetch(origin + "/api/export/claim?name=" + encodeURIComponent(n), { method: "POST", headers: { "X-MontClip-Session": token } }); return r.ok && (await r.json()).fresh === true; },
      onDone: (v) => { if (win && !win.isDestroyed()) win.webContents.send("montclip:download:done", { state: v.state, name: v.name, removed: v.removed, folder: v.folder }); } })) {
      event.preventDefault();
      if (win && !win.isDestroyed()) win.webContents.send("montclip:download:done", { state: "refused", name: item.getFilename(), removed: false });
    }
  });
  win = new BrowserWindow({ width: 1280, height: 820, minWidth: 640, minHeight: 480,
    title: "MontClip", show: false, webPreferences: { session: ses, sandbox: true,
      preload: path.join(__dirname, "view-preload.js"), contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged } });
  win.removeMenu();
  /* #321 (QQ, #347 review 5909445232): a review send the streamer starts needs a real input — the last mouse button let go, or Enter / Space
     let go, that this window got from the system in the 2 s before. A page script calling montclipReview.send on its own is not a click.
     One input lets one send go. */
  let reviewGesture = 0;
  win.webContents.on("input-event", (_e, input) => {
    if (!input) return;
    const k = input.keyCode || input.key;
    if (input.type === "mouseUp" || (input.type === "keyUp" && (k === "Enter" || k === "Return" || k === "Space" || k === " "))) reviewGesture = Date.now();
  });
  const takeReviewGesture = () => { const ok = reviewGesture > 0 && Date.now() - reviewGesture <= 2000; reviewGesture = 0; return ok; };
  const settings = createStore(app.getPath("userData"));
  for (const operation of ["get", "set"]) ipcMain.on("montclip:view:" + operation, (event, value) => {
    event.returnValue = settingsAllowed(event, win, origin)
      ? settings[operation](value) : {ok:false,code:"VIEW_SETTINGS_FORBIDDEN"};
  });
  // The streamer's corrections to the 「自动出切片」 cards (desktop/corrections-store.js): on this computer only, under
  // userData; six fixed operations, no path from the page; never in the project, the MCP server or a request
  const corrections = require("./corrections-store").create({ dir: app.getPath("userData") });
  ipcMain.on("montclip:corrections:status", (event) => { event.returnValue = settingsAllowed(event, win, origin) ? corrections.status() : { ok: false, code: "CORRECTIONS_FORBIDDEN" }; });
  ipcMain.on("montclip:corrections:records", (event) => { event.returnValue = settingsAllowed(event, win, origin) ? corrections.records() : null; });
  ipcMain.on("montclip:corrections:append", (event, record) => { event.returnValue = settingsAllowed(event, win, origin) ? corrections.append(record) : { ok: false, code: "CORRECTIONS_FORBIDDEN" }; });
  ipcMain.on("montclip:corrections:undo", (event, id) => { event.returnValue = settingsAllowed(event, win, origin) ? corrections.undo(id) : { ok: false, code: "CORRECTIONS_FORBIDDEN" }; });
  ipcMain.on("montclip:corrections:setEnabled", (event, on) => { event.returnValue = settingsAllowed(event, win, origin) && typeof on === "boolean" ? corrections.setEnabled(on) : { ok: false, code: "CORRECTIONS_FORBIDDEN" }; });
  ipcMain.on("montclip:corrections:clear", (event) => { event.returnValue = settingsAllowed(event, win, origin) ? corrections.clear() : { ok: false, code: "CORRECTIONS_FORBIDDEN" }; });
  ipcMain.on("montclip:capabilities:get", (event) => {
    event.returnValue = settingsAllowed(event, win, origin)
      ? { ok: true, capabilities: Capabilities.list().map((c) => ({ name: c.name, source: c.source, risk: c.risk, summary: c.summary, schema: c.schema, limits: Capabilities.limits(c.name) })) }
      : { ok: false, code: "CAPABILITIES_FORBIDDEN" };
  });
  // read-only feature switches for the page (desktop/features.js); no channel sets them
  const features = { transcribe: transcribeEnabled({ isPackaged: app.isPackaged, argv: process.argv, env: process.env }) };
  ipcMain.on("montclip:features:get", (event) => {
    event.returnValue = settingsAllowed(event, win, origin) ? { transcribe: features.transcribe } : { transcribe: false };
  });
  // The speech model (#70; ADR 2026-11-03 local capability boundary, row 6): downloaded only here, after the streamer
  // says yes in the host's own box (sizes and sites), from the listed hosts only (asr-download.js); or imported from a
  // folder the streamer picks (a U 盘). Every file is checked against desktop/asr-manifest.json. The page passes no
  // path and no address: only which model.
  const AsrModels = require("../server/asr-models"), AsrDownload = require("../asr-download"), { asrDownloadText, asrImportTitle } = require("./asr-text");
  // the only sites a model is downloaded from (Deja, 2026-11-03), hf-mirror.com first, github.com second, and the hosts
  // GitHub's release downloads redirect to; written here, not read from a file
  const ASR_HOSTS = Object.freeze(["hf-mirror.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
  const asrStore = AsrModels.createStore({ roots: [path.join(env.MONTCLIP_ASR_DIR || path.join(__dirname, "..", "vendor", "asr"), "models")],
    userDir: env.MONTCLIP_ASR_MODELS_DIR });
  let asrBusy = null;
  app.once("before-quit", () => { if (asrBusy) asrBusy.abort(); });
  ipcMain.handle("montclip:asr:download", async (event, which) => {
    if (!settingsAllowed(event, win, origin) || !features.transcribe) return { ok: false, code: "ASR_FORBIDDEN" };
    if (which !== "asr" && which !== "punct") return { ok: false, code: "ASR_UNKNOWN_MODEL" };
    if (asrBusy) return { ok: false, code: "ASR_BUSY" };
    const t = asrDownloadText(languageOf(settings.get()), which);
    const answer = smoke ? { response: process.env.MONTCLIP_SMOKE_ASR_CONSENT === "1" ? 1 : 0 }
      : await dialog.showMessageBox(win, { type: "question", title: t.title, message: t.message, detail: t.detail, buttons: t.buttons, defaultId: 0, cancelId: 0, noLink: true });
    if (smoke) process.stdout.write("MONTCLIP_ASR_CONSENT " + JSON.stringify({ which, title: t.title, message: t.message, detail: t.detail, answered: answer.response }) + "\n");
    if (answer.response !== 1) return { ok: false, declined: true };
    asrBusy = new AbortController();
    try {
      const r = await asrStore.download(which, { signal: asrBusy.signal, hosts: ASR_HOSTS,
        fetchFile: (url, dest, o) => AsrDownload.fetchFile(url, dest, { ...o, hosts: ASR_HOSTS }),
        onProgress: (p) => { if (win && !win.isDestroyed() && p.total) win.webContents.send("montclip:asr:progress", { which, loaded: p.loaded, total: p.total }); } });
      return { ok: true, source: r.source };
    } catch (e) {
      return { ok: false, code: e.code || "ASR_DOWNLOAD_FAILED", needBytes: e.needBytes, freeBytes: e.freeBytes, drive: e.drive,
        error: e.failed ? e.failed.map((f) => f.source + ": " + f.error).join("; ") : String(e.message || e) };
    } finally { asrBusy = null; }
  });
  // v10: what the streamer chose on the transcription setup page ("local" | "later"), kept here because the page's
  // origin (a random port) changes each time MontClip opens; and whether a download stopped half-way (it opens on 「没下载完」)
  const asrChoiceFile = path.join(app.getPath("userData"), "asr-choice.json");
  ipcMain.handle("montclip:asr:choice", async (event, set) => {
    if (!settingsAllowed(event, win, origin) || !features.transcribe) return { ok: false, code: "ASR_FORBIDDEN" };
    if (set !== undefined) {
      if (!(set === "local" || set === "later")) return { ok: false, code: "ASR_BAD_CHOICE" };
      const tmp = asrChoiceFile + "." + crypto.randomUUID() + ".tmp";
      try { fs.writeFileSync(tmp, JSON.stringify({ version: 1, choice: set }), { flag: "wx" }); fs.renameSync(tmp, asrChoiceFile); }
      catch { try { fs.unlinkSync(tmp); } catch { } return { ok: false, code: "ASR_CHOICE_NOT_SAVED" }; }
    }
    let choice = null, partial = false;
    try { const j = JSON.parse(fs.readFileSync(asrChoiceFile, "utf8")); if (j && (j.choice === "local" || j.choice === "later")) choice = j.choice; } catch { }
    try { partial = fs.readdirSync(path.join(env.MONTCLIP_ASR_MODELS_DIR, ".partial")).some((f) => f.endsWith(".part")); } catch { }
    return { ok: true, choice, partial };
  });
  // 〔取消下载〕: what came stays for 「接着下载」
  ipcMain.handle("montclip:asr:cancel", async (event) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "ASR_FORBIDDEN" };
    if (asrBusy) asrBusy.abort();
    return { ok: true };
  });
  ipcMain.handle("montclip:asr:import", async (event) => {
    if (!settingsAllowed(event, win, origin) || !features.transcribe) return { ok: false, code: "ASR_FORBIDDEN" };
    if (asrBusy) return { ok: false, code: "ASR_BUSY" };
    const smokeDir = smoke && process.env.MONTCLIP_SMOKE_ASR_IMPORT;
    const pick = smokeDir ? { canceled: false, filePaths: [smokeDir] }
      : await dialog.showOpenDialog(win, { title: asrImportTitle(languageOf(settings.get())), properties: ["openDirectory"] });
    if (pick.canceled || !pick.filePaths.length) return { ok: false, cancelled: true };
    asrBusy = new AbortController();
    try {
      const r = await asrStore.importPaths(pick.filePaths);
      return { ok: true, imported: r.imported.length, already: r.already, rejected: r.rejected };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
    finally { asrBusy = null; }
  });
  // 「✨ 自动出切片」 finished while the window was not in front (P3): one local notification. The page sends a count
  // only; the words come from the shared table in the chosen language. Web notification permission stays denied.
  ipcMain.on("montclip:notify:found", (event, found) => {
    if (!settingsAllowed(event, win, origin) || !Number.isSafeInteger(found) || found < 0 || found > 1000 || !Notification.isSupported()) return;
    const View = require("../ui-preferences"), language = languageOf(settings.get());
    // a smoke never puts anything on the desktop: it reports what it would show
    if (smoke) { process.stdout.write("MONTCLIP_NOTIFY " + JSON.stringify({ title: View.t(language, "own.as-notify-title"), found }) + "\n"); return; }
    const note = new Notification({ title: View.t(language, "own.as-notify-title"), body: View.t(language, "own.as-notify-body", { found }), silent: false });
    note.on("click", () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
    note.show();
  });
  const externalFile = path.join(app.getPath("userData"), "external-ffmpeg.json");
  // the check and the file are the same routines the Cindy plugin's worker uses (external-ffmpeg.js)
  const forbidden = { ok: false, code: "EXTERNAL_FFMPEG_FORBIDDEN" };
  ipcMain.handle("montclip:ffmpeg:get", async (event) => settingsAllowed(event, win, origin) ? External.forPage(await External.savedStatus(externalFile)) : forbidden);
  ipcMain.handle("montclip:ffmpeg:choose", async (event) => {
    if (!settingsAllowed(event, win, origin)) return forbidden;
    // only a file the user picks in this dialog; nothing is searched or guessed
    const pick = await dialog.showOpenDialog(win, { title: "FFmpeg (libx264)", properties: ["openFile"],
      filters: process.platform === "win32" ? [{ name: "FFmpeg", extensions: ["exe"] }] : [] });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, code: "CANCELLED" };
    return External.forPage(await External.saveChoice(externalFile, pick.filePaths[0]));
  });
  ipcMain.handle("montclip:ffmpeg:clear", async (event) => {
    if (!settingsAllowed(event, win, origin)) return forbidden;
    return External.clearChoice(externalFile);
  });
  const paneSettings = createStore(app.getPath("userData"), {pane:true});
  for (const operation of ["get", "set"]) ipcMain.on("montclip:pane:" + operation, (event, value) => {
    event.returnValue = settingsAllowed(event, win, origin)
      ? paneSettings[operation](value) : {ok:false,code:"VIEW_SETTINGS_FORBIDDEN"};
  });
  const workspaceSettings = require('./workspace-settings').createStore(app.getPath('userData'));
  for (const operation of ['get','set','migrate']) ipcMain.on('montclip:workspace:'+operation,(event,value)=>{
    event.returnValue=settingsAllowed(event,win,origin)?workspaceSettings[operation](value):{ok:false,code:'WORKSPACE_FORBIDDEN'};
  });
  const agentSessions = require('./agent-session-store').createStore(app.getPath('userData'));
  const AgentService = require('./agent-service');
  // OpenRouter only for tests: development builds, or the main process's own launch switch (never the page)
  const agentService = AgentService.createDiskService(app.getPath('userData'),safeStorage,undefined,{providers:AgentService.testProvidersEnabled({isPackaged:app.isPackaged,argv:process.argv,env:process.env})?AgentService.ALL_PROVIDERS:AgentService.PUBLIC_PROVIDERS});
  // A private test package's one-time DeepSeek key (desktop/agent-seed.js): sealed into the connection file on the first
  // launch, then the seed is deleted. Only a packaged app has one (resources/); a development run may name one for its
  // tests with MONTCLIP_SEED_FILE. The key is never logged; the result is a code.
  {
    const AgentSeed = require('./agent-seed');
    const seedFile = app.isPackaged ? path.join(process.resourcesPath, AgentSeed.SEED_NAME) : (process.env.MONTCLIP_SEED_FILE || null);
    const seeded = seedFile ? AgentSeed.importSeed({ file: seedFile, service: agentService, encryptionAvailable: () => safeStorage.isEncryptionAvailable() }) : { code: 'NO_SEED' };
    if (smoke) process.stdout.write('MONTCLIP_SEED ' + JSON.stringify({ code: seeded.code }) + '\n');
    const say = { NO_ENCRYPTION: 'seedNoEncryption', CONFIG_FAILED: 'seedFailed', VERIFY_FAILED: 'seedFailed', VERIFY_FAILED_NOT_UNDONE: 'seedSealFailed', SEAL_FAILED_LEFTOVER: 'seedSealFailed', SEED_CONFLICT: 'seedConflict', SEED_INVALID: 'seedInvalid', NOT_DELETED: 'seedNotDeleted' }[seeded.code];
    if (say && !smoke) {
      const t = nativeText(languageOf(settings.get()));
      dialog.showMessageBox(win, { type: 'warning', title: say === 'seedConflict' || say === 'seedSealFailed' ? t.seedConflictTitle : t.seedTitle, message: t[say].replace('{file}', seeded.file || ''), buttons: [t.seedOk], defaultId: 0, noLink: true }).catch(() => {});
    }
  }
  // the 「AI 数据说明」 she read before the first request (desktop/agent-data-notice.js): two fixed operations, same guard
  const dataNotice = require('./agent-data-notice').createStore(app.getPath('userData'));
  // a development smoke (never the packaged app) has read it, in its own fresh profile, unless it tests the notice itself
  if (smoke && process.env.MONTCLIP_SMOKE_NOTICE !== 'show') dataNotice.ack(require('./agent-data-notice').NOTICE_VERSION);
  ipcMain.handle('montclip:agent:noticeGet', (event) => settingsAllowed(event, win, origin) ? dataNotice.get() : { ok: false, code: 'AGENT_FORBIDDEN' });
  // the 「AI 助手」 switch in 设置 (desktop/agent-switch.js): off, the main process refuses every request
  const agentSwitch = require('./agent-switch').createStore(app.getPath('userData'));
  ipcMain.handle('montclip:agent:switchGet', (event) => settingsAllowed(event, win, origin) ? agentSwitch.get() : { ok: false, code: 'AGENT_FORBIDDEN' });
  ipcMain.handle('montclip:agent:switchSet', (event, enabled) => settingsAllowed(event, win, origin) ? agentSwitch.set(enabled) : { ok: false, code: 'AGENT_FORBIDDEN' });
  ipcMain.handle('montclip:agent:noticeAck', (event, version) => settingsAllowed(event, win, origin) ? dataNotice.ack(version) : { ok: false, code: 'AGENT_FORBIDDEN' });
  for(const operation of ['get','configure','reset','deleteConnection','send','cancel']) ipcMain.handle('montclip:agent:'+operation,(event,value)=>{
    if(!settingsAllowed(event,win,origin))return {ok:false,code:'AGENT_FORBIDDEN'};
    // the editor inside another app (?host=cindy) has no built-in assistant: no key read, nothing sent (QQ on #219)
    if(HostEmbed.embeddedUrl(event.senderFrame&&event.senderFrame.url))return {ok:false,code:'HOST_EMBEDDED'};
    // nothing goes out with the assistant switched off, nor to DeepSeek before she has read the 「AI 数据说明」 (QQ via Deja)
    if(operation==='send'){if(!agentSwitch.get().enabled)return {ok:false,code:'AI_OFF'};if(agentService.get().provider==='deepseek'&&!dataNotice.get().accepted)return {ok:false,code:'NOTICE_REQUIRED'};}
    return agentService[operation](value);
  });
  // The AI's permission modes (P4; QQ's revision 2–4): the mode and the approvals live here, in memory (a restart is
  // back to 手动); risks come from the table in this process; Yolo only after the streamer's yes in this process's box.
  // External steps in Yolo need the AI service set up and 设置 › AI 助手 on (the switch), and one of its fixed addresses (the allowlist).
  const { yoloText } = require('./agent-mode-text');
  const agentPolicy = require('./agent-policy-host').createPolicyHost({
    language: () => languageOf(settings.get()),
    external: () => ({ enabled: agentSwitch.get().enabled === true && agentService.get().configured === true, allowlist: Object.values(AgentService.ENDPOINTS) }),
    async confirmYolo() {
      const t = yoloText(languageOf(settings.get()));
      const answer = smoke ? { response: process.env.MONTCLIP_SMOKE_YOLO_CONSENT === '1' ? 1 : 0 }
        : await dialog.showMessageBox(win, { type: 'warning', title: t.title, message: t.message, detail: t.detail, buttons: t.buttons, defaultId: 0, cancelId: 0, noLink: true });
      if (smoke) process.stdout.write('MONTCLIP_YOLO_CONSENT ' + JSON.stringify({ title: t.title, message: t.message, answered: answer.response }) + '\n');
      return answer.response === 1;
    },
  });
  /* #321: the review's switch and key (Settings), and the send — the page names a check by its id, token and hash only; this process checks
     them against the engine's prepared check before it lets that one check go (the words of the unblock box are in review-sender.js) */
  ipcMain.handle("montclip:review:switchGet", (event) => settingsAllowed(event, win, origin) ? reviewSender.switch.get() : { ok: false, code: "REVIEW_FORBIDDEN" });
  ipcMain.handle("montclip:review:switchSet", (event, on) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "REVIEW_FORBIDDEN" };
    const r = reviewSender.switch.set(on);
    if (r.ok) { try { worker.postMessage({ type: "review-switch", on: r.on }); } catch { } }
    return r;
  });
  ipcMain.handle("montclip:review:keyStatus", (event) => settingsAllowed(event, win, origin) ? reviewSender.key.status() : { ok: false, code: "REVIEW_FORBIDDEN" });
  ipcMain.handle("montclip:review:keySet", (event, value) => settingsAllowed(event, win, origin) ? reviewSender.key.set(value) : { ok: false, code: "REVIEW_FORBIDDEN" });
  ipcMain.handle("montclip:review:keyClear", (event) => settingsAllowed(event, win, origin) ? reviewSender.key.clear() : { ok: false, code: "REVIEW_FORBIDDEN" });
  ipcMain.handle("montclip:review:send", async (event, value) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "REVIEW_FORBIDDEN" };
    const v = value && typeof value === "object" ? value : {};
    const id = typeof v.reviewId === "string" && /^r_[a-f0-9]{12}$/.test(v.reviewId) ? v.reviewId : null;
    if (!id || typeof v.token !== "string" || typeof v.hash !== "string" || !/^[a-f0-9]{64}$/.test(v.hash)) return { ok: false, code: "BAD_REQUEST" };
    if (!reviewSender.switch.get().on) return { ok: false, code: "REVIEW_SEND_OFF" };
    if (!reviewSender.key.status().configured) return { ok: false, code: "NO_KEY" };
    const st = await engine("GET", "/api/review/status?id=" + encodeURIComponent(id));
    const w = st.json && st.json.willSend;
    if (st.status !== 200 || st.json.state !== "ready" || !w || st.json.sendToken !== v.token || w.hash !== v.hash) return { ok: false, code: "NOT_READY" };
    /* owner's decision 2026-11-15 (#321 6888246693): nothing is shown before a send; the streamer's own click on the check is the consent —
       a real input this window got in the 2 s before (takeReviewGesture), not a script's call.
       A request the assistant makes goes only when the permission modes say run for montclip_review to openrouter.ai (QQ, #347 review
       5909445232): approve-all is the approval card's session choice, not the auto mode; in manual and auto an external step is asked until
       then, and a review send is never asked in a card, so it is NEEDS_CLICK.
       #326: the page's own `assistant` flag is not trusted. This process cannot tell from a page message that the assistant asked (the
       assistant has no review tool yet), so the flag never takes the place of the real click: every send from the page needs it, and one the
       page says is the assistant's must in addition be allowed by the permission modes (run). */
    if (!takeReviewGesture()) return { ok: false, code: "NEEDS_CLICK" };
    if (v.assistant === true) {
      let d = null;
      try { d = agentPolicy.decide({ sessionId: "review", capability: "montclip_review", target: { kind: "origin", value: "https://" + require("../server/openrouter-review").HOST }, bytes: Number(w.videoBytes) || 0 }); } catch { }
      if (!d || d.ok !== true || d.action !== "run") return { ok: false, code: "NEEDS_CLICK" };
    }
    reviewSender.permit(id, Number(w.requests) === 2 ? 2 : 1, w.hash);
    const sent = await engine("POST", "/api/review/send", { id, token: v.token, hash: v.hash });
    reviewSender.revoke(id);
    return sent.status === 200 ? { ok: true, record: sent.json } : { ok: false, code: (sent.json && sent.json.code) || "FAILED" };
  });
  /* #326 (QQ review 5927365621; owner 2026-11-15 #321 6888246693 and 2026-11-16 6926823489): the streamer's click on 「检查这 N 秒」 is the
     consent. This process takes that real input itself (the 2 s before), has the engine make the clip, remembers the check as one she
     clicked, and sends it the moment it is ready — no box before it, no second click. The page only names the stretch; it never holds a
     token for this, and a page script's call without a real input is NEEDS_CLICK. The send itself is the same as below: switch, key,
     body check and receipt check in review-sender.js, the engine's own checks (destination, budget, record, limits) at the moment of sending. */
  const clickedChecks = new Set();
  const sendWhenReady = async (id) => {
    try {
      for (const until = Date.now() + 10 * 60 * 1000; Date.now() < until;) {   // a clicked check is remembered 10 minutes (QQ 5927365621)
        const st = await engine("GET", "/api/review/status?id=" + encodeURIComponent(id));
        const state = st.json && st.json.state;
        if (st.status !== 200 || (state !== "rendering" && state !== "ready")) return;   // cancelled, failed, expired: nothing to send
        if (state === "ready") {
          const w = st.json.willSend, tok = st.json.sendToken;
          const ok = clickedChecks.has(id) && w && typeof tok === "string" && tok && typeof w.hash === "string" && /^[a-f0-9]{64}$/.test(w.hash)
            && reviewSender.switch.get().on && reviewSender.key.status().configured;
          if (!ok) { await engine("POST", "/api/review/cancel", { id }); return; }
          reviewSender.permit(id, Number(w.requests) === 2 ? 2 : 1, w.hash);
          const sent = await engine("POST", "/api/review/send", { id, token: tok, hash: w.hash });
          reviewSender.revoke(id);
          if (sent.status !== 200) await engine("POST", "/api/review/cancel", { id });   // never left waiting as "ready"
          return;
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      await engine("POST", "/api/review/cancel", { id });
    } finally { clickedChecks.delete(id); }
  };
  ipcMain.handle("montclip:review:check", async (event, value) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "REVIEW_FORBIDDEN" };
    const body = require("./review-sender").checkRequest(value);   // the stretch, the switch's scope, recheck — nothing else from the page
    if (!body) return { ok: false, code: "BAD_REQUEST" };
    if (!reviewSender.switch.get().on) return { ok: false, code: "REVIEW_SEND_OFF" };
    if (!reviewSender.key.status().configured) return { ok: false, code: "NO_KEY" };
    if (!takeReviewGesture()) return { ok: false, code: "NEEDS_CLICK" };
    const pr = await engine("POST", "/api/review/prepare", body);
    const j = pr.json;
    if (pr.status !== 200 || !j || typeof j.reviewId !== "string") return { ok: false, code: (j && typeof j.code === "string" && j.code) || "FAILED" };
    if (j.reused === true) return { ok: true, reviewId: j.reviewId, reused: true };
    clickedChecks.add(j.reviewId);
    void sendWhenReady(j.reviewId);
    return { ok: true, reviewId: j.reviewId };
  });
  ipcMain.handle("montclip:review:unblock", async (event) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "REVIEW_FORBIDDEN" };
    const RS = require("./review-sender");
    const r = smoke ? { response: process.env.MONTCLIP_SMOKE_REVIEW_UNBLOCK === "1" ? 1 : 0 }
      : await dialog.showMessageBox(win, { type: "warning", title: RS.BOX.unblockTitle, message: RS.BOX.unblockMessage, buttons: [RS.BOX.cancel, RS.BOX.unblock], defaultId: 0, cancelId: 0, noLink: true });
    if (r.response !== 1) return { ok: false, code: "CANCELLED" };
    const u = await engine("POST", "/api/review/unblock", {});
    return u.status === 200 ? { ok: true } : { ok: false, code: "FAILED" };
  });
  ipcMain.handle('montclip:policy:get', (event) => settingsAllowed(event, win, origin) ? agentPolicy.getMode() : { ok: false, code: 'POLICY_FORBIDDEN' });
  ipcMain.handle('montclip:policy:setMode', (event, mode) => settingsAllowed(event, win, origin) ? agentPolicy.setMode(mode) : { ok: false, code: 'POLICY_FORBIDDEN' });
  ipcMain.handle('montclip:policy:decide', (event, value) => settingsAllowed(event, win, origin) ? agentPolicy.decide(value) : { ok: false, code: 'POLICY_FORBIDDEN' });
  ipcMain.handle('montclip:policy:answer', (event, value) => settingsAllowed(event, win, origin) ? agentPolicy.answer(value) : { ok: false, code: 'POLICY_FORBIDDEN' });
  // Desktop FLV import: the page hands over the file the user picked; the path is read by the preload and never
  // returned to the page. Fixed operations, same sender / frame / origin guard as the settings.
  const FLV_CODES = new Set(["FLV_NOT_FOUND", "FLV_NOT_FLV", "FLV_IMPORT_EXPIRED", "FLV_IMPORT_BUSY", "FLV_IMPORT_CANCELED", "FLV_SOURCE_CHANGED", "FLV_COPY_MISMATCH", "FLV_CLEANUP_FAILED"]);
  const { publicPreparationError } = require("../server/prepare-media");
  for (const op of ["inspect", "prepare", "status", "cancel", "finish"]) ipcMain.handle("montclip:flv:" + op, async (event, value) => {
    if (!settingsAllowed(event, win, origin)) return { ok: false, code: "FLV_FORBIDDEN" };
    try {
      if (op === "inspect") {
        // the path, or {path, id} when the page names the import to follow its progress
        const file = typeof value === "string" ? value : value && typeof value.path === "string" ? value.path : "";
        const id = value && typeof value.id === "string" && /^[0-9a-f-]{36}$/.test(value.id) ? value.id : undefined;
        if (!file) return { ok: false, code: "FLV_NOT_FOUND" };
        return { ok: true, ...(await flvImports.inspect(file, id ? { id } : {})) };
      }
      const id = value && typeof value.id === "string" ? value.id : null;
      if (!id) return { ok: false, code: "FLV_IMPORT_EXPIRED" };
      if (op === "prepare") return { ok: true, ...(await flvImports.prepare(id, { allowTranscode: value.allowTranscode === true, acceptReadable: value.acceptReadable === true, fixGaps: value.fixGaps === true })) };
      if (op === "status") return { ok: true, status: flvImports.status(id) };
      flvImports[op](id);
      return { ok: true };
    } catch (error) {
      // a converted MP4 that did not match its original: by how much, for the page to say
      return { ok: false, code: FLV_CODES.has(error.code) ? error.code : publicPreparationError(error).code, ...(error.check ? { check: error.check } : {}) };
    }
  });
  win.webContents.on("render-process-gone", () => { flvImports.shutdown().catch(() => {}); });
  win.webContents.on('render-process-gone',()=>agentService.dispose());
  win.on('closed',()=>agentService.dispose());
  for(const operation of ['get','set']) ipcMain.on('montclip:sessions:'+operation,(event,value)=>{
    event.returnValue=settingsAllowed(event,win,origin)?agentSessions[operation](value):{ok:false,code:'SESSION_FORBIDDEN'};
  });
  let rendererFault = null, prompts = 0;
  const closeController = createCloseController({
    save: (attempt) => {
      if (rendererFault || win.webContents.isDestroyed()) return false;
      return win.webContents.executeJavaScript(`typeof flushSaveForClose === 'function' && flushSaveForClose(${attempt})`);
    },
    cancel: (attempt) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed())
        return win.webContents.executeJavaScript(`typeof cancelCloseSave === 'function' && cancelCloseSave(${attempt})`);
    },
    prompt: async (reason) => {
      // in the interface language the user chose, read now (it may have changed since the window opened)
      const t = nativeText(languageOf(settings.get()));
      if (faultTest) {
        prompts++;
        process.stdout.write("MONTCLIP_CLOSE_PROMPT " + JSON.stringify({ reason, prompts, default: 0, choice: prompts === 1 ? 0 : 1,
          title: t.closeTitle, buttons: [t.closeKeepWaiting, t.closeForce] }) + "\n");
        if (prompts === 1) setTimeout(() => { win.close(); win.close(); }, 50);
        return prompts === 1 ? 0 : 1;
      }
      const result = await dialog.showMessageBox(win, { type: "warning", title: t.closeTitle, message: t.closeMessage, detail: t.closeDetail,
        buttons: [t.closeKeepWaiting, t.closeForce], defaultId: 0, cancelId: 0, noLink: true });
      return result.response;
    },
    close: () => { closing = true; win.destroy(); },
  });
  // Closing during an export asks first (× and Alt+F4 alike); 「停止导出并关闭」 goes on to the usual save-and-close,
  // and the server's shutdown in before-quit stops ffmpeg and deletes the half-finished files (export-cleanup.js).
  const ExportClose = require("./export-close");
  let exportAsking = false;
  const confirmExportClose = async () => {
    const state = await ExportClose.exportState({
      server: () => fetch(origin + "/api/export/active", { headers: { "X-MontClip-Session": token } }).then((r) => r.json()).then((j) => j.active),
      renderer: () => rendererFault || win.webContents.isDestroyed() ? null
        : win.webContents.executeJavaScript("typeof exportCloseState === 'function' ? exportCloseState() : null"),
    });
    // asked here, in the close event: a copy that cannot be deleted can still keep the window open
    return ExportClose.decideClose({ language: languageOf(settings.get()), state,
      ask: async (options) => (await dialog.showMessageBox(win, options)).response,
      deleteFiles: (files) => fetch(origin + "/api/export/delete-unsaved", { method: "POST",
        headers: { "X-MontClip-Session": token, "Content-Type": "application/json" }, body: JSON.stringify({ files }) })
        .then((r) => r.json()).catch(() => ({ deleted: [], failed: files, refused: [] })),
      openQueue: () => win.webContents.executeJavaScript("typeof openQueue === 'function' && (openQueue(), true)").catch(() => false) });
  };
  win.on("close", (event) => {
    if (closing) return;
    event.preventDefault();
    if (exportAsking) return;
    exportAsking = true;
    confirmExportClose().catch(() => true).then((go) => { exportAsking = false; if (go && !win.isDestroyed()) closeController.request(); });
  });
  win.on("closed", () => closeController.dispose());
  win.on("unresponsive", () => { rendererFault = "unresponsive"; closeController.fault(rendererFault); });
  win.on("responsive", () => { if (rendererFault === "unresponsive") rendererFault = null; });
  win.webContents.on("render-process-gone", () => { rendererFault = "crashed"; closeController.fault(rendererFault); });
  worker.on("exit", () => {
    if (stopping) return;
    // start() only runs once the app is ready, so a message box can show here
    const t = nativeText(languageOf(settings.get()));
    const options = { type: "error", title: t.serviceStoppedTitle, message: t.serviceStopped, buttons: [t.ok], noLink: true };
    // over the editor window while it is open, so the box cannot end up behind it
    if (win && !win.isDestroyed()) dialog.showMessageBox(win, options); else dialog.showMessageBox(options);
  });
  await win.loadURL(origin);
  if (faultTest) {
    if (faultTest === "crash") {
      await new Promise((resolve) => { win.webContents.once("render-process-gone", resolve); win.webContents.forcefullyCrashRenderer(); });
    } else await win.webContents.executeJavaScript("flushSaveForClose = () => new Promise(() => {}); true");
    win.close(); win.close();
    return;
  }
  if (smoke) {
    if (process.argv.includes("--agent-layout-check")) await require("./agent-layout-smoke").run(win);
    if (process.argv.includes("--sessions-check")) await require("./agent-session-smoke").run(win);
    if (process.argv.includes("--workspace-check")) await require("./workspace-smoke").run(win);
    if (process.argv.includes("--view-check")) await require("./view-smoke").run(win);
    if (process.argv.includes("--m0")) await require("./m0-smoke").run(win, origin, token, env.MONTCLIP_DATA_DIR);
    const result = await win.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 15000;
      while ((typeof project === 'undefined' || !project || !project.clips) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 50));
      const response = await fetch('/api/project');
      const doc = await response.json();
      let externalBlocked = false;
      try { await fetch('https://example.com/'); } catch { externalBlocked = true; }
      return { nodeUnavailable: typeof require === 'undefined' && typeof process === 'undefined',
        projectLoaded: Array.isArray(doc.clips), apiStatus: response.status, externalBlocked,
        compositor: typeof drawFrame === 'function', saved: await flushSaveForClose() };
    })()`);
    process.stdout.write("MONTCLIP_SMOKE " + JSON.stringify(result) + "\n");
    const pass = result.nodeUnavailable && result.projectLoaded && result.externalBlocked &&
      result.compositor && result.saved && result.apiStatus === 200;
    if (!pass) process.exitCode = 1;
    closing = true; win.close();
  } else win.show();
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (win && !win.isDestroyed() && !closing) { event.preventDefault(); win.close(); return; }
  // unfinished FLV imports remove their own files before the app goes; a second quit while it is still running waits
  if (flvImports && !flvShutdown) {
    event.preventDefault();
    const p = flvImports.shutdown().catch(() => {}).finally(() => { flvShutdown = true; app.quit(); });
    flvShutdown = p;
    return;
  }
  if (flvShutdown && flvShutdown !== true) { event.preventDefault(); return; }
  // until the service has exited: a second quit (window-all-closed right after the first) must not cut its shutdown
  // short — it stops running exports and deletes their half-finished files (export-cleanup.js)
  if (worker && !workerExited) {
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    const timer = setTimeout(() => { worker.kill(); app.quit(); }, 4000);
    worker.once("exit", () => { clearTimeout(timer); app.quit(); });
    worker.postMessage({ type: "shutdown" });
  }
});
// Electron does not consistently propagate process.exitCode through app.quit().
app.on("will-quit", (event) => { if (smoke && process.exitCode) { event.preventDefault(); app.exit(process.exitCode); } });
app.whenReady().then(start).catch(async (error) => {
  try {
    if (smoke) { console.error(error); process.exitCode = 1; }
    else {
      // the interface language from view-settings.json (Chinese when it cannot be read); the box is
      // awaited: a message box does not block, and quitting would close it at once
      let t; try { t = nativeText(languageOf(createStore(app.getPath("userData")).get())); } catch { t = nativeText("zh-CN"); }
      await dialog.showMessageBox({ type: "error", ...startFailureBox(error, t), noLink: true });
    }
  } finally {
    // quit even when the box could not be shown
    closing = true; app.quit();
  }
});
