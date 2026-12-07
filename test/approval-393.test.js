"use strict";

/* Runtime execution approval gate tests for MontClip#393 (V1–V7).
 * Covers single-turn exact-targetDigest binding, single-use consumption,
 * non-consumption on dryRun and mid-batch failure, idempotencyKey replay,
 * in-memory restart invalidation, zero ticket-issuing MCP/manifest schema
 * exposure, ui vs non_ui zero-privacy audit logging, and plain-language cards. */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { makeDataDir, seedProject, readProject, startServer, startMcp } = require("./helpers");
const RuntimeApproval = require("../server/runtime-approval");
const MontClipApproval = require("../app/agent-approval");
const MontClipPlan = require("../app/agent-plan");
const MontClipPolicy = require("../agent-policy");
const McpTools = require("../server/mcp-tools");

const sha256Bytes = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function getActiveProjectId(base) {
  await fetch(base + "/api/projects");
  const r = await fetch(base + "/api/project");
  const pid = r.headers.get("x-fablecut-project");
  assert.ok(pid, "expected active X-FableCut-Project header");
  return pid;
}

async function openUiEventChannel(t, base) {
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const res = await fetch(base + "/api/events", { signal: ctrl.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  let buf = "";
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += Buffer.from(value).toString("utf8");
    const m = /event:\s*ui-channel\r?\ndata:\s*(\{[^\r\n]+\})/.exec(buf);
    if (m) {
      const parsed = JSON.parse(m[1]);
      assert.match(parsed.uiChannelToken, /^[0-9a-f]{64}$/);
      return {
        uiChannelToken: parsed.uiChannelToken,
        close: () => ctrl.abort(),
      };
    }
  }
  throw new Error("Timed out waiting for ui-channel SSE event");
}

function readAuditLines(dataDir) {
  const file = path.join(dataDir, "analysis", "approval-audit.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("V1 自由文本不放行: free-text chat consent without card ticket is rejected across POST /patch, PUT /project {ops}, and MCP", async (t) => {
  const initial = seedProject({
    revision: 3,
    lockedTracks: ["V1"],
    clips: [
      { id: "c_locked", mediaId: "m_a", kind: "video", track: "V1", start: 0, in: 0, duration: 4, locked: true },
      { id: "c_open", mediaId: "m_a", kind: "video", track: "V2", start: 0, in: 0, duration: 4 },
    ],
    agentLog: [
      { id: "ev_user_1", role: "user", text: "可以，直接改吧" },
      { id: "ev_user_2", role: "user", text: "同意，这个聊天里都批准" },
    ],
  });
  const dir = makeDataDir(t, initial);
  const projFile = path.join(dir, "project.json");
  const initialHash = sha256Bytes(projFile);

  const srv = await startServer(t, dir);
  const projectId = await getActiveProjectId(srv.base);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const freeTextCarriers = {
    userMessage: "可以，直接改吧",
    userConsent: "同意 / 都批准",
    messages: [
      { role: "user", content: "可以，直接改吧" },
      { role: "user", content: "同意" },
      { role: "user", content: "都批准" },
    ],
  };
  const ops = [{ op: "removeClip", id: "c_locked", force: true }];

  // 1) POST /api/project/patch
  const rPost = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 3, force: true, ...freeTextCarriers, ops }),
  });
  const bPost = await rPost.json();
  assert.equal(rPost.status, 409);
  assert.equal(bPost.code, "APPROVAL_REQUIRED");
  assert.match(bPost.targetDigest, /^[0-9a-f]{64}$/);

  // 2) PUT /api/project {ops}
  const rPut = await fetch(srv.base + "/api/project", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
    body: JSON.stringify({ baseRevision: 3, force: true, ...freeTextCarriers, ops }),
  });
  const bPut = await rPut.json();
  assert.equal(rPut.status, 409);
  assert.equal(bPut.code, "APPROVAL_REQUIRED");

  // 3) MCP montclip_patch_project
  const rMcp = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { baseRevision: 3, force: true, ...freeTextCarriers, ops },
  });
  assert.equal(rMcp.result.isError, true);
  assert.equal(rMcp.result.structuredContent.code, "APPROVAL_REQUIRED");

  assert.equal(sha256Bytes(projFile), initialHash, "project.json bytes must be 100% untouched");
  assert.equal(readProject(dir).revision, 3);
});

