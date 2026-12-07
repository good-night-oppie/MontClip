"use strict";

const { applyPatch, checkTransactionForce, STALE_PLAN_MESSAGES, stalePlanMessage } = require("./project-ops");
const { isDeepStrictEqual } = require("node:util");

function clipChanges(before, after) {
  const old = new Map(before.map(c => [c.id, c]));
  const next = new Map(after.map(c => [c.id, c]));
  const interval = c => c ? { track: c.track, start: c.start, duration: c.duration, in: c.in ?? 0 } : null;
  const changes = [];
  for (const id of new Set([...old.keys(), ...next.keys()])) {
    if (!isDeepStrictEqual(old.get(id), next.get(id)))
      changes.push({ id, before: interval(old.get(id)), after: interval(next.get(id)) });
  }
  return changes;
}

function checkBaseRevision(args, required = false) {
  if (!args || typeof args !== "object" || !Object.hasOwn(args, "baseRevision")) {
    if (required) {
      throw Object.assign(new Error("baseRevision must be a non-negative safe integer"), { code: "INVALID_BASE_REVISION" });
    }
    return undefined;
  }
  const { baseRevision } = args;
  if (!(typeof baseRevision === "number" && Number.isSafeInteger(baseRevision) && baseRevision >= 0)) {
    throw Object.assign(new Error("baseRevision must be a non-negative safe integer"), { code: "INVALID_BASE_REVISION" });
  }
  return baseRevision;
}

function needsBaseRevision(project) {
  return Boolean(project.clips?.length || project.captions?.length || project.sequences?.length
    || project.comps?.some(comp => comp.clips?.length));
}

function failure(current, code, message, failedOpIndex = null, lang = null, extra = null) {
  return require("./tool-error").toolError({ ok: false, code, message, currentRevision: current.revision ?? 0,
    ...(code === "CONFLICT" ? { userMessage: stalePlanMessage(lang), messages: STALE_PLAN_MESSAGES } : {}),
    ...(extra || {}),
    failedOpIndex, snapshot: (current.clips || []).map(({ id, track, start, duration }) => ({ id, track, start, duration })),
    recovery: "Read the current timeline, adjust the operations, then preview again." });
}

function evaluatePatch(current, args, context) {
  const RuntimeApproval = require("./runtime-approval");
  const grant = args && typeof args === "object" ? args[RuntimeApproval.APPROVAL_GRANT] : null;
  const runtimeApproved = Boolean((context && context.runtimeApproved === true) || (grant && grant.approved === true));
  const revision = current.revision ?? 0;
  let failedOpIndex = null;
  let code = "INVALID_BASE_REVISION";
  try {
    checkBaseRevision(args, needsBaseRevision(current));
    if (Object.hasOwn(args, "sequenceId") && args.sequenceId !== require("../sequences").activeId(current)) {
      code = "SEQUENCE_CHANGED";
      throw new Error("Read the current sequence before retrying");
    }
    if (args.baseRevision !== undefined && args.baseRevision !== revision) {
      code = "CONFLICT";
      throw new Error("Re-read the timeline and retry with the current revision");
    }
    code = "INVALID_PATCH";
    if (!Array.isArray(args.ops) || !args.ops.length) throw new Error("ops must be a non-empty array");
    if (args.turnId != null && (typeof args.turnId !== "string" || !RuntimeApproval.TURN_ID_RE.test(args.turnId)))
      throw new Error("turnId must be 1–128 letters, digits, _, ., : or -");
    checkTransactionForce(args, { runtimeApproved });
    if (Object.hasOwn(args, "dryRun") && typeof args.dryRun !== "boolean") throw new Error("dryRun must be boolean");
    if (args.batchId != null && (typeof args.batchId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(args.batchId)))
      throw new Error("batchId must be 1–128 letters, digits, _, ., : or -");
    const document = structuredClone(current);
    context?.prepare?.(document);
    const ops = structuredClone(args.ops);
    const seed = require("node:crypto").createHash("sha256").update(JSON.stringify([args.projectId, revision, ops])).digest("hex").slice(0, 12);
    let sequence = 0;
    const { notes, toSave } = applyPatch(document, ops, { ...context, runtimeApproved, requestForce: args?.force === true, transaction: true,
      uid: () => seed + (++sequence).toString(36),
      beforeOp(op) {
        failedOpIndex = ops.indexOf(op);
        if (context?.allowedOps && !context.allowedOps.includes(op?.op)) throw new Error("Unsupported timeline operation");
      } });
    const changed = !isDeepStrictEqual(current, document);
    if (changed && toSave.length)
      throw new Error("Save library presets or templates separately from timeline changes");
    return { ok: true, document, notes, toSave, changed, changes: clipChanges(current.clips || [], document.clips || []),
      currentRevision: revision };
  } catch (error) {
    if (error.code === "APPROVAL_REQUIRED" || error.code === "LOCKED" || error.code === "INVALID_BASE_REVISION") code = error.code;
    else if (/no clip/.test(error.message)) code = "ELEMENT_NOT_FOUND";
    const lang = args?.language || args?.lang;
    const extra = code === "APPROVAL_REQUIRED"
      ? RuntimeApproval.buildApprovalFailureFields(current, args, {
          projectId: args?.projectId || "default",
          lang,
          targetSpec: grant?.targetSpec || context?.targetSpec || null,
        })
      : null;
    return failure(current, code, error.message, failedOpIndex, lang, extra);
  }
}

module.exports = { checkBaseRevision, needsBaseRevision, evaluatePatch, failure };
