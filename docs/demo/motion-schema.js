/* motion-schema.js — declarative motion graphics (#400).
 *
 * Not the same file as motion.js, and the names are close enough to be confused: motion.js holds shapes, keyframes
 * and parenting (the transform model); this file holds a declarative spec, its refusal rules and the components that
 * draw from it. They do not import each other. Merging them is a separate decision and needs its own issue: half of
 * each, edited by two people, is worse than two files that say what they are.
 *
 * A motion graphic is data, never code: a JSON object naming a component and its
 * parameters. Nothing here is eval'd, and there is no string that becomes a
 * function — a spec can only describe, it cannot do.
 *
 * Time is integer ticks, like the rest of the project (#395: 120000 ticks per
 * second). This file writes no seconds conversion of its own: the caller hands in
 * ticks, and every number below stays an integer until the last rounding at the
 * pixel edge, so the same spec at the same tick draws the same thing every time.
 *
 * Determinism is a promise, not a hope: no Date, no Math.random, no floating
 * accumulation across frames. Two draws at tick t produce the same call list.
 */
"use strict";

const SCHEMA = "montclip.motion";
const VERSION = 1;

const MAX_TEXT = 200;
const MAX_BLOCKS = 64;

const EASINGS = ["linear", "in", "out", "inOut"];

/* Easing on a 0..1000 progress, integer in and integer out. Written as integer
   arithmetic on purpose: x*(2-x) for "out" has no float rounding to differ between
   engines or runs. */
function ease(kind, p1000) {
  const p = clampInt(p1000, 0, 1000);
  switch (kind) {
    case "in": return (p * p) / 1000 | 0;
    case "out": { const x = 1000 - p; return 1000 - ((x * x) / 1000 | 0); }
    case "inOut": return p < 500 ? ((p * p) / 500) | 0 : 1000 - (((1000 - p) * (1000 - p)) / 500 | 0);
    default: return p;
  }
}

function clampInt(v, lo, hi) {
  const n = Math.round(v);
  return n < lo ? lo : n > hi ? hi : n;
}

/* ── components ──────────────────────────────────────────────────────────────
 * Each component owns: the parameter contract it accepts, and draw(ctx, p, env)
 * where p is those parameters already resolved. A component never reads state,
 * the clock or the module scope — the same p and env must give the same drawing.
 */
