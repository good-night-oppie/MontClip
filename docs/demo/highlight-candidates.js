/* MontClip P2 — highlight candidates from local signals (no model, nothing leaves the computer).
 *
 * Input (all in timeline seconds): the timeline's length, its sentences (caption clips), a loudness curve of the
 * timeline's own sound mix ({step, values: dBFS}), and, when there are any, danmaku times. Output:
 * candidate ranges, each with a score and the reasons it was picked; a reason names its signal, the measured value,
 * what it was compared with and the window it was measured over, so every claim on a card can be checked.
 *
 * Ideas taken (look, don't copy — docs/decisions/2026-11-02-p2-highlight-cards.md, clean-room exception):
 * candidates follow whole sentences (FunClip's subtitle-based ranges); a burst of danmaku marks a highlight
 * (Bili Shadow Replay's danmaku-density chart); loudness against the whole timeline. No code was copied.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MontClipHighlightCandidates = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DEFAULTS = Object.freeze({
    pause: 1.2,          // a gap between sentences at least this long starts a new candidate
    minLen: 4,           // shorter groups are dropped
    maxLen: 45,          // longer runs are split at a sentence boundary
    silenceDb: -45,      // quieter than this counts as silence (sound-only candidates)
    silenceMin: 1,       // seconds of silence that separate two sound-only candidates
    loudMinDb: 4,        // louder than the timeline's median by at least this → a loudness reason
    danmakuMinRatio: 1.8, // this many times the average danmaku rate → a danmaku reason
    speechMinRatio: 1.35, // characters per second against the median sentence → a speech reason
    max: 12,             // at most this many cards
  });
  const LOUD_FULL = 24;   // dB above the usual level that gives the full loudness score
  const r1 = (x) => Math.round(x * 10) / 10, r3 = (x) => Math.round(x * 1000) / 1000;
  const median = (xs) => { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const chars = (text) => String(text || "").replace(/[\s\p{P}]/gu, "").length;

  /** Sentence groups (or, without sentences, spans of sound between silences) — the candidate windows. */
  function segments(sig, opts = DEFAULTS) {
    const o = { ...DEFAULTS, ...opts }, out = [];
    const list = (sig.sentences || []).filter((s) => s.end > s.start).slice().sort((a, b) => a.start - b.start);
    if (list.length) {
      let cur = null;
      const close = () => { if (cur && cur.to - cur.from >= o.minLen) out.push(cur); cur = null; };
      for (const s of list) {
        if (cur && (s.start - cur.to >= o.pause || s.end - cur.from > o.maxLen)) close();
        if (!cur) cur = { from: s.start, to: s.end, sentenceIds: [s.id], text: [s.text] };
        else { cur.to = Math.max(cur.to, s.end); cur.sentenceIds.push(s.id); cur.text.push(s.text); }
      }
      close();
      return out.map((g) => ({ from: r3(g.from), to: r3(g.to), sentenceIds: g.sentenceIds, text: g.text.join(" ") }));
    }
    const L = sig.loudness;
    if (!L || !L.values || !L.values.length) return out;
    // spans of sound: runs of bins above the silence level, joined across silences shorter than silenceMin
    const loud = L.values.map((v) => v > o.silenceDb), spans = [];
    let start = -1, quiet = 0;
    for (let i = 0; i <= loud.length; i++) {
      const on = i < loud.length && loud[i];
      if (on) { if (start < 0) start = i; quiet = 0; }
      else if (start >= 0) {
        quiet++;
        if (i === loud.length || quiet * L.step >= o.silenceMin) { spans.push([start * L.step, (i - quiet + 1) * L.step]); start = -1; quiet = 0; }
      }
    }
    for (let [f, t] of spans) {
      t = Math.min(t, sig.duration || t);
      while (t - f > o.maxLen) { out.push({ from: r3(f), to: r3(f + o.maxLen), sentenceIds: [], text: "" }); f += o.maxLen; }
      if (t - f >= o.minLen) out.push({ from: r3(f), to: r3(t), sentenceIds: [], text: "" });
    }
    return out;
  }

  function windowDb(L, from, to) {
    const i0 = Math.max(0, Math.floor(from / L.step)), i1 = Math.min(L.values.length, Math.ceil(to / L.step));
    const xs = L.values.slice(i0, i1);
    if (!xs.length) return null;
    // the mean of power, not of decibels
    const mean = 10 * Math.log10(xs.reduce((s, v) => s + Math.pow(10, v / 10), 0) / xs.length);
    return { mean, peak: Math.max(...xs) };
  }

  /** Candidates, best first. Every reason: {signal, value, baseline, window, …}. */
  function candidates(sig, opts = DEFAULTS) {
    const o = { ...DEFAULTS, ...opts };
    if (!(sig && sig.duration > 0)) return [];
    const segs = segments(sig, o);
    if (!segs.length) return [];
    const L = sig.loudness && sig.loudness.values && sig.loudness.values.length ? sig.loudness : null;
    const heard = L ? L.values.filter((v) => v > o.silenceDb) : [];
    const loudBase = heard.length ? median(heard) : null;
    const dm = Array.isArray(sig.danmaku) ? sig.danmaku.map((d) => (typeof d === "number" ? d : d && d.t)).filter((t) => Number.isFinite(t)) : [];
    const dmRate = dm.length ? dm.length / sig.duration : 0;
    const sentences = sig.sentences || [];
    const rates = sentences.filter((s) => s.end > s.start).map((s) => chars(s.text) / (s.end - s.start)).filter((x) => x > 0);
    const speechBase = rates.length ? median(rates) : null;
    const out = [];
    for (const g of segs) {
      const win = [g.from, g.to], len = g.to - g.from, reasons = [];
      let score = 0;
      if (L && loudBase != null) {
        const w = windowDb(L, g.from, g.to);
        if (w) {
          const above = w.mean - loudBase, peakAbove = w.peak - loudBase;
          if (above >= o.loudMinDb || peakAbove >= o.loudMinDb + 4) {
            reasons.push({ signal: "loudness", value: r1(Math.max(above, 0)), peak: r1(peakAbove), baseline: r1(loudBase), unit: "dB", window: win });
            // up to 24 dB above the usual level counts (VV, #52: at 12 dB, +17 and +23 dB scored the same)
            score += Math.min(1, Math.max(above, peakAbove / 2) / LOUD_FULL) * 0.55;
          }
        }
      }
      if (dmRate > 0) {
        const count = dm.filter((t) => t >= g.from && t < g.to).length, ratio = count / len / dmRate;
        if (ratio >= o.danmakuMinRatio && count >= 3) {
          reasons.push({ signal: "danmaku", value: r1(ratio), count, perMinute: r1(count / len * 60), baseline: r1(dmRate * 60), window: win });
          score += Math.min(1, (ratio - 1) / 4) * 0.45;
        }
      }
      if (speechBase && g.sentenceIds.length) {
        const own = sentences.filter((s) => g.sentenceIds.includes(s.id));
        const spoken = own.reduce((s, x) => s + (x.end - x.start), 0), n = own.reduce((s, x) => s + chars(x.text), 0);
        const rate = spoken > 0 ? n / spoken : 0, ratio = rate / speechBase;
        if (ratio >= o.speechMinRatio) {
          reasons.push({ signal: "speech", value: r1(ratio), perSecond: r1(rate), baseline: r1(speechBase), window: win });
          score += Math.min(1, (ratio - 1) / 1.5) * 0.15;
        }
      }
      // no beat reason (JJ, #52): every point on a card needs a reason the streamer can see
      if (score > 0) out.push({ from: g.from, to: g.to, score: Math.round(score * 1000) / 1000, reasons, sentenceIds: g.sentenceIds, text: g.text });
    }
    out.sort(compare);
    return out.slice(0, o.max).map((c, i) => ({ ...c, rank: i + 1 }));
  }

  /** Best first: score; on a tie the louder mean, then the louder peak (loudness reason); then the earlier one. */
  function compare(a, b) {
    const loud = (c) => (c.reasons || []).find((r) => r.signal === "loudness") || { value: -Infinity, peak: -Infinity };
    const la = loud(a), lb = loud(b);
    return b.score - a.score || lb.value - la.value || lb.peak - la.peak || a.from - b.from;
  }

  /** A time on a card: m:ss, with a tenth when there is one, and h:mm:ss past an hour (VV, #52: 00:09:05 read as
   *  nine minutes). */
  function clock(t) {
    const d = Math.max(0, Math.round(t * 10)), whole = Math.floor(d / 10), tenth = d % 10;
    const h = Math.floor(whole / 3600), m = Math.floor(whole / 60) % 60, sec = whole % 60, two = (n) => String(n).padStart(2, "0");
    return (h ? h + ":" + two(m) : String(m)) + ":" + two(sec) + (tenth ? "." + tenth : "");
  }
  /** A length in seconds, with a tenth when there is one. */
  function seconds(x) { const d = Math.round(Math.max(0, x) * 10) / 10; return Number.isInteger(d) ? String(d) : d.toFixed(1); }

  /** Each file's loudness ({step, values} in its own seconds) on the timeline: for every timeline bin, the power of
   *  the clips sounding there, each at its media time (in + (t − start) × speed), scaled by its volume and gain.
   *  clips: [{mediaId, start, in, duration, speed, volume, gain}]. No sound → −90 dBFS. */
  function mapLoudness(clips, perMedia, { duration, step = 0.5 }) {
    const n = Math.max(0, Math.ceil(duration / step - 1e-9)), power = new Float64Array(n);
    for (const c of clips) {
      const L = perMedia[c.mediaId];
      if (!L || !L.values || !L.values.length) continue;
      const speed = c.speed > 0 ? c.speed : 1, scale = Math.pow(c.volume == null ? 1 : c.volume, 2) * Math.pow(10, (c.gain || 0) / 10);
      if (!(scale > 0)) continue;
      const i0 = Math.max(0, Math.floor(c.start / step)), i1 = Math.min(n, Math.ceil((c.start + c.duration) / step));
      for (let i = i0; i < i1; i++) {
        const t = (i + 0.5) * step;
        if (t < c.start || t >= c.start + c.duration) continue;
        const j = Math.floor(((c.in || 0) + (t - c.start) * speed) / L.step);
        if (j >= 0 && j < L.values.length) power[i] += Math.pow(10, L.values[j] / 10) * scale;
      }
    }
    return { step, values: Array.from(power, (p) => (p > 0 ? Math.max(-90, Math.round(10 * Math.log10(p) * 100) / 100) : -90)) };
  }

  /** Why there are no cards: no-media (nothing on the timeline), no-signals (no sentences and no sound to read),
   *  nothing-stands-out (signals read, nothing above the ordinary). */
  /** The 6-second preview window around the loudest bin inside [from, to) (#387):
   *  [peak - 2s, peak + 4s] shifted inside [from, to), or [from, to) when shorter than 6 s.
   *  Ties keep the earliest bin; returns null when [from, to) has no valid loudness sample. */
  function loudestWindow(L, from, to) {
    if (!L || !(L.step > 0) || !Array.isArray(L.values) || !L.values.length) return null;
    if (!(Number.isFinite(from) && Number.isFinite(to) && to > from)) return null;
    const step = L.step;
    const i0 = Math.max(0, Math.floor((from + 1e-9) / step));
    const i1 = Math.min(L.values.length, Math.ceil((to - 1e-9) / step));
    if (i0 >= i1) return null;
    let best = -Infinity, bestIdx = -1;
    for (let i = i0; i < i1; i++) {
      const v = L.values[i];
      if (Number.isFinite(v) && v > best) { best = v; bestIdx = i; }
    }
    if (bestIdx < 0 || !(best > -90)) return null;
    const peak = r3(Math.max(from, bestIdx * step));
    if (to - from <= 6) return { from: r3(from), to: r3(to), peak, db: best };
    let s = peak - 2, e = peak + 4;
    if (s < from) { s = from; e = from + 6; }
    else if (e > to) { e = to; s = to - 6; }
    return { from: Math.max(from, r3(s)), to: Math.min(to, r3(e)), peak, db: best };
  }

  function emptyReason(sig) {
    if (!(sig && sig.duration > 0)) return "no-media";
    const hasSound = sig.loudness && sig.loudness.values && sig.loudness.values.length;
    if (!(sig.sentences && sig.sentences.length) && !hasSound) return "no-signals";
    return "nothing-stands-out";
  }

  const DEFAULT_TRACK_IDS = Object.freeze(["V3", "V2", "V1", "A1", "A2"]);

  /** Shared timeline signal plan for both browser UI (app.js) and headless server (#461). */
  function timelinePlan(doc, opts = {}) {
    const clips = Array.isArray(doc && doc.clips) ? doc.clips : [];
    const trackIds = new Set();
    if (Array.isArray(opts.trackIds) && opts.trackIds.length) {
      for (const id of opts.trackIds) if (typeof id === "string" && id) trackIds.add(id);
    } else {
      const rawTracks = Array.isArray(doc && doc.tracks) && doc.tracks.length
        ? doc.tracks.filter((d) => d && typeof d.id === "string" && (d.kind === "video" || d.kind === "audio"))
        : null;
      for (const id of (rawTracks ? rawTracks.map((d) => d.id) : DEFAULT_TRACK_IDS)) trackIds.add(id);
      for (const c of clips) if (c && typeof c.track === "string" && c.track) trackIds.add(c.track);
    }
    const disabledRaw = Array.isArray(opts.disabledTracks) ? opts.disabledTracks : (Array.isArray(doc && doc.disabledTracks) ? doc.disabledTracks : []);
    const hiddenRaw = Array.isArray(opts.hiddenTracks) ? opts.hiddenTracks : (Array.isArray(doc && doc.hiddenTracks) ? doc.hiddenTracks : []);
    const disabledSet = new Set(disabledRaw.filter((id) => trackIds.has(id)));
    const hiddenSet = new Set(hiddenRaw.filter((id) => trackIds.has(id)));
    const isTrackEnabled = (id) => !disabledSet.has(id) && !hiddenSet.has(id);
    const clipRenders = (c) => {
      if (!c) return false;
      if (c._comp) return c._on !== false && (c.kind !== "audio" || isTrackEnabled(c.track));
      return Boolean(c.track && trackIds.has(c.track)) && isTrackEnabled(c.track) && c.disabled !== true;
    };
    let duration = 0;
    for (const c of clips) {
      if (!c || !trackIds.has(c.track)) continue;
      const end = c.start + c.duration;
      if (Number.isFinite(end) && end > duration) duration = end;
    }
    const isCaption = opts.Captions && typeof opts.Captions.isCaption === "function"
      ? (c) => opts.Captions.isCaption(c)
      : (c) => Boolean(c && c.kind === "text" && c.props && c.props.caption);
    const sentences = clips
      .filter((c) => isCaption(c) && !c.disabled && !disabledSet.has(c.track))
      .map((c) => ({ id: c.id, start: c.start, end: c.start + c.duration, text: (c.props && c.props.text) || "" }));
    const Comp = opts.Comp;
    const virt = Comp && typeof Comp.flatten === "function" && doc && Array.isArray(doc.comps) && doc.comps.length && clips.some((c) => c && c.kind === "comp")
      ? Comp.flatten(doc, clips, { inComp: opts.inComp || null, renders: clipRenders })
      : [];
    const mediaClips = virt.length ? clips.concat(virt) : clips;
    const audible = mediaClips.filter((c) => clipRenders(c) && (c.kind === "audio" || (c.kind === "video" && ((c.props && c.props.volume) ?? 1) > 0)));
    const audibleMediaIds = [...new Set(audible.map((c) => c.mediaId).filter(Boolean))];
    const renderingMediaClips = mediaClips.filter((c) => (c.kind === "video" || c.kind === "audio") && clipRenders(c));
    return { duration, sentences, audible, audibleMediaIds, renderingMediaClips };
  }

  /** Assemble {duration, sentences, loudness, danmaku} identically in browser UI and headless server (#461). */
  function buildSignals(doc, perMedia, opts = {}) {
    const plan = opts.plan || timelinePlan(doc, opts);
    let loudness = null;
    if (plan.duration > 0 && plan.audible.length && perMedia) {
      const clips = plan.audible.filter((c) => perMedia[c.mediaId]).map((c) => ({
        mediaId: c.mediaId,
        start: c.start,
        in: c.in || 0,
        duration: c.duration,
        speed: (c.props && c.props.speed) || 1,
        volume: (c.props && c.props.volume) ?? 1,
        gain: (c.props && c.props.gain) || 0,
      }));
      if (clips.length) loudness = mapLoudness(clips, perMedia, { duration: plan.duration, step: 0.5 });
    }
    const Danmaku = opts.Danmaku;
    const danmaku = doc && Array.isArray(doc.danmaku) && doc.danmaku.some((e) => e && Array.isArray(e.items))
      ? (Danmaku && typeof Danmaku.toTimeline === "function" ? Danmaku.toTimeline(doc.danmaku, plan.renderingMediaClips) : [])
      : (doc && Array.isArray(doc.danmaku) ? doc.danmaku : []);
    return { duration: plan.duration, sentences: plan.sentences, loudness, danmaku };
  }

  function reasonView(r, say) {
    const v = { db: r.value, peak: r.peak, ratio: r.value, count: r.count };
    const key = r.signal === "loudness" && !(r.value > 0) ? "own.hl-r-loudness-peak" : "own.hl-r-" + r.signal;
    const detail = say(key + "-detail", v), when = clock(r.window[0]) + "–" + clock(r.window[1]);
    return { text: say(key, v), title: detail ? detail + " · " + when : when };
  }

  function cardWhen(c, say) {
    return clock(c.from) + "–" + clock(c.to) + say("own.hl-dur", { s: seconds(c.to - c.from) });
  }

  function cardView(c, { loudness = null, say = null } = {}) {
    return {
      rank: c.rank,
      from: c.from,
      to: c.to,
      duration: r3(c.to - c.from),
      ...(typeof say === "function" ? { when: cardWhen(c, say) } : {}),
      score: c.score,
      reasons: c.reasons.map((r) => ({ ...r, ...(Array.isArray(r.window) ? { window: r.window.slice() } : {}) })),
      ...(typeof say === "function" ? { reasonLabels: c.reasons.map((r) => reasonView(r, say)) } : {}),
      sentenceIds: c.sentenceIds.slice(),
      text: c.text,
      loudestWindow: loudestWindow(loudness, c.from, c.to),
    };
  }

  return {
    DEFAULTS, LOUD_FULL, segments, candidates, compare, clock, seconds, emptyReason,
    windowDb, mapLoudness, loudestWindow, timelinePlan, buildSignals, reasonView, cardWhen, cardView,
  };
});
