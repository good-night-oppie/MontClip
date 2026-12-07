"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const EditOps = require("../edit-ops");
const MediaLib = require("../media-lib");
const ProjectOps = require("../server/project-ops");
const { evaluatePatch } = require("../server/patch-transaction");
const { makeDataDir, readProject, seedProject, startMcp, startServer } = require("./helpers");

function makeTinyMp4(file, color, freq, duration = 2) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync(require("../server/ffmpeg-path").path("ffmpeg"), [
    "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=30:d=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:d=${duration}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    "-c:a", "aac", "-b:a", "96k",
    file,
  ], { stdio: "ignore" });
  if (r.status !== 0) {
    // Fallback synthetic bytes if ffmpeg is unavailable in minimal environments
    fs.writeFileSync(file, Buffer.from(`synthetic-mp4-${color}-${freq}-${duration}-${crypto.randomUUID()}`));
    return false;
  }
  return true;
}

const projectDuration = (doc) =>
  Math.max(0, ...(doc.clips || []).map((c) => (+c.start || 0) + (+c.duration || 0)));

test("V1: duplicateToOverlay places an exact-timing copy on an upper video overlay track without lengthening project duration", async (t) => {
  const baseDoc = seedProject({
    revision: 1,
    tracks: [
      { id: "V3", kind: "video" },
      { id: "V2", kind: "video" },
      { id: "V1", kind: "video" },
      { id: "A1", kind: "audio" },
      { id: "A2", kind: "audio" },
    ],
    media: [{ id: "m_main", name: "stream.mp4", kind: "video", src: "/media/stream.mp4", duration: 60, width: 1920, height: 1080 }],
    clips: [
      { id: "c_intro", mediaId: "m_main", kind: "video", track: "V1", start: 0, in: 0, duration: 4, props: { volume: 0 }, linkGroup: "lg_1" },
      { id: "c_intro_l", mediaId: "m_main", kind: "audio", track: "A1", start: 0, in: 0, duration: 4, props: { audioChannel: 0, pan: -1 }, linkGroup: "lg_1" },
      { id: "c_mid", mediaId: "m_main", kind: "video", track: "V1", start: 4, in: 20, duration: 4, props: { volume: 0, scale: 1 }, keyframes: { opacity: [{ t: 0, v: 1 }] }, linkGroup: "lg_2" },
      { id: "c_mid_l", mediaId: "m_main", kind: "audio", track: "A1", start: 4, in: 20, duration: 4, props: { audioChannel: 0, pan: -1 }, linkGroup: "lg_2" },
      { id: "c_outro", mediaId: "m_main", kind: "video", track: "V1", start: 8, in: 40, duration: 4, props: { volume: 0 }, linkGroup: "lg_3" },
    ],
  });

  // 1) Pure EditOps.forDoc duplicateToOverlay: lands on V2, keeps start=4, in=20, duration=4, project duration=12
  const doc1 = structuredClone(baseDoc);
  const E1 = EditOps.forDoc(doc1, { uid: () => "ov1" });
  assert.equal(typeof E1.duplicateToOverlay, "function", "EditOps exposes duplicateToOverlay");
  const res1 = E1.duplicateToOverlay([doc1.clips.find((c) => c.id === "c_mid")]);
  assert.equal(Array.isArray(res1.created) && res1.created.length, 1);
  const copy1 = res1.created[0];
  assert.notEqual(copy1.id, "c_mid");
  assert.equal(copy1.track, "V2");
  assert.equal(copy1.start, 4);
  assert.equal(copy1.in, 20);
  assert.equal(copy1.duration, 4);
  assert.equal(projectDuration(doc1), 12, "project total duration must not increase");
  assert.equal(copy1.unlinked, true, "overlay copy stays independent of main track audio stems");
  assert.equal(copy1.linkGroup, undefined);
  E1.relinkClips();
  assert.equal(copy1.linkGroup, undefined, "reload relinkClips never steals stems onto the overlay copy");
  assert.equal(doc1.clips.find((c) => c.id === "c_mid").linkGroup, doc1.clips.find((c) => c.id === "c_mid_l").linkGroup);

  // 2) When V2 is occupied and V3 is locked, duplicateToOverlay creates sequential V4 without lengthening duration
  const doc2 = structuredClone(baseDoc);
  doc2.clips.push({ id: "c_v2_busy", kind: "text", mediaId: null, track: "V2", start: 5, duration: 2, props: { text: "Banner" } });
  doc2.lockedTracks = ["V3"];
  const notes = ProjectOps.applyPatch(doc2, [{ op: "duplicateToOverlay", id: "c_mid" }], { uid: () => "ov2" });
  assert.ok(notes.notes[0].includes("V4"), `expected V4 in note, got ${notes.notes[0]}`);
  const copy2 = doc2.clips.find((c) => c.track === "V4");
  assert.ok(copy2, "created clip on new sequential overlay track V4");
  assert.equal(copy2.start, 4);
  assert.equal(copy2.in, 20);
  assert.equal(copy2.duration, 4);
  assert.equal(projectDuration(doc2), 12);
  assert.equal(doc2.tracks[0].id, "V4");

  // 3) REST /api/project/patch & MCP montclip_patch_project parity + UI single-step Undo/Redo symmetry
  const dir = makeDataDir(t, structuredClone(baseDoc));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const restRes = await fetch(base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 1, ops: [{ op: "duplicateToOverlay", id: "c_mid" }] }),
  });
  assert.equal(restRes.status, 200);
  const restJson = await restRes.json();
  assert.equal(restJson.ok, true);
  assert.equal(restJson.revision, 2);
  const afterRest = readProject(dir);
  assert.equal(projectDuration(afterRest), 12);
  assert.equal(afterRest.clips.filter((c) => c.track === "V2" && c.start === 4 && c.in === 20 && c.duration === 4).length, 1);

  // Check UI single-step Undo/Redo symmetry via timeline-sandbox world
  const { world, clip } = require("./timeline-sandbox");
  const w = world({
    trackIds: ["V2", "V1", "A1"],
    clips: [
      clip("v1", "V1", 4, 4, { in: 10 }),
      clip("busy", "V2", 4, 4, { in: 0 }),
      clip("end", "V1", 8, 4, { in: 14 }),
    ],
    selected: ["v1"],
  });
  assert.equal(typeof w.duplicateSelectedToOverlay, "function", "UI exposes duplicateSelectedToOverlay");
  w.duplicateSelectedToOverlay();
  assert.equal(w.calls.undo, 1, "recorded as a single undo step");
  const createdOverlay = w.project.clips.find((c) => c.track === "V3");
  assert.ok(createdOverlay, "UI created V3 when V2 was occupied");
  assert.equal(createdOverlay.start, 4);
  assert.equal(createdOverlay.in, 10);
  assert.equal(createdOverlay.duration, 4);
  assert.equal(projectDuration(w.project), 12);
  w.undo();
  assert.equal(w.project.clips.some((c) => c.track === "V3"), false, "single Undo removes overlay copy");
  assert.equal(w.TRACKS.some((tr) => tr.id === "V3"), false, "single Undo removes auto-created V3 track");
  w.redo();
  assert.equal(w.TRACKS.some((tr) => tr.id === "V3"), true, "Redo restores V3 track");
  assert.equal(w.project.clips.some((c) => c.track === "V3" && c.start === 4 && c.in === 10 && c.duration === 4), true, "Redo restores overlay copy");
});

