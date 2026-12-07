/* #388: the seam counts of a transcription (mergePieces' `seams`) are summed over its segments and kept in a side
   file beside the saved transcript: analysis/transcripts/<the transcript's name>.seams.json. Words, gaps and the
   transcript's own name are not changed. The file exists only once a transcription finished and its transcript was
   saved, so no file means "not known", never zero; a new run first removes the old file. */
"use strict";
const test = require("node:test");
const a = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { makeDataDir, startServer } = require("./helpers");

const ROOT = path.join(__dirname, "..");
const RATE = 16000;

/** sherpa-onnx-node, standing in: the VAD hands out what it heard every `every` seconds (so a segment can be longer
 *  than 20.3 s and be split); the recognizer writes 「字」 every 0.5 s of what it is given. */
function fakeSherpa(every) {
  class Vad {
    constructor() { this.buf = []; this.at = 0; this.q = []; }
    acceptWaveform(f) { for (const x of f) this.buf.push(x); this.cut(false); }
    cut(all) { while (this.buf.length >= every * RATE || (all && this.buf.length)) { const n = Math.min(every * RATE, this.buf.length); this.q.push({ start: this.at, samples: Float32Array.from(this.buf.splice(0, n)) }); this.at += n; } }
    flush() { this.cut(true); }
    isEmpty() { return !this.q.length; }
    front() { return this.q[0]; }
    pop() { this.q.shift(); }
  }
  const rec = { createStream: () => ({ acceptWaveform({ samples }) { this.n = samples.length; } }),
    async decodeAsync(s) { const tokens = [], timestamps = []; for (let t = 0; t + 0.5 <= s.n / RATE; t += 0.5) { tokens.push("字"); timestamps.push(t); } return { text: tokens.join(""), tokens, timestamps }; } };
  return { Vad, OfflineRecognizer: { createAsync: async () => rec }, OfflinePunctuation: class {} };
}
function engineDir(t) {
  const { manifest } = require("../server/asr-models");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "montclip-asr-seams-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nm = path.join(dir, "engine", "node_modules");
  fs.mkdirSync(path.join(nm, "sherpa-onnx-node"), { recursive: true }); fs.writeFileSync(path.join(nm, "sherpa-onnx-node", "package.json"), "{}");
  const n = path.join(nm, require("../server/asr-local").nativePackage()); fs.mkdirSync(n, { recursive: true }); fs.writeFileSync(path.join(n, "package.json"), "{}");
  const vad = path.join(dir, manifest.engine.vad.file); fs.writeFileSync(vad, ""); fs.truncateSync(vad, manifest.engine.vad.size);
  fs.mkdirSync(path.join(dir, "model"));
  const store = { dir: (k) => (k === "asr" ? path.join(dir, "model") : null), status: () => ({ asr: { ready: true, missing: [], bad: [] }, punct: { ready: false, missing: [], bad: [] } }) };
  return { dir, store };
}
/** asr-local.js with ffmpeg replaced by `pcm` (16-bit mono at 16 kHz): no model, media or installed ffmpeg needed. */
function asrWith(pcm) {
  const filename = path.join(ROOT, "server/asr-local.js"), mod = { exports: {} };
  const realRequire = require("node:module").createRequire(filename);
  require("node:vm").runInNewContext(fs.readFileSync(filename, "utf8"), { module: mod, exports: mod.exports, __dirname: path.dirname(filename), process, Buffer, setTimeout, clearTimeout,
    require: (name) => !["child_process", "node:child_process"].includes(name) ? realRequire(name) : { spawn: () => {
      const proc = new (require("node:events").EventEmitter)();
      proc.stdout = require("node:stream").Readable.from([pcm]);
      proc.stderr = new (require("node:stream").PassThrough)();
      proc.stdout.on("end", () => proc.emit("close", 0));
      proc.kill = () => { proc.stdout.destroy(); };
      return proc;
    } },
  }, { filename });
  return mod.exports;
}
/** `tone` seconds of a steady tone (no quiet anywhere: the cut is forced), then `quiet` seconds of silence. */
function pcm(tone, quiet) {
  const b = Buffer.alloc((tone + quiet) * RATE * 2);
  for (let i = 0; i < tone * RATE; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 300 * i / RATE) * 0.3 * 32767), i * 2);
  return b;
}

test("transcribe sums the seam counts of its segments: one forced cut in the tone, one cut in a quiet; words unchanged in shape", async (t) => {
  const E = engineDir(t), file = path.join(E.dir, "a.wav");
  fs.writeFileSync(file, "synthetic media identity");
  // two VAD segments of 31 s each: longer than 20.3 s, so each is decoded in two pieces
  const asr = asrWith(pcm(31, 31)).createAsr({ asrDir: E.dir, store: E.store, ffmpeg: "synthetic-pcm", sherpa: fakeSherpa(31) });
  const r = await asr.transcribe(file, {});
  a.equal(r.segments, 2);
  a.equal(r.seams.forced.cuts, 1, JSON.stringify(r.seams));
  a.equal(r.seams.quiet.cuts, 1, JSON.stringify(r.seams));
  for (const k of ["quiet", "forced"]) for (const f of ["cuts", "repeats", "words", "chars", "merges"]) a.ok(Number.isInteger(r.seams[k][f]) && r.seams[k][f] >= 0, k + "." + f);
  a.ok(r.seams.forced.words > 0 && r.seams.quiet.words > 0, "the pieces after each cut added words: " + JSON.stringify(r.seams));
  a.ok(r.words.length > 0 && r.words.every((w) => Array.isArray(w) && w.length === 3), "words stay [text, start, end]");
  a.ok(r.gaps.every((g) => "start" in g && "end" in g && "reason" in g), "gaps stay {start, end, reason}");
});

