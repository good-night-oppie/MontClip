'use strict';
/* #394 (PG 7479675767): what counts as a black frame, in two tests rather than one.

   The check used to call a frame black when the brightest cell of a 16x9 copy was at most 40 - one number for two
   different failures. PG's rules are: a mean luma under 8/255 is black, and so is a frame whose share of pixels off
   black is under 1% (a big black area with a lit corner). Both are numbers here; no ffmpeg and no media needed. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

test('PG #394: a mean under 8/255 is a black frame, whatever some bright corner says', () => {
  a.equal(C.isBlackFrame({ mean: 0, litShare: 0 }), true, 'nothing at all');
  a.equal(C.isBlackFrame({ mean: 7.9, litShare: 60 }), true, 'mean under the line, even with lit pixels');
  a.equal(C.isBlackFrame({ mean: 8, litShare: 60 }), false, 'exactly 8 is not under 8');
});

test('PG #394: under 1% of the pixels off black is black too, however bright that corner is', () => {
  a.equal(C.isBlackFrame({ mean: 60, litShare: 0.9 }), true, 'a lit corner on a black frame');
  a.equal(C.isBlackFrame({ mean: 60, litShare: 1 }), false, 'exactly 1% is not under 1%');
});

test('a real dark shot is not black: both numbers clear their lines', () => {
  a.equal(C.isBlackFrame({ mean: 30, litShare: 40 }), false);
});

test('no frame read at all is not called black (null is unknown, not dark)', () => {
  a.equal(C.isBlackFrame(null), false);
});
