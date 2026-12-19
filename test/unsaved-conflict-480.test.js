"use strict";
/* MontClip#480 unsaved-draft conflict protection tests (PG 7860698147 / JJ 7860678195):
 *  1. Priority reject path: live editor tab reports unsaved draft via POST /api/editor-draft
 *     -> POST /api/mobile-cut fails closed with 409 DESKTOP_UNSAVED_CHANGES + verbatim zh-CN copy,
 *     zero partial writes; after desktop saves, phone refreshes and retries successfully;
 *     SSE disconnect clears stale draft locks; older PUT draftSeq never clears a newer draft.
 *  2. Server dual-version conflict backup: POST /api/versions {action:"save_conflict"} persists
 *     both local draft L and external version X as recoverable versions and deduplicates retries.
 *  3. Real headless Chrome E2E (--headless=new, --mute-audio, isolated --user-data-dir):
 *     - Reject path in real editor (unsaved L blocks mobile cut -> save L -> refresh & retry cut).
 *     - Accept path via PUT 409 (with undo step): exact JJ zh-CN prompt & buttons, full core
 *       sequence L -> X -> click "恢复电脑这一版" (undo) -> new edit N -> save -> reload,
 *       then actually restore X, L, and N from Version history.
 *     - Accept path via SSE/poll syncFromServer() (with undo step): exact JJ zh-CN prompt & buttons,
 *       click "保留别处这一版", both L and X recoverable in Version history.
 *     - Accept path WITHOUT undo step (both PUT 409 and syncFromServer()): NO fake "恢复电脑这一版"
 *       button, verbatim no-undo zh-CN prompt, both L and X saved and recoverable.
 *     - Backup failure refusal: when save_conflict fails, editor keeps unsaved draft L intact. */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { makeDataDir, freePort, seedProject, endTree } = require("./helpers");
const { makeProfile, dropProfile, sweepLeftovers, noteCleanupError } = require("./browser-procs");
const browser = require("./find-browser").findBrowser();

const ROOT = path.join(__dirname, "..");

const MSG_REJECT_ZH = "电脑上还有没保存的改动，这次剪切没有写入。请先在电脑上保存，再在手机刷新后重试。";
const MSG_ACCEPT_UNDO_ZH = "这个项目刚在别处被改过（比如手机上），你这边还没保存的改动没有写入。两边不能同时保留：点「恢复电脑这一版」会撤掉别处刚做的修改；点「保留别处这一版」会保留现在这一版。两版都会存成可找回的版本；之后再做新的修改并保存，就不能用「重做」切回，但可到电脑的〔历史版本…〕找回另一版。";
const MSG_ACCEPT_NO_UNDO_ZH = "这个项目刚在别处被改过（比如手机上），你这边还没保存的改动没有写入。两版都会存成可找回的版本；之后再做新的修改并保存，就不能用「重做」切回，但可到电脑的〔历史版本…〕找回另一版。";
const BTN_RESTORE_ZH = "恢复电脑这一版";
const BTN_KEEP_ZH = "保留别处这一版";

function baseClips() {
  return [
    { id: "c_base", kind: "text", mediaId: null, track: "V1", start: 0, duration: 10, props: { text: "BASE_10S" } },
  ];
}

