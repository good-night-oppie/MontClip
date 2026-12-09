/* Headless highlight-candidates service (#461): thin server-side I/O and validation wrapper over the single shared
 * root UMD module `../highlight-candidates` (`MontClipHighlightCandidates`). Never duplicates candidate scoring,
 * segmentation, or signal mapping; fails closed with explicit error codes when the project, sequence, media, or
 * signals are missing or arguments are invalid (never returns 0 candidates to disguise missing inputs). */
"use strict";

const fs = require("fs");
const H = require("../highlight-candidates");
const Captions = require("../captions");
const Danmaku = require("../danmaku");
const Comp = require("../comp");
const SeqLib = require("../sequences");
const MediaLib = require("../media-lib");
const V = require("../ui-preferences");
const X = require("./external-ffmpeg");

const ALLOWED_KEYS = new Set([
  "sequenceId",
  "mediaId",
  "language",
  "computeSignals",
  "max",
]);

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function validateArgs(rawArgs) {
  if (rawArgs == null) return {};
  if (!isPlainObject(rawArgs)) {
    throw fail(400, "INVALID_CANDIDATE_ARGS", "Candidate request arguments must be a JSON object");
  }
  for (const k of Object.getOwnPropertyNames(rawArgs)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      throw fail(400, "INVALID_CANDIDATE_ARGS", `Forbidden property '${k}'`);
    }
    if (k === "idempotency_key") {
      if (rawArgs[k] !== undefined && typeof rawArgs[k] !== "string") {
        throw fail(400, "INVALID_CANDIDATE_ARGS", "idempotency_key must be a string");
      }
      continue;
    }
    if (!ALLOWED_KEYS.has(k)) {
      throw fail(400, "INVALID_CANDIDATE_ARGS", `Unknown parameter '${k}'`);
    }
  }
  const out = {};
  if (rawArgs.sequenceId !== undefined) {
    if (typeof rawArgs.sequenceId !== "string" || !rawArgs.sequenceId.trim() || rawArgs.sequenceId.length > 128) {
      throw fail(400, "INVALID_CANDIDATE_ARGS", "sequenceId must be a non-empty string (<= 128 chars)");
    }
    out.sequenceId = rawArgs.sequenceId.trim();
  }
  if (rawArgs.mediaId !== undefined) {
    if (typeof rawArgs.mediaId !== "string" || !rawArgs.mediaId.trim() || rawArgs.mediaId.length > 128) {
      throw fail(400, "INVALID_CANDIDATE_ARGS", "mediaId must be a non-empty string (<= 128 chars)");
    }
    out.mediaId = rawArgs.mediaId.trim();
  }
  if (out.sequenceId && out.mediaId) {
    throw fail(400, "INVALID_CANDIDATE_ARGS", "Pass either sequenceId or mediaId, not both");
  }
  if (rawArgs.language !== undefined) {
    if (rawArgs.language !== "zh-CN" && rawArgs.language !== "en") {
      throw fail(400, "INVALID_CANDIDATE_ARGS", "language must be 'zh-CN' or 'en'");
    }
    out.language = rawArgs.language;
  } else {
    out.language = "zh-CN";
  }
  if (rawArgs.computeSignals !== undefined) {
    if (typeof rawArgs.computeSignals !== "boolean") {
      throw fail(400, "INVALID_CANDIDATE_ARGS", "computeSignals must be a boolean");
    }
    out.computeSignals = rawArgs.computeSignals;
  } else {
    out.computeSignals = true;
  }
  if (rawArgs.max !== undefined) {
    if (!Number.isInteger(rawArgs.max) || rawArgs.max < 1 || rawArgs.max > 1000) {
      throw fail(400, "INVALID_CANDIDATE_ARGS", "max must be an integer between 1 and 1000");
    }
    out.max = rawArgs.max;
  }
  return out;
}

function loadProjectOrThrow(projectFile) {
  if (!projectFile || !fs.existsSync(projectFile)) {
    throw fail(404, "PROJECT_NOT_FOUND", "Project does not exist (project.json is missing)");
  }
  let doc;
  try {
    const raw = fs.readFileSync(projectFile, "utf8").replace(/^\uFEFF/, "");
    doc = JSON.parse(raw);
  } catch (e) {
    throw fail(422, "INVALID_PROJECT", "Project file is not valid JSON: " + X.maskUserPath(String((e && e.message) || e)));
  }
  if (!isPlainObject(doc) || !Array.isArray(doc.clips) || !Array.isArray(doc.media)) {
    throw fail(422, "INVALID_PROJECT", "Project file is missing required clips or media arrays");
  }
  return doc;
}