test("V2: lockedTracks and protected hiddenTracks atomically reject add/modify/delete/split/replace/overlay-into-protected batches with unchanged bytes and revision", async (t) => {
  const initial = seedProject({
    revision: 3,
    tracks: [
      { id: "V3", kind: "video" },
      { id: "V2", kind: "video" },
      { id: "V1", kind: "video" },
      { id: "A1", kind: "audio" },
    ],
    lockedTracks: ["V1"],
    hiddenTracks: ["V2"],
    media: [{ id: "m1", name: "rec.mp4", kind: "video", src: "/media/rec.mp4", duration: 30 }],
    clips: [
      { id: "c_locked", mediaId: "m1", kind: "video", track: "V1", start: 0, in: 0, duration: 6, props: {} },
      { id: "c_hidden", kind: "text", mediaId: null, track: "V2", start: 1, duration: 4, props: { text: "Protected overlay" } },
      { id: "c_free", kind: "text", mediaId: null, track: "V3", start: 0, duration: 3, props: { text: "Editable" } },
    ],
  });

  const dir = makeDataDir(t, initial);
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_NO_AUTOSTART: "1", MONTCLIP_NO_FS_WATCH: "1" });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const projectFile = path.join(dir, "project.json");
  const baselineBytes = fs.readFileSync(projectFile);

  const forbiddenBatches = [
    // Add onto locked V1 or protected hidden V2 (preceded by a valid edit on V3 to verify whole-batch rollback!)
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "addClip", clip: { id: "c_new1", kind: "text", track: "V1", start: 6, duration: 2, props: { text: "x" } } }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "addClip", clip: { id: "c_new2", kind: "text", track: "V2", start: 6, duration: 2, props: { text: "x" } } }],
    // Update on locked V1 or protected hidden V2, or move free clip into V1/V2
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "updateClip", id: "c_locked", set: { duration: 4 } }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "updateClip", id: "c_hidden", set: { props: { text: "Tampered" } } }],
    [{ op: "updateClip", id: "c_free", set: { track: "V2" } }],
    // Delete on locked V1 or protected hidden V2
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "removeClip", id: "c_locked" }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "removeClip", id: "c_hidden" }],
    // Split targeting locked V1 or protected hidden V2
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "split", at: 2, ids: ["c_locked"] }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "split", at: 2, tracks: ["V2"] }],
    // Replace track on locked V1 or protected hidden V2
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "replaceTrack", track: "V1", clips: [] }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "replaceTrack", track: "V2", clips: [] }],
    // duplicateToOverlay targeting locked V1 or protected hidden V2
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "duplicateToOverlay", id: "c_free", track: "V1" }],
    [{ op: "updateClip", id: "c_free", set: { start: 0.5 } }, { op: "duplicateToOverlay", id: "c_free", track: "V2" }],
  ];

  for (const ops of forbiddenBatches) {
    const evalRes = evaluatePatch(readProject(dir), { projectId, baseRevision: 3, ops });
    assert.equal(evalRes.ok, false, `evaluatePatch should reject ${JSON.stringify(ops)}`);
    assert.equal(evalRes.code, "LOCKED", `expected LOCKED for ${JSON.stringify(ops)}, got ${evalRes.code}: ${evalRes.message}`);

    const putRes = await fetch(base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
      body: JSON.stringify({ projectId, baseRevision: 3, ops }),
    });
    assert.equal(putRes.status, 409);
    const putBody = await putRes.json();
    assert.equal(putBody.code, "LOCKED");
    assert.equal(putBody.currentRevision, 3);

    if (ops.every((item) => item.op !== "split")) {
      const restRes = await fetch(base + "/api/project/patch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, baseRevision: 3, ops }),
      });
      assert.equal(restRes.status, 409);
      const restBody = await restRes.json();
      assert.equal(restBody.code, "LOCKED");
      assert.equal(restBody.currentRevision, 3);
    }

    const mcpRes = await mcp.request("tools/call", {
      name: "montclip_patch_project",
      arguments: { baseRevision: 3, ops },
    });
    assert.equal(mcpRes.result.isError, true);
    assert.equal(mcpRes.result.structuredContent.code, "LOCKED");

    assert.equal(Buffer.compare(fs.readFileSync(projectFile), baselineBytes), 0, "project.json bytes must stay 100% unchanged");
    assert.equal(readProject(dir).revision, 3, "revision must not advance");
  }

  // Attempting to strip hiddenTracks via setProject in transaction is also rejected as LOCKED
  const stripHidden = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { baseRevision: 3, ops: [{ op: "setProject", set: { hiddenTracks: [] } }] },
  });
  assert.equal(stripHidden.result.isError, true);
  assert.equal(stripHidden.result.structuredContent.code, "LOCKED");
  assert.equal(Buffer.compare(fs.readFileSync(projectFile), baselineBytes), 0);
});