async function startEmbedded(t, clips = baseClips()) {
  const token = crypto.randomBytes(32).toString("hex");
  const port = await freePort();
  const dir = makeDataDir(t, seedProject({ name: "ConflictTest", media: [], clips }));
  const child = spawn(process.execPath, [path.join(ROOT, "server/server.js")], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      MONTCLIP_DATA_DIR: dir,
      MONTCLIP_NO_FS_WATCH: "1",
      MONTCLIP_DESKTOP: "",
      MONTCLIP_HOST: "cindy",
      MONTCLIP_EMBED_TOKEN: token,
    },
  });
  const exited = new Promise((r) => child.on("exit", r));
  t.after(async () => { endTree(child); await exited; });
  const base = `http://127.0.0.1:${port}`;
  const workerHeaders = { "X-MontClip-Session": token, "Content-Type": "application/json" };
  for (let i = 0; i < 400; i++) {
    try {
      const r = await fetch(base + "/api/project", { headers: workerHeaders });
      if (r.status === 200) break;
    } catch { }
    await new Promise((r) => setTimeout(r, 25));
  }
  const activeProjectId = (await fetch(base + "/api/projects", { headers: workerHeaders }).then((r) => r.json())).active;
  const getProject = async () => {
    const r = await fetch(base + "/api/project", { headers: workerHeaders, cache: "no-store" });
    return { status: r.status, projectId: r.headers.get("x-fablecut-project") || activeProjectId, doc: await r.json() };
  };
  const postJson = async (p, body, extraHeaders = {}) => {
    const r = await fetch(base + p, {
      method: "POST",
      headers: { ...workerHeaders, ...extraHeaders },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const getJson = async (p, extraHeaders = {}) => {
    const r = await fetch(base + p, { headers: { ...workerHeaders, ...extraHeaders }, cache: "no-store" });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const putProject = async (doc, extraHeaders = {}) => {
    const r = await fetch(base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(doc),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { base, port, token, dir, workerHeaders, getProject, postJson, getJson, putProject };
}

function openSse(base, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + "/api/events?tabId=test-tab");
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: { Cookie: `montclip_session=${token}` },
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const m = /event:\s*ui-channel\s*\ndata:\s*(\{[^\n]+\})/.exec(buf);
        if (m) {
          const uiToken = JSON.parse(m[1]).uiChannelToken;
          resolve({ uiToken, close: () => { req.destroy(); res.destroy(); } });
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function openEmbedCookie(base, token) {
  const r = await fetch(`${base}/?token=${token}`, { redirect: "manual" });
  const setCookie = r.headers.get("set-cookie") || "";
  return setCookie.split(";")[0];
}

test("priority reject path: unsaved desktop draft blocks mobile cut with verbatim zh-CN copy, zero partial writes, and succeeds after save + refresh", async (t) => {
  const s = await startEmbedded(t);
  const cookie = await openEmbedCookie(s.base, s.token);
  const pageHeaders = { Cookie: cookie, "Content-Type": "application/json" };
  const initial = await s.getProject();
  const pid = initial.projectId;
  const rev0 = initial.doc.revision || 0;

  // Open live SSE tab (like the desktop editor page)
  const sse = await new Promise((resolve, reject) => {
    const u = new URL(s.base + "/api/events?tabId=tab-1");
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Cookie: cookie } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const m = /event:\s*ui-channel\s*\ndata:\s*(\{[^\n]+\})/.exec(buf);
        if (m) resolve({ uiToken: JSON.parse(m[1]).uiChannelToken, close: () => { req.destroy(); res.destroy(); } });
      });
    });
    req.on("error", reject);
    req.end();
  });
  t.after(() => sse.close());

  // Worker or missing UI channel cannot spoof /api/editor-draft
  const spoof1 = await s.postJson("/api/editor-draft", { project: pid, dirty: true, draftSeq: 1 });
  assert.equal(spoof1.status, 403);
  const spoof2 = await fetch(s.base + "/api/editor-draft", {
    method: "POST", headers: pageHeaders, body: JSON.stringify({ project: pid, dirty: true, draftSeq: 1 }),
  });
  assert.equal(spoof2.status, 403);

  // Invalid project or missing/negative draftSeq rejected (QQ #484 item 5)
  const badSeq = await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: pid, dirty: true }),
  });
  assert.equal(badSeq.status, 400);
  const badProj = await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: "nonexistent-project-id", dirty: true, draftSeq: 1 }),
  });
  assert.equal(badProj.status, 404);

  // Desktop tab reports unsaved draft L (draftSeq = 1)
  const draftRes = await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: pid, dirty: true, baseRevision: rev0, draftSeq: 1 }),
  });
  assert.equal(draftRes.status, 200);

  // Stale dirty:false with draftSeq:0 must NOT clear draftSeq:1 (no !draftSeq short-circuit)
  const staleZeroClear = await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: pid, dirty: false, draftSeq: 0 }),
  });
  assert.equal(staleZeroClear.status, 200);
  assert.equal((await staleZeroClear.json()).dirty, true);

  // Phone attempts mobile cut -> MUST be rejected with 409 DESKTOP_UNSAVED_CHANGES & exact zh-CN message
  const cutBlocked = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: rev0, from: 2, to: 4,
  });
  assert.equal(cutBlocked.status, 409);
  assert.equal(cutBlocked.body.code, "DESKTOP_UNSAVED_CHANGES");
  assert.equal(cutBlocked.body.userMessage, MSG_REJECT_ZH);
  assert.equal(cutBlocked.body.messages["zh-CN"], MSG_REJECT_ZH);

  // Verify zero partial writes: project unchanged, zero versions created
  const afterBlocked = await s.getProject();
  assert.equal(afterBlocked.doc.revision, rev0);
  assert.deepEqual(afterBlocked.doc.clips, initial.doc.clips);
  const versBefore = await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`);
  assert.equal(versBefore.body.versions.length, 0);

  // Newer draftSeq=2 arrives; older PUT with draftSeq=1 must NOT clear draftSeq=2
  await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: pid, dirty: true, baseRevision: rev0, draftSeq: 2 }),
  });
  const docL1 = {
    ...initial.doc,
    revision: rev0 + 1,
    clips: [...initial.doc.clips, { id: "c_l1", kind: "text", mediaId: null, track: "V2", start: 0, duration: 3, props: { text: "L1" } }],
  };
  const putL1 = await s.putProject(docL1, {
    ...pageHeaders, "X-FableCut-Project": pid, "X-MontClip-Ui-Channel": sse.uiToken, "X-MontClip-Draft-Seq": "1",
  });
  assert.equal(putL1.status, 200);
  // Still dirty (draftSeq 2 > 1), so mobile cut at rev0+1 is still rejected!
  const cutStillBlocked = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: rev0 + 1, from: 2, to: 4,
  });
  assert.equal(cutStillBlocked.status, 409);
  assert.equal(cutStillBlocked.body.code, "DESKTOP_UNSAVED_CHANGES");

  // PUT without X-MontClip-Draft-Seq header must NOT clear montclipDraft (no putSeq===null short-circuit)
  const docL1NoSeq = {
    ...docL1,
    revision: rev0 + 2,
    clips: [...docL1.clips, { id: "c_l1b", kind: "text", mediaId: null, track: "V2", start: 3, duration: 1, props: { text: "L1B" } }],
  };
  const putNoSeq = await s.putProject(docL1NoSeq, {
    ...pageHeaders, "X-FableCut-Project": pid, "X-MontClip-Ui-Channel": sse.uiToken,
  });
  assert.equal(putNoSeq.status, 200);
  const cutBlockedNoSeq = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: rev0 + 2, from: 2, to: 4,
  });
  assert.equal(cutBlockedNoSeq.status, 409);
  assert.equal(cutBlockedNoSeq.body.code, "DESKTOP_UNSAVED_CHANGES");

  // Desktop saves draftSeq=2 -> clears dirty flag automatically
  const docL2 = {
    ...docL1NoSeq,
    revision: rev0 + 3,
    clips: [...docL1NoSeq.clips, { id: "c_l2", kind: "text", mediaId: null, track: "V2", start: 4, duration: 2, props: { text: "L2" } }],
  };
  const putL2 = await s.putProject(docL2, {
    ...pageHeaders, "X-FableCut-Project": pid, "X-MontClip-Ui-Channel": sse.uiToken, "X-MontClip-Draft-Seq": "2",
  });
  assert.equal(putL2.status, 200);

  // Phone refreshes and retries mobile cut at rev0+3 -> succeeds!
  const refreshed = await s.getProject();
  assert.equal(refreshed.doc.revision, rev0 + 3);
  const cutOk = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: refreshed.doc.revision, from: 2, to: 4,
  });
  assert.equal(cutOk.status, 200);
  assert.equal(cutOk.body.revision, rev0 + 4);

  // If tab reports dirty and then disconnects, dirty lock is automatically cleaned up
  await fetch(s.base + "/api/editor-draft", {
    method: "POST",
    headers: { ...pageHeaders, "X-MontClip-Ui-Channel": sse.uiToken },
    body: JSON.stringify({ project: pid, dirty: true, baseRevision: rev0 + 4, draftSeq: 3 }),
  });
  sse.close();
  await new Promise((r) => setTimeout(r, 100));
  const undoAfterClose = await s.postJson("/api/mobile-cut", cutOk.body.next);
  assert.equal(undoAfterClose.status, 200);
});

test("late/reordered editor-draft notifications never resurrect settled drafts while preserving newer edits, other projects, and other tabs (PG #480 7861796147)", async (t) => {
  const s = await startEmbedded(t);
  const cookie = await openEmbedCookie(s.base, s.token);
  const pageHeaders = { Cookie: cookie, "Content-Type": "application/json" };
  const initial = await s.getProject();
  const pidA = initial.projectId;

  // Create a second project B for cross-project isolation checks (keep A active)
  const createdB = await s.postJson("/api/projects", { action: "new", name: "Other Project B" });
  assert.equal(createdB.status, 200);
  const pidB = createdB.body.id || (createdB.body.project && createdB.body.project.id);
  assert.ok(pidB && pidB !== pidA, "project B should have distinct id");
  assert.equal((await s.postJson("/api/projects", { action: "open", id: pidA })).status, 200);

  const openTabSse = (tabId) => new Promise((resolve, reject) => {
    const u = new URL(`${s.base}/api/events?tabId=${encodeURIComponent(tabId)}`);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Cookie: cookie } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const m = /event:\s*ui-channel\s*\ndata:\s*(\{[^\n]+\})/.exec(buf);
        if (m) resolve({ uiToken: JSON.parse(m[1]).uiChannelToken, close: () => { req.destroy(); res.destroy(); } });
      });
    });
    req.on("error", reject);
    req.end();
  });
  const sse1 = await openTabSse("tab_pg_1");
  const sse2 = await openTabSse("tab_pg_2");
  t.after(() => { sse1.close(); sse2.close(); });

  const postDraft = async (uiToken, payload) => {
    const r = await fetch(s.base + "/api/editor-draft", {
      method: "POST",
      headers: { ...pageHeaders, "X-MontClip-Ui-Channel": uiToken },
      body: JSON.stringify(payload),
    });
    return { status: r.status, body: await r.json() };
  };
  const putNext = async (uiToken, projectId, draftSeq, baseRev) => {
    const cur = (await s.getProject()).doc;
    const rev = Number.isSafeInteger(baseRev) ? baseRev : (cur.revision || 0);
    return s.putProject({ ...cur, revision: rev + 1 }, {
      ...pageHeaders,
      "X-FableCut-Project": projectId,
      "X-MontClip-Ui-Channel": uiToken,
      "X-MontClip-Draft-Seq": String(draftSeq),
      "X-MontClip-Base-Revision": String(rev),
    });
  };
  const tryCutA = async () => {
    const cur = (await s.getProject()).doc;
    return s.postJson("/api/mobile-cut", {
      action: "cut", project: pidA, expectedRevision: cur.revision || 0, from: 0, to: 1,
    });
  };

  // Case 1: PUT(seq=4) arrives BEFORE delayed dirty:true(seq=4) -> must NOT resurrect draft lock
  const put4 = await putNext(sse1.uiToken, pidA, 4);
  assert.equal(put4.status, 200);
  const lateDirty4 = await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 4 });
  assert.equal(lateDirty4.status, 200);
  assert.equal(lateDirty4.body.dirty, false, "delayed dirty(4) after PUT(4) must not resurrect lock");
  const cut1 = await tryCutA();
  assert.equal(cut1.status, 200, "mobile cut allowed after PUT(4) + delayed dirty(4)");

  // Case 2: Register dirty(5) -> PUT(5) -> duplicate dirty(5) and late dirty(3) must NOT resurrect
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 5 })).body.dirty, true);
  assert.equal((await tryCutA()).status, 409);
  assert.equal((await putNext(sse1.uiToken, pidA, 5)).status, 200);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 5 })).body.dirty, false);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 3 })).body.dirty, false);
  const cut2 = await tryCutA();
  assert.equal(cut2.status, 200, "mobile cut allowed after PUT(5) + duplicate/late dirty(5/3)");

  // Case 3: Explicit clear dirty:false(6) -> delayed dirty(6) and late dirty(4) must NOT resurrect
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 6 })).body.dirty, true);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: false, draftSeq: 6 })).body.dirty, false);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 6 })).body.dirty, false);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 4 })).body.dirty, false);
  assert.equal((await tryCutA()).status, 200, "mobile cut allowed after explicit clear(6) + delayed dirty(6/4)");

  // Case 4: Explicit clear dirty:false(7) arrives BEFORE dirty(7) -> delayed dirty(7) must NOT resurrect
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: false, draftSeq: 7 })).body.dirty, false);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 7 })).body.dirty, false);
  assert.equal((await tryCutA()).status, 200);

  // Case 5 (Control): New draft(8) is NOT cleared by old PUT(7) or old clear(7)
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 8 })).body.dirty, true);
  assert.equal((await putNext(sse1.uiToken, pidA, 7)).status, 200);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: false, draftSeq: 7 })).body.dirty, true);
  const blocked5 = await tryCutA();
  assert.equal(blocked5.status, 409);
  assert.equal(blocked5.body.code, "DESKTOP_UNSAVED_CHANGES");

  // Case 6 (Control): Another project B's clear(99) does NOT clear project A's draft(8)
  assert.equal((await postDraft(sse1.uiToken, { project: pidB, dirty: false, draftSeq: 99 })).body.dirty, true);
  const blocked6 = await tryCutA();
  assert.equal(blocked6.status, 409);
  assert.equal(blocked6.body.code, "DESKTOP_UNSAVED_CHANGES");

  // Case 7 (Control): Tab 1 settles draft(8), but Tab 2 has unsaved draft(1) on A -> still 409 until Tab 2 clears
  assert.equal((await postDraft(sse2.uiToken, { project: pidA, dirty: true, draftSeq: 1 })).body.dirty, true);
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: false, draftSeq: 8 })).body.dirty, false);
  const blocked7 = await tryCutA();
  assert.equal(blocked7.status, 409);
  assert.equal(blocked7.body.code, "DESKTOP_UNSAVED_CHANGES");
  assert.equal((await postDraft(sse2.uiToken, { project: pidA, dirty: false, draftSeq: 1 })).body.dirty, false);
  assert.equal((await tryCutA()).status, 200);

  // Case 8 (PG cross-project interleaving on same tab): Q(pidA) dirty 15 -> delayed P(pidB) dirty 104 -> P(pidB) clear 104
  // Q's unsaved protection MUST stay active (409) throughout all three steps!
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: true, draftSeq: 15 })).body.dirty, true);
  assert.equal((await tryCutA()).status, 409, "step 1: Q(pidA) dirty 15 blocks mobile cut");
  assert.equal((await postDraft(sse1.uiToken, { project: pidB, dirty: true, draftSeq: 104 })).body.dirty, true);
  assert.equal((await tryCutA()).status, 409, "step 2: delayed P(pidB) dirty must NOT overwrite Q(pidA) protection");
  assert.equal((await postDraft(sse1.uiToken, { project: pidB, dirty: false, draftSeq: 104 })).body.dirty, true);
  const blocked8 = await tryCutA();
  assert.equal(blocked8.status, 409, "step 3: P(pidB) clear must NOT drop Q(pidA) protection");
  assert.equal(blocked8.body.code, "DESKTOP_UNSAVED_CHANGES");
  assert.equal((await postDraft(sse1.uiToken, { project: pidA, dirty: false, draftSeq: 15 })).body.dirty, false);
  assert.equal((await tryCutA()).status, 200, "Q(pidA) clear 15 releases protection");
});

test("POST /api/versions/conflict persists both L and X into version history, deduplicates retries, and rejects invalid docs", async (t) => {
  const s = await startEmbedded(t);
  const initial = await s.getProject();
  const pid = initial.projectId;
  const localDoc = { ...initial.doc, clips: [...initial.doc.clips, { id: "c_local", kind: "text", mediaId: null, track: "V2", start: 0, duration: 2, props: { text: "DRAFT_L" } }] };
  const externalDoc = { ...initial.doc, revision: (initial.doc.revision || 0) + 1, clips: [{ id: "c_ext", kind: "text", mediaId: null, track: "V1", start: 0, duration: 8, props: { text: "EXT_X" } }] };

  const bad = await s.postJson("/api/versions/conflict", { project: pid, localDoc: "not-a-doc" });
  assert.equal(bad.status, 400);

  const first = await s.postJson("/api/versions/conflict", {
    project: pid, localDoc, externalDoc,
    localName: "电脑未保存草稿（冲突备份）", externalName: "别处修改版本（冲突备份）",
  });
  assert.equal(first.status, 200);
  assert.ok(first.body.localVersion.v > 0);
  assert.ok(first.body.externalVersion.v > 0);
  assert.notEqual(first.body.localVersion.v, first.body.externalVersion.v);

  // Retry with identical docs reuses the same version entries (no spam)
  const second = await s.postJson("/api/versions/conflict", {
    project: pid, localDoc, externalDoc,
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.localVersion.v, first.body.localVersion.v);
  assert.equal(second.body.externalVersion.v, first.body.externalVersion.v);

  // Both versions can be read back with exact clips
  const gotL = await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${first.body.localVersion.v}`);
  const gotX = await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${first.body.externalVersion.v}`);
  assert.equal(gotL.body.clips.some((c) => c.id === "c_local"), true);
  assert.equal(gotX.body.clips.some((c) => c.id === "c_ext"), true);
});

/* Zero-dependency CDP WebSocket client: uses global WebSocket on Node 22+,
 * falls back to a minimal RFC 6455 client over node:http on Node 18/20. */
function openCdpSocket(wsUrl, { forceFallback = false } = {}) {
  if (!forceFallback && typeof globalThis.WebSocket === "function") {
    return new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(wsUrl);
      const listeners = [];
      ws.addEventListener("message", (ev) => {
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
        for (const fn of listeners) fn(text);
      });
      ws.addEventListener("open", () => resolve({
        send: (str) => ws.send(str),
        close: () => { try { ws.close(); } catch { } },
        onMessage: (fn) => listeners.push(fn),
      }), { once: true });
      ws.addEventListener("error", (err) => reject(err instanceof Error ? err : new Error("WebSocket error")), { once: true });
    });
  }
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port) || 80,
      path: u.pathname + u.search,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    req.on("error", reject);
    req.on("response", (res) => reject(new Error(`WebSocket upgrade rejected (${res.statusCode})`)));
    req.on("upgrade", (_res, socket, head) => {
      const listeners = [];
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let chunks = [];
      const sendFrame = (opcode, payload) => {
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
        const len = data.length;
        let hdr;
        if (len < 126) {
          hdr = Buffer.from([0x80 | opcode, 0x80 | len]);
        } else if (len < 65536) {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x80 | opcode; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(len, 2);
        } else {
          hdr = Buffer.alloc(10);
          hdr[0] = 0x80 | opcode; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(BigInt(len), 2);
        }
        const mask = crypto.randomBytes(4);
        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
        if (!socket.destroyed) socket.write(Buffer.concat([hdr, mask, masked]));
      };
      const drain = () => {
        while (buf.length >= 2) {
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          const isMasked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2); off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2)); off = 10;
          }
          let mask = null;
          if (isMasked) {
            if (buf.length < off + 4) return;
            mask = buf.subarray(off, off + 4); off += 4;
          }
          if (buf.length < off + len) return;
          const payload = Buffer.from(buf.subarray(off, off + len));
          buf = buf.subarray(off + len);
          if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          if (opcode === 0x8) { try { socket.end(); } catch { } return; }
          if (opcode === 0x9) { sendFrame(0xA, payload); continue; }
          if (opcode === 0xA) continue;
          if (opcode === 0x1 || opcode === 0x0) {
            chunks.push(payload);
            if (fin) {
              const text = Buffer.concat(chunks).toString("utf8");
              chunks = [];
              for (const fn of listeners) fn(text);
            }
          }
        }
      };
      socket.on("error", () => { });
      socket.on("data", (chunk) => { buf = buf.length ? Buffer.concat([buf, chunk]) : chunk; drain(); });
      if (buf.length) drain();
      resolve({
        send: (str) => sendFrame(0x1, str),
        close: () => { try { sendFrame(0x8, Buffer.alloc(0)); socket.end(); socket.destroy(); } catch { } },
        onMessage: (fn) => listeners.push(fn),
      });
    });
    req.end();
  });
}

/* ── Minimal zero-dependency CDP helper for headless Chrome E2E ── */
async function launchHeadlessCdp(t, url) {
  try { await sweepLeftovers(); } catch (err) { noteCleanupError("sweep", err); }
  const debugPort = await freePort();
  const profile = makeProfile(os.tmpdir(), "montclip-e2e-");
  const chrome = spawn(browser, [
    "--headless=new",
    "--disable-gpu",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--mute-audio",
    "--window-size=1280,800",
    url,
  ], { stdio: "ignore", windowsHide: true });
  t.after(async () => { endTree(chrome); await dropProfile(profile); });

  let wsUrl = null;
  for (let i = 0; i < 200; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json());
      const page = list.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch { }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(wsUrl, "headless Chrome CDP target did not appear");

  const ws = await openCdpSocket(wsUrl);
  t.after(() => { try { ws.close(); } catch { } });

  let seq = 0;
  const waiters = new Map();
  ws.onMessage((raw) => {
    const msg = JSON.parse(raw);
    if (msg.id && waiters.has(msg.id)) {
      const { resolve, reject } = waiters.get(msg.id);
      waiters.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiters.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp("Runtime.enable");
  await cdp("Page.enable");

  const evalJs = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ": " + (r.exceptionDetails.exception?.description || ""));
    return r.result ? r.result.value : undefined;
  };
  const waitUntil = async (fnExpr, timeoutMs = 15000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = await evalJs(fnExpr);
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`waitUntil timed out: ${fnExpr}`);
  };
  return { cdp, evalJs, waitUntil };
}

test("headless Chrome E2E: reject path, PUT 409 & SSE sync accept paths (with & without undo step), full L->X->undo->N->save->reload recovery, and backup-fail refusal", { skip: browser ? false : "no Chrome / Edge", timeout: 120000 }, async (t) => {
  const s = await startEmbedded(t);
  const initial = await s.getProject();
  const pid = initial.projectId;
  const pageUrl = `${s.base}/?host=cindy&token=${s.token}`;
  const { evalJs, waitUntil } = await launchHeadlessCdp(t, pageUrl);

  // Wait until editor is connected, SSE uiChannelToken is ready, and force zh-CN language
  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken && typeof mcView !== "undefined"`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);

  // ── 1. Reject path in real browser: unsaved desktop draft L blocks mobile cut -> save L -> refresh & retry succeeds ──
  const revBeforeReject = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    project.clips.push({ id: "c_reject_L", kind: "text", mediaId: null, track: "V2", start: 0, duration: 2, props: { text: "REJECT_DRAFT_L" } });
    scheduleSave();
    clearTimeout(runtime.saveTimer); // hold save timer so draft stays unsaved
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 150)); // allow /api/editor-draft POST to arrive
  const rejectCut = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: revBeforeReject, from: 2, to: 4,
  });
  assert.equal(rejectCut.status, 409);
  assert.equal(rejectCut.body.code, "DESKTOP_UNSAVED_CHANGES");
  assert.equal(rejectCut.body.userMessage, MSG_REJECT_ZH);

  // Desktop saves L normally -> mobile refreshes & retries cut -> succeeds
  const savedL = await evalJs(`flushSave()`);
  assert.equal(savedL, true);
  const afterSaveL = await s.getProject();
  assert.equal(afterSaveL.doc.clips.some((c) => c.id === "c_reject_L"), true);
  const retryCut = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: afterSaveL.doc.revision, from: 2, to: 4,
  });
  assert.equal(retryCut.status, 200);
  await waitUntil(`(project.revision || 0) === ${retryCut.body.revision}`);

  // ── 2. Accept path A: PUT 409 WITH undo step + full L -> X -> undo -> N -> save -> reload -> restore X, L, N ──
  const revFor409 = await evalJs(`project.revision || 0`);
  // Simulate race: user creates unsaved draft L locally, mobile cut X lands before server sees dirty flag
  await evalJs(`(() => {
    project.clips.push({ id: "c_409_L", kind: "text", mediaId: null, track: "V2", start: 3, duration: 2, props: { text: "LOCAL_DRAFT_L_409" } });
    runtime.unsavedDraft = true;
    runtime.draftSeq = (runtime.draftSeq || 0) + 1;
    return true;
  })()`);
  // Mobile cut X lands on disk (cut [5, 7) from current timeline)
  const cutX409 = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: revFor409, from: 5, to: 7,
  });
  assert.equal(cutX409.status, 200);
  const xRev = cutX409.body.revision;

  // Desktop attempts saveNow() -> hits PUT 409! (returns false so flushSave callers abort switch/version save)
  const put409Res = await evalJs(`saveNow()`);
  assert.equal(put409Res, false);

  // Verify exact JJ zh-CN prompt & BOTH buttons ("恢复电脑这一版", "保留别处这一版")
  const toast409 = await evalJs(`({
    conflict: els.toast.dataset.conflict || null,
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
  })`);
  assert.equal(toast409.conflict, "1");
  assert.equal(toast409.text, MSG_ACCEPT_UNDO_ZH);
  assert.deepEqual(toast409.buttons, [BTN_RESTORE_ZH, BTN_KEEP_ZH]);

  // Click "恢复电脑这一版" (undo) -> restores L ("c_409_L")
  await evalJs(`(() => {
    const btn = [...els.toast.querySelectorAll("button.toast-action")].find((b) => b.textContent === ${JSON.stringify(BTN_RESTORE_ZH)});
    btn.click();
    return true;
  })()`);
  await evalJs(`flushSave()`);
  const hasLAfterUndo = await evalJs(`project.clips.some((c) => c.id === "c_409_L")`);
  assert.equal(hasLAfterUndo, true);

  // Make new edit N (which clears runtime.redo!) and save N
  await evalJs(`(() => {
    pushUndo(undoSnapshot());
    project.clips.push({ id: "c_new_N", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "NEW_EDIT_N" } });
    scheduleSave();
    return runtime.redo.length;
  })()`);
  const redoLenAfterN = await evalJs(`runtime.redo.length`);
  assert.equal(redoLenAfterN, 0);
  await evalJs(`flushSave()`);

  // Reload the page!
  await evalJs(`location.reload(); true`);
  await new Promise((r) => setTimeout(r, 400));
  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);

  // After reload: current project is N
  const afterReloadClips = await evalJs(`project.clips.map((c) => c.id)`);
  assert.equal(afterReloadClips.includes("c_new_N"), true);

  // Check Version history: BOTH L and X exist and are actually recoverable!
  const vers409 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let vL = null, vX = null;
  for (const v of vers409) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    if (!vL && doc.clips.some((c) => c.id === "c_409_L") && !doc.clips.some((c) => c.id === "c_new_N")) vL = v.v;
    if (!vX && doc.revision === xRev && !doc.clips.some((c) => c.id === "c_409_L")) vX = v.v;
  }
  assert.ok(vL, "desktop unsaved draft L must exist in Version history after reload");
  assert.ok(vX, "mobile-cut version X must exist in Version history after reload");

  // Actually restore X (this also auto-saves N first!), then restore L, then restore N!
  const restoreX = await s.postJson("/api/versions", { action: "restore", project: pid, version: vX });
  assert.equal(restoreX.status, 200);
  const vN = restoreX.body.saved.v;
  const docNowX = (await s.getProject()).doc;
  assert.equal(docNowX.clips.some((c) => c.id === "c_409_L"), false);
  assert.equal(docNowX.clips.some((c) => c.id === "c_new_N"), false);

  const restoreL = await s.postJson("/api/versions", { action: "restore", project: pid, version: vL });
  assert.equal(restoreL.status, 200);
  const docNowL = (await s.getProject()).doc;
  assert.equal(docNowL.clips.some((c) => c.id === "c_409_L"), true);

  const restoreN = await s.postJson("/api/versions", { action: "restore", project: pid, version: vN });
  assert.equal(restoreN.status, 200);
  const docNowN = (await s.getProject()).doc;
  assert.equal(docNowN.clips.some((c) => c.id === "c_new_N"), true);
  await waitUntil(`(project.revision || 0) === ${docNowN.revision}`);

  // ── 3. Accept path B: SSE/poll syncFromServer() WITH undo step ──
  const revForSync = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    project.clips.push({ id: "c_sync_L", kind: "text", mediaId: null, track: "V2", start: 1, duration: 1, props: { text: "LOCAL_SYNC_L" } });
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cutXSync = await s.postJson("/api/mobile-cut", {
    action: "cut", project: pid, expectedRevision: revForSync, from: 0, to: 1,
  });
  assert.equal(cutXSync.status, 200);
  await waitUntil(`els.toast.dataset.conflict === "1" && (project.revision || 0) === ${cutXSync.body.revision}`);

  const toastSync = await evalJs(`({
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
  })`);
  assert.equal(toastSync.text, MSG_ACCEPT_UNDO_ZH);
  assert.deepEqual(toastSync.buttons, [BTN_RESTORE_ZH, BTN_KEEP_ZH]);

  // Click "保留别处这一版" -> keeps X, and L is still recoverable in Version history
  await evalJs(`(() => {
    const btn = [...els.toast.querySelectorAll("button.toast-action")].find((b) => b.textContent === ${JSON.stringify(BTN_KEEP_ZH)});
    btn.click();
    return true;
  })()`);
  const versSync = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let foundSyncL = false;
  for (const v of versSync) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    if (doc.clips.some((c) => c.id === "c_sync_L")) { foundSyncL = true; break; }
  }
  assert.equal(foundSyncL, true, "sync conflict draft L must be saved in Version history");

  // ── 4. Accept path WITHOUT undo step (both PUT 409 and syncFromServer()) ──
  // Force no-undo-step condition via a different active sequence / compCtx so outsideEditStep is null.
  // First: PUT 409 without undo step (simulate state.compCtx = null with identical undoSnapshot on open seq,
  // e.g. editing project.name only so timeline clips/media/extra don't change -> outsideEditStep returns null!)
  const revNoUndo409 = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    project.name = "LOCAL_NAME_NO_UNDO_409";
    runtime.unsavedDraft = true;
    return true;
  })()`);
  // External write also changes only project.name (so clips/media/extra are identical -> step === null!)
  const diskBefore409 = (await s.getProject()).doc;
  const extNoUndo409 = await s.putProject({ ...diskBefore409, name: "EXT_NAME_NO_UNDO_409", revision: revNoUndo409 + 1 }, s.workerHeaders);
  assert.equal(extNoUndo409.status, 200);
  await evalJs(`saveNow()`);
  const toastNoUndo409 = await evalJs(`({
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
  })`);
  assert.equal(toastNoUndo409.text, MSG_ACCEPT_NO_UNDO_ZH);
  assert.deepEqual(toastNoUndo409.buttons, [BTN_KEEP_ZH], "must NOT show fake restore button when no undo step exists (PUT 409)");
  assert.equal(toastNoUndo409.buttons.includes(BTN_RESTORE_ZH), false);

  // Verify local draft with LOCAL_NAME_NO_UNDO_409 is saved in Version history
  const versNoUndo409 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let foundNoUndo409L = false;
  for (const v of versNoUndo409) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    if (doc.name === "LOCAL_NAME_NO_UNDO_409") { foundNoUndo409L = true; break; }
  }
  assert.equal(foundNoUndo409L, true, "no-undo PUT 409 draft L must be saved in Version history");

  // Second: syncFromServer() without undo step
  const revNoUndoSync = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    project.name = "LOCAL_NAME_NO_UNDO_SYNC";
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const diskBeforeSync = (await s.getProject()).doc;
  const extNoUndoSync = await s.putProject({ ...diskBeforeSync, name: "EXT_NAME_NO_UNDO_SYNC", revision: revNoUndoSync + 1 }, s.workerHeaders);
  assert.equal(extNoUndoSync.status, 200);
  await evalJs(`syncFromServer()`);
  const toastNoUndoSync = await evalJs(`({
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
  })`);
  assert.equal(toastNoUndoSync.text, MSG_ACCEPT_NO_UNDO_ZH);
  assert.deepEqual(toastNoUndoSync.buttons, [BTN_KEEP_ZH], "must NOT show fake restore button when no undo step exists (syncFromServer)");

  const versNoUndoSync = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let foundNoUndoSyncL = false;
  for (const v of versNoUndoSync) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    if (doc.name === "LOCAL_NAME_NO_UNDO_SYNC") { foundNoUndoSyncL = true; break; }
  }
  assert.equal(foundNoUndoSyncL, true, "no-undo syncFromServer draft L must be saved in Version history");

  // ── 5. Backup failure refusal: if save_conflict fails, editor MUST NOT overwrite unsaved draft L ──
  const revFail = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    const origFetch = window.fetch.bind(window);
    window.__origFetch480 = origFetch;
    window.fetch = (input, init) => {
      if (typeof input === "string" && input === "/api/versions/conflict") {
        return Promise.resolve(new Response(JSON.stringify({ error: "disk full" }), { status: 500, headers: { "Content-Type": "application/json" } }));
      }
      return origFetch(input, init);
    };
    project.clips.push({ id: "c_keep_on_backup_fail", kind: "text", mediaId: null, track: "V2", start: 2, duration: 1, props: { text: "KEEP_ME" } });
    runtime.unsavedDraft = true;
    return true;
  })()`);
  const diskBeforeFail = (await s.getProject()).doc;
  await s.putProject({ ...diskBeforeFail, name: "EXT_AFTER_FAIL", revision: revFail + 1 }, s.workerHeaders);
  const resFail = await evalJs(`saveNow()`);
  assert.equal(resFail, false);
  const kept = await evalJs(`({
    hasDraftClip: project.clips.some((c) => c.id === "c_keep_on_backup_fail"),
    unsavedDraft: runtime.unsavedDraft,
    saveFailed: runtime.saveFailed,
  })`);
  assert.equal(kept.hasDraftClip, true, "unsaved draft L must NOT be overwritten when conflict backup fails");
  assert.equal(kept.unsavedDraft, true);
  assert.equal(kept.saveFailed, true);
});

