/* motion.js — the declarative motion-graphic schema (#400).
 *
 * What is checked here, in the order the promises were made:
 *  1. a spec is data — nothing in it becomes code, and nothing is eval'd;
 *  2. bad parameters are refused with a readable sentence and nothing is drawn
 *     (no "fall back to the default" path: a subtly wrong graphic is worse than
 *      a refusal);
 *  3. the same spec at the same tick draws the same thing, twice over — compared
 *     as whole call lists, which is the pixel hash in a machine without canvas;
 *  4. time is integer ticks only. This file contains no seconds and no "/ 120000".
 */
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const M = require("../motion-schema");

const TICKS = 120000;   // the project's tick rate (#395); used to build fixtures, not to convert

/** A canvas stand-in that records what was asked of it. Two identical lists mean
 *  the frame is identical: every value that reaches the screen comes through here. */
function recorder() {
  const calls = [];
  const ctx = {
    fillStyle: "", strokeStyle: "", font: "", textBaseline: "", textAlign: "",
    fillRect: (x, y, w, h) => calls.push(["fillRect", x, y, w, h, ctx.fillStyle]),
    fillText: (s, x, y) => calls.push(["fillText", s, x, y, ctx.fillStyle, ctx.font, ctx.textBaseline]),
    save: () => calls.push(["save"]), restore: () => calls.push(["restore"]),
    setTransform: (a, b, c, d, e, f) => calls.push(["setTransform", a, b, c, d, e, f])
  };
  return { ctx, calls };
}

const blocks = (over = {}) => ({
  schema: "montclip.motion", version: 1, component: "blocks",
  params: { count: 5, x: 100, y: 600, w: 40, h: 200, gapX: 10, duration: 2 * TICKS, stagger: TICKS / 10, easing: "out", ...over }
});

const lowerThird = (over = {}) => ({
  schema: "montclip.motion", version: 1, component: "lowerThird",
  params: { text: "今天聊的是剪辑", x: 80, y: 800, w: 900, h: 120, fontPx: 48, duration: 3 * TICKS, inTicks: TICKS / 2, outTicks: TICKS / 2, slidePx: 200, easing: "out", ...over }
});

/* ── 1. data, not code ───────────────────────────────────────────────────── */

test("a spec cannot carry code: no parameter accepts a function, and none is evaluated", () => {
  const v = M.validate(blocks({ count: () => 5 }));
  assert.equal(v.ok, false);
  assert.match(M.describeErrors(v), /count: must be a whole number/);

  // A string that looks like an expression stays a string: text is drawn verbatim.
  const lt = lowerThird({ text: "alert(1)" });
  const { ctx, calls } = recorder();
  M.draw(ctx, lt, { ticks: TICKS, W: 1920, H: 1080 });
  assert.deepEqual(calls.filter((c) => c[0] === "fillText")[0][1], "alert(1)");
});

test("every parameter a component does not have is refused by name", () => {
  const v = M.validate(blocks({ evalScript: "1" }));
  assert.equal(v.ok, false);
  assert.match(M.describeErrors(v), /params\.evalScript: "evalScript" is not a parameter of blocks/);
});

/* ── 2. refusal is readable, and refusal paints nothing ──────────────────── */

test("a missing required parameter says which one, and nothing is drawn", () => {
  const spec = blocks();
  delete spec.params.count;
  const v = M.validate(spec);
  assert.equal(v.ok, false);
  assert.match(M.describeErrors(v), /params\.count: count is required/);

  const { ctx, calls } = recorder();
  const r = M.draw(ctx, spec, { ticks: TICKS, W: 1920, H: 1080 });
  assert.equal(r.drew, false);
  assert.equal(calls.length, 0, "a refused layer must not half-paint the frame");
});

