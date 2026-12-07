"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ROOT, makeDataDir, writeProject, readProject, startServer, startMcp } = require("./helpers");
const ProjectOps = require("../server/project-ops");
const FF = require("../server/ffmpeg-path");
const View = require("../ui-preferences");
const Events = require("../app/agent-events");
const { SRC } = require("./timeline-sandbox");

const ZH_STALE = "工程刚刚改过了，请让助手按最新内容重新整理。";
const EN_STALE = "The project changed since this plan was made. Ask the assistant to refresh and try again.";
const EN_STALE_SUGGESTION = "The project changed since this suggestion was made. Ask the assistant to refresh and try again.";

function slice(a, b) {
  const i = SRC.indexOf(a), j = SRC.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `markers not found: ${a} … ${b}`);
  return SRC.slice(i, j);
}

function seedRichProject() {
  const proj = {
    name: "直播精华包装",
    width: 1920,
    height: 1080,
    fps: 30,
    revision: 3,
    panSchema: 1,
    tracks: [
      { id: "V1", kind: "video", gain: 0, pan: 0, mute: false, solo: false },
      { id: "V2", kind: "video", gain: 0, pan: 0, mute: false, solo: false },
      { id: "V3", kind: "video", gain: 0, pan: 0, mute: false, solo: false },
      { id: "V4", kind: "video", gain: 0, pan: 0, mute: false, solo: false },
      { id: "A1", kind: "audio", gain: 0, pan: 0, mute: false, solo: false },
      { id: "A2", kind: "audio", gain: 0, pan: 0, mute: false, solo: false },
    ],
    media: [
      { id: "m_vid", name: "stream.mp4", kind: "video", src: "/media/stream.mp4", duration: 20, width: 1920, height: 1080, fps: 30 },
      { id: "m_bgm", name: "bgm.mp3", kind: "audio", src: "/media/bgm.mp3", duration: 30 },
    ],
    clips: [
      { id: "c_vid", mediaId: "m_vid", kind: "video", track: "V1", start: 0, in: 0, duration: 12, linkGroup: "lg_1", props: { scale: 1, x: 0, y: 0 } },
      { id: "c_aud", mediaId: "m_vid", kind: "audio", track: "A1", start: 0, in: 0, duration: 12, linkGroup: "lg_1", props: { volume: 1 } },
      { id: "c_sub1", kind: "text", track: "V2", start: 0.5, in: 0, duration: 3, props: { text: "大家好欢迎来到直播间", fontSize: 54, color: "#ffffff", caption: true, captionSource: { kind: "caption", sourceCaptionId: "s1" } } },
      { id: "c_sub2", kind: "text", track: "V2", start: 4.5, in: 0, duration: 3.5, props: { text: "这一把直接冲高地", fontSize: 54, color: "#ffffff", caption: true, captionSource: { kind: "caption", sourceCaptionId: "s2" } } },
      { id: "c_wrap", kind: "text", track: "V3", start: 0, in: 0, duration: 12, props: { text: "主播日常切片", fontSize: 40, color: "#ffd166" } },
      { id: "c_bgm", mediaId: "m_bgm", kind: "audio", track: "A2", start: 0, in: 0, duration: 12, props: { volume: 0.6 } },
    ],
    markers: [{ time: 2, name: "开场", color: "#4ea8de" }],
    comps: [],
  };
  return proj;
}

const SIX_OPS = [
  { op: "split", at: 4, ids: ["c_vid"] },
  { op: "updateClip", id: "c_sub2", set: { props: { text: "这波操作直接封神！", color: "#ffd166" } } },
  { op: "addClip", clip: { id: "c_title_hook", kind: "text", track: "V3", start: 4, duration: 3, props: { text: "高能名场面", fontSize: 84, textAnim: "pop" } } },
  { op: "updateClip", id: "c_vid", set: { props: { scale: 1.18, x: -40, y: 20 }, keyframes: { scale: [{ t: 0, v: 1 }, { t: 1.5, v: 1.18 }] } } },
  { op: "addMedia", media: { id: "m_sfx", name: "whoosh.mp3", kind: "audio", src: "/library/sfx/whoosh.mp3", duration: 1.2 } },
  { op: "addClip", clip: { id: "c_sfx", mediaId: "m_sfx", kind: "audio", track: "A2", start: 12.2, duration: 1.2 } },
  { op: "setTrack", id: "A2", set: { gain: -6 } },
  { op: "addTemplate", template: "lower-third-bar", id: "c_lt", compId: "comp_lt", track: "V4", start: 4, duration: 3, fields: { name: "主播小王", title: "五杀时刻" } },
];