test("V2 参数自填布尔值不放行: confirmed:true, force:true, both together, forged/expired tickets, and digest-less /api/approval all fail closed", async (t) => {
  const initial = seedProject({
    revision: 1,
    lockedTracks: ["A1"],
    clips: [
      { id: "c_v1", mediaId: "m_a", kind: "video", track: "V1", start: 0, in: 0, duration: 5, locked: true },
      { id: "c_a1", mediaId: "m_a", kind: "audio", track: "A1", start: 0, in: 0, duration: 5 },
    ],
  });
  const dir = makeDataDir(t, initial);
  const projFile = path.join(dir, "project.json");
  const initialHash = sha256Bytes(projFile);

  const srv = await startServer(t, dir);
  const projectId = await getActiveProjectId(srv.base);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const baseOps = [{ op: "removeClip", id: "c_v1" }];
  const forgedTicket = "f".repeat(64);

  const attempts = [
    { confirmed: true, ops: baseOps },
    { force: true, ops: baseOps },
    { confirmed: true, force: true, ops: baseOps },
    { ops: [{ op: "removeClip", id: "c_v1", confirmed: true }] },
    { ops: [{ op: "removeClip", id: "c_v1", confirmed: true, force: true }] },
    { force: true, approvalTicket: forgedTicket, ops: baseOps },
    { force: true, approval: true, ops: baseOps },
  ];

  for (const variant of attempts) {
    const rHttp = await fetch(srv.base + "/api/project/patch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, baseRevision: 1, ...variant }),
    });
    const bHttp = await rHttp.json();
    assert.equal(rHttp.status, 409);
    assert.equal(bHttp.code, "APPROVAL_REQUIRED");

    const rPut = await fetch(srv.base + "/api/project", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-FableCut-Project": projectId },
      body: JSON.stringify({ baseRevision: 1, ...variant }),
    });
    assert.equal(rPut.status, 409);
    assert.equal((await rPut.json()).code, "APPROVAL_REQUIRED");

    const rMcp = await mcp.request("tools/call", {
      name: "montclip_patch_project",
      arguments: { baseRevision: 1, ...variant },
    });
    assert.equal(rMcp.result.isError, true);
    assert.equal(rMcp.result.structuredContent.code, "APPROVAL_REQUIRED");
  }

  // Even after a real UI ticket is issued, passing self-filled confirmed:true alongside it MUST still reject!
  const probeRes = await (await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 1, force: true, ops: baseOps }),
  })).json();
  const realTd = probeRes.targetDigest;
  assert.match(realTd, /^[0-9a-f]{64}$/);

  // Hard Constraint 1 check: POST /api/approval without explicit targetDigest (or with ops trying to make server compute it) is 400
  const badIssueNoDigest = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 1, ops: baseOps }),
  });
  assert.equal(badIssueNoDigest.status, 400);

  const badIssueWithOps = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetDigest: realTd, ops: baseOps }),
  });
  assert.equal(badIssueWithOps.status, 400);

  // MCP client key trying to call POST /api/approval is 403 FORBIDDEN
  const mcpKey = require("../server/mcp-key").read(dir);
  assert.ok(mcpKey);
  const agentIssueAttempt = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Mcp": mcpKey },
    body: JSON.stringify({ targetDigest: realTd }),
  });
  assert.equal(agentIssueAttempt.status, 403);

  // Expired ticket rejection (deterministic clock on createApprovalGate)
  let fakeNow = 1_000_000;
  const gate = RuntimeApproval.createApprovalGate({ dataDir: dir, ttlMs: 5000, now: () => fakeNow });
  const spec = RuntimeApproval.buildPatchTarget(initial, { baseRevision: 1, force: true, ops: baseOps }, { projectId });
  const issued = gate.issue({ body: { targetDigest: spec.targetDigest, projectId, baseRevision: 1 }, activeProjectId: projectId, currentProject: initial, channel: "ui" });
  assert.equal(issued.ok, true);
  fakeNow += 5001; // past TTL
  const expiredClaim = gate.claim({ targetSpec: spec, args: { baseRevision: 1, force: true, approvalTicket: issued.ticket, ops: baseOps }, channel: "ui" });
  assert.equal(expiredClaim.ok, false);
  assert.equal(expiredClaim.reason, "expired");

  // Also verify self-filled confirmed:true with a live issued ticket on the running server still rejects and leaves project untouched
  const liveIssue = await (await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetDigest: realTd, projectId, baseRevision: 1 }),
  })).json();
  assert.equal(liveIssue.approved, true);
  const selfConfirmedWithTicket = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 1, force: true, confirmed: true, approvalTicket: liveIssue.ticket, ops: baseOps }),
  });
  assert.equal(selfConfirmedWithTicket.status, 409);
  assert.equal((await selfConfirmedWithTicket.json()).code, "APPROVAL_REQUIRED");

  assert.equal(sha256Bytes(projFile), initialHash, "locked objects and project.json must remain untouched");
  assert.equal(readProject(dir).revision, 1);
});

