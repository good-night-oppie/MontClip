"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { makeDataDir, launch, readProject } = require("./helpers");
const { createProjects } = require("../server/projects");
const { createHistory } = require("../server/history");

function setup(t) {
  const dir = makeDataDir(t), projectFile = path.join(dir, "project.json");
  const P = createProjects({ dataDir: dir, projectFile, libraryDir: path.join(dir, "library") });
  const H = createHistory({ projects: P }), project = P.activeId();
  const folder = path.join(P.DIR, project, "history");
  const state = () => [fs.readFileSync(projectFile, "utf8"), ...fs.readdirSync(folder).sort()
    .map(f => [f, fs.readFileSync(path.join(folder, f), "utf8")])];
  const cut = { action: "cut", project, expectedRevision: 1, from: 1, to: 2 };
  return { dir, P, H, project, state, cut, folder, projectFile };
}

for (const action of ["undo", "redo"]) {
  for (const late of [false, true]) test(action + " rejects desktop save " + (late ? "at lease acquisition" : "after read"), t => {
    const { P, H, project, state, cut } = setup(t);
    let req = H.mobileCut(cut).next;
    if (action === "redo") req = H.mobileCut(req).next;
    const desktop = { ...P.readRoot(), name: "desktop", revision: req.expectedRevision + 1 };
    let saved;
    const insert = () => {
      P.saveOpen(desktop, { projectId: project, expectedRevision: req.expectedRevision });
      saved = state();
    };
    if (late) {
      const writer = require("../server/project-save"), original = writer.saveProject;
      t.mock.method(writer, "saveProject", (...args) => {
        writer.saveProject.mock.restore();
        insert();
        return original(...args);
      });
    } else insert();
    assert.throws(() => H.mobileCut(req), { code: "STALE_REVISION" });
    assert.deepEqual(state(), saved);
  });

  test(action + " is single use, even with a refreshed revision", t => {
    const { H, cut, state } = setup(t);
    let req = H.mobileCut(cut).next;
    if (action === "redo") req = H.mobileCut(req).next;
    const { revision } = H.mobileCut(req), saved = state();
    assert.throws(() => H.mobileCut(req), { code: "STALE_REVISION" });
    assert.throws(() => H.mobileCut({ ...req, expectedRevision: revision }), { code: "CUT_MISMATCH" });
    assert.deepEqual(state(), saved);
  });
}

test("cut, undo and redo bind project, cut, direction and snapshot and retain preimages", t => {
  const { P, H, cut, state, project } = setup(t);
  const original = P.readRoot();
  const other = P.create({ name: "other", open: false }).id;
  const manual = H.save(project).version.v;
  const undo = H.mobileCut(cut).next, edited = P.readRoot(), saved = state();
  assert.equal(edited.revision, 2);
  assert.equal(edited.clips.reduce((n, c) => n + c.duration, 0), 4);
  for (const patch of [{ project: other }, { project: null }, { cutId: "wrong" }, { cutId: null },
    { version: manual }, { version: null }, { action: "redo" }, { expectedRevision: "2" }]) {
    assert.throws(() => H.mobileCut({ ...undo, ...patch }));
    assert.deepEqual(state(), saved);
  }
  const redo = H.mobileCut(undo).next;
  assert.deepEqual(P.readRoot(), { ...original, revision: 3 });
  const again = H.mobileCut(redo).next;
  assert.deepEqual(P.readRoot(), { ...edited, revision: 4 });
  assert.equal(again.cutId, undo.cutId);
  assert.deepEqual(H.list(project).versions.map(v => [v.kind, v.revision]),
    [["restore", 3], ["restore", 2], ["agent", 1], ["manual", 1]]);
  assert.throws(() => H.mobileCut({ ...undo, expectedRevision: 4 }), { code: "CUT_MISMATCH" });
  assert.equal(H.mobileCut(again).revision, 5);
});

test("changed snapshot with same version and revision cannot be restored", t => {
  const { H, cut, state, folder } = setup(t);
  const req = H.mobileCut(cut).next;
  fs.writeFileSync(path.join(folder, "v0001.json"), JSON.stringify({ revision: 1, name: "other" }));
  const saved = state();
  assert.throws(() => H.mobileCut(req), { code: "CUT_SNAPSHOT_CHANGED" });
  assert.deepEqual(state(), saved);
});

test("switching the active project refuses a parked target and a substituted active id", t => {
  const { P, H, cut, state } = setup(t);
  const req = H.mobileCut(cut).next;
  const other = P.create({ name: "other" }).id, saved = state();
  assert.throws(() => H.mobileCut(req), { code: "PROJECT_CHANGED" });
  assert.throws(() => H.mobileCut({ ...req, project: other, expectedRevision: P.readRoot().revision }));
  assert.deepEqual(state(), saved);
});