function makeEditorWorld(baseUrl, initialDoc, projectId) {
  const project = JSON.parse(JSON.stringify(initialDoc));
  const runtime = {
    undo: [], redo: [], projectId, saveTimer: null, saving: null, saveFailed: false,
    syncSeq: 0, pendingSync: false, audioBufs: new Map(), eventLog: Events.createLog(), compGen: 0,
  };
  const state = { connected: true, gesture: false, exporting: false, binTab: "project", compCtx: null, dirtyTimeline: false, disabledTracks: new Set(), lockedTracks: new Set(), untargetedTracks: new Set(), soloId: null, soloRestore: null };
  const toasts = [];
  let confirmCalls = 0, trackUiSyncCalls = 0;
  const applyTracksFromProject = (tracks) => { project.tracks = JSON.parse(JSON.stringify(tracks || [])); };
  const serializeTracks = () => JSON.parse(JSON.stringify(project.tracks || []));
  const applyProject = (d) => {
    Object.assign(project, {
      name: d.name, width: d.width, height: d.height, fps: d.fps, revision: d.revision,
      clips: JSON.parse(JSON.stringify(d.clips || [])),
      media: JSON.parse(JSON.stringify(d.media || [])),
      tracks: JSON.parse(JSON.stringify(d.tracks || [])),
      markers: JSON.parse(JSON.stringify(d.markers || [])),
      comps: JSON.parse(JSON.stringify(d.comps || [])),
      inPoint: d.inPoint ?? null, outPoint: d.outPoint ?? null,
      captionOmissions: JSON.parse(JSON.stringify(d.captionOmissions || [])),
      lockedTracks: JSON.parse(JSON.stringify(d.lockedTracks || [])),
      disabledTracks: JSON.parse(JSON.stringify(d.disabledTracks || [])),
      untargetedTracks: JSON.parse(JSON.stringify(d.untargetedTracks || [])),
    });
    state.disabledTracks = new Set(project.disabledTracks);
    state.lockedTracks = new Set(project.lockedTracks);
    state.untargetedTracks = new Set(project.untargetedTracks);
    state.soloId = null;
    state.soloRestore = null;
  };
  const projectJSON = () => JSON.parse(JSON.stringify(project));
  const saveRequests = [];
  const env = {
    EXPORT_WORKER: false,
    MontClipEvents: Events,
    project, runtime, state,
    toast: (m) => toasts.push(m),
    confirm: () => { confirmCalls++; return true; },
    uiText: (k) => View.t("zh-CN", k),
    pruneSelection() {}, renderInspector() {},
    SeqLib: { others: () => [], activeId: () => "main", find: () => null }, seqRoot: () => project,
    reloadMediaSource() {}, renderBin() {}, scheduleOfflineCheck() {},
    fetchSaved: () => Promise.resolve(), fetchLibrary: () => Promise.resolve(), renderLibrary() {}, renderTemplatesTab() {},
    loadLibraryFonts() {}, fetchEncodeProfiles() {}, onProjectSwitched() {}, setTime() {}, syncCompCrumb() {},
    projectsOpen: () => false, pjLoad() {}, probeMissingMeta: async () => {}, renderProjectGrid() {},
    pj: { verOf: null, verDiff: new Map() }, pjDropDiffs() {},
    applyTracksFromProject, serializeTracks, applyProject, projectJSON,
    syncAllTrackDisabledUI() { trackUiSyncCalls++; },
    normalizeDisabledTracks: (arr) => Array.isArray(arr) ? [...new Set(arr.filter((x) => typeof x === "string"))].sort() : [],
    persistUndoSoon() {},
    fetch: async (u, opts) => {
      if (opts && opts.method === "PUT") saveRequests.push({ url: u, headers: opts.headers, body: JSON.parse(opts.body) });
      return fetch(baseUrl + u, opts);
    },
    setTimeout, clearTimeout, crypto,
  };
  env.scheduleSave = () => { state.dirtyTimeline = true; runtime.saving = fns.saveNow(); };
  const names = Object.keys(env);
  const fns = new Function(...names, `
    ${slice("function isTrackEnabled(", "const EDIT = MontClipEdit.create(")}
    ${slice("async function saveNow()", "async function flushSaveForClose(")}
    ${slice("function undoSnapshot()", "function defaultTrackFor(")}
    ${slice("async function syncFromServer(", "/** Populate a media entry")}
    return { undoSnapshot, pushUndo, undo, redo, undoRun, syncFromServer, saveNow, flushSave, isTrackEnabled, isTrackLocked, isTrackTargeted, withBatchId: typeof withBatchId === "function" ? withBatchId : null };
  `)(...names.map((k) => env[k]));
  return { ...fns, project, runtime, state, toasts, saveRequests, getConfirmCalls: () => confirmCalls, getTrackUiSyncCalls: () => trackUiSyncCalls };
}

