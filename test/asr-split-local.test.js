'use strict';
// #388 through the local transcription (asr-local.js), with a stand-in engine: the VAD hands out 2 s, then the other
// 45 s of the recording as one stretch of speech (quiet only at 18-19 s of the file). Before #388 that stretch went to
// the recognizer whole (the VAD's own maximum cut it, wherever it ran out); now it is decoded in pieces of at most
// 20 s plus the 0.3 s overlaps, the first cut in the quiet, and every word comes back on the file's clock (S2).
// No real engine or model; the sound is read by MontClip's own ffmpeg, as in use.
const { test } = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { manifest } = require('../server/asr-models');

const RATE = 16000;
const ffmpeg = () => require('../server/ffmpeg-path').path('ffmpeg');
/** Voice-like tones (about -12 dBFS), silent in `quiet`; as 16-bit mono WAV bytes. */
function talkWav(seconds, quiet) {
  const n = Math.round(seconds * RATE), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const v = quiet.some(([f, e]) => t >= f && t < e) ? 0
      : 0.6 * (0.8 + 0.2 * Math.sin(2 * Math.PI * 4 * t)) * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 330 * t)) / 1.5;
    b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return b;
}
/** sherpa-onnx-node, standing in: the VAD cuts the planned lengths (samples) and flushes the rest as one segment; the
 *  recognizer writes 「字」 every 0.5 s of what it is given (times from the start of what it is given). */