function resolveSequenceDoc(doc, sequenceId) {
  const actId = SeqLib.activeId(doc);
  const targetId = sequenceId || actId;
  if (targetId === actId) return { sequenceId: actId, seqDoc: doc };
  const parked = SeqLib.find(doc, targetId);
  if (!parked) {
    throw fail(404, "SEQUENCE_NOT_FOUND", `Sequence '${targetId}' does not exist in project`);
  }
  const seqDoc = { ...doc };
  for (const k of SeqLib.KEYS) {
    if (parked[k] !== undefined) seqDoc[k] = parked[k];
    else delete seqDoc[k];
  }
  if (!Array.isArray(seqDoc.clips)) seqDoc.clips = [];
  return { sequenceId: targetId, seqDoc };
}

/* Why a media entry can't be read at all: the entry is gone, it names no file, or its file is not on disk.
 * null when the file is there. Only media ids and these codes leave the server, never a path. */
function missingReason(m, resolveSrc) {
  if (!m) return "MEDIA_ENTRY_MISSING";
  if (typeof m.src !== "string" || !m.src) return "MEDIA_SOURCE_MISSING";
  const file = typeof resolveSrc === "function" ? resolveSrc(m.src) : null;
  if (!file || !fs.existsSync(file)) return "MEDIA_FILE_MISSING";
  return null;
}

async function resolveMediaLoudness(m, { resolveSrc, signals, computeSignals }) {
  if (!m || typeof m.src !== "string" || !m.src) {
    throw fail(422, "SIGNALS_MISSING", `Media '${(m && m.id) || "unknown"}' has no source path`);
  }
  const file = typeof resolveSrc === "function" ? resolveSrc(m.src) : null;
  if (!file || !fs.existsSync(file)) {
    throw fail(422, "SIGNALS_MISSING", `Media file is missing on disk for mediaId '${m.id}'`);
  }
  const track = MediaLib.audioTrackOf(m);
  if (signals && typeof signals.cachedLoudness === "function") {
    const cached = signals.cachedLoudness(file, { track });
    if (cached) return cached;
  }
  if (!computeSignals) {
    throw fail(
      422,
      "SIGNALS_NOT_GENERATED",
      `Loudness signal has not been generated for mediaId '${m.id}' (cached signal missing in analysis/signals/)`
    );
  }
  if (!signals || typeof signals.loudness !== "function") {
    throw fail(422, "SIGNALS_NOT_GENERATED", `Loudness signal generator is unavailable for mediaId '${m.id}'`);
  }
  try {
    return await signals.loudness(file, { track });
  } catch (e) {
    throw fail(
      422,
      "SIGNALS_NOT_GENERATED",
      `Loudness signal could not be generated for mediaId '${m.id}': ${X.maskUserPath(String((e && e.message) || e))}`
    );
  }
}

function recordingDanmaku(doc, mediaId) {
  if (!Array.isArray(doc.danmaku)) return [];
  const entry = doc.danmaku.find((e) => e && e.mediaId === mediaId && Array.isArray(e.items));
  if (entry) {
    return entry.items
      .filter((it) => Array.isArray(it) && Number.isFinite(it[0]) && it[0] >= 0)
      .map((it) => ({ t: it[0] }));
  }
  return [];
}

/* The project a request belongs to is bound by the server when the request arrives (#469 review, QQ): `context` is
 * {projectId, fileFor(projectId) -> the file that project's document is in now, or null when the request can no longer
 * be answered for it}. Callers never name the project. Without a context (direct module use) the file read first is
 * the only one, and only its revision is checked. */
function bindContext(context, projectFile) {
  if (context && typeof context.fileFor === "function") {
    const projectId = context.projectId == null ? null : String(context.projectId);
    // the revision seen when the request arrived (REST binds it before reading a POST body); null = not bound
    const revision = Number.isSafeInteger(context.revision) && context.revision >= 0 ? context.revision : null;
    return { projectId, revision, fileFor: () => context.fileFor(projectId) };
  }
  return { projectId: null, revision: null, fileFor: () => projectFile };
}

function staleContext(projectId) {
  return fail(
    409,
    "CONTEXT_STALE",
    `上下文已失效：计算期间项目已切换或改动，这次为项目「${projectId || "default"}」算出的结果已丢弃，没有改动任何项目，请重新计算。 / The project context changed while the candidates were being computed (project '${projectId || "default"}' is no longer open at the revision that was read): the result was discarded, no project was changed, please compute again`
  );
}

/* Still the same project, at the same revision, as when the request was read? Checked where the result is handed back:
 * a project switch A->B, or A->B->A (which opens A again at a higher revision), or an edit meanwhile ends the request. */