test("V3: same-name heterogeneous media disambiguation, one-step relink preserving cuts/effects, realpath escape defense, and stale baseRevision 409 guard", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc396-src-"));
  const links = [];
  t.after(() => {
    for (const l of links) { try { fs.unlinkSync(l); } catch {} }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const camAFile = path.join(scratch, "camA", "output.mp4");
  const camBFile = path.join(scratch, "camB", "output.mp4");
  const outsideFile = path.join(scratch, "outside-secret", "output.mp4");
  makeTinyMp4(camAFile, "red", 440, 3);
  makeTinyMp4(camBFile, "blue", 880, 5);
  makeTinyMp4(outsideFile, "green", 660, 2);

  const dir = makeDataDir(t, seedProject({ revision: 1, media: [], clips: [] }));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_NO_AUTOSTART: "1", MONTCLIP_NO_FS_WATCH: "1" });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // 1) Import two same-named heterogeneous files ("output.mp4") from camA and camB
  const impA = await mcp.callTool("montclip_import_media", { path: camAFile });
  const impB = await mcp.callTool("montclip_import_media", { path: camBFile });
  assert.equal(impA.isError, false, impA.text);
  assert.equal(impB.isError, false, impB.text);

  const afterImp = readProject(dir);
  assert.equal(afterImp.media.length, 2);
  const [mA, mB] = afterImp.media;
  assert.notEqual(mA.id, mB.id, "distinct mediaId assigned");
  assert.notEqual(mA.src, mB.src, "non-colliding controlled /media/ relative paths");
  assert.ok(mA.src.startsWith("/media/") && mB.src.startsWith("/media/"));
  assert.ok(mA.sha256 && mB.sha256 && mA.sha256 !== mB.sha256, "distinct content digests stored");

  // Strict mediaId resolution — never fuzzy match by bare name
  const fakeClipA = { id: "c1", kind: "video", mediaId: mA.id, name: "output.mp4" };
  const fakeClipB = { id: "c2", kind: "video", mediaId: mB.id, name: "output.mp4" };
  const fakeClipMissing = { id: "c3", kind: "video", mediaId: "m_nonexistent", name: "output.mp4" };
  assert.equal(MediaLib.resolveClipMedia(afterImp, fakeClipA)?.id, mA.id);
  assert.equal(MediaLib.resolveClipMedia(afterImp, fakeClipB)?.id, mB.id);
  assert.equal(MediaLib.resolveClipMedia(afterImp, fakeClipMissing), null, "never fall back to bare name when mediaId does not match");
  assert.equal(
    MediaLib.autoRelinkPick({ ...mA, size: 1000 }, [{ src: mB.src, name: "output.mp4", size: 1000, score: 150, sha256: mB.sha256 }]),
    null,
    "autoRelinkPick refuses same-name/same-size file when content sha256 differs"
  );

  // 2) Build rich timeline (active sequence + secondary sequence + comp + keyframes + fx + captions) referencing mA and mB
  const richDoc = readProject(dir);
  richDoc.clips = [
    {
      id: "v_a", mediaId: mA.id, kind: "video", track: "V1", start: 0, in: 0.5, duration: 2,
      props: { scale: 1.25, cropL: 10, brightness: 110 },
      keyframes: { scale: [{ t: 0, v: 1 }, { t: 2, v: 1.25, ease: "ease-out" }] },
    },
    {
      id: "a_a", mediaId: mA.id, kind: "audio", track: "A1", start: 0, in: 0.5, duration: 2,
      props: { audioChannel: 0, pan: 0 },
      fx: [{ type: "eq", low: 2, mid: 0, high: 1 }],
    },
    { id: "v_b", mediaId: mB.id, kind: "video", track: "V2", start: 0.5, in: 1, duration: 1.5, props: { scale: 0.5, x: 300, y: -150 } },
    { id: "cap_1", mediaId: null, kind: "text", track: "V3", start: 0.2, duration: 1.6, props: { caption: true, text: "精彩反应" } },
  ];
  richDoc.sequences = [
    { id: "seq_main", name: "Main" },
    {
      id: "seq_short", name: "Short", width: 1080, height: 1920, fps: 30,
      clips: [{ id: "v_a_short", mediaId: mA.id, kind: "video", track: "V1", start: 1, in: 0.2, duration: 1.8, props: { rotation: 5 } }],
    },
  ];
  richDoc.sequence = "seq_main";
  richDoc.comps = [
    {
      id: "comp_pip", name: "PiP", width: 1920, height: 1080, duration: 3,
      clips: [{ id: "v_a_comp", mediaId: mA.id, kind: "video", track: "V1", start: 0, in: 0.4, duration: 2, props: { opacity: 0.9 } }],
    },
  ];
  richDoc.revision = (richDoc.revision || 0) + 1;
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(richDoc, null, 2));
  const clipsBeforeJson = JSON.stringify({ clips: richDoc.clips, sequences: richDoc.sequences, comps: richDoc.comps });

  // Move mA's file inside media/ into a nested subfolder
  const oldDiskPath = path.join(dir, "media", decodeURIComponent(mA.src.slice("/media/".length)));
  const movedRel = "reorganized/day2/camA_moved.mp4";
  const newDiskPath = path.join(dir, "media", ...movedRel.split("/"));
  fs.mkdirSync(path.dirname(newDiskPath), { recursive: true });
  fs.renameSync(oldDiskPath, newDiskPath);

  // 3) Security Constraint 1: reject .., absolute outside path, Windows drive path, and symlink/junction escape with 400/403 and ZERO host path/username leak
  const junctionLink = path.join(dir, "media", "escaped-link");
  fs.symlinkSync(path.dirname(outsideFile), junctionLink, "junction");
  links.push(junctionLink);

  const projectFile = path.join(dir, "project.json");
  const bytesBeforeAttacks = fs.readFileSync(projectFile);
  const revBeforeAttacks = richDoc.revision;
  const userName = (() => { try { return os.userInfo().username; } catch { return ""; } })();

  const badTargets = [
    "/media/../../outside-secret/output.mp4",
    "/media/%2e%2e/%2e%2e/outside-secret/output.mp4",
    "../outside-secret/output.mp4",
    outsideFile,
    "C:\\Windows\\System32\\drivers\\etc\\hosts",
    "D:/outside-secret/output.mp4",
    "/media/escaped-link/output.mp4",
  ];
  for (const badSrc of badTargets) {
    const r = await fetch(base + "/api/media/relink", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, baseRevision: revBeforeAttacks, mediaId: mA.id, src: badSrc }),
    });
    assert.ok(r.status === 400 || r.status === 403, `expected 400/403 for ${badSrc}, got ${r.status}`);
    const text = await r.text();
    assert.equal(text.includes(dir), false, `response leaked data dir for ${badSrc}: ${text}`);
    assert.equal(text.includes(scratch), false, `response leaked scratch dir for ${badSrc}: ${text}`);
    if (userName && userName.length >= 3) {
      assert.equal(text.toLowerCase().includes(userName.toLowerCase()), false, `response leaked username for ${badSrc}: ${text}`);
    }
    assert.equal(Buffer.compare(fs.readFileSync(projectFile), bytesBeforeAttacks), 0, "project.json untouched after rejected escape");
  }

  // Also ensure MCP relinkMedia and GET /media/ refuse the junction escape
  const mcpEscape = await mcp.callTool("montclip_patch_project", {
    baseRevision: revBeforeAttacks,
    ops: [{ op: "relinkMedia", id: mA.id, src: "/media/escaped-link/output.mp4" }],
  });
  assert.equal(mcpEscape.isError, true, "MCP relinkMedia must also refuse junction escape");
  const staticEscape = await fetch(base + "/media/escaped-link/output.mp4");
  assert.ok(staticEscape.status === 403 || staticEscape.status === 404, "GET /media/ must refuse junction escape");
  try { fs.unlinkSync(junctionLink); } catch {}

  // 4) Valid one-step relink via POST /api/media/relink
  const okRelink = await fetch(base + "/api/media/relink", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: revBeforeAttacks, mediaId: mA.id, src: "/media/" + movedRel }),
  });
  assert.equal(okRelink.status, 200, await okRelink.clone().text());
  const relinkBody = await okRelink.json();
  assert.equal(relinkBody.ok, true);
  assert.equal(relinkBody.revision, revBeforeAttacks + 1);
  assert.equal(fs.existsSync(projectFile + ".tmp"), false, "no fixed .tmp file left");

  const afterRelink = readProject(dir);
  assert.equal(afterRelink.revision, revBeforeAttacks + 1);
  const mAAfter = afterRelink.media.find((m) => m.id === mA.id);
  assert.equal(mAAfter.id, mA.id, "mediaId preserved");
  assert.equal(mAAfter.src, "/media/" + movedRel, "src updated to relocated file");
  assert.equal(
    JSON.stringify({ clips: afterRelink.clips, sequences: afterRelink.sequences, comps: afterRelink.comps }),
    clipsBeforeJson,
    "all clip cuts, in/out points, keyframes, effects, captions, sequences, and comps remain 100% intact"
  );
  // Relinked file is playable/servable via /media/
  const serveMoved = await fetch(base + mAAfter.src);
  assert.equal(serveMoved.status, 200);
  await serveMoved.arrayBuffer();

  // 5) Security Constraint 2: stale baseRevision returns HTTP 409 without overwriting concurrent UI save; wrong projectId returns 409
  const uiSaved = readProject(dir);
  uiSaved.revision = afterRelink.revision + 1;
  uiSaved.clips.push({ id: "c_ui_autosave", mediaId: null, kind: "text", track: "V3", start: 2, duration: 1, props: { text: "UI AutoSave" } });
  const uiPut = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify(uiSaved),
  });
  assert.equal(uiPut.status, 200);
  const bytesAfterUiSave = fs.readFileSync(projectFile);

  const staleRelink = await fetch(base + "/api/media/relink", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: afterRelink.revision, mediaId: mA.id, src: "/media/" + movedRel }),
  });
  assert.equal(staleRelink.status, 409, "stale baseRevision must return 409 Conflict");
  const staleJson = await staleRelink.json();
  assert.equal(staleJson.code, "CONFLICT");
  assert.equal(Buffer.compare(fs.readFileSync(projectFile), bytesAfterUiSave), 0, "concurrent UI save must NOT be overwritten");

  const wrongProjRelink = await fetch(base + "/api/media/relink", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId: "proj_wrong_id", baseRevision: uiSaved.revision, mediaId: mA.id, src: "/media/" + movedRel }),
  });
  assert.equal(wrongProjRelink.status, 409, "mismatched projectId must return 409 Conflict");
  assert.equal((await wrongProjRelink.json()).code, "PROJECT_CHANGED");
  assert.equal(Buffer.compare(fs.readFileSync(projectFile), bytesAfterUiSave), 0);
});