function fakeSherpa(lengths) {
  const decoded = [], segments = [];
  class Vad {
    constructor() { this.buf = []; this.at = 0; this.q = []; this.k = 0; }
    acceptWaveform(f) { for (const x of f) this.buf.push(x); this.cut(false); }
    cut(all) {
      for (;;) {
        const want = this.k < lengths.length ? lengths[this.k] : Infinity;
        if (!(this.buf.length >= want || (all && this.buf.length))) return;
        const n = Math.min(want, this.buf.length), seg = { start: this.at, samples: Float32Array.from(this.buf.splice(0, n)) };
        this.q.push(seg); segments.push(seg); this.at += n; this.k++;
      }
    }
    flush() { this.cut(true); }
    isEmpty() { return !this.q.length; }
    front() { return this.q[0]; }
    pop() { this.q.shift(); }
  }
  const rec = { createStream: () => ({ acceptWaveform({ samples }) { this.n = samples.length; } }),
    async decodeAsync(s) {
      decoded.push(s.n);
      const tokens = [], timestamps = [];
      for (let t = 0; t + 0.5 <= s.n / RATE; t += 0.5) { tokens.push('字'); timestamps.push(t); }
      return { tokens, timestamps };
    } };
  return { sherpa: { Vad, OfflineRecognizer: { createAsync: async () => rec }, OfflinePunctuation: class {} }, decoded, segments };
}
function setup(wav) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'montclip-asr-split-'));
  const pkg = path.join(dir, 'engine', 'node_modules', 'sherpa-onnx-node'); fs.mkdirSync(pkg, { recursive: true }); fs.writeFileSync(path.join(pkg, 'package.json'), '{}');
  const vad = path.join(dir, manifest.engine.vad.file); fs.writeFileSync(vad, ''); fs.truncateSync(vad, manifest.engine.vad.size);
  const model = path.join(dir, 'model'); fs.mkdirSync(model);
  const store = { dir: (k) => (k === 'asr' ? model : null), status: () => ({ asr: { ready: true, missing: [], bad: [] }, punct: { ready: false, missing: [], bad: [] } }) };
  const file = path.join(dir, 'rec.wav'); fs.writeFileSync(file, wav);
  return { dir, store, file, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('a 45 s stretch of speech is decoded in pieces of at most 20.6 s, cut in its quiet, words on the file clock (S1, S2)', async () => {
  const S = setup(talkWav(47, [[18, 19]]));
  try {
    const { sherpa, decoded, segments } = fakeSherpa([2 * RATE]);
    const asr = require('../server/asr-local').createAsr({ asrDir: S.dir, store: S.store, ffmpeg: ffmpeg(), sherpa });
    const r = await asr.transcribe(S.file, {});
    a.equal(r.status, 'complete');
    a.equal(segments.length, 2, 'the VAD gave 2 s and then the other 45 s');
    a.equal(r.segments, 2, 'still counted as the VAD segments');
    const longest = Math.max(...decoded) / RATE;
    a.ok(longest <= 20.6 + 1e-9, `the longest decode is ${longest} s (decoded: ${decoded.map((n) => n / RATE).join(', ')} s)`);

    // every word where its piece puts it: the piece's read start in the file plus the engine's own time, to 1 ms
    const { planPieces } = require('../server/asr-split');
    const want = [];
    for (const seg of segments) {
      const at = seg.start / RATE, pieces = planPieces(seg.samples, RATE);
      pieces.forEach((p, k) => {
        for (let t = 0; t + 0.5 <= (p.to - p.from) / RATE; t += 0.5) {
          const s = at + p.from / RATE + t;
          if ((k === 0 || s >= at + p.keepFrom / RATE) && (k === pieces.length - 1 || s < at + p.keepTo / RATE)) want.push(s);
        }
      });
      if (seg.start) {
        const cut = at + pieces[0].keepTo / RATE;
        a.ok(cut >= 18 && cut <= 19, `the first cut at ${cut} s of the file, in its quiet 18-19 s`);
      }
    }
    a.equal(r.words.length, want.length, 'every word once');
    r.words.forEach((w, k) => a.ok(Math.abs(w[1] - want[k]) <= 0.001, `word ${k} at ${w[1]} s, want ${want[k]} s`));
    const last = r.words[r.words.length - 1];
    a.ok(Math.abs(last[1] - want[want.length - 1]) <= 0.001 && last[1] > 45, `the last word at ${last[1]} s: no drift`);
    for (let k = 1; k < r.words.length; k++) {
      a.ok(r.words[k][1] > r.words[k - 1][1], `word ${k} starts after word ${k - 1}`);
      a.ok(r.words[k - 1][2] <= r.words[k][1] + 1e-9, `word ${k - 1} ends before word ${k} starts`);
    }
    a.ok(r.words.every((w) => w[2] >= w[1]), 'no negative length');

    // the same recording again: the same words, the same times
    const again = fakeSherpa([2 * RATE]);
    const r2 = await require('../server/asr-local').createAsr({ asrDir: S.dir, store: S.store, ffmpeg: ffmpeg(), sherpa: again.sherpa }).transcribe(S.file, {});
    a.deepEqual(r2.words, r.words);
    a.deepEqual(again.decoded, decoded);
  } finally { S.done(); }
});

test('a stretch of speech up to 20 s is decoded whole, exactly as before', async () => {
  const S = setup(talkWav(26, []));
  try {
    const { sherpa, decoded } = fakeSherpa([6 * RATE]);
    const asr = require('../server/asr-local').createAsr({ asrDir: S.dir, store: S.store, ffmpeg: ffmpeg(), sherpa });
    const r = await asr.transcribe(S.file, {});
    a.deepEqual(decoded, [6 * RATE, 20 * RATE], 'the 6 s and the 20 s each in one decode');
    a.equal(r.words.length, 12 + 40);
    a.equal(r.words[12][1], 6, 'the second segment on the file clock');
  } finally { S.done(); }
});

test('speech longer than the VAD cap (55 s): the VAD\'s own cut there has no overlap; pieces are planned on each side', async () => {
  // the real VAD cuts a stretch that never pauses at maxSpeechDuration; the stand-in does the same at 55 s
  const { VAD } = require('../server/asr-local');
  a.equal(VAD.maxSpeechDuration, 55);
  const S = setup(talkWav(65, []));
  try {
    const { sherpa, decoded, segments } = fakeSherpa([VAD.maxSpeechDuration * RATE]);
    const r = await require('../server/asr-local').createAsr({ asrDir: S.dir, store: S.store, ffmpeg: ffmpeg(), sherpa }).transcribe(S.file, {});
    a.deepEqual(segments.map((s) => [s.start / RATE, s.samples.length / RATE]), [[0, 55], [55, 10]]);
    // 55 s: forced cuts at 20 and 40 s with 0.3 s read each side; then the other 10 s from exactly 55 s, nothing before
    a.deepEqual(decoded.map((n) => Math.round(n / RATE * 1000) / 1000), [20.3, 20.6, 15.3, 10]);
    const near = r.words.filter((w) => w[1] > 54 && w[1] < 56).map((w) => w[1]);
    a.deepEqual(near, [54.2, 55, 55.5], 'each side of the 55 s cut says only what it heard: no overlap there');
    for (let k = 1; k < r.words.length; k++) a.ok(r.words[k][1] > r.words[k - 1][1]);
  } finally { S.done(); }
});

test('the VAD maximum is only a safety cap above the 20 s piece, inside the VAD buffer', () => {
  const { VAD } = require('../server/asr-local');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'asr-local.js'), 'utf8');
  const buffer = +(/new S\.Vad\([^;]*?\},\s*(\d+)\)/.exec(src) || [])[1];
  a.ok(VAD.maxSpeechDuration > 20, `the VAD cuts by itself only past ${VAD.maxSpeechDuration} s`);
  a.ok(buffer > VAD.maxSpeechDuration + 1, `the VAD buffer (${buffer} s) holds its longest segment`);
});