test("V3 单次单轮精确目标绑定: dryRun & mid-batch failure preserve ticket; 1st commit consumes; 2nd call, param tweak & new turnId reject; idempotencyKey replays cached receipt", async (t) => {
  const initial = seedProject({
    revision: 5,
    lockedTracks: ["V1"],
    media: [
      { id: "m_a", name: "a.mp4", kind: "video", src: "/media/a.mp4", duration: 10 },
      { id: "m_b", name: "b.mp4", kind: "video", src: "/media/b.mp4", duration: 10 },
    ],
    clips: [
      { id: "c_keep", mediaId: "m_a", kind: "video", track: "V1", start: 0, in: 0, duration: 3 },
      { id: "c_locked", mediaId: "m_a", kind: "video", track: "V1", start: 3, in: 0, duration: 3, locked: true },
      { id: "c_other", mediaId: "m_b", kind: "video", track: "V2", start: 6, in: 0, duration: 3, locked: true },
    ],
  });
  const dir = makeDataDir(t, initial);
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  const restoredMedia = path.join(dir, "media", "restored.mp4");
  fs.writeFileSync(restoredMedia, "fake-mp4-bytes");

  const projFile = path.join(dir, "project.json");
  const initialHash = sha256Bytes(projFile);
  const initialMtime = fs.statSync(projFile).mtimeMs;

  const srv = await startServer(t, dir);
  const projectId = await getActiveProjectId(srv.base);
  const ui = await openUiEventChannel(t, srv.base);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // First prove ② directly on POST /api/project/patch: a batch whose 2nd op fails mid-batch validation
  // leaves project.json bytes/mtime untouched AND leaves its ticket unconsumed (a retry still reaches op 1 instead of APPROVAL_REQUIRED).
  const badSecondOps = [
    { op: "removeClip", id: "c_locked" },
    { op: "removeClip", id: "c_nonexistent" },
  ];
  const badPre = await (await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId, baseRevision: 5, turnId: "turn-bad-2nd", force: true, ops: badSecondOps }),
  })).json();
  assert.equal(badPre.code, "APPROVAL_REQUIRED");
  const badIssue = await (await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Ui-Channel": ui.uiChannelToken },
    body: JSON.stringify({ targetDigest: badPre.targetDigest, projectId, baseRevision: 5, turnId: "turn-bad-2nd" }),
  })).json();
  assert.equal(badIssue.approved, true);

  for (let attempt = 0; attempt < 2; attempt++) {
    const rMid = await fetch(srv.base + "/api/project/patch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId, baseRevision: 5, turnId: "turn-bad-2nd", force: true, ops: badSecondOps }),
    });
    const bMid = await rMid.json();
    assert.equal(rMid.status, 409);
    assert.equal(bMid.code, "ELEMENT_NOT_FOUND", `attempt ${attempt + 1} must still have unconsumed ticket and fail at op 1`);
    assert.equal(bMid.failedOpIndex, 1);
    assert.equal(sha256Bytes(projFile), initialHash);
    assert.equal(fs.statSync(projFile).mtimeMs, initialMtime);
  }

  // Now test the full single-ticket lifecycle ① -> ③ -> ⑦ -> ④ on POST /api/project/patch
  const batchOps = [
    { op: "removeClip", id: "c_locked" },
    { op: "updateClip", id: "c_keep", set: { duration: 4 } },
  ];
  const reqBase = {
    projectId,
    baseRevision: 5,
    turnId: "turn-1",
    force: true,
    ops: batchOps,
  };

  // Pre-approval call returns APPROVAL_REQUIRED + exact targetDigest
  const pre = await (await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reqBase),
  })).json();
  assert.equal(pre.code, "APPROVAL_REQUIRED");
  assert.match(pre.targetDigest, /^[0-9a-f]{64}$/);

  // UI issues ONE ticket for this exact targetDigest & turnId
  const approvalRes = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Ui-Channel": ui.uiChannelToken },
    body: JSON.stringify({
      targetDigest: pre.targetDigest,
      projectId,
      baseRevision: 5,
      turnId: "turn-1",
      decision: "approve",
    }),
  });
  assert.equal(approvalRes.status, 200);
  const issued = await approvalRes.json();
  assert.equal(issued.approved, true);

  // ① dryRun: true preview succeeds and does NOT consume the ticket
  const dryRes = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...reqBase, dryRun: true }),
  });
  const dryBody = await dryRes.json();
  assert.equal(dryRes.status, 200, JSON.stringify(dryBody));
  assert.equal(dryBody.ok, true);
  assert.equal(dryBody.dryRun, true);
  assert.equal(sha256Bytes(projFile), initialHash);
  assert.equal(fs.statSync(projFile).mtimeMs, initialMtime);

  // ③ 1st formal commit succeeds using the SAME unconsumed ticket and advances revision 5 -> 6
  const commitRes = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...reqBase, idempotencyKey: "v3-commit-1" }),
  });
  const commitBody = await commitRes.json();
  assert.equal(commitRes.status, 200, JSON.stringify(commitBody));
  assert.equal(commitBody.ok, true);
  assert.equal(commitBody.revision, 6);
  assert.equal(commitBody.replayed, false);
  assert.equal(readProject(dir).revision, 6);
  assert.equal(readProject(dir).clips.some((c) => c.id === "c_locked"), false);

  // ⑦ Same idempotencyKey replay at committed revision returns cached receipt with replayed: true without re-executing
  const afterCommitHash = sha256Bytes(projFile);
  const replayRes = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...reqBase, idempotencyKey: "v3-commit-1" }),
  });
  const replayBody = await replayRes.json();
  assert.equal(replayRes.status, 200);
  assert.equal(replayBody.ok, true);
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.revision, 6);
  assert.equal(sha256Bytes(projFile), afterCommitHash);

  // ④ 2nd call without matching idempotencyKey (even carrying the consumed ticket at current revision, or on unit gate at same revision) is rejected!
  const secondCall = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId,
      baseRevision: 6,
      turnId: "turn-1",
      force: true,
      approvalTicket: issued.ticket,
      ops: [{ op: "removeClip", id: "c_other" }],
    }),
  });
  assert.equal(secondCall.status, 409);
  assert.equal((await secondCall.json()).code, "APPROVAL_REQUIRED");

  // Also prove on MCP path + ⑤ tweaking 1 target/param + ⑥ switching turnId + ④ 2nd same-param call after commit!
  const mcpBatch = {
    baseRevision: 6,
    turnId: "turn-mcp-1",
    force: true,
    ops: [{ op: "updateClip", id: "c_other", set: { start: 7 } }],
  };
  const mcpPre = await mcp.request("tools/call", { name: "montclip_patch_project", arguments: mcpBatch });
  assert.equal(mcpPre.result.isError, true);
  assert.equal(mcpPre.result.structuredContent.code, "APPROVAL_REQUIRED");
  const mcpTd = mcpPre.result.structuredContent.targetDigest;
  assert.match(mcpTd, /^[0-9a-f]{64}$/);

  const mcpIssue = await (await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Ui-Channel": ui.uiChannelToken },
    body: JSON.stringify({ targetDigest: mcpTd, projectId, baseRevision: 6, turnId: "turn-mcp-1" }),
  })).json();
  assert.equal(mcpIssue.approved, true);

  // ⑤ Tweaking 1 parameter (start: 8 instead of 7) or target clip id ("c_keep" instead of "c_other") is rejected without consuming mcpTd!
  const tweakedParam = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { ...mcpBatch, ops: [{ op: "updateClip", id: "c_other", set: { start: 8 } }] },
  });
  assert.equal(tweakedParam.result.isError, true);
  assert.equal(tweakedParam.result.structuredContent.code, "APPROVAL_REQUIRED");

  const tweakedClip = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { ...mcpBatch, ops: [{ op: "updateClip", id: "c_keep", set: { start: 7 } }] },
  });
  assert.equal(tweakedClip.result.isError, true);
  assert.equal(tweakedClip.result.structuredContent.code, "APPROVAL_REQUIRED");

  // ⑥ Switching to a new turnId ("turn-mcp-2") is rejected!
  const newTurn = await mcp.request("tools/call", {
    name: "montclip_patch_project",
    arguments: { ...mcpBatch, turnId: "turn-mcp-2" },
  });
  assert.equal(newTurn.result.isError, true);
  assert.equal(newTurn.result.structuredContent.code, "APPROVAL_REQUIRED");
  assert.equal(readProject(dir).revision, 6, "rejected tweaks and turn changes must not touch project.json");

  // Now commit the exact approved MCP batch once with idempotencyKey -> succeeds (revision 6 -> 7) and consumes ticket
  const mcpCommit = await mcp.callTool("montclip_patch_project", { ...mcpBatch, idempotencyKey: "mcp-idem-1" });
  assert.equal(mcpCommit.isError, false, mcpCommit.text);
  const mcpReceipt = JSON.parse(mcpCommit.text);
  assert.equal(mcpReceipt.revision, 7);
  assert.equal(mcpReceipt.replayed, false);

  // MCP idempotent replay returns replayed: true
  const mcpReplay = await mcp.callTool("montclip_patch_project", { ...mcpBatch, idempotencyKey: "mcp-idem-1" });
  assert.equal(mcpReplay.isError, false);
  assert.equal(JSON.parse(mcpReplay.text).replayed, true);
  assert.equal(readProject(dir).revision, 7);

  // Direct gate-level proof of ④ with identical revision & identical params: 2nd claim on consumed ticket returns false
  const gate = RuntimeApproval.createApprovalGate({ dataDir: dir });
  const docSnap = readProject(dir);
  const gSpec = RuntimeApproval.buildPatchTarget(docSnap, { baseRevision: 7, force: true, ops: [{ op: "removeClip", id: "c_other" }] }, { projectId });
  const gIssued = gate.issue({ body: { targetDigest: gSpec.targetDigest, projectId, baseRevision: 7 }, activeProjectId: projectId, currentProject: docSnap, channel: "ui" });
  const c1 = gate.claim({ targetSpec: gSpec, args: { baseRevision: 7, force: true, ops: [{ op: "removeClip", id: "c_other" }] }, channel: "ui" });
  assert.equal(c1.ok, true);
  gate.settle({ claimId: c1.claimId, committed: true });
  const c2 = gate.claim({ targetSpec: gSpec, args: { baseRevision: 7, force: true, approvalTicket: gIssued.ticket, ops: [{ op: "removeClip", id: "c_other" }] }, channel: "ui" });
  assert.equal(c2.ok, false, "second execution with same ticket/params must be rejected immediately after 1 commit");
});

