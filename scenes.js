/* MontClip scenes — a whole project, every sequence, in one lossless integer-tick document.
   Session-only format: 100% our own, designed from the requirements in #282 / #395 on
   sequences.js. It reads and writes no third-party project format and names none.

   THE TIME CONTRACT (stable; the same one #402 and #399-min build on)

     1 second = 120000 ticks. Every stored time is an integer number of ticks and passes
     Number.isSafeInteger, so saving, exchanging and re-importing a cut never drifts.

       ticks(seconds) = Math.round(seconds * 120000)      // once, never accumulated
       seconds(ticks) = ticks / 120000                    // display/UI only
       ticks -> seconds -> ticks  is the identity for |ticks| <= 2^53 / 3 (≈ 2600 years)

     A frame boundary is an exact number of ticks per frame — an integer, so the same frame
     number lands on the very same tick in every sequence:

       fps             ticks per frame       frames per 1001 s
       24              5000                  120120000 ticks = 1001 s
       25              4800
       30              4000
       48              2500
       50              2400
       60              2000
       120             1000
       24000/1001      5005
       30000/1001      4004                  (30000 frames = 1001 s)
       60000/1001      2002

     Give a fractional frame rate as the rational it is — "30000/1001", [30000,1001] or
     {num:30000,den:1001}; the decimal 29.97 is not that number and has no exact ticks per
     frame (120000/29.97 = 4004.004…), so frameTicks() refuses it instead of rounding.
     Cut points are still stored exactly whatever the frame rate: a cut at 12.5 s is 1500000
     ticks in every sequence.

   THE DOCUMENT

     { schema: "montclip.scenes", version: 1, ticksPerSecond: 120000,
       activeSequenceId, media: [...], sequences: [...], project: {…}, extensions: {…} }

     media      each entry as in the project, with its file length as durationTicks.
     sequences  one per sequence, in order: {id, name, fps, width, height, clips, tracks, markers,
                …} — everything the sequence owns (sequences.js KEYS), its cut points in ticks,
                plus durationTicks, the exact length recomputed on export and on import.
                Clips keep their own fields verbatim apart from start/in/duration; a caption is
                an ordinary clip, so its start and length travel the same way.
     project    every project-level key that is not a sequence's (folders, comps, songs,
                transcript, name, canvas defaults…), unchanged.
     extensions unknown keys of the document itself, kept as they are.

   Unknown fields at sequence, clip, marker and media level are kept in place, so
   export → import → export gives back the same ticks and the same extensions.
   `__proto__`, `constructor` and `prototype` are refused on import (prototype pollution).

   An import that has no `main` sequence gets an empty `main` added first, and
   activeSequenceId is pointed at a sequence that exists. */
