"use strict";

/* Single-turn, exact-target-bound, single-use runtime approval gate (#393).
 *
 * NON-SECURITY-BOUNDARY DISCLOSURE (PG Hard Constraint 3):
 * MontClip's local HTTP API has no OS-process identity authentication; any malicious
 * process running under the same OS user account can still send requests directly to
 * local loopback endpoints (including POST /api/approval). This gate is NOT a security
 * sandbox boundary against malicious same-user local processes. Its purpose is to stop
 * accidental destructive edits and keep well-intentioned AI agents from force-modifying
 * locked tracks/clips or running forced batch edits without explicit human confirmation
 * on the current exact batch, while recording a bounded zero-privacy local audit trail
 * (analysis/approval-audit.jsonl) that distinguishes verified UI vs non_ui callers.
 *
 * Tickets live strictly in process memory (never persisted to disk and never restored
 * from the audit log on startup), bind to the exact targetDigest + project/turn context,
 * are NOT consumed by dryRun previews or failed pre-save validations, and are consumed
 * immediately upon 1 successful disk commit. */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const EditOps = require("../edit-ops");
const SeqLib = require("../sequences");
const CompLib = require("../comp");
const Captions = require("../captions");
const MontClipPolicy = require("../agent-policy");
const { canonicalJSON, sha256Hex } = require("./idempotency");

const APPROVAL_GRANT = Symbol.for("montclip.runtimeApprovalGrant");
const DIGEST_RE = /^[0-9a-f]{64}$/;
const TURN_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TICKET_RE = /^[A-Za-z0-9_-]{16,256}$/;
const DEFAULT_TTL_MS = 120_000;
const DEFAULT_MAX_TICKETS = 64;
const DEFAULT_MAX_AUDIT_ENTRIES = 500;

const ALLOWED_AUDIT_ACTIONS = new Set(["issue", "deny", "reject", "dry_run", "consume", "expire"]);
const ALLOWED_AUDIT_RESULTS = new Set([
  "approved",
  "denied",
  "invalid_request",
  "agent_forbidden",
  "project_changed",
  "sequence_changed",
  "stale_revision",
  "approval_required",
  "self_confirmed_forbidden",
  "expired",
  "preview_ok",
  "committed",
]);

function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function stripTransientApprovalKeys(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripTransientApprovalKeys(item));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "approval" || k === "approvalTicket") continue;
    out[k] = stripTransientApprovalKeys(v);
  }
  return out;
}

function opsHaveFlag(ops, predicate) {
  if (!Array.isArray(ops)) return false;
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (predicate(op)) return true;
    if (Array.isArray(op.ops) && opsHaveFlag(op.ops, predicate)) return true;
  }
  return false;
}

function requiresRuntimeApproval(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (
    args.force === true ||
    args.confirmed !== undefined ||
    args.approval !== undefined ||
    args.approvalTicket !== undefined
  ) {
    return true;
  }
  return opsHaveFlag(
    args.ops,
    (op) =>
      op.force === true ||
      op.confirmed !== undefined ||
      op.approval !== undefined ||
      op.approvalTicket !== undefined
  );
}

function hasForbiddenSelfConfirm(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (args.confirmed !== undefined) return true;
  if (args.approval !== undefined && (typeof args.approval !== "string" || !TICKET_RE.test(args.approval))) return true;
  if (args.approvalTicket !== undefined && (typeof args.approvalTicket !== "string" || !TICKET_RE.test(args.approvalTicket))) return true;
  return opsHaveFlag(
    args.ops,
    (op) =>
      op.confirmed !== undefined ||
      (op.approval !== undefined && (typeof op.approval !== "string" || !TICKET_RE.test(op.approval))) ||
      (op.approvalTicket !== undefined && (typeof op.approvalTicket !== "string" || !TICKET_RE.test(op.approvalTicket)))
  );
}

