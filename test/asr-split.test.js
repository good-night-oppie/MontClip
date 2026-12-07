'use strict';
// #388 (spec: Deja, issue comment 7385125451; PG adopt 7388563627; Deja's limits 7389451735): a stretch of speech
// longer than one piece is cut where it goes quiet, never in the middle of the voice at a fixed second; with no quiet
// in reach it is cut at the piece's limit with a short overlap, and the words are put back on the file's clock once
// each. Synthetic sound only: tones that wobble at a syllable rate stand in for a voice.
const { test } = require('node:test');
const a = require('node:assert/strict');
const { SPLIT, FALLBACK, wordChars, pieceVoiceRates, needsWholeFallback, planPieces, mergePieces } = require('../server/asr-split');

const RATE = 16000;
/** `seconds` of a voice-like sound (220 + 330 Hz, loudness wobbling 0.6-1.0 four times a second, about -12 dBFS),
 *  silent in the `quiet` [from, to) spans, or there only a 90 Hz hum of amplitude `bed`. */
function talk(seconds, quiet = [], { bed = 0 } = {}) {
  const n = Math.round(seconds * RATE), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    if (quiet.some(([f, e]) => t >= f && t < e)) { x[i] = bed * Math.sin(2 * Math.PI * 90 * t); continue; }
    x[i] = 0.6 * (0.8 + 0.2 * Math.sin(2 * Math.PI * 4 * t)) * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 330 * t)) / 1.5;
  }
  return x;
}
const sec = (n) => n / RATE;
/** The pieces cover the sound: kept ranges end to end from 0 to the end, each read range around its kept range. */
function covers(pieces, n) {
  a.equal(pieces[0].keepFrom, 0); a.equal(pieces[pieces.length - 1].keepTo, n); a.equal(pieces[pieces.length - 1].to, n);
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k];
    a.ok(p.from <= p.keepFrom && p.keepFrom < p.keepTo && p.keepTo <= p.to, `piece ${k} reads around what it keeps`);
    if (k) a.equal(p.keepFrom, pieces[k - 1].keepTo, `piece ${k} keeps from where piece ${k - 1} stops`);
  }
}

test('S1: 25 s of speech with a quiet second at 16-17 s is cut in the middle of the quiet, not at 20 s', () => {
  const x = talk(25, [[16, 17]]), p = planPieces(x, RATE);
  covers(p, x.length);
  a.equal(p.length, 2);
  const cut = sec(p[0].keepTo);
  a.ok(cut >= 16 && cut <= 17, `cut at ${cut} s, inside the quiet 16-17 s`);
  a.ok(Math.abs(cut - 16.5) <= 0.05, `cut at ${cut} s, the quiet's middle`);
  a.equal(p[0].cut, 'quiet');
  a.equal(p[0].to, p[1].from, 'a cut in the quiet needs no overlap');
});

test("S1, the spec's own numbers: with a 60 s piece and a 45-60 s window, a quiet at 54-55 s takes the cut, not 60 s", () => {
  const x = talk(65, [[54, 55]]), p = planPieces(x, RATE, { target: 60, search: 15 });
  covers(p, x.length);
  a.equal(p.length, 2);
  const cut = sec(p[0].keepTo);
  a.ok(cut >= 54 && cut <= 55, `cut at ${cut} s`);
});

test('a pause over a quiet music bed (-35 dBFS, louder than the -40 dBFS silence floor) still counts as quiet', () => {
  const x = talk(25, [[15, 15.6]], { bed: 0.025 }), p = planPieces(x, RATE);
  a.equal(p.length, 2);
  const cut = sec(p[0].keepTo);
  a.ok(cut >= 15 && cut <= 15.6, `cut at ${cut} s, inside the pause over the bed`);
});

test('S1, no quiet at all: 45 s of continuous speech is cut at 20 s and 40 s, each side reading 0.3 s past the cut', () => {
  const x = talk(45), p = planPieces(x, RATE);
  covers(p, x.length);
  a.deepEqual(p.map((q) => [sec(q.from), sec(q.to), sec(q.keepFrom), sec(q.keepTo), q.cut]), [
    [0, 20.3, 0, 20, 'forced'], [19.7, 40.3, 20, 40, 'forced'], [39.7, 45, 40, 45, null]]);
  a.ok(p.every((q) => sec(q.to - q.from) <= SPLIT.target + 2 * SPLIT.overlap + 1e-9), 'no piece longer than 20.6 s');
});

test('S1, short sound: up to 20 s is one piece, exactly as before', () => {
  for (const s of [0.3, 12, 20]) {
    const x = talk(s), p = planPieces(x, RATE);
    a.deepEqual(p, [{ from: 0, to: x.length, keepFrom: 0, keepTo: x.length, cut: null }], `${s} s`);
  }
  a.deepEqual(planPieces(new Float32Array(0), RATE), [{ from: 0, to: 0, keepFrom: 0, keepTo: 0, cut: null }]);
});

test('the longest quiet in the window wins; of equal ones the latest; a quiet before the window never makes a short piece', () => {
  let p = planPieces(talk(25, [[13, 13.3], [15, 15.6]]), RATE);
  a.ok(Math.abs(sec(p[0].keepTo) - 15.3) <= 0.05, `longer pause: cut at ${sec(p[0].keepTo)}`);
  p = planPieces(talk(25, [[13, 13.4], [18, 18.4]]), RATE);
  a.ok(Math.abs(sec(p[0].keepTo) - 18.2) <= 0.05, `equal pauses, the later: cut at ${sec(p[0].keepTo)}`);
  p = planPieces(talk(30, [[5, 6]]), RATE);
  a.equal(sec(p[0].keepTo), 20); a.equal(p[0].cut, 'forced');
  // a pause shorter than 0.1 s of quiet envelope is a gap between syllables, not a place to cut
  p = planPieces(talk(25, [[16, 16.05]]), RATE);
  a.equal(p[0].cut, 'forced');
});

