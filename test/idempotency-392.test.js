"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeDataDir, tmpDir, seedProject, readProject, startServer, startMcp } = require("./helpers");

let HAS_FFMPEG = false;
try { HAS_FFMPEG = require("../server/ffmpeg-path").available("ffmpeg"); } catch {}
const skipFfmpeg = HAS_FFMPEG ? false : "export requests need ffmpeg on PATH";

function fakeTab(t, base) {
  const tickets = [];
  const waiters = [];
  let seen = 0;
  let buf = "";
  const req = http.get(base + "/api/events", (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (ev !== "export") continue;
        seen++;
        const ticket = JSON.parse(data);
        const w = waiters.shift();
        if (w) w(ticket); else tickets.push(ticket);
      }
    });
  });
  req.on("error", () => {});
  t.after(() => req.destroy());
  return {
    get spawnCount() { return seen; },
    next: (ms = 8000) => tickets.length ? Promise.resolve(tickets.shift()) : new Promise((resolve, reject) => {
      const w = (tk) => { clearTimeout(tm); resolve(tk); };
      const tm = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(new Error("timed out waiting for export ticket")); }, ms);
      waiters.push(w);
    }),
    connected: async () => {
      for (let i = 0; i < 100 && !req.socket?.readyState; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 100));
    },
  };
}

const postJSON = (base, p, body) => fetch(base + p, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const getJSON = (base, p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json() }));

test("Compliance #4: dryRun, formal commit, and idempotencyKey digest share the exact same checkBaseRevision validator", () => {
  const PatchTx = require("../server/patch-transaction");
  const Idem = require("../server/idempotency");
  assert.equal(typeof PatchTx.checkBaseRevision, "function");
  assert.equal(Idem.checkBaseRevision, PatchTx.checkBaseRevision, "idempotency module re-uses the exact same function reference");

  const populated = seedProject({ revision: 0 });
  const empty = seedProject({ revision: 0, clips: [], media: [] });
  const ops = [{ op: "setProject", set: { name: "Checked" } }];
  const badValues = [undefined, null, "", "0", false, true, NaN, Infinity, -Infinity, -1, -0.1, 1.5, Number.MAX_SAFE_INTEGER + 1, {}, []];

  for (const bad of badValues) {
    // 1. dryRun preview entry
    const preview = PatchTx.evaluatePatch(populated, { baseRevision: bad, dryRun: true, ops });
    assert.equal(preview.ok, false);
    assert.equal(preview.code, "INVALID_BASE_REVISION");

    // 2. formal commit entry
    const commit = PatchTx.evaluatePatch(populated, { baseRevision: bad, dryRun: false, ops });
    assert.equal(commit.ok, false);
    assert.equal(commit.code, "INVALID_BASE_REVISION");

    // 3. idempotencyKey request digest entry
    assert.throws(
      () => Idem.patchRequestDigest({ baseRevision: bad, ops }, { required: true }),
      (err) => err && err.code === "INVALID_BASE_REVISION" && /non-negative safe integer/.test(err.message)
    );
  }

  // Omitted baseRevision: refused when required=true, distinct from 0 when required=false
  assert.equal(PatchTx.evaluatePatch(populated, { dryRun: true, ops }).code, "INVALID_BASE_REVISION");
  assert.equal(PatchTx.evaluatePatch(populated, { dryRun: false, ops }).code, "INVALID_BASE_REVISION");
  assert.throws(() => Idem.patchRequestDigest({ ops }, { required: true }), { code: "INVALID_BASE_REVISION" });

  const omittedDigest = Idem.patchRequestDigest({ ops }, { required: false });
  const zeroDigest = Idem.patchRequestDigest({ baseRevision: 0, ops }, { required: false });
  assert.notEqual(omittedDigest.digest, zeroDigest.digest, "omitted baseRevision and baseRevision:0 produce distinct digests");
});

test("Public contract exposes only idempotencyKey and refuses toolCallId and malformed keys", async (t) => {
  const TOOLS = require("../server/mcp-tools");
  for (const tool of TOOLS) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties || {}, "toolCallId"), false, `${tool.name} must never expose toolCallId`);
  }
  for (const name of ["montclip_patch_project", "montclip_export"]) {
    const tool = TOOLS.find((x) => x.name === name);
    assert.ok(tool.inputSchema.properties.idempotencyKey, `${name} exposes idempotencyKey`);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, "idempotency_key"), false, `${name} exposes single key only`);
  }

  const dir = makeDataDir(t, seedProject({ revision: 0 }));
  const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // toolCallId is rejected on HTTP and MCP
  const httpToolCall = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, toolCallId: "tc_1", ops: [{ op: "setProject", set: { name: "No" } }],
  });
  assert.equal(httpToolCall.status, 400);

  const mcpToolCall = await mcp.callTool("montclip_patch_project", {
    baseRevision: 0, toolCallId: "tc_1", ops: [{ op: "setProject", set: { name: "No" } }],
  });
  assert.equal(mcpToolCall.isError, true);

  for (const badKey of ["", "   ", "has space", "../up", "a/b", "a\\b", ".", "..", "k".repeat(129), 42, null, {}]) {
    const res = await postJSON(base, "/api/project/patch", {
      projectId, baseRevision: 0, idempotencyKey: badKey, ops: [{ op: "setProject", set: { name: "BadKey" } }],
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "INVALID_IDEMPOTENCY_KEY");
  }
  assert.equal(readProject(dir).revision, 0);
});

test("V1: patch idempotency replays without disk write, rejects changed ops/baseRevision with 409 IDEMPOTENCY_CONFLICT, rejects post-advance replay with 409 CONFLICT, and isolates dryRun", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 0 }));
  const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });
  const projectFile = path.join(dir, "project.json");
  const ledgerFile = path.join(dir, "analysis", "idempotency-ledger.json");

  const ops = [{ op: "updateClip", id: "c_a", set: { start: 1, duration: 4 } }];

  // 1. dryRun:true with idempotencyKey must NOT write ledger or touch project.json
  const mtime0 = fs.statSync(projectFile).mtimeMs;
  const previewHttp = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, dryRun: true, idempotencyKey: "patch-v1-http", ops,
  });
  assert.equal(previewHttp.status, 200);
  assert.equal(previewHttp.body.dryRun, true);
  assert.equal(fs.statSync(projectFile).mtimeMs, mtime0);
  assert.equal(fs.existsSync(ledgerFile), false, "dryRun must not pollute formal idempotency ledger");

  // 2. First formal commit advances revision 0 -> 1
  const firstHttp = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, idempotencyKey: "patch-v1-http", ops,
  });
  assert.equal(firstHttp.status, 200);
  assert.equal(firstHttp.body.ok, true);
  assert.equal(firstHttp.body.revision, 1);
  assert.equal(Boolean(firstHttp.body.replayed), false);

  const bytesAfterFirst = fs.readFileSync(projectFile);
  const mtimeAfterFirst = fs.statSync(projectFile).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));

  // 3. Second call with same key & canonical-equivalent ops -> replayed:true, zero disk write, revision stays 1
  const reorderedOps = [{ set: { duration: 4, start: 1 }, id: "c_a", op: "updateClip" }];
  const replayHttp = await postJSON(base, "/api/project/patch", {
    ops: reorderedOps, idempotencyKey: "patch-v1-http", baseRevision: 0, projectId,
  });
  assert.equal(replayHttp.status, 200);
  assert.equal(replayHttp.body.ok, true);
  assert.equal(replayHttp.body.replayed, true);
  assert.equal(replayHttp.body.revision, 1);
  assert.equal(fs.statSync(projectFile).mtimeMs, mtimeAfterFirst, "zero second disk write on replay");
  assert.deepEqual(fs.readFileSync(projectFile), bytesAfterFirst);

  // 4. Same key with different ops -> 409 IDEMPOTENCY_CONFLICT
  const diffOps = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, idempotencyKey: "patch-v1-http",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 2, duration: 3 } }],
  });
  assert.equal(diffOps.status, 409);
  assert.equal(diffOps.body.code, "IDEMPOTENCY_CONFLICT");

  // 5. Same key with different baseRevision -> 409 IDEMPOTENCY_CONFLICT (must NOT apply a second time!)
  const diffRev = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 1, idempotencyKey: "patch-v1-http", ops,
  });
  assert.equal(diffRev.status, 409);
  assert.equal(diffRev.body.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(readProject(dir).revision, 1);

  // 6. MCP montclip_patch_project idempotency: commit -> replay -> intervening edit -> 409 CONFLICT
  const mcpOps = [{ op: "setProject", set: { name: "MCP Idempotent" } }];
  const mcpFirst = await mcp.callTool("montclip_patch_project", {
    baseRevision: 1, idempotencyKey: "patch-v1-mcp", ops: mcpOps,
  });
  assert.equal(mcpFirst.isError, false, mcpFirst.text);
  const mcpFirstBody = JSON.parse(mcpFirst.text);
  assert.equal(mcpFirstBody.revision, 2);
  assert.equal(mcpFirstBody.replayed, false);

  const mtimeAfterMcp = fs.statSync(projectFile).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  const mcpReplay = await mcp.callTool("montclip_patch_project", {
    baseRevision: 1, idempotencyKey: "patch-v1-mcp", ops: mcpOps,
  });
  assert.equal(mcpReplay.isError, false, mcpReplay.text);
  const mcpReplayBody = JSON.parse(mcpReplay.text);
  assert.equal(mcpReplayBody.replayed, true);
  assert.equal(mcpReplayBody.revision, 2);
  assert.equal(fs.statSync(projectFile).mtimeMs, mtimeAfterMcp);

  // Intervening edit advances revision 2 -> 3
  const intervening = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 2, idempotencyKey: "patch-v1-next",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  });
  assert.equal(intervening.status, 200);
  assert.equal(intervening.body.revision, 3);

  // Replaying earlier key after project moved on -> 409 CONFLICT on both HTTP and MCP
  const staleHttpReplay = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, idempotencyKey: "patch-v1-http", ops,
  });
  assert.equal(staleHttpReplay.status, 409);
  assert.equal(staleHttpReplay.body.code, "CONFLICT");

  const staleMcpReplay = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { baseRevision: 1, idempotencyKey: "patch-v1-mcp", ops: mcpOps },
  });
  assert.equal(staleMcpReplay.result.isError, true);
  assert.equal(staleMcpReplay.result.structuredContent.code, "CONFLICT");
  assert.equal(readProject(dir).revision, 3);
});

