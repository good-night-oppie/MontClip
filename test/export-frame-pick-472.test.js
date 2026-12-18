/* #472, layer A: which source frame an export takes for each output frame.
   The truth is the moment each source frame REALLY starts (never rounded); the sample table is that truth written the
   way a file keeps it (whole milliseconds, rounded, cut off, or exact). Every output frame n must take the source frame
   whose real start is the latest one not after the moment asked for. No browser, no ffmpeg: the rule itself. */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Mp4 = require("../app/mp4-demux");

const QUANT = {
  "rounded to the millisecond": (x) => Math.round(x * 1000) / 1000,
  "cut off at the millisecond": (x) => Math.floor(x * 1000 + 1e-9) / 1000,
  exact: (x) => x,
};
const STARTS = [0, 0.023, 3600];          // where the picture starts on the file's clock (s)
const RATES = [30, 60, "variable"];
const CLIPS = [
  { name: "from the start", inPoint: 0, speed: 1 },
  { name: "in point 2.5 s", inPoint: 2.5, speed: 1 },
  { name: "half speed", inPoint: 0, speed: 0.5 },
  { name: "double speed", inPoint: 0, speed: 2 },
];
const OUT_FPS = [30, 60];
const SECONDS = 8;

function truthTimes(rate, start) {
  const t = [];
  if (rate === "variable") for (let k = 0, x = 0; x < SECONDS + 3; k++) { t.push(start + x); x += k % 7 === 6 ? 0.2 : 1 / 30; }
  else for (let k = 0; k / rate < SECONDS + 3; k++) t.push(start + k / rate);
  return t;
}
const latestStarted = (truth, at) => { let b = 0; for (let k = 0; k < truth.length && truth[k] <= at + 1e-9; k++) b = k; return b; };

for (const [qname, quant] of Object.entries(QUANT)) for (const start of STARTS) for (const rate of RATES) {
  test(`export frame pick: ${rate === "variable" ? "variable rate" : rate + " fps"}, times ${qname}, picture starts at ${start} s`, () => {
    const truth = truthTimes(rate, start);
    const samples = truth.map((x, i) => ({ pts: quant(x), dur: 0.033, key: i % 60 === 0, offset: i, size: 1 }));
    const order = Mp4.presentationOrder(samples);
    for (const clip of CLIPS) for (const outFps of OUT_FPS) {
      const n = Math.floor(5 * outFps / Math.max(clip.speed, 1));
      const got = [], want = [];
      for (let i = 0; i < n; i++) {
        const at = start + clip.inPoint + (i / outFps) * clip.speed;   // the moment on the file's clock
        want.push(latestStarted(truth, at));
        got.push(Mp4.pickFrame(samples, order, at));
      }
      assert.deepEqual(got, want, `${clip.name}, ${outFps} fps out`);
    }
  });
}

test("export frame pick: the offset is the one the <video> path seeks with", () => {
  assert.equal(Mp4.SEEK_INSIDE_FRAME_S, 0.001);
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "app/app.js"), "utf8");
  assert.match(app, /const SEEK_INSIDE_FRAME_S = globalThis\.MontClipMp4\.SEEK_INSIDE_FRAME_S;/, "one definition, in mp4-demux");
  assert.match(app, /Mp4\.pickFrame\(this\.samples, this\.order, t\)/, "the direct decode picks with the shared function");
  assert.doesNotMatch(app, /Mp4\.frameAt\(/, "no second rule");
});

test("export frame pick: before the first frame the first frame is held; after the last, the last", () => {
  const samples = [0.023, 0.04, 0.056].map((pts, i) => ({ pts, dur: 0.017, key: i === 0, offset: i, size: 1 }));
  const order = Mp4.presentationOrder(samples);
  assert.equal(Mp4.pickFrame(samples, order, 0), 0);
  assert.equal(Mp4.pickFrame(samples, order, 0.0167), 0);
  assert.equal(Mp4.pickFrame(samples, order, 99), 2);
});
