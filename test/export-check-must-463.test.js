'use strict';
/* #463 (QQ): thinning may only take optional samples. The first frame, the last frame and both sides of every cut
   are must: they take a place before anything else, and a must point that could not be read is 未检 - never a pass. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

/* two hours with 300 cuts: 600 must points plus the two ends */
const many = () => {
  const video = [];
  for (let i = 0; i < 300; i++) {
    const t = 10 + i * 20;
    video.push({ t, src: '/media/a.mp4', at: t, must: true });
    video.push({ t: t + 1, src: '/media/a.mp4', at: t + 1, must: true });
  }
  video.push({ t: 0, src: '/media/a.mp4', at: 0, must: true });
  video.push({ t: 7199.95, src: '/media/a.mp4', at: 7199.95, must: true });
  /* filler, not required */
  for (let t = 0; t < 7200; t += 0.5) video.push({ t, src: '/media/a.mp4', at: t });
  return C.cleanPlan({ video, audio: [], silent: [] });
};

test('300 cuts: every must point survives, even past the sample limit (#463)', () => {
  const plan = many();
  const kept = new Set(plan.video.filter((p) => p.must).map((p) => p.t));
  for (let i = 0; i < 300; i++) {
    const t = 10 + i * 20;
    a.ok(kept.has(t), 'the cut side at ' + t + ' is measured');
    a.ok(kept.has(t + 1), 'and the one after it: ' + (t + 1));
  }
  a.ok(kept.has(0) && kept.has(7199.95), 'the first and last frames too');
  a.ok(plan.video.length >= 602, 'the plan grows past 256 rather than skipping a cut: ' + plan.video.length);
});

test('a must point that could not be read is 未检, not a pass (#463)', async () => {
  const plan = C.cleanPlan({ video: [
    { t: 0, src: '/media/a.mp4', at: 0, must: true },
    { t: 5, src: '/media/a.mp4', at: 5, must: true },
  ], audio: [], silent: [] });
  let n = 0;
  const run = async (ffmpeg, args) => (args.join(' ').includes('scale=16:9')
    ? { ok: true, stdout: Buffer.alloc(144, 255), stderr: '', timedOut: false }
    : ++n === 2 ? { ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false }
      : { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false });
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.equal(r.missedMust, 1, 'one must point was not read');
  a.equal(r.uncheckedPicture, true, 'so the picture is 未检');
  a.equal(r.ok, false, 'and not a pass');
});