test("V2: export idempotency reuses in-flight/completed jobs (spawnCount===1) and replays only missing segment [2] in 3-segment export", { skip: skipFfmpeg }, async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const { base } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    MONTCLIP_CHROME: path.join(dir, "no-such-browser"),
  });
  await fetch(base + "/api/projects");
  const tab = fakeTab(t, base);
  await tab.connected();

  // Part A: Concurrent duplicate single-export requests spawn only 1 job
  const reqBody = { idempotencyKey: "exp-single-1", where: "tab", start: 0, end: 2, profile: "prores422" };
  const [r1, r2] = await Promise.all([
    postJSON(base, "/api/export/request", reqBody),
    postJSON(base, "/api/export/request", reqBody),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r1.body.id, r2.body.id, "concurrent calls share one jobId");
  assert.equal(Number(Boolean(r1.body.replayed)) + Number(Boolean(r2.body.replayed)), 1);

  const ticket1 = await tab.next();
  assert.equal(tab.spawnCount, 1, "only 1 render ticket issued");
  assert.equal(ticket1.id, r1.body.id);

  // Sequential retry while running still returns the same running job
  await postJSON(base, "/api/export/job/claim?id=" + ticket1.id, { tabId: "tab_1", hidden: false });
  const r3 = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(r3.status, 200);
  assert.equal(r3.body.id, ticket1.id);
  assert.equal(r3.body.replayed, true);
  assert.equal(tab.spawnCount, 1);

  // Same key with different export range -> 409 IDEMPOTENCY_CONFLICT
  const conflict = await postJSON(base, "/api/export/request", { ...reqBody, end: 3 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");

  // Finish single export -> subsequent call returns completed receipt without spawning a 2nd job
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });
  fs.writeFileSync(path.join(dir, "exports", "single_1.mov"), Buffer.from("synthetic-prores-1"));
  await postJSON(base, "/api/export/job/report?id=" + ticket1.id, {
    tabId: "tab_1", hidden: false, status: "done", src: "/exports/single_1.mov",
  });

  const doneReplay = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(doneReplay.status, 200);
  assert.equal(doneReplay.body.status, "done");
  assert.equal(doneReplay.body.replayed, true);
  assert.equal(doneReplay.body.src, "/exports/single_1.mov");
  assert.equal(tab.spawnCount, 1);

  // Part B: 3-segment export where segments 0 and 1 complete and segment 2 fails; replay encodes ONLY segment [2]
  const segReq = {
    idempotencyKey: "exp-3seg-v2",
    where: "tab",
    profile: "prores422",
    segments: [
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
    ],
  };
  const segStart1 = await postJSON(base, "/api/export/request", segReq);
  assert.equal(segStart1.status, 200, JSON.stringify(segStart1.body));

  // Segment 0 succeeds
  const s0 = await tab.next();
  assert.deepEqual(s0.range, { start: 0, end: 1 });
  await postJSON(base, "/api/export/job/claim?id=" + s0.id, { tabId: "tab_1", hidden: false });
  fs.writeFileSync(path.join(dir, "exports", "seg_0.mov"), Buffer.from("segment-0-bytes"));
  await postJSON(base, "/api/export/job/report?id=" + s0.id, { tabId: "tab_1", hidden: false, status: "done", src: "/exports/seg_0.mov" });

  // Segment 1 succeeds
  const s1 = await tab.next();
  assert.deepEqual(s1.range, { start: 1, end: 2 });
  await postJSON(base, "/api/export/job/claim?id=" + s1.id, { tabId: "tab_1", hidden: false });
  fs.writeFileSync(path.join(dir, "exports", "seg_1.mov"), Buffer.from("segment-1-bytes"));
  await postJSON(base, "/api/export/job/report?id=" + s1.id, { tabId: "tab_1", hidden: false, status: "done", src: "/exports/seg_1.mov" });

  // Segment 2 fails mid-way
  const s2Fail = await tab.next();
  assert.deepEqual(s2Fail.range, { start: 2, end: 3 });
  await postJSON(base, "/api/export/job/claim?id=" + s2Fail.id, { tabId: "tab_1", hidden: false });
  await postJSON(base, "/api/export/job/report?id=" + s2Fail.id, { tabId: "tab_1", hidden: false, status: "failed", error: "simulated crash on segment 2" });

  for (let i = 0; i < 40; i++) {
    const st = await getJSON(base, "/api/export/job?id=" + encodeURIComponent(segStart1.body.id));
    if (st.body.status === "failed") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const spawnsBeforeReplay = tab.spawnCount;

  // Replay same 3-segment export -> ONLY segment 2 is requested!
  const segReplay = await postJSON(base, "/api/export/request", segReq);
  assert.equal(segReplay.status, 200, JSON.stringify(segReplay.body));
  const s2Retry = await tab.next();
  assert.deepEqual(s2Retry.range, { start: 2, end: 3 }, "replay skips segments 0 and 1 and starts directly at segment 2");
  await postJSON(base, "/api/export/job/claim?id=" + s2Retry.id, { tabId: "tab_1", hidden: false });
  fs.writeFileSync(path.join(dir, "exports", "seg_2.mov"), Buffer.from("segment-2-bytes"));
  await postJSON(base, "/api/export/job/report?id=" + s2Retry.id, { tabId: "tab_1", hidden: false, status: "done", src: "/exports/seg_2.mov" });

  let finalJob = null;
  for (let i = 0; i < 50; i++) {
    const st = await getJSON(base, "/api/export/job?id=" + encodeURIComponent(segReplay.body.id));
    if (st.body.status === "done") { finalJob = st.body; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(finalJob && finalJob.status === "done", JSON.stringify(finalJob));
  assert.equal(tab.spawnCount - spawnsBeforeReplay, 1, "replay spawned exactly 1 encode");
  assert.deepEqual(finalJob.result.encodedSegments, [2]);
  assert.deepEqual(finalJob.result.reusedSegments, [0, 1]);

  // Replay once all 3 segments exist -> immediate done with 0 encodes
  const allDone = await postJSON(base, "/api/export/request", segReq);
  assert.equal(allDone.status, 200);
  assert.equal(allDone.body.status, "done");
  assert.equal(allDone.body.replayed, true);
  assert.deepEqual(allDone.body.result.encodedSegments, []);
  assert.equal(tab.spawnCount - spawnsBeforeReplay, 1);
});

test("V3 & Compliance #4: private directory path and induced errors leak zero absolute paths, usernames, or billing fields", { skip: skipFfmpeg }, async (t) => {
  const secretMarker = "secret_streamer_name_392";
  const root = tmpDir(t, "mc392-");
  const dir = path.join(root, "Users", secretMarker, "workspace_data");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(seedProject({ revision: 0 }), null, 2));

  const { base, port } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    MONTCLIP_CHROME: path.join(dir, "missing_chrome_binary"),
  });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const tab = fakeTab(t, base);
  await tab.connected();
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const payloads = [];
  const collect = (label, value) => { payloads.push([label, value]); return value; };

  // 1. Successful patch & replay
  collect("patch1", await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, idempotencyKey: "priv-patch-1",
    ops: [{ op: "setProject", set: { name: "Clean Title" } }],
  }));
  collect("patch1-replay", await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 0, idempotencyKey: "priv-patch-1",
    ops: [{ op: "setProject", set: { name: "Clean Title" } }],
  }));
  collect("patch1-conflict", await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 1, idempotencyKey: "priv-patch-1",
    ops: [{ op: "setProject", set: { name: "Different" } }],
  }));

  // 2. Successful MCP export & failed export with private path inside raw error
  const expStart = collect("exp-start", await postJSON(base, "/api/export/request", {
    idempotencyKey: "priv-exp-1", where: "tab", start: 0, end: 1, profile: "prores422",
  }));
  const tk = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + tk.id, { tabId: "tab_p", hidden: false });
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });
  fs.writeFileSync(path.join(dir, "exports", "clean.mov"), Buffer.from("clean-video"));
  await postJSON(base, "/api/export/job/report?id=" + tk.id, {
    tabId: "tab_p", hidden: false, status: "done", src: "/exports/clean.mov",
  });
  collect("mcp-exp-done", await mcp.callTool("montclip_export", {
    idempotencyKey: "priv-exp-1", where: "tab", start: 0, end: 1, profile: "prores422",
  }));

  const failStart = collect("exp-fail-start", await postJSON(base, "/api/export/request", {
    idempotencyKey: "priv-exp-fail", where: "tab", start: 0, end: 2, profile: "prores422",
  }));
  const tkFail = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + tkFail.id, { tabId: "tab_p", hidden: false });
  await postJSON(base, "/api/export/job/report?id=" + tkFail.id, {
    tabId: "tab_p", hidden: false, status: "failed", code: "EXPORT_FAILED",
    error: `ffmpeg failed opening ${path.join(dir, "exports", "broken.mov")} for user ${os.userInfo().username}`,
  });
  collect("http-exp-failed-job", await getJSON(base, "/api/export/job?id=" + encodeURIComponent(failStart.body.id)));
  collect("mcp-exp-failed-job", await mcp.callTool("montclip_export", { job: failStart.body.id }));

  // 3. Induced filesystem error when project.json is temporarily missing
  const savedProject = fs.readFileSync(path.join(dir, "project.json"));
  fs.rmSync(path.join(dir, "project.json"));
  try {
    collect("http-missing-project-patch", await postJSON(base, "/api/project/patch", {
      projectId, baseRevision: 1, idempotencyKey: "priv-err", ops: [{ op: "setProject", set: { name: "Err" } }],
    }));
    collect("mcp-missing-project-patch", await mcp.callTool("montclip_patch_project", {
      baseRevision: 1, idempotencyKey: "priv-err", ops: [{ op: "setProject", set: { name: "Err" } }],
    }));
  } finally {
    fs.writeFileSync(path.join(dir, "project.json"), savedProject);
  }

  // 4. Inspect persisted ledger file as well
  const ledgerRaw = fs.readFileSync(path.join(dir, "analysis", "idempotency-ledger.json"), "utf8");
  collect("ledger-disk", JSON.parse(ledgerRaw));

  const sysUser = (() => { try { return os.userInfo().username || ""; } catch { return ""; } })();
  const billingRe = /"(?:cost|price|quote|billed|quota|balance|credits|tokensUsed|amountUsd|fee|toolCallId)"\s*:/i;
  const absPathRe = /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\[^\\/\s"][\\/]|\/(?:Users|home|tmp|var|private)\/)/;

  for (const [label, item] of payloads) {
    const serialized = JSON.stringify(item);
    assert.equal(serialized.includes(secretMarker), false, `${label} leaked private dir marker: ${serialized}`);
    if (sysUser.length >= 3 && !["root", "app", "api"].includes(sysUser.toLowerCase())) {
      assert.equal(serialized.includes(sysUser), false, `${label} leaked OS username: ${serialized}`);
    }
    assert.doesNotMatch(serialized, absPathRe, `${label} leaked host absolute path: ${serialized}`);
    assert.doesNotMatch(serialized, billingRe, `${label} contained forbidden billing/session key: ${serialized}`);
  }
});