const COMPONENTS = {
  /* blocks: `count` bars that grow in one after another, then hold. The one
     component whose whole point is "geometry from numbers". */
  blocks: {
    params: {
      count: { type: "int", min: 1, max: MAX_BLOCKS, required: true },
      x: { type: "int", min: -100000, max: 100000, required: true },
      y: { type: "int", min: -100000, max: 100000, required: true },
      w: { type: "int", min: 1, max: 100000, required: true },
      h: { type: "int", min: 1, max: 100000, required: true },
      gapX: { type: "int", min: 0, max: 10000, default: 0 },
      color: { type: "color", default: "#ffffff" },
      duration: { type: "int", min: 1, required: true },   // ticks
      stagger: { type: "int", min: 0, default: 0 },        // ticks between bars
      easing: { type: "enum", values: EASINGS, default: "out" }
    },
    /* Every bar grows for `duration`, and they start `stagger` apart, so the whole figure lives longer than one
       bar's growth: the last bar has not finished when the first one has. Life is that sum, not `duration`. */
    life(resolved) {
      return resolved.duration + resolved.stagger * (resolved.count - 1);
    },
    draw(ctx, p, env) {
      const total = p.count;
      for (let i = 0; i < total; i++) {
        const began = p.stagger * i;
        const p1000 = p.duration <= 0 ? 1000 : clampInt((env.elapsed - began) * 1000 / p.duration, 0, 1000);
        if (p1000 <= 0) continue;                     // not started: draw nothing, not a zero-height bar
        const grown = ease(p.easing, p1000);
        const barH = Math.max(1, (p.h * grown / 1000) | 0);
        const barX = p.x + i * (p.w + p.gapX);
        ctx.fillStyle = p.color;
        ctx.fillRect(barX, p.y + (p.h - barH), p.w, barH);   // grows upward from the baseline
      }
    }
  },

  /* lowerThird: a caption bar that slides in, holds, then slides out. Text is
     drawn as-is: this component measures nothing, so a font difference can move
     the glyphs but never the box, the timing or the number of calls. */
  lowerThird: {
    params: {
      text: { type: "text", max: MAX_TEXT, required: true },
      x: { type: "int", min: -100000, max: 100000, required: true },
      y: { type: "int", min: -100000, max: 100000, required: true },
      w: { type: "int", min: 1, max: 100000, required: true },
      h: { type: "int", min: 1, max: 10000, required: true },
      fontPx: { type: "int", min: 1, max: 400, default: 28 },
      color: { type: "color", default: "#ffffff" },
      background: { type: "color", default: "#000000" },
      duration: { type: "int", min: 1, required: true },   // ticks, whole life
      inTicks: { type: "int", min: 0, default: 0 },
      outTicks: { type: "int", min: 0, default: 0 },
      slidePx: { type: "int", min: 0, max: 10000, default: 0 },
      easing: { type: "enum", values: EASINGS, default: "out" }
    },
    draw(ctx, p, env) {
      const outStart = p.duration - p.outTicks;
      let offset = 0;
      if (p.inTicks > 0 && env.elapsed < p.inTicks) {
        const k = ease(p.easing, env.elapsed * 1000 / p.inTicks);
        offset = -((p.slidePx * (1000 - k)) / 1000) | 0;
      } else if (p.outTicks > 0 && env.elapsed >= outStart) {
        const k = ease(p.easing, (env.elapsed - outStart) * 1000 / p.outTicks);
        offset = (p.slidePx * k) / 1000 | 0;
      }
      const bx = p.x + offset;
      ctx.fillStyle = p.background;
      ctx.fillRect(bx, p.y, p.w, p.h);
      ctx.fillStyle = p.color;
      ctx.font = p.fontPx + "px sans-serif";
      /* The editor's context may carry any textAlign from its last label; a lower third always reads from its own
         left edge, or a long title runs backwards out of the bar. */
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(p.text, bx + Math.max(0, (p.fontPx / 2) | 0), p.y + ((p.h / 2) | 0));
    }
  }
};

/* ── validation ──────────────────────────────────────────────────────────────
 * A bad spec is refused with a sentence a person can act on, and nothing is
 * drawn. There is no "use the default instead" path: a wrong number in a spec
 * would otherwise show up as a graphic that is subtly off, which nobody finds.
 * Returns {ok:true, spec} or {ok:false, errors:[{path, message}]}.
 */
function validate(spec) {
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, errors: [{ path: "", message: "a motion graphic must be an object" }] };
  }
  if (spec.schema !== SCHEMA) fail("schema", `schema must be "${SCHEMA}"`);
  if (spec.version !== VERSION) fail("version", `version must be ${VERSION}`);
  /* A component name is a key of our own table, never something inherited: `toString`, `constructor`, `valueOf` and
     `hasOwnProperty` are all reachable through the prototype chain, and a name that resolves to one of those would
     put a host function where a component draw() is expected. */
  const comp = Object.prototype.hasOwnProperty.call(COMPONENTS, spec.component) ? COMPONENTS[spec.component] : undefined;
  if (!spec.component) fail("component", "component is required");
  else if (!comp) fail("component", `unknown component "${spec.component}" (known: ${Object.keys(COMPONENTS).join(", ")})`);
  const params = spec.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    fail("params", "params must be an object");
    return { ok: false, errors };
  }
  if (comp) {
    const allowed = comp.params;
    /* Only own keys of a plain object count. A prototype would let `params` inherit a value for a parameter it never
       declared (or inherit on its way past this loop), which is the same hole as a code-string spec: what looks like
       data would decide what gets drawn. */
    const proto = Object.getPrototypeOf(params);
    if (proto !== Object.prototype && proto !== null) {
      fail("params", "params must be a plain object, not an object with a prototype");
      return { ok: false, errors };
    }
    for (const key of Object.keys(params)) {
      if (!Object.prototype.hasOwnProperty.call(allowed, key)) {
        fail("params." + key, `"${key}" is not a parameter of ${spec.component}`);
      }
    }
    const resolved = {};
    for (const [key, rule] of Object.entries(allowed)) {
      const raw = Object.prototype.hasOwnProperty.call(params, key) ? params[key] : undefined;
      if (raw === undefined) {
        if (rule.required) { fail("params." + key, `${key} is required`); continue; }
        resolved[key] = rule.default;
        continue;
      }
      const bad = checkValue(rule, raw);
      if (bad) fail("params." + key, bad);
      else resolved[key] = raw;
    }
    if (!errors.length) return { ok: true, spec, resolved };
  }
  return { ok: false, errors };
}

