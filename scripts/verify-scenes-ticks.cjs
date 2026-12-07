#!/usr/bin/env node
"use strict";
/* Verify the integer time contract of montclip.scenes (#395) before a PR: frame number → ticks →
 * frame number at 120000 ticks a second, and a multi-sequence save / reopen round trip.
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
 * independent expectation, and the number of failures. The save / reopen part starts the real
 * server on a throwaway data folder, exports the multi-sequence project, imports the package,
 * restarts the server and exports again. Exit code 1 when anything fails. */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const { spawn, spawnSync } = require("node:child_process");
const S = require("../scenes");

const ROOT = path.join(__dirname, "..");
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

/* ---- a multi-sequence project saved and reopened ----
   The real server exports the project, the package is imported, the server restarts, and the
   project is exported again: every cut point must come back on the same tick. */

const frames30 = framesFor(RATES[2]);
const doc = {
  revision: 1, name: "verify 395", width: 1920, height: 1080, fps: 30,
  media: [
    { id: "m_a", name: "a.mp4", kind: "video", src: "/media/a.mp4", duration: 3 * 3600, size: 11, sha256: "aa" },
    { id: "m_a2", name: "a.mp4", kind: "video", src: "/media/a2.mp4", duration: 3 * 3600, size: 12, sha256: "bb" },
  ],
  clips: frames30.map((f, i) => ({ id: "c" + i, kind: "video", track: "V1", mediaId: i % 2 ? "m_a2" : "m_a",
    start: Number(BigInt(f) * BigInt(4000)) / TICKS, in: 0, duration: Number(BigInt(2) * BigInt(4000)) / TICKS })),
  markers: [{ t: Number(BigInt(10) * BigInt(4000)) / TICKS, label: "cue" }],
  inPoint: Number(BigInt(1) * BigInt(4000)) / TICKS, outPoint: Number(BigInt(3) * BigInt(4000)) / TICKS,
  sequences: [
    { id: "main", name: "Main" },
    // the same frames as main, so the two sequences must agree tick for tick
    { id: "highlights", name: "Highlights", width: 1080, height: 1920, fps: 30,
      clips: frames30.map((f, i) => ({ id: "h" + i, kind: "video", mediaId: "m_a",
        start: Number(BigInt(f) * BigInt(4000)) / TICKS, in: 0, duration: Number(BigInt(1) * BigInt(4000)) / TICKS })) },
    // one sequence per rate, its clips on that rate's frame boundaries
    ...RATES.map((r) => ({
      id: "seq_" + r.name.replace(/[^0-9]/g, "_"), name: `Rate ${r.name}`, fps: r.project,
      clips: framesFor(r).map((f, i) => ({ id: `r_${r.name.replace(/[^0-9]/g, "_")}_${i}`, kind: "video", mediaId: "m_a",
        start: Number(BigInt(f) * BigInt(r.per)) / TICKS, in: 0, duration: Number(BigInt(1) * BigInt(r.per)) / TICKS })),
    })),
  ],
};

const tickMap = (pkg) => {
  const m = new Map();
  for (const seq of pkg.sequences) for (const c of seq.clips || []) {
    m.set(`${seq.id}/${c.id}`, [c.startTicks, c.inTicks === undefined ? null : c.inTicks, c.durationTicks]);
  }
  for (const seq of pkg.sequences) m.set(`${seq.id}/duration`, [seq.durationTicks]);
  return m;
};
const diffMaps = (a, b) => {
  const keys = new Set([...a.keys(), ...b.keys()]);
  const out = [];
  for (const k of keys) if (JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k))) out.push(`${k}: ${JSON.stringify(a.get(k))} → ${JSON.stringify(b.get(k))}`);
  return out;
};

/** One request to the editor server on this computer. `host` is a literal loopback address: this
 *  script never talks to anything else (the PR outbound scan reads it that way too). */