(function (root, factory) {
  const node = typeof module === "object" && module.exports;
  const seq = node ? require("./sequences") : root.MontClipSeq;
  const api = factory(seq);
  if (node) module.exports = api;
  else root.MontClipScenes = api;
})(typeof self !== "undefined" ? self : this, function (seq) {
  "use strict";

  const SCHEMA = "montclip.scenes";
  const VERSION = 1;
  const TICKS_PER_SECOND = 120000;
  const MAX_TICKS = Number.MAX_SAFE_INTEGER;
  const DOC_KEYS = ["schema", "version", "ticksPerSecond", "activeSequenceId", "media", "sequences", "project", "extensions"];
  // project state that belongs to the running editor, not to the picture: never carried
  const NOT_CARRIED = ["media", "sequences", "sequence", "revision", "lastBatchId"];
  const DANGEROUS = new Set(["__proto__", "constructor", "prototype"]);
  const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  /* ---------- the time contract ---------- */

  /** A frame rate as an exact rational {num, den}, or null when it is not one. */
  function parseFps(fps) {
    if (typeof fps === "number") {
      if (!Number.isFinite(fps) || fps <= 0) return null;
      if (Number.isInteger(fps)) return { num: fps, den: 1 };
      return null;                       // 29.97 is not 30000/1001: say which you mean
    }
    if (typeof fps === "string") {
      const m = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(fps);
      if (!m) return null;
      const num = Number(m[1]), den = Number(m[2]);
      return num > 0 && den > 0 ? { num, den } : null;
    }
    if (Array.isArray(fps) && fps.length === 2) return parseFps(fps[0] + "/" + fps[1]);
    if (isObj(fps) && Number.isInteger(fps.num) && Number.isInteger(fps.den)) return parseFps(fps.num + "/" + fps.den);
    return null;
  }

  /** Ticks in one frame at this frame rate, exactly — or null when one frame is not a whole
   *  number of ticks (a rate whose denominator does not divide 120000 × den). */
  function ticksPerFrame(fps) {
    const r = parseFps(fps);
    if (!r) return null;
    const scaled = TICKS_PER_SECOND * r.den;
    return scaled % r.num === 0 ? scaled / r.num : null;
  }

  /** Seconds → ticks, rounded once. */
  function toTicks(seconds) {
    const v = Number(seconds);
    if (!Number.isFinite(v)) throw new Error(`toTicks: ${seconds} is not a finite number`);
    const t = Math.round(v * TICKS_PER_SECOND);
    if (!Number.isSafeInteger(t)) throw new Error(`toTicks: ${seconds} s is beyond safe integer ticks`);
    return t;
  }
  /** Ticks → seconds (the editor's own unit). */
  function fromTicks(ticks) {
    requireTicks(ticks, "ticks");
    return ticks / TICKS_PER_SECOND;
  }
  /** Frame number → ticks at an exact frame rate. */
  function frameTicks(frame, fps) {
    const per = ticksPerFrame(fps);
    if (per == null) throw new Error(`frameTicks: ${JSON.stringify(fps)} has no whole number of ticks per frame — give the rational rate ("30000/1001")`);
    const n = Number(frame);
    if (!Number.isSafeInteger(n)) throw new Error(`frameTicks: ${frame} is not a whole frame number`);
    const t = n * per;
    if (!Number.isSafeInteger(t)) throw new Error("frameTicks: beyond safe integer ticks");
    return t;
  }
  /** Ticks → frame number at an exact frame rate; onFrame is false between frame boundaries. */
  function frameOf(ticks, fps) {
    const per = ticksPerFrame(fps);
    if (per == null) throw new Error(`frameOf: ${JSON.stringify(fps)} has no whole number of ticks per frame`);
    requireTicks(ticks, "ticks");
    const frame = Math.floor(ticks / per);
    return { frame, onFrame: ticks === frame * per };
  }

  function requireTicks(v, what) {
    if (!Number.isSafeInteger(v)) throw new Error(`${what} must be a safe integer number of ticks (got ${JSON.stringify(v)})`);
    return v;
  }
  function ticksField(obj, key, path) {
    const v = obj[key];
    requireTicks(v, `${path}.${key}`);
    return v;
  }

  /* ---------- prototype-pollution guard ---------- */

  /** Refuse a document that carries __proto__ / constructor / prototype anywhere. */
  function assertClean(value, path = "$") {
    if (Array.isArray(value)) { value.forEach((v, i) => assertClean(v, `${path}[${i}]`)); return; }
    if (!isObj(value)) return;
    for (const key of Object.keys(value)) {
      if (DANGEROUS.has(key)) throw Object.assign(new Error(`${path}.${key} is not allowed (prototype pollution)`), { code: "PROTOTYPE_KEY" });
      assertClean(value[key], `${path}.${key}`);
    }
  }

  /* ---------- export ---------- */

  const CLIP_TIMES = [["start", "startTicks"], ["in", "inTicks"], ["duration", "durationTicks"]];

  /** A time that cannot be exported: a package this importer would refuse must not be written
   *  (#395 review 2). The editor never makes one; a hand-edited project could. */
  function exportTicks(seconds, path) {
    const t = toTicks(seconds);
    if (t < 0) throw Object.assign(new Error(`exportScenes: ${path} is negative (${seconds} s); a package stores no negative time`), { code: "NEGATIVE_TIME" });
    return t;
  }

  function exportClip(c) {
    const out = {};
    for (const [k, v] of Object.entries(c)) {
      if (k === "start" || k === "in" || k === "duration") continue;
      out[k] = clone(v);
    }
    for (const [sec, ticks] of CLIP_TIMES) if (c[sec] !== undefined) out[ticks] = exportTicks(c[sec], `clip ${c.id || "?"}.${sec}`);
    return out;
  }
  function importClip(c, path) {
    const out = {};
    for (const [k, v] of Object.entries(c)) {
      if (k === "startTicks" || k === "inTicks" || k === "durationTicks") continue;
      out[k] = clone(v);
    }
    let seen = 0;
    for (const [sec, ticks] of CLIP_TIMES) if (c[ticks] !== undefined) {
      requireTicks(c[ticks], `${path}.${ticks}`);
      if (c[ticks] < 0) throw new Error(`${path}.${ticks} must not be negative`);
      out[sec] = fromTicks(c[ticks]);
      seen++;
    }
    if (!seen && (c.start !== undefined || c.duration !== undefined))
      throw new Error(`${path}: times must be ticks (startTicks / inTicks / durationTicks), not seconds`);
    if (c.startTicks !== undefined && c.durationTicks === undefined)
      throw new Error(`${path}: startTicks needs durationTicks — a clip is never imported without a length`);
    if (c.startTicks === undefined && c.durationTicks !== undefined) out.start = 0;   // a length without a position starts at 0
    if (out.kind !== "shape" && out.kind !== "text" && out.kind !== "adjustment" && out.kind !== "solid") {
      if (out.mediaId != null && typeof out.mediaId !== "string") throw new Error(`${path}.mediaId must be a media id`);
    }
    return out;
  }
  function exportMarker(m) {
    const out = clone(m);
    if (m && m.t !== undefined) { delete out.t; out.tTicks = exportTicks(m.t, `marker ${m.label || m.id || "?"}.t`); }
    return out;
  }

  /** Exact length of a sequence, from its ticks (the maximum start + duration). */
  function lengthTicks(clips) {
    let m = 0;
    for (const c of Array.isArray(clips) ? clips : []) {
      if (!c || c.durationTicks === undefined) continue;
      const end = (c.startTicks || 0) + c.durationTicks;
      if (Number.isSafeInteger(end) && end > m) m = end;
    }
    return m;
  }

  /** The project as a montclip.scenes document. Does not change the project. */
  function exportScenes(doc) {
    if (!isObj(doc)) throw new Error("exportScenes: the project must be an object");
    if (!seq) throw new Error("exportScenes: sequences.js is not loaded");
    const act = seq.activeId(doc);
    const entries = seq.entries(doc);
    const sequences = entries.map((entry) => {
      const src = entry.id === act ? doc : entry;
      const out = { id: entry.id, name: entry.name };
      for (const [k, v] of Object.entries(entry)) {
        if (k === "id" || k === "name" || seq.KEYS.includes(k) || k === "duration" || k === "durationTicks") continue;
        out[k] = clone(v);
      }
      for (const k of seq.KEYS) if (src[k] !== undefined) out[k] = clone(src[k]);
      if (Array.isArray(out.clips)) out.clips = out.clips.map((c) => exportClip(c));
      if (Array.isArray(out.markers)) out.markers = out.markers.map((m) => exportMarker(m));
      // the package carries the tick only: a seconds field next to it would be a second truth (review 1)
      if (src.inPoint !== undefined) { out.inPointTicks = exportTicks(src.inPoint, `${entry.id}.inPoint`); delete out.inPoint; }
      if (src.outPoint !== undefined) { out.outPointTicks = exportTicks(src.outPoint, `${entry.id}.outPoint`); delete out.outPoint; }
      out.durationTicks = lengthTicks(out.clips);
      return out;
    });
    const media = (Array.isArray(doc.media) ? doc.media : []).map((m) => {
      const out = clone(m);
      if (m.duration !== undefined) { delete out.duration; out.durationTicks = exportTicks(m.duration, `media ${m.id || "?"}.duration`); }
      return out;
    });
    const project = {};
    for (const [k, v] of Object.entries(doc)) {
      if (NOT_CARRIED.includes(k) || seq.KEYS.includes(k) || DOC_KEYS.includes(k)) continue;
      project[k] = clone(v);
    }
    const out = { schema: SCHEMA, version: VERSION, ticksPerSecond: TICKS_PER_SECOND, activeSequenceId: act, media, sequences };
    out.project = project;
    // the extension bag travels back out exactly as it came in, so a package keeps its shape (review 4)
    if (isObj(doc.extensions) && Object.keys(doc.extensions).length) out.extensions = clone(doc.extensions);
    return out;
  }

  /** A montclip.scenes document as a project. Returns {document, sequences, addedMain};
   *  `document` is a fresh object — nothing in the package is mutated. */
  function importScenes(pkg) {
    if (!isObj(pkg)) throw new Error("importScenes: the document must be an object");
    assertClean(pkg);
    if (pkg.schema !== SCHEMA) throw new Error(`importScenes: schema must be "${SCHEMA}"`);
    if (pkg.version !== VERSION) throw new Error(`importScenes: version ${JSON.stringify(pkg.version)} is not ${VERSION}`);
    if (pkg.ticksPerSecond !== TICKS_PER_SECOND) throw new Error(`importScenes: ticksPerSecond must be ${TICKS_PER_SECOND}`);
    if (!Array.isArray(pkg.sequences) || !pkg.sequences.length) throw new Error("importScenes: sequences must be a non-empty list");
    if (pkg.media !== undefined && !Array.isArray(pkg.media)) throw new Error("importScenes: media must be a list");
    if (pkg.project !== undefined && !isObj(pkg.project)) throw new Error("importScenes: project must be an object");
    if (pkg.extensions !== undefined && !isObj(pkg.extensions)) throw new Error("importScenes: extensions must be an object");

    const media = (pkg.media || []).map((m, i) => {
      if (!isObj(m) || typeof m.id !== "string" || !m.id) throw new Error(`importScenes: media[${i}] needs an id`);
      const out = clone(m);
      if (m.durationTicks !== undefined) {
        delete out.durationTicks;
        out.duration = fromTicks(ticksField(m, "durationTicks", `media[${i}]`));
      }
      return out;
    });
    const mediaIds = new Set();
    media.forEach((m, i) => {
      if (mediaIds.has(m.id)) throw new Error(`importScenes: two media entries have the id ${m.id}`);
      mediaIds.add(m.id);
    });

    const ids = new Set();
    const sequences = pkg.sequences.map((s, i) => {
      const path = `sequences[${i}]`;
      if (!isObj(s) || typeof s.id !== "string" || !s.id) throw new Error(`importScenes: ${path} needs an id`);
      if (ids.has(s.id)) throw new Error(`importScenes: two sequences have the id ${s.id}`);
      ids.add(s.id);
      const out = { id: s.id, name: typeof s.name === "string" && s.name.trim() ? s.name : s.id };
      for (const [k, v] of Object.entries(s)) {
        if (k === "id" || k === "name" || k === "durationTicks" || k === "inPointTicks" || k === "outPointTicks") continue;
        out[k] = clone(v);
      }
      if (Array.isArray(s.clips)) out.clips = s.clips.map((c, j) => importClip(c, `${path}.clips[${j}]`));
      else if (s.clips !== undefined) throw new Error(`importScenes: ${path}.clips must be a list`);
      if (Array.isArray(s.markers)) out.markers = s.markers.map((m, j) => {
        const mp = `${path}.markers[${j}]`;
        if (!isObj(m)) throw new Error(`${mp} must be an object`);
        const mm = clone(m);
        if (m.tTicks === undefined) throw new Error(`${mp} needs tTicks (a marker is never placed by a seconds value)`);
        delete mm.tTicks;
        delete mm.t;                       // a seconds field next to the tick is refused below, never silently used
        if (m.t !== undefined) throw new Error(`${mp}.t must not be set — a marker carries tTicks only`);
        mm.t = fromTicks(requireTicks(m.tTicks, `${mp}.tTicks`));
        return mm;
      });
      if (s.inPointTicks !== undefined) out.inPoint = fromTicks(ticksField(s, "inPointTicks", path));
      if (s.outPointTicks !== undefined) out.outPoint = fromTicks(ticksField(s, "outPointTicks", path));
      // a frame rate may be written as the rational it is ("30000/1001"); the project keeps it as the number it stands for
      if (out.fps !== undefined) {
        if (typeof out.fps === "number") { if (!(out.fps > 0)) throw new Error(`importScenes: ${path}.fps must be positive`); }
        else {
          const r = parseFps(out.fps);
          if (!r) throw new Error(`importScenes: ${path}.fps must be a positive number or a rational like "30000/1001"`);
          out.fps = r.num / r.den;
        }
      }
      if (out.clips === undefined) out.clips = [];
      if (!Array.isArray(out.clips)) throw new Error(`importScenes: ${path}.clips must be a list`);
      for (const c of out.clips) {
        if (c.mediaId != null && !mediaIds.has(c.mediaId)) throw new Error(`importScenes: ${path} uses unknown mediaId ${c.mediaId}`);
      }
      return out;
    });

    let addedMain = false;
    if (!sequences.some((s) => s.id === "main")) {
      sequences.unshift({ id: "main", name: "Main", clips: [] });
      addedMain = true;
    }
    const activeSequenceId = sequences.some((s) => s.id === pkg.activeSequenceId) ? pkg.activeSequenceId : sequences[0].id;

    const document = {};
    // project-level state goes to the top level, as before; the extension bag stays one bag, so
    // exportScenes writes it back under `extensions` and the package keeps its shape (review 4)
    for (const [k, v] of Object.entries(isObj(pkg.project) ? pkg.project : {})) {
      if (NOT_CARRIED.includes(k) || seq.KEYS.includes(k) || DOC_KEYS.includes(k)) continue;
      document[k] = clone(v);
    }
    const bag = { ...(isObj(pkg.extensions) ? clone(pkg.extensions) : {}) };
    // unknown top-level keys of the document are extensions too, never dropped
    for (const [k, v] of Object.entries(pkg)) {
      if (DOC_KEYS.includes(k) || k === "baseRevision" || k === "summary") continue;
      if (DANGEROUS.has(k)) continue;
      bag[k] = clone(v);
    }
    if (Object.keys(bag).length) document.extensions = bag;
    document.media = media;
    document.sequences = sequences;
    document.sequence = activeSequenceId;

    // the open sequence's timeline is the project's top level, as sequences.js wants it
    const open = document.sequences.find((s) => s.id === activeSequenceId);
    for (const k of seq.KEYS) if (open[k] !== undefined) document[k] = open[k];
    for (const k of seq.KEYS) delete open[k];
    delete document.duration;
    seq.normalize(document);

    const summary = seq.entries(document).map((s) => {
      const src = s.id === seq.activeId(document) ? document : s;
      const clips = Array.isArray(src.clips) ? src.clips : [];
      return { id: s.id, name: s.name, clips: clips.length, duration: clips.reduce((m, c) => Math.max(m, (c.start || 0) + (c.duration || 0)), 0) };
    });
    return { document, sequences: summary, addedMain };
  }

  return { SCHEMA, VERSION, TICKS_PER_SECOND, parseFps, ticksPerFrame, toTicks, fromTicks, frameTicks, frameOf,
    assertClean, exportScenes, importScenes, lengthTicks };
});