test("out-of-range and malformed values are refused, not clamped", () => {
  for (const [patch, re] of [
    [{ count: 0 }, /count: must be between 1 and 64/],
    [{ count: 65 }, /count: must be between 1 and 64/],
    [{ count: 2.5 }, /count: must be a whole number/],
    [{ color: "red" }, /color: must be a #rrggbb colour/],
    [{ easing: "bounce" }, /easing: must be one of linear, in, out, inOut/],
    [{ w: -10 }, /w: must be between 1 and 100000/]
  ]) {
    const v = M.validate(blocks(patch));
    assert.equal(v.ok, false, JSON.stringify(patch));
    assert.match(M.describeErrors(v), re);
  }
});

test("a wrong schema or version is refused before any parameter is looked at", () => {
  const b = blocks();
  assert.match(M.describeErrors(M.validate({ ...b, schema: "other" })), /schema must be "montclip\.motion"/);
  assert.match(M.describeErrors(M.validate({ ...b, version: 2 })), /version must be 1/);
  assert.match(M.describeErrors(M.validate(null)), /must be an object/);
});

/* ── 3. the same tick draws the same frame ───────────────────────────────── */

test("drawing the same spec at the same tick twice gives the same calls", () => {
  for (const spec of [blocks(), lowerThird()]) {
    for (const frac of [0, 0.13, 0.5, 0.87, 1]) {
      const ticks = Math.round(spec.params.duration * frac);
      const a = recorder(), b = recorder();
      M.draw(a.ctx, spec, { ticks, W: 1920, H: 1080 });
      M.draw(b.ctx, spec, { ticks, W: 1920, H: 1080 });
      assert.deepEqual(a.calls, b.calls, `${spec.component} at ${ticks}`);
    }
  }
});

test("integers stay integers: no fractional pixel ever reaches the canvas", () => {
  const spec = blocks({ stagger: TICKS / 3 });   // deliberately not a whole tick
  for (let t = 0; t < spec.params.duration; t += 997) {
    const { ctx, calls } = recorder();
    M.draw(ctx, spec, { ticks: t, W: 1920, H: 1080 });
    for (const c of calls) for (const v of c.slice(1)) {
      assert.equal(typeof v !== "number" || Number.isInteger(v), true, `${spec.component} at ${t}: ${JSON.stringify(c)}`);
    }
  }
});

test("ease() is integer in, integer out, and 0 / 1000 are fixed points", () => {
  for (const k of M.EASINGS) {
    assert.equal(M.ease(k, 0), 0, k);
    assert.equal(M.ease(k, 1000), 1000, k);
    for (let p = 0; p <= 1000; p += 37) assert.equal(Number.isInteger(M.ease(k, p)), true, `${k} at ${p}`);
  }
  // out is monotonically non-decreasing: a bar never shrinks while growing
  let prev = -1;
  for (let p = 0; p <= 1000; p += 10) { const v = M.ease("out", p); assert.ok(v >= prev, `out at ${p}`); prev = v; }
});

/* ── 4. the layer's own life ─────────────────────────────────────────────── */

test("outside its life a layer draws nothing and says why", () => {
  const spec = lowerThird();                       // its life is exactly `duration`
  const { ctx, calls } = recorder();
  assert.equal(M.draw(ctx, spec, { ticks: -1, W: 1920, H: 1080 }).drew, false);
  const r = M.draw(ctx, spec, { ticks: spec.params.duration, W: 1920, H: 1080 });
  assert.equal(r.drew, false);
  assert.match(r.reason, /outside the layer's life/);
  assert.equal(calls.length, 0);
});

test("staggered bars outlive one bar's growth: the last bar still finishes", () => {
  const spec = blocks({ count: 4, duration: TICKS, stagger: TICKS / 2 });
  const life = spec.params.duration + spec.params.stagger * (spec.params.count - 1);
  // at `duration` the first bar is full but the last has not started growing yet
  const mid = recorder();
  assert.equal(M.draw(mid.ctx, spec, { ticks: spec.params.duration, W: 1920, H: 1080 }).drew, true);
  // the very last tick of the whole figure is still inside it, and the last bar has grown
  const last = recorder();
  assert.equal(M.draw(last.ctx, spec, { ticks: life - 1, W: 1920, H: 1080 }).drew, true);
  const bars = last.calls.filter((c) => c[0] === "fillRect");
  assert.equal(bars.length, 4, "all four bars are drawn at the end of the figure");
  assert.deepEqual(M.draw(last.ctx, spec, { ticks: life, W: 1920, H: 1080 }).drew, false);
});

test("startTicks shifts the layer, and does not change what is drawn relative to it", () => {
  const spec = lowerThird();
  const a = recorder(), b = recorder();
  M.draw(a.ctx, spec, { ticks: 2 * TICKS, W: 1920, H: 1080 });
  M.draw(b.ctx, spec, { ticks: 2 * TICKS + 5 * TICKS, startTicks: 5 * TICKS, W: 1920, H: 1080 });
  assert.deepEqual(a.calls, b.calls);
});

/* ── 5. no second time base ──────────────────────────────────────────────── */

test("this file holds no seconds conversion of its own", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "motion-schema.js"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /120000/, "the tick rate belongs to #395, not here");
  assert.doesNotMatch(code, /\btoTicks\b|\bfromTicks\b/, "conversion is the caller's job");
});

/* ── 6. the mount point: one subtraction, in ticks, at the seam ───────────── */

test("drawLayer takes ticks and does the layer-relative subtraction itself", () => {
  const spec = lowerThird();
  const a = recorder(), b = recorder();
  // two seconds into the clip, from two different clip starts
  M.drawLayer(a.ctx, spec, { nowTicks: 2 * TICKS, clipStartTicks: 0, W: 1920, H: 1080 });
  M.drawLayer(b.ctx, spec, { nowTicks: 9 * TICKS, clipStartTicks: 7 * TICKS, W: 1920, H: 1080 });
  assert.deepEqual(a.calls, b.calls);
  assert.ok(a.calls.length > 0);
});

test("drawLayer refuses anything that is not whole ticks, instead of rounding it", () => {
  const spec = blocks();
  const { ctx, calls } = recorder();
  const r = M.drawLayer(ctx, spec, { nowTicks: 1.5, clipStartTicks: 0, W: 1920, H: 1080 });
  assert.equal(r.drew, false);
  assert.match(r.reason, /integer ticks/);
  assert.equal(calls.length, 0);

  const r2 = M.drawLayer(ctx, spec, { nowTicks: NaN, clipStartTicks: 0, W: 1920, H: 1080 });
  assert.equal(r2.drew, false);
  assert.equal(calls.length, 0);
});