test("Bounded local ledger evicts oldest entries beyond MAX_ENTRIES (200)", (t) => {
  const { createIdempotencyLedger, MAX_ENTRIES } = require("../server/idempotency");
  assert.equal(MAX_ENTRIES, 200);
  const dir = tmpDir(t, "ledger-bound-");
  const ledger = createIdempotencyLedger({ dataDir: dir });
  for (let i = 0; i < 225; i++) {
    ledger.savePatch({
      projectId: "p_1",
      sequenceId: "default",
      surface: "http:/api/project/patch",
      idempotencyKey: `key-${i}`,
      digest: String(i).padStart(64, "0"),
      hasBaseRevision: true,
      committedRevision: i + 1,
      receipt: { ok: true, revision: i + 1, dryRun: false, changes: [], notes: [] },
    });
  }
  const disk = JSON.parse(fs.readFileSync(path.join(dir, "analysis", "idempotency-ledger.json"), "utf8"));
  assert.equal(disk.entries.length, 200);
  assert.equal(disk.entries[0].idempotencyKey, "key-25");
  assert.equal(disk.entries[199].idempotencyKey, "key-224");
});

test("HTTP and MCP API surfaces enforce shared checkBaseRevision across dryRun, commit, and idempotencyKey, plus PUT /api/project idempotency", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 0 }));
  const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const ops = [{ op: "updateClip", id: "c_a", set: { start: 0.25 } }];
  for (const bad of ["", "0", false, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const mode of [
      { dryRun: true, baseRevision: bad },
      { dryRun: false, baseRevision: bad },
      { idempotencyKey: "bad-rev-check", baseRevision: bad },
    ]) {
      const httpRes = await postJSON(base, "/api/project/patch", { projectId, ops, ...mode });
      assert.equal(httpRes.status, 409);
      assert.equal(httpRes.body.code, "INVALID_BASE_REVISION");

      const mcpRes = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: { ops, ...mode } });
      assert.equal(mcpRes.result.isError, true);
      assert.equal(mcpRes.result.structuredContent.code, "INVALID_BASE_REVISION");
    }
  }
  for (const mode of [{ dryRun: true, baseRevision: null }, { dryRun: false, baseRevision: null }]) {
    const httpRes = await postJSON(base, "/api/project/patch", { projectId, ops, ...mode });
    assert.equal(httpRes.status, 409);
    assert.equal(httpRes.body.code, "INVALID_BASE_REVISION");

    const mcpRes = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: { ops, ...mode } });
    assert.equal(mcpRes.result.isError, true);
    assert.equal(mcpRes.result.structuredContent.code, "INVALID_BASE_REVISION");
  }

  // PUT /api/project optional idempotencyKey strips key from saved document, replays cleanly, and detects conflicts
  const cur = readProject(dir);
  const nextDoc = { ...cur, revision: 1, name: "PUT Idempotent", idempotencyKey: "put-key-1" };
  const put1 = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify(nextDoc),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(put1.status, 200);
  assert.equal(put1.body.revision, 1);
  assert.equal(put1.body.replayed, false);
  assert.equal(Object.hasOwn(readProject(dir), "idempotencyKey"), false, "idempotencyKey never persisted into project.json");

  const put2 = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify(nextDoc),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(put2.status, 200);
  assert.equal(put2.body.replayed, true);
  assert.equal(put2.body.revision, 1);

  const putConflict = await fetch(base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({ ...nextDoc, name: "Mutated" }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal(putConflict.status, 409);
  assert.equal(putConflict.body.code, "IDEMPOTENCY_CONFLICT");
});

test("Regression #1 (blocker): segmented concat:true failure marks job failed (never returns last segment as done) and preserves completed segments for retry", { skip: skipFfmpeg }, async (t) => {
  const FF = require("../server/ffmpeg-path");
  const ffBin = FF.path("ffmpeg");
  const scratch = tmpDir(t, "concat-src-");
  const valid0 = path.join(scratch, "valid0.mov");
  const valid1 = path.join(scratch, "valid1.mov");
  for (const [out, color] of [[valid0, "black"], [valid1, "blue"]]) {
    const gen = spawnSync(ffBin, [
      "-hide_banner", "-v", "error", "-y",
      "-f", "lavfi", "-i", `color=c=${color}:s=64x64:r=10:d=0.2`,
      "-c:v", "prores_ks", out,
    ], { encoding: "utf8" });
    assert.equal(gen.status, 0, gen.stderr);
  }

  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const { base } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    MONTCLIP_CHROME: path.join(dir, "no-such-browser"),
  });
  await fetch(base + "/api/projects");
  const tab = fakeTab(t, base);
  await tab.connected();
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });

  const reqBody = {
    idempotencyKey: "concat-fail-392",
    where: "tab",
    profile: "prores422",
    concat: true,
    segments: [
      { start: 0, end: 1 },
      { start: 1, end: 2 },
    ],
  };

  const start1 = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(start1.status, 200, JSON.stringify(start1.body));

  // Segment 0 writes a valid ProRes container; segment 1 writes corrupt non-container bytes so ffmpeg -f concat fails
  const t0 = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + t0.id, { tabId: "tab_c", hidden: false });
  fs.copyFileSync(valid0, path.join(dir, "exports", "cseg_0.mov"));
  await postJSON(base, "/api/export/job/report?id=" + t0.id, { tabId: "tab_c", hidden: false, status: "done", src: "/exports/cseg_0.mov" });

  const t1 = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + t1.id, { tabId: "tab_c", hidden: false });
  fs.writeFileSync(path.join(dir, "exports", "cseg_1.mov"), Buffer.from("not-a-valid-mov-container"));
  await postJSON(base, "/api/export/job/report?id=" + t1.id, { tabId: "tab_c", hidden: false, status: "done", src: "/exports/cseg_1.mov" });

  let settled1 = null;
  for (let i = 0; i < 80; i++) {
    const st = await getJSON(base, "/api/export/job?id=" + encodeURIComponent(start1.body.id));
    if (st.body.status !== "running" && st.body.status !== "pending") { settled1 = st.body; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(settled1, "segmented job settled");
  assert.equal(settled1.status, "failed", `concat failure must NOT report done: ${JSON.stringify(settled1)}`);
  assert.equal(settled1.src, null, "failed concat must NOT fall back to last segment src");
  assert.equal(settled1.code, "EXPORT_CONCAT_FAILED");
  assert.doesNotMatch(String(settled1.error || ""), /\/(?:tmp|home|Users)\/|[A-Za-z]:[\\/]/, "concat error message scrubbed of host paths");

  const ledger1 = JSON.parse(fs.readFileSync(path.join(dir, "analysis", "idempotency-ledger.json"), "utf8"));
  const entry1 = ledger1.entries.find((e) => e.idempotencyKey === "concat-fail-392");
  assert.ok(entry1, "failed concat recorded in ledger");
  assert.equal(entry1.status, "failed");
  assert.equal(entry1.receipt, null, "failed concat must never store a done receipt");
  assert.equal(entry1.segments.length, 2, "completed segment records preserved in ledger");

  // Remove corrupt segment 1; retry with same key must reuse segment 0 and only re-encode segment 1, then succeed concat
  fs.rmSync(path.join(dir, "exports", "cseg_1.mov"));
  const spawnsBeforeRetry = tab.spawnCount;
  const start2 = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(start2.status, 200, JSON.stringify(start2.body));

  const t1Retry = await tab.next();
  assert.deepEqual(t1Retry.range, { start: 1, end: 2 }, "reused valid segment 0 and requested only segment 1");
  await postJSON(base, "/api/export/job/claim?id=" + t1Retry.id, { tabId: "tab_c", hidden: false });
  fs.copyFileSync(valid1, path.join(dir, "exports", "cseg_1.mov"));
  await postJSON(base, "/api/export/job/report?id=" + t1Retry.id, { tabId: "tab_c", hidden: false, status: "done", src: "/exports/cseg_1.mov" });

  let settled2 = null;
  for (let i = 0; i < 80; i++) {
    const st = await getJSON(base, "/api/export/job?id=" + encodeURIComponent(start2.body.id));
    if (st.body.status !== "running" && st.body.status !== "pending") { settled2 = st.body; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(settled2 && settled2.status === "done", JSON.stringify(settled2));
  assert.equal(tab.spawnCount - spawnsBeforeRetry, 1);
  assert.deepEqual(settled2.result.reusedSegments, [0]);
  assert.deepEqual(settled2.result.encodedSegments, [1]);
  assert.match(settled2.src, /^\/exports\/joined_xs_/);
  const joinedPath = path.join(dir, "exports", decodeURIComponent(settled2.src.replace(/^\/exports\//, "")));
  assert.ok(fs.existsSync(joinedPath) && fs.statSync(joinedPath).size > 0, "concatenated output exists and is non-empty");

  // Delete ONLY the joined file while both valid segments remain: retry must reuse [0, 1] (0 spawns) and re-run concat
  fs.rmSync(joinedPath);
  const spawnsBeforeRemux = tab.spawnCount;
  const start3 = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(start3.status, 200);
  let settled3 = start3.body;
  for (let i = 0; i < 80 && (settled3.status === "running" || settled3.status === "pending"); i++) {
    await new Promise((r) => setTimeout(r, 25));
    settled3 = (await getJSON(base, "/api/export/job?id=" + encodeURIComponent(start3.body.id))).body;
  }
  assert.equal(settled3.status, "done", JSON.stringify(settled3));
  assert.equal(tab.spawnCount - spawnsBeforeRemux, 0, "0 segment renders needed when re-merging preserved valid segments");
  assert.deepEqual(settled3.result.reusedSegments, [0, 1]);
  assert.deepEqual(settled3.result.encodedSegments, []);
});

test("Regression #2 (major): multi-output export (result.outputs) records and verifies every output file hash on replay", { skip: skipFfmpeg }, async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const { base } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    MONTCLIP_CHROME: path.join(dir, "no-such-browser"),
  });
  await fetch(base + "/api/projects");
  const tab = fakeTab(t, base);
  await tab.connected();
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });

  const reqBody = { idempotencyKey: "multi-out-392", where: "tab", start: 0, end: 2, profile: "prores422" };
  const r1 = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(r1.status, 200);
  const tk1 = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + tk1.id, { tabId: "tab_m", hidden: false });

  const fileA = path.join(dir, "exports", "multi_a.mov");
  const fileB = path.join(dir, "exports", "multi_b.mov");
  fs.writeFileSync(fileA, Buffer.from("multi-output-primary-A"));
  fs.writeFileSync(fileB, Buffer.from("multi-output-secondary-B"));
  await postJSON(base, "/api/export/job/report?id=" + tk1.id, {
    tabId: "tab_m",
    hidden: false,
    status: "done",
    src: "/exports/multi_a.mov",
    result: {
      outputs: [
        { file: "multi_a.mov", ok: true, src: "/exports/multi_a.mov" },
        { file: "multi_b.mov", ok: true, src: "/exports/multi_b.mov" },
      ],
    },
  });

  // Both outputs intact -> replays done without spawning a new job
  const replayOk = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(replayOk.status, 200);
  assert.equal(replayOk.body.status, "done");
  assert.equal(replayOk.body.replayed, true);
  assert.equal(tab.spawnCount, 1);

  // Delete ONLY the 2nd output (multi_b.mov), keeping ended.src (multi_a.mov) untouched -> MUST NOT replay stale done!
  fs.rmSync(fileB);
  const afterDeleteB = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(afterDeleteB.status, 200);
  assert.equal(Boolean(afterDeleteB.body.replayed), false, "must re-run export when secondary output in result.outputs was deleted");
  assert.notEqual(afterDeleteB.body.status, "done");
  const tk2 = await tab.next();
  assert.equal(tab.spawnCount, 2);

  await postJSON(base, "/api/export/job/claim?id=" + tk2.id, { tabId: "tab_m", hidden: false });
  fs.writeFileSync(fileA, Buffer.from("multi-output-primary-A"));
  fs.writeFileSync(fileB, Buffer.from("multi-output-secondary-B"));
  await postJSON(base, "/api/export/job/report?id=" + tk2.id, {
    tabId: "tab_m",
    hidden: false,
    status: "done",
    src: "/exports/multi_a.mov",
    result: {
      outputs: [
        { file: "multi_a.mov", ok: true, src: "/exports/multi_a.mov" },
        { file: "multi_b.mov", ok: true, src: "/exports/multi_b.mov" },
      ],
    },
  });

  // Mutate 1 byte in 2nd output (same size, different SHA-256) -> MUST NOT replay stale done!
  fs.writeFileSync(fileB, Buffer.from("multi-output-secondary-X"));
  const afterCorruptB = await postJSON(base, "/api/export/request", reqBody);
  assert.equal(afterCorruptB.status, 200);
  assert.equal(Boolean(afterCorruptB.body.replayed), false, "must re-run export when secondary output hash changed");
  const tk3 = await tab.next();
  assert.equal(tab.spawnCount, 3);
  await postJSON(base, "/api/export/job/cancel?id=" + tk3.id, {});
});