const comparableState = (p) => ({
  clips: p.clips,
  media: p.media,
  tracks: p.tracks,
  markers: p.markers || [],
  comps: p.comps || [],
});

test("V1: single assistant batch with >=5 heterogeneous edits is 1 undo unit; 1 undo reverts all field-by-field and 1 redo restores all via PUT /api/project", async (t) => {
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  assert.ok(pid, "active projectId issued");
  const initialDoc = await initRes.json();
  const beforeState = JSON.parse(JSON.stringify(comparableState(initialDoc)));

  const w = makeEditorWorld(srv.base, initialDoc, pid);

  // Assistant submits >= 5 different edit types in one patch batch via PUT /api/project
  const patchRes = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
    body: JSON.stringify({ baseRevision: initialDoc.revision, ops: SIX_OPS }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(await w.syncFromServer(), true);

  // Verify all 6+ edits landed across tracks, captions, titles, keyframes, media, track gain, and template comp
  assert.equal(w.runtime.undo.length, 1, "whole batch is recorded as 1 undo unit");
  assert.ok(w.project.clips.some((c) => c.id === "c_title_hook"), "title added");
  assert.ok(w.project.clips.some((c) => c.id === "c_lt" && c.kind === "comp"), "lower-third template clip added");
  assert.equal(w.project.comps.length, 1, "lower-third comp added");
  assert.ok(w.project.media.some((m) => m.id === "m_sfx"), "SFX media added");
  assert.equal(w.project.tracks.find((tr) => tr.id === "A2").gain, -6, "track gain changed");
  assert.equal(w.project.clips.find((c) => c.id === "c_sub2").props.text, "这波操作直接封神！");
  const afterBatchState = JSON.parse(JSON.stringify(comparableState(w.project)));

  // 1 click Undo: reverts everything at once, zero confirmation popup, saves through PUT /api/project
  w.undo();
  await w.runtime.saving;
  assert.equal(w.getConfirmCalls(), 0, "zero confirmation dialogs on undo");
  assert.deepEqual(comparableState(w.project), beforeState, "1 undo restores every track, clip, caption, comp, and media item-by-item");
  assert.equal(w.runtime.undo.length, 0);
  assert.equal(w.runtime.redo.length, 1, "whole batch sits as 1 redo unit");
  assert.equal(w.saveRequests.at(-1).headers["X-FableCut-Project"], pid, "undo saved via official save channel with projectId");
  assert.deepEqual(comparableState(readProject(dir)), beforeState, "disk project.json matches pre-batch state");

  // 1 click Redo: restores the entire batch at once, saves through PUT /api/project
  w.redo();
  await w.runtime.saving;
  assert.equal(w.getConfirmCalls(), 0, "zero confirmation dialogs on redo");
  assert.deepEqual(comparableState(w.project), afterBatchState, "1 redo restores the entire batch");
  assert.equal(w.runtime.undo.length, 1);
  assert.equal(w.runtime.redo.length, 0);
  assert.deepEqual(comparableState(readProject(dir)), afterBatchState, "disk project.json matches post-batch state");
});

test("V1: multi-step assistant turn/plan coalesces into 1 undo/redo unit while manual edits stay single-step without mixing", async (t) => {
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  assert.ok(pid, "active projectId issued");
  const initialDoc = await initRes.json();
  const w = makeEditorWorld(srv.base, initialDoc, pid);

  // 1. Streamer manual edit #1
  w.pushUndo();
  w.project.clips.find((c) => c.id === "c_sub1").props.text = "主播手动改第一句";
  await w.saveNow();
  const afterManual1 = JSON.parse(JSON.stringify(comparableState(w.project)));

  // 2. Assistant executes 3 consecutive patch calls in the same turn (batchId: "turn_abc")
  let rev = w.project.revision;
  for (const op of [
    { op: "updateClip", id: "c_sub2", set: { props: { text: "助手改字幕" } } },
    { op: "addClip", clip: { id: "c_t2", kind: "text", track: "V3", start: 6, duration: 2, props: { text: "助手加小标题" } } },
    { op: "setTrack", id: "A2", set: { gain: -9 } },
  ]) {
    const r = await fetch(srv.base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
      body: JSON.stringify({ baseRevision: rev, batchId: "turn_abc", ops: [op] }),
    });
    assert.equal(r.status, 200);
    rev = (await r.json()).revision;
    await w.syncFromServer();
  }
  const afterAgentTurn = JSON.parse(JSON.stringify(comparableState(w.project)));
  assert.equal(w.runtime.undo.length, 2, "1 manual step + 1 coalesced assistant turn");

  // 3. Streamer manual edit #2
  w.pushUndo();
  w.project.clips.find((c) => c.id === "c_wrap").props.text = "主播手动改包装";
  await w.saveNow();
  const afterManual2 = JSON.parse(JSON.stringify(comparableState(w.project)));
  assert.equal(w.runtime.undo.length, 3, "manual #1 + assistant batch + manual #2 stay separate");

  // Undo #1 -> only manual #2 reverts
  w.undo(); await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), afterAgentTurn);

  // Undo #2 -> all 3 steps of assistant turn revert together in 1 click!
  w.undo(); await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), afterManual1);

  // Redo #1 -> all 3 steps of assistant turn restore together in 1 click!
  w.redo(); await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), afterAgentTurn);

  // Redo #2 -> manual #2 restores
  w.redo(); await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), afterManual2);
});