test('the same sound always gives the same pieces, and the samples are not changed', () => {
  const x = talk(47, [[18, 18.8], [33, 33.5]]), copy = Float32Array.from(x);
  const one = planPieces(x, RATE), two = planPieces(x, RATE);
  a.deepEqual(one, two);
  a.deepEqual(x, copy);
  covers(one, x.length);
  a.ok(one.every((q) => sec(q.keepTo - q.keepFrom) <= SPLIT.target + 1e-9 && (q.cut === null || sec(q.keepTo - q.keepFrom) >= SPLIT.target - SPLIT.search - 1e-9)),
    'every piece but the last is 12-20 s');
  a.throws(() => planPieces(x, RATE, { target: 10, search: 10 }), /shorter than target/);
});

test('S2: pieces put back on the file clock: each word once, in order, never overlapping; gaps clipped to their piece', () => {
  // a forced cut at 20 s of a segment that starts at 100 s: piece one read to 120.3, piece two from 119.7; the two
  // 「好」 overlap in time (119.85-120.1, 120.02-120.2), so they are one sound: kept once
  const one = { from: 100, to: 120, words: [['今', 118.9, 119.3], ['天', 119.3, 119.8], ['好', 119.85, 120.1], ['尾', 120.15, 120.3]],
    gaps: [{ start: 119.9, end: 120.3, reason: 'x' }] };
  const two = { from: 120, to: Infinity, overlap: 0.3, words: [['天', 119.75, 119.9], ['好', 120.02, 120.2], ['尾', 120.15, 120.4], ['吧', 120.4, 120.8]],
    gaps: [{ start: 119.7, end: 120.05, reason: 'y' }] };
  const m = mergePieces([one, two]);
  a.deepEqual(m.words.map((w) => w[0]).join(''), '今天好尾吧', 'each word once');
  for (let k = 1; k < m.words.length; k++) {
    a.ok(m.words[k][1] > m.words[k - 1][1], 'starts strictly increase');
    a.ok(m.words[k - 1][2] <= m.words[k][1], 'a word ends before the next starts');
  }
  a.ok(m.words.every((w) => w[2] >= w[1]), 'no negative length');
  a.deepEqual(m.gaps.map((g) => [g.start, g.end, g.reason]), [[119.9, 120, 'x'], [120, 120.05, 'y']]);
  // the input lists are not changed
  a.deepEqual(one.words[2], ['好', 119.85, 120.1]);
  // one piece: its words exactly
  a.deepEqual(mergePieces([{ from: 0, to: 9, words: [['嗯', 1, 1.2]], gaps: [] }]).words, [['嗯', 1, 1.2]]);
});

// #388 review (QQ 6213919094, Rea 7467179093, Cindy's own runs): the seam must lose nothing and say nothing twice.
const texts = (m) => m.words.map((w) => w[0]).join(' ');
function ordered(m) {
  for (let k = 1; k < m.words.length; k++) {
    a.ok(m.words[k][1] > m.words[k - 1][1], `word ${k} starts after word ${k - 1}`);
    a.ok(m.words[k - 1][2] <= m.words[k][1], `word ${k - 1} ends before word ${k} starts`);
  }
  a.ok(m.words.every((w) => w[2] >= w[1]), 'no negative length');
}

test('seam, cut in a quiet: a word only the later piece heard is kept, put on the cut, not dropped (Rea B1)', () => {
  // Cindy's run: 「世界」 19.9-20.5 comes only from the piece after a quiet cut at 20 s; it used to vanish
  for (const overlap of [0, undefined]) {
    const m = mergePieces([
      { from: 0, to: 20, words: [['你', 19.0, 19.2], ['好', 19.2, 19.6]], gaps: [] },
      { from: 20, to: 40, overlap, words: [['世界', 19.9, 20.5], ['再见', 21, 21.5]], gaps: [] }]);
    a.equal(texts(m), '你 好 世界 再见', `overlap ${overlap}`);
    a.deepEqual(m.words[2], ['世界', 20, 20.5], 'heard after the cut only, so it starts on the cut');
    ordered(m);
  }
});

test('seam, forced cut: the same word on both sides, the times only touching, is kept once, over both times (QQ 1a)', () => {
  const m = mergePieces([
    { from: 0, to: 20, words: [['今', 19.5, 19.85], ['好', 19.85, 20.0]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['好', 20.003, 20.2], ['吗', 20.2, 20.5]], gaps: [] }]);
  a.equal(texts(m), '今 好 吗');
  a.deepEqual(m.words[1], ['好', 19.85, 20.2], 'from the earlier start to the later end');
  ordered(m);
});