test("failed project write never returns a new receipt or consumes the old one", t => {
  const { P, H, cut, projectFile, project } = setup(t);
  const req = H.mobileCut(cut).next, before = P.readRoot();
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === projectFile) throw new Error("simulated save failure");
    rename(src, dst);
  });
  assert.throws(() => H.mobileCut(req), /simulated save failure/);
  assert.deepEqual(P.readRoot(), before);
  assert.deepEqual(H.list(project).versions.map(v => v.revision), [2, 1]);
  mock.mock.restore();
  assert.equal(H.mobileCut(req).revision, 3);
});

test("REST without an editor: guarded cut and undo, stale redo, legacy restore unchanged", async t => {
  const dir = makeDataDir(t);
  const token = require("node:crypto").randomBytes(32).toString("hex");
  const base = await launch(t, dir, token);
  const headers = { "Content-Type": "application/json", "X-MontClip-Session": token };
  const post = (body, route = "/api/mobile-cut") => fetch(base + route, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const { project } = await (await fetch(base + "/api/versions", { headers })).json();
  const cut = { project, action: "cut", from: 1, to: 2, expectedRevision: 1 };
  const r = await post(cut);
  assert.equal(r.status, 200);
  const undo = (await r.json()).next;
  assert.equal((await post(cut)).status, 409);
  const redo = (await (await post(undo)).json()).next;
  assert.equal(redo.action, "redo");
  assert.equal((await post({ project, action: "restore", version: redo.version }, "/api/versions")).status, 200);
  const before = readProject(dir);
  assert.equal((await post(redo)).status, 409);
  assert.deepEqual(readProject(dir), before);
});

test("a live writer, invalid fields and a new engine instance fail closed", t => {
  const { P, H, cut, state, projectFile } = setup(t);
  assert.throws(() => H.mobileCut({ ...cut, force: true }), { code: "INVALID_MOBILE_CUT" });
  const req = H.mobileCut(cut).next, before = state();
  assert.throws(() => createHistory({ projects: P }).mobileCut(req), { code: "CUT_MISMATCH" });
  fs.writeFileSync(projectFile + ".writer-" + process.pid + "-" + require("node:crypto").randomUUID(), "");
  assert.throws(() => H.mobileCut(req), { code: "WRITER_BUSY" });
  assert.deepEqual(state(), before);
});

test("embedded editor event stream gets changes, only the worker may submit the receipt", async t => {
  const dir = makeDataDir(t), token = require("node:crypto").randomBytes(32).toString("hex");
  const base = await launch(t, dir, token);
  const worker = { "X-MontClip-Session": token };
  const boot = await fetch(base + "/?token=" + token, { redirect: "manual" });
  const page = { Cookie: boot.headers.get("set-cookie").split(";")[0] };
  const { project } = await (await fetch(base + "/api/versions", { headers: worker })).json();
  const post = (body, headers) => fetch(base + "/api/mobile-cut", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const stream = await fetch(base + "/api/events", { headers: page, signal: AbortSignal.timeout(8000) });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  try {
    const cut = { action: "cut", project, expectedRevision: 1, from: 1, to: 2 };
    assert.equal((await post(cut, page)).status, 403);
    const undo = (await (await post(cut, worker)).json()).next;
    assert.equal((await post(undo, page)).status, 403);
    const redo = (await (await post(undo, worker)).json()).next;
    assert.equal((await (await post(redo, worker)).json()).revision, 4);
    let events = "";
    while (!events.includes("event: change") || events.split("event: versions").length < 4) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      events += Buffer.from(chunk.value).toString();
    }
    assert.equal(events.split("event: versions").length - 1, 3);
  } finally { await reader.cancel(); }
});

test("a snapshot write error prevents the project save and preserves the old receipt", t => {
  const { H, cut, state, folder } = setup(t);
  const undo = H.mobileCut(cut).next, saved = state();
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (path.dirname(file) === folder) throw new Error("snapshot failed");
    return write(file, ...args);
  });
  assert.throws(() => H.mobileCut(undo), /snapshot failed/);
  assert.deepEqual(state(), saved);
  mock.mock.restore();
  assert.equal(H.mobileCut(undo).revision, 3);
});

test("an edit with a reused revision cannot be undone as a mobile cut", t => {
  const { P, H, cut, state, projectFile } = setup(t);
  const undo = H.mobileCut(cut).next;
  fs.writeFileSync(projectFile, JSON.stringify({ ...P.readRoot(), name: "different" }));
  const saved = state();
  assert.throws(() => H.mobileCut(undo), { code: "CUT_MISMATCH" });
  assert.deepEqual(state(), saved);
});

