'use strict';
/* #463 (JJ found it by reading, this pins it): when the originals cannot be resolved, a black export frame is compared
   with nothing. That is not a lost picture and it is not a clean bill of health either - it is 未检, and the "found no
   black or silent spots" sentence must never appear on the strength of a comparison that never happened. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const plan = () => C.cleanPlan({ video: Array.from({ length: 4 }, (_, i) => ({ src: '/media/x.mp4', t: i, at: i })), audio: [], silent: [] });
const frames = async (ffmpeg, args) => (args.join(' ').includes('scale=16:9')
  ? { ok: true, stdout: Buffer.alloc(144, 255), stderr: '', timedOut: false }        // the original has picture
  : { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false });      // the export frame is black

test('no originals to compare with: unchecked, never a clean bill of health (#463)', async () => {
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: plan(), resolve: () => null, silent: true, mix: null, timeoutMs: 1000, run: frames });
  a.equal(r.ok, false, 'not a pass');
  a.equal(r.picture, false, 'and not called a lost picture either - nothing was compared');
  a.equal(r.uncheckedPicture, true, 'it is 未检, so the clean sentence cannot be shown');
});

test('originals present and black: that is a lost picture, as before (#463)', async () => {
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: plan(), resolve: () => '/media/x.mp4', silent: true, mix: null, timeoutMs: 1000, run: frames });
  a.equal(r.picture, true, 'the comparison happened and the export lost its picture');
  a.equal(r.uncheckedPicture, false, 'this one is a finding, not an unknown');
  a.equal(r.ok, false, 'not a pass');
});