test("V2: stale baseRevision atomically rejects whole batch with 409 and plain-language message (zero partial writes, no revision/CAS terms)", async (t) => {
  // 1. In-memory ProjectOps.applyPatch atomic rejection & rollback
  const mem = seedRichProject();
  const memSnapshot = JSON.parse(JSON.stringify(mem));
  assert.throws(
    () => ProjectOps.applyPatch(mem, SIX_OPS, { baseRevision: mem.revision - 1, language: "zh-CN" }),
    (err) => err.status === 409 && err.code === "STALE_PLAN" && err.userMessage === ZH_STALE && err.message === ZH_STALE && !/revision|CAS/i.test(err.userMessage)
  );
  assert.deepEqual(mem, memSnapshot, "in-memory project has zero partial mutation on stale baseRevision");

  // Partial failure on op #5 (locked clip) also leaves zero mutation on mem
  const lockedProj = seedRichProject();
  lockedProj.clips[0].locked = true;
  const lockedBefore = JSON.parse(JSON.stringify(lockedProj));
  assert.throws(() => ProjectOps.applyPatch(lockedProj, [
    { op: "updateClip", id: "c_sub1", set: { props: { text: "不该残留的半截修改" } } },
    { op: "updateClip", id: "c_vid", set: { start: 2 } },
  ]));
  assert.deepEqual(lockedProj, lockedBefore, "failed op in the middle leaves zero partial in-memory mutation");

  // 2. Server PUT /api/project stale baseRevision -> 409, byte-for-byte unchanged file, plain-language zh/en
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  assert.ok(pid, "active projectId issued");
  const staleBase = (await initRes.json()).revision;

  // Streamer manually modifies 1 place first
  const manualDoc = readProject(dir);
  manualDoc.clips.find((c) => c.id === "c_sub1").props.text = "主播刚手动改好的字幕";
  manualDoc.revision = staleBase + 1;
  const putManual = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
    body: JSON.stringify(manualDoc),
  });
  assert.equal(putManual.status, 200);
  const rawBytesBefore = fs.readFileSync(path.join(dir, "project.json"));

  for (const [lang, expected] of [["zh-CN", ZH_STALE], ["en", EN_STALE]]) {
    const res = await fetch(srv.base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-FableCut-Project": pid, "Accept-Language": lang },
      body: JSON.stringify({ baseRevision: staleBase, ops: SIX_OPS }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, "STALE_PLAN");
    assert.equal(body.userMessage, expected);
    assert.equal(body.message, expected);
    assert.doesNotMatch(body.userMessage, /revision|CAS/i);
    assert.doesNotMatch(body.error, /revision|CAS/i);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, "project.json")), rawBytesBefore), 0, "file bytes untouched");
  }

  // 3. MCP montclip_patch_project stale baseRevision -> rejected, zero bytes written, plain-language message attached
  const mcp = await startMcp(t, dir, { MONTCLIP_PORT: String(srv.port) });
  const mcpRes = await mcp.callTool("montclip_patch_project", { baseRevision: staleBase, ops: SIX_OPS });
  assert.equal(mcpRes.isError, true);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, "project.json")), rawBytesBefore), 0, "MCP stale patch writes zero bytes");

  // 4. UI strings distinguish one-off suggestion (own.ap-stale) vs plan (own.pl-stale-plan) in English, without internal terms
  for (const [key, expectedEn] of [
    ["own.ap-stale", EN_STALE_SUGGESTION],
    ["own.pl-stale-plan", EN_STALE],
  ]) {
    assert.equal(View.t("zh-CN", key), ZH_STALE, key + " zh-CN");
    assert.equal(View.t("en", key), expectedEn, key + " en");
    assert.doesNotMatch(View.t("zh-CN", key), /revision|CAS/i);
    assert.doesNotMatch(View.t("en", key), /revision|CAS/i);
  }
});

