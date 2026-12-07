/* #388: a long stretch of speech is decoded in pieces cut where it goes quiet, not at a fixed second.
   Spec: Deja's light spec v1 (issue #388, comment 7385125451), PG's decision (7388563627), Deja's limits (7389451735).

   Before, the silero VAD itself cut any stretch of speech longer than its 20 s maximum wherever the 20 s ran out,
   whatever was being said there, and the two halves were decoded apart. Now the VAD's maximum is only a safety cap
   (asr-local.js VAD.maxSpeechDuration) and a VAD segment longer than SPLIT.target is cut here:

     planPieces   where to cut one segment (sample indices). Each cut is looked for in [target - search, target]
                  seconds after the piece's start, at the middle of the longest quiet run there (the latest of equals).
                  No quiet run in that window: the cut is at `target`, and the two pieces each read `overlap` past it,
                  so a word on the cut is heard whole on at least one side. A stretch is not cut at all when what is
                  left is at most `target + overlap`, so no piece is a sliver (a 20.001 s segment is one decode).
     mergePieces  the pieces' words back into one list on the file's clock, at each seam losing nothing and saying
                  nothing twice (see mergePieces).

   The numbers (why):
     target   20 s   the longest piece kept at once is what the engine was measured on (europa RESULT.md: VAD
                     segments of at most 20 s), so a segment of up to 20 s is decoded exactly as before. A piece is
                     decoded with up to `overlap` more on each side of a forced cut, so at most 20.6 s (3 % past the
                     measured length): that is the price of hearing a word on a forced cut whole on one side.
     search    8 s   the cut is looked for from 12 s to 20 s: no piece shorter than 12 s (the model keeps its context),
                     and 8 s of Mandarin speech (about 4 to 5 syllables a second) nearly always holds a phrase pause.
     floor   -40 dBFS  quiet in absolute terms: silence.js DEFAULTS.threshold, the editor's own Silence default.
     drop     20 dB  quiet relative to the voice: 20 dB under the segment's speech level (the 95th percentile of its
                     envelope) is a tenth of the amplitude, well under the 10 to 15 dB a 100 ms window moves inside
                     a word. A point is quiet below either. Over a music bed the bed itself must be 20 dB under the
                     voice (about -30 dBFS for a voice at -10 dBFS); a louder bed gives no quiet and a forced cut.
     minQuiet 0.1 s  of envelope points that are quiet. Each point is the RMS of the 100 ms window before it
                     (ducking.js rmsEnvelope, WIN), 10 ms apart, and a window is only quiet when it lies wholly in
                     the pause: so a pause has to last about 0.2 s (0.1 s of points + the 100 ms window) to be a
                     place to cut; 0.12 to 0.18 s pauses are not. The VAD already cut every pause of 0.5 s.
     overlap  0.3 s  each side of a forced cut: one Mandarin syllable is about 0.2 to 0.25 s. Also the shortest
                     last piece, so the longest decode stays 20.6 s.
     seam    0.15 s  after a forced cut, how far before the cut the later piece's words are still looked at (the
                     earlier piece heard the rest whole). It does not decide whether two words are one.
     eps     0.03 s  the largest gap between two words with the same text (or one inside the other) that still
                     makes them one: 3 steps of the 10 ms feature frame shift (frame_shift: 10 in the Paraformer
                     model's config.yaml). Not verified: with LFR (lfr_m 7, lfr_n 6) an encoder frame is about 60 ms,
                     so the real step of the word times is 10 ms or 60 ms, and which one is not known. If it is
                     60 ms, this eps is too small: one word on a forced cut, its two copies 60 ms apart, is not
                     merged and reads twice. eps has to be set again on S3's real output (Rea on PR #405).
                     TODO(#388 S3): calibrate on the real transcripts once the authorized replays, JJ's checked text
                     and a machine with the engine and model are available.
   Plain arithmetic over the samples already in memory: no model, no new dependency, nothing downloaded or sent.
   The same samples always give the same pieces. */
"use strict";
const { rmsEnvelope, WIN } = require("../ducking");

