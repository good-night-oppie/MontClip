"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluatePatch } = require("../server/patch-transaction");
const { makeDataDir, seedProject, startMcp, startServer } = require("./helpers");
const Captions = require("../captions");
const fs = require("node:fs");
const path = require("node:path");

const clip = (id, track) => ({ id, track, start: 0, duration: 2, kind: "text", props: { text: id } });
const project = { revision: 0, media: [], clips: [clip("main", "V1"), clip("insert", "V2")] };
const replace = { op: "replaceTrack", track: "V2", clips: [clip("next", "V2")] };
for (const dryRun of [true, false]) {
  test("strict revision and isolated replacement, dryRun=" + dryRun, () => {
    for (const baseRevision of [undefined, null, "", "0", false, NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 1]) {
      const receipt = evaluatePatch(project, { baseRevision, dryRun, ops: [replace] });
      assert.equal(receipt.ok, false);
      assert.equal(receipt.currentRevision, 0);
    }
    const receipt = evaluatePatch(project, { baseRevision: 0, dryRun, ops: [replace] });
    assert.equal(receipt.ok, true, receipt.message);
    assert.deepEqual(receipt.document.clips[0], project.clips[0]);
    assert.equal(receipt.document.clips[1].id, "next");
    assert.equal(project.clips[1].id, "insert");
  });
}
test("later failure identifies the operation and preserves the input", () => {
  const receipt = evaluatePatch(project, { baseRevision: 0, ops: [replace, { op: "removeClip", id: "missing" }] });
  assert.equal(receipt.failedOpIndex, 1);
  assert.equal(receipt.code, "ELEMENT_NOT_FOUND");
  assert.deepEqual(project.clips.map(c => c.id), ["main", "insert"]);
});

test("MCP preview and failed batch preserve bytes and mtime; commit advances once", async t => {
  const dir = makeDataDir(t, seedProject(project));
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });
  const file = path.join(dir, "project.json");
  const bytes = fs.readFileSync(file);
  const mtime = fs.statSync(file).mtimeMs;
  const patch = args => mcp.callTool("montclip_patch_project", args);
  const preview = await patch({ baseRevision: 0, ops: [replace], dryRun: true });
  assert.equal(preview.isError, false, preview.text);
  assert.deepEqual(JSON.parse(preview.text).changes.map(change => change.id), ["insert", "next"]);
  const rejected = await patch({ baseRevision: 0, ops: [replace, { op: "removeClip", id: "missing" }] });
  assert.equal(rejected.isError, true);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  const committed = await patch({ baseRevision: 0, ops: [replace] });
  assert.equal(committed.isError, false, committed.text);
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 1);
});

test("keyed patches reject invalid revisions before serializing or storing a receipt", async () => {
  const { createToolTasks } = require("../server/tool-tasks");
  const tasks = createToolTasks({ dir: __dirname });
  for (const baseRevision of [null, "", "0", false, NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(tasks.call({ scope: "test", name: "montclip_patch_project",
      args: { baseRevision, ops: [replace] }, key: "invalid" }, () => assert.fail()), /baseRevision/);
  }
});

test("REST and MCP reject mixed forced batches; native captions survive reopening", async t => {
  const caption = (id, track) => ({ ...clip(id, track), props: { caption: true, text: id } });
  const clips = [clip("main", "V1"), clip("insert", "V2"), clip("title", "V3"), caption("old", "V3"),
    caption("second", "V2"), { id: "voice", track: "A1", locked: true, kind: "audio", mediaId: "m_a", start: 0, duration: 2 }];
  const dir = makeDataDir(t, seedProject({ revision: 0, clips }));
  const { base } = await startServer(t, dir);
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  assert.ok(projectId);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });
  const file = path.join(dir, "project.json");
  const bytes = fs.readFileSync(file);
  const initialMtime = fs.statSync(file).mtimeMs;
  const events = new AbortController();
  t.after(() => events.abort());
  const stream = await fetch(base + "/api/events", { signal: events.signal });
  const reader = stream.body.getReader();
  await reader.read(); // server's initial hello
  let changes = "";
  const monitor = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        changes += Buffer.from(value).toString();
      }
    } catch (err) { if (!events.signal.aborted) throw err; }
  })();
  const rest = async args => (await fetch(base + "/api/project/patch", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId, ...args }) })).json();
  const caps = { op: "replaceCaptions", captions: [caption("new", "V3")] };
  for (const lockedTracks of [["V2"], ["V3"]]) {
    const source = seedProject({ revision: 0, clips, lockedTracks });
    for (const dryRun of [false, true]) {
      const refused = evaluatePatch(source, { baseRevision: 0, dryRun, ops: [caps] });
      assert.equal(refused.code, "LOCKED");
      assert.deepEqual(source.clips, clips);
    }
  }
  for (const dryRun of [false, true]) {
    for (const [input, expected, index] of [
      [{ ops: [caps, { op: "removeClip", id: "title", force: true }] }, "APPROVAL_REQUIRED", 1],
      [{ ops: [caps], force: true }, "APPROVAL_REQUIRED", null],
      [{ ops: [caps, { op: "removeClip", id: "voice" }] }, "LOCKED", 1],
      [{ ops: [caps, { op: "removeClip", id: "unlocked-missing" }] }, "ELEMENT_NOT_FOUND", 1],
    ]) {
      const args = { baseRevision: 0, dryRun, ...input };
      const http = await rest(args);
      const rpc = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: args });
      assert.equal(rpc.result.isError, true);
      for (const receipt of [http, rpc.result.structuredContent]) {
        assert.equal(receipt.code, expected);
        assert.equal(receipt.failedOpIndex, index);
        assert.equal(receipt.currentRevision, 0);
      }
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
  }
  assert.equal((await rest({ baseRevision: 0, dryRun: true, ops: [caps] })).ok, true);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(fs.statSync(file).mtimeMs, initialMtime);
  assert.doesNotMatch(changes, /event: change/);
  const applied = await rest({ baseRevision: 0, ops: [caps] });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const reopened = await (await fetch(base + "/api/project")).json();
  assert.deepEqual(reopened.clips.filter(Captions.isCaption).map(c => c.id), ["new"]);
  assert.deepEqual(reopened.clips.filter(c => !Captions.isCaption(c)), clips.filter(c => !Captions.isCaption(c)));
  assert.equal(Object.hasOwn(reopened, "captions"), false);
  assert.equal((await rest({ baseRevision: 1, ops: [{ ...caps, captions: [] }] })).revision, 2);
  const first = { baseRevision: 2, ops: [{ op: "updateClip", id: "title", set: { start: 1 } }] };
  const second = { baseRevision: 2, ops: [{ op: "updateClip", id: "title", set: { start: 3 } }] };
  const [http, stdio] = await Promise.all([rest(first), mcp.callTool("montclip_patch_project", second)]);
  assert.equal(Number(http.ok) + Number(!stdio.isError), 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 3);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.match(changes, /event: change/);
  events.abort();
  await monitor;
});