test('seam, forced cut: one sound heard as two different words, the times overlapping, is kept once (QQ 1b, Rea B2)', () => {
  let m = mergePieces([
    { from: 0, to: 20, words: [['今', 19.5, 19.9], ['好', 19.9, 20.1]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['号', 20.02, 20.2], ['吗', 20.2, 20.5]], gaps: [] }]);
  a.equal(texts(m), '今 好 吗', 'the longer of 好 (0.2 s) and 号 (0.18 s)');
  a.deepEqual(m.words[1], ['好', 19.9, 20.2], 'the longer one\'s text, over both times: not moved to 20.02');
  ordered(m);
  // Rea's B2: 「真的」 on one side, 「的」 on the other, would read 「真的的」. Only on a forced cut, where
  // 0.3 s of sound was decoded by both pieces. This used to be asserted for a cut in a quiet (overlap 0) too; it
  // is not any more (Deja, option A): there the two pieces heard different sound, and merging dropped the later
  // piece's real word. The quiet case is in 'seam, cut in a quiet' below.
  m = mergePieces([{ words: [['真的', 19.6, 20.2]], gaps: [], from: 0, to: 20 },
    { words: [['的', 20.05, 20.3]], gaps: [], from: 20, to: 40, overlap: 0.3 }]);
  a.equal(texts(m), '真的');
});

test('seam, forced cut: different neighbouring words on the two sides are all kept', () => {
  const m = mergePieces([
    { from: 0, to: 20, words: [['你', 19.6, 19.8], ['好', 19.8, 20.0]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['好', 19.81, 20.0], ['世', 20.0, 20.2], ['界', 20.2, 20.4]], gaps: [] }]);
  a.equal(texts(m), '你 好 世 界', 'the later piece\'s 好 is the earlier one\'s; 世 starts a syllable later and is new');
  ordered(m);
  // a word the later piece heard well before the cut belongs to the earlier piece, which heard it whole
  const n = mergePieces([
    { from: 0, to: 20, words: [['天', 19.5, 19.7]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['天', 19.7, 19.75], ['气', 20.1, 20.3]], gaps: [] }]);
  a.equal(texts(n), '天 气');
});

// The rule settled by Deja and QQ (review 6214177816): one sound when the times overlap, or when the gap is at most
// eps (30 ms) and the text is the same or one contains the other; otherwise both stay. Never merged for starting close.
// Gaps are kept off the 0.03 s line itself (0.003, 0.01, 0.02 inside; 0.05 outside).
const seam2 = (left, right) => mergePieces([
  { from: 0, to: 20, words: left, gaps: [] }, { from: 20, to: 40, overlap: 0.3, words: right, gaps: [] }]);

test('seam rule 1: the same word, gap 0.05 s, no shared time: both kept (QQ 6214177816)', () => {
  const m = seam2([['看', 19.9, 20.0]], [['看', 20.05, 20.24]]);
  a.deepEqual(m.words, [['看', 19.9, 20.0], ['看', 20.05, 20.24]]);
});

test('seam rule 2: the same word, gap 0.003 s or 0.02 s: once, over both times', () => {
  let m = seam2([['好', 19.85, 20.0]], [['好', 20.003, 20.2]]);
  a.deepEqual(m.words, [['好', 19.85, 20.2]]);
  m = seam2([['好', 19.8, 19.98]], [['好', 20.0, 20.25], ['吧', 20.25, 20.4]]);
  a.equal(texts(m), '好 吧');
  a.deepEqual(m.words[0], ['好', 19.8, 20.25], 'gap 0.02 s: one word from 19.8 to 20.25');
});

test('seam rule 3: two different words, gap 0 (only touching): both kept (Rea B1\')', () => {
  // Rea and Cindy on 4146f524: 「我」 19.85-20.0 then 「们」 20.0-20.15 lost 「们」
  let m = seam2([['我', 19.85, 20.0]], [['们', 20.0, 20.15], ['好', 20.15, 20.4]]);
  a.equal(texts(m), '我 们 好');
  ordered(m);
  m = seam2([['就', 19.9, 20.02]], [['是', 20.02, 20.2]]);
  a.equal(texts(m), '就 是');
});

test('seam rule 4: two different words, gap 0.01 s or 0.02 s: both kept (Cindy on 39096b2f)', () => {
  let m = seam2([['字', 19.9, 19.95]], [['们', 19.96, 20.2]]);
  a.deepEqual(m.words, [['字', 19.9, 19.95], ['们', 19.96, 20.2]]);
  m = seam2([['字', 19.9, 19.95]], [['们', 19.97, 20.2]]);
  a.equal(texts(m), '字 们');
});

test('seam rule 5: the same word, times overlapping: once, over both times', () => {
  let m = seam2([['好', 19.8, 20.1]], [['好', 19.95, 20.3], ['吗', 20.3, 20.5]]);
  a.equal(texts(m), '好 吗');
  a.deepEqual(m.words[0], ['好', 19.8, 20.3], 'starts where the earlier one did, ends where the later one did');
  m = seam2([['好', 19.8, 20.12]], [['好', 19.95, 20.2]]);
  a.deepEqual(m.words, [['好', 19.8, 20.2]]);
});

test('seam, cut in a quiet: nothing was decoded twice, so no word is merged, touching or overlapping', () => {
  const quiet = (left, right) => mergePieces([{ from: 0, to: 20, words: left, gaps: [] },
    { from: 20, to: 40, overlap: 0, words: right, gaps: [] }]);
  a.equal(texts(quiet([['好', 19.8, 20.0]], [['好', 20.0, 20.2]])), '好 好', 'the same word only touching');
  let m = quiet([['我', 19.8, 20.1]], [['们', 19.9, 20.2]]);
  a.deepEqual(m.words, [['我', 19.8, 20.0], ['们', 20.0, 20.2]], 'different words overlapping: both kept, on the cut');
  m = quiet([['我', 19.8, 20.1]], [['们', 20.05, 20.2]]);
  a.equal(texts(m), '我 们');
  ordered(m);
  a.equal(texts(quiet([['真的', 19.6, 20.2]], [['的', 20.05, 20.3]])), '真的 的', 'one word inside the other, overlapping (Rea B2 is a forced cut only)');
  a.equal(texts(quiet([['好', 19.8, 20.1]], [['好', 20.05, 20.2]])), '好 好', 'the same word overlapping');
});