function extractRequestedTicket(args, headerTicket) {
  const found = [];
  const collect = (val) => {
    if (val === undefined) return true;
    if (typeof val !== "string" || !TICKET_RE.test(val)) return false;
    found.push(val);
    return true;
  };
  if (headerTicket !== undefined && headerTicket !== null && headerTicket !== "") {
    if (!collect(headerTicket)) return { present: true, invalid: true, ticket: null };
  }
  if (args && typeof args === "object" && !Array.isArray(args)) {
    if (!collect(args.approvalTicket) || !collect(args.approval)) return { present: true, invalid: true, ticket: null };
    let badOp = false;
    const walk = (list) => {
      if (!Array.isArray(list) || badOp) return;
      for (const op of list) {
        if (!op || typeof op !== "object") continue;
        if (!collect(op.approvalTicket) || !collect(op.approval)) { badOp = true; return; }
        if (Array.isArray(op.ops)) walk(op.ops);
      }
    };
    walk(args.ops);
    if (badOp) return { present: true, invalid: true, ticket: null };
  }
  if (!found.length) return { present: false, invalid: false, ticket: undefined };
  const first = found[0];
  if (found.some((t) => t !== first)) return { present: true, invalid: true, ticket: null };
  return { present: true, invalid: false, ticket: first };
}

function validateTurnId(turnId) {
  if (turnId === undefined || turnId === null) return null;
  if (typeof turnId !== "string" || !TURN_ID_RE.test(turnId)) {
    throw Object.assign(
      new Error("turnId must be 1–128 letters, digits, _, ., : or -"),
      { code: "INVALID_PATCH", status: 400 }
    );
  }
  return turnId;
}

