'use strict';
/* #467 (ReviewInbox 4836083989): a comp clip's graphic origin is comp-local time, so virtualizing the comp onto the
   timeline must move it too. Left alone, drawing subtracts comp time from timeline time and ends the graphic early. */
const test = require('node:test');
const a = require('node:assert/strict');
const Comp = require('../comp');

const doc = () => ({
  comps: [{ id: "c1", width: 640, height: 360, clips: [
    { id: "v1", kind: "video", track: "V1", start: 0, duration: 3, in: 0, mediaId: "m1",
      props: { motionSpec: { layers: [] }, motionStart: 0 } },
  ], tracks: [{ id: "V1", kind: "video" }] }],
  clips: [{ id: "cc", kind: "comp", compId: "c1", track: "V1", start: 10, duration: 3, in: 0 }],
});

test("a comp at 10 s keeps the graphic origin in timeline time (#467)", () => {
  const v = Comp.flatten(doc(), doc().clips, { renders: () => true });
  a.equal(v.length, 1, 'one virtual clip');
  a.equal(v[0].start, 10, 'it sits at 10 s on the timeline');
  a.equal(v[0].props.motionStart, 10, 'and its graphic origin moved with it, so the graphic still runs 3 s');
});
