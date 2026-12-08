'use strict';
/* #394 (PG 7479675767): a missing audio track is a failure, never a silence.

   A source with no sound stream answers ffmpeg with "Stream map '0:a:0' matches no streams". volumedetect's "-inf" is a
   different thing: a stream that really is digitally silent. Both used to arrive in check() as -Infinity, so a file that
   never had sound was read as "silent in its file too", the export passed, and the person got a silent video.

   No media and no ffmpeg: both answers come from a stand-in runner with the same shape as run(). */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const answer = (stderr) => async () => ({ ok: false, stdout: '', stderr, timedOut: false });
const planWithSound = () => ({ video: [], audio: [{ src: 'cam.mp4', at: 10, dur: 2, audioTrack: 0 }], silent: [] });
const runCheck = (stderr) => C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan: planWithSound(),
  resolve: (s) => '/media/' + s, silent: true, mix: null, timeoutMs: 1000, run: answer(stderr) });

test('a source with no audio stream is a lost sound, not a quiet one', async () => {
  const r = await runCheck("Stream map '0:a:0' matches no streams.");
  a.equal(r.sound, true, 'the export is silent where the timeline has sound');
  a.equal(r.ok, false, 'and that fails the export');
  a.equal(C.failCode(r), 'EXPORT_BLANK_SOUND');
});

test('a source whose audio stream is digitally silent stays a quiet source, not a lost one', async () => {
  const r = await runCheck('[Parsed_volumedetect_0 @ 0x1] max_volume: -inf dB\n[Parsed_volumedetect_0 @ 0x1] mean_volume: -inf dB');
  a.equal(r.sound, false, 'the file has the sound, it is just silent there');
  a.equal(r.ok, true);
});