test("V4 重启即失效: server restart wipes unconsumed tickets (never restored from audit log) and returns plain-language restart message", async (t) => {
  const initial = seedProject({
    revision: 2,
    clips: [{ id: "c_lock", mediaId: "m_a", kind: "video", track: "V1", start: 0, in: 0, duration: 5, locked: true }],
  });
  const dir = makeDataDir(t, initial);
  const projFile = path.join(dir, "project.json");
  const hashBefore = sha256Bytes(projFile);

  // Start server #1 and issue an unconsumed ticket
  const srv1 = await startServer(t, dir);
  const projectId = await getActiveProjectId(srv1.base);
  const patchBody = {
    projectId,
    baseRevision: 2,
    force: true,
    ops: [{ op: "removeClip", id: "c_lock" }],
  };
  const pre = await (await fetch(srv1.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patchBody),
  })).json();
  assert.equal(pre.code, "APPROVAL_REQUIRED");

  const issued = await (await fetch(srv1.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetDigest: pre.targetDigest, projectId, baseRevision: 2 }),
  })).json();
  assert.equal(issued.approved, true);
  assert.ok(readAuditLines(dir).some((e) => e.action === "issue" && e.targetDigest === pre.targetDigest));

  // Simulate MontClip restart: stop server #1, start server #2 on the exact same dataDir
  await srv1.stop();
  const srv2 = await startServer(t, dir);

  const afterRestart = await fetch(srv2.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...patchBody, approvalTicket: issued.ticket }),
  });
  const restartBody = await afterRestart.json();
  assert.equal(afterRestart.status, 409);
  assert.equal(restartBody.code, "APPROVAL_REQUIRED");
  assert.equal(sha256Bytes(projFile), hashBefore, "unconsumed ticket from before restart must not modify project.json");

  // Plain-language prompt MUST contain "重启 MontClip 后需要再确认一次" and zero internal jargon
  assert.match(restartBody.userMessage, /重启 MontClip 后需要再确认一次/);
  assert.match(restartBody.messages["zh-CN"], /重启 MontClip 后需要再确认一次/);
  assert.match(restartBody.approvalRequired.card["zh-CN"].restartLine, /重启 MontClip 后需要再确认一次/);
  assert.match(restartBody.messages.en, /if MontClip restarts, you will need to confirm again/i);
  for (const text of [restartBody.userMessage, restartBody.messages["zh-CN"], restartBody.messages.en]) {
    assert.doesNotMatch(text, /内存票|session\s*失效|token\s*过期/i);
  }
});

test("V5 Schema 零开票入口断言: server/mcp-tools.js and manifest.json expose zero ticket-issuing tools, parameters, or actions", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  const forbiddenNames = /^(?:approve|approval|approvalTicket|approval_ticket|issueTicket|issue_ticket|grantApproval|grant_approval|confirmApproval|confirm_approval|runtimeApproval)$/i;
  const forbiddenActionEnums = /^(?:approve|issue_ticket|issueTicket|grant_approval|grantApproval|confirm_patch)$/i;
  const forbiddenDescRe = /\/api\/approval\b|issue(?:s|d)?\s+(?:an?\s+)?approval\s+ticket|开批准票|发批准票|核发批准票/i;

  function inspectSchema(node, trail) {
    if (!node || typeof node !== "object") return;
    if (typeof node.description === "string") {
      assert.doesNotMatch(node.description, forbiddenDescRe, `Forbidden ticket-issuing hint at ${trail}.description`);
    }
    if (Array.isArray(node.enum)) {
      for (const val of node.enum) {
        assert.doesNotMatch(String(val), forbiddenActionEnums, `Forbidden ticket-issuing enum "${val}" at ${trail}`);
      }
    }
    if (node.properties && typeof node.properties === "object") {
      for (const [propName, sub] of Object.entries(node.properties)) {
        assert.doesNotMatch(propName, forbiddenNames, `Forbidden approval property "${propName}" exposed in tool schema at ${trail}`);
        inspectSchema(sub, `${trail}.${propName}`);
      }
    }
    if (node.items) inspectSchema(node.items, `${trail}[]`);
    for (const key of ["oneOf", "anyOf", "allOf"]) {
      if (Array.isArray(node[key])) node[key].forEach((sub, idx) => inspectSchema(sub, `${trail}.${key}[${idx}]`));
    }
  }

  assert.ok(Array.isArray(McpTools) && McpTools.length > 0);
  for (const tool of McpTools) {
    assert.doesNotMatch(tool.name, /approv|ticket/i, `Forbidden MCP tool name: ${tool.name}`);
    assert.doesNotMatch(tool.description || "", forbiddenDescRe, `Forbidden MCP tool description on ${tool.name}`);
    inspectSchema(tool.inputSchema, `mcp-tools:${tool.name}`);
  }

  assert.ok(Array.isArray(manifest.tools) && manifest.tools.length > 0);
  for (const tool of manifest.tools) {
    assert.doesNotMatch(tool.name, /approv|ticket/i, `Forbidden manifest tool name: ${tool.name}`);
    assert.doesNotMatch(tool.description || "", forbiddenDescRe, `Forbidden manifest tool description on ${tool.name}`);
    if (tool.inputSchema) inspectSchema(tool.inputSchema, `manifest:${tool.name}`);
  }

  // Also verify agent-policy never offers "session" ("都批准") or auto-runs forced/confirmed patches in any mode (including auto & yolo)
  for (const mode of ["manual", "auto", "yolo"]) {
    const decision = MontClipPolicy.decide({
      mode,
      capability: "montclip_patch_project",
      args: { force: true, ops: [{ op: "removeClip", id: "c1" }] },
      approved: true,
    });
    assert.equal(decision.action, "ask", `forced patch must ask every time in ${mode} mode`);
    assert.deepEqual(decision.choices, ["once", "deny"], `forced patch must never offer 'session' in ${mode} mode`);
  }
});

