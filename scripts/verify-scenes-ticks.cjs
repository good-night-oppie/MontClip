#!/usr/bin/env node
"use strict";
/* Verify the integer time contract of montclip.scenes (#395): frame number → ticks → frame number
 * at 120000 ticks a second, and a multi-sequence package round trip.
 *
 * The expectations are written out here and derived with BigInt fractions from the rate's own
 * numerator and denominator — never from the functions under test. Those functions are called only
 * to produce the value being checked:
 *
 *   scenes.ticksPerFrame(rate)   scenes.frameTicks(frame, rate)   scenes.frameOf(ticks, rate)
 *   scenes.toTicks(seconds)      scenes.fromTicks(ticks)          scenes.exportScenes / importScenes
 *
 * Run:  node scripts/verify-scenes-ticks.cjs
 *
 * Per frame rate it reports the sample count, the largest tick and frame deviation from the
 * independent expectation, and the number of failures. The round trip part builds a 7-sequence
 * project, exports it, imports the package and exports again, comparing every cut point's ticks.
 * The same project is saved, imported and reopened through the real editor server in
 * test/scenes.test.js ("a 7-sequence project keeps every cut point through save, import and a
 * server restart"): a test harness may talk to the server; this script never leaves the process.
 * Exit code 1 when anything fails. */

const S = require("../scenes");

const TICKS = 120000;

/* The spec's table, hard-coded. `per` is checked below against a second, independent route
   (120000 × den / num in BigInt) so neither number can quietly follow the code under test. */
const RATES = [
  { name: "24", num: 24, den: 1, per: 5000, project: 24 },
  { name: "25", num: 25, den: 1, per: 4800, project: 25 },
  { name: "30", num: 30, den: 1, per: 4000, project: 30 },
  { name: "30000/1001", num: 30000, den: 1001, per: 4004, project: 29.97 },
  { name: "60000/1001", num: 60000, den: 1001, per: 2002, project: 59.94 },
];

const problems = [];
const fail = (msg) => problems.push(msg);
const fmt = (n) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(6))));
const seqId = (r) => "seq_" + r.name.replace(/[^0-9]/g, "_");

/** Frames sampled for one rate: 0, 1, 2, adjacent cut points, and positions hours out. */
function framesFor(r) {
  const perSecond = r.num / r.den;
  const out = new Set([0, 1, 2, 3]);
  // adjacent cut points where a cut is likely in real footage (8 s and 30 s, and 1 h)
  for (const t of [8, 30, 3600]) {
    const f = Math.floor(t * perSecond);
    out.add(f);
    out.add(f + 1);
    out.add(f - 1);
  }
  // a long position: three hours in, and the far end of a three-hour recording
  out.add(Math.floor(3 * 3600 * perSecond));
  out.add(Math.floor(3 * 3600 * perSecond) - 1);
  return [...out].filter((f) => f >= 0).sort((a, b) => a - b);
}

/** The independent expectation: whole ticks per frame from the rate's fraction, then frame × that. */
function expectedPerFrame(r) {
  const scaled = BigInt(TICKS) * BigInt(r.den);
  if (scaled % BigInt(r.num) !== BigInt(0)) throw new Error(`${r.name}: one frame is not a whole number of ticks`);
  return scaled / BigInt(r.num);
}

console.log("montclip.scenes integer time contract (#395)");
console.log(`head: ${head()}`);
console.log(`module: ${require.resolve("../scenes")}`);
console.log("");
console.log("frame number → ticks → frame number, 120000 ticks a second");
console.log("| rate | ticks/frame (spec) | ticks/frame (BigInt) | samples | max tick deviation | max frame deviation | frame→tick→frame failures | tick→second→tick failures | frameTicks/ticksPerFrame failures |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");

for (const r of RATES) {
  const rate = `${r.num}/${r.den}`;
  const independentPer = expectedPerFrame(r);
  // both independent numbers must agree before they are used as the expectation
  if (independentPer !== BigInt(r.per)) { fail(`${r.name}: the spec table says ${r.per} but 120000×${r.den}/${r.num} is ${independentPer}`); continue; }
  // ticksPerFrame may take the rate as an integer, a "num/den" string, [num,den] or {num,den}
  const forms = r.den === 1 ? [r.num, rate, [r.num, r.den], { num: r.num, den: r.den }] : [rate, [r.num, r.den], { num: r.num, den: r.den }];
  let perFailures = 0;
  for (const form of forms) if (Number(S.ticksPerFrame(form)) !== r.per) perFailures++;

  const frames = framesFor(r);
  let maxTickDev = 0, maxFrameDev = 0, frameFailures = 0, tickFailures = 0;

  for (const frame of frames) {
    const expectedTicks = BigInt(frame) * BigInt(r.per);
    // 1. frame number → ticks
    const ticks = S.frameTicks(frame, rate);
    const tickDev = BigInt(ticks) >= expectedTicks ? BigInt(ticks) - expectedTicks : expectedTicks - BigInt(ticks);
    if (tickDev > BigInt(0)) frameFailures++;
    if (Number(tickDev) > maxTickDev) maxTickDev = Number(tickDev);
    const frameDev = Number(tickDev) / r.per;
    if (frameDev > maxFrameDev) maxFrameDev = frameDev;

    // 2. ticks → frame number (and the boundary flag)
    const back = S.frameOf(ticks, rate);
    if (back.frame !== frame || back.onFrame !== true) frameFailures++;

    // 3. a tick one short of the boundary is not on a frame, and belongs to the frame before
    if (ticks > 0) {
      const before = S.frameOf(ticks - 1, rate);
      if (before.frame !== frame - 1 || before.onFrame !== false) frameFailures++;
    }

    // 4. ticks → seconds → ticks keeps every tick (this is what the project stores)
    if (Number(S.toTicks(S.fromTicks(ticks))) !== ticks) tickFailures++;
  }

  console.log(`| ${r.name} | ${r.per} | ${independentPer} | ${frames.length} | ${fmt(maxTickDev)} tick | ${fmt(maxFrameDev)} frame | ${frameFailures} | ${tickFailures} | ${perFailures} |`);
  if (perFailures) fail(`${r.name}: ticksPerFrame disagrees with ${r.per} for ${perFailures} input form(s)`);
  if (frameFailures) fail(`${r.name}: ${frameFailures} frame→tick→frame failure(s)`);
  if (tickFailures) fail(`${r.name}: ${tickFailures} tick→second→tick failure(s)`);
}