function collectLockedTargets(project, ops) {
  const doc = project && typeof project === "object" ? project : {};
  const seen = new Map();
  const addTarget = (kind, id) => {
    if (!id || typeof id !== "string") return;
    const key = `${kind}:${id}`;
    if (!seen.has(key)) seen.set(key, { kind, id });
  };

  const inspectView = (view, opList) => {
    if (!Array.isArray(opList) || !view || typeof view !== "object") return;
    const clips = Array.isArray(view.clips) ? view.clips : [];
    const lockedSet = new Set(Array.isArray(view.lockedTracks) ? view.lockedTracks : []);
    const hiddenSet = new Set(Array.isArray(view.hiddenTracks) ? view.hiddenTracks : []);
    const isTrackProtected = (tid) => {
      if (!tid || typeof tid !== "string") return false;
      return hiddenSet.has(tid) || lockedSet.has(tid) || Boolean(EditOps.isProtectedTrack && EditOps.isProtectedTrack(view, tid));
    };
    const recordClipIfLocked = (c) => {
      if (!c || typeof c.id !== "string") return;
      const group = c.linkGroup ? clips.filter((x) => x && x.linkGroup === c.linkGroup) : [c];
      let groupLocked = false;
      for (const x of group) {
        if (x.locked === true) {
          groupLocked = true;
          addTarget("clip", x.id);
        }
        if (typeof x.track === "string" && isTrackProtected(x.track)) {
          groupLocked = true;
          addTarget("track", x.track);
        }
      }
      if (groupLocked) addTarget("clip", c.id);
    };
    const recordTrackIfLocked = (tid) => {
      if (typeof tid === "string" && isTrackProtected(tid)) addTarget("track", tid);
    };
    const byId = (id) => clips.find((x) => x && x.id === String(id)) || null;

    for (const op of opList) {
      if (!op || typeof op !== "object") continue;
      const name = String(op.op || "");
      if (Array.isArray(op.tracks)) for (const t of op.tracks) recordTrackIfLocked(String(t));
      if (typeof op.track === "string") recordTrackIfLocked(op.track);

      if (name === "inComp") {
        const comp = CompLib.getComp ? CompLib.getComp(doc, op.comp) : null;
        if (comp && Array.isArray(op.ops)) {
          inspectView({ clips: comp.clips || [], lockedTracks: [], hiddenTracks: [] }, op.ops);
        }
        continue;
      }
      if (name === "inSequence") {
        const seq = SeqLib.find ? SeqLib.find(doc, op.id || op.sequence) : null;
        const activeId = SeqLib.activeId ? SeqLib.activeId(doc) : null;
        const seqView = seq ? (seq.id === activeId ? doc : seq) : null;
        if (seqView && Array.isArray(op.ops)) inspectView(seqView, op.ops);
        continue;
      }
      if (name === "replaceCaptions") {
        for (const c of clips.filter((x) => Captions.isCaption(x))) recordClipIfLocked(c);
      } else if (name === "replaceTrack") {
        recordTrackIfLocked(op.track);
        for (const c of clips.filter((x) => x && x.track === op.track)) recordClipIfLocked(c);
      } else if (name === "addClip") {
        if (op.clip && typeof op.clip.track === "string") recordTrackIfLocked(op.clip.track);
      } else if (name === "setProject") {
        const s = op.set && typeof op.set === "object" ? op.set : {};
        if (Object.hasOwn(s, "lockedTracks")) {
          const next = new Set(Array.isArray(s.lockedTracks) ? s.lockedTracks : []);
          for (const id of lockedSet) if (!next.has(id)) addTarget("track", id);
        }
        if (Object.hasOwn(s, "hiddenTracks")) {
          const next = new Set(Array.isArray(s.hiddenTracks) ? s.hiddenTracks : []);
          for (const id of hiddenSet) if (!next.has(id)) addTarget("track", id);
        }
      } else if (name === "removeSequence") {
        const seq = SeqLib.find ? SeqLib.find(doc, op.id || op.sequence) : null;
        if (seq) {
          const activeId = SeqLib.activeId ? SeqLib.activeId(doc) : null;
          const body = activeId === seq.id ? doc : seq;
          for (const tid of [...(body.lockedTracks || []), ...(body.hiddenTracks || [])]) addTarget("track", tid);
          for (const c of (body.clips || [])) {
            if (c && (c.locked === true || (body.lockedTracks || []).includes(c.track) || (body.hiddenTracks || []).includes(c.track))) {
              addTarget("clip", c.id);
            }
          }
        }
      } else if (name === "split") {
        if (Array.isArray(op.ids) && op.ids.length) {
          for (const id of op.ids) recordClipIfLocked(byId(id));
        } else if (typeof op.at === "number") {
          for (const c of clips) {
            if (c && Number(c.start) < op.at && Number(c.start) + Number(c.duration) > op.at) recordClipIfLocked(c);
          }
        }
      } else if (name === "lift" || name === "extract") {
        const t0 = typeof op.from === "number" ? op.from : view.inPoint;
        const t1 = typeof op.to === "number" ? op.to : view.outPoint;
        if (typeof t0 === "number" && typeof t1 === "number" && t1 > t0) {
          for (const c of clips) {
            if (c && Number(c.start) < t1 && Number(c.start) + Number(c.duration) > t0) recordClipIfLocked(c);
          }
        }
      } else if (name === "setFx" || name === "setFxKeys") {
        const target = op.target || (op.id && /^A\d+$/.test(op.id) ? "track" : op.id && /^B\d+$/.test(op.id) ? "bus" : op.id ? "clip" : "master");
        if (target === "clip" && op.id) recordClipIfLocked(byId(op.id));
        if (target === "track" && op.id) recordTrackIfLocked(String(op.id));
      } else {
        const ids = Array.isArray(op.ids) ? op.ids : (op.id != null ? [op.id] : []);
        for (const id of ids) recordClipIfLocked(byId(id));
        if (op.set && typeof op.set.track === "string") recordTrackIfLocked(op.set.track);
      }
    }
  };

  inspectView(doc, ops);
  return [...seen.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

function buildPatchTarget(project, args, { projectId = "default", actionKind = "project.patch" } = {}) {
  const doc = project && typeof project === "object" ? project : {};
  const req = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const turnId = validateTurnId(req.turnId);
  const batchId = req.batchId != null && typeof req.batchId === "string" ? req.batchId : null;
  const activeSequenceId = (SeqLib.activeId && SeqLib.activeId(doc)) || "default";
  const sequenceId = Object.hasOwn(req, "sequenceId") && typeof req.sequenceId === "string" && req.sequenceId
    ? req.sequenceId
    : activeSequenceId;
  const hasBaseRevision = Object.hasOwn(req, "baseRevision");
  const baseRevision = hasBaseRevision && typeof req.baseRevision === "number" && Number.isSafeInteger(req.baseRevision) && req.baseRevision >= 0
    ? req.baseRevision
    : (doc.revision ?? 0);
  const cleanedOps = stripTransientApprovalKeys(Array.isArray(req.ops) ? req.ops : []);
  const lockedTargets = collectLockedTargets(doc, cleanedOps);
  const resolvedProjectId = String(projectId || req.projectId || "default");
  const resolvedActionKind = String(actionKind || "project.patch");
  const payload = {
    version: 1,
    actionKind: resolvedActionKind,
    projectId: resolvedProjectId,
    sequenceId,
    hasBaseRevision,
    baseRevision,
    turnId,
    batchId,
    force: req.force === true,
    ops: cleanedOps,
    lockedTargets,
  };
  const targetDigest = sha256Hex(canonicalJSON(payload));
  return {
    actionKind: resolvedActionKind,
    projectId: resolvedProjectId,
    sequenceId,
    hasBaseRevision,
    baseRevision,
    turnId,
    batchId,
    force: payload.force,
    lockedTargets,
    targetDigest,
  };
}

function safeBuildPatchTarget(project, args, opts = {}) {
  try {
    return buildPatchTarget(project, args, opts);
  } catch {
    return null;
  }
}

function buildApprovalFailureFields(project, args, { projectId = "default", lang = null, targetSpec = null } = {}) {
  const spec = targetSpec || safeBuildPatchTarget(project, args, { projectId });
  const zhCard = MontClipPolicy.describeBatch(project, args, "zh-CN");
  const enCard = MontClipPolicy.describeBatch(project, args, "en");
  const isEn = /^en(?:\b|[-_])/i.test(String(lang || "").trim());
  const chosen = isEn ? enCard : zhCard;
  return {
    ...(spec ? { targetDigest: spec.targetDigest } : {}),
    userMessage: chosen.text,
    messages: {
      "zh-CN": zhCard.text,
      en: enCard.text,
    },
    approvalRequired: {
      ...(spec ? {
        targetDigest: spec.targetDigest,
        actionKind: spec.actionKind,
        projectId: spec.projectId,
        sequenceId: spec.sequenceId,
        baseRevision: spec.baseRevision,
        ...(spec.turnId !== null ? { turnId: spec.turnId } : {}),
      } : {}),
      singleUse: true,
      memoryOnly: true,
      expiresInMs: DEFAULT_TTL_MS,
      card: {
        "zh-CN": zhCard,
        en: enCard,
      },
    },
  };
}

function appendApprovalAudit(dataDir, entry, { maxEntries = DEFAULT_MAX_AUDIT_ENTRIES, now = Date.now } = {}) {
  if (!dataDir) return null;
  const auditDir = path.join(path.resolve(dataDir), "analysis");
  const auditFile = path.join(auditDir, "approval-audit.jsonl");
  const action = ALLOWED_AUDIT_ACTIONS.has(entry?.action) ? entry.action : "reject";
  const result = ALLOWED_AUDIT_RESULTS.has(entry?.result) ? entry.result : "approval_required";
  const rawDigest = typeof entry?.targetDigest === "string" ? entry.targetDigest.trim().toLowerCase() : "";
  const targetDigest = DIGEST_RE.test(rawDigest) ? rawDigest : null;
  const channel = entry?.channel === "ui" ? "ui" : "non_ui";
  const record = {
    ts: new Date(now()).toISOString(),
    action,
    result,
    targetDigest,
    channel,
  };
  const line = JSON.stringify(record);
  try {
    fs.mkdirSync(auditDir, { recursive: true });
    let lines = [];
    try {
      const existing = fs.readFileSync(auditFile, "utf8");
      lines = existing.split("\n").filter(Boolean);
    } catch (err) {
      if (err.code !== "ENOENT") lines = [];
    }
    lines.push(line);
    if (lines.length > maxEntries) {
      lines = lines.slice(lines.length - maxEntries);
    }
    const serialized = lines.join("\n") + "\n";
    const tmp = `${auditFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, serialized, { flag: "wx" });
      fs.renameSync(tmp, auditFile);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      fs.writeFileSync(auditFile, serialized);
    }
  } catch {
    /* Audit failure never restores or grants tickets. */
  }
  return record;
}

function createApprovalGate({
  dataDir,
  ttlMs = DEFAULT_TTL_MS,
  maxTickets = DEFAULT_MAX_TICKETS,
  maxAuditEntries = DEFAULT_MAX_AUDIT_ENTRIES,
  now = Date.now,
} = {}) {
  // Strictly in-memory ticket & claim maps. Never persisted to disk, never loaded from audit logs.
  const tickets = new Map();
  const claims = new Map();

  const audit = (action, result, targetDigest, channel) =>
    appendApprovalAudit(dataDir, { action, result, targetDigest, channel }, { maxEntries: maxAuditEntries, now });

  function purgeExpired(currentNow, matchDigest = null) {
    let sawExpiredForDigest = false;
    for (const [id, entry] of [...tickets.entries()]) {
      if (entry.consumed || currentNow >= entry.expiresAt) {
        if (!entry.consumed && !entry.inUse) {
          tickets.delete(id);
          if (matchDigest && entry.targetDigest === matchDigest) sawExpiredForDigest = true;
        } else if (entry.consumed) {
          tickets.delete(id);
        }
      }
    }
    return sawExpiredForDigest;
  }

  function evictOverflow() {
    while (tickets.size >= maxTickets) {
      const oldestKey = tickets.keys().next().value;
      if (!oldestKey) break;
      const oldest = tickets.get(oldestKey);
      if (oldest && oldest.inUse) {
        // Rotate in-use entry to keep it until settled, or stop if all are in-use
        const nonInUse = [...tickets.entries()].find(([, v]) => !v.inUse);
        if (!nonInUse) break;
        tickets.delete(nonInUse[0]);
      } else {
        tickets.delete(oldestKey);
      }
    }
  }

  function issue({ body, activeProjectId = "default", currentProject = null, channel = "non_ui" } = {}) {
    const safeChannel = channel === "ui" ? "ui" : "non_ui";
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      audit("reject", "invalid_request", null, safeChannel);
      return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "Approval body must be a JSON object with an explicit 64-hex targetDigest" };
    }
    // Hard Constraint 1: Caller MUST supply explicit 64-hex targetDigest (or fingerprint alias).
    // Never accept raw ops to compute a digest on the server.
    const hasTd = Object.hasOwn(body, "targetDigest") && body.targetDigest !== undefined;
    const hasFp = Object.hasOwn(body, "fingerprint") && body.fingerprint !== undefined;
    if ((!hasTd && !hasFp) || Object.hasOwn(body, "ops")) {
      audit("reject", "invalid_request", null, safeChannel);
      return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "POST /api/approval requires an explicit 64-hex targetDigest and never computes digests from ops" };
    }
    const rawTd = hasTd ? body.targetDigest : body.fingerprint;
    if (typeof rawTd !== "string" || !DIGEST_RE.test(rawTd)) {
      audit("reject", "invalid_request", null, safeChannel);
      return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "targetDigest must be a lowercase 64-character hex sha256 digest" };
    }
    if (hasTd && hasFp && body.targetDigest !== body.fingerprint) {
      audit("reject", "invalid_request", null, safeChannel);
      return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "targetDigest and fingerprint must match when both are provided" };
    }
    const targetDigest = rawTd;
    const decision = body.decision === undefined ? "approve" : body.decision;
    if (decision !== "approve" && decision !== "deny") {
      audit("reject", "invalid_request", targetDigest, safeChannel);
      return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "decision must be 'approve' or 'deny'" };
    }
    let turnId = null;
    if (body.turnId !== undefined && body.turnId !== null) {
      if (typeof body.turnId !== "string" || !TURN_ID_RE.test(body.turnId)) {
        audit("reject", "invalid_request", targetDigest, safeChannel);
        return { ok: false, status: 400, code: "INVALID_APPROVAL_REQUEST", message: "turnId must be 1–128 letters, digits, _, ., : or -" };
      }
      turnId = body.turnId;
    }
    const resolvedProject = String(activeProjectId || "default");
    if (body.projectId !== undefined && body.projectId !== null && String(body.projectId) !== resolvedProject) {
      audit("reject", "project_changed", targetDigest, safeChannel);
      return { ok: false, status: 409, code: "PROJECT_CHANGED", message: "Active project changed before approval could be recorded" };
    }
    if (currentProject && typeof currentProject === "object") {
      const activeSeq = (SeqLib.activeId && SeqLib.activeId(currentProject)) || "default";
      if (body.sequenceId !== undefined && body.sequenceId !== null && String(body.sequenceId) !== activeSeq) {
        audit("reject", "sequence_changed", targetDigest, safeChannel);
        return { ok: false, status: 409, code: "SEQUENCE_CHANGED", message: "Active sequence changed before approval could be recorded" };
      }
      if (body.baseRevision !== undefined && body.baseRevision !== null) {
        if (!(typeof body.baseRevision === "number" && Number.isSafeInteger(body.baseRevision) && body.baseRevision >= 0)) {
          audit("reject", "invalid_request", targetDigest, safeChannel);
          return { ok: false, status: 400, code: "INVALID_BASE_REVISION", message: "baseRevision must be a non-negative safe integer" };
        }
        if (body.baseRevision !== (currentProject.revision ?? 0)) {
          audit("reject", "stale_revision", targetDigest, safeChannel);
          return { ok: false, status: 409, code: "CONFLICT", message: "Project revision changed since the approval card was shown" };
        }
      }
    }

    const t = now();
    purgeExpired(t);

    if (decision === "deny") {
      for (const [id, entry] of [...tickets.entries()]) {
        if (entry.targetDigest === targetDigest && !entry.inUse) tickets.delete(id);
      }
      audit("deny", "denied", targetDigest, safeChannel);
      return { ok: true, approved: false, targetDigest };
    }

    // Replace any earlier unconsumed, idle ticket for the exact same targetDigest + project + turnId so clicking twice doesn't pile up duplicates.
    for (const [id, entry] of [...tickets.entries()]) {
      if (!entry.inUse && entry.targetDigest === targetDigest && entry.projectId === resolvedProject && entry.turnId === turnId) {
        tickets.delete(id);
      }
    }
    evictOverflow();
    const ticket = crypto.randomBytes(32).toString("hex");
    const actionKind = typeof body.actionKind === "string" && body.actionKind ? body.actionKind : "project.patch";
    tickets.set(ticket, {
      ticket,
      targetDigest,
      projectId: resolvedProject,
      sequenceId: typeof body.sequenceId === "string" ? body.sequenceId : null,
      baseRevision: typeof body.baseRevision === "number" ? body.baseRevision : null,
      turnId,
      actionKind,
      channel: safeChannel,
      issuedAt: t,
      expiresAt: t + ttlMs,
      consumed: false,
      inUse: false,
    });
    audit("issue", "approved", targetDigest, safeChannel);
    return {
      ok: true,
      approved: true,
      ticket,
      targetDigest,
      singleUse: true,
      memoryOnly: true,
      expiresInMs: ttlMs,
    };
  }

  function claim({ targetSpec, args = null, headerTicket = undefined, dryRun = false, channel = "non_ui" } = {}) {
    const safeChannel = channel === "ui" ? "ui" : "non_ui";
    const digest = targetSpec && DIGEST_RE.test(targetSpec.targetDigest) ? targetSpec.targetDigest : null;
    if (!targetSpec || !digest) {
      audit("reject", "invalid_request", null, safeChannel);
      return { ok: false, reason: "invalid_target" };
    }
    if (args && hasForbiddenSelfConfirm(args)) {
      audit("reject", "self_confirmed_forbidden", digest, safeChannel);
      return { ok: false, reason: "self_confirmed_forbidden" };
    }
    const reqTicket = extractRequestedTicket(args, headerTicket);
    if (reqTicket.invalid) {
      audit("reject", "approval_required", digest, safeChannel);
      return { ok: false, reason: "invalid_ticket" };
    }

    const t = now();
    let requestedEntryExpired = false;
    if (reqTicket.present) {
      for (const [, e] of tickets.entries()) {
        if (sameSecret(e.ticket, reqTicket.ticket) && !e.consumed && t >= e.expiresAt) {
          requestedEntryExpired = true;
        }
      }
    }
    const digestExpired = purgeExpired(t, digest);

    let matched = null;
    if (reqTicket.present) {
      for (const [, entry] of tickets.entries()) {
        if (sameSecret(entry.ticket, reqTicket.ticket)) {
          if (
            !entry.consumed &&
            !entry.inUse &&
            t < entry.expiresAt &&
            entry.targetDigest === digest &&
            entry.projectId === targetSpec.projectId &&
            (entry.turnId === null || entry.turnId === targetSpec.turnId) &&
            (entry.actionKind === targetSpec.actionKind)
          ) {
            matched = entry;
          }
          break;
        }
      }
    } else {
      for (const [, entry] of tickets.entries()) {
        if (
          !entry.consumed &&
          !entry.inUse &&
          t < entry.expiresAt &&
          entry.targetDigest === digest &&
          entry.projectId === targetSpec.projectId &&
          (entry.turnId === null || entry.turnId === targetSpec.turnId) &&
          (entry.actionKind === targetSpec.actionKind)
        ) {
          matched = entry;
          break;
        }
      }
    }

    if (!matched) {
      if (requestedEntryExpired || digestExpired) {
        audit("expire", "expired", digest, safeChannel);
        return { ok: false, reason: "expired" };
      }
      audit("reject", "approval_required", digest, safeChannel);
      return { ok: false, reason: "approval_required" };
    }

    if (dryRun === true) {
      // V3 ①: dryRun preview verifies the ticket without consuming or locking it.
      audit("dry_run", "preview_ok", digest, matched.channel);
      return { ok: true, dryRun: true, claimId: null, targetDigest: digest };
    }

    const claimId = crypto.randomBytes(24).toString("hex");
    matched.inUse = true;
    claims.set(claimId, { ticket: matched.ticket, targetDigest: digest, channel: matched.channel, claimedAt: t });
    return { ok: true, dryRun: false, claimId, targetDigest: digest };
  }

  function settle({ claimId, committed = false } = {}) {
    if (typeof claimId !== "string" || !claims.has(claimId)) return { ok: false };
    const claimRecord = claims.get(claimId);
    claims.delete(claimId);
    const entry = tickets.get(claimRecord.ticket);
    if (!entry) return { ok: true, settled: false };
    if (committed) {
      entry.consumed = true;
      entry.inUse = false;
      tickets.delete(claimRecord.ticket);
      audit("consume", "committed", entry.targetDigest, entry.channel);
      return { ok: true, consumed: true };
    }
    // V3 ②: pre-commit failure releases inUse without consuming the ticket.
    entry.inUse = false;
    return { ok: true, consumed: false };
  }

  return {
    issue,
    claim,
    settle,
    audit,
    size: () => tickets.size,
  };
}

module.exports = {
  APPROVAL_GRANT,
  DIGEST_RE,
  TURN_ID_RE,
  sameSecret,
  stripTransientApprovalKeys,
  requiresRuntimeApproval,
  hasForbiddenSelfConfirm,
  extractRequestedTicket,
  validateTurnId,
  collectLockedTargets,
  buildPatchTarget,
  buildApprovalFailureFields,
  appendApprovalAudit,
  createApprovalGate,
};