const SPLIT = Object.freeze({ target: 20, search: 8, floor: -40, drop: 20, minQuiet: 0.1, overlap: 0.3, hop: 0.01, seam: 0.15, eps: 0.03 });

/** Where to cut one stretch of speech. → [{from, to, keepFrom, keepTo, cut}] in sample indices: decode samples
 *  [from, to), keep the words that start in [keepFrom, keepTo); cut says how the piece ends: "quiet", "forced", or
 *  null for the last piece. One piece (the whole stretch) when it is no longer than `target`. */
function planPieces(samples, rate = 16000, opts = {}) {
  const o = { ...SPLIT, ...opts };
  if (!(o.target > 0) || !(o.search > 0) || o.search >= o.target) throw new Error("search must be shorter than target");
  const n = samples.length, T = Math.round(o.target * rate), ov = Math.round(o.overlap * rate);
  if (n <= T + ov) return [{ from: 0, to: n, keepFrom: 0, keepTo: n, cut: null }];
  const hopN = Math.max(1, Math.round(o.hop * rate)), winN = Math.max(hopN, Math.round(WIN * rate));
  const env = rmsEnvelope([samples], rate, hopN / rate);
  const sorted = Float32Array.from(env).sort();
  const ref = sorted.length ? sorted[Math.floor(0.95 * (sorted.length - 1))] : 0;
  const lim = Math.max(Math.pow(10, o.floor / 20), ref * Math.pow(10, -o.drop / 20));
  // envelope point i is the RMS of the window ending at sample (i + 1) * hopN; it stands for that window's middle
  const mid = (i) => (i + 1) * hopN - winN / 2;
  const S = Math.round(o.search * rate), run = Math.max(1, Math.round(o.minQuiet / o.hop));
  const pieces = [];
  let keepFrom = 0, readFrom = 0;
  while (n - keepFrom > T + ov) {   // what is left after a cut is never shorter than the overlap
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

/** Seam counts summed over a transcription (#388): `emptySeams()` is all zeros; `addSeams(total, one)` adds a segment's
 *  `seams` (a segment decoded whole has none, and adds nothing). → total. */
const SEAM_FIELDS = ["cuts", "repeats", "words", "chars", "merges"];
const zeros = () => Object.fromEntries(SEAM_FIELDS.map((f) => [f, 0]));
const emptySeams = () => ({ quiet: zeros(), forced: zeros() });
function addSeams(total, one) {
  if (one) for (const k of ["quiet", "forced"]) for (const f of SEAM_FIELDS) total[k][f] += (one[k] && one[k][f]) || 0;
  return total;
}

/** The pieces' words and gaps as one segment's. parts: [{words, gaps, from, to, overlap}] in file seconds, in order:
 *  [from, to) is what the piece keeps, `overlap` how far before `from` it was read (0, or missing, after a cut in a
 *  quiet; SPLIT.overlap after a forced cut). A word is [text, start, end]. At each seam (#388; QQ and Rea on PR #405):
 *    nothing lost   after a cut in a quiet the later piece heard nothing before the cut, so every word it gives is
 *                   its own (one starting before the cut is put on the cut); after a forced cut it also gives the
 *                   words starting up to `seam` s before the cut. The earlier piece keeps the words starting before
 *                   the cut. A word the later piece heard starting more than `seam` s before a forced cut is not
 *                   checked against anything: the earlier piece's word for that sound is the one kept.
 *    nothing twice  only after a forced cut (where 0.3 s of sound was decoded by both pieces) are the later piece's
 *                   first words checked against the earlier piece's last word. They are one sound when their times
 *                   overlap (whatever the text), or when they do not overlap but the gap between them is at most
 *                   `eps` s and the text is the same or one contains the other. After a cut in a quiet nothing was
 *                   decoded twice, so no word there is merged with another, even with the same text or overlapping
 *                   times. The two become one word that spans both: from the earlier start to the later end (a word
 *                   is never moved later; Rea on PR #405: keeping only the longer one moved 「真的」 0.32 s later),
 *                   with the text `wins` picks (below: the one containing the other's text, else the one with more
 *                   characters, else the longer, else the earlier). The later
 *                   piece's next words are still checked against the earlier word as it was heard, not against the
 *                   merged one, which reaches further. Everything else is kept: two words that do not overlap
 *                   are never merged for starting close together, and two different words that only touch
 *                   (「我」 19.85-20.0, 「们」 20.0-20.15) are two words. A later word starting no later
 *                   than the earlier one, and not the same sound, lies in what the earlier piece heard whole, and
 *                   is dropped.
 *  Then no word ends after the next one starts, the word right after a merge included (Cindy on PR #405). A gap
 *  {start, end, reason} is clipped to its piece's kept range.
 *  Counted, never acted on: `seams` says, for the cuts made in a quiet and the forced cuts apart, how many cuts there
 *  were, at how many of them the word before the cut and the word after it have the same text (`repeats`: after a
 *  cut in a quiet both are kept, so a word said once may read twice there), and how many words the pieces after
 *  those cuts added (`words`; a word that took the place of the same sound before the cut is not counted again), and
 *  how many characters they added to the text (`chars`; a merge that took the later word's text counts the
 *  difference; never below 0 at a cut, QQ on PR #405), and how many times two words became one there (`merges`: only
 *  after a forced cut, every merge, the ones that took the later word's text too; so a cut where two words became one
 *  never reads as all zeros, even when `words` and `chars` are 0; with `repeats` and `chars` it shows both sides, a
 *  word said twice and a word heard twice and kept once; Cindy, QQ and Rea on PR #405).
 *  `repeats` is only a lower bound: it misses the same sound heard as different text, half a word on each side and
 *  repeats that end up apart; `chars` is there for S3 to compare the old and the new transcripts.
 *  → {words, gaps, seams: {quiet: {cuts, repeats, words, chars, merges}, forced: {cuts, repeats, words, chars, merges}}}. */
function mergePieces(parts, opts = {}) {
  const o = { ...SPLIT, ...opts };
  const words = [], gaps = [];
  const seams = emptySeams();
  // lengths to the ms, so two words as long as each other tie the same way every time
  const len = (w) => r3(w[2] - w[1]), chars = (w) => Array.from(String(w[0])).length;
  const like = (a, b) => a !== "" && b !== "" && (a.includes(b) || b.includes(a));
  const hit = (u, w) => Math.min(u[2], w[2]) - Math.max(u[1], w[1]) > 0 ||
    (Math.max(u[1] - w[2], w[1] - u[2]) <= o.eps && like(String(u[0]), String(w[0])));
  const same = (p, w, shared, again = false) => {
    if (!shared) return false;   // after a cut in a quiet no sound was decoded twice: every word is its own
    const a = String(p[0]), b = String(w[0]), text = like(a, b);
    if (again && !text) return false;   // #435: after one merge, a 0.5 s maxChar tail must not swallow the next different word
    const ov = Math.min(p[2], w[2]) - Math.max(p[1], w[1]);
    // #435: asr-words.js pads a trailing word's end up to +0.5 s (two syllables); two different texts whose starts are
    // past `seam` apart and overlap by less than half the shorter word are consecutive syllables, not one sound
    if (ov > 0) return text || r3(Math.abs(w[1] - p[1])) <= o.seam || r3(ov) >= 0.5 * Math.min(len(p), len(w));
    return w[1] - p[2] <= o.eps && text;
  };
  // The text a merged word keeps (QQ and Cindy on PR #405), in this order:
  //   1. when one text contains the other (「真的」 and 「的」), the one that contains it;
  //   2. else the one with more characters;
  //   3. else the one that lasts longer;
  //   4. else the earlier one, so a tie goes the same way every time.
  // same() has already said the two are one sound, so the fuller text is kept. That leans toward more characters,
  // and the extra ones may not have been said (「好」 on the left and 「好的」 on the right gives 「好的」). It is
  // chosen because the other way is sure to lose a character: of two errors, the lighter one. It is not the more
  // accurate text; what decides that is S3 listening to the sound against the transcript. (Taking the longer one
  // first turned 「真的」 19.60-19.80 and 「的」 19.82-20.37 into 「的」: a character lost.)
  // → true when the later word's text is kept.
  const wins = (p, w) => {
    const a = String(p[0]), b = String(w[0]);
    if (a !== b && b.includes(a)) return true;
    if (a !== b && a.includes(b)) return false;
    if (chars(w) !== chars(p)) return chars(w) > chars(p);
    return len(w) > len(p);
  };
  const fit = (k) => { if (k > 0 && words[k - 1][2] > words[k][1]) words[k - 1][2] = Math.max(words[k - 1][1], words[k][1]); };
  parts.forEach((p, idx) => {
    const first = idx === 0, forced = !first && p.overlap > 0;
    const lo = forced ? p.from - o.seam : -Infinity, hi = idx === parts.length - 1 ? Infinity : p.to;
    const own = (p.words || []).filter((w) => w[1] >= lo && w[1] < hi).map((w) => w.slice());
    const fromLeft = new Set();
    if (forced) {
      // #435: keep a word heard only in the forced-cut dead zones ([prev.to, prev.to + overlap) on the left,
      // [from - overlap, from - seam) on the right) only when the other side is completely blank over its span + eps
      const prevPart = parts[idx - 1], prevKept = (prevPart.words || []).filter((u) => u[1] < prevPart.to);
      const leftTail = (prevPart.words || [])
        .filter((w) => w[1] >= prevPart.to && w[1] < Math.min(hi, prevPart.to + p.overlap) && !own.some((u) => hit(u, w)))
        .map((w) => { const c = w.slice(); fromLeft.add(c); return c; });
      const lastStart = words.length ? words[words.length - 1][1] : -Infinity;
      const rightHead = (p.words || [])
        .filter((w) => w[1] >= p.from - p.overlap && w[1] < lo && w[1] > lastStart &&
          !words.some((u) => hit(u, w)) && !prevKept.some((u) => hit(u, w)) && !own.some((u) => hit(u, w)) && !leftTail.some((u) => hit(u, w)))
        .map((w) => w.slice());
      if (leftTail.length || rightHead.length) {
        own.push(...rightHead, ...leftTail);
        own.sort((a, b) => a[1] - b[1]);
      }
    }
    if (!first && !forced) for (const w of own) if (w[1] < p.from) { w[1] = p.from; w[2] = Math.max(w[2], p.from); }
    let seam = !first;   // still at the seam: the last word is the earlier piece's
    const before = words.length, lastChars = before ? chars(words[before - 1]) : 0;
    let cmp = null;   // the earlier piece's last word as it was heard: what the later piece's words are checked against
    let merged = 0;   // how many times two words became one at this seam
    for (const w of own) {
      if (!seam || !words.length) { words.push(w); fit(words.length - 1); seam = false; continue; }
      const k = words.length - 1, prev = cmp || (cmp = words[k].slice());
      if (!fromLeft.has(w) && same(prev, w, forced, merged > 0)) {   // one sound: one word over both times, with the text wins() picks
        const after = k < 1 || w[1] > words[k - 1][1];   // w may not start before the word ahead
        const take = after && wins(prev, w);
        words[k] = [take ? w[0] : words[k][0], after ? Math.min(words[k][1], w[1]) : words[k][1], Math.max(words[k][2], w[2])];
        fit(k); merged++;
        if (take) seam = false;
        continue;
      }
      if (w[1] <= prev[1] || w[1] <= words[k][1]) continue;
      words.push(w); fit(words.length - 1); seam = false;
    }
    if (!first) {
      const c = seams[forced ? "forced" : "quiet"];
      c.cuts++; c.words += words.length - before; c.merges += merged;
      // never below 0 (QQ on PR #405); with wins() a merge never shortens the text, so this only guards the count
      c.chars += Math.max(0, words.slice(Math.max(0, before - 1)).reduce((n, w) => n + chars(w), 0) - lastChars);
      if (before > 0 && words.length > before && String(words[before - 1][0]) === String(words[before][0])) c.repeats++;
    }
    for (const g of p.gaps || []) {
      const s = Math.max(g.start, first ? -Infinity : p.from), e = Math.min(g.end, hi);
      if (e > s) gaps.push({ ...g, start: r3(s), end: r3(e) });
    }
  });
  return { words, gaps, seams };
}


/** #445 (PG 7490367534 / 7490431900, Deja 7490156736, QQ 7490141363): accompanied singing cut into ~20 s pieces can make
 *  Paraformer's non-autoregressive CIF predictor drop whole lyric phrases while SPLIT.target stays 20 s.
 *  Thresholds pinned from the pre-implementation distribution over the #435 16-point windows (34 split pieces, 35 unsplit
 *  segments): every singing-dropout piece is 0.296..0.985 chars / active-voice s (A-03: 0.609, A-12: 0.985), intact slow
 *  singing is 1.422..2.667, and ordinary speech is 2.432..7.308. Only a split segment up to maxWholeSec (60 s, matching
 *  the VAD buffer) whose piece (>= minVoiceSec active voice) falls under minCharsPerSec is re-decoded whole. */
const FALLBACK = Object.freeze({ minCharsPerSec: 1.2, minVoiceSec: 3, maxWholeSec: 60 });
const SPOKEN_STRIP = /[，。？！、；：,.?!;:\s]/g;
const wordChars = (ws) => (ws || []).reduce((n, w) => n + Array.from(String((w && w[0]) || "").replace(SPOKEN_STRIP, "")).length, 0);

/** Per-piece {chars, voiceSec, charsPerVoiceSec} over the same RMS voice envelope planPieces uses (env > max(floor, p95 - drop)). */
function pieceVoiceRates(samples, pieces, parts, rate = 16000, opts = {}) {
  const o = { ...SPLIT, ...opts };
  if (!samples || !samples.length || !Array.isArray(pieces) || !pieces.length) return [];
  const hopN = Math.max(1, Math.round(o.hop * rate)), winN = Math.max(hopN, Math.round(WIN * rate));
  const env = rmsEnvelope([samples], rate, hopN / rate);
  const sorted = Float32Array.from(env).sort();
  const ref = sorted.length ? sorted[Math.floor(0.95 * (sorted.length - 1))] : 0;
  const lim = Math.max(Math.pow(10, o.floor / 20), ref * Math.pow(10, -o.drop / 20));
  const mid = (i) => (i + 1) * hopN - winN / 2;
  const voiceSec = (from, to) => {
    const f = Math.max(0, from), t = Math.min(samples.length, to), dur = Math.max(0, (t - f) / rate);
    if (dur <= 0 || !env.length) return 0;
    let total = 0, active = 0;
    for (let i = 0; i < env.length; i++) {
      const m = mid(i);
      if (m >= f && m < t) { total++; if (env[i] > lim) active++; }
    }
    return total ? (active / total) * dur : 0;
  };
  return pieces.map((c, k) => {
    const ch = wordChars(parts && parts[k] && parts[k].words);
    const v = voiceSec(c.from, c.to);
    return { chars: ch, voiceSec: r3(v), charsPerVoiceSec: v > 0 ? r3(ch / v) : 0 };
  });
}

function needsWholeFallback(samples, pieces, parts, rate = 16000, opts = {}) {
  const f = { ...FALLBACK, ...opts };
  if (!samples || !Array.isArray(pieces) || pieces.length < 2) return false;
  if (samples.length <= 0 || samples.length > Math.round(f.maxWholeSec * rate)) return false;
  const rates = pieceVoiceRates(samples, pieces, parts, rate, opts);
  if (rates.some((x) => x.voiceSec >= f.minVoiceSec && x.chars / x.voiceSec < f.minCharsPerSec)) return true;
  const totalV = rates.reduce((n, x) => n + x.voiceSec, 0), totalCh = rates.reduce((n, x) => n + x.chars, 0);
  return totalV >= f.minVoiceSec && totalCh / totalV < f.minCharsPerSec;
}

module.exports = { SPLIT, FALLBACK, wordChars, pieceVoiceRates, needsWholeFallback, planPieces, mergePieces, emptySeams, addSeams };