test("V6 审计日志渠道区分与零隐私断言: verified UI logs 'ui', direct HTTP logs 'non_ui' without privilege escalation, and zero sensitive data leaks", async (t) => {
  const secretCaption = "绝密字幕台词_9942_不要外泄";
  const secretNickname = "榜一观众昵称_星河漫游者";
  const secretProjectName = "私密直播回放_ProjectAlpha";
  const secretMediaName = "主播原片_未公开姓名.mp4";
  const osUsername = (() => { try { return os.userInfo().username || ""; } catch { return ""; } })();

  const initial = seedProject({
    name: secretProjectName,
    revision: 4,
    lockedTracks: ["V1"],
    media: [{ id: "m_a", name: secretMediaName, kind: "video", src: "/media/a.mp4", duration: 10 }],
    clips: [
      {
        id: "c_1",
        name: secretNickname,
        mediaId: "m_a",
        kind: "video",
        track: "V1",
        start: 0,
        in: 0,
        duration: 5,
        locked: true,
      },
      {
        id: "c_cap",
        kind: "text",
        track: "V2",
        start: 0,
        duration: 4,
        locked: true,
        props: { caption: true, text: secretCaption },
      },
    ],
  });
  const dir = makeDataDir(t, initial);
  const srv = await startServer(t, dir);
  const projectId = await getActiveProjectId(srv.base);
  const ui = await openUiEventChannel(t, srv.base);

  // Trigger APPROVAL_REQUIRED and inspect error receipt for zero privacy leaks
  const patchA = {
    projectId,
    baseRevision: 4,
    turnId: "turn-ui",
    force: true,
    ops: [{ op: "removeClip", id: "c_cap" }],
  };
  const errRes = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patchA),
  });
  const errBody = await errRes.json();
  assert.equal(errRes.status, 409);
  assert.equal(errBody.code, "APPROVAL_REQUIRED");

  // 1) UI channel ticket issuance -> recorded as channel: "ui"
  const uiIssueRes = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Ui-Channel": ui.uiChannelToken },
    body: JSON.stringify({ targetDigest: errBody.targetDigest, projectId, baseRevision: 4, turnId: "turn-ui" }),
  });
  assert.equal(uiIssueRes.status, 200);

  // 2) Direct non-UI HTTP POST /api/approval (no token, and forged token) -> recorded as channel: "non_ui" and gains NO extra privilege
  const patchB = {
    projectId,
    baseRevision: 4,
    turnId: "turn-non-ui",
    force: true,
    ops: [{ op: "removeClip", id: "c_1" }],
  };
  const errB = await (await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patchB),
  })).json();

  const nonUiIssueRes = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MontClip-Ui-Channel": "0".repeat(64) },
    body: JSON.stringify({ targetDigest: errB.targetDigest, projectId, baseRevision: 4, turnId: "turn-non-ui" }),
  });
  assert.equal(nonUiIssueRes.status, 200);
  const nonUiIssued = await nonUiIssueRes.json();
  assert.equal(nonUiIssued.singleUse, true);
  assert.equal(nonUiIssued.memoryOnly, true);

  // non_ui ticket cannot authorize patchA (wrong targetDigest / turnId) and is consumed after 1 use on patchB
  const crossAttempt = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...patchA, approvalTicket: nonUiIssued.ticket }),
  });
  assert.equal(crossAttempt.status, 409);
  assert.equal((await crossAttempt.json()).code, "APPROVAL_REQUIRED");

  const commitB = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patchB),
  });
  assert.equal(commitB.status, 200);

  // Also send an invalid targetDigest containing sensitive text to verify audit log never echoes raw untrusted strings
  const badDigestRes = await fetch(srv.base + "/api/approval", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetDigest: `${secretCaption}_${dir}` }),
  });
  assert.equal(badDigestRes.status, 400);
  const badDigestErrText = JSON.stringify(await badDigestRes.json());

  const auditRaw = fs.readFileSync(path.join(dir, "analysis", "approval-audit.jsonl"), "utf8");
  const entries = readAuditLines(dir);
  assert.ok(entries.length >= 4);

  const uiEntry = entries.find((e) => e.action === "issue" && e.targetDigest === errBody.targetDigest);
  assert.ok(uiEntry, "expected ui issue audit entry");
  assert.equal(uiEntry.channel, "ui");

  const nonUiEntry = entries.find((e) => e.action === "issue" && e.targetDigest === errB.targetDigest);
  assert.ok(nonUiEntry, "expected non_ui issue audit entry");
  assert.equal(nonUiEntry.channel, "non_ui");

  const consumeEntry = entries.find((e) => e.action === "consume" && e.targetDigest === errB.targetDigest);
  assert.ok(consumeEntry, "expected consume audit entry");
  assert.equal(consumeEntry.channel, "non_ui");

  for (const e of entries) {
    assert.deepEqual(Object.keys(e).sort(), ["action", "channel", "result", "targetDigest", "ts"]);
    assert.ok(e.channel === "ui" || e.channel === "non_ui");
    assert.ok(e.targetDigest === null || /^[0-9a-f]{64}$/.test(e.targetDigest));
    assert.ok(!Number.isNaN(Date.parse(e.ts)));
  }

  // Zero-privacy assertion across raw audit file AND error receipts
  const errRaw = JSON.stringify(errBody) + "\n" + badDigestErrText;
  for (const blob of [auditRaw, errRaw]) {
    assert.equal(blob.includes(secretCaption), false, "must not leak subtitle/caption text");
    assert.equal(blob.includes(secretNickname), false, "must not leak viewer/clip nickname");
    assert.equal(blob.includes(secretProjectName), false, "must not leak project title");
    assert.equal(blob.includes(secretMediaName), false, "must not leak media filename");
    assert.equal(blob.includes(dir), false, "must not leak host absolute dataDir path");
    assert.doesNotMatch(blob, /[A-Za-z]:\\\\|\/Users\/|\/home\//, "must not leak OS absolute paths");
    if (osUsername && osUsername.length >= 3 && !/^(?:root|app|api|web|dev|ok)$/i.test(osUsername)) {
      assert.equal(blob.includes(osUsername), false, "must not leak OS username");
    }
  }
});

