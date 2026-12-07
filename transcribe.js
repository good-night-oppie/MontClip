/* MontClip transcribe — words with times, from speech, onto the timeline.
   Zero dependencies; loaded by the editor as a plain script (global
   `MontClipTranscribe`) and required by the server and the MCP server, so
   the Transcript tab and `montclip_transcribe` read, find and cut the same
   words with the same `extract` ops.

   Speech is turned into words by the local server (asr-local.js, #70 — Deja,
   2026-11-03): sherpa-onnx with the Paraformer zh model, after the silero VAD,
   punctuation added by the CT-Transformer model when it is installed. Nothing
   runs in the browser and nothing is fetched while transcribing.
   Here: a transcript document per file → clipWords / layout (onto the timeline
   through each clip's in point and speed) → find (a phrase, matched on word
   boundaries, case and punctuation ignored) → cutSpans (the time to cut: the
   words and the pause after them, on whole frames) → cutOps (one extract per
   span, last first, so earlier times stay put). Chinese words are single
   characters; join() reads them without spaces. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MontClipTranscribe = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** The one speech model (desktop/asr-manifest.json): Paraformer-large zh, int8, 232 MB, Mandarin with some English. */
  const MODELS = { "paraformer-zh": { id: "paraformer-zh-2023-09-14-int8", label: "Paraformer zh", mb: 232 } };
  const DEFAULT_MODEL = "paraformer-zh";
  /** The engine listens at 16 kHz, mono. */
  const RATE = 16000;
  const LANGUAGES = { zh: "Chinese (Mandarin)" };
  const MAX_WORDS = 200000;
  const MAX_WORD = 80;
  /** the parts the engine could not read, kept with a transcript (one per 2 s of a 24-hour recording) */
  const MAX_GAPS = 50000;
  /** the parts of a file a transcript listened to, when not the whole of it (the windows of its clips) */
  const MAX_SPANS = 5000;
  /** edit-ops.js MIN_DUR: extract refuses a range this short or shorter. */
  const MIN_CUT = 0.05;

  const r3 = (x) => Math.round(x * 1000) / 1000 || 0;
  const r4 = (x) => Math.round(x * 10000) / 10000 || 0;   // as the editor stores times; never -0
  const num = (x) => typeof x === "number" && Number.isFinite(x);

  /** The model key, defaulted and checked. */
  function model(m) {
    const k = m == null || m === "" ? DEFAULT_MODEL : String(m);
    if (!MODELS[k]) throw new Error(`model must be ${Object.keys(MODELS).join(" or ")}`);
    return k;
  }
  /** The spoken language: the model hears Mandarin (English words mixed in are written too). */
  function language(l) {
    if (l == null || l === "" || l === "auto") return "zh";
    const k = String(l).trim().toLowerCase();
    if (k === "zh" || k === "chinese" || k === "mandarin") return "zh";
    throw new Error(`the speech model hears Mandarin Chinese (with some English mixed in): language must be zh or auto, not ${JSON.stringify(l)}`);
  }

  /** Chinese and Japanese script, and full-width punctuation: written without spaces. */
  const TIGHT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
  /** The space between two words as read: " ", or "" next to Chinese (or Japanese) script or punctuation. */
  const gap = (a, b) => {
    if (!a || !b) return "";
    const acp = Array.from(String(a)), bcp = Array.from(String(b));
    return acp.length && bcp.length && !TIGHT.test(acp[acp.length - 1]) && !TIGHT.test(bcp[0]) ? " " : "";
  };
  /** Words read as text: a space between two words, except next to Chinese (or Japanese) script or punctuation. */
  function join(list) {
    let out = "";
    for (const w of list) {
      const t = String(w == null ? "" : w);
      if (!t) continue;
      out += gap(out, t) + t;
    }
    return out;
  }

  /** A transcript document, checked: {v, src, model, language, duration, created, words:[[text, s, e], …],
   *  gaps:[[start, end, reason], …]}. Throws on anything malformed. Words are kept in time order, inside 0…duration.
   *  gaps are the parts the engine could not read (asr-local.js): no words there, in time order, inside the recording. */
  function validate(doc) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("a transcript must be an object");
    if (!Array.isArray(doc.words)) throw new Error("a transcript needs words: [[text, start, end], …]");
    if (doc.words.length > MAX_WORDS) throw new Error(`a transcript holds at most ${MAX_WORDS} words`);
    const duration = num(doc.duration) && doc.duration > 0 ? doc.duration : null;
    const words = [];
    let prev = 0;
    for (const w of doc.words) {
      if (!Array.isArray(w) || typeof w[0] !== "string" || !num(w[1]) || !num(w[2])) throw new Error("each word must be [text, start, end]");
      const t = Array.from(w[0].trim()).slice(0, MAX_WORD).join("");
      if (!t) continue;
      let s = Math.max(0, w[1], prev), e = Math.max(s, w[2]);
      if (duration != null) { s = Math.min(s, duration); e = Math.min(e, duration); }
      words.push([t, r3(s), r3(e)]);
      prev = s;
    }
    const gaps = [];
    if (doc.gaps != null) {
      if (!Array.isArray(doc.gaps) || doc.gaps.length > MAX_GAPS) throw new Error(`a transcript's gaps: at most ${MAX_GAPS} [start, end, reason]`);
      for (const g of doc.gaps) {
        if (!Array.isArray(g) || !num(g[0]) || !num(g[1]) || g[1] < g[0] || typeof g[2] !== "string") throw new Error("each gap must be [start, end, reason]");
        let s = Math.max(0, g[0]), e = g[1];
        if (duration != null) { s = Math.min(s, duration); e = Math.min(e, duration); }
        if (e > s) gaps.push([r3(s), r3(e), g[2].slice(0, 200)]);
      }
      gaps.sort((x, y) => x[0] - y[0]);
    }
    const lang = doc.language == null ? null : String(doc.language).slice(0, 16);
    const out = {
      v: 1, src: typeof doc.src === "string" ? doc.src.slice(0, 1024) : null,
      model: typeof doc.model === "string" ? doc.model.slice(0, 64) : null,
      language: lang, duration: duration != null ? r3(duration) : null,
      created: typeof doc.created === "string" ? doc.created.slice(0, 40) : new Date().toISOString(),
      words, gaps,
    };
    // spans: only these parts of the file were listened to (a long recording, its clips' windows); none = the whole file
    if (doc.spans != null) {
      if (!Array.isArray(doc.spans) || doc.spans.length > MAX_SPANS) throw new Error(`a transcript's spans: at most ${MAX_SPANS} [start, end]`);
      const list = [];
      for (const sp of doc.spans) {
        if (!Array.isArray(sp) || !num(sp[0]) || !num(sp[1]) || sp[1] < sp[0]) throw new Error("each span must be [start, end]");
        let s = Math.max(0, sp[0]), e = sp[1];
        if (duration != null) { s = Math.min(s, duration); e = Math.min(e, duration); }
        if (e > s) list.push({ from: r3(s), to: r3(e) });
      }
      out.spans = union(list).map((x) => [x.from, x.to]);
    }
    return out;
  }
  /** The parts of `ranges` ([[from, to], …], file seconds) a transcript has not listened to yet, merged, each at
   *  least `min` s long: all of them with no transcript, none when the transcript is of the whole file. */
  function missingSpans(doc, ranges, { min = 0.3 } = {}) {
    const want = union((ranges || []).map((x) => ({ from: Math.max(0, +x[0] || 0), to: +x[1] || 0 })));
    if (doc && !Array.isArray(doc.spans)) return [];
    const have = doc ? doc.spans : [];
    const out = [];
    for (const w of want) {
      let at = w.from;
      for (const [a, b] of have) {
        if (b <= at || a >= w.to) continue;
        if (a > at) out.push([r3(at), r3(a)]);
        at = Math.max(at, b);
      }
      if (w.to > at) out.push([r3(at), r3(w.to)]);
    }
    return out.filter((x) => x[1] - x[0] >= min);
  }
  /** The windows of a file that clips play, padded by `pad` s each side (the VAD wants to hear a word from its start),
   *  inside 0…duration, merged: [[from, to], …] in file seconds. */
  function clipRanges(clips, { pad = 1.5, duration = null } = {}) {
    const list = [];
    for (const c of clips || []) {
      const a = +c.in || 0, b = a + (+c.duration || 0) * clipSpeed(c);
      let from = Math.max(0, a - pad), to = b + pad;
      if (num(duration) && duration > 0) to = Math.min(to, duration);
      if (to > from) list.push({ from, to });
    }
    return union(list).map((x) => [r3(x.from), r3(x.to)]);
  }
  /** What to read to add `ranges` to a transcript that covers some parts already (Rea on #165): the parts still missing,
   *  each read with a whole `pad` either side (the VAD and the engine hear a word cut at the border from its start), and
   *  the core whose words are kept — the missing part, reaching pad/2 back into what was already heard, so the word the
   *  old window cut at its end is replaced by the one heard with context, and never kept twice.
   *  → {read: [[from, to], …], core: [[from, to], …]}, file seconds, inside 0…duration; both empty when nothing is missing. */
  function refillPlan(doc, ranges, { pad = 1.5, duration = null } = {}) {
    const missing = missingSpans(doc, ranges);
    const end = num(duration) && duration > 0 ? duration : Infinity;
    const have = doc && Array.isArray(doc.spans) ? doc.spans : [];
    const touches = (t) => have.some(([a, b]) => Math.abs(t - a) < 1e-6 || Math.abs(t - b) < 1e-6);
    const read = union(missing.map(([a, b]) => ({ from: Math.max(0, a - pad), to: Math.min(end, b + pad) }))).map((x) => [r3(x.from), r3(x.to)]);
    const core = union(missing.map(([a, b]) => ({ from: touches(a) ? Math.max(0, a - pad / 2) : a, to: touches(b) ? Math.min(end, b + pad / 2) : b })))
      .map((x) => [r3(x.from), r3(x.to)]);
    return { read, core };
  }
  /** A transcript cut to `core`: the words and gaps whose middle is inside it; spans = core. */
  function keepIn(doc, core) {
    const inside = (t) => core.some(([a, b]) => t >= a && t <= b);
    return validate({ ...doc, words: doc.words.filter((w) => inside((w[1] + w[2]) / 2)), gaps: (doc.gaps || []).filter((g) => inside((g[0] + g[1]) / 2)), spans: core });
  }
  /** Seconds the ranges add up to. */
  const rangeSeconds = (ranges) => (ranges || []).reduce((n, x) => n + Math.max(0, x[1] - x[0]), 0);
  /** A transcript of some parts of a file (`add`, with spans) laid into one that has others (`old`): what `add`
   *  listened to replaces what `old` had there; the spans are the union. `add` without spans (the whole file)
   *  replaces `old`. Both validated documents of the same file. */
  function mergeDocs(old, add) {
    if (!old || !Array.isArray(add.spans)) return add;
    if (!Array.isArray(old.spans)) old = { ...old, spans: [[0, old.duration != null ? old.duration : Infinity]] };
    const inside = (t) => add.spans.some(([a, b]) => t >= a && t <= b);
    const words = old.words.filter((w) => !inside((w[1] + w[2]) / 2)).concat(add.words).sort((x, y) => x[1] - y[1] || x[2] - y[2]);
    const gaps = old.gaps.filter((g) => !inside((g[0] + g[1]) / 2)).concat(add.gaps).sort((x, y) => x[0] - y[0]);
    const spans = union([...old.spans, ...add.spans].map(([a, b]) => ({ from: a, to: b }))).map((x) => [x.from, x.to]);
    const whole = add.duration != null && spans.length === 1 && spans[0][0] <= 0 && spans[0][1] >= add.duration;
    const doc = { ...add, words, gaps };
    if (whole) delete doc.spans; else doc.spans = spans;
    return validate(doc);
  }
  /** complete, or partial when some parts could not be read (its gaps). */
  const status = (doc) => (doc && Array.isArray(doc.gaps) && doc.gaps.length ? "partial" : "complete");

  /** A clip whose speed follows keyframes: its words can't be placed on the timeline from one speed. */
  const ramped = (c) => !!(c && c.keyframes && Array.isArray(c.keyframes.speed) && c.keyframes.speed.length);
  const clipSpeed = (c) => { const v = +(c && c.props && c.props.speed); return v > 0 ? v : 1; };

  /** The words a clip plays, on the timeline: [{w, s, e, clip, r:[clipStart, clipEnd]}]. A word
   *  counts when its middle is inside the clip's window of the file. Empty for a speed ramp. */
  function clipWords(clip, words) {
    if (!clip || ramped(clip) || !Array.isArray(words)) return [];
    const speed = clipSpeed(clip), a = +clip.in || 0, b = a + (+clip.duration || 0) * speed;
    const start = +clip.start || 0, r = [r4(start), r4(start + (+clip.duration || 0))];
    let lo = 0, hi = words.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (words[m][2] < a) lo = m + 1; else hi = m; }
    const out = [];
    for (let i = lo; i < words.length; i++) {
      const [w, s, e] = words[i];
      const mid = (s + e) / 2;
      if (mid > b) break;
      if (mid < a) continue;
      out.push({ w, s: r4(start + (Math.max(s, a) - a) / speed), e: r4(start + (Math.min(e, b) - a) / speed), clip: clip.id, r });
    }
    return out;
  }
  /** Every clip's words on one timeline, in time order: entries [{clip, words}] → words as clipWords. */
  function layout(entries) {
    const all = [];
    for (const { clip, words } of entries || []) all.push(...clipWords(clip, words));
    return all.sort((x, y) => x.s - y.s || x.e - y.e);
  }

  /** A word reduced for matching: lower case, letters and digits only. */
  const norm = (t) => String(t).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, "");

  /** Where `query` is said: [{i, j}] (first and last word index), left to right, never overlapping.
   *  Case, accents, punctuation and spacing are ignored ("A.I. powered" finds "AI-powered"), and a
   *  match starts and ends on word boundaries ("cat" doesn't find "category"). */
  function find(words, query, { limit = 1000 } = {}) {
    const q = norm(query);
    if (!q) return [];
    let text = "";
    const startAt = new Map(), endAt = new Map();   // char offset → word index
    for (let i = 0; i < words.length; i++) {
      const n = norm(words[i].w != null ? words[i].w : words[i][0]);
      if (!n) continue;
      startAt.set(text.length, i);
      text += n;
      endAt.set(text.length, i);
    }
    const out = [];
    let from = 0;
    while (out.length < limit) {
      const k = text.indexOf(q, from);
      if (k < 0) break;
      if (startAt.has(k) && endAt.has(k + q.length)) {
        out.push({ i: startAt.get(k), j: endAt.get(k + q.length) });
        from = k + q.length;
      } else from = k + 1;
    }
    return out;
  }

  /** Union of {from, to} spans, sorted. */
  function union(list) {
    const out = [];
    for (const s of list.filter((x) => x.to > x.from).sort((x, y) => x.from - y.from)) {
      const last = out[out.length - 1];
      if (last && s.from <= last.to + 1e-6) last.to = Math.max(last.to, s.to);
      else out.push({ from: s.from, to: s.to });
    }
    return out;
  }

  /** The timeline time to cut for word runs [{i, j}] of timeline words (layout): from just before
   *  the first word to just before the word that follows (so the pause after goes too, and the
   *  pause before stays), never into a neighbouring word, inside the clip, on whole frames.
   *  Returns [{from, to}] in time order, merged where they touch. */
  function cutSpans(words, runs, { fps = 30, lead = 0.04, tail = 0.12 } = {}) {
    const frame = 1 / Math.max(1, +fps || 30);
    const same = (x, y) => x && y && x.r[0] === y.r[0] && x.r[1] === y.r[1];
    const spans = [];
    for (const { i, j } of runs) {
      const a = words[i], b = words[j];
      if (!a || !b || j < i) continue;
      const prev = same(words[i - 1], a) ? words[i - 1] : null, next = same(words[j + 1], b) ? words[j + 1] : null;
      const floor = prev ? prev.e : a.r[0], ceil = next ? next.s : b.r[1];
      const from = Math.max(floor, a.s - lead);
      const to = next ? Math.max(b.e, Math.min(ceil, next.s - lead)) : Math.min(ceil, b.e + tail);
      let f = Math.ceil((from - 1e-6) / frame) * frame, t = Math.floor((to + 1e-6) / frame) * frame;
      if (f > a.s + 1e-6) f = Math.max(floor, Math.floor((a.s + 1e-6) / frame) * frame);   // don't leave the word's first frame
      if (f < floor - 1e-6) f = Math.ceil((floor - 1e-6) / frame) * frame;
      if (t < b.e - 1e-6 && Math.ceil((b.e - 1e-6) / frame) * frame <= ceil + 1e-6) t = Math.ceil((b.e - 1e-6) / frame) * frame;
      const span = { from: r4(f), to: r4(t) };
      if (span.to - span.from > Math.max(frame - 1e-4, MIN_CUT)) spans.push(span);
    }
    return union(spans).map((s) => ({ from: r4(s.from), to: r4(s.to) }));
  }

  /** Patch ops that cut the spans out, last first. `tracks` limits the lanes
   *  (default: the targeted tracks), `force` cuts through locked material. */
  function cutOps(spans, { tracks = null, force = false } = {}) {
    return spans.slice().sort((x, y) => y.from - x.from).map((s) => ({
      op: "extract", from: s.from, to: s.to,
      ...(Array.isArray(tracks) && tracks.length ? { tracks: tracks.slice() } : {}),
      ...(force ? { force: true } : {}),
    }));
  }

  /** Words i…j as text. */
  function text(words, i = 0, j = words.length - 1) {
    const out = [];
    for (let k = Math.max(0, i); k <= Math.min(j, words.length - 1); k++) out.push(words[k].w != null ? words[k].w : words[k][0]);
    return join(out);
  }
  /** A word that ends a sentence ("done." "why?"), but not an abbreviation like "A.I." or "U.S.". */
  const sentenceEnd = (t) => /[.!?…。！？]["')\]]?$/.test(t) && !/^(\p{L}\.)+$/u.test(t);
  /** Readable lines: a break after a sentence (once a line is `min` s long), at a pause of `gap` s,
   *  or at `max` s — not at a cut, so an edited passage still reads as one. [{i, j, from, to, text}] */
  function segments(words, { gap = 0.8, min = 2.5, max = 10 } = {}) {
    const out = [];
    let i0 = 0;
    for (let k = 0; k < words.length; k++) {
      const w = words[k], nx = words[k + 1];
      const s = w.s != null ? w.s : w[1], e = w.e != null ? w.e : w[2];
      const s0 = words[i0].s != null ? words[i0].s : words[i0][1];
      const t = w.w != null ? w.w : w[0];
      const ns = nx ? (nx.s != null ? nx.s : nx[1]) : null;
      const brk = !nx || ns - e >= gap || e - s0 >= max || (sentenceEnd(t) && e - s0 >= min);
      if (brk) { out.push({ i: i0, j: k, from: s0, to: e, text: text(words, i0, k) }); i0 = k + 1; }
    }
    return out;
  }
  /** Seconds the spans add up to. */
  const total = (spans) => r4(spans.reduce((n, s) => n + (s.to - s.from), 0));

  return {
    MODELS, DEFAULT_MODEL, RATE, LANGUAGES, MIN_CUT,
    model, language, join, gap, validate, status, ramped, clipWords, layout, norm, find, union,
    missingSpans, clipRanges, rangeSeconds, mergeDocs, refillPlan, keepIn,
    cutSpans, cutOps, text, segments, total,
  };
});
