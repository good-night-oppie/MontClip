"use strict";

/* Bounded local idempotency ledger and segmented export accounting (#392).
   Single public parameter: idempotencyKey. Stored under the project data folder
   (analysis/idempotency-ledger.json), never inside project.json, and scrubbed so
   stored receipts and HTTP/MCP replies never contain host paths, OS usernames,
   session correlation keys or external billing fields. */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { checkBaseRevision } = require("./patch-transaction");
const { hidePaths } = require("./asr-status");

const MAX_ENTRIES = 200;
const MAX_KEY_LENGTH = 128;
const KEY_RE = /^[\p{L}\p{N}._:-]{1,128}$/u;
const FORBIDDEN_KEYS = new Set([
  "stack", "toolCallId", "cost", "price", "quote", "billed",
  "quota", "balance", "credits", "tokensUsed", "amountUsd", "fee",
]);
const RELATIVE_ROUTE_RE = /(?<![\w:/\\])\/(?:media|library|exports|previews|proxies)\/[^\s"'`,;()<>[\]{}]+/g;

function assertNoForbiddenFields(args) {
  if (args && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args, "toolCallId")) {
    throw Object.assign(
      new Error("toolCallId is not accepted on public endpoints; pass idempotencyKey instead"),
      { code: "UNKNOWN_FIELD", status: 400, fields: ["toolCallId"] }
    );
  }
}

function validateIdempotencyKey(value) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_KEY_LENGTH ||
    Buffer.byteLength(value, "utf8") > MAX_KEY_LENGTH ||
    /^\.+$/.test(value) ||
    !KEY_RE.test(value)
  ) {
    throw Object.assign(
      new Error("idempotencyKey must be 1–128 identifier characters (letters, digits, ., _, :, -)"),
      { code: "INVALID_IDEMPOTENCY_KEY", status: 400 }
    );
  }
  return value;
}

function canonicalValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalValue(item)));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalValue(value[key]);
  }
  return out;
}

function canonicalJSON(value) {
  return JSON.stringify(canonicalValue(value));
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function requireIdempotentBaseRevision(args) {
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    !Object.hasOwn(args, "baseRevision") ||
    args.baseRevision === undefined ||
    args.baseRevision === null
  ) {
    throw Object.assign(
      new Error("baseRevision is required when idempotencyKey is provided"),
      { code: "BASE_REVISION_REQUIRED", status: 400 }
    );
  }
}

function stripApprovalCarriers(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripApprovalCarriers);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "approval" || k === "approvalTicket") continue;
    out[k] = stripApprovalCarriers(v);
  }
  return out;
}

function patchRequestDigest(args, { required = false } = {}) {
  assertNoForbiddenFields(args);
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw Object.assign(new Error("patch body must be a JSON object"), { code: "INVALID_PATCH", status: 400 });
  }
  const hasKey = Object.hasOwn(args, "idempotencyKey") && args.idempotencyKey !== undefined;
  if (hasKey) {
    validateIdempotencyKey(args.idempotencyKey);
    requireIdempotentBaseRevision(args);
  }
  const baseRevision = checkBaseRevision(args, required || hasKey);
  const hasBaseRevision = Object.hasOwn(args, "baseRevision");
  if (!Array.isArray(args.ops) || !args.ops.length) {
    throw Object.assign(new Error("ops must be a non-empty array"), { code: "INVALID_PATCH", status: 409 });
  }
  if (args.turnId != null && (typeof args.turnId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(args.turnId))) {
    throw Object.assign(new Error("turnId must be 1–128 letters, digits, _, ., : or -"), { code: "INVALID_PATCH", status: 400 });
  }
  const normalized = {
    hasBaseRevision,
    baseRevision: hasBaseRevision ? baseRevision : null,
    sequenceId: Object.hasOwn(args, "sequenceId") ? args.sequenceId : null,
    ...(args.batchId != null ? { batchId: args.batchId } : {}),
    ...(args.turnId != null ? { turnId: args.turnId } : {}),
    ...(args.confirmed !== undefined ? { confirmed: args.confirmed } : {}),
    force: args.force === true,
    ops: stripApprovalCarriers(args.ops),
  };
  return { digest: sha256Hex(canonicalJSON(normalized)), hasBaseRevision, baseRevision };
}

