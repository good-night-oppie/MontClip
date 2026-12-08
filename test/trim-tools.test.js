/* Ripple, roll, slip and slide trims plus range Lift / Extract — the trim-tool
   ops in app.js, run against the stubbed timeline from timeline-sandbox.js
   Every op takes a requested delta and returns the delta it applied (clamped
   to source media, MIN_DUR and free room) or a refusal string. */
"Buse strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { world, clip, MIN_DUR } = require("./timeline-sandbox");

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: expected ${b}, got ${a}`);

/* Three back-to-back shots on V1, each with a linked stem on A1:
   A [0,3) in 0 · B [3,6) in 10 · C [6,9) in 20. */
function reel(extra = {}) {
  const shot = (tag, start, inn) => [
    clip(tag, "V1", start, 3, { in: inn, linkGroup: "g" + tag }),
    clip(tag.toLowerCase(), "A1", start, 3, { in: inn, linkGroup: "g" + tag }),
  ];
  return world({ clips: [...shot("A", 0, 0), ...shot("B", 3, 10), ...shot("C", 6, 20)], ...extra });
}

/* ── Ripple ────────────────────────────────────────────────── */

test("ripple on a tail shortens the clip and pulls everything after it left", () => {
  const w = reel();
  assert.equal(w.rippleTrim(w.byId("A"), "out", -1), "");  // clamped to 3s of source
  near(w.byId("A").duration, 2);
  near(w.byId("B").start, 2, "B pulled left");
  near(w.byId("b").start, 2, "linked stem follows");
  isolate();
});