test('seam counts (for S3): a cut in a quiet keeping 「好 好」 counts one repeat and drops nothing', () => {
  const m = mergePieces([
    { from: 0, to: 20, words: [['今', 19.2, 19.6], ['好', 19.6, 19.9]], gaps: [] },
    { from: 20, to: 40, overlap: 0, words: [['好', 20.1, 20.3], ['吗', 20.3, 20.6]], gaps: [] }]);
  a.equal(texts(m), '今 好 好 吗', 'both 「好」 kept');
  a.deepEqual(m.seams.quiet, { cuts: 1, repeats: 1, words: 2, chars: 2, merges: 0 });
  a.deepEqual(m.seams.forced, { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 });
  // a forced cut where both pieces heard the same 「好」: it is one sound, so no repeat is left to count
  const f = mergePieces([
    { from: 0, to: 20, words: [['好', 19.8, 20.1]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['好', 19.95, 20.3], ['吗', 20.3, 20.5]], gaps: [] }]);
  a.equal(texts(f), '好 吗');
  a.deepEqual(f.seams.forced, { cuts: 1, repeats: 0, words: 1, chars: 1, merges: 1 });
  a.deepEqual(mergePieces([{ from: 0, to: 9, words: [['嗯', 1, 1.2]], gaps: [] }]).seams,
    { quiet: { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 }, forced: { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 } }, 'one piece: no cut');
  // chars: the characters the later piece added; a merge that takes the longer text counts the difference
  const g = seam2([['我', 19.5, 19.9], ['的', 19.9, 20.05]], [['真的', 19.95, 20.3], ['吗', 20.3, 20.5]]);
  a.equal(texts(g), '我 真的 吗');
  a.deepEqual(g.seams.forced, { cuts: 1, repeats: 0, words: 1, chars: 2, merges: 1 }, '的 → 真的 (+1), 吗 (+1)');
});

test('seam, forced cut: one sound kept once starts where it was first heard, not later (Rea on PR #405)', () => {
  // keeping only the longer of the two moved 「真的」 from 19.60 to 19.92 (0.32 s; a syllable is 0.2-0.25 s);
  // highlights, click-to-seek and cut all follow a word's start
  const m = seam2([['真的', 19.6, 19.9]], [['真的', 19.92, 20.3], ['吗', 20.3, 20.5]]);
  a.deepEqual(m.words, [['真的', 19.6, 20.3], ['吗', 20.3, 20.5]], '19.60-20.30, not 19.92-20.30');
  // as long as each other: the earlier one's text, the same answer every time
  const n = seam2([['好', 19.8, 20.0]], [['号', 19.9, 20.1]]);
  a.deepEqual(n.words, [['好', 19.8, 20.1]]);
  // after a merge the later piece's next word is checked against the earlier word as it was heard, so a merge
  // that reaches further never swallows the next word (S2 above: 「尾」 stays)
  const o = seam2([['好', 19.85, 20.1]], [['好', 20.02, 20.2], ['尾', 20.15, 20.4]]);
  a.equal(texts(o), '好 尾');
  ordered(o);
});

test('seam, forced cut: the word after a merged word never overlaps it (Cindy on PR #405, 5dbb264a)', () => {
  // the merge spans 19.60-20.60 and keeps 「真的」, which contains 「的」 (it took the later, longer 「的」 until QQ's
  // rule on PR #405: a character lost); 「好」 starts at 20.50, inside it
  const m = mergePieces([
    { from: 0, to: 20, overlap: 0, words: [['真的', 19.6, 19.9]], gaps: [] },
    { from: 19.7, to: 30, overlap: 0.3, words: [['的', 19.92, 20.6], ['好', 20.5, 20.8]], gaps: [] }]);
  a.deepEqual(m.words, [['真的', 19.6, 20.5], ['好', 20.5, 20.8]], 'the merged word ends where 「好」 starts');
  ordered(m);
});

test('seam, forced cut: the word after a merge keeps its own times when it starts after the merged word ends', () => {
  // the other side of Cindy's case: 「好」 starts at 20.65, after the merged word's end (20.60), so nothing is trimmed
  const m = mergePieces([
    { from: 0, to: 20, overlap: 0, words: [['真的', 19.6, 19.9]], gaps: [] },
    { from: 19.7, to: 30, overlap: 0.3, words: [['的', 19.92, 20.6], ['好', 20.65, 20.8]], gaps: [] }]);
  a.deepEqual(m.words, [['真的', 19.6, 20.6], ['好', 20.65, 20.8]], 'both as they were merged and heard');
  ordered(m);
});

test('seam, forced cut: a merge that keeps the earlier text leaves the seam open, and the next word still does not overlap', () => {
  // 「的」 is shorter than 「真的」, so the merge keeps 「真的」 (no take) and spans 19.60-20.10; 「好」 then comes in
  // while still at the seam and ends the merged word where it starts (Rea on PR #405)
  const m = mergePieces([
    { from: 0, to: 20, overlap: 0, words: [['真的', 19.6, 20.0]], gaps: [] },
    { from: 19.7, to: 30, overlap: 0.3, words: [['的', 19.85, 20.1], ['好', 20.05, 20.3]], gaps: [] }]);
  a.deepEqual(m.words, [['真的', 19.6, 20.05], ['好', 20.05, 20.3]]);
  a.equal(m.seams.forced.merges, 1);
  ordered(m);
});

