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

/* #463 review, finding 1: the page tells the check which files have no sound stream at all, and only those may be
   silent in the export. A file with a stream that is merely quiet is still judged by its RMS. */
test('an entry the page marked noAudio may be silent in the export (#463)', async () => {
  const plan = C.cleanPlan({ video: [], audio: [{ src: '/media/screen.mp4', at: 0, dur: 2, noAudio: true }], silent: [] });
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'screen.mp4', silent: true, mix: null,
    timeoutMs: 1000, run: said("Stream map '0:a:0' matches no streams.\n") });
  a.deepEqual([r.ok, r.sound], [true, false], 'a picture-only recording exported without sound is not a failure');
});

test('the same file without the mark is still a lost sound (#463)', async () => {
  const plan = C.cleanPlan({ video: [], audio: [{ src: '/media/a.mp4', at: 0, dur: 2 }], silent: [] });
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan: plan, resolve: () => 'a.mp4', silent: true, mix: null,
    timeoutMs: 1000, run: said("Stream map '0:a:0' matches no streams.\n") });
  a.deepEqual([r.ok, r.sound], [false, true], 'the #394 rule stands when the page did not say the file has no sound');
});

/* #463 review, finding 2: a frame the reader could not get is not evidence that the picture is fine. */
test('an unreadable frame is unchecked, never "not black" (#463)', async () => {
  const plan = C.cleanPlan({ video: [{ src: '/media/a.mp4', t: 0, at: 0 }], audio: [], silent: [] });
  const noFrames = async () => ({ ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false });
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run: noFrames });
  a.equal(r.picture, false, 'nothing says it was black');
  a.equal(r.uncheckedPicture, true, 'and nothing says it was fine either');
  const warned = C.warningReport(r.quiet, r.unchecked, r.uncheckedPicture);
  a.deepEqual(warned.checks.map((c) => c.code), ['EXPORT_PICTURE_UNCHECKED']);
  a.equal(warned.ok, false, 'not a pass');
});