test("no-op range and out-of-order cut produce no undo receipt or version", t => {
  const { H, P, cut, project } = setup(t);
  assert.throws(() => H.mobileCut({ ...cut, from: 12, to: 13 }));
  assert.throws(() => H.mobileCut({ ...cut, expectedRevision: 0 }), { code: "STALE_REVISION" });
  assert.equal(H.list(project).versions.length, 0);
  assert.equal(P.readRoot().revision, 1);
});

test("embedded desktop PUT wins between the worker read and either inverse request", async t => {
  const dir = makeDataDir(t), token = require("node:crypto").randomBytes(32).toString("hex");
  const base = await launch(t, dir, token);
  const headers = { "X-MontClip-Session": token, "Content-Type": "application/json" };
  const boot = await fetch(base + "/?token=" + token, { redirect: "manual" });
  const Cookie = boot.headers.get("set-cookie").split(";")[0];
  const versions = async () => (await fetch(base + "/api/versions", { headers })).json();
  const { project } = await versions();
  const mobile = body => fetch(base + "/api/mobile-cut", { method: "POST", headers, body: JSON.stringify(body) });
  for (const action of ["undo", "redo"]) {
    const cut = { project, action: "cut", from: 1, to: 2, expectedRevision: readProject(dir).revision };
    let req = (await (await mobile(cut)).json()).next;
    if (action === "redo") req = (await (await mobile(req)).json()).next;
    const read = await fetch(base + "/api/project", { headers });
    const current = await read.json();
    assert.equal(read.headers.get("X-FableCut-Project"), project);
    assert.equal(current.revision, req.expectedRevision);
    const desktop = { ...current, name: "desktop-" + action, revision: current.revision + 1 };
    const put = await fetch(base + "/api/project", { method: "PUT", body: JSON.stringify(desktop),
      headers: { Cookie, "Content-Type": "application/json", "X-FableCut-Project": project,
        "X-MontClip-Base-Revision": String(current.revision) } });
    assert.equal(put.status, 200);
    const before = await versions();
    const stale = await mobile(req);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "STALE_REVISION");
    assert.deepEqual(readProject(dir), desktop);
    assert.deepEqual(await versions(), before);
  }
});

test("cut snapshots its actual parent under the lease, never an intervening desktop edit", t => {
  const { P, H, cut, project, projectFile, folder } = setup(t);
  const parent = { ...P.readRoot(), revision: 2, name: "desktop", marker: "keep" };
  const writer = require("../server/project-save"), original = writer.saveProject;
  t.mock.method(writer, "saveProject", (...args) => {
    writer.saveProject.mock.restore();
    assert.equal(fs.existsSync(folder), false);
    P.saveOpen(parent, { projectId: project, expectedRevision: 1 });
    return original(...args);
  });
  assert.throws(() => H.mobileCut(cut), { code: "STALE_REVISION" });
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(P.readRoot(), parent);
  const write = fs.writeFileSync;
  let guarded = false;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).endsWith("v0001.json")) {
      guarded = fs.readdirSync(path.dirname(projectFile)).some(name => name.startsWith("project.json.writer-"));
      assert.deepEqual(JSON.parse(args[0]), P.readRoot());
    }
    return write(file, ...args);
  });
  const undo = H.mobileCut({ ...cut, expectedRevision: 2 }).next;
  assert.equal(guarded, true);
  assert.equal(undo.expectedRevision, 3);
  assert.deepEqual(H.get(project, undo.version), parent);
  H.mobileCut(undo);
  assert.deepEqual(P.readRoot(), { ...parent, revision: 4 });
});

for (const action of ["cut", "undo", "redo"]) {
  for (const failure of ["backup", "project"]) test(action + " " + failure + " failure never rotates the receipt", t => {
    const { P, H, cut, projectFile, folder } = setup(t);
    const undo = H.mobileCut(cut).next;
    const live = action === "redo" ? H.mobileCut(undo).next : undo;
    const req = action === "cut" ? { ...cut, expectedRevision: live.expectedRevision } : live;
    const before = P.readRoot();
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (src, dst) => {
      if (failure === "project" ? dst === projectFile : path.dirname(dst) === folder)
        throw new Error("simulated " + failure + " failure");
      rename(src, dst);
    });
    assert.throws(() => H.mobileCut(req), { message: "simulated " + failure + " failure" });
    mock.mock.restore();
    assert.deepEqual(P.readRoot(), before);
    const wrong = { ...live, action: live.action === "undo" ? "redo" : "undo" };
    assert.throws(() => H.mobileCut(wrong), { code: "CUT_MISMATCH" });
    const result = H.mobileCut(live);
    assert.equal(result.next.cutId, live.cutId);
    assert.equal(result.next.action, wrong.action);
    assert.throws(() => H.mobileCut(live), { code: "STALE_REVISION" });
  });
}

