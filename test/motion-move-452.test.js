'use strict';
/* QQ on #452 (issuecomment-7503764947): the graphic's progress belongs to the material, not the timeline.

   Cut: the graphic keeps counting from the moment that became the new first frame (motion Start).
   Move: the origin travels with the clip, so the same moment of the clip shows the same moment of the graphic where
   it lands - no replay, no jump, no expiring early. */
const test = require('node:test');
const a = require('node:assert/strict');
const Edit = require('../edit-ops');
const doc = { clips: [], tracks: [{ id: 'V1', kind: 'video' }] };
const E = Edit.forDoc(doc);

const spec = { version: 1, blocks: [{ type: "text", text: "hi" }], duration: 10 };
const clip = (start, dur = 5) => ({ id: "c", kind: "video", start, in: 0, duration: dur, track: "V1", props: { motionSpec: spec } });
/* what the renderer asks for: how far into the graphic this moment is (app.js drawMotionSpec) */
const elapsed = (c, t) => +(t - E.motionOrigin(c)).toFixed(4);

test('a move carries the origin: the same moment of the clip shows the same moment of the graphic (#452)', () => {
  const c = clip(10);
  const before = elapsed(c, 12);           // 2 s into the clip
  E.shiftMotionOrigin(c, 10); c.start = 20;
  a.equal(elapsed(c, 22), before, 'dragged from 10 s to 20 s: the same moment of the clip shows the same frame');
});

test('moving back and forth returns to the same origin (#452)', () => {
  const c = clip(10);
  const origin = E.motionOrigin(c);
  E.shiftMotionOrigin(c, 15); c.start = 25;
  E.shiftMotionOrigin(c, -15); c.start = 10;
  a.equal(E.motionOrigin(c), origin, 'no drift');
});

test('a cut keeps the progress and a later move carries it (#452)', () => {
  const c = clip(10);
  E.markMotionOrigin(c);                   // the cut happens at 13 s: the right half keeps the origin, it does not move
  c.start = 13;
  a.equal(elapsed(c, 13), 3, 'the right half starts at the graphics 3rd second, not 0');
  E.shiftMotionOrigin(c, 27); c.start = 40;
  a.equal(elapsed(c, 40), 3, 'and still shows the graphics 3rd second after being dragged to 40 s');
});
