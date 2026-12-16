"use strict";
/* #469 review (QQ, head c5b60202), the two changes before merge:
 *
 *  1. A request started on project A whose result is ready after the open project became B (A→B), or after B and then
 *     A again (A→B→A, which opens A at a higher revision), is never handed back as if it were B's: the result carries
 *     the project the server bound it to, and a context that changed meanwhile answers 409 CONTEXT_STALE
 *     (上下文已失效). Covered on every place that consumes the result — REST GET / POST /api/highlight-candidates,
 *     MCP montclip_highlight_candidates, and the Transcript tab's showHighlightCandidates() (app/app.js and its
 *     docs/demo copy) — with a gate that holds the computation until the test has switched projects.
 *
 *  2. A timeline that references a media entry or file that is gone: the others are analysed, the gone ones are
 *     listed in `skipped` ({mediaId, reason}, no paths), as the Transcript tab leaves them out; all gone and nothing
 *     else to read → 422 NO_ANALYZABLE_MEDIA (无可分析素材); a single named mediaId that is missing still fails.
 */
const test = require("node:test");
const a = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ROOT, tmpDir, makeDataDir, startServer, startMcp } = require("./helpers");
const H = require("../highlight-candidates");
const Captions = require("../captions");
const Danmaku = require("../danmaku");
const Comp = require("../comp");
const V = require("../ui-preferences");
const Signals = require("../server/signals");
const Service = require("../server/highlight-candidates-service");

function writeWav(filePath, durationSec = 60, sampleRate = 8000) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const samples = Math.round(durationSec * sampleRate), dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(filePath, buf);
}
const CURVE = { step: 0.5, values: Array.from({ length: 120 }, (_, i) => (i >= 40 && i < 52 ? -8 : -32)) };
function seedCache(dataDir, wavAbs) {
  const sigDir = path.join(dataDir, "analysis", "signals");
  fs.mkdirSync(sigDir, { recursive: true });
  const key = Signals.createSignals({ dir: sigDir, ffmpeg: () => "unused" }).keyOf(wavAbs, 0);
  fs.writeFileSync(path.join(sigDir, key + ".loudness.json"),
    JSON.stringify({ v: 1, step: CURVE.step, duration: CURVE.values.length * CURVE.step, values: CURVE.values }));
}
function docA(extra = {}) {
  return {
    name: "PROJECT_A", width: 1280, height: 720, fps: 30, revision: 5,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }, { id: "A2", kind: "audio" }, { id: "A3", kind: "audio" }],
    media: [{ id: "m_a", name: "a.wav", kind: "audio", src: "/media/a.wav", duration: 60 }],
    clips: [{ id: "c_a", mediaId: "m_a", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } }],
    ...extra,
  };
}

/* The gate: a preload that wraps server/signals.js in the spawned server / MCP process (nothing in the product changes).
 * Each loudness read writes `entered-<n>` into the gate folder and waits until `release` exists, then answers from
 * the cache. The cached shortcut is turned off so every request really waits at the gate. */