test('seam counts: `merges` counts two words becoming one, which `repeats` and `chars` do not show (Rea on PR #405)', () => {
  // the earlier piece heard 「哈」 19.60-20.10; the later piece heard it as two: one overlapping it, one 0.02 s after it
  // (kept off the 0.03 s eps itself). Both become the one 「哈」: two merges, no repeat, no character added
  const m = mergePieces([
    { from: 0, to: 20, overlap: 0, words: [['哈', 19.6, 20.1]], gaps: [] },
    { from: 19.7, to: 30, overlap: 0.3, words: [['哈', 19.86, 20.12], ['哈', 20.12, 20.3]], gaps: [] }]);
  a.deepEqual(m.words, [['哈', 19.6, 20.3]]);
  a.deepEqual(m.seams.forced, { cuts: 1, repeats: 0, words: 0, chars: 0, merges: 2 });
  a.deepEqual(m.seams.quiet, { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 });
  // after a cut in a quiet nothing is ever merged
  const q = mergePieces([
    { from: 0, to: 20, words: [['哈', 19.6, 19.9]], gaps: [] },
    { from: 20, to: 30, overlap: 0, words: [['哈', 20.1, 20.3]], gaps: [] }]);
  a.equal(q.seams.quiet.merges, 0);
  a.equal(texts(q), '哈 哈');
});

// Which text a merged word keeps (QQ and Cindy on PR #405, after b353ab98): the one containing the other's, else the
// one with more characters, else the longer, else the earlier. One case for each, both ways where there are two.
// The later piece keeps from 19.7 s, so it reads back to 19.55 s: every later word here is well inside that.
const seamAt = (left, right) => mergePieces([
  { from: 0, to: 20, overlap: 0, words: left, gaps: [] }, { from: 19.7, to: 30, overlap: 0.3, words: right, gaps: [] }]);

test('merged text, the case found: 「真的」 19.60-19.80 and 「的」 19.82-20.37 give 「真的」, not 「的」; `chars` not below 0', () => {
  // taking the longer one gave 「的」 and chars -1: a character lost at the seam
  const m = seamAt([['真的', 19.6, 19.8]], [['的', 19.82, 20.37]]);
  a.deepEqual(m.words, [['真的', 19.6, 20.37]]);
  a.ok(m.seams.forced.chars >= 0);
  // nothing added and no repeat, but the merge still shows: the cut does not read as all zeros
  a.deepEqual(m.seams.forced, { cuts: 1, repeats: 0, words: 0, chars: 0, merges: 1 });
});

test('merged text, the case Cindy ran on d4720aaf: 「真的」 19.80-20.00 and 「的」 19.95-20.50 overlap, and 「真的」 is kept', () => {
  // the later word lasts longer (0.55 s against 0.20 s) and the text it would bring is shorter: the old rule took
  // 「的」 here and chars came out -1. Rule 1 keeps 「真的」 over both times
  const m = seamAt([['真的', 19.8, 20.0]], [['的', 19.95, 20.5]]);
  a.deepEqual(m.words, [['真的', 19.8, 20.5]]);
  a.ok(m.seams.forced.chars >= 0);
  a.deepEqual(m.seams.forced, { cuts: 1, repeats: 0, words: 0, chars: 0, merges: 1 });
});

test('merged text, rule 1: when one text contains the other, the one that contains it, on either side', () => {
  // the earlier contains the later, and the later lasts longer (0.45 s against 0.30 s)
  let m = seamAt([['你好', 19.6, 19.9]], [['好', 19.85, 20.3]]);
  a.deepEqual(m.words, [['你好', 19.6, 20.3]]);
  // the later contains the earlier, and the later is shorter (0.2 s against 0.5 s)
  m = seamAt([['好', 19.6, 20.1]], [['你好', 19.9, 20.1]]);
  a.deepEqual(m.words, [['你好', 19.6, 20.1]]);
  a.deepEqual(m.seams.forced, { cuts: 1, repeats: 0, words: 0, chars: 1, merges: 1 });
});

test('merged text, rule 2: when neither contains the other, the one with more characters, even the shorter one', () => {
  // 「是」 0.5 s and 「我们」 0.2 s, their times overlapping
  let m = seamAt([['是', 19.6, 20.1]], [['我们', 19.95, 20.15]]);
  a.deepEqual(m.words, [['我们', 19.6, 20.15]]);
  // the other way round: the earlier has more characters and is the shorter (0.2 s against 0.5 s)
  m = seamAt([['我们', 19.8, 20.0]], [['是', 19.9, 20.4]]);
  a.deepEqual(m.words, [['我们', 19.8, 20.4]]);
});

test('merged text, rule 3: as many characters, the one that lasts longer', () => {
  let m = seamAt([['对', 19.6, 19.8]], [['是', 19.75, 20.2]]);   // 0.2 s against 0.45 s
  a.deepEqual(m.words, [['是', 19.6, 20.2]]);
  m = seamAt([['对', 19.6, 20.0]], [['是', 19.9, 20.1]]);   // 0.4 s against 0.2 s
  a.deepEqual(m.words, [['对', 19.6, 20.1]]);
});