test("V2/V3 serialization & root-junction defense: UI projectJSON preserves sha256 and hiddenTracks; root media junction escape is blocked", async (t) => {
  // 1) Verify app/app.js projectJSONHere serializes media.sha256 and project.hiddenTracks without dropping them
  const appSrc = fs.readFileSync(path.join(__dirname, "..", "app", "app.js"), "utf8");
  assert.match(appSrc, /const hidden = normalizeDisabledTracks\(project\.hiddenTracks\);/);
  assert.match(appSrc, /if \(hidden\.length\) out\.hiddenTracks = hidden;/);
  assert.equal(MediaLib.INFO_KEYS.includes("sha256"), true, "MediaLib.INFO_KEYS includes sha256 so projectJSONHere keeps it");

  // 2) Direct MediaLib.relinkMedia unit verification
  const doc = {
    media: [{ id: "m_1", name: "output.mp4", kind: "video", src: "/media/output.mp4", duration: 10, sha256: "aaa" }],
    clips: [{ id: "c_1", mediaId: "m_1", kind: "video", track: "V1", start: 2, in: 1, duration: 3, keyframes: { x: [{ t: 0, v: 10 }] } }],
  };
  const clipSnap = JSON.stringify(doc.clips);
  const relinked = MediaLib.relinkMedia(doc, "m_1", "/media/sub/output.mp4", { size: 2048, duration: 10, width: 1280, height: 720, sha256: "aaa" });
  assert.equal(relinked.media.id, "m_1");
  assert.equal(relinked.media.src, "/media/sub/output.mp4");
  assert.equal(relinked.media.sha256, "aaa");
  assert.equal(JSON.stringify(doc.clips), clipSnap);

  // 3) Root media/ folder replaced with a junction to outside directory is also rejected with 403 and zero path leak
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc396-rootj-"));
  const dir = makeDataDir(t, seedProject({
    revision: 2,
    media: [{ id: "m_r", name: "output.mp4", kind: "video", src: "/media/output.mp4", duration: 2 }],
    clips: [],
  }));
  const mediaDir = path.join(dir, "media");
  fs.writeFileSync(path.join(scratch, "output.mp4"), "outside-secret-bytes");
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  fs.rmSync(mediaDir, { recursive: true, force: true });
  fs.symlinkSync(scratch, mediaDir, "junction");
  t.after(() => {
    try { fs.unlinkSync(mediaDir); } catch {}
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const res = await fetch(base + "/api/media/relink", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 2, mediaId: "m_r", src: "/media/output.mp4" }),
  });
  assert.equal(res.status, 403);
  const txt = await res.text();
  assert.equal(txt.includes(scratch), false);
  assert.equal(txt.includes(dir), false);
  assert.equal(readProject(dir).revision, 2);
  try { fs.unlinkSync(mediaDir); } catch {}
  fs.mkdirSync(mediaDir, { recursive: true });
});