test("Security baseline (7389445914): save channel enforces projectId, revision CAS, and non-fixed atomic temp files", async (t) => {
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  const rawBefore = fs.readFileSync(path.join(dir, "project.json"));

  // Wrong projectId is rejected 409 without touching project.json
  const wrongProj = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": "p_wrong999" },
    body: JSON.stringify({ baseRevision: 3, ops: [{ op: "updateClip", id: "c_sub1", set: { props: { text: "bad" } } }] }),
  });
  assert.equal(wrongProj.status, 409);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, "project.json")), rawBefore), 0);

  // Source check: no fixed .tmp or .mcp.tmp project writes remain in server/
  for (const f of ["server/server.js", "server/mcp-server.js", "server/projects.js", "server/undo-stacks.js"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.doesNotMatch(src, /\+\s*["']\.(?:mcp\.)?tmp["']/, `${f} must not use fixed .tmp filename`);
  }
});

test("V1: in-editor multi-step AI run (actor:'ai', shared runId) coalesces on undo stack; 1 undo and 1 redo step the whole run", async (t) => {
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const initialDoc = await initRes.json();
  const before = JSON.parse(JSON.stringify(comparableState(initialDoc)));
  const w = makeEditorWorld(srv.base, initialDoc, pid);

  const runId = "run_ai_5steps";
  const edits = [
    (p) => { p.clips.find((c) => c.id === "c_sub1").props.text = "AI 第1步改字幕"; },
    (p) => { p.clips.find((c) => c.id === "c_sub2").props.color = "#ff6b6b"; },
    (p) => { p.clips.push({ id: "c_ai_t", kind: "text", track: "V3", start: 2, duration: 2, props: { text: "AI 第3步加标题" } }); },
    (p) => { p.clips.find((c) => c.id === "c_vid").props.scale = 1.25; },
    (p) => { p.markers.push({ time: 6, name: "AI 高光点", color: "#06d6a0" }); },
  ];
  edits.forEach((mutate, idx) => {
    const snap = w.undoSnapshot();
    const evId = "ev_ai_" + (idx + 1);
    w.runtime.eventLog.append({
      id: evId, runId, step: idx + 1, capability: "montclip_patch_project", args: { step: idx + 1 },
      actor: "ai", risk: "undoable", state: "running", revisionBefore: w.project.revision, revisionAfter: null, at: new Date().toISOString(),
    });
    w.runtime.eventLog.move(evId, "has_result");
    w.runtime.eventLog.move(evId, "applied", { revision: null });
    mutate(w.project);
    w.pushUndo(snap, { eventId: evId });
  });

  assert.equal(w.runtime.undo.length, 1, "5 AI steps in one runId coalesce into 1 undo unit");
  const afterRun = JSON.parse(JSON.stringify(comparableState(w.project)));

  // 1 topbar Undo reverts all 5 AI steps and transitions all 5 events to undone
  w.undo();
  await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), before);
  assert.deepEqual(w.runtime.eventLog.list().filter((e) => e.runId === runId).map((e) => e.state), ["undone", "undone", "undone", "undone", "undone"]);
  assert.equal(w.runtime.redo.length, 1);

  // 1 topbar Redo restores all 5 AI steps at once
  w.redo();
  await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), afterRun);
  assert.equal(w.runtime.undo.length, 1);
});

function writeMonoWav(filePath, seconds, sampleRate = 8000) {
  const numSamples = Math.max(1, Math.round(seconds * sampleRate));
  const buf = Buffer.alloc(44 + numSamples, 128);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(numSamples, 40);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

test("Review #1a: HTTP PUT /api/project replaceMedia atomically rejects missing files with zero partial writes", async (t) => {
  const dir = makeDataDir(t);
  const proj = seedRichProject();
  proj.media.push({ id: "m_voice", name: "long20.wav", kind: "audio", src: "/media/long20.wav", duration: 20 });
  proj.clips.push({ id: "c_voice_late", mediaId: "m_voice", kind: "audio", track: "A2", start: 2, in: 10, duration: 8, props: { volume: 1 } });
  writeProject(dir, proj);

  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const rev0 = (await initRes.json()).revision;

  const rawBefore = fs.readFileSync(path.join(dir, "project.json"));
  const badRes = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
    body: JSON.stringify({
      baseRevision: rev0,
      ops: [
        { op: "updateClip", id: "c_sub1", set: { props: { text: "不应落盘" } } },
        { op: "replaceMedia", id: "m_voice", src: "/media/missing5.wav" },
      ],
    }),
  });
  assert.equal(badRes.status, 400);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, "project.json")), rawBefore), 0, "missing file in replaceMedia leaves project.json byte-identical");
});

