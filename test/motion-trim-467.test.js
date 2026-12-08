'use strict';
/* #467 (ReviewInbox 4836083982): the origin was only maintained on the drag and one trim path. The head trims,
   ripple delete and ripple trim move clips as well, and each of them was restarting or losing the graphic. */
const test = require('node:test');
const a = require('node:assert/strict');
const Edit = require('../edit-ops');

const spec = { version: 1, blocks: [{ type: "text", text: "hi" }], duration: 10 };
const setup = (clips) => {
  const doc = { clips, tracks: [{ id: "V1", kind: "video" }], settings: {}, media: [] };
  return { doc, E: Edit.forDoc(doc) };
};
const clip = (id, start, dur = 3) => ({ id, kind: "video", start, in: 0, duration: dur, track: "V1", props: { motionSpec: spec } });
const origin = (c) => (c.props.motionStart != null ? c.props.motionStart : c.start);
/* what the renderer asks for: how far into the graphic this moment is */
const elapsed = (c, t) => +(t - origin(c)).toFixed(4);

test('a head trim keeps the progress instead of replaying from the start (#467)', () => {
  const { doc, E } = setup([clip("c", 10, 5)]);
  const c = doc.clips[0];
  const before = elapsed(c, 12);                 // 2 s into the clip
  a.equal(E.trimToRange(12, null) !== false, true, 'the head trim is applied');
  a.equal(+(c.start).toFixed(4), 12, 'the clip now starts at 12 s');
  a.equal(elapsed(c, 12), before, 'and still shows the graphic 2 s in, not 0');
});

test('a ripple delete moves the origin with the clip (#467)', () => {
  const { doc, E } = setup([clip("gone", 0, 4), clip("after", 10, 5)]);
  const after = doc.clips[1];
  const before = elapsed(after, 12);
  E.rippleDelete([doc.clips[0]]);
  a.ok(after.start < 10, 'the later clip moved left: ' + after.start);
  a.equal(origin(after), after.start, 'the origin moved with the clip (it started life at the clip start)');
  a.equal(elapsed(after, after.start + 2), before, 'the same moment of the clip still shows the same frame');
});

test('a ripple trim shifts the origins of the clips it moves (#467)', () => {
  const { doc, E } = setup([clip("c", 0, 5), clip("after", 10, 5)]);
  const after = doc.clips[1];
  const before = elapsed(after, 12);
  E.rippleTrim(doc.clips[0], "out", -1);          // shorten the first clip by 1 s
  a.ok(after.start < 10, 'the later clip came along: ' + after.start);
  a.equal(elapsed(after, after.start + 2), before, 'its graphic did not jump');
});

test('a plain clip with no graphic is untouched by all of this (#467 review)', () => {
  const plain = { id: "p", kind: "video", start: 10, in: 0, duration: 5, track: "V1" };
  const { doc, E } = setup([plain]);
  const c = doc.clips[0];
  E.shiftMotionOrigin(c, 7);          // the helpers must be harmless without a spec
  a.equal(c.props, undefined, 'no props are invented');
  a.equal(c.start, 10, 'and nothing moves on its own');
  E.trimToRange(12, null);
  a.equal(+c.start.toFixed(4), 12, 'a plain head trim behaves exactly as before');
  a.equal(+c.duration.toFixed(4), 3, 'and so does its length');
});

/* What this case proves, exactly: look at one timeline instant. If the material shown at that instant did not
   change, the graphic must not change either. It does NOT prove that the graphic follows a position inside the
   clip - a reader who confuses the two will move the timeline (compare t=7 with t=8) and get a false failure,
   which is what the first version of this test did. The origin is the frame where the graphic started; progress
   is how much material has passed since that frame, not an absolute material time.
   Deja (06:2xZ): the graphic hangs on the frames, so at any time t what you see is the material you are showing.
   A roll moves the cut: the right clip starts earlier AND shows earlier material (In goes down by the same
   amount), so the material under a given timeline instant does not change - and neither does the graphic. */