test("POST_PATCH_OPS stays scoped to 6 clip ops (5 baseline + duplicateToOverlay) as an exact subset of 58-op PUT_PATCH_OPS", () => {
  const serverPath = require.resolve("../server/server");
  process.env.MONTCLIP_EXPORTS_ONLY = "1";
  let POST_PATCH_OPS, PUT_PATCH_OPS;
  try {
    delete require.cache[serverPath];
    ({ POST_PATCH_OPS, PUT_PATCH_OPS } = require("../server/server"));
  } finally {
    delete process.env.MONTCLIP_EXPORTS_ONLY;
    delete require.cache[serverPath];
  }
  assert.equal(Array.isArray(POST_PATCH_OPS), true);
  assert.equal(Array.isArray(PUT_PATCH_OPS), true);
  assert.equal(Object.isFrozen(POST_PATCH_OPS), true);
  assert.equal(Object.isFrozen(PUT_PATCH_OPS), true);
  assert.notEqual(POST_PATCH_OPS, PUT_PATCH_OPS);
  const postSet = new Set(POST_PATCH_OPS);
  const putSet = new Set(PUT_PATCH_OPS);
  assert.equal(POST_PATCH_OPS.length, postSet.size, "POST_PATCH_OPS has no duplicate entries");
  assert.equal(PUT_PATCH_OPS.length, putSet.size, "PUT_PATCH_OPS has no duplicate entries");
  assert.equal(POST_PATCH_OPS.length, 6, "POST_PATCH_OPS stays narrowed to 5 baseline clip ops + duplicateToOverlay");
  assert.equal(PUT_PATCH_OPS.length, 58, "PUT_PATCH_OPS has 57 baseline ops + duplicateToOverlay");
  assert.deepEqual(
    [...POST_PATCH_OPS],
    ["addClip", "updateClip", "removeClip", "replaceTrack", "replaceCaptions", "duplicateToOverlay"],
  );
  const intersection = [...putSet].filter((op) => postSet.has(op)).sort();
  assert.deepEqual(intersection, [...postSet].sort(), "POST_PATCH_OPS is a strict subset of PUT_PATCH_OPS with identical shared ops");
  assert.equal(postSet.has("duplicateToOverlay"), true);
  assert.equal(putSet.has("duplicateToOverlay"), true);
  assert.equal(postSet.has("setProject"), false);
  assert.equal(postSet.has("split"), false);
  assert.equal(putSet.has("savePreset"), false);
  assert.equal(putSet.has("saveTemplate"), false);
});

