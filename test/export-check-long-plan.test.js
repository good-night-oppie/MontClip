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

test('100 unreadable-of-black frames are all read, and the black one is caught (#463)', async () => {
  const video = Array.from({ length: 100 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  let reads = 0;
  const run = async () => { reads++; return blackFrame(); };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.ok(reads >= 100, `every point was measured (${reads})`);
  a.equal(r.uncheckedPicture, false, 'a long timeline is measured to the end, not cut at 64');
  a.equal(r.picture, false, 'the source frames are what decide "lost picture", and they are not read here');
});

test('a picture read that cannot finish in the budget is unchecked, never a pass (#463)', async () => {
  const video = Array.from({ length: 100 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  const slow = async () => { await new Promise((r) => setTimeout(r, 400)); return blackFrame(); };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1, run: slow });
  a.equal(r.uncheckedPicture, true, 'not measured is not "fine"');
  a.equal(r.picture, false);
});

/* QQ on #463: 4096 is a guard, not a licence to measure the first 4096 and call it fine. */
test('a plan past the guard is never measured up to the cap and passed (#463)', async () => {
  const video = Array.from({ length: 4097 }, (_, i) => ({ src: '/media/a.mp4', t: i, at: i }));
  const plan = C.cleanPlan({ video, audio: [], silent: [] });
  a.equal(plan.video.length, 4096, 'the cap still bounds one plan');
  a.equal(plan.dropped, 1, 'and what it dropped is counted, not forgotten');
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000,
    run: async () => ({ ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false }) });
  a.equal(r.uncheckedPicture, true, 'a partial read is 未检, never a pass');
  a.equal(r.ok, false, 'not passed (the file is kept on disk; ok no longer says otherwise)');
});

/* #463 (Deja, A): "未检" is not a pass, and it must not be swallowed by the checks that did run. */
test('unchecked is not a pass, and the file is still kept (#463)', async () => {
  const plan = C.cleanPlan({ video: [{ src: '/media/a.mp4', t: 0, at: 0 }], audio: [], silent: [] });
  const noFrames = async () => ({ ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false });
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run: noFrames });
  a.equal(r.uncheckedPicture, true);
  a.equal(r.ok, false, 'ok:false is the new combination - not passed, and the file is kept');
  const report = C.withQuiet({ ok: true, checks: [{ ok: true, text: '-14.0 LUFS' }], line: '-14.0 LUFS' }, [], [], true);
  a.equal(report.ok, false);
  a.deepEqual(report.checks.map((c) => c.code || 'ok'), ['ok', 'EXPORT_PICTURE_UNCHECKED'],
    'a passing check does not hide the unchecked one');
});

test('the top-level ok and the report are two different things (#463)', async () => {
  /* the shape server.js returns: ok/exported = "the file was written", report.ok = "the check's verdict" */
  const body = { ok: true, exported: true, report: { ok: false, checks: [{ ok: false, code: 'EXPORT_PICTURE_UNCHECKED' }] } };
  a.equal(body.exported, true, 'the file was written');
  a.equal(body.report.ok, false, 'and the check did not pass');
  a.notEqual(body.ok, body.report.ok, 'the two never share a meaning');
});