test("Regression #3 (major): export completion binds startRevision captured at job creation and never stamps concurrent newer project revision", { skip: skipFfmpeg }, async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 7 }));
  const { base } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    MONTCLIP_CHROME: path.join(dir, "no-such-browser"),
  });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const tab = fakeTab(t, base);
  await tab.connected();
  fs.mkdirSync(path.join(dir, "exports"), { recursive: true });

  // 1. Regular single export started at revision 7, project advances to revision 8 before completion
  const singleReq = { idempotencyKey: "start-rev-single-392", where: "tab", start: 0, end: 1, profile: "prores422" };
  const sStart = await postJSON(base, "/api/export/request", singleReq);
  assert.equal(sStart.status, 200);
  const stk = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + stk.id, { tabId: "tab_r", hidden: false });

  const patchTo8 = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 7, ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  });
  assert.equal(patchTo8.status, 200);
  assert.equal(patchTo8.body.revision, 8);

  fs.writeFileSync(path.join(dir, "exports", "rev7_single.mov"), Buffer.from("rendered-from-rev-7"));
  await postJSON(base, "/api/export/job/report?id=" + stk.id, {
    tabId: "tab_r", hidden: false, status: "done", src: "/exports/rev7_single.mov",
  });

  const ledgerAfterSingle = JSON.parse(fs.readFileSync(path.join(dir, "analysis", "idempotency-ledger.json"), "utf8"));
  const singleEntry = ledgerAfterSingle.entries.find((e) => e.idempotencyKey === "start-rev-single-392");
  assert.equal(singleEntry.revision, 7, "single export completion must bind startRevision (7), not advanced PROJECT_FILE revision (8)");

  const staleSingleReplay = await postJSON(base, "/api/export/request", singleReq);
  assert.equal(staleSingleReplay.status, 409, "must refuse replaying revision-7 export when project is now at revision 8");
  assert.equal(staleSingleReplay.body.code, "CONFLICT");

  // 2. Segmented export started at revision 8, project advances to revision 9 before completion
  const segReq = {
    idempotencyKey: "start-rev-seg-392",
    where: "tab",
    profile: "prores422",
    segments: [{ start: 0.5, end: 1.5 }, { start: 1.5, end: 2.5 }],
  };
  const segStart = await postJSON(base, "/api/export/request", segReq);
  assert.equal(segStart.status, 200);

  const seg0 = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + seg0.id, { tabId: "tab_r", hidden: false });
  fs.writeFileSync(path.join(dir, "exports", "rev8_s0.mov"), Buffer.from("rev8-seg0"));
  await postJSON(base, "/api/export/job/report?id=" + seg0.id, { tabId: "tab_r", hidden: false, status: "done", src: "/exports/rev8_s0.mov" });

  const seg1 = await tab.next();
  await postJSON(base, "/api/export/job/claim?id=" + seg1.id, { tabId: "tab_r", hidden: false });

  const patchTo9 = await postJSON(base, "/api/project/patch", {
    projectId, baseRevision: 8, ops: [{ op: "updateClip", id: "c_a", set: { start: 0.25 } }],
  });
  assert.equal(patchTo9.status, 200);
  assert.equal(patchTo9.body.revision, 9);

  fs.writeFileSync(path.join(dir, "exports", "rev8_s1.mov"), Buffer.from("rev8-seg1"));
  await postJSON(base, "/api/export/job/report?id=" + seg1.id, { tabId: "tab_r", hidden: false, status: "done", src: "/exports/rev8_s1.mov" });

  for (let i = 0; i < 60; i++) {
    const st = await getJSON(base, "/api/export/job?id=" + encodeURIComponent(segStart.body.id));
    if (st.body.status === "done") break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const ledgerAfterSeg = JSON.parse(fs.readFileSync(path.join(dir, "analysis", "idempotency-ledger.json"), "utf8"));
  const segEntry = ledgerAfterSeg.entries.find((e) => e.idempotencyKey === "start-rev-seg-392");
  assert.equal(segEntry.revision, 8, "segmented export completion must bind startRevision (8), not advanced PROJECT_FILE revision (9)");

  const staleSegReplay = await postJSON(base, "/api/export/request", segReq);
  assert.equal(staleSegReplay.status, 409, "must refuse replaying revision-8 segmented export when project is now at revision 9");
  assert.equal(staleSegReplay.body.code, "CONFLICT");
});