test("a layer that has not started yet draws nothing, and says so", () => {
  const spec = blocks();
  const { ctx, calls } = recorder();
  const r = M.drawLayer(ctx, spec, { nowTicks: 5 * TICKS, clipStartTicks: 9 * TICKS, W: 1920, H: 1080 });
  assert.equal(r.drew, false);
  assert.match(r.reason, /outside the layer's life/);
  assert.equal(calls.length, 0);
});

/* ── 7. the graphic's own coordinate system ───────────────────────────────── */

test("the graphic sets an identity transform, so the caller's transform cannot move it", () => {
  const spec = blocks();
  const { ctx, calls } = recorder();
  M.draw(ctx, spec, { ticks: TICKS, W: 1920, H: 1080 });
  assert.deepEqual(calls[0], ["save"]);
  assert.deepEqual(calls[1], ["setTransform", 1, 0, 0, 1, 0, 0], "the first thing it does is fix the origin");
  assert.equal(calls[calls.length - 1][0], "restore", "and it puts the caller's state back");
  const fills = calls.filter((c) => c[0] === "fillRect");
  assert.ok(fills.length > 0);
  for (const c of fills) for (let i = 1; i <= 4; i++) assert.equal(Number.isInteger(c[i]), true, JSON.stringify(c));
});

test("x/y are top-left canvas pixels: the same spec lands on the same pixels whatever the caller's transform", () => {
  const spec = lowerThird();
  const a = recorder(), b = recorder();
  M.draw(a.ctx, spec, { ticks: TICKS, W: 1920, H: 1080 });
  // a caller that had translated its context to the centre, as the editor does
  b.ctx.save(); b.ctx.setTransform(1, 0, 0, 1, 1920 / 2, 1080 / 2);
  M.draw(b.ctx, spec, { ticks: TICKS, W: 1920, H: 1080 });
  b.ctx.restore();
  const fillsA = a.calls.filter((c) => c[0] === "fillRect");
  const fillsB = b.calls.filter((c) => c[0] === "fillRect");
  assert.deepEqual(fillsA, fillsB);
});

/* ── 8. what a spec may be ───────────────────────────────────────────────── */

test("a params object cannot borrow its values from a prototype", () => {
  const inherited = Object.create({ count: 5 });
  inherited.x = 10; inherited.y = 10; inherited.w = 10; inherited.h = 10; inherited.duration = TICKS;
  const v = M.validate({ schema: "montclip.motion", version: 1, component: "blocks", params: inherited });
  assert.equal(v.ok, false);
  assert.match(M.describeErrors(v), /params: params must be a plain object/);

  const { ctx, calls } = recorder();
  const r = M.draw(ctx, { schema: "montclip.motion", version: 1, component: "blocks", params: inherited }, { ticks: 1, W: 100, H: 100 });
  assert.equal(r.drew, false);
  assert.equal(calls.length, 0);
});

test("dangerous keys are refused by name, not silently accepted", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const params = JSON.parse(`{"count":5,"x":0,"y":0,"w":1,"h":1,"duration":10,${JSON.stringify(key)}:{"polluted":true}}`);
    const v = M.validate({ schema: "montclip.motion", version: 1, component: "blocks", params });
    assert.equal(v.ok, false, key);
  }
});

test("a lower third reads from its own left edge, whatever the caller's text alignment", () => {
  const spec = lowerThird();
  for (const align of ["center", "right", "start"]) {
    const { ctx, calls } = recorder();
    ctx.textAlign = align;
    M.draw(ctx, spec, { ticks: TICKS, W: 1920, H: 1080 });
    const text = calls.find((c) => c[0] === "fillText");
    assert.ok(text, "the text is drawn");
    assert.equal(ctx.textAlign, "left", "the component sets its own alignment (" + align + ")");
  }
});

test("the component table is plain data: only our own keys, no inherited names", () => {
  assert.deepEqual(Object.getOwnPropertyNames(M.COMPONENTS).sort(), ["blocks", "lowerThird"]);
  assert.equal(Object.getPrototypeOf(M.COMPONENTS), Object.prototype, "no exotic prototype to inherit from");
  for (const name of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(M.COMPONENTS, name), false, name + " is not a component");
  }
});

test("a component name must be one of ours, not something the prototype chain offers", () => {
  for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
    const spec = { schema: "montclip.motion", version: 1, component: name, params: {} };
    const v = M.validate(spec);
    assert.equal(v.ok, false, "component " + name);
    assert.match(M.describeErrors(v), /unknown component/, "component " + name);

    const { ctx, calls } = recorder();
    const r = M.draw(ctx, spec, { ticks: 1, W: 100, H: 100 });
    assert.equal(r.drew, false, "draw " + name);
    assert.equal(calls.length, 0, "nothing painted for " + name);
  }
});