test("Review #1b: HTTP PUT /api/project and MCP replaceMedia probe 5s/3s file duration with ffprobe and trim out-of-bounds clips", { skip: !FF.available("ffprobe") && "bundled ffprobe not installed" }, async (t) => {
  const dir = makeDataDir(t);
  writeMonoWav(path.join(dir, "media", "long20.wav"), 20);
  writeMonoWav(path.join(dir, "media", "short5.wav"), 5);
  const proj = seedRichProject();
  proj.media.push({ id: "m_voice", name: "long20.wav", kind: "audio", src: "/media/long20.wav", duration: 20 });
  proj.clips.push({ id: "c_voice_late", mediaId: "m_voice", kind: "audio", track: "A2", start: 2, in: 10, duration: 8, props: { volume: 1 } });
  writeProject(dir, proj);

  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const rev0 = (await initRes.json()).revision;

  const okRes = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
    body: JSON.stringify({
      baseRevision: rev0,
      ops: [{ op: "replaceMedia", id: "m_voice", src: "/media/short5.wav" }],
    }),
  });
  assert.equal(okRes.status, 200);
  const afterHttp = readProject(dir);
  const mAfterHttp = afterHttp.media.find((m) => m.id === "m_voice");
  const cAfterHttp = afterHttp.clips.find((c) => c.id === "c_voice_late");
  assert.equal(mAfterHttp.duration, 5, "HTTP replaceMedia updates media duration from probed 5s file");
  assert.ok(cAfterHttp.in < 5, `clip in (${cAfterHttp.in}) must be trimmed inside 5s file`);
  assert.ok(cAfterHttp.in + cAfterHttp.duration <= 5.05, `clip end (${cAfterHttp.in + cAfterHttp.duration}) must not run far past 5s file`);

  writeMonoWav(path.join(dir, "media", "shorter3.wav"), 3);
  const mcp = await startMcp(t, dir, { MONTCLIP_PORT: String(srv.port) });
  const mcpRes = await mcp.callTool("montclip_patch_project", {
    baseRevision: afterHttp.revision,
    ops: [{ op: "replaceMedia", id: "m_voice", src: "/media/shorter3.wav" }],
  });
  assert.ok(!mcpRes.isError, "MCP replaceMedia succeeds");
  const afterMcp = readProject(dir);
  assert.equal(afterMcp.media.find((m) => m.id === "m_voice").duration, 3, "MCP replaceMedia updates media duration to 3s");
  assert.ok(afterMcp.clips.find((c) => c.id === "c_voice_late").in < 3, "MCP replaceMedia trims clip in inside 3s");
});

