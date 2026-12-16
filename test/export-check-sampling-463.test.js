'use strict';
/* #463 (Deja): arena measured 190 ms a point, so 4096 points are ~13 minutes and the check never judged - a fully
   black export came back as "unchecked". The fix is how the points are chosen, not how long we wait: a few hundred
   spread over the whole film, first and last included. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

/* a two hour export, sampled every half second: 14,400 points */
const long = () => C.cleanPlan({ video: Array.from({ length: 14400 }, (_, i) => ({ src: '/media/a.mp4', t: i * 0.5, at: i * 0.5 })), audio: [], silent: [] });

test('a two hour export is sampled at most 256 times (#463)', () => {
  const plan = long();
  a.ok(plan.video.length <= 256, 'at most 256 points: ' + plan.video.length);
  a.ok(plan.video.length >= 128, 'and enough of them to mean something: ' + plan.video.length);
  a.equal(plan.video[0].t, 0, 'the first point is at the start');
  a.equal(plan.video[plan.video.length - 1].t, 14400 * 0.5 - 0.5, 'the last point is at the end, not the 256th second');
  a.equal(plan.thinned, 14400 - plan.video.length, 'and the report says how many were left out');
});

test('the points are spread evenly, not taken off the end (#463)', () => {
  const plan = long();
  const gaps = plan.video.slice(1).map((p, i) => p.t - plan.video[i].t);
  const min = Math.min(...gaps), max = Math.max(...gaps);
  a.ok(max - min < 1, 'the spacing is even (within 1 s): ' + min + '..' + max);
});

test('a read that is slow reports fewer points read, not all of them unchecked (#463)', async () => {
  let reads = 0;
  const run = async () => { reads++; return { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false }; };
  const plan = long();
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.ok(reads >= plan.video.length, 'every point in the plan was measured (source frames add more reads): ' + reads);
  a.equal(r.sampled, plan.video.length, 'and the report says how many it was');
  a.equal(r.uncheckedPicture, false, 'nothing was left unchecked');
});