/* ---- a multi-sequence project, exported and imported ----
   Seven sequences, their cut points placed on each rate's frame boundaries straight from the
   independent table above. Export → import → export must give back every tick. */

const frames30 = framesFor(RATES[2]);
const secs = (frame, per) => Number(BigInt(frame) * BigInt(per)) / TICKS;   // plain arithmetic, not toTicks
const doc = {
  revision: 1, name: "verify 395", width: 1920, height: 1080, fps: 30,
  media: [
    { id: "m_a", name: "a.mp4", kind: "video", src: "/media/a.mp4", duration: 3 * 3600, size: 11, sha256: "aa" },
    { id: "m_a2", name: "a.mp4", kind: "video", src: "/media/a2.mp4", duration: 3 * 3600, size: 12, sha256: "bb" },
  ],
  clips: frames30.map((f, i) => ({ id: "c" + i, kind: "video", track: "V1", mediaId: i % 2 ? "m_a2" : "m_a",
    start: secs(f, 4000), in: 0, duration: secs(2, 4000) })),
  markers: [{ t: secs(10, 4000), label: "cue" }],
  inPoint: secs(1, 4000), outPoint: secs(3, 4000),
  sequences: [
    { id: "main", name: "Main" },
    // the same frames as main, so the two sequences must agree tick for tick
    { id: "highlights", name: "Highlights", width: 1080, height: 1920, fps: 30,
      clips: frames30.map((f, i) => ({ id: "h" + i, kind: "video", mediaId: "m_a", start: secs(f, 4000), in: 0, duration: secs(1, 4000) })) },
    // one sequence per rate, its clips on that rate's frame boundaries
    ...RATES.map((r) => ({
      id: seqId(r), name: `Rate ${r.name}`, fps: r.project,
      clips: framesFor(r).map((f, i) => ({ id: `${seqId(r)}_${i}`, kind: "video", mediaId: "m_a", start: secs(f, r.per), in: 0, duration: secs(1, r.per) })),
    })),
  ],
};

const tickMap = (pkg) => {
  const m = new Map();
  for (const seq of pkg.sequences) {
    for (const c of seq.clips || []) m.set(`${seq.id}/${c.id}`, [c.startTicks, c.inTicks === undefined ? null : c.inTicks, c.durationTicks]);
    m.set(`${seq.id}/duration`, [seq.durationTicks]);
  }
  return m;
};
const diffMaps = (a, b) => {
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) if (JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k))) out.push(`${k}: ${JSON.stringify(a.get(k))} → ${JSON.stringify(b.get(k))}`);
  return out;
};

console.log("");
console.log("multi-sequence package round trip (exportScenes → importScenes → exportScenes)");
try {
  const first = S.exportScenes(doc);
  const firstMap = tickMap(first);
  const imported = S.importScenes(JSON.parse(JSON.stringify(first)));
  const second = S.exportScenes(imported.document);
  const differences = diffMaps(firstMap, tickMap(second));
  if (differences.length) fail(`export → import → export changed ${differences.length} tick(s): ${differences.slice(0, 5).join("; ")}`);

  // cross-sequence: the same frame number is the same tick in main and highlights
  const main = first.sequences.find((x) => x.id === "main").clips.map((c) => c.startTicks);
  const hi = first.sequences.find((x) => x.id === "highlights").clips.map((c) => c.startTicks);
  if (JSON.stringify(main) !== JSON.stringify(hi)) fail("main and highlights disagree on a frame's tick");

  // each rate's sequence keeps its own frame boundaries, and its own independent ticks
  for (const r of RATES) {
    const seq = first.sequences.find((x) => x.id === seqId(r));
    if (!seq) { fail(`${r.name}: no sequence in the package`); continue; }
    const frames = framesFor(r);
    if (seq.clips.length !== frames.length) fail(`${r.name}: ${seq.clips.length} clips for ${frames.length} frames`);
    frames.forEach((f, i) => {
      const expected = BigInt(f) * BigInt(r.per);
      if (BigInt(seq.clips[i].startTicks) !== expected) fail(`${r.name}: frame ${f} is ${seq.clips[i].startTicks}, expected ${expected}`);
    });
  }

  console.log(`  sequences: ${first.sequences.length}, cut points compared: ${firstMap.size}, packages: 3`);
  console.log(`  export → import → export differences: ${differences.length}`);
} catch (e) {
  fail(`round trip: ${e && e.message ? e.message : e}`);
}

console.log("");
if (problems.length) { console.log(`FAILED — ${problems.length} problem(s):`); for (const p of problems) console.log("  - " + p); process.exitCode = 1; }
else console.log("PASSED — every frame rate and the multi-sequence round trip match the independent expectation.");

function head() {
  try {
    return require("node:child_process").spawnSync("git", ["rev-parse", "HEAD"], { cwd: __dirname + "/..", encoding: "utf8" }).stdout.trim();
  } catch { return "unknown"; }
}