test("PUT /api/project {ops} supports duplicateToOverlay without lengthening duration and enforces lockedTracks/hiddenTracks LOCKED", async (t) => {
  const initial = seedProject({
    revision: 5,
    tracks: [
      { id: "V3", type: "video", name: "V3" },
      { id: "V2", type: "video", name: "V2" },
      { id: "V1", type: "video", name: "V1" },
      { id: "A1", type: "audio", name: "A1" },
    ],
    media: [{ id: "m_v", name: "clip.mp4", kind: "video", src: "/media/clip.mp4", duration: 20 }],
    clips: [
      { id: "c_open", mediaId: "m_v", kind: "video", track: "V1", start: 0, in: 0, duration: 4 },
      { id: "c_mid", mediaId: "m_v", kind: "video", track: "V1", start: 4, in: 2, duration: 4 },
      { id: "c_tail", mediaId: "m_v", kind: "video", track: "V1", start: 8, in: 6, duration: 4 },
    ],
  });
  const dir = makeDataDir(t, initial);
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  fs.writeFileSync(path.join(dir, "media", "clip.mp4"), "fake-mp4-bytes");
  const projectFile = path.join(dir, "project.json");
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const projDurOf = (doc) => doc.clips.reduce((mx, c) => Math.max(mx, (c.start || 0) + (c.duration || 0)), 0);

  // Positive case: PUT /api/project { projectId, baseRevision, ops: [{ op: "duplicateToOverlay" }] }
  const putOk = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({
      projectId,
      baseRevision: 5,
      ops: [{ op: "duplicateToOverlay", id: "c_mid" }],
    }),
  });
  assert.equal(putOk.status, 200);
  const putOkBody = await putOk.json();
  assert.equal(putOkBody.ok, true);
  assert.equal(putOkBody.revision, 6);
  const afterDup = readProject(dir);
  assert.equal(projDurOf(afterDup), 12, "project total duration stays 12s");
  const v2Copies = afterDup.clips.filter((c) => c.track === "V2");
  assert.equal(v2Copies.length, 1);
  assert.notEqual(v2Copies[0].id, "c_mid");
  assert.equal(v2Copies[0].start, 4);
  assert.equal(v2Copies[0].in, 2);
  assert.equal(v2Copies[0].duration, 4);
  assert.equal(v2Copies[0].unlinked, true);

  // Verify POST /api/project/patch stays narrowed and rejects project-level setProject with 409 INVALID_PATCH
  const postOutOfScope = await fetch(base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId,
      baseRevision: 6,
      ops: [{ op: "setProject", set: { lockedTracks: ["V2"], hiddenTracks: ["V3"] } }],
    }),
  });
  assert.equal(postOutOfScope.status, 409);
  assert.equal((await postOutOfScope.json()).code, "INVALID_PATCH");

  // Configure lockedTracks & hiddenTracks through PUT /api/project {ops}
  const lockSetup = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({
      projectId,
      baseRevision: 6,
      ops: [
        { op: "addClip", clip: { id: "c_v3_seed", kind: "text", track: "V3", start: 0, duration: 2, props: { text: "seed" } } },
        { op: "setProject", set: { lockedTracks: ["V2"], hiddenTracks: ["V3"] } },
      ],
    }),
  });
  assert.equal(lockSetup.status, 200);
  const lockedBytes = fs.readFileSync(projectFile);
  assert.equal(readProject(dir).revision, 7);

  // Negative 1: target track in lockedTracks -> 409 LOCKED, zero bytes/revision mutated
  const putLocked = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({
      projectId,
      baseRevision: 7,
      ops: [{ op: "duplicateToOverlay", id: "c_open", track: "V2" }],
    }),
  });
  assert.equal(putLocked.status, 409);
  const putLockedBody = await putLocked.json();
  assert.equal(putLockedBody.code, "LOCKED");
  assert.equal(Buffer.compare(fs.readFileSync(projectFile), lockedBytes), 0, "lockedTracks refusal leaves project.json bytes untouched");
  assert.equal(readProject(dir).revision, 7);

  // Negative 2: target track in hiddenTracks -> 409 LOCKED, zero bytes/revision mutated
  const putHidden = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({
      projectId,
      baseRevision: 7,
      ops: [{ op: "duplicateToOverlay", id: "c_tail", track: "V3" }],
    }),
  });
  assert.equal(putHidden.status, 409);
  const putHiddenBody = await putHidden.json();
  assert.equal(putHiddenBody.code, "LOCKED");
  assert.equal(Buffer.compare(fs.readFileSync(projectFile), lockedBytes), 0, "hiddenTracks refusal leaves project.json bytes untouched");
  assert.equal(readProject(dir).revision, 7);
});