test("headless Chrome E2E (PG #484 race): delayed save_conflict response never wipes newer edit B across PUT 409 & syncFromServer (with & without undo step), and B + X remain recoverable after save & reload", { skip: browser ? false : "no Chrome / Edge", timeout: 120000 }, async (t) => {
  const s = await startEmbedded(t);
  const initial = await s.getProject();
  const pid = initial.projectId;
  const pageUrl = `${s.base}/?host=cindy&token=${s.token}`;
  const { evalJs, waitUntil } = await launchHeadlessCdp(t, pageUrl);

  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken && typeof mcView !== "undefined"`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);
  await evalJs(`flushSave()`);

  // Helper installed in page to delay the NEXT save_conflict response and record /api/editor-draft & /api/versions/conflict payloads
  const installRaceHook = () => evalJs(`(() => {
    if (!window.__origFetchRace) window.__origFetchRace = window.fetch.bind(window);
    window.__draftReports = [];
    window.__conflictLog = [];
    window.__delayNextConflict = false;
    window.__conflictStarted = null;
    window.__conflictRelease = null;
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (url === "/api/editor-draft" && init && typeof init.body === "string") {
        try { window.__draftReports.push(JSON.parse(init.body)); } catch {}
      }
      if (url === "/api/versions/conflict") {
        let localClips = [], localName = null;
        try {
          const parsed = JSON.parse(init && init.body || "{}");
          localClips = Array.isArray(parsed.localDoc?.clips) ? parsed.localDoc.clips.map((c) => c.id) : [];
          localName = parsed.localDoc?.name ?? null;
        } catch {}
        window.__conflictLog.push({
          source: runtime.saveInFlight ? "put409" : "sse",
          localClips,
          localName,
        });
        if (window.__delayNextConflict) {
          window.__delayNextConflict = false;
          const p = window.__origFetchRace(input, init);
          return new Promise((resolve, reject) => {
            window.__conflictStarted = true;
            window.__conflictRelease = () => p.then(resolve, reject);
          });
        }
      }
      return window.__origFetchRace(input, init);
    };
    return true;
  })()`);

  await installRaceHook();

  // ── Case 1: PUT 409 WITH undo step + delayed save_conflict while user adds edit B ──
  const rev1 = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    window.__draftReports.length = 0;
    window.__delayNextConflict = true;
    state.gesture = true; // defer SSE change so PUT 409 deterministically owns the conflict entry
    project.clips.push({ id: "c_race409_A", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "A_409" } });
    runtime.unsavedDraft = true;
    runtime.draftSeq = (runtime.draftSeq || 0) + 1;
    return true;
  })()`);
  const cutX1 = await s.postJson("/api/mobile-cut", { action: "cut", project: pid, expectedRevision: rev1, from: 2, to: 4 });
  assert.equal(cutX1.status, 200, "cutX1 failed: " + JSON.stringify(cutX1.body));
  const x1Rev = cutX1.body.revision;

  // Kick off saveNow() for A (hits PUT 409 -> pauses inside save_conflict)
  await evalJs(`(() => { state.gesture = false; runtime.pendingSync = false; window.__pSave409 = saveNow(); return true; })()`);
  await waitUntil(`window.__conflictStarted === true`);

  // While A/X save_conflict is in flight, user makes new edit B via pushUndo + scheduleSave()
  const seqB1 = await evalJs(`(() => {
    pushUndo(undoSnapshot());
    project.clips.push({ id: "c_race409_B", kind: "text", mediaId: null, track: "V2", start: 1, duration: 1, props: { text: "B_409" } });
    scheduleSave();
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = setTimeout(() => {}, 60000); // keep timer active so we can inspect before auto-save fires
    return runtime.draftSeq;
  })()`);

  // Release delayed A/X save_conflict (succeeds with 200!); sample atomically in the same evalJs microtask
  const { saveAResult, stateAfterStale409, conflictLogAtSample } = await evalJs(`(async () => {
    state.gesture = true;
    window.__conflictRelease();
    const saveAResult = await window.__pSave409;
    return {
      saveAResult,
      conflictLogAtSample: window.__conflictLog.slice(),
      stateAfterStale409: {
        hasA: project.clips.some((c) => c.id === "c_race409_A"),
        hasB: project.clips.some((c) => c.id === "c_race409_B"),
        hasTimer: !!runtime.saveTimer,
        unsavedDraft: runtime.unsavedDraft,
        undoLen: runtime.undo.length,
        falseCleanForB: window.__draftReports.some((r) => r.dirty === false && r.draftSeq >= ${seqB1}),
      },
    };
  })()`);
  assert.equal(saveAResult, false, "stale A/X conflict response must return false when draftSeq advanced to B");
  assert.equal(conflictLogAtSample.length, 1, "no second syncFromServer/conflict backup may run before atomic sampling");
  assert.equal(conflictLogAtSample[0].source, "put409", "held conflict backup must belong to PUT 409 entry");
  assert.equal(conflictLogAtSample[0].localClips.includes("c_race409_A"), true);
  assert.equal(conflictLogAtSample[0].localClips.includes("c_race409_B"), false);
  assert.equal(stateAfterStale409.hasA, true);
  assert.equal(stateAfterStale409.hasB, true, "new edit B must NOT be wiped by stale A/X save_conflict");
  assert.equal(stateAfterStale409.hasTimer, true, "B saveTimer must NOT be cleared");
  assert.equal(stateAfterStale409.unsavedDraft, true, "B unsavedDraft must stay true");
  assert.ok(stateAfterStale409.undoLen > 0, "undo stack must NOT be cleared");
  assert.equal(stateAfterStale409.falseCleanForB, false, "must NOT report dirty=false for B's draftSeq");

  // Now release gesture so the real 150ms onFsChange SSE "change" takes effect -> backs up A+B and X -> click "恢复电脑这一版" -> save -> reload
  await evalJs(`(() => { state.gesture = false; if (runtime.pendingSync) syncFromServer(); return true; })()`);
  await waitUntil(`window.__conflictLog.length >= 2 && els.toast.dataset.conflict === "1"`);
  const secondConflict = await evalJs(`window.__conflictLog[1]`);
  assert.equal(secondConflict.source, "sse", "second conflict backup must come from real late SSE change");
  assert.equal(secondConflict.localClips.includes("c_race409_A"), true);
  assert.equal(secondConflict.localClips.includes("c_race409_B"), true);
  await evalJs(`(() => {
    const btn = [...els.toast.querySelectorAll("button.toast-action")].find((b) => b.textContent === ${JSON.stringify(BTN_RESTORE_ZH)});
    btn.click();
    return true;
  })()`);
  await evalJs(`flushSave()`);
  await evalJs(`location.reload(); true`);
  await new Promise((r) => setTimeout(r, 400));
  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);

  // Verify A, B (A+B), and X are ALL actually recoverable from Version history after reload!
  const vers1 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let vA1 = null, vB1 = null, vX1 = null;
  for (const v of vers1) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    const hasA = doc.clips.some((c) => c.id === "c_race409_A");
    const hasB = doc.clips.some((c) => c.id === "c_race409_B");
    if (!vA1 && hasA && !hasB) vA1 = v.v;
    if (!vB1 && hasA && hasB) vB1 = v.v;
    if (!vX1 && doc.revision === x1Rev && !hasA && !hasB) vX1 = v.v;
  }
  assert.ok(vA1, "PUT 409 race: edit A must be recoverable in Version history after reload");
  assert.ok(vB1, "PUT 409 race: edit B (A+B) must be recoverable in Version history after reload");
  assert.ok(vX1, "PUT 409 race: mobile cut X must be recoverable in Version history after reload");
  assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vX1 })).status, 200);
  assert.equal((await s.getProject()).doc.clips.some((c) => c.id === "c_race409_B"), false);
  assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vB1 })).status, 200);
  const restoredB1 = (await s.getProject()).doc;
  assert.equal(restoredB1.clips.some((c) => c.id === "c_race409_B"), true);
  await waitUntil(`(project.revision || 0) === ${restoredB1.revision}`);

  // ── Case 2: syncFromServer() WITH undo step + delayed save_conflict while user adds edit B ──
  await installRaceHook();
  const rev2 = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    window.__draftReports.length = 0;
    window.__delayNextConflict = true;
    project.clips.push({ id: "c_raceSync_A", kind: "text", mediaId: null, track: "V2", start: 2, duration: 1, props: { text: "A_SYNC" } });
    runtime.unsavedDraft = true;
    runtime.draftSeq = (runtime.draftSeq || 0) + 1;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cutX2 = await s.postJson("/api/mobile-cut", { action: "cut", project: pid, expectedRevision: rev2, from: 0, to: 1 });
  assert.equal(cutX2.status, 200);
  const x2Rev = cutX2.body.revision;
  await waitUntil(`window.__conflictStarted === true`);

  const seqB2 = await evalJs(`(() => {
    pushUndo(undoSnapshot());
    project.clips.push({ id: "c_raceSync_B", kind: "text", mediaId: null, track: "V2", start: 3, duration: 1, props: { text: "B_SYNC" } });
    scheduleSave();
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return runtime.draftSeq;
  })()`);
  await evalJs(`(() => { state.gesture = true; window.__conflictRelease(); return true; })()`);
  await new Promise((r) => setTimeout(r, 150));

  const stateAfterStaleSync = await evalJs(`({
    hasB: project.clips.some((c) => c.id === "c_raceSync_B"),
    hasTimer: !!runtime.saveTimer,
    unsavedDraft: runtime.unsavedDraft,
    undoLen: runtime.undo.length,
    falseCleanForB: window.__draftReports.some((r) => r.dirty === false && r.draftSeq >= ${seqB2}),
  })`);
  assert.equal(stateAfterStaleSync.hasB, true, "syncFromServer race: B must NOT be wiped");
  assert.equal(stateAfterStaleSync.hasTimer, true);
  assert.equal(stateAfterStaleSync.unsavedDraft, true);
  assert.ok(stateAfterStaleSync.undoLen > 0);
  assert.equal(stateAfterStaleSync.falseCleanForB, false);

  // Let B flush -> hits PUT 409 (returns false) -> backs up B & X -> reload -> both B and X recoverable!
  assert.equal(await evalJs(`(() => { state.gesture = false; runtime.pendingSync = false; return flushSave(); })()`), false);
  await evalJs(`location.reload(); true`);
  await new Promise((r) => setTimeout(r, 400));
  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);
  const vers2 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
  let vB2 = null, vX2 = null;
  for (const v of vers2) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
    if (!vB2 && doc.clips.some((c) => c.id === "c_raceSync_B")) vB2 = v.v;
    if (!vX2 && doc.revision === x2Rev && !doc.clips.some((c) => c.id === "c_raceSync_B")) vX2 = v.v;
  }
  assert.ok(vB2, "syncFromServer race: edit B must be recoverable in Version history after reload");
  assert.ok(vX2, "syncFromServer race: mobile cut X must be recoverable in Version history after reload");
  assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vB2 })).status, 200);
  assert.equal((await s.getProject()).doc.clips.some((c) => c.id === "c_raceSync_B"), true);
  assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vX2 })).status, 200);
  const restoredX2 = (await s.getProject()).doc;
  assert.equal(restoredX2.clips.some((c) => c.id === "c_raceSync_B"), false);
  await waitUntil(`(project.revision || 0) === ${restoredX2.revision}`);

  // ── Case 3: WITHOUT undo step (both PUT 409 and syncFromServer) + delayed save_conflict while user edits B ──
  await installRaceHook();
  for (const mode of ["put409", "sync"]) {
    const revN = await evalJs(`project.revision || 0`);
    const nameA = `NO_UNDO_${mode}_A`, nameB = `NO_UNDO_${mode}_B`, nameX = `NO_UNDO_${mode}_X`;
    await evalJs(`(() => {
      window.__draftReports.length = 0;
      window.__conflictLog.length = 0;
      window.__delayNextConflict = true;
      window.__conflictStarted = false;
      if (${JSON.stringify(mode)} === "put409") state.gesture = true;
      project.name = ${JSON.stringify(nameA)};
      runtime.unsavedDraft = true;
      runtime.draftSeq = (runtime.draftSeq || 0) + 1;
      if (${JSON.stringify(mode)} === "sync") runtime.saveTimer = setTimeout(() => {}, 60000);
      return true;
    })()`);
    const diskN = (await s.getProject()).doc;
    const extN = await s.putProject({ ...diskN, name: nameX, revision: revN + 1 }, s.workerHeaders);
    assert.equal(extN.status, 200);
    if (mode === "put409") await evalJs(`(() => { state.gesture = false; runtime.pendingSync = false; window.__pNoUndo = saveNow(); return true; })()`);
    else await evalJs(`(() => { window.__pNoUndo = syncFromServer(); return true; })()`);
    await waitUntil(`window.__conflictStarted === true`);

    const seqBN = await evalJs(`(() => {
      project.name = ${JSON.stringify(nameB)};
      scheduleSave();
      clearTimeout(runtime.saveTimer);
      runtime.saveTimer = setTimeout(() => {}, 60000);
      return runtime.draftSeq;
    })()`);
    const { noUndoResult, stN, conflictLogN } = await evalJs(`(async () => {
      state.gesture = true;
      window.__conflictRelease();
      const noUndoResult = await window.__pNoUndo;
      return {
        noUndoResult,
        conflictLogN: window.__conflictLog.slice(),
        stN: {
          name: project.name,
          hasTimer: !!runtime.saveTimer,
          unsavedDraft: runtime.unsavedDraft,
          falseClean: window.__draftReports.some((r) => r.dirty === false && r.draftSeq >= ${seqBN}),
        },
      };
    })()`);
    if (mode === "put409") assert.equal(noUndoResult, false);
    assert.equal(conflictLogN.length, 1, `no-undo ${mode}: no second conflict backup before atomic sampling`);
    assert.equal(conflictLogN[0].source, mode === "put409" ? "put409" : "sse");
    assert.equal(stN.name, nameB, `no-undo ${mode}: B must NOT be overwritten by stale A/X backup`);
    assert.equal(stN.hasTimer, true);
    assert.equal(stN.unsavedDraft, true);
    assert.equal(stN.falseClean, false);

    // Let B flush -> hits PUT 409 (returns false) -> backs up B & X -> verify no fake restore button -> reload -> both B and X recoverable
    assert.equal(await evalJs(`(() => { state.gesture = false; runtime.pendingSync = false; return flushSave(); })()`), false);
    const toastN = await evalJs(`({
      text: els.toast.querySelector("span")?.textContent || "",
      buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
    })`);
    assert.equal(toastN.text, MSG_ACCEPT_NO_UNDO_ZH);
    assert.deepEqual(toastN.buttons, [BTN_KEEP_ZH]);

    await evalJs(`location.reload(); true`);
    await new Promise((r) => setTimeout(r, 400));
    await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken`);
    await evalJs(`mcView.set({ language: "zh-CN" }); true`);
    await installRaceHook();

    const versN = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
    let vBN = null, vXN = null;
    for (const v of versN) {
      const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
      if (!vBN && doc.name === nameB) vBN = v.v;
      if (!vXN && doc.name === nameX) vXN = v.v;
    }
    assert.ok(vBN, `no-undo ${mode}: B must be recoverable in Version history after reload`);
    assert.ok(vXN, `no-undo ${mode}: X must be recoverable in Version history after reload`);
    assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vBN })).status, 200);
    assert.equal((await s.getProject()).doc.name, nameB);
    assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vXN })).status, 200);
    const rXN = (await s.getProject()).doc;
    assert.equal(rXN.name, nameX);
    await waitUntil(`(project.revision || 0) === ${rXN.revision}`);
  }
});

test("headless Chrome E2E (PG #484 concurrent PUT race): held first PUT 409 > 400ms + second edit B never overwrites mobile X on disk (with & without undo), and both X and A+B are recoverable after settle & reload", { skip: browser ? false : "no Chrome / Edge", timeout: 120000 }, async (t) => {
  const s = await startEmbedded(t);
  const initial = await s.getProject();
  const pid = initial.projectId;
  const pageUrl = `${s.base}/?host=cindy&token=${s.token}`;
  const { evalJs, waitUntil } = await launchHeadlessCdp(t, pageUrl);

  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken && typeof mcView !== "undefined"`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);
  await evalJs(`flushSave()`);

  const installPutHoldHook = () => evalJs(`(() => {
    if (!window.__origFetchPut) window.__origFetchPut = window.fetch.bind(window);
    window.__putLog = [];
    window.__holdNextPut = false;
    window.__putHeld = false;
    window.__releaseHeldPut = null;
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (url === "/api/project" && init && init.method === "PUT") {
        const baseRevHeader = init.headers && (init.headers["X-MontClip-Base-Revision"] ?? init.headers["x-montclip-base-revision"]);
        let bodyRev = null;
        try { bodyRev = JSON.parse(init.body).revision; } catch {}
        window.__putLog.push({ baseRevHeader, bodyRev });
        if (window.__holdNextPut) {
          window.__holdNextPut = false;
          const p = window.__origFetchPut(input, init);
          return new Promise((resolve, reject) => {
            window.__putHeld = true;
            window.__releaseHeldPut = () => p.then(resolve, reject);
          });
        }
      }
      return window.__origFetchPut(input, init);
    };
    return true;
  })()`);

  for (const withUndo of [true, false]) {
    await installPutHoldHook();
    const revBase = await evalJs(`project.revision || 0`);
    const tag = withUndo ? "UNDO" : "NOUNDO";

    // 1. Desktop creates edit A (without having notified server yet); mobile/external writes X at revBase+1
    await evalJs(`(() => {
      window.__putLog.length = 0;
      window.__holdNextPut = true;
      window.__putHeld = false;
      state.gesture = true; // defer SSE while external write lands
      if (${withUndo}) {
        project.clips.push({ id: "c_putrace_${tag}_A", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "A_${tag}" } });
      } else {
        project.name = "PUTRACE_${tag}_A";
      }
      runtime.unsavedDraft = true;
      runtime.draftSeq = (runtime.draftSeq || 0) + 1;
      return true;
    })()`);

    let xRev;
    if (withUndo) {
      const cutX = await s.postJson("/api/mobile-cut", { action: "cut", project: pid, expectedRevision: revBase, from: 2, to: 4 });
      assert.equal(cutX.status, 200, "mobile cut X failed: " + JSON.stringify(cutX.body));
      xRev = cutX.body.revision;
    } else {
      const diskBefore = (await s.getProject()).doc;
      const extX = await s.putProject({ ...diskBefore, name: `PUTRACE_${tag}_X`, revision: revBase + 1 }, s.workerHeaders);
      assert.equal(extX.status, 200);
      xRev = revBase + 1;
    }

    // 2. First 400ms timer triggers PUT #1 (A), which gets 409 from server and is HELD in flight > 400ms
    await evalJs(`(() => {
      state.gesture = false;
      runtime.pendingSync = false;
      runtime.saving = saveNow();
      return true;
    })()`);
    await waitUntil(`window.__putHeld === true`);

    // 3. While PUT #1 is held, user makes edit B -> scheduleSave() arms a 400ms timer -> wait 550ms so timer #2 fires!
    await evalJs(`(() => {
      if (${withUndo}) {
        pushUndo(undoSnapshot());
        project.clips.push({ id: "c_putrace_${tag}_B", kind: "text", mediaId: null, track: "V2", start: 1, duration: 1, props: { text: "B_${tag}" } });
      } else {
        project.name = "PUTRACE_${tag}_AB";
      }
      scheduleSave();
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 550)); // > 400ms: timer #2 has fired!

    // CHECKPOINT 1 (BEFORE releasing held 409):
    // - Only 1 PUT was sent (single-flight blocked concurrent PUT #2), carrying X-MontClip-Base-Revision = revBase
    // - Disk STILL holds X at xRev (NOT overwritten by A+B!)
    const beforeRelease = await evalJs(`({
      putCount: window.__putLog.length,
      firstPut: window.__putLog[0] || null,
      saveInFlight: runtime.saveInFlight,
      saveQueued: runtime.saveQueued,
    })`);
    assert.equal(beforeRelease.putCount, 1, `${tag}: concurrent PUT #2 must NOT fire while PUT #1 is in flight`);
    assert.equal(beforeRelease.firstPut.baseRevHeader, String(revBase), `${tag}: PUT #1 must send confirmed baseRevision`);
    assert.equal(beforeRelease.saveInFlight, true);
    assert.equal(beforeRelease.saveQueued, true);
    const diskWhileHeld = (await s.getProject()).doc;
    assert.equal(diskWhileHeld.revision, xRev, `${tag}: disk must still hold X at rev ${xRev} before 409 release`);
    if (withUndo) assert.equal(diskWhileHeld.clips.some((c) => c.id === `c_putrace_${tag}_B`), false);
    else assert.equal(diskWhileHeld.name, `PUTRACE_${tag}_X`);

    // CHECKPOINT 2 (RELEASE held 409 and let chained PUT #2 settle):
    await evalJs(`(() => { window.__releaseHeldPut(); return true; })()`);
    await waitUntil(`!runtime.saveInFlight && !runtime.saveQueued && els.toast.dataset.conflict === "1"`);
    const afterSettle = await evalJs(`({
      putCount: window.__putLog.length,
      secondPut: window.__putLog[1] || null,
      toastText: els.toast.querySelector("span")?.textContent || "",
      buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
    })`);
    assert.equal(afterSettle.putCount, 2, `${tag}: queued PUT #2 (A+B) must run after PUT #1 settles`);
    assert.equal(afterSettle.secondPut.baseRevHeader, String(revBase), `${tag}: PUT #2 must still carry confirmed baseRevision ${revBase}, never optimistic rev+1`);
    assert.equal(afterSettle.toastText, withUndo ? MSG_ACCEPT_UNDO_ZH : MSG_ACCEPT_NO_UNDO_ZH);
    assert.deepEqual(afterSettle.buttons, withUndo ? [BTN_RESTORE_ZH, BTN_KEEP_ZH] : [BTN_KEEP_ZH]);

    // CHECKPOINT 3 (continue saving & reload -> BOTH X and A+B are actually recoverable!):
    if (withUndo) {
      await evalJs(`(() => {
        const btn = [...els.toast.querySelectorAll("button.toast-action")].find((b) => b.textContent === ${JSON.stringify(BTN_RESTORE_ZH)});
        btn.click();
        return true;
      })()`);
      await evalJs(`flushSave()`);
    }
    await evalJs(`location.reload(); true`);
    await new Promise((r) => setTimeout(r, 400));
    await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken`);
    await evalJs(`mcView.set({ language: "zh-CN" }); true`);
    await evalJs(`flushSave()`);

    const vers = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid)}`)).body.versions;
    let vAB = null, vX = null;
    for (const v of vers) {
      const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid)}&version=${v.v}`)).body;
      if (withUndo) {
        if (!vAB && doc.clips.some((c) => c.id === `c_putrace_${tag}_A`) && doc.clips.some((c) => c.id === `c_putrace_${tag}_B`)) vAB = v.v;
        if (!vX && doc.revision === xRev && !doc.clips.some((c) => c.id === `c_putrace_${tag}_B`)) vX = v.v;
      } else {
        if (!vAB && doc.name === `PUTRACE_${tag}_AB`) vAB = v.v;
        if (!vX && doc.name === `PUTRACE_${tag}_X`) vX = v.v;
      }
    }
    assert.ok(vAB, `${tag}: desktop A+B must be recoverable in Version history after reload`);
    assert.ok(vX, `${tag}: mobile/external X must be recoverable in Version history after reload`);

    // Actually restore X and then A+B to prove both are real working snapshots
    assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vX })).status, 200);
    const restoredX = (await s.getProject()).doc;
    if (withUndo) assert.equal(restoredX.clips.some((c) => c.id === `c_putrace_${tag}_B`), false);
    else assert.equal(restoredX.name, `PUTRACE_${tag}_X`);

    assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid, version: vAB })).status, 200);
    const restoredAB = (await s.getProject()).doc;
    if (withUndo) {
      assert.equal(restoredAB.clips.some((c) => c.id === `c_putrace_${tag}_A`), true);
      assert.equal(restoredAB.clips.some((c) => c.id === `c_putrace_${tag}_B`), true);
    } else {
      assert.equal(restoredAB.name, `PUTRACE_${tag}_AB`);
    }
    await waitUntil(`(project.revision || 0) === ${restoredAB.revision}`);
  }
});

test("headless Chrome E2E (QQ #484 items 3, 4, 6): flushSave 409 aborts switch/version without clobbering toast, external project switch backs up old draft, and project-level+clip draft omits partial restore button", { skip: browser ? false : "no Chrome / Edge", timeout: 120000 }, async (t) => {
  const s = await startEmbedded(t);
  const initial = await s.getProject();
  const pid1 = initial.projectId;
  const pageUrl = `${s.base}/?host=cindy&token=${s.token}`;
  const { evalJs, waitUntil } = await launchHeadlessCdp(t, pageUrl);

  await waitUntil(`typeof state !== "undefined" && state.connected && typeof runtime !== "undefined" && !!runtime.uiChannelToken && typeof mcView !== "undefined"`);
  await evalJs(`mcView.set({ language: "zh-CN" }); true`);
  await evalJs(`flushSave()`);

  // ── QQ Item 3: flushSaveBeforeSwitch & flushSaveForVersion return false on PUT 409 and preserve conflict toast ──
  const rev3 = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    state.gesture = true;
    project.clips.push({ id: "c_qq3_L", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "QQ3_L" } });
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cut3 = await s.postJson("/api/mobile-cut", { action: "cut", project: pid1, expectedRevision: rev3, from: 2, to: 4 });
  assert.equal(cut3.status, 200);
  const switchBlocked = await evalJs(`(async () => { state.gesture = false; runtime.pendingSync = false; return await flushSaveBeforeSwitch(); })()`);
  assert.equal(switchBlocked, false, "flushSaveBeforeSwitch must return false on PUT 409");
  const toastAfterSwitch = await evalJs(`({
    conflict: els.toast.dataset.conflict || null,
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
  })`);
  assert.equal(toastAfterSwitch.conflict, "1");
  assert.equal(toastAfterSwitch.text, MSG_ACCEPT_UNDO_ZH, "flushSaveBeforeSwitch must NOT clobber conflict toast");
  assert.deepEqual(toastAfterSwitch.buttons, [BTN_RESTORE_ZH, BTN_KEEP_ZH]);

  // Same check for flushSaveForVersion
  const rev3b = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    state.gesture = true;
    project.clips.push({ id: "c_qq3_ver_L", kind: "text", mediaId: null, track: "V2", start: 1, duration: 1, props: { text: "QQ3_VER_L" } });
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cut3b = await s.postJson("/api/mobile-cut", { action: "cut", project: pid1, expectedRevision: rev3b, from: 0, to: 1 });
  assert.equal(cut3b.status, 200);
  const verBlocked = await evalJs(`(async () => { state.gesture = false; runtime.pendingSync = false; return await flushSaveForVersion("no version was made"); })()`);
  assert.equal(verBlocked, false, "flushSaveForVersion must return false on PUT 409");
  const toastAfterVer = await evalJs(`({
    conflict: els.toast.dataset.conflict || null,
    text: els.toast.querySelector("span")?.textContent || "",
  })`);
  assert.equal(toastAfterVer.conflict, "1");
  assert.equal(toastAfterVer.text, MSG_ACCEPT_UNDO_ZH, "flushSaveForVersion must NOT clobber conflict toast");

  // ── QQ Item 6: Draft modifying BOTH a clip AND project.name must NOT show partial-restore button ──
  const rev6 = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    state.gesture = true;
    project.clips.push({ id: "c_qq6_clip_and_name", kind: "text", mediaId: null, track: "V2", start: 2, duration: 1, props: { text: "QQ6_CLIP" } });
    project.name = "QQ6_LOCAL_PROJECT_NAME";
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cut6 = await s.postJson("/api/mobile-cut", { action: "cut", project: pid1, expectedRevision: rev6, from: 1, to: 2 });
  assert.equal(cut6.status, 200);
  const res6 = await evalJs(`(async () => { state.gesture = false; runtime.pendingSync = false; return await saveNow(); })()`);
  assert.equal(res6, false);
  const toast6 = await evalJs(`({
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
    undoLen: runtime.undo.length,
  })`);
  assert.equal(toast6.text, MSG_ACCEPT_NO_UNDO_ZH, "project-level + clip draft must route to no-undo branch");
  assert.deepEqual(toast6.buttons, [BTN_KEEP_ZH], "must NOT show half-restoring button when project.name also changed");
  assert.equal(toast6.undoLen, 0, "must NOT push partial outsideEditStep");
  // Verify FULL draft (both clip AND project.name) is saved in Version history
  const vers6 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid1)}`)).body.versions;
  let foundFull6 = false;
  for (const v of vers6) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid1)}&version=${v.v}`)).body;
    if (doc.name === "QQ6_LOCAL_PROJECT_NAME" && doc.clips.some((c) => c.id === "c_qq6_clip_and_name")) { foundFull6 = true; break; }
  }
  assert.equal(foundFull6, true, "complete localDraft (clip + project.name) must be saved in Version history");

  // ── PG #484 exportFrame counterexample: desktop L has different clips + portrait exportFrame {x:438,y:0,w:404,h:720},
  //    mobile X has no exportFrame -> must route to no-undo branch (no partial restore button) and Version history restores full framing! ──
  const revEf = await evalJs(`project.revision || 0`);
  await evalJs(`(() => {
    state.gesture = true;
    project.clips.push({ id: "c_pg_ef_clip", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "EF_CLIP" } });
    project.exportFrame = { x: 438, y: 0, w: 404, h: 720 };
    runtime.unsavedDraft = true;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  const cutEf = await s.postJson("/api/mobile-cut", { action: "cut", project: pid1, expectedRevision: revEf, from: 0, to: 1 });
  assert.equal(cutEf.status, 200);
  const resEf = await evalJs(`(async () => { state.gesture = false; runtime.pendingSync = false; return await saveNow(); })()`);
  assert.equal(resEf, false);
  const toastEf = await evalJs(`({
    text: els.toast.querySelector("span")?.textContent || "",
    buttons: [...els.toast.querySelectorAll("button.toast-action")].map((b) => b.textContent),
    undoLen: runtime.undo.length,
  })`);
  assert.equal(toastEf.text, MSG_ACCEPT_NO_UNDO_ZH, "exportFrame + clip draft must route to no-undo branch");
  assert.deepEqual(toastEf.buttons, [BTN_KEEP_ZH], "must NOT show partial restore button that would drop exportFrame");
  assert.equal(toastEf.undoLen, 0);

  // Verify Version history contains complete L with BOTH c_pg_ef_clip AND exportFrame {x:438,y:0,w:404,h:720}, and restoring brings back full framing
  const versEf = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid1)}`)).body.versions;
  let vEfL = null;
  for (const v of versEf) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid1)}&version=${v.v}`)).body;
    if (doc.clips.some((c) => c.id === "c_pg_ef_clip") && doc.exportFrame &&
        doc.exportFrame.x === 438 && doc.exportFrame.y === 0 && doc.exportFrame.w === 404 && doc.exportFrame.h === 720) {
      vEfL = v.v;
      break;
    }
  }
  assert.ok(vEfL, "Version history must preserve desktop draft L with full portrait exportFrame");
  assert.equal((await s.postJson("/api/versions", { action: "restore", project: pid1, version: vEfL })).status, 200);
  const restoredEf = (await s.getProject()).doc;
  assert.equal(restoredEf.clips.some((c) => c.id === "c_pg_ef_clip"), true);
  assert.deepEqual(restoredEf.exportFrame, { x: 438, y: 0, w: 404, h: 720 });
  await waitUntil(`(project.revision || 0) === ${restoredEf.revision}`);
  const efInEditor = await evalJs(`project.exportFrame`);
  assert.deepEqual(efInEditor, { x: 438, y: 0, w: 404, h: 720 }, "restored portrait exportFrame must appear in editor");

  // ── QQ Item 4: External project switch backs up old project's unsaved draft into old project's Version history ──
  const created = await s.postJson("/api/projects", { action: "new", name: "SecondProject", open: false });
  assert.equal(created.status, 200);
  const pid2 = created.body.id;

  await evalJs(`(() => {
    project.clips.push({ id: "c_qq4_old_proj_draft", kind: "text", mediaId: null, track: "V2", start: 0, duration: 1, props: { text: "OLD_PROJ_UNSAVED" } });
    runtime.unsavedDraft = true;
    runtime.draftSeq = (runtime.draftSeq || 0) + 1;
    runtime.saveTimer = setTimeout(() => {}, 60000);
    return true;
  })()`);
  // Externally switch active project to pid2
  const opened2 = await s.postJson("/api/projects", { action: "open", id: pid2 });
  assert.equal(opened2.status, 200);
  await waitUntil(`runtime.projectId === ${JSON.stringify(pid2)}`);

  // Old project pid1's unsaved draft MUST be backed up in pid1's Version history!
  const versPid1 = (await s.getJson(`/api/versions?project=${encodeURIComponent(pid1)}`)).body.versions;
  let foundOldDraft = false;
  for (const v of versPid1) {
    const doc = (await s.getJson(`/api/versions/file?project=${encodeURIComponent(pid1)}&version=${v.v}`)).body;
    if (doc.clips.some((c) => c.id === "c_qq4_old_proj_draft")) { foundOldDraft = true; break; }
  }
  assert.equal(foundOldDraft, true, "external project switch must back up old project's unsaved draft before switching");
});