test("V7 白话卡片渲染断言: plain-language batch cards in zh-CN & en explain changes, tracks/clips, Ctrl+Z undo, and restart note without sha256 or op names", () => {
  const sampleProjectClipLock = {
    revision: 8,
    lockedTracks: [],
    clips: [
      { id: "clip_1_intro", track: "V1", start: 0, duration: 3, kind: "video", props: { text: "隐藏台词1" } },
      { id: "clip_2_locked", track: "V1", start: 3, duration: 4, kind: "video", locked: true, props: { text: "隐藏台词2" } },
      { id: "clip_3_voice", track: "A1", start: 7, duration: 4, kind: "audio" },
      { id: "clip_4_cap", track: "V2", start: 11, duration: 2, kind: "text", props: { caption: true, text: "私密字幕" } },
    ],
  };
  const sampleProjectTrackLock = { ...sampleProjectClipLock, lockedTracks: ["V1"] };

  const scenarios = [
    {
      name: "unlock locked clip #2 and batch delete 3 clips",
      project: sampleProjectClipLock,
      request: {
        force: true,
        ops: [
          { op: "updateClip", id: "clip_2_locked", set: { locked: false } },
          { op: "removeClip", id: "clip_1_intro" },
          { op: "removeClip", id: "clip_2_locked" },
          { op: "removeClip", id: "clip_3_voice" },
        ],
      },
      expectZh: /删掉 3 个片段[\s\S]*V1 轨 00:03 那一段，那段是锁着的/,
      expectEn: /delete 3 clips[\s\S]*00:03 on track V1/i,
    },
    {
      name: "unlock locked track V1 and replace track V2 + batch replace captions",
      project: sampleProjectTrackLock,
      request: {
        force: true,
        ops: [
          { op: "setProject", set: { lockedTracks: [] } },
          { op: "replaceTrack", track: "V2", clips: [{ id: "n1", track: "V2", start: 0, duration: 2, kind: "video" }] },
          { op: "replaceCaptions", captions: [
            { id: "cap_a", track: "V2", start: 0, duration: 1, kind: "text", props: { caption: true, text: "新字幕A" } },
            { id: "cap_b", track: "V2", start: 1, duration: 1, kind: "text", props: { caption: true, text: "新字幕B" } },
          ] },
        ],
      },
      expectZh: /V1 轨[\s\S]*替换[\s\S]*字幕/,
      expectEn: /track V1[\s\S]*replace[\s\S]*subtitles/i,
    },
  ];

  const internalOpRe = /\b(?:removeClip|updateClip|addClip|replaceTrack|replaceCaptions|rippleDelete|setProject|duplicateToOverlay|rippleTrim|closeGap|setGrade|setGradeLayer|setMask|setFx|inComp|inSequence|sha256|targetDigest|idempotencyKey)\b/i;
  const hexHashRe = /\b[0-9a-f]{32,64}\b/i;

  for (const sc of scenarios) {
    const zh = MontClipApproval.describeBatch(sc.project, sc.request, "zh-CN");
    const en = MontClipApproval.describeBatch(sc.project, sc.request, "en");

    assert.match(zh.summary, sc.expectZh, `zh summary mismatch for ${sc.name}: ${zh.summary}`);
    assert.match(en.summary, sc.expectEn, `en summary mismatch for ${sc.name}: ${en.summary}`);
    assert.match(zh.undoLine, /Ctrl\+Z/);
    assert.match(en.undoLine, /Ctrl\+Z/);
    assert.match(zh.restartLine, /重启 MontClip 后需要再确认一次/);
    assert.match(en.restartLine, /if MontClip restarts, you will need to confirm again/i);

    const planDetailZh = MontClipPlan.stepDetail({ capability: "montclip_patch_project", args: sc.request }, "zh-CN");
    const planDetailEn = MontClipPlan.stepDetail({ capability: "montclip_patch_project", args: sc.request }, "en");
    assert.ok(planDetailZh.length > 0);
    assert.ok(planDetailEn.length > 0);

    for (const card of [zh, en]) {
      const allProse = [card.title, card.summary, card.scopeLine, card.undoLine, card.restartLine, card.approveLabel, card.denyLabel, card.text].join(" ");
      assert.doesNotMatch(allProse, internalOpRe, `Card prose leaked internal op/hash term: ${allProse}`);
      assert.doesNotMatch(allProse, hexHashRe, `Card prose leaked hex hash: ${allProse}`);
      assert.doesNotMatch(allProse, /\bcommit\b/i, `Card prose leaked 'commit': ${allProse}`);
      assert.doesNotMatch(allProse, /内存票|session\s*失效|token\s*过期/i);
      assert.equal(allProse.includes("隐藏台词"), false);
      assert.equal(allProse.includes("私密字幕"), false);
      assert.equal(allProse.includes("新字幕"), false);
    }
  }
});