test("a segment decoded whole adds no seam counts: all zeros, still both groups", async (t) => {
  const E = engineDir(t), file = path.join(E.dir, "b.wav");
  fs.writeFileSync(file, "synthetic media identity");
  const asr = asrWith(pcm(12, 0)).createAsr({ asrDir: E.dir, store: E.store, ffmpeg: "synthetic-pcm", sherpa: fakeSherpa(12) });
  const r = await asr.transcribe(file, {});
  a.deepEqual(r.seams, { quiet: { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 }, forced: { cuts: 0, repeats: 0, words: 0, chars: 0, merges: 0 } });
});

/** server.js with a stand-in speech engine whose transcribe answers each of `results` in turn ({fail} throws). */
function bootstrap(dir, results) {
  const root = ROOT, file = path.join(dir, "server-fixture.cjs");
  fs.writeFileSync(file, `
    const path = require('node:path'), root = ${JSON.stringify(root)};
    const results = ${JSON.stringify(results)};
    let n = 0;
    const asr = require.resolve(path.join(root, 'server', 'asr-local'));
    require.cache[asr] = { exports: { createAsr: () => ({
      status: () => ({ engine:{ready:true}, vad:{ready:true}, asr:{ready:true} }),
      transcribe: async () => {
        const r = results[n++];
        if (r.fail) throw Object.assign(new Error(r.fail), { code: 'ASR_FAILED' });
        return r;
      }
    }) } };
    const probe = require(path.join(root, 'server', 'media-probe')); probe.probeFile = async () => ({duration:40});
    require(path.join(root, 'server/server.js'));
  `);
  return file;
}

test("the server writes <transcript>.seams.json beside the transcript once it is saved, and removes it when a new run fails", async (t) => {
  const dir = makeDataDir(t);
  fs.mkdirSync(path.join(dir, "media"), { recursive: true }); fs.writeFileSync(path.join(dir, "media", "a.wav"), "synthetic");
  const seams = { quiet: { cuts: 2, repeats: 1, words: 31 }, forced: { cuts: 1, repeats: 0, words: 17 } };
  const done = { status: "complete", gaps: [], skippedSegments: 0, words: [["字", 1, 1.5], ["字", 21, 21.5]], duration: 40, speech: 40, segments: 1,
    seams, model: "paraformer-zh", language: "zh", punctuated: false };
  const server = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" }, { serverJs: bootstrap(dir, [done, { fail: "nothing could be read" }]) });
  const post = () => fetch(server.base + "/api/asr/transcribe", { method: "POST", body: JSON.stringify({ src: "/media/a.wav" }) });
  const ok = await post(), body = await ok.json();
  a.equal(ok.status, 200, JSON.stringify(body));
  a.equal("seams" in body, false, "the reply is as before: " + Object.keys(body).join(","));
  const tdir = path.join(dir, "analysis", "transcripts"), names = fs.readdirSync(tdir).sort();
  const doc = names.find((f) => !f.endsWith(".seams.json")), side = names.find((f) => f.endsWith(".seams.json"));
  a.ok(doc && side, "a transcript and its side file: " + names.join(", "));
  a.equal(side, doc.replace(/\.json$/, ".seams.json"), "same folder, the transcript's name with .seams.json");
  const s = JSON.parse(fs.readFileSync(path.join(tdir, side), "utf8"));
  a.deepEqual(Object.keys(s.seams).sort(), ["forced", "quiet"]);
  a.deepEqual(s.seams, seams);
  a.equal(s.src, "/media/a.wav");
  const saved = JSON.parse(fs.readFileSync(path.join(tdir, doc), "utf8"));
  a.deepEqual(saved.words, done.words);
  a.equal("seams" in saved, false, "the transcript itself has no seams in it");
  // a second run that fails: its counts are not known, so the earlier run's file must not be left to stand for them
  const bad = await post();
  await bad.json();
  a.equal(bad.status, 500);
  a.equal(fs.existsSync(path.join(tdir, side)), false, "no side file after a failed run");
  a.ok(fs.existsSync(path.join(tdir, doc)), "the saved transcript stays");
});

test("transcripts store: seamsFile sits beside the transcript; remove() takes it along", (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "montclip-seams-store-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const media = path.join(d, "rec.wav"); fs.writeFileSync(media, "x");
  const T = require("../server/transcripts").createTranscripts({ dir: path.join(d, "tr"), resolveSrc: (s) => (s === "/media/rec.wav" ? media : null) });
  a.equal(T.removeSeams("/media/rec.wav"), false, "nothing to remove yet");
  T.put("/media/rec.wav", { duration: 5, words: [["a", 0, 1]] });
  const f = T.putSeams("/media/rec.wav", { v: 1, seams: { quiet: { cuts: 0, repeats: 0, words: 0 }, forced: { cuts: 1, repeats: 0, words: 3 } } });
  a.equal(f, T.seamsFile("/media/rec.wav"));
  a.equal(path.dirname(f), path.dirname(T.file("/media/rec.wav")));
  a.equal(path.basename(f), path.basename(T.file("/media/rec.wav")).replace(/\.json$/, ".seams.json"));
  a.ok(T.get("/media/rec.wav"), "the side file does not stop the transcript being read");
  a.equal(T.remove("/media/rec.wav"), true);
  a.equal(fs.existsSync(f), false);
  a.equal(T.seamsFile("/media/none.wav"), null);
  a.throws(() => T.putSeams("/media/none.wav", {}), /no such file/);
});