test("server/server.js and server/mcp-server.js contain zero hashFileSync and evaluateServerPatch matches baseline SHA-256 byte-for-byte", () => {
  const crypto = require("node:crypto");
  const root = path.join(__dirname, "..");
  const serverSrc = fs.readFileSync(path.join(root, "server", "server.js"), "utf8");
  const mcpSrc = fs.readFileSync(path.join(root, "server", "mcp-server.js"), "utf8");
  const pathsSrc = fs.readFileSync(path.join(root, "server", "paths.js"), "utf8");
  assert.equal(serverSrc.includes("hashFileSync"), false, "server/server.js must not reference hashFileSync");
  assert.equal(mcpSrc.includes("hashFileSync"), false, "server/mcp-server.js must not reference hashFileSync");
  assert.equal(pathsSrc.includes("hashFileSync"), false, "server/paths.js must not define or export hashFileSync");
  const pathsMod = require("../server/paths");
  assert.equal(typeof pathsMod.hashFile, "function", "server/paths.js exports async hashFile");
  assert.equal(pathsMod.hashFileSync, undefined, "hashFileSync is not exported");

  const startMarker = "  const evaluateServerPatch = async (current, patchArgs, allowedOps) => {";
  const endMarker = "\n  if (p === \"/api/project/patch\" && req.method === \"POST\") {";
  const sIdx = serverSrc.indexOf(startMarker);
  const eIdx = serverSrc.indexOf(endMarker, sIdx);
  assert.equal(sIdx >= 0 && eIdx > sIdx, true, "located evaluateServerPatch function in server/server.js");
  const fnText = serverSrc.slice(sIdx, eIdx);
  const fnSha256 = crypto.createHash("sha256").update(fnText).digest("hex");
  assert.equal(
    fnSha256,
    "481d340a2bbbd7ce18b5ea974914b86905cb67c26a3dd4e327aabc012c084e6c",
    "evaluateServerPatch matches main (a5ba38c8 / 5e8fb855) byte-for-byte"
  );
});