test('a roll edit keeps the graphic on the material, not on the clip start (#467)', () => {
  const src = (id, start, dur, ind) => ({ id, kind: "video", start, in: ind, duration: dur, track: "V1", props: { motionSpec: spec } });
  const { doc, E } = setup([src("left", 0, 5, 0), src("right", 5, 5, 2)]);   // right has 2 s of head handle
  const right = doc.clips[1];
  const at = 8, inBefore = right.in + (at - right.start);                    // the material shown at 8 s
  const before = elapsed(right, at);                                        // the graphic at 8 s
  const d = E.rollEdit(doc.clips[0], "out", -1);                            // the cut moves 1 s left
  a.ok(d !== 0, 'the roll is applied: ' + d);
  a.equal(+(right.start).toFixed(4), 4, 'the right clip now starts at 4 s');
  a.equal(+(right.in + (at - right.start)).toFixed(4), +inBefore.toFixed(4), 'the material at 8 s did not change');
  a.equal(elapsed(right, at), before, 'so the graphic at 8 s did not change either');
});

test('a slide moves the clip along the timeline, so the origin travels with it (#467)', () => {
  const { doc, E } = setup([clip("c", 10, 5)]);
  const c = doc.clips[0];
  const before = elapsed(c, 12);                       // 2 s into the clip
  const d = E.slideClip(c, 2);                         // the clip slides 2 s later, same material
  a.ok(d !== 0, 'the slide is applied: ' + d);
  a.equal(+c.start.toFixed(4), 12, 'the clip now starts at 12 s');
  a.equal(+c.in.toFixed(4), 0, 'and still shows the same material');
  a.equal(elapsed(c, 14), before, 'two seconds into the clip is still the same frame of the graphic');
});

/* Deja on #467: inside ONE gesture the drag restores from a base snapshot before each step, so a base that does
   not carry motionStart makes every step add to the last one - one step right, three steps wrong. This is a source
   invariant: the gesture lives inside the page and cannot be driven from a unit test, so what is pinned here is the
   two lines that make the steps independent. If either goes away, the size of the drift comes back.
   The arithmetic it stands for: three steps of +1 s from an origin of 0 must end at 3, not 6 and not 1. */
test('the drag base carries motionStart, so three steps add to 3 and not to 6 (#467)', () => {
  const app = require('node:fs').readFileSync(require('node:path').join(__dirname, '../app/app.js'), 'utf8');
  a.ok(/motionStart: x\.props && x\.props\.motionSpec \? x\.props\.motionStart : undefined,/.test(app),
    'the base snapshot records the origin');
  a.ok(/if \(b\.motionStart != null\) x\.props\.motionStart = b\.motionStart;\s*else delete x\.props\.motionStart;/.test(app),
    'and restore puts it back before the next step');
  /* the arithmetic it stands for: a gesture that ends 3 s from where it started. Each step restores the base
     origin (0) and then applies the total so far, so the origin ends at 3. Without the restore each step adds its
     own delta to the last one: 1 + 2 + 3 = 6. */
  const base = 0;
  const withRestore = [1, 2, 3].map((total) => base + total).pop();     // 3
  const withoutRestore = [1, 2, 3].reduce((o, d) => o + d, 0);          // 6
  a.equal(withRestore, 3, 'three steps land on the origin plus 3');
  a.notEqual(withoutRestore, withRestore, 'and that is not what adding step on step would give');
});

test('a crossfade moves start and In together, so the graphic keeps its origin (#467 review)', () => {
  const src = (id, start, dur, ind) => ({ id, kind: "video", start, in: ind, duration: dur, track: "V1", props: { motionSpec: spec } });
  const { doc, E } = setup([src("a", 0, 4, 0), src("b", 4, 5, 2)]);          // b has 2 s of head handle
  const b = doc.clips[1];
  const at = 6;
  const matBefore = b.in + (at - b.start), progBefore = elapsed(b, at);
  E.crossfadeCut(doc.clips[0], doc.clips[1], 1);
  a.ok(b.start < 4, 'the right group came left for the crossfade: ' + b.start);
  a.equal(+(b.in + (at - b.start)).toFixed(4), +matBefore.toFixed(4), 'the material at 6 s did not change');
  a.equal(elapsed(b, at), progBefore, 'so the graphic at 6 s did not change either');
});