function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method,
      headers: { "Content-Type": "application/json", ...(payload ? { "Content-Length": payload.length } : {}) } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { data += d; });
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.setTimeout(20_000, () => req.destroy(new Error("the editor server did not answer")));
    req.end(payload || undefined);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function start(dataDir) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "server", "server.js")], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MONTCLIP_DATA_DIR: dataDir, MONTCLIP_NO_FS_WATCH: "1" },
    stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32",
  });
  child.stderr.resume();
  for (let i = 0; i < 60; i++) {
    try { const r = await request(port, "GET", "/api/project"); if (r.status === 200) return { port, child, stop: () => stopTree(child) }; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  stopTree(child);
  throw new Error("the editor server did not answer");
}
function stopTree(child) {
  if (process.platform === "win32") {
    const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    if (spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 }).status === 0) return;
  } else { try { process.kill(-child.pid, "SIGTERM"); return; } catch {} }
  child.kill();
}

(async () => {
  console.log("");
  console.log("multi-sequence save / reopen (the real server: export → import → restart → export)");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-395-"));
  fs.writeFileSync(path.join(dataDir, "project.json"), JSON.stringify(doc, null, 2));
  let s1, s2;
  try {
    s1 = await start(dataDir);
    const first = (await request(s1.port, "GET", "/api/scenes")).body;
    const firstMap = tickMap(first);
    // the same request the agent's import makes, with the revision the package was read at
    const importRes = await new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(first), "utf8");
      const req = http.request({ host: "127.0.0.1", port: s1.port, path: "/api/scenes", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": payload.length, "x-montclip-base-revision": "1" } }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { data += d; });
        res.on("end", () => { try { resolve({ status: res.statusCode, body: JSON.parse(data) }); } catch { resolve({ status: res.statusCode, body: data }); } });
      });
      req.on("error", reject);
      req.end(payload);
    });
    const second = (await request(s1.port, "GET", "/api/scenes")).body;
    const d1 = diffMaps(firstMap, tickMap(second));
    if (importRes.status !== 200) fail(`import answered ${importRes.status}: ${JSON.stringify(importRes.body)}`);
    if (d1.length) fail(`export → import → export changed ${d1.length} tick(s): ${d1.slice(0, 5).join("; ")}`);

    // stop the server, reopen the same data folder, export again
    s1.stop(); s1 = null;
    await new Promise((r) => setTimeout(r, 800));
    s2 = await start(dataDir);
    const third = (await request(s2.port, "GET", "/api/scenes")).body;
    const d2 = diffMaps(firstMap, tickMap(third));
    if (d2.length) fail(`after a restart the ticks changed: ${d2.slice(0, 5).join("; ")}`);

    // cross-sequence: the same frame number is the same tick in main and highlights
    const main = first.sequences.find((x) => x.id === "main").clips.map((c) => c.startTicks);
    const hi = first.sequences.find((x) => x.id === "highlights").clips.map((c) => c.startTicks);
    if (JSON.stringify(main) !== JSON.stringify(hi)) fail("main and highlights disagree on a frame's tick");

    // each rate's sequence keeps its own frame boundaries
    for (const r of RATES) {
      const seq = first.sequences.find((x) => x.id === "seq_" + r.name.replace(/[^0-9]/g, "_"));
      if (!seq) { fail(`${r.name}: no sequence in the package`); continue; }
      const bad = seq.clips.filter((c) => c.startTicks % r.per !== 0);
      if (bad.length) fail(`${r.name}: ${bad.length} cut point(s) not on a frame boundary`);
    }

    const clips = firstMap.size;
    console.log(`  sequences: ${first.sequences.length}, cut points compared: ${clips}, packages: 3`);
    console.log(`  export → import → export differences: ${d1.length}`);
    console.log(`  restart differences: ${d2.length}`);
    console.log(`  data folder: ${dataDir}`);
  } catch (e) {
    fail(`save / reopen: ${e && e.message ? e.message : e}`);
  } finally {
    if (s2) s2.stop();
    if (s1) s1.stop();
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }

  console.log("");
  if (problems.length) { console.log(`FAILED — ${problems.length} problem(s):`); for (const p of problems) console.log("  - " + p); process.exitCode = 1; }
  else console.log("PASSED — every frame rate and the save / reopen round trip match the independent expectation.");
})();

function head() {
  try {
    return spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  } catch { return "unknown"; }
}