function checkValue(rule, v) {
  if (rule.type === "int") {
    if (typeof v !== "number" || !Number.isSafeInteger(v)) return "must be a whole number";
    if (v < rule.min || v > rule.max) return `must be between ${rule.min} and ${rule.max}`;
    return null;
  }
  if (rule.type === "text") {
    if (typeof v !== "string") return "must be a string";
    if (!v.length) return "must not be empty";
    if (v.length > rule.max) return `must be at most ${rule.max} characters`;
    return null;
  }
  if (rule.type === "color") {
    return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? null : "must be a #rrggbb colour";
  }
  if (rule.type === "enum") {
    return rule.values.includes(v) ? null : `must be one of ${rule.values.join(", ")}`;
  }
  return "has an unknown rule";
}

/* A one-line human summary of the first problem — what a toast or a log line shows. */
function describeErrors(result) {
  if (result.ok) return "";
  const e = result.errors[0];
  return (e.path ? e.path + ": " : "") + e.message + (result.errors.length > 1 ? ` (and ${result.errors.length - 1} more)` : "");
}

/* ── the mount point ──────────────────────────────────────────────────────
 * drawLayer is the whole contract between a timeline clip and this file: the clip
 * passes its start and the current time, both integer ticks from scenes.js
 * (toTicks), and everything else stays here. Subtracting is the only arithmetic
 * the caller does, so a second time base cannot creep in at the seam.
 */
function drawLayer(ctx, spec, env) {
  const now = env.nowTicks, start = env.clipStartTicks;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(start)) {
    return { drew: false, reason: "layer time must be integer ticks" };
  }
  return draw(ctx, spec, { ticks: now - start, startTicks: 0, W: env.W, H: env.H });
}

/* ── draw ───────────────────────────────────────────────────────────────
 * draw(ctx, spec, env) where env = {ticks, startTicks, W, H}. Returns true when it
 * drew, false when it refused. Refusal never throws and never touches ctx, so a
 * broken layer cannot half-paint a frame and cannot take the export down.
 */
function draw(ctx, spec, env) {
  const v = validate(spec);
  if (!v.ok) return { drew: false, reason: describeErrors(v) };
  const elapsed = Math.round(env.ticks - (env.startTicks || 0));
  const life = typeof COMPONENTS[spec.component].life === "function"
    ? COMPONENTS[spec.component].life(v.resolved)
    : v.resolved.duration;
  if (elapsed < 0 || elapsed >= life) return { drew: false, reason: "outside the layer's life" };
  /* The spec's x/y are canvas pixels from the top-left corner, always. The canvas may arrive here with any
     transform the caller was using (the editor centres its context on the frame), so the graphic sets its own
     identity transform: the same spec lands on the same pixels in a test, a preview and an export. Position is the
     spec's business; opacity, blend and clipping stay the caller's. */
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  try {
    COMPONENTS[spec.component].draw(ctx, v.resolved, { elapsed, W: env.W, H: env.H });
  } finally {
    ctx.restore();
  }
  return { drew: true };
}

/* One object, two loaders: require() in tests and the app's script tag in the window.
   No behaviour depends on which one is in use. */
const API = { SCHEMA, VERSION, COMPONENTS, ease, validate, describeErrors, draw, drawLayer, EASINGS };
if (typeof module === "object" && module.exports) module.exports = API;
else (typeof self !== "undefined" ? self : this).MotionSchema = API;