test('merged text, rule 4: the same text, characters and length: the earlier one, the same answer every time', () => {
  // 0.30 s each. Keeping the earlier one leaves the seam open, so the third 「哈」 (0.02 s after the earlier one ends)
  // joins it too; had the later one been kept, the seam would have closed and the third would stand apart.
  // Different text, as many characters, as long: 「好」 and 「号」 in the test of Rea's case above
  const m = seamAt([['哈', 19.6, 19.9]], [['哈', 19.8, 20.1], ['哈', 19.92, 20.2]]);
  a.deepEqual(m.words, [['哈', 19.6, 20.2]]);
  a.equal(m.seams.forced.merges, 2);
});

test('seams: on a built input with several seams, starts strictly increase and no word ends after the next one starts', () => {
  // three cuts: forced, in a quiet, forced; at both forced cuts the merge keeps 「真的」, which contains 「的」
  const m = mergePieces([
    { from: 0, to: 20, overlap: 0, words: [['我', 19.2, 19.5], ['真的', 19.6, 19.9]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['的', 19.92, 20.6], ['好', 20.5, 20.8], ['哈', 39.6, 40.1]], gaps: [] },
    { from: 40, to: 60, overlap: 0, words: [['哈', 40.05, 40.4], ['吗', 40.4, 40.7], ['真的', 59.6, 60.0]], gaps: [] },
    { from: 60, to: 80, overlap: 0.3, words: [['的', 59.88, 60.1], ['好', 60.05, 60.3], ['嗯', 61, 61.2]], gaps: [] }]);
  a.equal(texts(m), '我 真的 好 哈 哈 吗 真的 好 嗯');
  ordered(m);
  // chars: 真的 好 哈 after 真的 (+2), 真的 好 嗯 after 真的 (+2); in the quiet: 哈 哈 吗 真的 after 哈 (+4).
  // 的 at 59.88, not 59.85: 59.85 is where the look-back (60 - 0.15) starts, so it is kept off that line
  a.deepEqual(m.seams.forced, { cuts: 2, repeats: 0, words: 4, chars: 4, merges: 2 });
  a.deepEqual(m.seams.quiet, { cuts: 1, repeats: 1, words: 3, chars: 4, merges: 0 });
});

test('seams: whatever the pieces, the words come out in order and never overlap', () => {
  // a fixed pseudo-random run (the same cases every time): 2-4 pieces, cuts in a quiet and forced cuts, words close
  // together and overlapping a little inside a piece, texts that often match or contain each other
  let x = 405;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  const texts = ['好', '的', '真的', '我', '们', '吗'];
  for (let n = 0; n < 400; n++) {
    const count = 2 + Math.floor(rnd() * 3), parts = [];
    for (let k = 0; k < count; k++) {
      const from = k * 20, to = k === count - 1 ? Infinity : from + 20;
      const overlap = k > 0 && rnd() < 0.6 ? SPLIT.overlap : 0;
      const end = k === count - 1 ? from + 20 : to + SPLIT.overlap;
      const words = [];
      for (let t = from - overlap + rnd() * 0.1; t < end - 0.06;) {
        const w = 0.06 + rnd() * 0.5;
        words.push([texts[Math.floor(rnd() * texts.length)], t, Math.min(t + w, end)]);
        t += 0.01 + w * (0.7 + rnd() * 0.5);   // now and then the next word starts before this one ends
      }
      parts.push({ from, to, overlap, words, gaps: [] });
    }
    const m = mergePieces(parts);
    for (let k = 1; k < m.words.length; k++) {
      a.ok(m.words[k][1] > m.words[k - 1][1], `case ${n}: word ${k} starts after word ${k - 1}`);
      a.ok(m.words[k - 1][2] <= m.words[k][1], `case ${n}: word ${k - 1} ends before word ${k} starts`);
    }
    a.ok(m.words.every((w) => w[2] > w[1]), `case ${n}: every word has a length`);
  }
});

test('pieces: no tail shorter than the overlap; a segment up to 20.3 s is one piece (QQ 3, Rea N3)', () => {
  // values kept off the 20.3 s threshold itself (Rea: a value exactly on it is decided by floating point)
  for (const s of [20.001, 20.05, 20.28]) {
    const x = talk(s), p = planPieces(x, RATE);
    a.equal(p.length, 1, `${s} s is one piece`);
    a.equal(p[0].to, x.length);
  }
  for (const s of [20.32, 40.6, 40.61, 61]) {
    const x = talk(s), p = planPieces(x, RATE);
    covers(p, x.length);
    const tail = p[p.length - 1];
    a.ok(sec(tail.keepTo - tail.keepFrom) > SPLIT.overlap - 1e-9, `${s} s: the last piece keeps ${sec(tail.keepTo - tail.keepFrom)} s`);
    a.ok(p.every((q) => sec(q.to - q.from) <= SPLIT.target + 2 * SPLIT.overlap + 1e-9), `${s} s: no decode longer than 20.6 s`);
  }
});

test('a quiet counts from about 0.2 s: the 0.1 s minimum is of 100 ms envelope windows wholly inside it (Rea N1)', () => {
  for (const len of [0.12, 0.15, 0.18]) {
    const p = planPieces(talk(25, [[15, 15 + len]]), RATE);
    a.equal(p[0].cut, 'forced', `a ${len} s pause is too short`);
  }
  const p = planPieces(talk(25, [[15, 15.21]]), RATE);
  a.equal(p[0].cut, 'quiet', 'a 0.21 s pause is a place to cut');
  a.ok(sec(p[0].keepTo) >= 15 && sec(p[0].keepTo) <= 15.21);
});

