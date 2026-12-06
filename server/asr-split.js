/* #388: a long stretch of speech is decoded in pieces cut where it goes quiet, not at a fixed second.
   Spec: Deja's light spec v1 (issue #388, comment 7385125451), PG's decision (7388563627), Deja's limits (7389451735).

   Before, the silero VAD itself cut any stretch of speech longer than its 20 s maximum wherever the 20 s ran out,
   often in the middle of a word, and the two halves were decoded apart. Now the VAD's maximum is only a safety cap
   (asr-local.js VAD.maxSpeechDuration) and a VAD segment longer than SPLIT.target is cut here:

     planPieces   where to cut one segment (sample indices). Each cut is looked for in [target - search, target]
                  seconds after the piece's start, at the middle of the longest quiet run there (the latest of equals).
                  No quiet run in that window: the cut is at `target`, and the two pieces each read `overlap` past it,
                  so a word on the cut is heard whole on at least one side.
     mergePieces  the pieces' words back into one list on the file's clock: a word belongs to the piece its start time
                  falls in, the same word heard on both sides of a forced cut is kept once, and no word ends after
                  the next one starts.

   The numbers (why):
     target   20 s   the longest piece decoded at once is what the engine was measured on (europa RESULT.md: VAD
                     segments of at most 20 s), so a segment of up to 20 s is decoded exactly as before.
     search    8 s   the cut is looked for from 12 s to 20 s: no piece shorter than 12 s (the model keeps its context),
                     and 8 s of Mandarin speech (about 4 to 5 syllables a second) nearly always holds a phrase pause.
     floor   -40 dBFS  quiet in absolute terms: silence.js DEFAULTS.threshold, the editor's own Silence default.
     drop     20 dB  quiet relative to the voice: 20 dB under the segment's speech level (the 95th percentile of its
                     envelope) is a tenth of the amplitude, well under the 10 to 15 dB a 100 ms window moves inside
                     a word, and a pause over a music bed in a livestream still counts. A point is quiet below either.
     minQuiet 0.1 s  of envelope points (10 ms apart, each the RMS of 100 ms: ducking.js rmsEnvelope, WIN), so about
                     0.2 s of low sound. The VAD already cut every pause of 0.5 s; what is left are shorter ones.
     overlap  0.3 s  each side of a forced cut: one Mandarin syllable is about 0.2 to 0.25 s.
   Plain arithmetic over the samples already in memory: no model, no new dependency, nothing downloaded or sent.
   The same samples always give the same pieces. */
"use strict";
const { rmsEnvelope, WIN } = require("../ducking");

const SPLIT = Object.freeze({ target: 20, search: 8, floor: -40, drop: 20, minQuiet: 0.1, overlap: 0.3, hop: 0.01 });

/** Where to cut one stretch of speech. → [{from, to, keepFrom, keepTo, cut}] in sample indices: decode samples
 *  [from, to), keep the words that start in [keepFrom, keepTo); cut says how the piece ends: "quiet", "forced", or
 *  null for the last piece. One piece (the whole stretch) when it is no longer than `target`. */
function planPieces(samples, rate = 16000, opts = {}) {
  const o = { ...SPLIT, ...opts };
  if (!(o.target > 0) || !(o.search > 0) || o.search >= o.target) throw new Error("search must be shorter than target");
  const n = samples.length, T = Math.round(o.target * rate);
  if (n <= T) return [{ from: 0, to: n, keepFrom: 0, keepTo: n, cut: null }];
  const hopN = Math.max(1, Math.round(o.hop * rate)), winN = Math.max(hopN, Math.round(WIN * rate));
  const env = rmsEnvelope([samples], rate, hopN / rate);
  const sorted = Float32Array.from(env).sort();
  const ref = sorted.length ? sorted[Math.floor(0.95 * (sorted.length - 1))] : 0;
  const lim = Math.max(Math.pow(10, o.floor / 20), ref * Math.pow(10, -o.drop / 20));
  // envelope point i is the RMS of the window ending at sample (i + 1) * hopN; it stands for that window's middle
  const mid = (i) => (i + 1) * hopN - winN / 2;
  const S = Math.round(o.search * rate), ov = Math.round(o.overlap * rate), run = Math.max(1, Math.round(o.minQuiet / o.hop));
  const pieces = [];
  let keepFrom = 0, readFrom = 0;
  while (n - keepFrom > T) {
    const lo = keepFrom + T - S, hi = keepFrom + T;
    const i0 = Math.max(0, Math.ceil((lo + winN / 2) / hopN - 1)), i1 = Math.min(env.length - 1, Math.floor((hi + winN / 2) / hopN - 1));
    let best = null, a = -1;
    for (let i = i0; i <= i1 + 1; i++) {
      const quiet = i <= i1 && env[i] <= lim;
      if (quiet && a < 0) a = i;
      if (!quiet && a >= 0) {
        if (i - a >= run && (!best || i - a >= best.len)) best = { a, b: i - 1, len: i - a };   // >=: the latest of equals
        a = -1;
      }
    }
    if (best) {
      const cut = Math.min(hi, Math.max(lo, Math.round((mid(best.a) + mid(best.b)) / 2)));
      pieces.push({ from: readFrom, to: cut, keepFrom, keepTo: cut, cut: "quiet" });
      readFrom = keepFrom = cut;
    } else {
      pieces.push({ from: readFrom, to: Math.min(n, hi + ov), keepFrom, keepTo: hi, cut: "forced" });
      readFrom = hi - ov; keepFrom = hi;
    }
  }
  pieces.push({ from: readFrom, to: n, keepFrom, keepTo: n, cut: null });
  return pieces;
}

const r3 = (x) => Math.round(x * 1000) / 1000 || 0;

/** The pieces' words and gaps as one segment's. parts: [{words, gaps, from, to}] in file seconds, in order; a word
 *  [text, start, end] is the part's when from <= start < to (the first part has no lower bound, the last no upper),
 *  a gap {start, end, reason} is clipped to [from, to]. → {words, gaps}. */
function mergePieces(parts) {
  const words = [], gaps = [];
  parts.forEach((p, k) => {
    const lo = k === 0 ? -Infinity : p.from, hi = k === parts.length - 1 ? Infinity : p.to;
    const own = (p.words || []).filter((w) => w[1] >= lo && w[1] < hi).map((w) => w.slice());
    const prev = words[words.length - 1];
    // the same word heard on both sides of a forced cut, its two start times a little apart: once
    if (prev && own.length && own[0][0] === prev[0] && own[0][1] < prev[2]) own.shift();
    if (prev && own.length && prev[2] > own[0][1]) prev[2] = Math.max(prev[1], own[0][1]);
    words.push(...own);
    for (const g of p.gaps || []) {
      const s = Math.max(g.start, lo), e = Math.min(g.end, hi);
      if (e > s) gaps.push({ ...g, start: r3(s), end: r3(e) });
    }
  });
  return { words, gaps };
}

module.exports = { SPLIT, planPieces, mergePieces };