test("V8 界面卡片数字同源与动作描述精确性 (VV review #450): deleting a locked clip never claims unlock, counts add up, tracks sort naturally, and denyLine/periods are present", () => {
  const project = {
    revision: 10,
    lockedTracks: ["V2"],
    clips: [
      { id: "c1", track: "V1", start: 0, duration: 2, kind: "video" },
      { id: "c2", track: "V2", start: 2, duration: 3, kind: "video", locked: true },
    ],
  };
  const req = {
    force: true,
    ops: [
      { op: "removeClip", id: "c2" },
      { op: "updateClip", id: "c1", set: { duration: 4 } },
      { op: "addClip", clip: { id: "c3", track: "V1", start: 5, duration: 2, kind: "video" } },
    ],
  };
  const zh = MontClipApproval.describeBatch(project, req, "zh-CN");
  const en = MontClipApproval.describeBatch(project, req, "en");

  // Never falsely claims "锁解开" / "unlock" when deleting a locked clip
  assert.doesNotMatch(zh.summary, /解开/);
  assert.doesNotMatch(en.summary, /\bunlock\b|\boverride the lock\b/i);
  // Uses track + MM:SS time instead of "第 N 段"
  assert.match(zh.summary, /删掉 V2 轨 00:02 那一段/);
  assert.match(en.summary, /Delete the clip at 00:02 on track V2/);
  // Disjoint, consistent counts: 1 delete + 1 add + 1 edit === 3 affected clips
  assert.equal(zh.affectedClipCount, 3);
  assert.match(zh.summary, /新增 1 个片段/);
  assert.match(zh.summary, /调整 1 个片段/);
  assert.match(zh.scopeLine, /一共动到 3 个片段（涉及 V1、V2 轨）/);
  assert.deepEqual(zh.affectedTracks, ["V1", "V2"]);
  // Explicit denyLine ("不同意会怎样") and sentence-ending periods in userMessage
  assert.equal(zh.denyLine, "不同意就什么都不改。");
  assert.equal(en.denyLine, "Saying no changes nothing.");
  assert.doesNotMatch(zh.text, /[^。]一共动到/);
  assert.match(en.text, /\. 3 clips in all/);
});

