'use strict';
/* #463 (QQ on the review): three things the earlier stand-ins could not tell apart.

   1. A file ffmpeg cannot open is a lost sound, never "unchecked": noStats needs proof that the decoder actually
      measured something, so a truncated MP4 stays EXPORT_AUDIO_FAILED and the file is deleted.
   2. astats prints one line per channel and one Overall. The page pools every channel, which is the Overall; reading
      the loudest channel instead moves the answer by 3 dB on a one-sided source.
   3. -60 dBFS is the line, and it lands on one side only: audible means above -60, so exactly -60 is silent.

   Stand-in answers only: no ffmpeg, no media. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const said = (stderr, ok = true, timedOut = false) => async () => ({ ok, stdout: '', stderr, timedOut });
const piece = (n = 2) => C.cleanPlan({ video: [], audio: [], silent: [{ n, t: 10, src: '/media/a.mp4', at: 1, dur: 5 }] });

test('a file ffmpeg cannot open is a lost sound, not an unchecked one (#463)', async () => {
  const junk = said('a.mp4: Invalid data found when processing input\n', false);
  a.deepEqual(await C.soundRead('ffmpeg', 'a.mp4', 1, 5, 1000, junk), { db: null, timedOut: false, noStats: false },
    'nothing was measured: this is not "no RMS", it is no read at all');
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: piece(), resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run: junk });
  a.deepEqual([r.lost, r.quiet, r.unchecked], [[{ n: 2, t: 10 }], [], []], 'lost: the export stops');
  a.equal(r.ok, false);
});

test('a read that ran but printed no sound statistics is unchecked, not lost (#463)', async () => {
  const ran = said('Stream #0:1: Audio: aac, 48000 Hz, stereo\n', true);
  a.deepEqual(await C.soundRead('ffmpeg', 'a.mp4', 1, 5, 1000, ran), { db: null, timedOut: false, noStats: false },
    'no filter line at all: still nothing to judge on, so not noStats');
});

test('the Overall RMS wins over the loudest channel (#463)', async () => {
  const oneSided = said('[Parsed_astats_0 @ 0] Channel: 1\n[Parsed_astats_0 @ 0] RMS level dB: -21.07\n' +
    '[Parsed_astats_0 @ 0] Channel: 2\n[Parsed_astats_0 @ 0] RMS level dB: -inf\n' +
    '[Parsed_astats_0 @ 0] Overall\n[Parsed_astats_0 @ 0] RMS level dB: -24.08\n');
  a.equal((await C.soundRead('ffmpeg', 'a.mp4', 0, 5, 1000, oneSided)).db, -24.08,
    'the page pools every channel, so the check reads Overall too');
});

test('exactly -60 dBFS is silent; -59.9 is sound (#463)', async () => {
  const at = async (db) => C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: piece(), resolve: () => 'a.mp4',
    silent: false, mix: null, timeoutMs: 1000, run: said(`RMS level dB: ${db}\n`) });
  const line = await at(-60);
  a.deepEqual([line.lost, line.quiet], [[], [{ n: 2, t: 10 }]], 'exactly -60: quiet, never lost');
  a.equal(line.ok, true);
  const above = await at(-59.9);
  a.deepEqual([above.lost, above.quiet], [[{ n: 2, t: 10 }], []], 'a tenth above the line: sound, so lost');
});