// #435: forced-cut seam word loss — three function-level paths on mergePieces, without loosening quiet-cut or dedup rules.
test('#435 path 1: forced cut merge with take=false does not keep the seam open to swallow the next different word', () => {
  // Left's last word 「路」 carries asr-words.js's 0.500 s maxChar tail (19.65-20.15); Right heard 「路」 19.86-20.02
  // (shorter, so take=false) followed immediately by 「的」 20.02-20.52 inside that 0.500 s tail.
  const m = mergePieces([
    { from: 0, to: 20, words: [['林', 19.3, 19.65], ['路', 19.65, 20.15]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['路', 19.86, 20.02], ['的', 20.02, 20.52], ['尽', 20.52, 20.85]], gaps: [] }]);
  a.equal(texts(m), '林 路 的 尽');
  a.deepEqual(m.words, [['林', 19.3, 19.65], ['路', 19.65, 20.02], ['的', 20.02, 20.52], ['尽', 20.52, 20.85]]);
  a.equal(m.seams.forced.merges, 1);
  ordered(m);
  // Same/containing text split into two tokens on the right still merges across the open seam as before.
  const sameSplit = mergePieces([
    { from: 0, to: 20, words: [['哈', 19.6, 20.1]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['哈', 19.86, 20.02], ['哈', 20.02, 20.3]], gaps: [] }]);
  a.deepEqual(sameSplit.words, [['哈', 19.6, 20.3]]);
  a.equal(sameSplit.seams.forced.merges, 2);
});

test('#435 path 2: forced cut 0.5 s tail overlap does not swallow a later different syllable, while same-syllable merges stay', () => {
  // Left's 「人」 (0.47 s, clipped at chunk end) overlaps Right's next syllable 「陪」 (0.50 s, starting 0.42 s later) by 0.05 s.
  let m = seam2([['个', 19.35, 19.73], ['人', 19.73, 20.2]], [['陪', 20.15, 20.65]]);
  a.deepEqual(m.words, [['个', 19.35, 19.73], ['人', 19.73, 20.15], ['陪', 20.15, 20.65]]);
  a.equal(m.seams.forced.merges, 0);
  ordered(m);
  // Symmetric: Left's 「个」 has a 0.500 s maxChar tail (19.48-19.98) touching into Right's 「人」 (19.90-20.35, 0.42 s later).
  m = seam2([['个', 19.48, 19.98]], [['人', 19.9, 20.35], ['陪', 20.35, 20.7]]);
  a.deepEqual(m.words, [['个', 19.48, 19.9], ['人', 19.9, 20.35], ['陪', 20.35, 20.7]]);
  a.equal(m.seams.forced.merges, 0);
  ordered(m);
  // Controls: 0.500 s tail + same character still merges; close-onset (< 0.15 s) or >= 50% short-word overlap competition still merges.
  a.deepEqual(seam2([['人', 19.65, 20.15]], [['人', 20.1, 20.45]]).words, [['人', 19.65, 20.45]]);
  a.deepEqual(seam2([['好', 19.9, 20.1]], [['号', 20.02, 20.2]]).words, [['好', 19.9, 20.2]]);
  a.deepEqual(seam2([['对', 19.6, 20.0]], [['是', 19.9, 20.1]]).words, [['对', 19.6, 20.1]]);
  // Gap <= 0.03 s still merges only for same/containing text.
  a.deepEqual(seam2([['好', 19.85, 20.0]], [['好', 20.02, 20.2]]).words, [['好', 19.85, 20.2]]);
  a.deepEqual(seam2([['好', 19.85, 20.0]], [['吗', 20.02, 20.2]]).words, [['好', 19.85, 20.0], ['吗', 20.02, 20.2]]);
});

test('#435 path 3: forced cut single-side word in overlap dead zone is kept only when the other side is blank there', () => {
  // Left heard 「人」 in [20.0, 20.3) while Right cold-started and heard nothing between 19.98 and 20.40.
  let m = mergePieces([
    { from: 0, to: 20, words: [['有', 19.3, 19.62], ['个', 19.62, 19.95], ['人', 20.03, 20.28]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['个', 19.86, 19.98], ['陪', 20.4, 20.8]], gaps: [] }]);
  a.equal(texts(m), '有 个 人 陪');
  a.deepEqual(m.words, [['有', 19.3, 19.62], ['个', 19.62, 19.98], ['人', 20.03, 20.28], ['陪', 20.4, 20.8]]);
  ordered(m);
  // Right heard 「的」 in [19.7, 19.85) while Left tailed off at 19.68 and heard nothing after it.
  m = mergePieces([
    { from: 0, to: 20, words: [['林', 19.0, 19.35], ['路', 19.35, 19.68]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['的', 19.76, 20.08], ['尽', 20.08, 20.4]], gaps: [] }]);
  a.equal(texts(m), '林 路 的 尽');
  a.deepEqual(m.words, [['林', 19.0, 19.35], ['路', 19.35, 19.68], ['的', 19.76, 20.08], ['尽', 20.08, 20.4]]);
  ordered(m);
  // Both sides only caught the word inside their dead zones (Left >= 20.0, Right < 19.85): kept once, never twice.
  m = mergePieces([
    { from: 0, to: 20, words: [['个', 19.5, 19.75], ['人', 20.02, 20.24]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['人', 19.82, 20.22], ['陪', 20.35, 20.7]], gaps: [] }]);
  a.equal(texts(m), '个 人 陪');
  ordered(m);
  // Controls: non-empty opposite side (overlapping word or gap <= eps same/containing text) still drops the dead-zone copy.
  m = mergePieces([
    { from: 0, to: 20, words: [['个', 19.6, 19.9], ['尾', 20.05, 20.25]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['为', 20.06, 20.3], ['吧', 20.3, 20.6]], gaps: [] }]);
  a.equal(texts(m), '个 为 吧');
  m = mergePieces([
    { from: 0, to: 20, words: [['天', 19.4, 19.7]], gaps: [] },
    { from: 20, to: 40, overlap: 0.3, words: [['天', 19.72, 19.82], ['气', 20.1, 20.3]], gaps: [] }]);
  a.equal(texts(m), '天 气');
  // Quiet cut (overlap: 0) never merges and still clips Left at p.to.
  m = mergePieces([
    { from: 0, to: 20, words: [['好', 19.8, 20.0], ['孤', 20.05, 20.25]], gaps: [] },
    { from: 20, to: 40, overlap: 0, words: [['好', 20.0, 20.2]], gaps: [] }]);
  a.equal(texts(m), '好 好');
});