test("V9 插件包无 app/ 依赖与 /api/approval 回环检查 (QQ review #450)", () => {
  const rtSrc = fs.readFileSync(path.join(__dirname, "..", "server", "runtime-approval.js"), "utf8");
  assert.doesNotMatch(rtSrc, /\.\.\/app\//, "server/runtime-approval.js must never require ../app/* (absent in plugin package)");
  const srvSrc = fs.readFileSync(path.join(__dirname, "..", "server", "server.js"), "utf8");
  const idx = srvSrc.indexOf('if (p === "/api/approval" && req.method === "POST")');
  assert.ok(idx > 0);
  const headSlice = srvSrc.slice(idx, idx + 240);
  assert.match(headSlice, /if\s*\(!isLoopback\(req\)\)\s*\{[\s\S]*?403/, "POST /api/approval must enforce isLoopback(req) -> 403");
});

const { withPage } = require("./browser-contrast");
const headlessBrowser = require("./find-browser").findBrowser();
const skipHeadless = !headlessBrowser
  ? "no Chrome / Edge to run the page in"
  : typeof WebSocket !== "function"
    ? "needs Node WebSocket (Node 22)"
    : false;

test("V10 真实无头浏览器模态卡片核验 (VV review #450): showModal, 6 widths x zh/en x dark/light, Esc->deny, in-flight 正在执行…/aria-live, single-click lock, and expired vs stale toast", { skip: skipHeadless }, async (t) => {
  const initial = seedProject({
    name: "ModalCheck",
    fps: 30,
    width: 1920,
    height: 1080,
    revision: 10,
    lockedTracks: ["V2"],
    media: [{ id: "m1", name: "a.mp4", src: "/media/a.mp4", duration: 30 }],
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }],
    clips: [
      { id: "c1", track: "V1", start: 0, duration: 2, in: 0, kind: "video", mediaId: "m1", src: "/media/a.mp4", name: "a.mp4" },
      { id: "c2", track: "V2", start: 2, duration: 3, in: 0, kind: "video", mediaId: "m1", src: "/media/a.mp4", name: "a.mp4", locked: true },
    ],
  });
  const dataDir = makeDataDir(t, initial);
  const srv = await startServer(t, dataDir, { MONTCLIP_NO_FS_WATCH: "1" });
  const patchBody = {
    baseRevision: 10,
    force: true,
    ops: [
      { op: "removeClip", id: "c2" },
      { op: "updateClip", id: "c1", set: { duration: 4 } },
      { op: "addClip", clip: { id: "c3", track: "V1", start: 5, duration: 2, in: 0, kind: "video", mediaId: "m1", src: "/media/a.mp4", name: "a.mp4" } },
    ],
  };

  await withPage({ browser: headlessBrowser, url: srv.base + "/", width: 1280, height: 800, settleMs: 1200 }, async ({ evaluate, send }) => {
    // Wait until SSE uiChannelToken arrives so real SSE -> card path is active
    for (let i = 0; i < 30; i++) {
      const hasSse = await evaluate("Boolean(typeof runtime !== 'undefined' && runtime.uiChannelToken)");
      if (hasSse) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    // Fetch live revision after editor initial load, then trigger real 409 APPROVAL_REQUIRED -> SSE approval-required
    const liveProj = await (await fetch(srv.base + "/api/project")).json();
    const projs = await (await fetch(srv.base + "/api/projects")).json();
    patchBody.projectId = projs.active;
    patchBody.baseRevision = liveProj.revision;
    const trig1 = await fetch(srv.base + "/api/project/patch", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patchBody),
    });
    assert.equal(trig1.status, 409);
    const body1 = await trig1.json();
    assert.equal(body1.code, "APPROVAL_REQUIRED");

    for (let i = 0; i < 30; i++) {
      const open = await evaluate("Boolean(document.querySelector('dialog.runtime-batch-approval[open]'))");
      if (open) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Measure across all 6 widths in zh-CN & en, plus dark and light themes
    for (const lang of ["zh-CN", "en"]) {
      await evaluate(`mcView.set({ language: ${JSON.stringify(lang)} }); showRuntimeApprovalCard(${JSON.stringify(body1.approvalRequired)}); true`);
      for (const w of [280, 360, 390, 560, 1000, 1280]) {
        await send("Emulation.setDeviceMetricsOverride", { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
        await new Promise((r) => setTimeout(r, 60));
        const m = await evaluate(`(() => {
          const dlg = document.querySelector("dialog.runtime-batch-approval");
          const h3 = dlg && dlg.querySelector("h3");
          const r = dlg.getBoundingClientRect();
          const cs = getComputedStyle(dlg);
          const texts = [...dlg.querySelectorAll("p")].map((p) => p.textContent).filter(Boolean);
          return {
            isModal: dlg.matches(":modal"),
            ariaModal: dlg.getAttribute("aria-modal"),
            ariaLabelledBy: dlg.getAttribute("aria-labelledby"),
            h3Id: h3 && h3.id,
            x: r.x,
            y: r.y,
            width: r.width,
            offRight: r.right > innerWidth + 0.5,
            offBottom: r.bottom > innerHeight + 0.5,
            bg: cs.backgroundColor,
            paddingTop: cs.paddingTop,
            borderRadius: cs.borderRadius,
            texts,
          };
        })()`);
        assert.equal(m.isModal, true, `modal at width ${w} (${lang})`);
        assert.equal(m.ariaModal, "true");
        assert.equal(m.ariaLabelledBy, m.h3Id);
        assert.ok(m.x > 0, `centered x > 0 at width ${w} (${lang}), got ${m.x}`);
        assert.equal(m.offRight, false, `no right overflow at width ${w} (${lang})`);
        assert.equal(m.offBottom, false, `no bottom overflow at width ${w} (${lang})`);
        assert.equal(m.paddingTop, "16px");
        assert.equal(m.borderRadius, "10px");
        assert.notEqual(m.bg, "rgb(255, 255, 255)", "dark theme uses --panel, not unstyled white");
        const joined = m.texts.join(" | ");
        if (lang === "zh-CN") {
          assert.match(joined, /不同意就什么都不改。/);
          assert.match(joined, /删掉 V2 轨 00:02 那一段/);
          assert.match(joined, /一共动到 3 个片段（涉及 V1、V2 轨）/);
          assert.doesNotMatch(joined, /锁解开|第 \d+ 段/);
        } else {
          assert.match(joined, /Saying no changes nothing\./);
          assert.match(joined, /Delete the clip at 00:02 on track V2/);
          assert.match(joined, /3 clips in all \(tracks V1, V2\)/);
        }
      }
    }

    // Light theme check (data-host-theme="light")
    const lightColors = await evaluate(`(() => {
      document.documentElement.setAttribute("data-host-theme", "light");
      const dlg = document.querySelector("dialog.runtime-batch-approval");
      const cs = getComputedStyle(dlg);
      const out = { bg: cs.backgroundColor, color: cs.color };
      document.documentElement.removeAttribute("data-host-theme");
      return out;
    })()`);
    assert.ok(lightColors.bg && lightColors.color && lightColors.bg !== lightColors.color);

    // Restore zh-CN at 1280x800 and verify Esc key triggers cancel -> POST /api/approval deny
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await evaluate(`mcView.set({ language: "zh-CN" }); showRuntimeApprovalCard(${JSON.stringify(body1.approvalRequired)}); document.querySelector("dialog.runtime-batch-approval button").focus(); true`);
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    for (let i = 0; i < 30; i++) {
      const closed = await evaluate("!document.querySelector('dialog.runtime-batch-approval[open]')");
      if (closed) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(await evaluate("!document.querySelector('dialog.runtime-batch-approval[open]')"), true, "Esc closes modal via deny");

    // Re-open card, delay /api/approval by 220ms, fire two rapid clicks on primary button:
    // verify in-flight "正在执行…" + aria-live status + single POST + 200 single-use commit
    const inFlightCheck = await evaluate(`(async () => {
      let approvalPosts = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).includes("/api/approval")) {
          approvalPosts += 1;
          await new Promise((r) => setTimeout(r, 220));
        }
        return origFetch(url, opts);
      };
      try {
        showRuntimeApprovalCard(${JSON.stringify(body1.approvalRequired)});
        const dlg = document.querySelector("dialog.runtime-batch-approval");
        const okBtn = dlg.querySelector("button.primary");
        const st = dlg.querySelector(".rt-ap-status");
        okBtn.click();
        okBtn.click();
        const midLabel = okBtn.textContent;
        const midStatus = st.textContent;
        const midVisible = !st.classList.contains("hidden");
        const midRole = st.getAttribute("role");
        const midLive = st.getAttribute("aria-live");
        const midBusy = dlg.getAttribute("aria-busy");
        await new Promise((r) => setTimeout(r, 380));
        return {
          approvalPosts,
          midLabel,
          midStatus,
          midVisible,
          midRole,
          midLive,
          midBusy,
          closedAfter: !document.querySelector("dialog.runtime-batch-approval[open]"),
        };
      } finally {
        window.fetch = origFetch;
      }
    })()`);
    assert.equal(inFlightCheck.approvalPosts, 1, "double click sends exactly 1 POST /api/approval");
    assert.equal(inFlightCheck.midLabel, "正在执行…");
    assert.equal(inFlightCheck.midVisible, true);
    assert.equal(inFlightCheck.midRole, "status");
    assert.equal(inFlightCheck.midLive, "polite");
    assert.equal(inFlightCheck.midBusy, "true");
    assert.equal(inFlightCheck.closedAfter, true);

    // Approved once -> replay succeeds (200), second replay returns 409
    const commitRes = await fetch(srv.base + "/api/project/patch", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patchBody),
    });
    assert.equal(commitRes.status, 200);
    const replay2 = await fetch(srv.base + "/api/project/patch", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patchBody),
    });
    assert.equal(replay2.status, 409);

    // Expired card toast is distinct from project-changed stale toast
    const expToast = await evaluate(`(async () => {
      showRuntimeApprovalCard({ ...${JSON.stringify(body1.approvalRequired)}, expiresInMs: 15 });
      await new Promise((r) => setTimeout(r, 35));
      document.querySelector("dialog.runtime-batch-approval button.primary").click();
      await new Promise((r) => setTimeout(r, 40));
      const t = document.getElementById("toast");
      return t ? t.textContent : "";
    })()`);
    assert.match(expToast, /过期/);
    assert.doesNotMatch(expToast, /工程已经变动/);
  });
});
