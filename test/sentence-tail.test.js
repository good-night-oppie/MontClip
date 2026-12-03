'use strict';
// #380 (Eddie via PG, 2026-11-29): the sentence dialog's 〔试听到下一句说完〕 asks the local Silero VAD v5.1.2 where the
// next sentence's voice ends. The model comes from the official snakers4/silero-vad repository, pinned by size and
// SHA-256 (engine.auditionVad); the VAD only finds the end of speech, the next caption says which sentence it is.
// The engine cases need a speech engine folder (vendor/asr, or MONTCLIP_ASR_DIR) with that model and the dev-test
// recording (devTest, test_wavs/0.wav); without one they are skipped. The rest run everywhere.
const { test } = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os');
const ROOT = path.join(__dirname, '..'), read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const manifest = require('../desktop/asr-manifest.json');
const sentenceTail = require('../server/sentence-tail');
const { startServer, makeDataDir } = require('./helpers');

const ASR = path.resolve(process.env.MONTCLIP_ASR_DIR || path.join(ROOT, 'vendor', 'asr'));
const HAVE = fs.existsSync(path.join(ASR, manifest.engine.auditionVad.file)) && fs.existsSync(path.join(ASR, manifest.devTest.file))
  && fs.existsSync(path.join(ASR, 'engine', 'node_modules', 'sherpa-onnx-node', 'package.json'));
const RATE = 16000;

test('the audition model is the official Silero v5.1.2 file, pinned, MIT, and its licence ships', () => {
  const m = manifest.engine.auditionVad;
  a.equal(m.sha256, '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f');
  a.equal(m.size, 2327524);
  a.equal(m.license, 'MIT');
  a.equal(m.url, 'https://raw.githubusercontent.com/snakers4/silero-vad/6478567951ae5c9979ad7b234185b5515f4be7a1/src/silero_vad/data/silero_vad.onnx');
  a.match(read('licenses/asr/silero-audition-v5.1.2-MIT.txt'), /MIT License/);
  a.match(read('LICENSES.md'), /silero-audition-v5\.1\.2\.onnx[^\n]*6478567951ae5c9979ad7b234185b5515f4be7a1/);
  // the transcription VAD is left as it was
  a.equal(manifest.engine.vad.sha256, '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6');
});

test('without the model the endpoint answers 503 {end:null}, and it refuses bodies that are not up to 5 s of float32', async (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'montclip-noasr-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const srv = await startServer(t, makeDataDir(t), { MONTCLIP_NO_FS_WATCH: '1', MONTCLIP_ASR_DIR: empty });
  const post = (body) => fetch(srv.base + '/api/sentence-tail', { method: 'POST', body });
  let r = await post(new Float32Array(16000).buffer);
  a.equal(r.status, 503); a.deepEqual(await r.json(), { end: null });
  r = await post(new Uint8Array(6)); a.equal(r.status, 400);
  r = await post(new Float32Array(80001).buffer); a.equal(r.status, 400);
});

test('the dialog: an extra button, a stop, and nothing it plays is written to the project', () => {
  const app = read('app/app.js'), s = app.slice(app.indexOf('async function showSentenceSelection('), app.indexOf('dialog.querySelector("[data-apply]").addEventListener'));
  a.match(s, /data-next/); a.match(s, /data-stop/);
  a.match(s, /fetch\("\/api\/sentence-tail", \{ method: "POST", body: pcm \}\)/);
  // QQ on #381: a heard sound that fails to decode (or is offline) must not leave the VAD the other tracks only
  a.match(s, /renderAudioMix\(start, limit, \{ raw: true, strict: true \}\)/);
  a.match(s, /isMediaOffline\(c\.mediaId\)\) && exportAudioHeard\(c, getMedia\(c\.mediaId\)\)\)\) continue;/);
  a.match(app, /if \(failed && opts\.strict\) throw failed;/);
  // the audition plays its own copy of the ranges; the plan, the project and IN / OUT are not touched
  a.match(s, /ranges = plan\.keep\.map\(r => \(\{ \.\.\.r \}\)\)/);
  a.ok(!/plan\.keep\[[^\]]+\]\.to\s*=|scheduleSave|applyProject|pushUndo|inPoint\s*=|outPoint\s*=/.test(s.slice(s.indexOf('const audition'))));
  const ui = read('ui-preferences.js');
  a.match(ui, /"sd-next": \["Listen through the next sentence", "试听到下一句说完"\]/);
  a.match(ui, /"sd-stop": \["Stop listening", "停止试听"\]/);
});

// The dev-test recording: one Mandarin sentence, speech from about 0.31 s to 5.14 s (the official VAD).
function speech() {
  const b = fs.readFileSync(path.join(ASR, manifest.devTest.file)), n = (b.length - 44) / 2, f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = b.readInt16LE(44 + i * 2) / 32768;
  return f;
}
const at = (s) => Math.round(s * RATE);
// a quiet room under the silence (−60 dBFS), not digital zero
function room(n, seed = 7) { const f = new Float32Array(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2147483648; f[i] = (x / 2147483648 - 0.5) * 0.002; } return f; }
const join = (...parts) => { const f = new Float32Array(parts.reduce((t, p) => t + p.length, 0)); let k = 0; for (const p of parts) { f.set(p, k); k += p.length; } return f; };
const body = (f) => Buffer.from(f.buffer, f.byteOffset, f.byteLength);

test('engine: a pause after the sentence — the end is where the voice stops, not the window end', { skip: !HAVE && 'no speech engine folder' }, () => {
  const tail = speech().subarray(at(2.64), at(5.14));            // 2.5 s of voice
  const end = sentenceTail(ASR, body(join(tail, room(at(1.5)))));
  a.ok(end !== null && Math.abs(end - 2.5) < 0.35, 'end ' + end);
});

test('engine: a soft sentence end (the last second 20 dB down) is still heard as voice', { skip: !HAVE && 'no speech engine folder' }, () => {
  const tail = Float32Array.from(speech().subarray(at(2.64), at(5.14)));
  for (let i = at(1.5); i < tail.length; i++) tail[i] *= 0.1;
  const end = sentenceTail(ASR, body(join(tail, room(at(1.5)))));
  a.ok(end !== null && end > 2.0 && end < 2.9, 'end ' + end);
});

test('engine: talking on without a pause — the voice runs to the window end (the caller caps it at the next caption)', { skip: !HAVE && 'no speech engine folder' }, () => {
  const run = speech().subarray(at(0.8), at(5.1));                // 4.3 s, all voice
  const end = sentenceTail(ASR, body(run));
  a.ok(end !== null && end > 3.9, 'end ' + end);
});

test('engine: the recording ends with the sentence — the end is the window end; silence alone is null', { skip: !HAVE && 'no speech engine folder' }, () => {
  const end = sentenceTail(ASR, body(speech().subarray(at(2.64), at(5.14))));
  a.ok(end !== null && Math.abs(end - 2.5) < 0.2, 'end ' + end);
  a.equal(sentenceTail(ASR, body(room(at(3)))), null);
});

test('engine: a model file that is not the pinned one is refused', { skip: !HAVE && 'no speech engine folder' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'montclip-badvad-'));
  try {
    fs.writeFileSync(path.join(dir, manifest.engine.auditionVad.file), Buffer.alloc(manifest.engine.auditionVad.size));
    a.throws(() => sentenceTail(dir, body(room(at(1)))), /Model unavailable/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
