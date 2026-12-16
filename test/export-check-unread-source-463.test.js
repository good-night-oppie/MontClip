'use strict';
/* #463 review 6235230013: four samples, two read black and two unread. The bright source frames of the unread
   moments must not report a blank picture: nobody knows what was shown there. They stay unread instead. */
const test = require('node:test');
const a = require('node:assert/strict');
const C = require('../server/export-check');

const plan = C.cleanPlan({ video: [0, 1, 2, 3].map((t) => ({ src: "/media/a.mp4", t, at: t })), audio: [], silent: [] });

test('a bright source at an unread moment does not report a blank picture (#463 review)', async () => {
  let frame = 0;
  const run = async (ffmpeg, args) => {
    const line = args.join(' ');
    if (line.includes('scale=16:9')) {
      // the two unread moments (2 s, 3 s) had a bright source; the read ones were dark
      const at = Number((/-ss\s+(\d+(?:\.\d+)?)/.exec(line) || [])[1]);
      return { ok: true, stdout: Buffer.alloc(144, at >= 2 ? 255 : 0), stderr: '', timedOut: false };
    }
    frame++;
    // samples 1 and 2 (times 0 and 1) read black; samples 3 and 4 (times 2 and 3) cannot be read
    return frame <= 2 ? { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false }
      : { ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false };
  };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mov', plan, resolve: () => 'a.mp4', silent: false, mix: null, timeoutMs: 1000, run });
  a.equal(r.unread, 2, 'two samples were not measured');
  a.equal(r.picture, false, 'and their bright sources did not make this a blank-picture report');
  a.equal(r.uncheckedPicture, true, 'they are reported as unchecked instead');
});
