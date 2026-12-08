'use strict';
/* QQ on #463 (review 6233438633): a long timeline must not lose the points PG asked to sample. 64 used to be a silent
   cut; the plan is now measured in batches, and a run that cannot measure them all says 未检 rather than passing. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const blackFrame = async () => ({ ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false });

test('a plan with 100 sample points keeps all of them (#463)', () => {
  const video = Array.from({ length: 100 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  a.equal(plan.video.length, 100, 'no sample is dropped by a cap');
});

test('100 sample points are all measured, not cut at 64 (#463)', async () => {
  const video = Array.from({ length: 100 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  let reads = 0;
  const run = async () => { reads++; return blackFrame(); };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.ok(reads >= 100, `every point was measured (${reads})`);
  a.equal(r.uncheckedPicture, false, 'a long timeline is measured to the end');
});

test('a picture read that cannot finish in the budget is unchecked, never a pass (#463)', async () => {
  const video = Array.from({ length: 100 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  const slow = async () => { await new Promise((r) => setTimeout(r, 400)); return blackFrame(); };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1, run: slow });
  a.equal(r.uncheckedPicture, true, 'not measured is not "fine"');
  a.equal(r.picture, false);
});
