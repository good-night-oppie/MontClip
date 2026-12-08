'use strict';
/* #467: the page called EDIT methods as if they lived on the module (MontClipEdit.shiftMotionOrigin), which is
   undefined - a TypeError at runtime that a text-only assertion cannot see, and that the VV run saw as "the clip
   does not move at all". This test loads the module and the instance for real: every MontClipEdit.X the page uses
   must exist on the module, and every EDIT.X it calls for the motion origin must exist on the instance. */
const test = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Edit = require('../edit-ops');

const app = fs.readFileSync(path.join(__dirname, '../app/app.js'), 'utf8');
const instance = Edit.forDoc({ clips: [], tracks: [{ id: 'V1', kind: 'video' }], settings: {} });

test('every MontClipEdit.X the page uses really exists on the module (#467)', () => {
  const used = [...new Set([...app.matchAll(/MontClipEdit\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))];
  a.ok(used.length > 0, 'the page uses the module');
  const missing = used.filter((n) => Edit[n] === undefined);
  a.deepEqual(missing, [], 'nothing is called on the module that the module does not export: ' + missing.join(', '));
});

test('the motion-origin helpers are EDIT instance methods, and the page calls them that way (#467)', () => {
  a.equal(typeof instance.shiftMotionOrigin, 'function', 'shiftMotionOrigin is an instance method');
  a.equal(typeof instance.markMotionOrigin, 'function', 'markMotionOrigin is an instance method');
  a.equal(Edit.shiftMotionOrigin, undefined, 'and NOT on the module - the mistake this guards against');
  a.ok(!/MontClipEdit\.(shift|mark)MotionOrigin/.test(app), 'the page does not call them on the module');
  a.ok(/EDIT\.shiftMotionOrigin\(/.test(app), 'it calls shiftMotionOrigin on EDIT');
  a.ok(/EDIT\.markMotionOrigin\(/.test(app), 'it calls markMotionOrigin on EDIT');
});

test('the two paths Deja named can run the helper on a real clip (#467)', () => {
  const doc = { clips: [{ id: 'c', kind: 'video', track: 'V1', start: 10, in: 0, duration: 5, props: { motionSpec: { blocks: [] } } }], tracks: [{ id: 'V1', kind: 'video' }], settings: {} };
  const E = Edit.forDoc(doc);
  a.doesNotThrow(() => E.shiftMotionOrigin(doc.clips[0], 2), 'shiftMotionOrigin runs');
  a.equal(doc.clips[0].props.motionStart, 12, 'and it moved the origin');
  a.doesNotThrow(() => E.markMotionOrigin(doc.clips[0]), 'markMotionOrigin runs');
});