test("Review #2: Undo and Redo of disabledTracks / lockedTracks / untargetedTracks rebuild runtime state Sets and UI", async (t) => {
  const dir = makeDataDir(t);
  const initial = seedRichProject();
  delete initial.disabledTracks;
  delete initial.lockedTracks;
  delete initial.untargetedTracks;
  writeProject(dir, initial);

  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const initialDoc = await initRes.json();
  const w = makeEditorWorld(srv.base, initialDoc, pid);

  assert.equal(w.isTrackEnabled("A1"), true);
  assert.equal(w.isTrackLocked("V1"), false);
  assert.equal(w.isTrackTargeted("V2"), true);

  const patchRes = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
    body: JSON.stringify({
      baseRevision: initialDoc.revision,
      ops: [{ op: "setProject", set: { disabledTracks: ["A1"], lockedTracks: ["V1"], untargetedTracks: ["V2"] } }],
    }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(await w.syncFromServer(), true);

  assert.equal(w.isTrackEnabled("A1"), false);
  assert.equal(w.isTrackLocked("V1"), true);
  assert.equal(w.isTrackTargeted("V2"), false);

  const uiCallsBeforeUndo = w.getTrackUiSyncCalls();
  w.undo();
  await w.runtime.saving;
  assert.deepEqual(w.project.disabledTracks || [], []);
  assert.deepEqual(w.project.lockedTracks || [], []);
  assert.deepEqual(w.project.untargetedTracks || [], []);
  assert.equal(w.state.disabledTracks.has("A1"), false, "undo clears A1 from state.disabledTracks");
  assert.equal(w.state.lockedTracks.has("V1"), false, "undo clears V1 from state.lockedTracks");
  assert.equal(w.state.untargetedTracks.has("V2"), false, "undo clears V2 from state.untargetedTracks");
  assert.equal(w.isTrackEnabled("A1"), true);
  assert.equal(w.isTrackLocked("V1"), false);
  assert.equal(w.isTrackTargeted("V2"), true);
  assert.ok(w.getTrackUiSyncCalls() > uiCallsBeforeUndo, "undo refreshes track UI");

  const uiCallsBeforeRedo = w.getTrackUiSyncCalls();
  w.redo();
  await w.runtime.saving;
  assert.equal(w.state.disabledTracks.has("A1"), true, "redo restores A1 in state.disabledTracks");
  assert.equal(w.state.lockedTracks.has("V1"), true, "redo restores V1 in state.lockedTracks");
  assert.equal(w.state.untargetedTracks.has("V2"), true, "redo restores V2 in state.untargetedTracks");
  assert.equal(w.isTrackEnabled("A1"), false);
  assert.equal(w.isTrackLocked("V1"), true);
  assert.equal(w.isTrackTargeted("V2"), false);
  assert.ok(w.getTrackUiSyncCalls() > uiCallsBeforeRedo, "redo refreshes track UI");
});

test("Review #3: lastBatchId only applies to explicit batchId writes and never swallows subsequent independent MCP edits", async (t) => {
  const dir = makeDataDir(t);
  writeProject(dir, seedRichProject());
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const initialDoc = await initRes.json();
  const w = makeEditorWorld(srv.base, initialDoc, pid);
  const mcp = await startMcp(t, dir, { MONTCLIP_PORT: String(srv.port) });

  // 1. Assistant turn_A writes with explicit batchId: "turn_A"
  const r1 = await mcp.callTool("montclip_patch_project", {
    baseRevision: initialDoc.revision,
    batchId: "turn_A",
    ops: [{ op: "updateClip", id: "c_wrap", set: { props: { text: "助手第一轮改角标" } } }],
  });
  assert.ok(!r1.isError);
  assert.equal(readProject(dir).lastBatchId, "turn_A");
  assert.equal(await w.syncFromServer(), true);
  assert.equal(w.runtime.undo.length, 1);

  // 2. Independent MCP call (montclip_captions {remove:true}) runs with NO editor save in between
  const r2 = await mcp.callTool("montclip_captions", { remove: true });
  assert.ok(!r2.isError);
  assert.equal(readProject(dir).lastBatchId, undefined, "non-batch MCP write must clear stale lastBatchId on disk");
  assert.equal(await w.syncFromServer(), true);
  assert.equal(w.runtime.undo.length, 2, "independent montclip_captions must NOT coalesce into turn_A");

  // 3. One Undo only restores the removed captions, keeping turn_A intact!
  w.undo();
  await w.runtime.saving;
  assert.equal(w.project.clips.filter((c) => c.props?.captionSource?.kind === "caption").length, 2, "1st undo restores removed captions");
  assert.equal(w.project.clips.find((c) => c.id === "c_wrap").props.text, "助手第一轮改角标", "1st undo does NOT revert turn_A");
  assert.equal(readProject(dir).lastBatchId, undefined, "editor save never writes stale lastBatchId");

  // 4. Second Undo reverts turn_A
  w.undo();
  await w.runtime.saving;
  assert.equal(w.project.clips.find((c) => c.id === "c_wrap").props.text, "主播日常切片", "2nd undo reverts turn_A");
});


test("Review #4 (QQ security): PUT /api/project ops shares evaluatePatch transaction gate (blocks force:true, lockedTracks removal, and invalid clip ops with zero disk writes) while preserving unlocked batch Undo", async (t) => {
  const dir = makeDataDir(t);
  const seeded = seedRichProject();
  seeded.clips.find((c) => c.id === "c_wrap").locked = true;
  seeded.lockedTracks = ["V1"];
  writeProject(dir, seeded);

  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(srv.base + "/api/projects");
  const initRes = await fetch(srv.base + "/api/project");
  const pid = initRes.headers.get("x-fablecut-project");
  const initialDoc = await initRes.json();
  const rev0 = initialDoc.revision;
  const projPath = path.join(dir, "project.json");
  const rawBefore = fs.readFileSync(projPath);
  const shaBefore = crypto.createHash("sha256").update(rawBefore).digest("hex");

  const putOps = async (payload) => {
    const r = await fetch(srv.base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-FableCut-Project": pid },
      body: JSON.stringify(payload),
    });
    return { status: r.status, body: await r.json() };
  };

  // 1a. Op-level force:true targeting locked clip -> 409 APPROVAL_REQUIRED (matches POST /api/project/patch), bytes & SHA-256 untouched
  const rForceOp = await putOps({
    baseRevision: rev0,
    ops: [{ op: "removeClip", id: "c_wrap", force: true }],
  });
  assert.equal(rForceOp.status, 409);
  assert.equal(rForceOp.body.code, "APPROVAL_REQUIRED");
  assert.equal(rForceOp.body.failedOpIndex, 0);
  assert.equal(rForceOp.body.currentRevision, rev0);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(projPath)).digest("hex"), shaBefore, "op force:true leaves project.json SHA-256 unchanged");
  assert.ok(readProject(dir).clips.some((c) => c.id === "c_wrap"), "locked clip c_wrap remains intact");

  // 1b. Request-level force:true -> 409 APPROVAL_REQUIRED, bytes untouched
  const rForceTop = await putOps({
    baseRevision: rev0,
    force: true,
    ops: [{ op: "updateClip", id: "c_sub1", set: { props: { text: "试图带force" } } }],
  });
  assert.equal(rForceTop.status, 409);
  assert.equal(rForceTop.body.code, "APPROVAL_REQUIRED");
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(projPath)).digest("hex"), shaBefore);

  // 1c. Touching locked clip without force -> 409 LOCKED, whole batch rolled back, bytes untouched
  const rLockedClip = await putOps({
    baseRevision: rev0,
    ops: [
      { op: "updateClip", id: "c_sub1", set: { props: { text: "不应落盘" } } },
      { op: "removeClip", id: "c_wrap" },
    ],
  });
  assert.equal(rLockedClip.status, 409);
  assert.equal(rLockedClip.body.code, "LOCKED");
  assert.equal(rLockedClip.body.failedOpIndex, 1);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(projPath)).digest("hex"), shaBefore);

  // 2. Clearing or removing lockedTracks via setProject -> 409 LOCKED, whole batch rejected, bytes untouched
  const rUnlockTrack = await putOps({
    baseRevision: rev0,
    ops: [
      { op: "updateClip", id: "c_sub1", set: { props: { text: "不应落盘" } } },
      { op: "setProject", set: { lockedTracks: [] } },
    ],
  });
  assert.equal(rUnlockTrack.status, 409);
  assert.equal(rUnlockTrack.body.code, "LOCKED");
  assert.equal(rUnlockTrack.body.failedOpIndex, 1);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(projPath)).digest("hex"), shaBefore);
  assert.deepEqual(readProject(dir).lockedTracks, ["V1"]);

  // 3. Transaction schema checks: updateClip unknown field, addClip missing id, and library-saving savePreset -> rejected, bytes untouched
  for (const badOps of [
    [{ op: "updateClip", id: "c_sub1", set: { unknownField: "x" } }],
    [{ op: "addClip", clip: { kind: "text", track: "V2", start: 9, duration: 2, props: { text: "no id" } } }],
    [{ op: "savePreset", name: "sneaky", fx: [] }],
  ]) {
    const rBad = await putOps({ baseRevision: rev0, ops: badOps });
    assert.equal(rBad.status, 400);
    assert.equal(rBad.body.code, "INVALID_PATCH");
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(projPath)).digest("hex"), shaBefore);
  }

  // 4. Positive: normal unlocked clips on unlocked tracks via PUT /api/project {ops, baseRevision, batchId} succeed and Undo reverts in 1 step
  const w = makeEditorWorld(srv.base, initialDoc, pid);
  const beforeUnlocked = JSON.parse(JSON.stringify(comparableState(w.project)));
  const rOk = await putOps({
    baseRevision: rev0,
    batchId: "turn_unlocked_ok",
    ops: [
      { op: "updateClip", id: "c_sub1", set: { props: { text: "合法改动字幕1" } } },
      { op: "addClip", clip: { id: "c_sub_extra", kind: "text", track: "V2", start: 8.5, duration: 2, props: { text: "合法新增字幕" } } },
    ],
  });
  assert.equal(rOk.status, 200);
  assert.equal(rOk.body.ok, true);
  assert.equal(readProject(dir).lastBatchId, "turn_unlocked_ok");
  assert.equal(await w.syncFromServer(), true);
  assert.equal(w.runtime.undo.length, 1, "unlocked batch coalesces into 1 undo unit");
  assert.equal(w.project.clips.find((c) => c.id === "c_sub1").props.text, "合法改动字幕1");
  assert.ok(w.project.clips.some((c) => c.id === "c_sub_extra"));

  w.undo();
  await w.runtime.saving;
  assert.deepEqual(comparableState(w.project), beforeUnlocked, "1 Undo reverts the entire unlocked batch");
});