function exportRequestDigest(opts = {}) {
  assertNoForbiddenFields(opts);
  const normalized = {
    range: opts.range ?? null,
    preview: opts.preview === true,
    profile: opts.profile ?? null,
    preset: opts.preset ?? null,
    delivery: opts.delivery ?? null,
    outputs: opts.outputs ?? null,
    segments: Array.isArray(opts.segments)
      ? opts.segments.map((s) => ({ start: +s.start, end: +s.end, ...(s.label ? { label: String(s.label) } : {}) }))
      : null,
    concat: opts.concat === true,
  };
  return { digest: sha256Hex(canonicalJSON(normalized)) };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scrubText(raw, { dataDir } = {}) {
  let text = String(raw ?? "");
  const protectedRoutes = [];
  text = text.replace(RELATIVE_ROUTE_RE, (route) => {
    protectedRoutes.push(route);
    return `\uE000${protectedRoutes.length - 1}\uE001`;
  });

  const roots = [dataDir, os.homedir(), os.tmpdir()].filter((p) => typeof p === "string" && p.length > 1);
  for (const root of roots) {
    const clean = root.replace(/[\\/]+$/, "");
    if (!clean) continue;
    const parts = clean.split(/[\\/]+/).filter(Boolean).map(escapeRegExp);
    if (!parts.length) continue;
    const prefix = /^[A-Za-z]:/.test(clean) ? "" : "[\\\\/]";
    const re = new RegExp(prefix + parts.join("[\\\\/]+") + "(?=[\\\\/]|$|['\"\\s,;:)])", "gi");
    text = text.replace(re, "…");
  }

  text = hidePaths(text);

  let username = "";
  try { username = os.userInfo().username || ""; } catch {}
  if (username && username.length >= 3 && !/^(?:root|app|api|web|dev|ok)$/i.test(username)) {
    const uRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(username)}(?![A-Za-z0-9_-])`, "g");
    text = text.replace(uRe, "…");
  }

  text = text.replace(/\b((?:ticket|token)["']?\s*[:=]\s*["']?)[^&\s"',;#<>]+/gi, "$1…");
  return text.replace(/\uE000(\d+)\uE001/g, (_, idx) => protectedRoutes[+idx]);
}

function sanitizeReceipt(value, options = {}) {
  const seen = new WeakSet();
  const visit = (v, key) => {
    if (v === null || v === undefined) return v;
    if (typeof v === "string") {
      if (/^data:image\//i.test(v)) return v;
      if (key === "idempotencyKey" || key === "id" || key === "jobId" || key === "projectId" || key === "sequenceId" || key === "code" || key === "digest" || key === "targetDigest" || key === "actionKind" || key === "turnId" || key === "sha256" || key === "scopeKey" || key === "surface") {
        return v;
      }
      return scrubText(v, options);
    }
    if (typeof v !== "object") return v;
    if (seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v)) return v.map((item) => visit(item, key));
    const out = {};
    for (const [k, child] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = visit(child, k);
    }
    return out;
  };
  return visit(value, "");
}

function scopeKeyOf({ projectId, sequenceId, surface, idempotencyKey }) {
  return sha256Hex(canonicalJSON([
    String(projectId || "default"),
    String(sequenceId || "default"),
    String(surface || "default"),
    String(idempotencyKey),
  ]));
}

function atomicWriteJSON(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = JSON.stringify(data, null, 2) + "\n";
  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, serialized, { flag: "wx" });
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      if (!["EPERM", "EACCES", "EBUSY"].includes(err.code) || attempt === 4) throw err;
    }
  }
}

function createIdempotencyLedger({ dataDir, file } = {}) {
  const rootDir = dataDir ? path.resolve(dataDir) : process.cwd();
  const ledgerFile = file || path.join(rootDir, "analysis", "idempotency-ledger.json");

  function readAll() {
    try {
      const raw = fs.readFileSync(ledgerFile, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch (err) {
      if (err.code === "ENOENT") return [];
      return [];
    }
  }

  function upsert(entry) {
    const clean = sanitizeReceipt(entry, { dataDir: rootDir });
    const entries = readAll().filter((e) => e && e.scopeKey !== clean.scopeKey);
    entries.push(clean);
    const bounded = entries.length > MAX_ENTRIES ? entries.slice(entries.length - MAX_ENTRIES) : entries;
    atomicWriteJSON(ledgerFile, { version: 1, entries: bounded });
    return clean;
  }

  function get(scope) {
    const target = scopeKeyOf(scope);
    return readAll().find((e) => e && e.scopeKey === target) || null;
  }

  function savePatch({ projectId, sequenceId, surface, idempotencyKey, digest, hasBaseRevision, committedRevision, receipt }) {
    const scopeKey = scopeKeyOf({ projectId, sequenceId, surface, idempotencyKey });
    return upsert({
      scopeKey,
      projectId: String(projectId || "default"),
      sequenceId: String(sequenceId || "default"),
      surface: String(surface),
      idempotencyKey,
      digest,
      hasBaseRevision: Boolean(hasBaseRevision),
      kind: "patch",
      status: "done",
      committedRevision,
      updatedAt: Date.now(),
      receipt,
    });
  }

  function saveExport({ projectId, sequenceId, surface = "export", idempotencyKey, digest, status, jobId, revision = null, segments = [], concatArtifact = null, receipt = null }) {
    const scopeKey = scopeKeyOf({ projectId, sequenceId, surface, idempotencyKey });
    return upsert({
      scopeKey,
      projectId: String(projectId || "default"),
      sequenceId: String(sequenceId || "default"),
      surface: String(surface),
      idempotencyKey,
      digest,
      kind: "export",
      status,
      jobId: jobId || null,
      revision: Number.isFinite(revision) ? revision : null,
      updatedAt: Date.now(),
      segments,
      ...(concatArtifact ? { concatArtifact } : {}),
      receipt,
    });
  }

  function resolveArtifactPath(exportsDir, previewsDir, src) {
    if (typeof src !== "string" || !src) return null;
    const clean = src.split("?")[0];
    const isPreview = clean.startsWith("/previews/");
    if (!isPreview && !clean.startsWith("/exports/")) return null;
    let name = "";
    try { name = decodeURIComponent(clean.replace(/^\/(?:exports|previews)\//, "")); } catch { return null; }
    if (!name || name !== path.basename(name) || name === "." || name === "..") return null;
    return { dir: isPreview ? previewsDir : exportsDir, name, fullPath: path.join(isPreview ? previewsDir : exportsDir, name) };
  }

  function inspectSegmentArtifact(exportsDir, previewsDir, { index = 0, start = null, end = null, src, outputs = null, elapsedMs = 0 }) {
    const defaultPrefix = typeof src === "string" && src.startsWith("/previews/") ? "/previews/" : "/exports/";
    const rawSrcs = [];
    if (Array.isArray(outputs) && outputs.length > 0) {
      for (const item of outputs) {
        if (!item || typeof item !== "object" || item.ok === false) return null;
        const itemSrc = typeof item.src === "string" && item.src
          ? item.src
          : (typeof item.file === "string" && item.file ? defaultPrefix + encodeURIComponent(path.basename(item.file)) : null);
        if (!itemSrc) return null;
        rawSrcs.push(itemSrc);
      }
      if (typeof src === "string" && src && !rawSrcs.includes(src)) rawSrcs.unshift(src);
    } else {
      if (typeof src !== "string" || !src) return null;
      rawSrcs.push(src);
    }
    const seenRoutes = new Set();
    const verifiedOutputs = [];
    for (const candidate of rawSrcs) {
      const loc = resolveArtifactPath(exportsDir, previewsDir, candidate);
      if (!loc || !fs.existsSync(loc.fullPath)) return null;
      const stat = fs.statSync(loc.fullPath);
      if (!stat.isFile() || stat.size <= 0) return null;
      const canonicalSrc = (candidate.split("?")[0].startsWith("/previews/") ? "/previews/" : "/exports/") + encodeURIComponent(loc.name);
      if (seenRoutes.has(canonicalSrc)) continue;
      seenRoutes.add(canonicalSrc);
      verifiedOutputs.push({
        src: canonicalSrc,
        file: loc.name,
        size: stat.size,
        sha256: sha256File(loc.fullPath),
      });
    }
    if (!verifiedOutputs.length) return null;
    const primary = verifiedOutputs[0];
    return {
      index,
      ...(Number.isFinite(start) ? { start } : {}),
      ...(Number.isFinite(end) ? { end } : {}),
      src: primary.src,
      file: primary.file,
      status: "done",
      elapsedMs: Math.max(0, Math.round(elapsedMs)),
      size: primary.size,
      sha256: primary.sha256,
      outputs: verifiedOutputs,
    };
  }

  function verifySingleOutput(exportsDir, previewsDir, item) {
    if (!item || typeof item.src !== "string" || typeof item.sha256 !== "string") return false;
    const loc = resolveArtifactPath(exportsDir, previewsDir, item.src);
    if (!loc || loc.name !== item.file) return false;
    try {
      const stat = fs.statSync(loc.fullPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size !== item.size) return false;
      return sha256File(loc.fullPath) === item.sha256;
    } catch {
      return false;
    }
  }

  function verifySegmentFile(exportsDir, previewsDir, seg) {
    if (!seg || seg.status !== "done") return false;
    if (!verifySingleOutput(exportsDir, previewsDir, seg)) return false;
    if (Array.isArray(seg.outputs)) {
      if (!seg.outputs.length) return false;
      for (const out of seg.outputs) {
        if (!verifySingleOutput(exportsDir, previewsDir, out)) return false;
      }
    }
    return true;
  }

  function verifyArtifactExists(exportsDir, previewsDir, src) {
    const loc = resolveArtifactPath(exportsDir, previewsDir, src);
    if (!loc) return false;
    try {
      const st = fs.statSync(loc.fullPath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  return {
    file: ledgerFile,
    get,
    savePatch,
    saveExport,
    inspectSegmentArtifact,
    verifySegmentFile,
    verifyArtifactExists,
  };
}

module.exports = {
  MAX_ENTRIES,
  MAX_KEY_LENGTH,
  checkBaseRevision,
  assertNoForbiddenFields,
  validateIdempotencyKey,
  requireIdempotentBaseRevision,
  canonicalJSON,
  sha256Hex,
  patchRequestDigest,
  exportRequestDigest,
  sanitizeReceipt,
  scopeKeyOf,
  createIdempotencyLedger,
};