function gatePreload(t) {
  const dir = tmpDir(t, "hl-gate-");
  const preload = path.join(dir, "gate-preload.js");
  fs.writeFileSync(preload, `"use strict";
const fs = require("fs"), path = require("path");
const sig = require(${JSON.stringify(path.join(ROOT, "server", "signals.js"))});
const orig = sig.createSignals;
let n = 0;
sig.createSignals = (o) => {
  const s = orig(o), gate = process.env.HL_GATE_DIR;
  if (!gate) return s;
  return { ...s, cachedLoudness: () => null, async loudness(file, opt) {
    fs.writeFileSync(path.join(gate, "entered-" + process.pid + "-" + (++n)), "");
    while (!fs.existsSync(path.join(gate, "release"))) await new Promise((r) => setTimeout(r, 15));
    return s.cachedLoudness(file, opt);
  } };
};
/* The body signal (1a-2): a POST /api/highlight-candidates whose server side has taken its first body chunk writes
 * body-chunk-<n> into the gate folder, after the route's own "data" listener has run with that chunk. So the test
 * knows, without any waiting time, that the route has been entered and is reading the body before it switches. */
const http = require("http");
const imOn = http.IncomingMessage.prototype.on;
let m = 0;
http.IncomingMessage.prototype.on = function (ev, fn) {
  const gate = process.env.HL_GATE_DIR;
  if (gate && ev === "data" && typeof fn === "function" && this.method === "POST"
      && String(this.url || "").startsWith("/api/highlight-candidates") && !this.hlBodySignal) {
    this.hlBodySignal = true;
    let first = true;
    const wrapped = function (chunk) {
      const out = fn.apply(this, arguments);
      if (first) { first = false; fs.writeFileSync(path.join(gate, "body-chunk-" + process.pid + "-" + (++m)), String(chunk.length)); }
      return out;
    };
    return imOn.call(this, ev, wrapped);
  }
  return imOn.apply(this, arguments);
};
`);
  const gate = path.join(dir, "gate");
  fs.mkdirSync(gate);
  const env = { NODE_OPTIONS: `--require "${preload.split(path.sep).join("/")}"`, HL_GATE_DIR: gate, MONTCLIP_NO_FS_WATCH: "1" };
  const reset = () => { for (const f of fs.readdirSync(gate)) fs.unlinkSync(path.join(gate, f)); };
  const entered = async () => {
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      if (fs.readdirSync(gate).some((f) => f.startsWith("entered-"))) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("the request never reached the gate");
  };
  const release = () => fs.writeFileSync(path.join(gate, "release"), "");
  // the server has run the route's body listener on the first chunk of a POST (see the body signal above)
  const bodyStarted = async () => {
    const until = Date.now() + 20000;   // only a guard against a hang; the test never proceeds on a timer
    while (Date.now() < until) {
      if (fs.readdirSync(gate).some((f) => f.startsWith("body-chunk-"))) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the server never took the first body chunk");
  };
  return { env, reset, entered, release, bodyStarted };
}

async function projectsApi(srv, body) {
  const r = await fetch(srv.base + "/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  a.equal(r.status, 200, JSON.stringify(j));
  return j;
}

/* A project A (open, revision 5, one recording with a cached loudness curve) and a project B (parked). */
async function twoProjects(t, gate) {
  const dir = makeDataDir(t, docA());
  const wav = path.join(dir, "media", "a.wav");
  writeWav(wav);
  seedCache(dir, wav);
  const srv = await startServer(t, dir, gate.env);
  const listed = await (await fetch(srv.base + "/api/projects")).json();
  const idA = listed.active || (await projectsApi(srv, { action: "update", id: listed.projects[0].id })).id;
  const created = await projectsApi(srv, { action: "new", name: "PROJECT_B", open: false });
  const idB = created.id;
  a.notEqual(idA, idB);
  a.equal((await (await fetch(srv.base + "/api/projects")).json()).active, idA);
  return { dir, srv, idA, idB };
}

/* Every project document on disk, byte for byte: a stale result must leave B (and A) exactly as they were. */
function snapshotProjects(dir) {
  const out = { "project.json": fs.readFileSync(path.join(dir, "project.json"), "utf8") };
  const pdir = path.join(dir, "projects");
  if (fs.existsSync(pdir)) for (const id of fs.readdirSync(pdir)) {
    const f = path.join(pdir, id, "project.json");
    if (fs.existsSync(f)) out[id] = fs.readFileSync(f, "utf8");
  }
  return out;
}

const SWITCHES = {
  "A→B": async (srv, ids) => { await projectsApi(srv, { action: "open", id: ids.idB }); },
  "A→B→A": async (srv, ids) => { await projectsApi(srv, { action: "open", id: ids.idB }); await projectsApi(srv, { action: "open", id: ids.idA }); },
};

test("1a. REST GET/POST: a result computed for A is never handed back after A→B or A→B→A (409 CONTEXT_STALE); unchanged → bound to A", async (t) => {
  const gate = gatePreload(t);
  const ctx = await twoProjects(t, gate);
  const { srv } = ctx;
  const ask = (method) => method === "GET"
    ? fetch(srv.base + "/api/highlight-candidates")
    : fetch(srv.base + "/api/highlight-candidates", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });

  for (const method of ["GET", "POST"]) {
    for (const [name, sw] of Object.entries(SWITCHES)) {
      gate.reset();
      const pending = ask(method);
      await gate.entered();
      await sw(srv, ctx);
      const before = snapshotProjects(ctx.dir);
      a.equal(JSON.parse(before["project.json"]).name, name === "A→B" ? "PROJECT_B" : "PROJECT_A");
      gate.release();
      const res = await pending;
      const body = await res.json();
      a.deepStrictEqual(snapshotProjects(ctx.dir), before, `${method} ${name}: the stale result changed no project (B untouched)`);
      a.equal(res.status, 409, `${method} ${name}: expected 409, got ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
      a.equal(body.ok, false);
      a.equal(body.code, "CONTEXT_STALE");
      a.match(body.error, /上下文已失效/);
      a.match(body.error, /已丢弃/, "the user is told the result was discarded");
      a.match(body.error, /请重新计算/, "and what to do next");
      a.ok(body.error.includes(ctx.idA), "the discarded result is named as project A's");
      a.equal(body.projectId, undefined, "no result is attributed to any project");
      a.equal(body.candidates, undefined, `${method} ${name}: no candidates may be returned for a stale context`);
      // back to A for the next round (opening A again is fine: nothing waits at the gate now)
      if ((await (await fetch(srv.base + "/api/projects")).json()).active !== ctx.idA) await projectsApi(srv, { action: "open", id: ctx.idA });
    }
    // nothing switched: the result is A's, and says so
    gate.reset();
    const pending = ask(method);
    await gate.entered();
    gate.release();
    const res = await pending;
    const body = await res.json();
    a.equal(res.status, 200, JSON.stringify(body).slice(0, 300));
    a.equal(body.projectId, ctx.idA, `${method}: the result names the project the server bound it to`);
    a.ok(body.count > 0);
  }
});

/* #469 second review (QQ, head 6e51e57e): POST must bind the project when the request arrives, before its body is
 * read. A real POST sends its headers and half its body while A is open, the project is switched (A→B, A→B→A), and
 * only then the rest of the body goes out: 409 CONTEXT_STALE, no candidates, and no project file changed. */
function postInTwoParts(base, bodyText, started, between) {
  const http = require("node:http");
  const u = new URL(base + "/api/highlight-candidates");
  const buf = Buffer.from(bodyText, "utf8");
  const cut = Math.max(1, Math.floor(buf.length / 2));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": buf.length },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.flushHeaders();
    req.write(buf.subarray(0, cut));
    // no waiting time: go on only once the server has run the route's body listener on this first chunk
    // (gate.bodyStarted, the preload's body signal); the rest of the body is held back until the switch is done
    Promise.resolve().then(started).then(between).then(() => req.end(buf.subarray(cut)), (e) => { req.destroy(); reject(e); });
  });
}

for (const [name, sw] of Object.entries(SWITCHES)) {
  test(`1a-2. REST POST, ${name} while the body is still arriving: the project was bound before the body was read → 409 CONTEXT_STALE, no candidates, no project changed`, async (t) => {
    const gate = gatePreload(t);
    gate.release();                     // nothing waits at the gate here: the switch happens while the body is arriving
    const ctx = await twoProjects(t, gate);
    const { srv } = ctx;
    const body = JSON.stringify({ language: "zh-CN", max: 12 });
    let before = null;
    const res = await postInTwoParts(srv.base, body, gate.bodyStarted, async () => {
      await sw(srv, ctx);
      before = snapshotProjects(ctx.dir);
      a.equal(JSON.parse(before["project.json"]).name, name === "A→B" ? "PROJECT_B" : "PROJECT_A");
    });
    let j;
    try { j = JSON.parse(res.text); } catch { j = { raw: res.text }; }
    a.deepStrictEqual(snapshotProjects(ctx.dir), before, `${name}: no project file changed (B untouched)`);
    a.equal(res.status, 409, `${name}: expected 409, got ${res.status} ${res.text.slice(0, 300)}`);
    a.equal(j.ok, false);
    a.equal(j.code, "CONTEXT_STALE");
    a.match(j.error, /上下文已失效/);
    a.match(j.error, /已丢弃.*请重新计算/);
    a.ok(j.error.includes(ctx.idA), "the discarded request is named as project A's");
    a.equal(j.candidates, undefined, `${name}: no candidates may be returned`);
    a.equal(j.projectId, undefined);
  });
}

test("1a-2. REST POST, nothing switched while the body arrives: answered for A", async (t) => {
  const gate = gatePreload(t);
  gate.release();
  const ctx = await twoProjects(t, gate);
  const res = await postInTwoParts(ctx.srv.base, JSON.stringify({ language: "zh-CN", max: 12 }), gate.bodyStarted, async () => {});
  const j = JSON.parse(res.text);
  a.equal(res.status, 200, res.text.slice(0, 300));
  a.equal(j.projectId, ctx.idA);
  a.ok(j.count > 0);
});

/* The body signal is off unless the test turns it on (Deja): it exists only in this file's preload, never in the product,
 * and does nothing without HL_GATE_DIR. Nothing in server/ installs it; the preload loaded without the variable writes no
 * signal (count 0) and the request is answered as it always was. */
test("1a-3. the body signal is off by default: not in the product, inert without HL_GATE_DIR (count 0, answer unchanged)", async (t) => {
  const http = require("node:http");
  a.equal(process.env.HL_GATE_DIR, undefined, "the test runner itself never sets the switch");
  require("../server/highlight-candidates-service");
  require("../server/signals");
  const here = String(http.IncomingMessage.prototype.on);
  a.ok(!/hlBodySignal|body-chunk/.test(here), "product modules install no hook");
  const fresh = require("node:child_process").execFileSync(process.execPath,
    ["-e", "process.stdout.write(String(require('http').IncomingMessage.prototype.on))"], { env: { ...process.env, NODE_OPTIONS: "" } }).toString();
  a.equal(here, fresh, "the request listener method is Node's own, as in a fresh process");

  const gate = gatePreload(t);
  const env = { NODE_OPTIONS: gate.env.NODE_OPTIONS, MONTCLIP_NO_FS_WATCH: "1" };   // preload loaded, switch not set
  const ctx = await twoProjects(t, { env });
  const res = await postInTwoParts(ctx.srv.base, JSON.stringify({ language: "zh-CN", max: 12 }), async () => {}, async () => {});
  const j = JSON.parse(res.text);
  a.equal(res.status, 200, res.text.slice(0, 300));
  a.equal(j.projectId, ctx.idA);
  a.ok(j.count > 0);
  const signals = fs.readdirSync(path.dirname(gate.env.HL_GATE_DIR), { recursive: true }).filter((n) => String(n).includes("body-chunk-"));
  a.equal(signals.length, 0, "without HL_GATE_DIR the preload writes no body signal");
});

/* The expression both production files use to drop a leading byte-order mark, written once: 1a-4 runs it, 1a-5
 * checks that each file contains exactly this text, so the copy tested here and the code shipped are the same text. */
const BOM_STRIP_EXPR = "text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text";

/* The two production lines that strip a leading byte-order mark (server.js route entry, service assertContextCurrent)
 * moved from the regex replace to a charCodeAt check. Both lines sit inside functions that are not exported, so they
 * are copied here as they are written there; the outputs must be identical, character for character. */
test("1a-4. stripping a leading BOM: the charCodeAt check gives exactly what the old regex replace gave", () => {
  const BOM = String.fromCharCode(0xFEFF);
  const oldWay = (text) => text.replace(new RegExp("^" + BOM), "");                    // before: .replace(/^<U+FEFF>/, "")
  const newWay = new Function("text", "return (" + BOM_STRIP_EXPR + ");");             // now, in both files (1a-5)
  const json = JSON.stringify({ revision: 7, name: "PROJECT_A" });
  const inputs = { "JSON with a BOM": BOM + json, "JSON without": json, "empty": "", "a BOM alone": BOM, "two BOMs": BOM + BOM + json, "BOM not first": " " + BOM + json };
  for (const [name, text] of Object.entries(inputs)) {
    a.strictEqual(newWay(text), oldWay(text), name);
  }
  a.strictEqual(newWay(BOM + json), json);
  a.strictEqual(newWay(BOM + BOM + json), BOM + json, "only the first BOM goes, as before");
  a.deepStrictEqual(JSON.parse(newWay(BOM + json)), JSON.parse(oldWay(BOM + json)));
});

test("1a-5. both production files contain the BOM-stripping expression of 1a-4 exactly once, as written", () => {
  for (const rel of ["server/server.js", "server/highlight-candidates-service.js"]) {
    const file = path.join(ROOT, rel);
    const src = fs.readFileSync(file, "utf8");
    const count = src.split(BOM_STRIP_EXPR).length - 1;
    const lines = [];
    for (let at = src.indexOf(BOM_STRIP_EXPR); at !== -1; at = src.indexOf(BOM_STRIP_EXPR, at + BOM_STRIP_EXPR.length)) {
      lines.push(src.slice(0, at).split("\n").length);
    }
    a.strictEqual(count, 1, `${file}: "${BOM_STRIP_EXPR}" 出现 ${count} 次（${count ? "行 " + lines.join(", ") : "0 次"}），应恰好 1 次`);
  }
});

test("1b. MCP montclip_highlight_candidates: A→B and A→B→A answer CONTEXT_STALE; unchanged → bound to A", async (t) => {
  const gate = gatePreload(t);
  const ctx = await twoProjects(t, gate);
  const mcp = startMcp(t, ctx.dir, gate.env);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  for (const [name, sw] of Object.entries(SWITCHES)) {
    gate.reset();
    const pending = mcp.callTool("montclip_highlight_candidates", {});
    await gate.entered();
    await sw(ctx.srv, ctx);
    const before = snapshotProjects(ctx.dir);
    gate.release();
    const out = await pending;
    a.deepStrictEqual(snapshotProjects(ctx.dir), before, `MCP ${name}: the stale result changed no project (B untouched)`);
    a.equal(out.isError, true, `MCP ${name}: a stale result must be an error, got ${String(out.text).slice(0, 300)}`);
    a.match(out.text, /CONTEXT_STALE/);
    a.match(out.text, /上下文已失效/);
    a.match(out.text, /已丢弃.*请重新计算/);
    a.ok(out.text.includes(ctx.idA), "the discarded result is named as project A's");
    a.ok(!/"candidates"/.test(out.text), "no candidates are handed back");
    if ((await (await fetch(ctx.srv.base + "/api/projects")).json()).active !== ctx.idA) await projectsApi(ctx.srv, { action: "open", id: ctx.idA });
  }
  gate.reset();
  const pending = mcp.callTool("montclip_highlight_candidates", {});
  await gate.entered();
  gate.release();
  const out = await pending;
  a.equal(out.isError, false, out.text);
  const body = JSON.parse(out.text);
  a.equal(body.projectId, ctx.idA);
  a.ok(body.count > 0);
});

test("1c. service: the bound context is re-checked when the result is ready (A→B, A→B→A, an edit; no context = revision of the file read)", async (t) => {
  const dir = makeDataDir(t, docA());
  const wav = path.join(dir, "media", "a.wav");
  writeWav(wav);
  const projectFile = path.join(dir, "project.json");
  const resolveSrc = (src) => path.join(dir, src.replace(/^\//, ""));
  const make = () => {
    let open;
    const gateP = new Promise((r) => { open = r; });
    let reached;
    const reachedP = new Promise((r) => { reached = r; });
    const signals = { cachedLoudness: () => null, async loudness() { reached(); await gateP; return CURVE; } };
    return { signals, open: () => open(), reached: reachedP };
  };
  // the server's view: which project is open, and where each project's document is
  let active = "p_A";
  const parked = { p_A: path.join(dir, "parked-A.json"), p_B: path.join(dir, "parked-B.json") };
  const context = { projectId: "p_A", fileFor: (id) => (id === active ? projectFile : null) };

  const scenarios = {
    "A→B": () => { active = "p_B"; fs.writeFileSync(projectFile, JSON.stringify({ ...docA(), name: "B", revision: 9 })); },
    "A→B→A": () => { active = "p_B"; active = "p_A"; fs.writeFileSync(projectFile, JSON.stringify({ ...docA(), revision: 10 })); },
    "edit in A": () => { fs.writeFileSync(projectFile, JSON.stringify({ ...docA(), revision: 6 })); },
  };
  for (const [name, change] of Object.entries(scenarios)) {
    active = "p_A";
    fs.writeFileSync(projectFile, JSON.stringify(docA()));
    const g = make();
    const p = Service.findHighlightCandidates({}, { projectFile, resolveSrc, signals: g.signals, context });
    await g.reached;
    change();
    g.open();
    await a.rejects(p, (e) => e.code === "CONTEXT_STALE" && e.status === 409, name);
  }
  // unchanged: bound to p_A
  active = "p_A";
  fs.writeFileSync(projectFile, JSON.stringify(docA()));
  const g = make();
  const p = Service.findHighlightCandidates({}, { projectFile, resolveSrc, signals: g.signals, context });
  await g.reached; g.open();
  const out = await p;
  a.equal(out.projectId, "p_A");
  a.ok(out.count > 0);
  // a task-scoped context whose project was parked meanwhile still answers for that project, from its own file
  fs.writeFileSync(parked.p_A, JSON.stringify(docA()));
  const g2 = make();
  const p2 = Service.findHighlightCandidates({}, { projectFile, resolveSrc, signals: g2.signals,
    context: { projectId: "p_A", fileFor: (id) => (id === active ? projectFile : parked[id]) } });
  await g2.reached;
  active = "p_B"; fs.writeFileSync(projectFile, JSON.stringify({ ...docA(), name: "B", revision: 9 }));
  g2.open();
  const out2 = await p2;
  a.equal(out2.projectId, "p_A", "the result still belongs to A, never to B");
  // no context at all (direct module use): the revision of the file read is what is checked
  fs.writeFileSync(projectFile, JSON.stringify(docA()));
  const g3 = make();
  const p3 = Service.findHighlightCandidates({}, { projectFile, resolveSrc, signals: g3.signals });
  await g3.reached;
  fs.writeFileSync(projectFile, JSON.stringify({ ...docA(), name: "B", revision: 9 }));
  g3.open();
  await a.rejects(p3, (e) => e.code === "CONTEXT_STALE");
});

/* The Transcript tab: showHighlightCandidates() lifted from app/app.js (and docs/demo/app/app.js), with the loudness
 * fetch held at a gate while the test switches the editor to another project. */
function uiRunner(appFile) {
  const src = fs.readFileSync(appFile, "utf8");
  const lift = (sig) => { const i = src.indexOf(sig); a.ok(i >= 0, sig); return src.slice(i, src.indexOf("\n}\n", i) + 3); };
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.textContent = ""; this.isConnected = false; this.open = false; this.hidden = false; this.disabled = false; }
    set innerHTML(h) {
      this._h = String(h); this.children = [];
      for (const attr of ["data-hl-status", "data-hl-list", "data-hl-keep", "data-hl-loudest", "data-hl-jump", "data-hl-pick"]) {
        if (this._h.includes(attr)) { const c = new Node(attr); c.attrs[attr] = ""; c.isConnected = this.isConnected; this.children.push(c); }
      }
    }
    get innerHTML() { return this._h || ""; }
    querySelector(sel) { const k = sel.slice(1, -1); return this.children.find((c) => k in c.attrs) || null; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    append(...els) { for (const e of els) { e.isConnected = this.isConnected; this.children.push(e); } }
    showModal() { this.open = true; }
    close() { this.open = false; }
    remove() { this.isConnected = false; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
  }
  const body = new Node("body"); body.isConnected = true;
  const ctx = {
    MontClipHighlightCandidates: H, MontClipCaptions: Captions, MontClipDanmaku: Danmaku, CompLib: Comp,
    MontClipBeats: { mono: (chs) => chs[0] },
    project: docA(),
    state: { connected: true, exporting: false, gesture: null, compCtx: null, disabledTracks: new Set(), hiddenTracks: new Set() },
    runtime: { projectId: "p_A", highlightFacts: null },
    TRACK_IDS: new Set(["V2", "V1", "A1", "A2", "A3"]),
    compCtxId: () => null,
    getMedia: (id) => ctx.project.media.find((m) => m.id === id) || null,
    fetch: null,
    renderAudioMix: async () => { throw new Error("must not mix in the page while connected"); },
    uiText: (k, v) => V.t("zh-CN", k, v),
    escapeHtml: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    document: { body, createElement: (tag) => new Node(tag) },
    projectJSON: () => ctx.project,
    stopLoudestPreview() {}, startLoudestPreview() {}, keepHighlightRanges: () => { ctx.kept = true; },
    toast() {}, pause() {}, play() {}, setTime() {},
  };
  const fns = new Function("ctx", `with (ctx) {\n${lift("async function highlightSignals(")}\n${lift("function highlightReasonText(")}\n${lift("async function showHighlightCandidates(")}\nreturn { showHighlightCandidates };\n}`)(ctx);
  return { ctx, body, show: fns.showHighlightCandidates };
}

for (const rel of ["app/app.js", "docs/demo/app/app.js"]) {
  test(`1d. Transcript tab (${rel}): a result computed for A is not shown after A→B or A→B→A; unchanged → shown`, async () => {
    const changed = V.t("zh-CN", "own.hl-changed");
    const run = async (change) => {
      const ui = uiRunner(path.join(ROOT, rel));
      let open, reached;
      const gateP = new Promise((r) => { open = r; }), reachedP = new Promise((r) => { reached = r; });
      ui.ctx.fetch = async () => { reached(); await gateP; return { ok: true, json: async () => ({ v: 1, ...CURVE }) }; };
      const p = ui.show();
      await reachedP;
      if (change) change(ui.ctx);
      const projectAfterSwitch = JSON.stringify(ui.ctx.project), idAfterSwitch = ui.ctx.runtime.projectId;
      open();
      await p;
      const dialog = ui.body.children.find((n) => n.tagName === "dialog");
      return { status: dialog.querySelector("[data-hl-status]").textContent, cards: dialog.querySelector("[data-hl-list]").children.length,
        facts: ui.ctx.runtime.highlightFacts, open: dialog.open, kept: Boolean(ui.ctx.kept),
        unchanged: JSON.stringify(ui.ctx.project) === projectAfterSwitch && ui.ctx.runtime.projectId === idAfterSwitch };
    };
    const toB = (c) => { c.runtime.projectId = "p_B"; c.project = { ...docA(), name: "PROJECT_B", revision: 9 }; };
    const toBtoA = (c) => { toB(c); c.runtime.projectId = "p_A"; c.project = { ...docA(), revision: 10 }; };
    for (const [name, change] of [["A→B", toB], ["A→B→A", toBtoA]]) {
      const out = await run(change);
      a.equal(out.status, changed, name + ": the user is told, in the open dialog, the project changed and to try again");
      a.ok(out.status.trim().length > 0 && out.open, name + ": a visible sentence, never a silent drop");
      a.equal(out.kept, false, name + ": nothing of A is applied to B");
      a.ok(out.unchanged, name + ": B's project state is untouched");
      a.equal(out.cards, 0, name + ": no card of A may be shown on B");
      a.equal(out.facts, null, name + ": nothing of A is offered to the assistant");
    }
    const same = await run(null);
    a.ok(same.cards > 0, "unchanged project: the cards are shown");
  });
}

/* ── 2. missing media ── */
function mixedDoc() {
  return {
    ...docA(),
    media: [
      { id: "m_a", name: "a.wav", kind: "audio", src: "/media/a.wav", duration: 60 },
      { id: "m_gone", name: "gone.wav", kind: "audio", src: "/media/gone.wav", duration: 60 },
      { id: "m_nosrc", name: "nosrc.wav", kind: "audio", duration: 60 },
    ],
    clips: [
      { id: "c_a", mediaId: "m_a", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      { id: "c_gone", mediaId: "m_gone", kind: "audio", track: "A2", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      { id: "c_ghost", mediaId: "m_ghost", kind: "audio", track: "A3", start: 0, in: 0, duration: 30, props: { volume: 1 } },
      { id: "c_nosrc", mediaId: "m_nosrc", kind: "audio", track: "A3", start: 30, in: 0, duration: 30, props: { volume: 1 } },
    ],
  };
}

test("2. missing media: mixed → the rest analysed and every gone source listed (ids + reasons, no paths); all gone → NO_ANALYZABLE_MEDIA; named mediaId gone → still fails", async (t) => {
  const dir = makeDataDir(t, mixedDoc());
  const wav = path.join(dir, "media", "a.wav");
  writeWav(wav);
  seedCache(dir, wav);
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });
  const user = os.userInfo().username;
  const noPath = (text, what) => {
    a.ok(!text.includes(dir) && !text.includes(dir.replace(/\\/g, "/")) && !text.includes(dir.replace(/\\/g, "\\\\")), what + ": no data-folder path");
    a.ok(!/[A-Za-z]:[\\/]/.test(text), what + ": no drive path");
    if (user && user.length >= 3) a.ok(!text.toLowerCase().includes(user.toLowerCase()), what + ": no user name");
  };
  const EXPECTED_SKIPPED = [
    { mediaId: "m_gone", reason: "MEDIA_FILE_MISSING" },
    { mediaId: "m_ghost", reason: "MEDIA_ENTRY_MISSING" },
    { mediaId: "m_nosrc", reason: "MEDIA_SOURCE_MISSING" },
  ];

  // the same timeline with only the readable recording: what the mixed one must equal
  const onlyA = await Service.findHighlightCandidates({ computeSignals: false }, {
    projectFile: (() => { const f = path.join(tmpDir(t, "hl-only-a-"), "project.json"); fs.writeFileSync(f, JSON.stringify(docA())); return f; })(),
    resolveSrc: (src) => path.join(dir, src.replace(/^\//, "")),
    signals: Signals.createSignals({ dir: path.join(dir, "analysis", "signals"), ffmpeg: () => "unused" }),
  });
  a.ok(onlyA.count > 0);

  // 2a. mixed
  const res = await fetch(srv.base + "/api/highlight-candidates?computeSignals=false");
  const text = await res.text();
  a.equal(res.status, 200, text.slice(0, 400));
  const body = JSON.parse(text);
  a.deepStrictEqual(body.skipped, EXPECTED_SKIPPED);
  a.deepStrictEqual(body.candidates, onlyA.candidates, "the readable recording is analysed exactly as on its own");
  noPath(text, "REST mixed");
  const m = await mcp.callTool("montclip_highlight_candidates", { computeSignals: false });
  a.equal(m.isError, false, m.text);
  const mBody = JSON.parse(m.text);
  a.deepStrictEqual(mBody.skipped, EXPECTED_SKIPPED);
  a.deepStrictEqual(mBody.candidates, body.candidates);
  noPath(m.text, "MCP mixed");

  // 2b. a single named recording that is gone still fails, explicitly
  const one = await fetch(srv.base + "/api/highlight-candidates?mediaId=m_gone");
  a.equal(one.status, 422);
  const oneBody = await one.json();
  a.equal(oneBody.code, "SIGNALS_MISSING");
  a.equal(oneBody.candidates, undefined);
  const oneM = await mcp.callTool("montclip_highlight_candidates", { mediaId: "m_gone" });
  a.equal(oneM.isError, true);
  a.match(oneM.text, /SIGNALS_MISSING[\s\S]*m_gone/);

  // 2c. every source gone, no captions → 无可分析素材
  const allGone = mixedDoc();
  allGone.clips = allGone.clips.filter((c) => c.id !== "c_a");
  allGone.revision = 7;
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(allGone));
  const none = await fetch(srv.base + "/api/highlight-candidates?computeSignals=false");
  const noneText = await none.text();
  a.equal(none.status, 422, noneText.slice(0, 400));
  const noneBody = JSON.parse(noneText);
  a.equal(noneBody.code, "NO_ANALYZABLE_MEDIA");
  a.match(noneBody.error, /无可分析素材/);
  a.deepStrictEqual(noneBody.skipped, EXPECTED_SKIPPED);
  a.equal(noneBody.candidates, undefined);
  noPath(noneText, "REST all gone");
  const noneM = await mcp.callTool("montclip_highlight_candidates", { computeSignals: false });
  a.equal(noneM.isError, true);
  a.match(noneM.text, /NO_ANALYZABLE_MEDIA[\s\S]*无可分析素材[\s\S]*m_gone/);
  noPath(noneM.text, "MCP all gone");

  // 2d. every source gone but the timeline has captions: the sentences are still read (as the Transcript tab does)
  const withCaps = { ...allGone, revision: 8, clips: allGone.clips.concat([
    { id: "cap1", kind: "text", track: "V2", start: 10, in: 0, duration: 4, props: { text: "哈哈哈哈太好笑了吧！", caption: true } },
  ]) };
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(withCaps));
  const caps = await fetch(srv.base + "/api/highlight-candidates?computeSignals=false");
  const capsBody = await caps.json();
  a.equal(caps.status, 200, JSON.stringify(capsBody).slice(0, 400));
  a.deepStrictEqual(capsBody.skipped, EXPECTED_SKIPPED);
});