function assertContextCurrent(ctx, revision) {
  let file = null;
  try { file = ctx.fileFor(); } catch { file = null; }
  if (!file) throw staleContext(ctx.projectId);
  let doc;
  try {
    const text = fs.readFileSync(file, "utf8");
    doc = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);   // a leading byte-order mark is not JSON
  } catch { throw staleContext(ctx.projectId); }
  if (!isPlainObject(doc) || (doc.revision || 0) !== revision) throw staleContext(ctx.projectId);
}

async function findHighlightCandidates(rawArgs, { projectFile, resolveSrc, signals, context } = {}) {
  const args = validateArgs(rawArgs);
  const say = (key, vars) => V.t(args.language, key, vars);

  const ctx = bindContext(context, projectFile);
  let boundFile = null;
  try { boundFile = ctx.fileFor(); } catch { boundFile = null; }
  // bound earlier than this call (a POST whose body arrived after a switch): the project must still be open, at the
  // revision it had when the request came in, before anything is read from it
  if (ctx.revision != null && !boundFile) throw staleContext(ctx.projectId);
  const doc = loadProjectOrThrow(boundFile);
  const revision = doc.revision || 0;
  if (ctx.revision != null && revision !== ctx.revision) throw staleContext(ctx.projectId);
  const skipped = [];
  let sig = null;
  let scope = "sequence";
  let targetSequenceId = null;
  let targetMediaId = null;

  if (args.mediaId) {
    scope = "media";
    targetMediaId = args.mediaId;
    const m = doc.media.find((x) => x && x.id === targetMediaId);
    if (!m) throw fail(404, "MEDIA_NOT_FOUND", `Media '${targetMediaId}' does not exist in project`);
    if (m.kind !== "video" && m.kind !== "audio") {
      throw fail(422, "SIGNALS_MISSING", `Media '${targetMediaId}' is '${m.kind}', not video or audio`);
    }
    if (!(typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0)) {
      throw fail(422, "SIGNALS_MISSING", `Media '${targetMediaId}' has no positive duration`);
    }
    const loudness = await resolveMediaLoudness(m, {
      resolveSrc,
      signals,
      computeSignals: args.computeSignals,
    });
    sig = {
      duration: m.duration,
      sentences: [],
      loudness,
      danmaku: recordingDanmaku(doc, m.id),
    };
  } else {
    scope = "sequence";
    const resolved = resolveSequenceDoc(doc, args.sequenceId);
    targetSequenceId = resolved.sequenceId;
    const seqDoc = resolved.seqDoc;
    const plan = H.timelinePlan(seqDoc, { Captions, Comp });
    if (!(plan.duration > 0)) {
      throw fail(422, "SIGNALS_MISSING", "Timeline has no clips (duration is 0); place media/captions on the timeline or pass mediaId");
    }
    const perMedia = {};
    // as the Transcript tab does (app.js highlightSignals): a source that is gone is left out, not the whole batch;
    // here every one left out is named, by its media id and why (#469 review, QQ)
    for (const id of plan.audibleMediaIds) {
      const m = doc.media.find((x) => x && x.id === id) || null;
      const reason = missingReason(m, resolveSrc);
      if (reason) { skipped.push({ mediaId: String(id), reason }); continue; }
      perMedia[id] = await resolveMediaLoudness(m, {
        resolveSrc,
        signals,
        computeSignals: args.computeSignals,
      });
    }
    sig = H.buildSignals(seqDoc, perMedia, { Captions, Danmaku, Comp, plan });
    if (H.emptyReason(sig) === "no-signals" && skipped.length && skipped.length === plan.audibleMediaIds.length) {
      const err = fail(
        422,
        "NO_ANALYZABLE_MEDIA",
        "无可分析素材 / No media can be analysed: every audio source on the timeline is missing (" +
          skipped.map((x) => `${x.mediaId}: ${x.reason}`).join(", ") + ") and there are no caption sentences"
      );
      err.skipped = skipped;
      throw err;
    }
    if (H.emptyReason(sig) === "no-signals") {
      throw fail(
        422,
        "SIGNALS_MISSING",
        "Signals not generated: timeline has neither caption sentences nor audio loudness signals"
      );
    }
  }

  const opts = args.max != null ? { max: args.max } : H.DEFAULTS;
  const raw = H.candidates(sig, opts);
  const items = raw.map((c) => H.cardView(c, { loudness: sig.loudness, say }));

  assertContextCurrent(ctx, revision);
  return {
    ok: true,
    projectId: ctx.projectId || "default",
    scope,
    sequenceId: targetSequenceId,
    mediaId: targetMediaId,
    revision,
    language: args.language,
    duration: sig.duration,
    count: items.length,
    emptyReason: items.length ? null : H.emptyReason(sig),
    skipped,
    candidates: items,
  };
}

module.exports = {
  H,
  ALLOWED_KEYS,
  validateArgs,
  missingReason,
  findHighlightCandidates,
};
