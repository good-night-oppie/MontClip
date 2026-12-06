'use strict';
// #388 (spec: Deja, issue comment 7385125451; PG adopt 7388563627; Deja's limits 7389451735): a stretch of speech
// longer than one piece is cut where it goes quiet, never in the middle of the voice at a fixed second; with no quiet
// in reach it is cut at the piece's limit with a short overlap, and the words are put back on the file's clock once
// each. Synthetic sound only: tones that wobble at a syllable rate stand in for a voice.
const { test } = require('node:test');
const a = require('node:assert/strict');
const { SPLIT, planPieces, mergePieces } = require('../server/asr-split');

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
  // a forced cut at 20 s of a segment that starts at 100 s: piece one read to 120.3, piece two from 119.7; 「好」
  // straddles the cut and each side hears it starting a little differently (119.85, 120.02): kept once
  const one = { from: 100, to: 120, words: [['今', 118.9, 119.3], ['天', 119.3, 119.8], ['好', 119.85, 120.1], ['尾', 120.15, 120.3]],
    gaps: [{ start: 119.9, end: 120.3, reason: 'x' }] };
  const two = { from: 120, to: Infinity, words: [['天', 119.75, 119.9], ['好', 120.02, 120.2], ['尾', 120.15, 120.4], ['吧', 120.4, 120.8]],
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
