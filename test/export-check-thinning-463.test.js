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
