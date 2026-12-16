/* MontClip NLE interchange export (Issue #402 Sub-stage A) — zero dependencies.
   Serializes an open or named sequence into public standard interchange formats:
     • OpenTimelineIO (.otio JSON)
     • FCPXML 1.10 (.fcpxml XML)
     • CMX 3600 EDL (.edl text)
     • Cut-aligned truncated SubRip (.srt) + bidirectional time-map (.time-map.json)

   Timebase contract (#395 / Deja 7479295594):
     Directly consumes the single 120,000 ticks/s integer/rational timebase from scenes.js
     (require("./scenes") in Node, MontClipScenes in the browser). Never defines a second
     tick table, and never converts integer ticks back to floating-point seconds. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(
      require("./sequences"),
      require("./captions"),
      require("./delivery"),
      require("./scenes")
    );
  } else {
    root.MontClipNleExport = factory(
      root.MontClipSeq,
      root.MontClipCaptions,
      root.MontClipDelivery,
      root.MontClipScenes
    );
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Seq, Captions, Delivery, Scenes) {
  "use strict";

  const FORMATS = Object.freeze(["otio", "fcpxml", "edl", "srt"]);
  const ALL_FORMATS = Object.freeze(["otio", "fcpxml", "edl", "srt", "all"]);
  const EXPECTED_TPS = 120000;
  const TICKS_PER_MS = 120; // 120,000 ticks/s ÷ 1,000 ms/s = 120 ticks/ms exact
  const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  function makeError(code, message, status = 400) {
    const e = new Error(message);
    e.code = code;
    e.status = status;
    return e;
  }

  function gcd(a, b) {
    let x = Math.abs(Math.trunc(a));
    let y = Math.abs(Math.trunc(b));
    while (y !== 0) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x || 1;
  }

  /** Normalize project.json UI decimal NTSC rates (23.976 / 29.97 / 59.94) through Delivery.fpsRational
   *  into exact rationals ("24000/1001", "30000/1001", "60000/1001") while passing integers and
   *  #395 rational forms ("30000/1001", [30000, 1001], {num, den}) straight to scenes.js. */
  function normalizeFpsInput(rawFps) {
    if (rawFps == null || rawFps === "") return 30;
    if (typeof rawFps === "string" || Array.isArray(rawFps) || typeof rawFps === "object") return rawFps;
    if (typeof rawFps === "number" && Number.isFinite(rawFps) && rawFps > 0) {
      if (Number.isInteger(rawFps)) return rawFps;
      if (Delivery && typeof Delivery.fpsRational === "function") {
        const rat = Delivery.fpsRational(rawFps);
        if (typeof rat === "string" && rat.includes("/")) return rat;
      }
    }
    return rawFps;
  }

  /** Bind directly to #395 scenes.js 120,000 ticks/s timebase (opts.timebase allowed only for negative tests). */
  function resolveTimebase(opts) {
    const src = opts && opts.timebase !== undefined ? opts.timebase : Scenes;
    const tps = src && src.TICKS_PER_SECOND;
    const tpfFn = src && src.ticksPerFrame;
    const toTicksFn = src && src.toTicks;
    if (tps !== EXPECTED_TPS || typeof tpfFn !== "function" || typeof toTicksFn !== "function") {
      throw makeError(
        "TIMEBASE_UNAVAILABLE",
        "scenes.js #395 integer tick timebase (120000 ticks/s) is required for NLE interchange export",
        503
      );
    }
    return {
      ticksPerSecond: EXPECTED_TPS,
      ticksPerFrame(fps) {
        const normalized = normalizeFpsInput(fps);
        let n;
        try {
          n = tpfFn.call(src, normalized);
        } catch (e) {
          throw makeError("INVALID_FPS", String((e && e.message) || "Unsupported frame rate"), 400);
        }
        if (!Number.isSafeInteger(n) || n <= 0) {
          throw makeError("INVALID_FPS", "Unsupported or non-integer tick frame rate: " + String(fps), 400);
        }
        return n;
      },
      toTicks(sec) {
        if (typeof sec !== "number" || !Number.isFinite(sec)) {
          throw makeError("INVALID_TIME", "Timeline time must be a finite number", 400);
        }
        const n = toTicksFn.call(src, sec);
        if (!Number.isSafeInteger(n)) {
          throw makeError("INVALID_TIME", "Tick conversion must produce a safe integer", 400);
        }
        return n;
      },
    };
  }

  /* ── Sanitization, escaping & deterministic helpers ── */

  /** Strip unpaired UTF-16 surrogates so every output file is valid UTF-8 / XML / JSON. */
  function cleanSurrogates(str) {
    const s = String(str == null ? "" : str);
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += s[i] + s[i + 1];
          i++;
        }
      } else if (c < 0xdc00 || c > 0xdfff) {
        out += s[i];
      }
    }
    return out;
  }

  /** Strip NUL bytes while keeping printable text and valid newlines for JSON fields. */
  function cleanJsonText(str) {
    return cleanSurrogates(str).replace(/\u0000/g, "");
  }

  /** Single-line plain text for EDL headers/comments: strips \r, \n, U+2028/2029 and all C0/C1 control chars.
   *  When `ellipsis` is true (EDL comment lines), strings exceeding `maxLen` (default 200) end with "...". */
  function sanitizeSingleLine(str, maxLen = 200, ellipsis = false) {
    // eslint-disable-next-line no-control-regex
    const cleaned = cleanSurrogates(str)
      .replace(/[\r\n\u2028\u2029\u0000-\u001f\u007f-\u009f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length <= maxLen) return cleaned;
    if (ellipsis && maxLen > 3) return cleaned.slice(0, maxLen - 3).trimEnd() + "...";
    return cleaned.slice(0, maxLen);
  }

  /** Remove characters illegal in XML 1.0 (C0 controls except TAB/LF/CR, DEL, FFFE/FFFF, unpaired surrogates). */
  function stripIllegalXmlChars(str) {
    // eslint-disable-next-line no-control-regex
    return cleanSurrogates(str).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, "");
  }

  /** Escape XML 1.0 element text (< > & " '). */
  function escapeXml(str) {
    return stripIllegalXmlChars(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  /** Escape XML 1.0 / HTML attribute or text value (also encodes CR/LF/TAB as numeric character refs). */
  function escapeHtml(str) {
    return escapeXml(str)
      .replace(/\t/g, "&#x9;")
      .replace(/\n/g, "&#xA;")
      .replace(/\r/g, "&#xD;");
  }

  const escapeXmlAttr = (str) => escapeHtml(str);

  /** Sanitize SRT cue body: strips control chars, prevents blank-line (\n\n) cue injection, and escapes & < >. */
  function escapeSrtText(str) {
    // eslint-disable-next-line no-control-regex
    const cleaned = cleanSurrogates(str)
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, "");
    const lines = cleaned
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    return lines.join("\n");
  }

  /** Deterministic JSON serializer that also escapes DEL (0x7F) and U+2028/U+2029 line separators. */
  function stringifyDeterministicJson(value) {
    return (
      JSON.stringify(value, null, 2)
        .replace(/\u007f/g, "\\u007f")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029") + "\n"
    );
  }

  /** Deterministic 128-bit hex digest (4x 32-bit FNV-1a lanes) for stable FCPXML asset UIDs without runtime deps. */
  function deterministicUid(seed) {
    const s = String(seed || "");
    const primes = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
    const h = primes.slice();
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      for (let k = 0; k < 4; k++) {
        h[k] ^= code + k * 31;
        h[k] = Math.imul(h[k], 0x01000193) >>> 0;
      }
    }
    const hex = h.map((v) => v.toString(16).padStart(8, "0").toUpperCase()).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  /** Sanitize media reference to a project-relative forward-slash path (never leaks host absolute paths or usernames). */
  function safeRelativeMediaPath(media) {
    const rawSrc = media && typeof media.src === "string" ? media.src.split(/[?#]/)[0] : "";
    let decoded = rawSrc;
    try {
      decoded = decodeURIComponent(rawSrc);
    } catch {
      decoded = rawSrc;
    }
    const slash = decoded.replace(/\\/g, "/");
    for (const prefix of ["/media/", "media/", "/library/", "library/"]) {
      if (slash.startsWith(prefix)) {
        const rootName = prefix.replace(/\//g, "");
        const rest = slash.slice(prefix.length);
        const segs = rest.split("/").filter((seg) => seg && seg !== "." && seg !== ".." && !seg.includes(":"));
        if (segs.length && !segs.some((seg) => /[\u0000-\u001f\u007f]/.test(seg))) {
          return rootName + "/" + segs.map((seg) => sanitizeSingleLine(seg, 120)).filter(Boolean).join("/");
        }
      }
    }
    const rawName = sanitizeSingleLine((media && (media.name || media.id)) || "media", 120);
    const base = rawName.split(/[\\/]/).pop().replace(/[:*?"<>|]+/g, "_") || "media";
    return "media/" + (base === "." || base === ".." ? "media" : base);
  }

  /** Encode relative path segments as a relative URI (for FCPXML media-rep src and OTIO target_url). */
  function safeRelativeMediaUri(media) {
    return safeRelativeMediaPath(media)
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
  }

  /** Validate an explicit caller-supplied filename/base-name; refuses traversal, drive letters, UNC and control chars. */
  function validateRequestedFilename(rawName) {
    if (typeof rawName !== "string" || !rawName || rawName.length > 140) {
      throw makeError("INVALID_EXPORT_FILENAME", "filename must be a non-empty string up to 140 characters", 400);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(rawName)) {
      throw makeError("INVALID_EXPORT_FILENAME", "filename must not contain control characters or newlines", 400);
    }
    if (
      rawName.startsWith("\\\\") ||
      rawName.startsWith("//") ||
      rawName.includes("/") ||
      rawName.includes("\\") ||
      rawName.includes(":") ||
      rawName === "." ||
      rawName === ".."
    ) {
      throw makeError("EXPORT_PATH_OUTSIDE_ROOT", "Export filename must be a pure filename inside exports/", 403);
    }
    if (rawName !== rawName.trim() || /[ .]$/.test(rawName) || /[*?"<>|]/.test(rawName)) {
      throw makeError("INVALID_EXPORT_FILENAME", "filename contains illegal filesystem characters or trailing dot/space", 400);
    }
    if (WIN_RESERVED.test(rawName)) {
      throw makeError("INVALID_EXPORT_FILENAME", "filename uses a reserved Windows device name", 400);
    }
    return rawName;
  }

  /** Build a clean default base name from a project/sequence title when the caller did not specify `filename`. */
  function defaultBaseName(title) {
    const cleaned = sanitizeSingleLine(title || "timeline", 80)
      .replace(/[\\/:*?"<>|]+/g, "_")
      .replace(/^[ .]+|[ .]+$/g, "");
    if (!cleaned || cleaned === "." || cleaned === ".." || WIN_RESERVED.test(cleaned)) return "timeline";
    return cleaned;
  }

  function stripKnownExt(name, format) {
    const map = {
      otio: /\.otio$/i,
      fcpxml: /\.fcpxml$/i,
      edl: /\.edl$/i,
      srt: /\.(?:srt|time-map\.json)$/i,
      all: /\.(?:otio|fcpxml|edl|srt|time-map\.json)$/i,
    };
    const re = map[format];
    const stripped = re ? name.replace(re, "").replace(/[ .]+$/g, "") : name;
    return stripped || "timeline";
  }

  /* ── Rational & SMPTE time formatting from exact integer ticks (120,000 ticks/s) ── */

  /** Exact reduced rational seconds string, e.g. "0s", "3s", "3003/1000s", "1001/30000s". */
  function ticksToRationalString(ticks) {
    if (ticks === 0) return "0s";
    const g = gcd(ticks, EXPECTED_TPS);
    const num = ticks / g;
    const den = EXPECTED_TPS / g;
    return den === 1 ? `${num}s` : `${num}/${den}s`;
  }

  /** Exact integer ticks -> SRT timestamp "HH:MM:SS,mmm" (120 ticks === 1 ms exact). */
  function ticksToSrtStamp(ticks) {
    const clamped = Math.max(0, ticks);
    const totalMs = Math.floor((clamped + Math.floor(TICKS_PER_MS / 2)) / TICKS_PER_MS);
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const ss = totalSec % 60;
    const mm = Math.floor(totalSec / 60) % 60;
    const hh = Math.floor(totalSec / 3600);
    return (
      String(hh).padStart(2, "0") +
      ":" +
      String(mm).padStart(2, "0") +
      ":" +
      String(ss).padStart(2, "0") +
      "," +
      String(ms).padStart(3, "0")
    );
  }

  /** Determine SMPTE nominal rate and drop-frame eligibility from exact ticksPerFrame. */
  function smpteConfig(tpf, dropFrameOpt) {
    // 29.97 fps -> 4004 ticks/frame (30000/1001, drop 2); 59.94 fps -> 2002 ticks/frame (60000/1001, drop 4)
    // 23.976 fps -> 5005 ticks/frame (24000/1001, nominal 24, always NDF)
    const g = gcd(EXPECTED_TPS, tpf);
    const fpsNum = EXPECTED_TPS / g;
    const fpsDen = tpf / g;
    const canDrop = (fpsNum === 30000 && fpsDen === 1001) || (fpsNum === 60000 && fpsDen === 1001);
    const nominal = fpsDen === 1001 ? Math.round(fpsNum / 1000) : Math.max(1, Math.round(fpsNum / fpsDen));
    const dropFrame = canDrop ? (dropFrameOpt === undefined ? false : Boolean(dropFrameOpt)) : false;
    const dropCount = dropFrame ? (nominal === 60 ? 4 : 2) : 0;
    return { fpsNum, fpsDen, nominal, canDrop, dropFrame, dropCount };
  }

  function roundTicksToFrames(ticks, tpf) {
    return Math.max(0, Math.floor((ticks + Math.floor(tpf / 2)) / tpf));
  }

  /** Integer frame index -> CMX 3600 SMPTE 12M timecode ("HH:MM:SS:FF" NDF by default; "HH:MM:SS;FF" when dropFrame:true). */
  function framesToSmpte(rawFrames, smpte) {
    const totalFrames = Math.max(0, Math.trunc(rawFrames));
    const nom = smpte.nominal;
    let displayFrames = totalFrames;
    if (smpte.dropFrame && smpte.dropCount > 0) {
      const drop = smpte.dropCount;
      const framesPer10Min = nom * 600 - 9 * drop;
      const framesPerMin = nom * 60 - drop;
      const d = Math.floor(totalFrames / framesPer10Min);
      const m = totalFrames % framesPer10Min;
      displayFrames = totalFrames + 9 * drop * d + (m >= drop ? drop * Math.floor((m - drop) / framesPerMin) : 0);
    }
    const ff = displayFrames % nom;
    const ss = Math.floor(displayFrames / nom) % 60;
    const mm = Math.floor(displayFrames / (nom * 60)) % 60;
    const hh = Math.floor(displayFrames / (nom * 3600));
    const sep = smpte.dropFrame ? ";" : ":";
    return (
      String(hh).padStart(2, "0") +
      ":" +
      String(mm).padStart(2, "0") +
      ":" +
      String(ss).padStart(2, "0") +
      sep +
      String(ff).padStart(2, "0")
    );
  }

  /** Exact integer ticks -> CMX 3600 SMPTE 12M timecode "HH:MM:SS:FF" (or "HH:MM:SS;FF" when dropFrame:true). */
  function ticksToSmpte(ticks, tpf, smpte) {
    return framesToSmpte(roundTicksToFrames(ticks, tpf), smpte);
  }

  /* ── Sequence & Timeline Planning ── */

  const DEFAULT_TRACKS = [
    { id: "V3", kind: "video" },
    { id: "V2", kind: "video" },
    { id: "V1", kind: "video" },
    { id: "A1", kind: "audio" },
    { id: "A2", kind: "audio" },
    { id: "A3", kind: "audio" },
    { id: "A4", kind: "audio" },
  ];

  function resolveSequenceView(doc, requestedSeqId) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw makeError("INVALID_PROJECT", "project must be an object", 400);
    }
    const actId = Seq && typeof Seq.activeId === "function" ? Seq.activeId(doc) : doc.sequence || "main";
    const targetId = requestedSeqId ? String(requestedSeqId) : actId;
    const entry = Seq && typeof Seq.find === "function" ? Seq.find(doc, targetId) : null;
    if (requestedSeqId && !entry && !(targetId === "main" && !Array.isArray(doc.sequences))) {
      throw makeError("SEQUENCE_NOT_FOUND", "Unknown sequence: " + sanitizeSingleLine(targetId, 60), 404);
    }
    const isOpen = targetId === actId;
    const src = isOpen ? doc : entry || doc;
    return {
      id: targetId,
      name: (entry && entry.name) || doc.name || targetId || "Main",
      projectName: doc.name || "Untitled project",
      revision: Number.isSafeInteger(doc.revision) ? doc.revision : 0,
      width: Math.max(2, Math.round(+(src.width || doc.width || 1920))),
      height: Math.max(2, Math.round(+(src.height || doc.height || 1080))),
      fps: src.fps !== undefined ? src.fps : doc.fps !== undefined ? doc.fps : 30,
      clips: Array.isArray(src.clips) ? src.clips : [],
      tracks: Array.isArray(src.tracks) && src.tracks.length ? src.tracks : DEFAULT_TRACKS,
      markers: Array.isArray(src.markers) ? src.markers : [],
      disabledTracks: new Set(Array.isArray(src.disabledTracks) ? src.disabledTracks : []),
      inPoint: src.inPoint,
      outPoint: src.outPoint,
      inPointTicks: src.inPointTicks,
      outPointTicks: src.outPointTicks,
      media: Array.isArray(doc.media) ? doc.media : [],
    };
  }

  function trackSortRank(trackId, kind) {
    const m = /^([VA])(\d+)$/i.exec(String(trackId || ""));
    if (m) {
      const n = parseInt(m[2], 10);
      return kind === "video" ? n : 1000 + n;
    }
    return kind === "video" ? 500 : 1500;
  }

  function isCaptionClip(c) {
    if (Captions && typeof Captions.isCaption === "function") return Captions.isCaption(c);
    return Boolean(c && c.kind === "text" && c.props && c.props.caption === true);
  }

  function assertValidTickField(val, label, allowZero = true) {
    if (!Number.isSafeInteger(val) || (allowZero ? val < 0 : val <= 0)) {
      throw makeError("INVALID_TICKS", `${label} must be a ${allowZero ? "non-negative" : "positive"} safe integer`, 400);
    }
    return val;
  }

  /** Snap a raw seconds-converted tick count onto an exact frame boundary when within 1 tick of N * tpf
   *  (handles IEEE-754 seconds like 150 * 1001 / 30000 where round(sec * 120000) is exact 600600). */
  function snapNearFrameBoundary(ticks, tpf) {
    const rem = ticks % tpf;
    if (rem === 0) return ticks;
    if (rem === 1) return ticks - 1;
    if (rem === tpf - 1) return ticks + 1;
    return ticks;
  }

  function clipStartEndTicks(c, tpf, tb) {
    if (c.startTicks !== undefined) assertValidTickField(c.startTicks, "startTicks", true);
    if (c.durationTicks !== undefined) assertValidTickField(c.durationTicks, "durationTicks", false);
    if (c.inTicks !== undefined) assertValidTickField(c.inTicks, "inTicks", true);

    const startTicks =
      c.startTicks !== undefined ? c.startTicks : snapNearFrameBoundary(tb.toTicks(+(c.start || 0)), tpf);
    const endTicks =
      c.durationTicks !== undefined
        ? startTicks + c.durationTicks
        : snapNearFrameBoundary(tb.toTicks(+(c.start || 0) + +(c.duration || 0)), tpf);
    const inTicks =
      c.inTicks !== undefined ? c.inTicks : snapNearFrameBoundary(tb.toTicks(+(c.in || 0)), tpf);
    return { startTicks, endTicks, durationTicks: endTicks - startTicks, inTicks };
  }

  /** Parse constant speed as exact rational {num, den} when possible. */
  function speedFraction(rawSpeed) {
    if (rawSpeed == null || rawSpeed === "" || rawSpeed === 1) return { value: 1, exactOne: true };
    const sp = +rawSpeed;
    if (!Number.isFinite(sp) || sp <= 0) throw makeError("INVALID_SPEED", "Clip speed must be a positive number", 400);
    const clamped = Math.min(8, Math.max(0.1, sp));
    return { value: clamped, exactOne: Math.abs(clamped - 1) < 1e-12 };
  }

  /** Build the canonical integer-tick interchange plan for a sequence. */
  function buildPlan(doc, opts = {}) {
    const tb = resolveTimebase(opts);
    const seq = resolveSequenceView(doc, opts.sequenceId);
    const tpf = tb.ticksPerFrame(seq.fps);
    const smpte = smpteConfig(tpf, opts.dropFrame);

    const mediaById = new Map();
    for (const m of seq.media) {
      if (m && typeof m.id === "string") mediaById.set(m.id, m);
    }

    // Collect active clips with exact integer tick positions
    const activeClips = [];
    let rawMaxTicks = 0;
    for (const c of seq.clips) {
      if (!c || typeof c !== "object" || c.disabled === true || seq.disabledTracks.has(c.track)) continue;
      if (c.kind === "comp") {
        throw makeError("UNSUPPORTED_COMPOSITION", "Nested compositions must be flattened before NLE interchange export", 400);
      }
      if (Array.isArray(c.keyframes && c.keyframes.speed) && c.keyframes.speed.length > 0) {
        throw makeError("UNSUPPORTED_SPEED_RAMP", `Clip ${sanitizeSingleLine(c.id, 40)} has a speed ramp; constant speed is required`, 400);
      }
      const timing = clipStartEndTicks(c, tpf, tb);
      if (timing.startTicks < 0 || timing.durationTicks <= 0) continue;
      if (timing.endTicks > rawMaxTicks) rawMaxTicks = timing.endTicks;
      activeClips.push({ clip: c, ...timing });
    }

    // Determine export windows [{fromTicks, toTicks, outStartTicks}]
    const windows = [];
    if (Array.isArray(opts.keepRanges)) {
      if (!opts.keepRanges.length) {
        throw makeError("INVALID_RANGE", "keepRanges must be a non-empty list of {from, to} ranges", 400);
      }
      let outCursor = 0;
      let prevTo = -1;
      for (let i = 0; i < opts.keepRanges.length; i++) {
        const r = opts.keepRanges[i];
        if (!r || typeof r !== "object") throw makeError("INVALID_RANGE", "Each keepRange must be {from, to}", 400);
        const fromTicks = r.fromTicks !== undefined ? assertValidTickField(r.fromTicks, "fromTicks", true) : snapNearFrameBoundary(tb.toTicks(+r.from), tpf);
        const toTicks = r.toTicks !== undefined ? assertValidTickField(r.toTicks, "toTicks", false) : snapNearFrameBoundary(tb.toTicks(+r.to), tpf);
        if (fromTicks < 0 || toTicks <= fromTicks || fromTicks < prevTo) {
          throw makeError("INVALID_RANGE", "keepRanges must be ordered, non-overlapping ranges with 0 <= from < to", 400);
        }
        windows.push({ index: i, fromTicks, toTicks, outStartTicks: outCursor });
        outCursor += toTicks - fromTicks;
        prevTo = toTicks;
      }
    } else if (opts.range === "in-out") {
      const fromTicks =
        seq.inPointTicks !== undefined
          ? assertValidTickField(seq.inPointTicks, "inPointTicks", true)
          : seq.inPoint != null
          ? Math.max(0, snapNearFrameBoundary(tb.toTicks(+seq.inPoint), tpf))
          : 0;
      const toTicks =
        seq.outPointTicks !== undefined
          ? Math.min(rawMaxTicks, assertValidTickField(seq.outPointTicks, "outPointTicks", false))
          : seq.outPoint != null
          ? Math.min(rawMaxTicks, snapNearFrameBoundary(tb.toTicks(+seq.outPoint), tpf))
          : rawMaxTicks;
      if (toTicks <= fromTicks) {
        throw makeError("INVALID_RANGE", "IN-OUT range is empty", 400);
      }
      windows.push({ index: 0, fromTicks, toTicks, outStartTicks: 0 });
    } else if (opts.range === undefined || opts.range === null || opts.range === "entire") {
      windows.push({ index: 0, fromTicks: 0, toTicks: rawMaxTicks, outStartTicks: 0 });
    } else {
      throw makeError("INVALID_RANGE", 'range must be "entire" or "in-out"', 400);
    }

    // Track definitions (ensure all referenced tracks exist, ordered deterministically)
    const trackKindMap = new Map();
    for (const tr of seq.tracks) {
      if (tr && typeof tr.id === "string" && !seq.disabledTracks.has(tr.id)) {
        trackKindMap.set(tr.id, tr.kind === "audio" || /^A/i.test(tr.id) ? "audio" : "video");
      }
    }
    for (const item of activeClips) {
      const tid = String(item.clip.track || (item.clip.kind === "audio" ? "A1" : "V1"));
      if (!trackKindMap.has(tid)) {
        trackKindMap.set(tid, item.clip.kind === "audio" || /^A/i.test(tid) ? "audio" : "video");
      }
    }

    const videoTrackIds = [...trackKindMap.entries()]
      .filter(([, k]) => k === "video")
      .map(([id]) => id)
      .sort((a, b) => trackSortRank(a, "video") - trackSortRank(b, "video") || a.localeCompare(b));
    const audioTrackIds = [...trackKindMap.entries()]
      .filter(([, k]) => k === "audio")
      .map(([id]) => id)
      .sort((a, b) => trackSortRank(a, "audio") - trackSortRank(b, "audio") || a.localeCompare(b));

    // Project clips into output timeline coordinates
    const mediaSegments = [];
    const generatorSegments = [];
    const rawCaptionProjections = [];
    let totalDurationTicks = 0;

    for (const w of windows) {
      for (const item of activeClips) {
        const c = item.clip;
        const interStart = Math.max(item.startTicks, w.fromTicks);
        const interEnd = Math.min(item.endTicks, w.toTicks);
        if (interEnd <= interStart) continue;

        const outStartTicks = w.outStartTicks + (interStart - w.fromTicks);
        const outEndTicks = w.outStartTicks + (interEnd - w.fromTicks);
        const durTicks = outEndTicks - outStartTicks;
        const trackId = String(c.track || (c.kind === "audio" ? "A1" : "V1"));
        const trackKind = trackKindMap.get(trackId) || "video";

        if (isCaptionClip(c)) {
          const text = String((c.props && c.props.text) ?? c.text ?? "");
          if (text.trim()) {
            rawCaptionProjections.push({
              sourceCaptionId: String(c.id || ""),
              track: trackId,
              windowIndex: w.index,
              origStartTicks: item.startTicks,
              origEndTicks: item.endTicks,
              outStartTicks,
              outEndTicks,
              text,
            });
          }
          continue;
        }

        const isMediaKind = c.kind === "video" || c.kind === "audio" || c.kind === "image" || c.kind === "svg";
        if (isMediaKind && c.mediaId) {
          const media = mediaById.get(c.mediaId) || { id: String(c.mediaId), name: String(c.name || c.mediaId), kind: c.kind };
          const sp = speedFraction(c.props && c.props.speed);
          const trimOffsetTicks = interStart - item.startTicks;
          let sourceInTicks = 0;
          let sourceDurationTicks = durTicks;
          if (c.kind === "video" || c.kind === "audio") {
            if (sp.exactOne) {
              sourceInTicks = item.inTicks + trimOffsetTicks;
              sourceDurationTicks = durTicks;
            } else {
              sourceInTicks = item.inTicks + Math.round(trimOffsetTicks * sp.value);
              sourceDurationTicks = Math.max(1, Math.round(durTicks * sp.value));
            }
          }
          const sourceOutTicks = sourceInTicks + sourceDurationTicks;
          const mediaDurationTicks =
            media && media.durationTicks !== undefined
              ? assertValidTickField(media.durationTicks, "media.durationTicks", false)
              : media && typeof media.duration === "number" && media.duration > 0
              ? snapNearFrameBoundary(tb.toTicks(media.duration), tpf)
              : null;

          if (outEndTicks > totalDurationTicks) totalDurationTicks = outEndTicks;
          mediaSegments.push({
            clipId: String(c.id || ""),
            name: cleanJsonText(c.name || media.name || c.id || ""),
            kind: c.kind,
            track: trackId,
            trackKind,
            windowIndex: w.index,
            mediaId: String(c.mediaId),
            mediaName: cleanJsonText(media.name || c.mediaId),
            mediaKind: media.kind || c.kind,
            mediaPath: safeRelativeMediaPath(media),
            mediaUri: safeRelativeMediaUri(media),
            mediaDurationTicks,
            audioChannels: Number.isInteger(media.audioChannels) ? media.audioChannels : 2,
            hasVideo: c.kind !== "audio" && media.kind !== "audio",
            hasAudio: c.kind === "audio" || (c.kind === "video" && media.audioChannels !== 0),
            timelineStartTicks: outStartTicks,
            timelineEndTicks: outEndTicks,
            durationTicks: durTicks,
            sourceInTicks,
            sourceOutTicks,
            sourceDurationTicks,
            speed: sp.value,
            transitionIn: c.transitionIn && typeof c.transitionIn === "object" ? cleanJsonText(c.transitionIn.type || "fade") : null,
            transitionOut: c.transitionOut && typeof c.transitionOut === "object" ? cleanJsonText(c.transitionOut.type || "fade") : null,
          });
        } else if (c.kind === "text" || c.kind === "shape") {
          if (outEndTicks > totalDurationTicks) totalDurationTicks = outEndTicks;
          generatorSegments.push({
            clipId: String(c.id || ""),
            name: cleanJsonText(c.name || (c.props && c.props.text) || c.kind),
            kind: c.kind,
            track: trackId,
            trackKind: "video",
            timelineStartTicks: outStartTicks,
            timelineEndTicks: outEndTicks,
            durationTicks: durTicks,
            text: c.kind === "text" ? cleanJsonText((c.props && c.props.text) || "") : "",
          });
        }
      }
    }

    // Deterministic sort of mediaSegments & generatorSegments
    mediaSegments.sort(
      (a, b) =>
        a.timelineStartTicks - b.timelineStartTicks ||
        trackSortRank(a.track, a.trackKind) - trackSortRank(b.track, b.trackKind) ||
        a.clipId.localeCompare(b.clipId)
    );
    generatorSegments.sort(
      (a, b) =>
        a.timelineStartTicks - b.timelineStartTicks ||
        trackSortRank(a.track, "video") - trackSortRank(b.track, "video") ||
        a.clipId.localeCompare(b.clipId)
    );

    // Build non-overlapping primary editorial cut spans (lowest V track first, then upper V, then A)
    const cutPointsSet = new Set();
    for (const seg of mediaSegments) {
      cutPointsSet.add(seg.timelineStartTicks);
      cutPointsSet.add(seg.timelineEndTicks);
    }
    const sortedCuts = [...cutPointsSet].sort((a, b) => a - b);
    const rankedMedia = mediaSegments.slice().sort(
      (a, b) =>
        (a.trackKind === "video" ? 0 : 1) - (b.trackKind === "video" ? 0 : 1) ||
        trackSortRank(a.track, a.trackKind) - trackSortRank(b.track, b.trackKind) ||
        a.timelineStartTicks - b.timelineStartTicks ||
        a.clipId.localeCompare(b.clipId)
    );

    const primarySegments = [];
    for (let i = 0; i + 1 < sortedCuts.length; i++) {
      const a = sortedCuts[i];
      const b = sortedCuts[i + 1];
      if (b <= a) continue;
      const chosen = rankedMedia.find((s) => s.timelineStartTicks <= a && s.timelineEndTicks >= b);
      if (!chosen) continue;
      const sliceDur = b - a;
      const offsetIntoSeg = a - chosen.timelineStartTicks;
      const srcIn =
        chosen.kind === "video" || chosen.kind === "audio"
          ? chosen.speed === 1
            ? chosen.sourceInTicks + offsetIntoSeg
            : chosen.sourceInTicks + Math.round(offsetIntoSeg * chosen.speed)
          : 0;
      const srcDur =
        chosen.kind === "video" || chosen.kind === "audio"
          ? chosen.speed === 1
            ? sliceDur
            : Math.max(1, Math.round(sliceDur * chosen.speed))
          : sliceDur;
      const srcOut = srcIn + srcDur;

      const prev = primarySegments[primarySegments.length - 1];
      if (
        prev &&
        prev.clipId === chosen.clipId &&
        prev.windowIndex === chosen.windowIndex &&
        prev.timelineEndTicks === a &&
        prev.sourceOutTicks === srcIn
      ) {
        prev.timelineEndTicks = b;
        prev.durationTicks += sliceDur;
        prev.sourceOutTicks = srcOut;
        prev.sourceDurationTicks += srcDur;
      } else {
        primarySegments.push({
          segmentIndex: primarySegments.length,
          clipId: chosen.clipId,
          track: chosen.track,
          kind: chosen.kind,
          windowIndex: chosen.windowIndex,
          mediaId: chosen.mediaId,
          mediaSrc: chosen.mediaPath,
          timelineStartTicks: a,
          timelineEndTicks: b,
          durationTicks: sliceDur,
          sourceInTicks: srcIn,
          sourceOutTicks: srcOut,
          sourceDurationTicks: srcDur,
          speed: chosen.speed,
        });
      }
    }

    // Truncate & align captions against primary editorial cut spans (or windows if timeline has no media clips)
    rawCaptionProjections.sort(
      (a, b) => a.outStartTicks - b.outStartTicks || a.sourceCaptionId.localeCompare(b.sourceCaptionId)
    );
    const truncatedCaptions = [];
    for (const cap of rawCaptionProjections) {
      const srtBody = escapeSrtText(cap.text);
      if (!srtBody) continue;
      const origDur = cap.origEndTicks - cap.origStartTicks;

      if (primarySegments.length > 0) {
        for (const seg of primarySegments) {
          const s = Math.max(cap.outStartTicks, seg.timelineStartTicks);
          const e = Math.min(cap.outEndTicks, seg.timelineEndTicks);
          if (e <= s) continue;
          const dur = e - s;
          const off = s - seg.timelineStartTicks;
          const cSrcIn =
            seg.kind === "video" || seg.kind === "audio"
              ? seg.speed === 1
                ? seg.sourceInTicks + off
                : seg.sourceInTicks + Math.round(off * seg.speed)
              : 0;
          const cSrcDur =
            seg.kind === "video" || seg.kind === "audio"
              ? seg.speed === 1
                ? dur
                : Math.max(1, Math.round(dur * seg.speed))
              : dur;
          const cSrcOut = cSrcIn + cSrcDur;
          truncatedCaptions.push({
            sourceCaptionId: cap.sourceCaptionId,
            track: cap.track,
            segmentIndex: seg.segmentIndex,
            mediaId: seg.mediaId,
            mediaSrc: seg.mediaSrc,
            timelineStartTicks: s,
            timelineEndTicks: e,
            durationTicks: dur,
            sourceInTicks: cSrcIn,
            sourceOutTicks: cSrcOut,
            truncated: dur < origDur,
            rawText: cleanJsonText(cap.text),
            srtText: srtBody,
          });
        }
      } else {
        const dur = cap.outEndTicks - cap.outStartTicks;
        if (dur <= 0) continue;
        if (cap.outEndTicks > totalDurationTicks) totalDurationTicks = cap.outEndTicks;
        truncatedCaptions.push({
          sourceCaptionId: cap.sourceCaptionId,
          track: cap.track,
          segmentIndex: null,
          mediaId: null,
          mediaSrc: null,
          timelineStartTicks: cap.outStartTicks,
          timelineEndTicks: cap.outEndTicks,
          durationTicks: dur,
          sourceInTicks: null,
          sourceOutTicks: null,
          truncated: dur < origDur,
          rawText: cleanJsonText(cap.text),
          srtText: srtBody,
        });
      }
    }

    truncatedCaptions.sort(
      (a, b) =>
        a.timelineStartTicks - b.timelineStartTicks ||
        a.timelineEndTicks - b.timelineEndTicks ||
        a.sourceCaptionId.localeCompare(b.sourceCaptionId)
    );
    truncatedCaptions.forEach((c, idx) => {
      c.index = idx + 1;
    });
    for (const c of truncatedCaptions) {
      if (c.timelineEndTicks > totalDurationTicks) totalDurationTicks = c.timelineEndTicks;
    }

    // Project timeline markers inside windows
    const markers = [];
    for (const w of windows) {
      for (const mk of seq.markers) {
        if (!mk) continue;
        let tTicks;
        if (mk.tTicks !== undefined) {
          tTicks = assertValidTickField(mk.tTicks, "marker.tTicks", true);
        } else if (typeof mk.t === "number" && Number.isFinite(mk.t)) {
          tTicks = snapNearFrameBoundary(tb.toTicks(mk.t), tpf);
        } else {
          continue;
        }
        if (tTicks >= w.fromTicks && tTicks <= w.toTicks) {
          markers.push({
            tTicks: w.outStartTicks + (tTicks - w.fromTicks),
            label: cleanJsonText(mk.label || ""),
            color: cleanJsonText(mk.color || "gold"),
          });
        }
      }
    }
    markers.sort((a, b) => a.tTicks - b.tTicks || a.label.localeCompare(b.label));

    return {
      seq,
      tpf,
      smpte,
      videoTrackIds,
      audioTrackIds,
      mediaSegments,
      generatorSegments,
      primarySegments,
      truncatedCaptions,
      markers,
      totalDurationTicks,
    };
  }

  /* ── 1. OpenTimelineIO (.otio) ── */

  function otioRationalTime(ticks) {
    return {
      OTIO_SCHEMA: "RationalTime.1",
      rate: EXPECTED_TPS,
      value: ticks,
    };
  }

  function otioTimeRange(startTicks, durationTicks) {
    return {
      OTIO_SCHEMA: "TimeRange.1",
      duration: otioRationalTime(durationTicks),
      start_time: otioRationalTime(startTicks),
    };
  }

  function buildOtioObject(plan) {
    const { seq, tpf, smpte, videoTrackIds, audioTrackIds, mediaSegments, generatorSegments, truncatedCaptions, markers } = plan;

    const buildTrackChildren = (trackId, trackKind) => {
      const items = [];
      for (const s of mediaSegments) {
        if (s.track === trackId) items.push({ type: "media", start: s.timelineStartTicks, end: s.timelineEndTicks, data: s });
      }
      if (trackKind === "video") {
        for (const g of generatorSegments) {
          if (g.track === trackId) items.push({ type: "generator", start: g.timelineStartTicks, end: g.timelineEndTicks, data: g });
        }
        for (const cap of truncatedCaptions) {
          if (cap.track === trackId) items.push({ type: "caption", start: cap.timelineStartTicks, end: cap.timelineEndTicks, data: cap });
        }
      }
      items.sort((a, b) => a.start - b.start || a.end - b.end);
      if (!items.length) return null;

      const children = [];
      let cursor = 0;
      for (const it of items) {
        if (it.start < cursor) continue; // overlapping items on identical lane skipped deterministically
        if (it.start > cursor) {
          children.push({
            OTIO_SCHEMA: "Gap.1",
            effects: [],
            enabled: true,
            markers: [],
            metadata: {},
            name: "Gap",
            source_range: otioTimeRange(0, it.start - cursor),
          });
        }
        if (it.type === "media") {
          const s = it.data;
          const avail = s.mediaDurationTicks != null ? otioTimeRange(0, Math.max(s.mediaDurationTicks, s.sourceOutTicks)) : null;
          const clipMeta = {
            clipId: s.clipId,
            mediaId: s.mediaId,
          };
          if (s.speed !== 1) clipMeta.speed = s.speed;
          if (s.transitionIn) clipMeta.transitionIn = s.transitionIn;
          if (s.transitionOut) clipMeta.transitionOut = s.transitionOut;
          children.push({
            OTIO_SCHEMA: "Clip.1",
            active_media_reference_key: "DEFAULT_MEDIA",
            effects: [],
            enabled: true,
            markers: [],
            media_references: {
              DEFAULT_MEDIA: {
                OTIO_SCHEMA: "ExternalReference.1",
                available_image_bounds: null,
                available_range: avail,
                metadata: { mediaId: s.mediaId },
                name: s.mediaName,
                target_url: s.mediaUri,
              },
            },
            metadata: { montclip: clipMeta },
            name: s.name,
            source_range: otioTimeRange(s.sourceInTicks, s.sourceDurationTicks),
          });
        } else {
          const isCap = it.type === "caption";
          const d = it.data;
          children.push({
            OTIO_SCHEMA: "Clip.1",
            active_media_reference_key: "DEFAULT_MEDIA",
            effects: [],
            enabled: true,
            markers: [],
            media_references: {
              DEFAULT_MEDIA: {
                OTIO_SCHEMA: "GeneratorReference.1",
                available_image_bounds: null,
                available_range: otioTimeRange(0, d.durationTicks),
                generator_kind: isCap ? "Caption" : d.kind,
                metadata: {},
                name: isCap ? `Caption ${d.index}` : d.name,
                parameters: isCap ? { text: d.rawText, truncated: d.truncated } : { text: d.text },
              },
            },
            metadata: {},
            name: isCap ? `Caption ${d.index}` : d.name,
            source_range: otioTimeRange(0, d.durationTicks),
          });
        }
        cursor = it.end;
      }

      return {
        OTIO_SCHEMA: "Track.1",
        children,
        effects: [],
        enabled: true,
        kind: trackKind === "audio" ? "Audio" : "Video",
        markers: [],
        metadata: { montclip: { trackId } },
        name: trackId,
        source_range: null,
      };
    };

    const otioTracks = [];
    for (const vid of videoTrackIds) {
      const tr = buildTrackChildren(vid, "video");
      if (tr) otioTracks.push(tr);
    }
    for (const aid of audioTrackIds) {
      const tr = buildTrackChildren(aid, "audio");
      if (tr) otioTracks.push(tr);
    }
    if (!otioTracks.length) {
      otioTracks.push({
        OTIO_SCHEMA: "Track.1",
        children: [],
        effects: [],
        enabled: true,
        kind: "Video",
        markers: [],
        metadata: { montclip: { trackId: "V1" } },
        name: "V1",
        source_range: null,
      });
    }

    const otioMarkers = markers.map((mk) => ({
      OTIO_SCHEMA: "Marker.2",
      color: String(mk.color || "YELLOW").toUpperCase(),
      comment: "",
      marked_range: otioTimeRange(mk.tTicks, 0),
      metadata: {},
      name: mk.label,
    }));

    return {
      OTIO_SCHEMA: "Timeline.1",
      global_start_time: otioRationalTime(0),
      metadata: {
        montclip: {
          fps: { den: smpte.fpsDen, num: smpte.fpsNum },
          height: seq.height,
          revision: seq.revision,
          sequenceId: cleanJsonText(seq.id),
          ticksPerFrame: tpf,
          ticksPerSecond: EXPECTED_TPS,
          width: seq.width,
        },
      },
      name: cleanJsonText(seq.name),
      tracks: {
        OTIO_SCHEMA: "Stack.1",
        children: otioTracks,
        effects: [],
        enabled: true,
        markers: otioMarkers,
        metadata: {},
        name: "tracks",
        source_range: null,
      },
    };
  }

  function toOTIO(doc, opts = {}) {
    const plan = opts._plan || buildPlan(doc, opts);
    return stringifyDeterministicJson(buildOtioObject(plan));
  }

  /* ── 2. FCPXML 1.10 (.fcpxml) ── */

  function toFCPXML(doc, opts = {}) {
    const plan = opts._plan || buildPlan(doc, opts);
    const { seq, tpf, smpte, videoTrackIds, audioTrackIds, mediaSegments, truncatedCaptions, totalDurationTicks } = plan;

    const frameDurationStr = ticksToRationalString(tpf);
    const seqDurationStr = ticksToRationalString(totalDurationTicks);
    const tcFormat = smpte.dropFrame ? "DF" : "NDF";

    // Unique deterministic assets
    const assetByMediaId = new Map();
    let resCounter = 2;
    for (const seg of mediaSegments) {
      let a = assetByMediaId.get(seg.mediaId);
      if (!a) {
        a = {
          resId: "r" + resCounter++,
          mediaId: seg.mediaId,
          name: seg.mediaName,
          uri: seg.mediaUri,
          uid: deterministicUid(seg.mediaId + ":" + seg.mediaPath),
          maxSourceTicks: Math.max(seg.mediaDurationTicks || 0, seg.sourceOutTicks),
          hasVideo: seg.hasVideo,
          hasAudio: seg.hasAudio,
          audioChannels: seg.audioChannels,
        };
        assetByMediaId.set(seg.mediaId, a);
      } else {
        if (seg.sourceOutTicks > a.maxSourceTicks) a.maxSourceTicks = seg.sourceOutTicks;
        if (seg.hasVideo) a.hasVideo = true;
        if (seg.hasAudio) a.hasAudio = true;
      }
    }

    const titleResId = truncatedCaptions.length ? "r" + resCounter++ : null;

    // Primary storyline = lowest video track with media, else V1
    const primaryTrackId =
      videoTrackIds.find((tid) => mediaSegments.some((s) => s.track === tid)) || videoTrackIds[0] || "V1";
    const primaryMedia = mediaSegments
      .filter((s) => s.track === primaryTrackId)
      .sort((a, b) => a.timelineStartTicks - b.timelineStartTicks || a.clipId.localeCompare(b.clipId));

    // Build contiguous spine items covering [0, totalDurationTicks]
    const spineItems = [];
    let cursor = 0;
    for (const seg of primaryMedia) {
      if (seg.timelineStartTicks < cursor) continue;
      if (seg.timelineStartTicks > cursor) {
        spineItems.push({
          kind: "gap",
          offsetTicks: cursor,
          startTicks: 0,
          durationTicks: seg.timelineStartTicks - cursor,
          attached: [],
        });
      }
      spineItems.push({
        kind: "asset-clip",
        offsetTicks: seg.timelineStartTicks,
        startTicks: seg.sourceInTicks,
        durationTicks: seg.durationTicks,
        seg,
        attached: [],
      });
      cursor = seg.timelineEndTicks;
    }
    if (totalDurationTicks > cursor || spineItems.length === 0) {
      spineItems.push({
        kind: "gap",
        offsetTicks: cursor,
        startTicks: 0,
        durationTicks: Math.max(0, totalDurationTicks - cursor),
        attached: [],
      });
    }

    const findSpineHost = (atTicks) => {
      for (let i = 0; i < spineItems.length; i++) {
        const it = spineItems[i];
        const end = it.offsetTicks + it.durationTicks;
        if (atTicks >= it.offsetTicks && (atTicks < end || i === spineItems.length - 1)) return it;
      }
      return spineItems[0];
    };

    // Attach secondary video tracks (lane 1, 2, ...) and audio tracks (lane -1, -2, ...)
    const secVideoTracks = videoTrackIds.filter((tid) => tid !== primaryTrackId);
    for (const seg of mediaSegments) {
      if (seg.track === primaryTrackId) continue;
      const lane =
        seg.trackKind === "video"
          ? secVideoTracks.indexOf(seg.track) + 1
          : -(audioTrackIds.indexOf(seg.track) + 1);
      const host = findSpineHost(seg.timelineStartTicks);
      const anchorOffsetTicks = host.startTicks + (seg.timelineStartTicks - host.offsetTicks);
      host.attached.push({
        kind: "asset-clip",
        lane,
        anchorOffsetTicks,
        seg,
      });
    }

    // Attach truncated captions as <title> elements on top lane
    const captionLane = secVideoTracks.length + 1;
    for (const cap of truncatedCaptions) {
      const host = findSpineHost(cap.timelineStartTicks);
      const anchorOffsetTicks = host.startTicks + (cap.timelineStartTicks - host.offsetTicks);
      host.attached.push({
        kind: "title",
        lane: captionLane,
        anchorOffsetTicks,
        cap,
      });
    }

    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<!DOCTYPE fcpxml>",
      '<fcpxml version="1.10">',
      "  <resources>",
      `    <format id="r1" name="FFVideoFormatRateUndefined" frameDuration="${escapeHtml(frameDurationStr)}" width="${Number(seq.width)}" height="${Number(seq.height)}"/>`,
    ];

    for (const a of assetByMediaId.values()) {
      lines.push(
        `    <asset id="${escapeHtml(a.resId)}" name="${escapeHtml(a.name)}" uid="${escapeHtml(a.uid)}" start="0s" duration="${escapeHtml(ticksToRationalString(a.maxSourceTicks))}" hasVideo="${a.hasVideo ? "1" : "0"}" hasAudio="${a.hasAudio ? "1" : "0"}" format="r1"${a.hasAudio ? ` audioSources="1" audioChannels="${Number(a.audioChannels)}"` : ""}>`,
        `      <media-rep kind="original-media" src="${escapeHtml(a.uri)}"/>`,
        "    </asset>"
      );
    }
    if (titleResId) {
      lines.push(
        `    <effect id="${escapeHtml(titleResId)}" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>`
      );
    }

    lines.push(
      "  </resources>",
      "  <library>",
      `    <event name="${escapeHtml(seq.projectName)}">`,
      `      <project name="${escapeHtml(seq.name)}">`,
      `        <sequence format="r1" duration="${escapeHtml(seqDurationStr)}" tcStart="0s" tcFormat="${escapeHtml(tcFormat)}">`,
      "          <spine>"
    );

    const renderAttached = (att) => {
      if (att.kind === "asset-clip") {
        const s = att.seg;
        const asset = assetByMediaId.get(s.mediaId);
        return `              <asset-clip name="${escapeHtml(s.name)}" lane="${Number(att.lane)}" offset="${escapeHtml(ticksToRationalString(att.anchorOffsetTicks))}" ref="${escapeHtml(asset.resId)}" start="${escapeHtml(ticksToRationalString(s.sourceInTicks))}" duration="${escapeHtml(ticksToRationalString(s.durationTicks))}"${s.trackKind === "audio" ? ' audioRole="dialogue"' : ""}/>`;
      }
      const c = att.cap;
      const styleId = `ts${c.index}`;
      return [
        `              <title name="${escapeHtml("Caption " + c.index)}" lane="${Number(att.lane)}" offset="${escapeHtml(ticksToRationalString(att.anchorOffsetTicks))}" ref="${escapeHtml(titleResId)}" start="0s" duration="${escapeHtml(ticksToRationalString(c.durationTicks))}">`,
        `                <text><text-style ref="${escapeHtml(styleId)}">${escapeHtml(c.rawText)}</text-style></text>`,
        `                <text-style-def id="${escapeHtml(styleId)}"><text-style font="Helvetica" fontSize="42" fontColor="1 1 1 1"/></text-style-def>`,
        "              </title>",
      ].join("\n");
    };

    for (const item of spineItems) {
      if (item.kind === "gap") {
        if (!item.attached.length) {
          lines.push(
            `            <gap name="Gap" offset="${escapeHtml(ticksToRationalString(item.offsetTicks))}" start="0s" duration="${escapeHtml(ticksToRationalString(item.durationTicks))}"/>`
          );
        } else {
          lines.push(
            `            <gap name="Gap" offset="${escapeHtml(ticksToRationalString(item.offsetTicks))}" start="0s" duration="${escapeHtml(ticksToRationalString(item.durationTicks))}">`
          );
          for (const att of item.attached) lines.push(renderAttached(att));
          lines.push("            </gap>");
        }
      } else {
        const s = item.seg;
        const asset = assetByMediaId.get(s.mediaId);
        const head = `            <asset-clip name="${escapeHtml(s.name)}" offset="${escapeHtml(ticksToRationalString(item.offsetTicks))}" ref="${escapeHtml(asset.resId)}" start="${escapeHtml(ticksToRationalString(s.sourceInTicks))}" duration="${escapeHtml(ticksToRationalString(s.durationTicks))}"`;
        if (!item.attached.length) {
          lines.push(head + "/>");
        } else {
          lines.push(head + ">");
          for (const att of item.attached) lines.push(renderAttached(att));
          lines.push("            </asset-clip>");
        }
      }
    }

    lines.push(
      "          </spine>",
      "        </sequence>",
      "      </project>",
      "    </event>",
      "  </library>",
      "</fcpxml>"
    );

    return lines.join("\n") + "\n";
  }

  /* ── 3. CMX 3600 EDL (.edl) ── */

  /** Controlled <=8-char uppercase alphanumeric CMX 3600 reel identifier (defaults to "AX" or R001..). */
  function controlledReelName(mediaId, index, useAx = false) {
    if (useAx) return "AX";
    const cleaned = String(mediaId || "")
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, "");
    if (cleaned.length >= 1 && cleaned.length <= 8 && /^[A-Z]/.test(cleaned)) {
      return cleaned;
    }
    return "R" + String(index + 1).padStart(3, "0");
  }

  function edlTrackField(seg, audioTrackIds) {
    if (seg.trackKind === "video") return "V";
    const aIdx = audioTrackIds.indexOf(seg.track);
    if (aIdx <= 0) return seg.audioChannels >= 2 ? "AA" : "A";
    if (aIdx === 1) return "A2";
    if (aIdx === 2) return "A3";
    if (aIdx === 3) return "A4";
    return "A";
  }

  function toEDL(doc, opts = {}) {
    const plan = opts._plan || buildPlan(doc, opts);
    const { seq, tpf, smpte, audioTrackIds, mediaSegments } = plan;

    const title = sanitizeSingleLine(seq.name || seq.projectName || "MontClip Sequence", 70) || "MontClip Sequence";
    const fcm = smpte.dropFrame ? "DROP FRAME" : "NON-DROP FRAME";

    const reelMap = new Map();
    for (const seg of mediaSegments) {
      if (!reelMap.has(seg.mediaId)) {
        reelMap.set(seg.mediaId, controlledReelName(seg.mediaId, reelMap.size, opts.reelMode === "AX"));
      }
    }

    const ordered = mediaSegments.slice().sort(
      (a, b) =>
        a.timelineStartTicks - b.timelineStartTicks ||
        (a.trackKind === "video" ? 0 : 1) - (b.trackKind === "video" ? 0 : 1) ||
        trackSortRank(a.track, a.trackKind) - trackSortRank(b.track, b.trackKind) ||
        a.clipId.localeCompare(b.clipId)
    );

    const lines = [`TITLE: ${title}`, `FCM: ${fcm}`, ""];

    ordered.forEach((seg, idx) => {
      const evNum = idx + 1;
      const evField = evNum <= 999 ? String(evNum).padStart(3, "0") : String(evNum).padStart(6, "0");
      const reelField = (reelMap.get(seg.mediaId) || "AX").padEnd(8, " ");
      const trackField = edlTrackField(seg, audioTrackIds).padEnd(5, " ");
      // Derive all four CMX 3600 cut timecodes from one frame length (min 1 frame)
      // so (srcOut - srcIn) === (recOut - recIn) even on sub-frame or non-boundary tick cuts.
      const srcInFrames = roundTicksToFrames(seg.sourceInTicks, tpf);
      const recInFrames = roundTicksToFrames(seg.timelineStartTicks, tpf);
      const lenFrames = Math.max(1, roundTicksToFrames(seg.durationTicks, tpf));
      const srcInTc = framesToSmpte(srcInFrames, smpte);
      const srcOutTc = framesToSmpte(srcInFrames + lenFrames, smpte);
      const recInTc = framesToSmpte(recInFrames, smpte);
      const recOutTc = framesToSmpte(recInFrames + lenFrames, smpte);

      lines.push(`${evField}  ${reelField} ${trackField} C        ${srcInTc} ${srcOutTc} ${recInTc} ${recOutTc}`);
      const safeClipName = sanitizeSingleLine(seg.name || seg.mediaName || seg.clipId, 200, true) || seg.clipId;
      const safeMediaFile = sanitizeSingleLine(seg.mediaPath, 200, true);
      lines.push(`* FROM CLIP NAME: ${safeClipName}`);
      lines.push(`* SOURCE FILE: ${safeMediaFile}`);
      lines.push("");
    });

    return lines.join("\n").replace(/\n+$/, "\n");
  }

  /* ── 4. Cut-aligned truncated .srt + bidirectional time-map.json ── */

  function buildTimeMapObject(plan) {
    const { seq, tpf, smpte, primarySegments, mediaSegments, truncatedCaptions, totalDurationTicks } = plan;

    return {
      schema: "montclip.time-map",
      version: 1,
      ticksPerSecond: EXPECTED_TPS,
      fps: {
        den: smpte.fpsDen,
        num: smpte.fpsNum,
        ticksPerFrame: tpf,
      },
      sequenceId: cleanJsonText(seq.id),
      sequenceName: cleanJsonText(seq.name),
      revision: seq.revision,
      durationTicks: totalDurationTicks,
      durationRational: ticksToRationalString(totalDurationTicks),
      primarySegments: primarySegments.map((s) => ({
        segmentIndex: s.segmentIndex,
        clipId: s.clipId,
        track: s.track,
        kind: s.kind,
        mediaId: s.mediaId,
        mediaSrc: s.mediaSrc,
        timelineStartTicks: s.timelineStartTicks,
        timelineEndTicks: s.timelineEndTicks,
        durationTicks: s.durationTicks,
        timelineStart: ticksToRationalString(s.timelineStartTicks),
        timelineEnd: ticksToRationalString(s.timelineEndTicks),
        sourceInTicks: s.sourceInTicks,
        sourceOutTicks: s.sourceOutTicks,
        sourceDurationTicks: s.sourceDurationTicks,
        sourceIn: ticksToRationalString(s.sourceInTicks),
        sourceOut: ticksToRationalString(s.sourceOutTicks),
        speed: s.speed,
      })),
      segments: mediaSegments.map((s) => ({
        clipId: s.clipId,
        track: s.track,
        kind: s.kind,
        mediaId: s.mediaId,
        mediaSrc: s.mediaPath,
        timelineStartTicks: s.timelineStartTicks,
        timelineEndTicks: s.timelineEndTicks,
        durationTicks: s.durationTicks,
        timelineStart: ticksToRationalString(s.timelineStartTicks),
        timelineEnd: ticksToRationalString(s.timelineEndTicks),
        sourceInTicks: s.sourceInTicks,
        sourceOutTicks: s.sourceOutTicks,
        sourceDurationTicks: s.sourceDurationTicks,
        sourceIn: ticksToRationalString(s.sourceInTicks),
        sourceOut: ticksToRationalString(s.sourceOutTicks),
        speed: s.speed,
      })),
      captions: truncatedCaptions.map((c) => ({
        index: c.index,
        sourceCaptionId: c.sourceCaptionId,
        track: c.track,
        segmentIndex: c.segmentIndex,
        mediaId: c.mediaId,
        mediaSrc: c.mediaSrc,
        timelineStartTicks: c.timelineStartTicks,
        timelineEndTicks: c.timelineEndTicks,
        durationTicks: c.durationTicks,
        timelineStart: ticksToRationalString(c.timelineStartTicks),
        timelineEnd: ticksToRationalString(c.timelineEndTicks),
        srtStart: ticksToSrtStamp(c.timelineStartTicks),
        srtEnd: ticksToSrtStamp(c.timelineEndTicks),
        sourceInTicks: c.sourceInTicks,
        sourceOutTicks: c.sourceOutTicks,
        sourceIn: c.sourceInTicks != null ? ticksToRationalString(c.sourceInTicks) : null,
        sourceOut: c.sourceOutTicks != null ? ticksToRationalString(c.sourceOutTicks) : null,
        truncated: c.truncated,
        text: c.rawText,
      })),
    };
  }

  function toTruncatedSRT(doc, opts = {}) {
    const plan = opts._plan || buildPlan(doc, opts);
    const srt = plan.truncatedCaptions
      .map(
        (c) =>
          `${c.index}\n${ticksToSrtStamp(c.timelineStartTicks)} --> ${ticksToSrtStamp(c.timelineEndTicks)}\n${c.srtText}\n`
      )
      .join("\n");
    const timeMap = buildTimeMapObject(plan);
    const timeMapJson = stringifyDeterministicJson(timeMap);
    return { srt, timeMap, timeMapJson };
  }

  /** Bidirectional integer-tick lookup: post-edit timeline ticks -> {mediaId, mediaSrc, clipId, segmentIndex, sourceTicks}. */
  function timelineToSource(timeMap, timelineTicks) {
    if (!timeMap || !Array.isArray(timeMap.primarySegments) || !Number.isSafeInteger(timelineTicks) || timelineTicks < 0) {
      return null;
    }
    for (let i = 0; i < timeMap.primarySegments.length; i++) {
      const seg = timeMap.primarySegments[i];
      const isLast = i === timeMap.primarySegments.length - 1;
      if (
        timelineTicks >= seg.timelineStartTicks &&
        (timelineTicks < seg.timelineEndTicks || (isLast && timelineTicks === seg.timelineEndTicks))
      ) {
        const off = timelineTicks - seg.timelineStartTicks;
        const srcTicks =
          seg.kind === "video" || seg.kind === "audio"
            ? seg.speed === 1
              ? seg.sourceInTicks + off
              : seg.sourceInTicks + Math.round(off * seg.speed)
            : 0;
        return {
          segmentIndex: seg.segmentIndex,
          clipId: seg.clipId,
          track: seg.track,
          mediaId: seg.mediaId,
          mediaSrc: seg.mediaSrc,
          sourceTicks: srcTicks,
        };
      }
    }
    return null;
  }

  /** Bidirectional integer-tick lookup: (mediaId, sourceTicks) -> all matching [{segmentIndex, clipId, timelineTicks}]. */
  function sourceToTimeline(timeMap, mediaId, sourceTicks) {
    if (!timeMap || !Array.isArray(timeMap.primarySegments) || typeof mediaId !== "string" || !Number.isSafeInteger(sourceTicks)) {
      return [];
    }
    const matches = [];
    for (const seg of timeMap.primarySegments) {
      if (seg.mediaId !== mediaId) continue;
      if (sourceTicks >= seg.sourceInTicks && sourceTicks <= seg.sourceOutTicks) {
        const srcOff = sourceTicks - seg.sourceInTicks;
        const tlOff = seg.speed === 1 ? srcOff : Math.round(srcOff / seg.speed);
        const tlTicks = Math.min(seg.timelineEndTicks, seg.timelineStartTicks + tlOff);
        matches.push({
          segmentIndex: seg.segmentIndex,
          clipId: seg.clipId,
          track: seg.track,
          timelineTicks: tlTicks,
        });
      }
    }
    return matches;
  }

  /** Produce [{role, filename, ext, content}] for format: "otio" | "fcpxml" | "edl" | "srt" | "all". */
  function serializeInterchange(doc, opts = {}) {
    const format = String(opts.format || "").toLowerCase();
    if (!ALL_FORMATS.includes(format)) {
      throw makeError("INVALID_EXPORT_FORMAT", 'format must be "otio", "fcpxml", "edl", "srt" or "all"', 400);
    }

    // Validate filename BEFORE timebase/project work so path-traversal negatives always reject immediately with 403/400
    let explicitName = null;
    if (opts.filename !== undefined && opts.filename !== null && opts.filename !== "") {
      explicitName = validateRequestedFilename(opts.filename);
    }

    const plan = buildPlan(doc, opts);
    const base = explicitName ? stripKnownExt(explicitName, format) : defaultBaseName(plan.seq.name || plan.seq.projectName);
    // Re-validate derived base name too
    validateRequestedFilename(base);

    const files = [];
    const internalOpts = { ...opts, _plan: plan };

    if (format === "otio" || format === "all") {
      const fn = format === "otio" && explicitName && /\.otio$/i.test(explicitName) ? explicitName : `${base}.otio`;
      validateRequestedFilename(fn);
      files.push({ role: "otio", ext: ".otio", filename: fn, content: toOTIO(doc, internalOpts) });
    }
    if (format === "fcpxml" || format === "all") {
      const fn = format === "fcpxml" && explicitName && /\.fcpxml$/i.test(explicitName) ? explicitName : `${base}.fcpxml`;
      validateRequestedFilename(fn);
      files.push({ role: "fcpxml", ext: ".fcpxml", filename: fn, content: toFCPXML(doc, internalOpts) });
    }
    if (format === "edl" || format === "all") {
      const fn = format === "edl" && explicitName && /\.edl$/i.test(explicitName) ? explicitName : `${base}.edl`;
      validateRequestedFilename(fn);
      files.push({ role: "edl", ext: ".edl", filename: fn, content: toEDL(doc, internalOpts) });
    }
    if (format === "srt" || format === "all") {
      const srtName = format === "srt" && explicitName && /\.srt$/i.test(explicitName) ? explicitName : `${base}.srt`;
      const mapName = `${base}.time-map.json`;
      validateRequestedFilename(srtName);
      validateRequestedFilename(mapName);
      const { srt, timeMapJson } = toTruncatedSRT(doc, internalOpts);
      files.push({ role: "srt", ext: ".srt", filename: srtName, content: srt });
      files.push({ role: "time-map", ext: ".time-map.json", filename: mapName, content: timeMapJson });
    }

    return {
      format,
      sequenceId: plan.seq.id,
      sequenceName: cleanJsonText(plan.seq.name),
      revision: plan.seq.revision,
      fps: { num: plan.smpte.fpsNum, den: plan.smpte.fpsDen, ticksPerFrame: plan.tpf, ticksPerSecond: EXPECTED_TPS },
      durationTicks: plan.totalDurationTicks,
      durationRational: ticksToRationalString(plan.totalDurationTicks),
      segmentCount: plan.mediaSegments.length,
      primarySegmentCount: plan.primarySegments.length,
      captionCount: plan.truncatedCaptions.length,
      files,
    };
  }

  return {
    FORMATS,
    ALL_FORMATS,
    EXPECTED_TPS,
    TICKS_PER_MS,
    resolveTimebase,
    validateRequestedFilename,
    ticksToRationalString,
    ticksToSrtStamp,
    roundTicksToFrames,
    framesToSmpte,
    ticksToSmpte,
    escapeHtml,
    escapeXml,
    escapeXmlAttr,
    escapeSrtText,
    sanitizeSingleLine,
    safeRelativeMediaPath,
    buildPlan,
    toOTIO,
    toFCPXML,
    toEDL,
    toTruncatedSRT,
    timelineToSource,
    sourceToTimeline,
    serializeInterchange,
  };
});