test('#445: SPLIT.target stays 20 s; needsWholeFallback fires only on low-density voice pieces within the 60 s cap', () => {
  a.equal(SPLIT.target, 20);
  a.deepEqual(FALLBACK, { minCharsPerSec: 1.2, minVoiceSec: 3, maxWholeSec: 60 });
  const mkWords = (n, t0 = 0) => Array.from({ length: n }, (_, k) => ['字', t0 + k * 0.2, t0 + k * 0.2 + 0.15]);

  // A-03 quiet-cut singing dropout shape: 32 s with pause at 12-12.4 s; piece 1 has 12 chars over ~19.6 s active voice (0.61 < 1.2)
  const quietAudio = talk(32, [[12, 12.4]]), quietPieces = planPieces(quietAudio, RATE);
  a.equal(quietPieces.length, 2);
  a.equal(needsWholeFallback(quietAudio, quietPieces, [{ words: mkWords(30, 0) }, { words: mkWords(12, 12.5) }], RATE), true);
  // 0-char whole-sentence dropout in one piece triggers
  a.equal(needsWholeFallback(quietAudio, quietPieces, [{ words: mkWords(30, 0) }, { words: [] }], RATE), true);

  // A-12 forced-cut singing dropout shape: 24 s continuous singing; piece 0 has 20 chars over 20.3 s active voice (0.985 < 1.2)
  const forcedAudio = talk(24), forcedPieces = planPieces(forcedAudio, RATE);
  a.equal(forcedPieces.length, 2);
  const rates = pieceVoiceRates(forcedAudio, forcedPieces, [{ words: mkWords(20, 0) }, { words: mkWords(8, 20) }], RATE);
  a.ok(rates[0].charsPerVoiceSec < 1.2 && rates[1].charsPerVoiceSec > 1.2);
  a.equal(needsWholeFallback(forcedAudio, forcedPieces, [{ words: mkWords(20, 0) }, { words: mkWords(8, 20) }], RATE), true);

  // Intact slow ballad singing (~1.5 chars / active-voice s >= 1.2) does NOT false-trigger
  a.equal(needsWholeFallback(forcedAudio, forcedPieces, [{ words: mkWords(31, 0) }, { words: mkWords(7, 20) }], RATE), false);
  // Ordinary speech (~4.5 chars / active-voice s) does NOT trigger
  a.equal(needsWholeFallback(forcedAudio, forcedPieces, [{ words: mkWords(90, 0) }, { words: mkWords(18, 20) }], RATE), false);
  // A short trailing breath/sliver (< 3 s active voice with 0 chars) after normal speech does NOT trigger
  const shortTailAudio = talk(22.2), shortTailPieces = planPieces(shortTailAudio, RATE);
  a.equal(needsWholeFallback(shortTailAudio, shortTailPieces, [{ words: mkWords(85, 0) }, { words: [] }], RATE), false);
  // Unsplit segment (<= 20.3 s), silent segment, and segment above 60 s buffer cap never trigger
  const oneAudio = talk(18);
  a.equal(needsWholeFallback(oneAudio, planPieces(oneAudio, RATE), [{ words: [] }], RATE), false);
  const silentAudio = new Float32Array(25 * RATE);
  a.equal(needsWholeFallback(silentAudio, planPieces(silentAudio, RATE), [{ words: [] }, { words: [] }], RATE), false);
  const over60 = talk(60.5), over60Pieces = planPieces(over60, RATE);
  a.equal(needsWholeFallback(over60, over60Pieces, over60Pieces.map(() => ({ words: [] })), RATE), false);
});

test('#445: wordChars and needsWholeFallback ignore punctuation marks so optional CT-Transformer leaves the threshold invariant', () => {
  const plain = Array.from({ length: 20 }, (_, k) => ['词', k * 0.5, k * 0.5 + 0.3]);
  const punct = plain.map((w, k) => [w[0] + (k % 2 ? '，' : '。'), w[1], w[2]]);
  a.equal(wordChars(plain), 20);
  a.equal(wordChars(punct), 20);
  const audio = talk(24), pieces = planPieces(audio, RATE);
  a.equal(needsWholeFallback(audio, pieces, [{ words: punct }, { words: [['尾！', 20.5, 20.8]] }], RATE), true);
});
