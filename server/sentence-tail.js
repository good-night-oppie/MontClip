const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const model = require("./asr-models").manifest.engine.auditionVad;

// The caller supplies a bounded window around the next caption's end, in mono 16 kHz PCM.
module.exports = function sentenceTail(dir, body) {
  const file = path.join(dir, model.file);
  if (fs.statSync(file).size !== model.size ||
      crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== model.sha256) throw Error("Model unavailable");
  const S = require(path.join(dir, "engine", "node_modules", "sherpa-onnx-node"));
  const vad = new S.Vad({ sileroVad: { model: file, threshold: 0.35, minSpeechDuration: 0.1,
    minSilenceDuration: 0.4, maxSpeechDuration: 10, windowSize: 512 }, sampleRate: 16000, numThreads: 1 }, 10);
  const samples = new Float32Array(512);
  for (let pos = 0; pos < body.length; pos += 2048) {
    samples.fill(0);
    for (let i = 0; i < 512 && pos + i*4 < body.length; i++) samples[i] = body.readFloatLE(pos+i*4);
    vad.acceptWaveform(samples);
  }
  vad.flush();
  let end = null;
  while (!vad.isEmpty()) {
    const seg = vad.front(false);
    end = (seg.start + seg.samples.length) / 16000;
    vad.pop();
  }
  return end;
};
