'use strict';
/* QQ on #463 (review 6233438633): astats' Overall section is not next to the RMS line - a real multi-channel file puts
   the whole per-channel block between them. A fixed window fell back to the loudest channel without saying so. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const read = (stderr) => C.soundRead('ffmpeg', 'a.mp4', 0, 5, 1000, async () => ({ ok: true, stdout: '', stderr, timedOut: false }));

test('the Overall RMS is found far below the word "Overall" (#463)', async () => {
  const filler = Array.from({ length: 40 }, (_, i) => `[Parsed_astats_0 @ 0] Channel ${i + 1}: DC offset: 0.000`).join('\n');
  const said = `[Parsed_astats_0 @ 0] Channel: 1\n[Parsed_astats_0 @ 0] RMS level dB: -21.07\n` +
    `[Parsed_astats_0 @ 0] Channel: 2\n[Parsed_astats_0 @ 0] RMS level dB: -inf\n` +
    `[Parsed_astats_0 @ 0] Overall\n${filler}\n[Parsed_astats_0 @ 0] RMS level dB: -24.08\n`;
  a.ok(said.indexOf('Overall') + 400 < said.lastIndexOf('RMS level dB'), 'the fixture really is farther than 400 characters');
  a.equal((await read(said)).db, -24.08, 'the Overall value, not the loudest channel');
});

test('with no Overall block the loudest channel is still the answer (#463)', async () => {
  const said = '[Parsed_astats_0 @ 0] Channel: 1\n[Parsed_astats_0 @ 0] RMS level dB: -21.07\n';
  a.equal((await read(said)).db, -21.07);
});