for (const operation of ["switch", "restore"]) test(operation + " before lease acquisition wins without a mobile backup", t => {
  const { P, H, cut, state, project } = setup(t);
  const req = H.mobileCut(cut).next;
  const writer = require("../server/project-save"), original = writer.saveProject;
  let committed;
  t.mock.method(writer, "saveProject", (...args) => {
    writer.saveProject.mock.restore();
    if (operation === "switch") P.create({ name: "other" });
    else H.act({ action: "restore", project, version: req.version });
    committed = state();
    return original(...args);
  });
  assert.throws(() => H.mobileCut(req), { code: operation === "switch" ? "PROJECT_CHANGED" : "STALE_REVISION" });
  assert.deepEqual(state(), committed);
  if (operation === "switch") {
    P.open(project);
    assert.throws(() => H.mobileCut(req), { code: "STALE_REVISION" });
  }
});

async function embeddedWorker(t, dir) {
  const token = require("node:crypto").randomBytes(32).toString("hex");
  const base = await launch(t, dir, token);
  const headers = { "X-MontClip-Session": token, "Content-Type": "application/json" };
  const versions = async () => (await fetch(base + "/api/versions", { headers })).json();
  const { project } = await versions();
  const post = body => fetch(base + "/api/mobile-cut", { method: "POST", headers, body: JSON.stringify(body) });
  const cut = { project, action: "cut", expectedRevision: 1, from: 1, to: 2 };
  return { post, cut, versions, read: async () => (await fetch(base + "/api/project", { headers })).json() };
}

test("restart on the same data rejects the old receipt despite matching project and revision", async t => {
  const dir = makeDataDir(t);
  let undo, before, history;
  await t.test("first process commits and stops", async () => {
    const stop = [];
    const { post, cut, versions, read } = await embeddedWorker({ after: fn => stop.push(fn) }, dir);
    try {
      undo = (await (await post(cut)).json()).next;
      before = await read();
      history = await versions();
      assert.equal(before.revision, undo.expectedRevision);
    } finally { stop.forEach(fn => fn()); }
  });
  // The first server is signalled, not awaited. Retry until it has released the data folder.
  let second;
  for (let i = 0; !second; i++) {
    try { second = await embeddedWorker(t, dir); }
    catch (e) {
      if (i >= 40 || !/already editing/.test(e.message)) throw e;
      await new Promise(r => setTimeout(r, 250));
    }
  }
  const { post, versions, read, cut } = second;
  assert.equal(undo.project, cut.project);
  assert.deepEqual(await read(), before);
  const stale = await post(undo);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "CUT_MISMATCH");
  assert.deepEqual(await versions(), history);
  assert.deepEqual(await read(), before);
});

test("two concurrent deliveries of each inverse yield one commit and one conflict", async t => {
  const dir = makeDataDir(t);
  const { post, cut, versions, read } = await embeddedWorker(t, dir);
  let req = (await (await post(cut)).json()).next;
  for (const action of ["undo", "redo"]) {
    assert.equal(req.action, action);
    const count = (await versions()).versions.length;
    const pair = await Promise.all([post(req), post(req)]);
    assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
    const winner = await pair.find(r => r.ok).json();
    const loser = await pair.find(r => !r.ok).json();
    assert.equal(loser.code, "STALE_REVISION");
    assert.equal(loser.next, undefined);
    assert.equal((await versions()).versions.length, count + 1);
    assert.equal((await read()).revision, req.expectedRevision + 1);
    assert.equal(winner.next.expectedRevision, req.expectedRevision + 1);
    req = winner.next;
  }
});

test("discarded undo response leaves a committed edit, refresh cannot recover next", async t => {
  const dir = makeDataDir(t);
  const { post, cut, versions, read } = await embeddedWorker(t, dir);
  const original = await read();
  const undo = (await (await post(cut)).json()).next;
  const response = await post(undo);
  await response.body.cancel(); // Lose the body including the new receipt.
  assert.deepEqual(await read(), { ...original, revision: 3 });
  const history = await versions();
  assert.equal(history.versions.length, 2);
  assert.equal(history.next, undefined);
  const duplicate = await post(undo);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).next, undefined);
  assert.deepEqual(await versions(), history);
});