test("async hashFile caches repeated reads, invalidates on same-size in-place overwrite, and never runs on addClip patch gate", async (t) => {
  const crypto = require("node:crypto");
  const { hashFile } = require("../server/paths");
  const dir = makeDataDir(t, seedProject({
    revision: 1,
    media: [{ id: "m_big", name: "big.mp4", kind: "video", src: "/media/big.mp4", duration: 10 }],
    clips: [],
  }));
  const mediaDir = path.join(dir, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const target = path.join(mediaDir, "big.mp4");

  // 64 KiB payload (> 8 KiB sample threshold so streaming path is exercised)
  const bufA = Buffer.alloc(65536, 0x41);
  bufA.write("HEAD-V1", 0);
  bufA.write("TAIL-V1", bufA.length - 16);
  fs.writeFileSync(target, bufA);
  const expectedA = crypto.createHash("sha256").update(bufA).digest("hex");

  let streamCount = 0;
  const origCreateReadStream = fs.createReadStream;
  fs.createReadStream = function (...args) {
    if (String(args[0]).endsWith("big.mp4")) streamCount++;
    return origCreateReadStream.apply(this, args);
  };
  try {
    const h1 = await hashFile(target);
    assert.equal(h1, expectedA);
    assert.equal(streamCount, 1, "first >8KiB hashFile streams from disk");

    const h2 = await hashFile(target);
    assert.equal(h2, expectedA);
    assert.equal(streamCount, 1, "second hashFile hits 256-entry LRU cache with 0 full-file stream reads");

    // Overwrite in-place with identical byte length (65536) and force identical mtime
    const stBefore = fs.statSync(target);
    const bufB = Buffer.alloc(65536, 0x41);
    bufB.write("HEAD-V2", 0);
    bufB.write("TAIL-V2", bufB.length - 16);
    fs.writeFileSync(target, bufB);
    fs.utimesSync(target, stBefore.atime, stBefore.mtime);
    const expectedB = crypto.createHash("sha256").update(bufB).digest("hex");
    assert.notEqual(expectedA, expectedB);

    const h3 = await hashFile(target);
    assert.equal(h3, expectedB, "4 KiB head/tail sample + ctimeNs invalidates cache despite identical size and mtime");
    assert.equal(streamCount, 2);
  } finally {
    fs.createReadStream = origCreateReadStream;
  }

  // Verify POST /api/project/patch { op: "addClip" } succeeds without reading/hashing the media file
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const patchRes = await fetch(base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId,
      baseRevision: 1,
      ops: [{ op: "addClip", clip: { id: "c_added", mediaId: "m_big", kind: "video", track: "V1", start: 0, in: 0, duration: 4 } }],
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.ok, true);
  assert.equal(readProject(dir).clips.length, 1);
  assert.equal(readProject(dir).media[0].sha256, undefined, "patch gate never backfills sha256 on addClip");
});

test("UI decouples hiddenTracks shield button from lockedTracks/disabledTracks and guards Inspector clip lock", () => {
  const root = path.join(__dirname, "..");
  const appSrc = fs.readFileSync(path.join(root, "app", "app.js"), "utf8");
  const cssSrc = fs.readFileSync(path.join(root, "style.css"), "utf8");
  assert.match(appSrc, /function isTrackExplicitlyLocked\(id\)/);
  assert.match(appSrc, /function isTrackHiddenProtected\(id\)/);
  assert.match(appSrc, /class="track-protect-btn/);
  assert.match(appSrc, /head\.classList\.toggle\("hidden-protected", hiddenProt\)/);
  assert.match(appSrc, /head\.classList\.toggle\("locked", explicitLock\)/);
  assert.match(appSrc, /head\.classList\.toggle\("disabled", manualOff\)/);
  assert.match(cssSrc, /\.track-protect-btn\.active/);
  assert.match(cssSrc, /\.track-head\.hidden-protected/);
});