test('#445: speechWords falls back to whole-segment decode on singing dropout, trims mid-stream VAD pause tail, keeps more chars, and respects EOF/60 s bounds', async () => {
  const { speechWords, createAsr, VAD } = require('../server/asr-local');
  const { talk } = (() => {
    const mk = (seconds) => {
      const n = Math.round(seconds * RATE), x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 220 * (i / RATE));
      return x;
    };
    return { talk: mk };
  })();

  // 1) Mid-stream pause-ended 30 s segment (< 55 s VAD cap): split pieces drop lyrics (5 + 6 = 11 chars),
  //    untrimmed 30.0 s collapses (8 chars), trimmed 29.5 s (-0.5 s minSilenceDuration) recovers 48 chars including A-03/A-12 anchor.
  const calls1 = [];
  const recRecover = {
    createStream() { return { n: 0, acceptWaveform({ samples }) { this.n = samples.length; } }; },
    async decodeAsync(s) {
      const dur = Math.round((s.n / RATE) * 1000) / 1000;
      calls1.push(dur);
      const mk = (count, step = 0.4) => ({ tokens: Array(count).fill('歌'), timestamps: Array.from({ length: count }, (_, k) => +(0.1 + k * step).toFixed(3)) });
      if (dur <= 21) return mk(dur > 15 ? 5 : 6, 1.0);
      if (Math.abs(dur - 29.5) < 0.01) return mk(48, 0.5);
      return mk(8, 1.0);
    }
  };
  const seg30 = talk(30);
  const r1 = await speechWords(recRecover, seg30, 100, null);
  a.deepEqual(calls1, [20.3, 10.3, 29.5], 'trims 0.5 s VAD minSilenceDuration on whole-segment fallback');
  a.equal(r1.words.length, 48, 'takes the fuller whole-segment transcript');
  a.equal(r1.words[0][1], 100.1, 'keeps file clock offset');
  a.equal('seams' in r1, false, 'a segment adopted whole has no split seams');

  // 2) Fallback triggers, but split+merge (#441) has MORE characters (e.g. W10 single-side forced-cut word 「只」 at 19.78 s while whole returns fewer):
  //    speechWords keeps the fuller merged transcript and its #441 single-side word.
  const recKeepMerged = {
    createStream() { return { n: 0, acceptWaveform({ samples }) { this.n = samples.length; } }; },
    async decodeAsync(s) {
      const dur = Math.round((s.n / RATE) * 1000) / 1000;
      if (Math.abs(dur - 20.3) < 0.01) return { tokens: ['前', '奏', '笑'], timestamps: [1.0, 2.0, 3.0] };
      if (dur < 10) return { tokens: ['只', '有', '你'], timestamps: [0.08, 0.35, 0.7] }; // at 19.7 + 0.08 = 19.78 (dead zone rescued by #441!)
      return { tokens: ['前', '奏'], timestamps: [1.0, 2.0] };
    }
  };
  const r2 = await speechWords(recKeepMerged, talk(24), 4334.634, null);
  a.deepEqual(r2.words.map((w) => w[0]), ['前', '奏', '笑', '只', '有', '你'], 'keeps #441 single-side word when merged has more chars');
  a.equal(r2.seams.forced.cuts, 1);

  // 3) EOF vad.flush() in createAsr().transcribe(): does NOT trim the last 0.5 s of real speech at EOF; and > 60 s never runs whole fallback.
  const S = setup(talkWav(25, []));
  try {
    const eofCalls = [];
    const eofSherpa = {
      Vad: function () {
        const buf = []; let sent = false;
        this.acceptWaveform = (x) => { for (let i = 0; i < x.length; i++) buf.push(x[i]); };
        this.flush = () => { sent = true; };
        this.isEmpty = () => !sent || !buf.length;
        this.front = () => ({ start: 0, samples: Float32Array.from(buf) });
        this.pop = () => { buf.length = 0; };
      },
      OfflineRecognizer: {
        async createAsync() {
          return {
            createStream() { return { n: 0, acceptWaveform({ samples }) { this.n = samples.length; } }; },
            async decodeAsync(st) {
              const dur = Math.round((st.n / RATE) * 1000) / 1000;
              eofCalls.push(dur);
              if (dur < 22) return { tokens: ['少'], timestamps: [0.5] };
              return { tokens: ['头', '中', '尾'], timestamps: [0.5, 12.0, 24.8] };
            }
          };
        }
      }
    };
    const tr = await createAsr({ asrDir: S.dir, store: S.store, ffmpeg: ffmpeg(), sherpa: eofSherpa }).transcribe(S.file, {});
    a.ok(eofCalls.some((d) => Math.abs(d - 25) < 0.02), 'EOF flush passes full 25 s without 0.5 s tail trim: ' + eofCalls.join(','));
    a.equal(tr.words[tr.words.length - 1][0], '尾');
  } finally { S.done(); }

  const calls61 = [];
  const rec61 = {
    createStream() { return { n: 0, acceptWaveform({ samples }) { this.n = samples.length; } }; },
    async decodeAsync(st) { calls61.push(st.n / RATE); return { tokens: [], timestamps: [] }; }
  };
  await speechWords(rec61, talk(60.5), 0, null);
  a.ok(calls61.every((d) => d <= 20.6 + 1e-6), 'segments > 60 s never trigger whole-segment decode');
});
