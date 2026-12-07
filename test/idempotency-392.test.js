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
  for (const bad of [null, "", "0", false, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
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