test("Regression #4 (major): concurrent same-key MCP and HTTP patches settle all in-flight waiters when first execution fails", async (t) => {
  const secretMarker = "secret_inflight_waiter_392";
  const root = tmpDir(t, "inflight392-");
  const dir = path.join(root, "Users", secretMarker, "proj_data");
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  // Write a file at media/a.mp4 with storedWidth omitted on media entry so probeMissingMedia awaits async probeFile
  fs.writeFileSync(path.join(dir, "media", "a.mp4"), Buffer.from("not-real-mp4-triggers-async-probe"));
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(seedProject({ revision: 0 }), null, 2));

  const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} hung past ${ms}ms`)), ms)),
  ]);

  // 1. Concurrent MCP montclip_patch_project calls with same idempotencyKey where async probe + patch validation throws
  const failingMcpArgs = {
    baseRevision: 0,
    idempotencyKey: "inflight-mcp-fail-392",
    ops: [{ op: "insert", mediaId: "m_missing_target", track: "V1", at: 0 }],
  };
  const [m1, m2] = await withTimeout(
    Promise.all([
      mcp.request("tools/call", { name: "montclip_patch_project", arguments: failingMcpArgs }),
      mcp.request("tools/call", { name: "montclip_patch_project", arguments: failingMcpArgs }),
    ]),
    3000,
    "concurrent failing MCP same-key patch"
  );
  assert.equal(m1.result.isError, true);
  assert.equal(m2.result.isError, true);
  assert.equal(JSON.stringify([m1, m2]).includes(secretMarker), false, "no private path leaked in concurrent MCP error");

  // 2. Concurrent HTTP POST /api/project/patch calls with same idempotencyKey that fail validation
  const failingHttpBody = {
    projectId,
    baseRevision: 0,
    idempotencyKey: "inflight-http-fail-392",
    ops: [{ op: "updateClip", id: "c_missing_target", set: { start: 1 } }],
  };
  const [h1, h2] = await withTimeout(
    Promise.all([
      postJSON(base, "/api/project/patch", failingHttpBody),
      postJSON(base, "/api/project/patch", failingHttpBody),
    ]),
    3000,
    "concurrent failing HTTP same-key patch"
  );
  assert.equal(h1.status, 409);
  assert.equal(h2.status, 409);
  assert.equal(h1.body.ok, false);
  assert.equal(h2.body.ok, false);
  assert.equal(JSON.stringify([h1, h2]).includes(secretMarker), false, "no private path leaked in concurrent HTTP error");
});


const putJSON = (base, p, body, headers = {}) => fetch(base + p, {
  method: "PUT",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

test("Deja #1: POST_PATCH_OPS is the exact 6-op subset of PUT_PATCH_OPS (including duplicateToOverlay) and evaluateServerPatch stays verbatim identical to main", () => {
  const serverPath = require.resolve("../server/server");
  const prevExportsOnly = process.env.MONTCLIP_EXPORTS_ONLY;
  process.env.MONTCLIP_EXPORTS_ONLY = "1";
  let POST_PATCH_OPS, PUT_PATCH_OPS;
  try {
    delete require.cache[serverPath];
    ({ POST_PATCH_OPS, PUT_PATCH_OPS } = require("../server/server"));
  } finally {
    if (prevExportsOnly === undefined) delete process.env.MONTCLIP_EXPORTS_ONLY;
    else process.env.MONTCLIP_EXPORTS_ONLY = prevExportsOnly;
    delete require.cache[serverPath];
  }

  assert.deepEqual(
    [...POST_PATCH_OPS],
    ["addClip", "updateClip", "removeClip", "replaceTrack", "replaceCaptions", "duplicateToOverlay"]
  );
  const putSet = new Set(PUT_PATCH_OPS);
  for (const op of POST_PATCH_OPS) {
    assert.equal(putSet.has(op), true, `PUT_PATCH_OPS must contain POST op ${op}`);
  }
  assert.equal(putSet.has("duplicateToOverlay"), true);

  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "server", "server.js"), "utf8").replace(/\r\n/g, "\n");
  // 这是门禁快照，正当修改门禁时同步更新（而非永久禁止修改门禁）。
  const expectedEvaluateBlock = [
    "  const evaluateServerPatch = async (current, patchArgs, allowedOps) => {",
    "    const { evaluatePatch, failure } = require(\"./patch-transaction\");",
    "    const toProbe = new Set();",
    "    const walkOps = (list) => {",
    "      if (!Array.isArray(list)) return;",
    "      for (const o of list) {",
    "        if (!o || typeof o !== \"object\") continue;",
    "        if ((o.op === \"relinkMedia\" || o.op === \"replaceMedia\") && /^\\/(media|library)\\//.test(String(o.src || \"\"))) toProbe.add(String(o.src));",
    "        if (o.op === \"addClip\" && o.clip && o.clip.mediaId) {",
    "          const m = (current.media || []).find((x) => x && x.id === o.clip.mediaId);",
    "          if (m && /^\\/(media|library)\\//.test(String(m.src || \"\"))) toProbe.add(String(m.src));",
    "        }",
    "        if (Array.isArray(o.ops)) walkOps(o.ops);",
    "      }",
    "    };",
    "    walkOps(patchArgs && patchArgs.ops);",
    "    const probedBySrc = new Map();",
    "    await Promise.all([...toProbe].map(async (src) => {",
    "      const f = resolveSrc(src);",
    "      probedBySrc.set(src, f ? await probeFile(f) : null);",
    "    }));",
    "    const result = evaluatePatch(current, patchArgs, {",
    "      allowedOps,",
    "      savedItems: (kind) => readSaved(kind).map((x) => (kind === \"presets\" ? Templates.normalizePreset(x.data) : Templates.normalizeTemplate(x.data))).filter(Boolean),",
    "      audioChannels: (m) => {",
    "        if (!m || !m.src) return null;",
    "        const p = probedBySrc.get(m.src);",
    "        if (p && Number.isInteger(p.audioChannels)) return p.audioChannels;",
    "        return Number.isInteger(m.audioChannels) ? m.audioChannels : null;",
    "      },",
    "      mediaInfo: (src) => {",
    "        if (probedBySrc.has(src)) {",
    "          const p = probedBySrc.get(src);",
    "          if (p === null) return null;",
    "          if (p && p.duration > 0) return p;",
    "          const known = (current.media || []).find((x) => x && x.src === src);",
    "          if (known) return { ...(p || {}), ...(known.duration > 0 ? { duration: known.duration } : {}), ...(known.width > 0 ? { width: known.width, height: known.height } : {}) };",
    "          return p;",
    "        }",
    "        return resolveSrc(src) ? undefined : null;",
    "      },",
    "      checkProfile: (id) => { const enc = loadEncodeProfiles(); if (!enc.profiles[id]) throw new Error(\"Unknown encoding profile: \" + id); },",
    "      deliveryPresets: savedDeliveryPresets(),",
    "    });",
    "    if (result.ok && result.toSave.length) {",
    "      return failure(current, \"INVALID_PATCH\", \"Project patches cannot save library items\", null, patchArgs && (patchArgs.language || patchArgs.lang));",
    "    }",
    "    return result;",
    "  };",
  ].join("\n");

  const startMarker = "  const evaluateServerPatch = async (current, patchArgs, allowedOps) => {";
  const startIdx = serverSrc.indexOf(startMarker);
  assert.notEqual(startIdx, -1, "evaluateServerPatch must exist in server/server.js");
  const actualSlice = serverSrc.slice(startIdx, startIdx + expectedEvaluateBlock.length);
  assert.equal(actualSlice, expectedEvaluateBlock, "evaluateServerPatch must remain verbatim identical to main");
  assert.equal(/idempotency|inFlight/i.test(actualSlice), false, "evaluateServerPatch must remain free of idempotency coupling");
});

test("Deja #2: PUT /api/project {ops:[...]} wraps idempotencyKey externally and preserves all 6 gate error codes (409) without ledger poisoning", async (t) => {
  const cryptoMod = require("node:crypto");
  const dir = makeDataDir(t, "put-ops-idem-392-");
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  fs.writeFileSync(path.join(dir, "media", "a.mp4"), Buffer.from("fake-mp4-for-async-probe"));
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(seedProject({ revision: 0 }), null, 2));

  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const projFile = path.join(dir, "project.json");
  const ledgerFile = path.join(dir, "analysis", "idempotency-ledger.json");
  const readLedgerKeys = () => fs.existsSync(ledgerFile)
    ? JSON.parse(fs.readFileSync(ledgerFile, "utf8")).entries.map((e) => e.idempotencyKey)
    : [];

  // Part A: PUT /api/project {ops:[...]} commit + replay + query/header/body baseRevision digest + concurrent sharing
  const put1 = await putJSON(base, "/api/project", {
    idempotencyKey: "put-ops-body-392",
    baseRevision: 0,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  });
  assert.equal(put1.status, 200);
  assert.equal(put1.body.revision, 1);
  assert.equal(put1.body.replayed, false);

  const mtimeAfterPut1 = fs.statSync(projFile, { bigint: true }).mtimeNs;
  const put1Replay = await putJSON(base, "/api/project", {
    idempotencyKey: "put-ops-body-392",
    baseRevision: 0,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  });
  assert.equal(put1Replay.status, 200);
  assert.equal(put1Replay.body.revision, 1);
  assert.equal(put1Replay.body.replayed, true);
  assert.equal(fs.statSync(projFile, { bigint: true }).mtimeNs, mtimeAfterPut1, "replay must not touch project.json on disk");
  assert.equal(readProject(dir).revision, 1);

  // Query baseRevision differing from committed body baseRevision -> 409 IDEMPOTENCY_CONFLICT
  const conflictQueryBase = await putJSON(base, "/api/project?baseRevision=1", {
    idempotencyKey: "put-ops-body-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  });
  assert.equal(conflictQueryBase.status, 409);
  assert.equal(conflictQueryBase.body.code, "IDEMPOTENCY_CONFLICT");

  // Header X-MontClip-Base-Revision folded into patchArgs.baseRevision -> matches query ?baseRevision=1 on replay
  const putHdr = await putJSON(
    base,
    "/api/project",
    { idempotencyKey: "put-ops-hdr-392", ops: [{ op: "updateClip", id: "c_a", set: { start: 0.75 } }] },
    { "X-MontClip-Base-Revision": "1" }
  );
  assert.equal(putHdr.status, 200);
  assert.equal(putHdr.body.revision, 2);
  assert.equal(putHdr.body.replayed, false);

  const putHdrReplayViaQuery = await putJSON(base, "/api/project?baseRevision=1", {
    idempotencyKey: "put-ops-hdr-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.75 } }],
  });
  assert.equal(putHdrReplayViaQuery.status, 200);
  assert.equal(putHdrReplayViaQuery.body.revision, 2);
  assert.equal(putHdrReplayViaQuery.body.replayed, true);

  const putHdrConflict = await putJSON(
    base,
    "/api/project",
    { idempotencyKey: "put-ops-hdr-392", ops: [{ op: "updateClip", id: "c_a", set: { start: 0.75 } }] },
    { "X-MontClip-Base-Revision": "2" }
  );
  assert.equal(putHdrConflict.status, 409);
  assert.equal(putHdrConflict.body.code, "IDEMPOTENCY_CONFLICT");

  // Concurrent in-flight sharing on PUT /api/project {ops:[...]} (addClip triggers async probeFile)
  const concPayload = {
    idempotencyKey: "put-ops-conc-392",
    baseRevision: 2,
    ops: [{ op: "addClip", clip: { id: "c_conc", mediaId: "m_a", track: "V1", start: 6, duration: 1 } }],
  };
  const [c1, c2] = await Promise.all([
    putJSON(base, "/api/project", concPayload),
    putJSON(base, "/api/project", concPayload),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c1.body.revision, 3);
  assert.equal(c2.body.revision, 3);
  assert.deepEqual([c1.body.replayed, c2.body.replayed].sort(), [false, true]);
  assert.equal(readProject(dir).revision, 3);

  // Part B: All 6 gate error codes return 409 with exact original code under idempotencyKey & never poison ledger
  // (1) APPROVAL_REQUIRED (force: true)
  const errApproval = await putJSON(base, "/api/project", {
    idempotencyKey: "gate-approval-392",
    baseRevision: 3,
    force: true,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1 } }],
  });
  assert.equal(errApproval.status, 409);
  assert.equal(errApproval.body.code, "APPROVAL_REQUIRED");

  const errPostApproval = await postJSON(base, "/api/project/patch", {
    projectId,
    idempotencyKey: "gate-post-approval-392",
    baseRevision: 3,
    force: true,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1 } }],
  });
  assert.equal(errPostApproval.status, 409);
  assert.equal(errPostApproval.body.code, "APPROVAL_REQUIRED");

  // (2) LOCKED (locked track V1)
  const lockTrack = await putJSON(base, "/api/project", {
    ...readProject(dir),
    revision: 4,
    lockedTracks: ["V1"],
  });
  assert.equal(lockTrack.status, 200);
  assert.equal(lockTrack.body.revision, 4);

  const errLocked = await putJSON(base, "/api/project", {
    idempotencyKey: "gate-locked-392",
    baseRevision: 4,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.25 } }],
  });
  assert.equal(errLocked.status, 409);
  assert.equal(errLocked.body.code, "LOCKED");
  assert.equal(readLedgerKeys().includes("gate-locked-392"), false);

  // Fix precondition (unlock V1 -> rev 5) and advance normally
  const unlockTrack = await putJSON(base, "/api/project", {
    ...readProject(dir),
    revision: 5,
    lockedTracks: [],
  });
  assert.equal(unlockTrack.status, 200);
  assert.equal(unlockTrack.body.revision, 5);

  const afterUnlock = await putJSON(base, "/api/project", {
    idempotencyKey: "gate-locked-392",
    baseRevision: 5,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.25 } }],
  });
  assert.equal(afterUnlock.status, 200);
  assert.equal(afterUnlock.body.revision, 6);
  assert.equal(afterUnlock.body.replayed, false);

  // (3) STALE_PLAN (stale baseRevision on PUT /api/project {ops})
  const errStalePlan = await putJSON(base, "/api/project", {
    idempotencyKey: "gate-stale-plan-392",
    baseRevision: 4,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.5 } }],
  });
  assert.equal(errStalePlan.status, 409);
  assert.equal(errStalePlan.body.code, "STALE_PLAN");

  // (4) PROJECT_CHANGED (wrong X-FableCut-Project header)
  const errProjChanged = await putJSON(
    base,
    "/api/project",
    {
      idempotencyKey: "gate-proj-changed-392",
      baseRevision: 6,
      ops: [{ op: "updateClip", id: "c_a", set: { start: 1.5 } }],
    },
    { "X-FableCut-Project": "p_nonactive_other" }
  );
  assert.equal(errProjChanged.status, 409);
  assert.equal(errProjChanged.body.code, "PROJECT_CHANGED");

  // (5) WRITER_BUSY (another live writer holds project.json.writer-<pid>-<uuid>)
  const lease = projFile + ".writer-" + process.pid + "-" + cryptoMod.randomUUID();
  fs.writeFileSync(lease, "", { flag: "wx" });
  let errPutBusy;
  try {
    errPutBusy = await putJSON(base, "/api/project", {
      idempotencyKey: "gate-writer-busy-392",
      baseRevision: 6,
      ops: [{ op: "updateClip", id: "c_a", set: { start: 1.75 } }],
    });
    assert.equal(errPutBusy.status, 409);
    assert.equal(errPutBusy.body.code, "WRITER_BUSY");

    const errPostBusy = await postJSON(base, "/api/project/patch", {
      projectId,
      idempotencyKey: "gate-post-writer-busy-392",
      baseRevision: 6,
      ops: [{ op: "updateClip", id: "c_a", set: { start: 2.0 } }],
    });
    assert.equal(errPostBusy.status, 409);
    assert.equal(errPostBusy.body.code, "WRITER_BUSY");
  } finally {
    fs.unlinkSync(lease);
  }
  assert.equal(readLedgerKeys().includes("gate-writer-busy-392"), false);
  assert.equal(readLedgerKeys().includes("gate-post-writer-busy-392"), false);

  // Same key succeeds once writer lease is released
  const retryAfterBusy = await putJSON(base, "/api/project", {
    idempotencyKey: "gate-writer-busy-392",
    baseRevision: 6,
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.75 } }],
  });
  assert.equal(retryAfterBusy.status, 200);
  assert.equal(retryAfterBusy.body.revision, 7);
  assert.equal(retryAfterBusy.body.replayed, false);

  // (6) STALE_REVISION (both whole-document PUT and PUT {ops} expectedRevision race)
  const errStaleRevDoc = await putJSON(base, "/api/project", {
    ...readProject(dir),
    revision: 7,
    idempotencyKey: "gate-stale-rev-doc-392",
  });
  assert.equal(errStaleRevDoc.status, 409);
  assert.equal(errStaleRevDoc.body.code, "STALE_REVISION");

  // Also test STALE_REVISION inside PUT {ops:[...]} inFlightPatches wrapper when expectedRevision races during async probe
  const raceDir = makeDataDir(t, "put-ops-stalerev-race-392-");
  fs.mkdirSync(path.join(raceDir, "media"), { recursive: true });
  const probeMedia = [];
  const probeOps = [];
  for (let i = 0; i < 16; i++) {
    const fn = `p${i}.mp4`;
    fs.writeFileSync(path.join(raceDir, "media", fn), Buffer.alloc(4096, i + 1));
    probeMedia.push({ id: `m_p${i}`, name: fn, src: `/media/${fn}`, type: "video", duration: 5 });
    probeOps.push({ op: "addClip", clip: { id: `c_p${i}`, mediaId: `m_p${i}`, track: "V1", start: i * 2, duration: 1 } });
  }
  probeOps.push({ op: "setProject", set: { name: "RacedPutOps" } });
  const raceProjFile = path.join(raceDir, "project.json");
  fs.writeFileSync(raceProjFile, JSON.stringify(seedProject({ revision: 0, media: probeMedia, clips: [] }), null, 2));
  const { base: raceBase } = await startServer(t, raceDir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(raceBase + "/api/projects");
  // Pre-warm a second keep-alive socket in undici pool
  await Promise.all([fetch(raceBase + "/api/project"), fetch(raceBase + "/api/project")]);

  const probedAddPromise = putJSON(raceBase, "/api/project", {
    idempotencyKey: "gate-stale-rev-ops-392",
    baseRevision: 0,
    ops: probeOps,
  });
  // Poll until inFlightPatches confirms probedAdd has read revision 0 and is suspended in async probeFile
  for (let attempt = 0; attempt < 100; attempt++) {
    const checkInFlight = await putJSON(raceBase, "/api/project", {
      idempotencyKey: "gate-stale-rev-ops-392",
      baseRevision: 0,
      ops: [{ op: "setProject", set: { name: "InFlightProbeCheck" } }],
    });
    if (checkInFlight.status === 409 && checkInFlight.body.code === "IDEMPOTENCY_CONFLICT") {
      require("../server/project-save").saveProject(
        raceProjFile,
        seedProject({ revision: 1, media: probeMedia, clips: [], name: "FastBumpWhileProbing" })
      );
      break;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  const probedAdd = await probedAddPromise;
  assert.equal(probedAdd.status, 409);
  assert.equal(probedAdd.body.code, "STALE_PLAN");

  const raceLedgerFile = path.join(raceDir, "analysis", "idempotency-ledger.json");
  const raceKeys = fs.existsSync(raceLedgerFile)
    ? JSON.parse(fs.readFileSync(raceLedgerFile, "utf8")).entries.map((e) => e.idempotencyKey)
    : [];
  assert.equal(raceKeys.includes("gate-stale-rev-ops-392"), false, "failed mid-probe race PUT {ops} must not record ledger entry");

  const retryProbedAdd = await putJSON(raceBase, "/api/project", {
    idempotencyKey: "gate-stale-rev-ops-392",
    baseRevision: 1,
    ops: probeOps,
  });
  assert.equal(retryProbedAdd.status, 200);
  assert.equal(retryProbedAdd.body.revision, 2);
  assert.equal(retryProbedAdd.body.replayed, false);

  // Explicitly assert all 6 gate error codes were verified verbatim under idempotencyKey
  assert.deepStrictEqual(
    [
      errApproval.body.code,
      errLocked.body.code,
      errStalePlan.body.code,
      errProjChanged.body.code,
      errPutBusy.body.code,
      errStaleRevDoc.body.code,
    ],
    ["APPROVAL_REQUIRED", "LOCKED", "STALE_PLAN", "PROJECT_CHANGED", "WRITER_BUSY", "STALE_REVISION"]
  );

  const finalKeys = readLedgerKeys();
  for (const failedKey of [
    "gate-approval-392",
    "gate-post-approval-392",
    "gate-stale-plan-392",
    "gate-proj-changed-392",
    "gate-post-writer-busy-392",
    "gate-stale-rev-doc-392",
  ]) {
    assert.equal(finalKeys.includes(failedKey), false, `failed request key ${failedKey} must never enter committed ledger`);
  }
});

test("Deja #3: Replays return full identical response body (batchId, revision, changes, notes) and never double-increment revision on disk or in response", async (t) => {
  const dir = makeDataDir(t, "batchid-replay-392-");
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(seedProject({ revision: 0 }), null, 2));

  const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await fetch(base + "/api/projects");
  const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // 1. POST /api/project/patch with batchId (0 -> 1, replay stays 1)
  const postPayload = {
    projectId,
    baseRevision: 0,
    batchId: "batch-post-392",
    idempotencyKey: "key-batch-post-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 0.5 } }],
  };
  const postFirst = await postJSON(base, "/api/project/patch", postPayload);
  assert.equal(postFirst.status, 200);
  assert.equal(postFirst.body.revision, 1);
  assert.equal(readProject(dir).revision, 1);

  const postReplay = await postJSON(base, "/api/project/patch", postPayload);
  assert.equal(postReplay.status, 200);
  assert.equal(postFirst.body.batchId, "batch-post-392");
  assert.equal(postReplay.body.batchId, postFirst.body.batchId);
  assert.equal(postReplay.body.revision, 1, "replay response revision must stay R+1 (1), never R+2");
  assert.equal(readProject(dir).revision, 1, "disk revision must stay R+1 (1) after replay");
  assert.deepStrictEqual(postReplay.body.changes, postFirst.body.changes);
  assert.deepStrictEqual(postReplay.body.notes, postFirst.body.notes);
  assert.equal(postFirst.body.replayed, false);
  assert.equal(postReplay.body.replayed, true);
  assert.deepStrictEqual({ ...postReplay.body, replayed: false }, postFirst.body);

  // 2. PUT /api/project {ops:[...]} with batchId (1 -> 2, replay stays 2)
  const putOpsPayload = {
    baseRevision: 1,
    batchId: "batch-put-ops-392",
    idempotencyKey: "key-batch-put-ops-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.0 } }],
  };
  const putOpsFirst = await putJSON(base, "/api/project", putOpsPayload);
  assert.equal(putOpsFirst.status, 200);
  assert.equal(putOpsFirst.body.revision, 2);
  assert.equal(readProject(dir).revision, 2);

  const putOpsReplay = await putJSON(base, "/api/project", putOpsPayload);
  assert.equal(putOpsReplay.status, 200);
  assert.equal(putOpsFirst.body.batchId, "batch-put-ops-392");
  assert.equal(putOpsReplay.body.batchId, putOpsFirst.body.batchId);
  assert.equal(putOpsReplay.body.revision, 2, "PUT {ops} replay response revision must stay R+1 (2), never R+2");
  assert.equal(readProject(dir).revision, 2, "disk revision must stay R+1 (2) after PUT {ops} replay");
  assert.deepStrictEqual(putOpsReplay.body.changes, putOpsFirst.body.changes);
  assert.deepStrictEqual(putOpsReplay.body.notes, putOpsFirst.body.notes);
  assert.equal(putOpsFirst.body.replayed, false);
  assert.equal(putOpsReplay.body.replayed, true);
  assert.deepStrictEqual({ ...putOpsReplay.body, replayed: false }, putOpsFirst.body);

  // 3. PUT /api/project whole-document with batchId (2 -> 3, replay stays 3)
  const docBody = {
    ...readProject(dir),
    revision: 3,
    name: "WholeDocBatch392",
    batchId: "batch-put-doc-392",
    idempotencyKey: "key-batch-put-doc-392",
  };
  const putDocFirst = await putJSON(base, "/api/project", docBody);
  assert.equal(putDocFirst.status, 200);
  assert.equal(putDocFirst.body.revision, 3);
  assert.equal(readProject(dir).revision, 3);

  const putDocReplay = await putJSON(base, "/api/project", docBody);
  assert.equal(putDocReplay.status, 200);
  assert.equal(putDocFirst.body.batchId, "batch-put-doc-392");
  assert.equal(putDocReplay.body.batchId, putDocFirst.body.batchId);
  assert.equal(putDocReplay.body.revision, 3, "whole-doc PUT replay response revision must stay R+1 (3)");
  assert.equal(readProject(dir).revision, 3, "disk revision must stay R+1 (3) after whole-doc PUT replay");
  assert.equal(putDocFirst.body.replayed, false);
  assert.equal(putDocReplay.body.replayed, true);
  assert.deepStrictEqual({ ...putDocReplay.body, replayed: false }, putDocFirst.body);

  // Whole-document PUT with same idempotencyKey + different batchId -> 409 IDEMPOTENCY_CONFLICT
  const putDocDiffBatch = await putJSON(base, "/api/project", {
    ...docBody,
    batchId: "batch-put-doc-different",
  });
  assert.equal(putDocDiffBatch.status, 409);
  assert.equal(putDocDiffBatch.body.code, "IDEMPOTENCY_CONFLICT");

  // 4. MCP montclip_patch_project with batchId (3 -> 4, replay stays 4; plus no-op at 4)
  const mcpArgs = {
    baseRevision: 3,
    batchId: "batch-mcp-392",
    idempotencyKey: "key-batch-mcp-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.5 } }],
  };
  const mcpFirstRes = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: mcpArgs });
  assert.equal(Boolean(mcpFirstRes.result.isError), false);
  const mcpFirst = JSON.parse(mcpFirstRes.result.content[0].text);
  assert.equal(mcpFirst.revision, 4);
  assert.equal(readProject(dir).revision, 4);

  const mcpReplayRes = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: mcpArgs });
  assert.equal(Boolean(mcpReplayRes.result.isError), false);
  const mcpReplay = JSON.parse(mcpReplayRes.result.content[0].text);
  assert.equal(mcpFirst.batchId, "batch-mcp-392");
  assert.equal(mcpReplay.batchId, mcpFirst.batchId);
  assert.equal(mcpReplay.revision, 4, "MCP replay response revision must stay R+1 (4), never R+2");
  assert.equal(readProject(dir).revision, 4, "disk revision must stay R+1 (4) after MCP replay");
  assert.deepStrictEqual(mcpReplay.changes, mcpFirst.changes);
  assert.deepStrictEqual(mcpReplay.notes, mcpFirst.notes);
  assert.equal(mcpFirst.replayed, false);
  assert.equal(mcpReplay.replayed, true);
  assert.deepStrictEqual({ ...mcpReplay, replayed: false }, mcpFirst);

  const mcpNoopArgs = {
    baseRevision: 4,
    batchId: "batch-mcp-noop-392",
    idempotencyKey: "key-batch-mcp-noop-392",
    ops: [{ op: "updateClip", id: "c_a", set: { start: 1.5 } }],
  };
  const mcpNoopFirst = JSON.parse((await mcp.request("tools/call", { name: "montclip_patch_project", arguments: mcpNoopArgs })).result.content[0].text);
  const mcpNoopReplay = JSON.parse((await mcp.request("tools/call", { name: "montclip_patch_project", arguments: mcpNoopArgs })).result.content[0].text);
  assert.equal(mcpNoopFirst.batchId, "batch-mcp-noop-392");
  assert.equal(mcpNoopFirst.revision, 4);
  assert.equal(mcpNoopReplay.revision, 4);
  assert.equal(readProject(dir).revision, 4);
  assert.equal(mcpNoopFirst.replayed, false);
  assert.equal(mcpNoopReplay.replayed, true);
  assert.deepStrictEqual({ ...mcpNoopReplay, replayed: false }, mcpNoopFirst);
});

test("Pass 2 (#392): idempotencyKey requires explicit baseRevision (BASE_REVISION_REQUIRED) across empty/populated projects and all 3 patch entries, preserves unkeyed empty-project patches, and prevents double-apply on ledger loss", async (t) => {
  const Idem = require("../server/idempotency");
  const TOOLS = require("../server/mcp-tools");
  assert.equal(typeof Idem.requireIdempotentBaseRevision, "function");

  const patchTool = TOOLS.find((x) => x.name === "montclip_patch_project");
  assert.ok(patchTool);
  for (const desc of [
    patchTool.description,
    patchTool.inputSchema.properties.baseRevision.description,
    patchTool.inputSchema.properties.idempotencyKey.description,
  ]) {
    assert.doesNotMatch(desc, /Omit it to apply on top of whatever is latest/i);
    assert.match(desc, /BASE_REVISION_REQUIRED/);
  }

  const secretMarker = "secret_base_rev_req_392";
  const sysUser = (() => { try { return os.userInfo().username || ""; } catch { return ""; } })();
  const absPathRe = /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\[^\\/\s"][\\/]|\/(?:Users|home|tmp|var|private)\/)/;
  const assertNoPathLeak = (label, payload) => {
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes(secretMarker), false, `${label} leaked private dir marker: ${serialized}`);
    if (sysUser.length >= 3 && !["root", "app", "api"].includes(sysUser.toLowerCase())) {
      assert.equal(serialized.includes(sysUser), false, `${label} leaked OS username: ${serialized}`);
    }
    assert.doesNotMatch(serialized, absPathRe, `${label} leaked host absolute path: ${serialized}`);
  };

  // 1. Both empty (revision: 0, clips: []) and populated projects reject missing/null baseRevision with BASE_REVISION_REQUIRED
  for (const [kind, initialDoc] of [
    ["empty", seedProject({ revision: 0, clips: [] })],
    ["populated", seedProject({ revision: 0 })],
  ]) {
    const root = tmpDir(t, `mc392-brr-${kind}-`);
    const dir = path.join(root, "Users", secretMarker, `${kind}_data`);
    fs.mkdirSync(dir, { recursive: true });
    const projFile = path.join(dir, "project.json");
    const ledgerFile = path.join(dir, "analysis", "idempotency-ledger.json");
    fs.writeFileSync(projFile, JSON.stringify(initialDoc, null, 2));

    const { base, port } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
    await fetch(base + "/api/projects");
    const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
    const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(port) });
    await mcp.request("initialize", { protocolVersion: "2025-11-25" });

    const beforeBytes = fs.readFileSync(projFile);
    const addTextOps = [{ op: "addClip", clip: { id: `c_txt_${kind}`, kind: "text", track: "V2", start: 0, duration: 2, props: { text: "Hello" } } }];
    const setNameOps = [{ op: "setProject", set: { name: `ShouldNotApply-${kind}` } }];

    for (const [subLabel, extra] of [
      ["omitted", {}],
      ["undefined", { baseRevision: undefined }],
      ["null", { baseRevision: null }],
      ["dryRun-omitted", { dryRun: true }],
    ]) {
      const key = `brr-${kind}-${subLabel}`;

      const postRes = await postJSON(base, "/api/project/patch", {
        projectId,
        idempotencyKey: key,
        ops: addTextOps,
        ...extra,
      });
      assert.equal(postRes.status, 400, `POST ${kind}/${subLabel}: ${JSON.stringify(postRes.body)}`);
      assert.equal(postRes.body.ok, false);
      assert.equal(postRes.body.code, "BASE_REVISION_REQUIRED");
      assertNoPathLeak(`POST-${kind}-${subLabel}`, postRes);

      const putRes = await putJSON(base, "/api/project", {
        idempotencyKey: key,
        ops: setNameOps,
        ...extra,
      });
      assert.equal(putRes.status, 400, `PUT ${kind}/${subLabel}: ${JSON.stringify(putRes.body)}`);
      assert.equal(putRes.body.ok, false);
      assert.equal(putRes.body.code, "BASE_REVISION_REQUIRED");
      assertNoPathLeak(`PUT-${kind}-${subLabel}`, putRes);

      const mcpRes = await mcp.request("tools/call", {
        name: "montclip_patch_project",
        arguments: { idempotencyKey: key, ops: setNameOps, ...extra },
      });
      assert.equal(mcpRes.result.isError, true, `MCP ${kind}/${subLabel}: ${JSON.stringify(mcpRes)}`);
      assert.equal(mcpRes.result.structuredContent.code, "BASE_REVISION_REQUIRED");
      assertNoPathLeak(`MCP-${kind}-${subLabel}`, mcpRes);

      // Snake-case idempotency_key (accepted by dispatchTool) must also enforce BASE_REVISION_REQUIRED without touching disk or toolTasks
      const mcpSnakeRes = await mcp.request("tools/call", {
        name: "montclip_patch_project",
        arguments: { idempotency_key: `${key}-snake`, ops: setNameOps, ...extra },
      });
      assert.equal(mcpSnakeRes.result.isError, true, `MCP snake ${kind}/${subLabel}: ${JSON.stringify(mcpSnakeRes)}`);
      assert.equal(mcpSnakeRes.result.structuredContent.code, "BASE_REVISION_REQUIRED");
      assertNoPathLeak(`MCP-snake-${kind}-${subLabel}`, mcpSnakeRes);
    }

    assert.equal(readProject(dir).revision, 0, `${kind}: revision must stay 0`);
    assert.deepEqual(fs.readFileSync(projFile), beforeBytes, `${kind}: project.json untouched`);
    assert.equal(fs.existsSync(ledgerFile), false, `${kind}: ledger must have zero dirty entries`);
  }

  // 2. Empty project WITHOUT idempotencyKey and WITHOUT baseRevision stays 100% unchanged and succeeds on all 3 entries
  {
    const postEmptyDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const { base } = await startServer(t, postEmptyDir, { MONTCLIP_NO_FS_WATCH: "1" });
    await fetch(base + "/api/projects");
    const projectId = (await fetch(base + "/api/project")).headers.get("x-fablecut-project");
    const rPost = await postJSON(base, "/api/project/patch", {
      projectId,
      ops: [{ op: "addClip", clip: { id: "c_unkeyed_post", kind: "text", track: "V2", start: 0, duration: 2, props: { text: "Unkeyed POST" } } }],
    });
    assert.equal(rPost.status, 200, JSON.stringify(rPost.body));
    assert.equal(rPost.body.revision, 1);

    const putEmptyDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const { base: putBase } = await startServer(t, putEmptyDir, { MONTCLIP_NO_FS_WATCH: "1" });
    await fetch(putBase + "/api/projects");
    const rPut = await putJSON(putBase, "/api/project", {
      ops: [{ op: "setProject", set: { name: "Unkeyed PUT" } }],
    });
    assert.equal(rPut.status, 200, JSON.stringify(rPut.body));
    assert.equal(rPut.body.revision, 1);

    const mcpEmptyDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const mcp = startMcp(t, mcpEmptyDir);
    await mcp.request("initialize", { protocolVersion: "2025-11-25" });
    const rMcp = await mcp.callTool("montclip_patch_project", {
      ops: [{ op: "setProject", set: { name: "Unkeyed MCP" } }],
    });
    assert.equal(rMcp.isError, false, rMcp.text);
    assert.equal(readProject(mcpEmptyDir).revision, 1);
  }

  // 3. Empty project WITH idempotencyKey + baseRevision: 0 commits 0 -> 1, replays at 1, and rejects with 409 STALE_PLAN / CONFLICT if ledger is lost
  {
    // PUT /api/project {ops}: 0 -> 1, replay -> 1 (replayed:true), lost ledger retry -> 409 STALE_PLAN
    const putDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const { base } = await startServer(t, putDir, { MONTCLIP_NO_FS_WATCH: "1" });
    await fetch(base + "/api/projects");
    const putProjFile = path.join(putDir, "project.json");
    const putLedgerFile = path.join(putDir, "analysis", "idempotency-ledger.json");
    const putPayload = {
      idempotencyKey: "empty-safe-put-392",
      baseRevision: 0,
      ops: [{ op: "addClip", clip: { id: "c_once", kind: "text", track: "V2", start: 0, duration: 2, props: { text: "Once" } } }],
    };

    const firstPut = await putJSON(base, "/api/project", putPayload);
    assert.equal(firstPut.status, 200);
    assert.equal(firstPut.body.revision, 1);
    assert.equal(firstPut.body.replayed, false);
    assert.equal(readProject(putDir).clips.length, 1);

    const mtimeAfterCommit = fs.statSync(putProjFile, { bigint: true }).mtimeNs;
    const replayPut = await putJSON(base, "/api/project", putPayload);
    assert.equal(replayPut.status, 200);
    assert.equal(replayPut.body.replayed, true);
    assert.equal(replayPut.body.revision, 1);
    assert.equal(fs.statSync(putProjFile, { bigint: true }).mtimeNs, mtimeAfterCommit);

    // Simulate ledger lost after project already committed revision 1
    fs.rmSync(putLedgerFile);
    const lostLedgerRetryPut = await putJSON(base, "/api/project", putPayload);
    assert.equal(lostLedgerRetryPut.status, 409);
    assert.equal(lostLedgerRetryPut.body.code, "STALE_PLAN");
    assert.equal(readProject(putDir).revision, 1);
    assert.equal(readProject(putDir).clips.length, 1);

    // POST /api/project/patch & MCP montclip_patch_project also refuse double-apply on lost ledger
    const postDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const { base: postBase, port: postPort } = await startServer(t, postDir, { MONTCLIP_NO_FS_WATCH: "1" });
    await fetch(postBase + "/api/projects");
    const postProjId = (await fetch(postBase + "/api/project")).headers.get("x-fablecut-project");
    const mcp = startMcp(t, postDir, { MONTCLIP_PORT: String(postPort) });
    await mcp.request("initialize", { protocolVersion: "2025-11-25" });
    const postLedger = path.join(postDir, "analysis", "idempotency-ledger.json");

    const postPayload = {
      projectId: postProjId,
      idempotencyKey: "empty-safe-post-392",
      baseRevision: 0,
      ops: [{ op: "addClip", clip: { id: "c_post_once", kind: "text", track: "V2", start: 0, duration: 2, props: { text: "PostOnce" } } }],
    };
    const firstPost = await postJSON(postBase, "/api/project/patch", postPayload);
    assert.equal(firstPost.status, 200);
    assert.equal(firstPost.body.revision, 1);
    const replayPost = await postJSON(postBase, "/api/project/patch", postPayload);
    assert.equal(replayPost.status, 200);
    assert.equal(replayPost.body.replayed, true);
    assert.equal(replayPost.body.revision, 1);

    fs.rmSync(postLedger);
    const lostLedgerRetryPost = await postJSON(postBase, "/api/project/patch", postPayload);
    assert.equal(lostLedgerRetryPost.status, 409);
    assert.equal(lostLedgerRetryPost.body.code, "CONFLICT");
    assert.equal(readProject(postDir).revision, 1);

    // Also verify MCP on fresh empty project at revision 0 -> 1 -> replay -> lost ledger 409 CONFLICT
    const mcpDir = makeDataDir(t, seedProject({ revision: 0, clips: [] }));
    const mcpOnly = startMcp(t, mcpDir);
    await mcpOnly.request("initialize", { protocolVersion: "2025-11-25" });
    const mcpArgs = {
      idempotencyKey: "empty-safe-mcp-392",
      baseRevision: 0,
      ops: [{ op: "setProject", set: { name: "McpEmptyCommitted" } }],
    };
    const firstMcp = JSON.parse((await mcpOnly.callTool("montclip_patch_project", mcpArgs)).text);
    assert.equal(firstMcp.revision, 1);
    assert.equal(firstMcp.replayed, false);
    const replayMcp = JSON.parse((await mcpOnly.callTool("montclip_patch_project", mcpArgs)).text);
    assert.equal(replayMcp.revision, 1);
    assert.equal(replayMcp.replayed, true);

    fs.rmSync(path.join(mcpDir, "analysis", "idempotency-ledger.json"));
    const lostLedgerMcp = await mcpOnly.request("tools/call", {
      name: "montclip_patch_project",
      arguments: mcpArgs,
    });
    assert.equal(lostLedgerMcp.result.isError, true);
    assert.equal(lostLedgerMcp.result.structuredContent.code, "CONFLICT");
    assert.equal(readProject(mcpDir).revision, 1);
  }
});
