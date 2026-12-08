'use strict';
/* #463 (PG, comment 7509379978): at or below 256 points everything is measured; above it the first and last
   points are kept and the rest are taken evenly. The check does not promise that every cut got its own sample -
   the page must not claim a full check either. Three numbers go in the report: planned, sampled, thinned. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const plan = (n) => C.cleanPlan({ video: Array.from({ length: n }, (_, i) => ({ src: '/media/a.mp4', t: i * 0.5, at: i * 0.5 })), audio: [], silent: [] });

test('200 points: nothing is thinned (#463)', () => {
  const p = plan(200);
  a.equal(p.video.length, 200, 'all of them are measured');
  a.equal(p.thinned, 0, 'and nothing was left out');
  a.equal(p.planned, 200, 'the report says how many were planned');
  a.equal(p.sampled, 200, 'and how many were measured');
});

test('256 points exactly: the boundary is not thinned (#463)', () => {
  const p = plan(256);
  a.equal(p.video.length, 256, '"not over the limit" must not mean "thin it anyway"');
  a.equal(p.thinned, 0, 'nothing left out at exactly 256');
});

test('257 points: one is left out, and the report says so (#463)', () => {
  const p = plan(257);
  a.ok(p.video.length <= 256, 'sampled stays within 256: ' + p.video.length);
  a.equal(p.planned - p.sampled, p.thinned, 'planned - sampled == thinned');
  a.ok(p.thinned >= 1, 'something was left out: ' + p.thinned);
});

test('1000 points: the sample stays bounded, the first and last points survive (#463)', () => {
  const p = plan(1000);
  a.ok(p.video.length <= 256, 'sampled <= 256: ' + p.video.length);
  a.equal(p.video[0].t, 0, 'the first point is measured');
  a.equal(p.video[p.video.length - 1].t, 999 * 0.5, 'and so is the last');
  a.equal(p.planned, 1000, 'planned is the whole plan');
  a.equal(p.planned - p.sampled, p.thinned, 'planned - sampled == thinned');
});

/* JJ (comment 7509495597): the first and last frames are must at any size, and at or below 256 points every cut
   side is measured too - that one holds by construction, because nothing is thinned there. A must point that
   could not be read is unchecked, so the clean sentence ("found no black or silent spots") cannot be shown. */
test('the last frame could not be read: the report is unchecked, so no clean sentence (#463)', async () => {
  const p = plan(200);
  a.equal(p.thinned, 0, 'nothing was thinned at 200 points, so every cut side is measured');
  let frames = 0;
  const run = async (ffmpeg, args) => {
    if (args.join(' ').includes('scale=16:9')) return { ok: true, stdout: Buffer.alloc(144, 255), stderr: '', timedOut: false };
    frames++;
    // the last planned point cannot be read
    return frames === p.video.length
      ? { ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false }
      : { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false };
  };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: p, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.equal(r.unread, 1, 'the last frame is the one that could not be read');
  a.equal(r.uncheckedPicture, true, 'so the picture is unchecked');
  a.equal(r.ok, false, 'and the report is not a pass: the clean sentence must not appear');
});
