"use strict";
/* MontClip#461 acceptance suite (spec #7504455249 / #7504460033):
 *  1. Single implementation source (`highlight-candidates.js` at repo root) shared by browser UI (`app/app.js`)
 *     and headless server (`server/highlight-candidates-service.js` -> REST & MCP), plus negative counter-examples
 *     proving a duplicated candidate implementation fails the static check immediately.
 *  2. One-command zero-tolerance item-by-item parity (`assert.deepStrictEqual`) between the real UI entry
 *     (`highlightSignals` + `highlightReasonText` + `showHighlightCandidates` lifted verbatim from `app/app.js`),
 *     REST (`GET` & `POST /api/highlight-candidates`), and stdio MCP (`montclip_highlight_candidates`) across:
 *       (a) 0 candidates (`nothing-stands-out`),
 *       (b) 1 candidate,
 *       (c) multiple candidates with tied scores (verifying exact tie-break order),
 *       (d) candidates touching recording start (0.0s) and recording end (60.0s) + main 22061e56 golden lock,
 *       (e) headless `mediaId` recording scope and parked `sequenceId` scope, and `zh-CN` / `en` label parity.
 *  3. Pure synthetic signals only (synthetic PCM WAV + synthetic cached loudness + synthetic timestamps with empty
 *     danmaku text `""`, zero real danmaku strings, zero nicknames, zero real recordings).
 *  4. Missing / ungenerated signals, missing project/sequence/media, and invalid arguments fail explicitly with
 *     descriptive error codes across REST and MCP (never returning 0 candidates to disguise missing inputs),
 *     leaking zero host paths or OS usernames.
 *  5. `montclip_highlights` (`highlights.js`) untouched, zero new dependencies/models/network calls, and local
 *     capability/embed-auth boundary preserved. */

const test = require("node:test");
const a = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ROOT, tmpDir, makeDataDir, startServer, launch, startMcp } = require("./helpers");
const H = require("../highlight-candidates");
const Service = require("../server/highlight-candidates-service");
const Signals = require("../server/signals");
const Captions = require("../captions");
const Danmaku = require("../danmaku");
const Comp = require("../comp");
const V = require("../ui-preferences");
const Cap = require("../capabilities");
const McpTools = require("../server/mcp-tools");
const Highlights = require("../highlights");

/* ── 1. Static single-source verifier + negative counter-example ── */
const DUPLICATE_CANDIDATE_MARKERS = [
  /root\.MontClipHighlightCandidates\s*=/,
  /loudMinDb\s*:\s*4[\s\S]{0,200}danmakuMinRatio\s*:\s*2\.5/,
  /function\s+candidates\s*\(\s*input\b/,
];

function walkJsFiles(rootDir) {
  const skipDirs = new Set([".git", "node_modules", "vendor", "test", "slow-tests"]);
  const out = [];
  const walk = (rel) => {
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skipDirs.has(ent.name) || childRel === "docs/docs") continue;
        walk(childRel);
      } else if (/\.(?:c?js|mjs)$/.test(ent.name)) {
        out.push(childRel);
      }
    }
  };
  walk("");
  return out.sort();
}

function verifySingleCandidateSource(repoRoot) {
  const canonicalRel = "highlight-candidates.js";
  const canonicalAbs = path.join(repoRoot, canonicalRel);
  if (!fs.existsSync(canonicalAbs)) {
    throw new Error(`Missing canonical shared module: ${canonicalRel}`);
  }
  if (fs.existsSync(path.join(repoRoot, "app/highlight-candidates.js"))) {
    throw new Error("Stale page-only copy still exists at app/highlight-candidates.js");
  }
  if (fs.existsSync(path.join(repoRoot, "docs/demo/app/highlight-candidates.js"))) {
    throw new Error("Stale playground copy still exists at docs/demo/app/highlight-candidates.js");
  }
  const canonicalSrc = fs.readFileSync(canonicalAbs, "utf8");
  const demoAbs = path.join(repoRoot, "docs/demo/highlight-candidates.js");
  if (fs.existsSync(demoAbs) && fs.readFileSync(demoAbs, "utf8") !== canonicalSrc) {
    throw new Error("docs/demo/highlight-candidates.js drifted from root highlight-candidates.js");
  }

  const indexHtml = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  if (!/<script\s+src="highlight-candidates\.js"><\/script>/.test(indexHtml) || /app\/highlight-candidates\.js/.test(indexHtml)) {
    throw new Error("index.html must load root highlight-candidates.js (not app/highlight-candidates.js)");
  }

  const appSrc = fs.readFileSync(path.join(repoRoot, "app/app.js"), "utf8");
  for (const fn of ["timelinePlan", "buildSignals", "candidates", "reasonView", "loudestWindow", "emptyReason"]) {
    if (!appSrc.includes(`MontClipHighlightCandidates.${fn}(`)) {
      throw new Error(`app/app.js must delegate to MontClipHighlightCandidates.${fn}()`);
    }
  }

  const serviceSrc = fs.readFileSync(path.join(repoRoot, "server/highlight-candidates-service.js"), "utf8");
  if (!/require\(\s*["']\.\.\/highlight-candidates(?:\.js)?["']\s*\)/.test(serviceSrc)) {
    throw new Error("server/highlight-candidates-service.js must require('../highlight-candidates')");
  }
  for (const fn of ["timelinePlan", "buildSignals", "candidates", "cardView", "emptyReason"]) {
    if (!serviceSrc.includes(`H.${fn}(`)) {
      throw new Error(`server/highlight-candidates-service.js must delegate to H.${fn}()`);
    }
  }

  const serverSrc = fs.readFileSync(path.join(repoRoot, "server/server.js"), "utf8");
  const mcpSrc = fs.readFileSync(path.join(repoRoot, "server/mcp-server.js"), "utf8");
  if (!/require\(\s*["']\.\/highlight-candidates-service(?:\.js)?["']\s*\)\.findHighlightCandidates/.test(serverSrc)) {
    throw new Error("server/server.js must route /api/highlight-candidates through ./highlight-candidates-service");
  }
  if (!/require\(\s*["']\.\/highlight-candidates-service(?:\.js)?["']\s*\)\.findHighlightCandidates/.test(mcpSrc)) {
    throw new Error("server/mcp-server.js must route montclip_highlight_candidates through ./highlight-candidates-service");
  }

  const duplicates = [];
  for (const rel of walkJsFiles(repoRoot)) {
    if (rel === canonicalRel || rel === "docs/demo/highlight-candidates.js") continue;
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    for (const marker of DUPLICATE_CANDIDATE_MARKERS) {
      if (marker.test(src)) {
        duplicates.push(rel);
        break;
      }
    }
  }
  if (duplicates.length) {
    throw new Error(`Duplicate highlight-candidate implementation detected in: ${duplicates.join(", ")}`);
  }
  return { ok: true, canonical: canonicalRel };
}

/* ── Synthetic media + signal cache builder (zero ffmpeg needed, pure synthetic bytes) ── */
function writeSyntheticWav(filePath, durationSec = 60, sampleRate = 8000) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const samples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(filePath, buf);
  return fs.statSync(filePath).size;
}

function seedLoudnessCache(dataDir, wavAbsPath, curve, track = 0) {
  const sigDir = path.join(dataDir, "analysis", "signals");
  fs.mkdirSync(sigDir, { recursive: true });
  const sigInst = Signals.createSignals({ dir: sigDir, ffmpeg: () => "unused" });
  const key = sigInst.keyOf(wavAbsPath, track);
  const out = { v: 1, step: curve.step, duration: curve.values.length * curve.step, values: curve.values };
  fs.writeFileSync(path.join(sigDir, `${key}.loudness.json`), JSON.stringify(out));
  return out;
}

function makeLoudnessBins(durationSec, fn, step = 0.5) {
  const n = Math.ceil(durationSec / step - 1e-9);
  const values = [];
  for (let i = 0; i < n; i++) values.push(fn(i * step, i));
  return { step, values };
}

function captionClip(id, start, duration, text) {
  return {
    id,
    kind: "text",
    track: "V2",
    start,
    in: 0,
    duration,
    props: { text, caption: true },
  };
}

/* ── Real UI entry harness lifted verbatim from app/app.js against live HTTP server ── */
function createLiveUiRunner({ baseUrl, projectDoc, lang = "zh-CN" }) {
  const appSrc = fs.readFileSync(path.join(ROOT, "app", "app.js"), "utf8");
  const lift = (sig) => {
    const i = appSrc.indexOf(sig);
    a.ok(i >= 0, `Could not locate '${sig}' in app/app.js`);
    const end = appSrc.indexOf("\n}\n", i);
    a.ok(end > i, `Could not locate end of '${sig}' in app/app.js`);
    return appSrc.slice(i, end + 3);
  };

  const escapeHtml = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const unescapeHtml = (s) =>
    String(s ?? "")
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&");

  class DomNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.isConnected = false;
      this.open = false;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.textContent = "";
      this._html = "";
      this.listeners = new Map();
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    append(...els) {
      for (const el of els) {
        el.parentElement = this;
        el.isConnected = this.isConnected;
        this.children.push(el);
      }
    }
    remove() {
      this.isConnected = false;
      this.open = false;
    }
    showModal() { this.open = true; }
    close() { this.open = false; }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      for (const attr of ["data-hl-status", "data-hl-list", "data-hl-keep-note", "data-hl-keep", "data-hl-close", "data-hl-loudest", "data-hl-jump", "data-hl-pick"]) {
        if (this._html.includes(attr)) {
          const child = new DomNode(attr === "data-hl-pick" ? "input" : (attr === "data-hl-list" ? "div" : "button"));
          child.isConnected = this.isConnected;
          child.parentElement = this;
          child.setAttribute(attr, "");
          this.children.push(child);
        }
      }
    }
    get innerHTML() { return this._html; }
    querySelector(sel) {
      if (sel.startsWith("[") && sel.endsWith("]")) {
        const attr = sel.slice(1, -1);
        for (const ch of this.children) {
          if (ch.attributes.has(attr)) return ch;
        }
      }
      return null;
    }
  }

  const parseRenderedCard = (cardEl, idx) => {
    const html = cardEl.innerHTML;
    const strongMatch = /<strong>([\s\S]*?)<\/strong>/.exec(html);
    const textMatch = /<p class="hl-text">([\s\S]*?)<\/p>/.exec(html);
    const reasonLabels = [];
    const reasonSignals = [];
    for (const m of html.matchAll(/<li data-hl-reason="([^"]*)" title="([^"]*)">([\s\S]*?)<\/li>/g)) {
      reasonSignals.push(unescapeHtml(m[1]));
      reasonLabels.push({
        text: unescapeHtml(m[3]),
        title: unescapeHtml(m[2]),
      });
    }
    const [fromStr, toStr] = String(cardEl.dataset.hlRange || "").split("-");
    return {
      rank: idx + 1,
      from: Number(fromStr),
      to: Number(toStr),
      when: strongMatch ? unescapeHtml(strongMatch[1]) : "",
      text: textMatch ? unescapeHtml(textMatch[1]) : "",
      reasonSignals,
      reasonLabels,
      hasLoudestBtn: html.includes("data-hl-loudest"),
      hasJumpBtn: html.includes("data-hl-jump"),
    };
  };

  const body = new DomNode("body");
  body.isConnected = true;
  const document = {
    body,
    createElement: (tag) => new DomNode(tag),
  };

  const project = structuredClone(projectDoc);
  const state = {
    connected: true,
    exporting: false,
    gesture: null,
    compCtx: null,
    disabledTracks: new Set(project.disabledTracks || []),
    hiddenTracks: new Set(project.hiddenTracks || []),
  };
  const runtime = { projectId: "proj_synth", highlightFacts: null };
  const TRACK_IDS = new Set((project.tracks || [{ id: "V2" }, { id: "V1" }, { id: "A1" }]).map((t) => t.id));
  const uiText = (key, vars) => V.t(lang, key, vars);
  const getMedia = (id) => (project.media || []).find((m) => m && m.id === id) || null;
  const liveFetch = (u, init) => fetch(u.startsWith("/") ? baseUrl + u : u, init);

  const fnSrc = [
    lift("async function highlightSignals("),
    lift("function highlightReasonText("),
    lift("async function showHighlightCandidates("),
    "return { highlightSignals, highlightReasonText, showHighlightCandidates };",
  ].join("\n\n");

  const compiled = new Function(
    "ctx",
    `with (ctx) {\n${fnSrc}\n}`
  )({
    MontClipHighlightCandidates: H,
    MontClipCaptions: Captions,
    MontClipDanmaku: Danmaku,
    CompLib: Comp,
    MontClipBeats: { mono: (chs) => chs[0] || new Float32Array(0) },
    project,
    state,
    runtime,
    TRACK_IDS,
    compCtxId: () => null,
    getMedia,
    fetch: liveFetch,
    renderAudioMix: async () => { throw new Error("renderAudioMix fallback must not run when connected to server"); },
    uiText,
    escapeHtml,
    document,
    projectJSON: () => project,
    stopLoudestPreview: () => {},
    startLoudestPreview: () => {},
    keepHighlightRanges: () => ({ kept: [] }),
    toast: () => {},
    pause: () => {},
    play: () => {},
    setTime: () => {},
  });

  return {
    async runDialog() {
      body.children = [];
      runtime.highlightFacts = null;
      await compiled.showHighlightCandidates();
      const dialog = body.children.find((el) => el.className === "highlight-dialog");
      a.ok(dialog, "UI dialog mounted");
      const statusEl = dialog.querySelector("[data-hl-status]");
      const listEl = dialog.querySelector("[data-hl-list]");
      const cards = (listEl ? listEl.children : []).map((el, i) => parseRenderedCard(el, i));
      const facts = runtime.highlightFacts ? runtime.highlightFacts.cards : [];
      a.equal(cards.length, facts.length, "UI DOM card count matches runtime.highlightFacts.cards");
      const merged = cards.map((c, i) => ({
        ...c,
        score: facts[i].score,
      }));
      return {
        statusText: statusEl ? statusEl.textContent : "",
        cards: merged,
      };
    },
  };
}

function projectHeadlessToUiShape(candidates) {
  return candidates.map((c) => ({
    rank: c.rank,
    from: c.from,
    to: c.to,
    when: c.when,
    text: Array.from(c.text || "").length > 120 ? Array.from(c.text).slice(0, 120).join("") + "…" : (c.text || ""),
    reasonSignals: c.reasons.map((r) => r.signal),
    reasonLabels: c.reasonLabels,
    hasLoudestBtn: Boolean(c.loudestWindow),
    hasJumpBtn: true,
    score: c.score,
  }));
}

async function assertFourWayZeroToleranceParity(t, projectDoc, curve, { lang = "zh-CN" } = {}) {
  const dir = makeDataDir(t, projectDoc);
  const wavAbs = path.join(dir, "media", "synthetic_demo.wav");
  const size = writeSyntheticWav(wavAbs, 60);
  const docWithSize = structuredClone(projectDoc);
  for (const m of docWithSize.media) {
    if (m.src === "/media/synthetic_demo.wav") m.size = size;
  }
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(docWithSize, null, 2));
  seedLoudnessCache(dir, wavAbs, curve, 0);

  const srv = await startServer(t, dir);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // 1. Headless REST GET (no editor window open)
  const getRes = await fetch(`${srv.base}/api/highlight-candidates?language=${encodeURIComponent(lang)}&computeSignals=false`);
  a.equal(getRes.status, 200);
  const restGet = await getRes.json();

  // 2. Headless REST POST (no editor window open)
  const postRes = await fetch(`${srv.base}/api/highlight-candidates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: lang, computeSignals: false }),
  });
  a.equal(postRes.status, 200);
  const restPost = await postRes.json();

  // 3. Headless stdio MCP tool (no editor window open)
  const mcpCall = await mcp.callTool("montclip_highlight_candidates", { language: lang, computeSignals: false });
  a.equal(mcpCall.isError, false, mcpCall.text);
  const mcpOut = JSON.parse(mcpCall.text);

  // Zero-tolerance equality across all three headless surfaces
  a.deepStrictEqual(restPost, restGet, "REST POST and REST GET must match identically");
  a.deepStrictEqual(mcpOut, restGet, "MCP montclip_highlight_candidates and REST GET must match identically");

  // 4. Real UI code lifted from app/app.js reading from the same live server
  const ui = createLiveUiRunner({ baseUrl: srv.base, projectDoc: docWithSize, lang });
  const uiOut = await ui.runDialog();

  // Zero-tolerance item-by-item comparison: count, order (rank), start/end (from, to), score, reasons, labels, loudestWindow
  a.equal(restGet.count, uiOut.cards.length);
  a.equal(mcpOut.count, uiOut.cards.length);
  a.deepStrictEqual(projectHeadlessToUiShape(restGet.candidates), uiOut.cards, "REST vs UI candidate cards must match item-by-item with zero tolerance");
  a.deepStrictEqual(projectHeadlessToUiShape(mcpOut.candidates), uiOut.cards, "MCP vs UI candidate cards must match item-by-item with zero tolerance");

  return { dir, srv, mcp, restGet, mcpOut, uiOut };
}

/* ══════════════════════════════════════════════════════════════════════════
 * TESTS
 * ══════════════════════════════════════════════════════════════════════════ */

test("1. single-source static check passes on repo and fails red on duplicated implementation counter-examples", (t) => {
  const ok = verifySingleCandidateSource(ROOT);
  a.deepStrictEqual(ok, { ok: true, canonical: "highlight-candidates.js" });
  a.strictEqual(Service.H, H, "server/highlight-candidates-service.js exports the exact same module object as root highlight-candidates.js");

  // Build minimal repo mirror in tmpDir to test negative counter-examples
  const makeMirror = (prefix) => {
    const fakeRoot = tmpDir(t, prefix);
    for (const rel of [
      "highlight-candidates.js",
      "index.html",
      "app/app.js",
      "server/highlight-candidates-service.js",
      "server/server.js",
      "server/mcp-server.js",
      "docs/demo/highlight-candidates.js",
    ]) {
      const dst = path.join(fakeRoot, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), dst);
    }
    return fakeRoot;
  };

  // Sanity: clean mirror passes
  const cleanMirror = makeMirror("mc461-clean-");
  a.equal(verifySingleCandidateSource(cleanMirror).ok, true);

  // Counter-example A: copying a second implementation file into server/ fails red
  const dupFileMirror = makeMirror("mc461-dupfile-");
  fs.writeFileSync(
    path.join(dupFileMirror, "server", "copied-highlight-candidates.js"),
    `"use strict";\nconst DEFAULTS = { loudMinDb: 4, danmakuMinRatio: 2.5 };\nfunction candidates(input) { return []; }\nmodule.exports = { DEFAULTS, candidates };\n`
  );
  a.throws(
    () => verifySingleCandidateSource(dupFileMirror),
    /Duplicate highlight-candidate implementation detected in: server\/copied-highlight-candidates\.js/,
    "Copied server implementation must make the static check fail red"
  );

  // Counter-example B: leaving a stale app/highlight-candidates.js copy fails red
  const staleAppMirror = makeMirror("mc461-staleapp-");
  fs.copyFileSync(path.join(ROOT, "highlight-candidates.js"), path.join(staleAppMirror, "app", "highlight-candidates.js"));
  a.throws(
    () => verifySingleCandidateSource(staleAppMirror),
    /Stale page-only copy still exists at app\/highlight-candidates\.js/
  );

  // Counter-example C: inlining duplicated candidate threshold logic in app/app.js fails red
  const inlineMirror = makeMirror("mc461-inline-");
  fs.appendFileSync(
    path.join(inlineMirror, "app", "app.js"),
    "\nfunction localCopy() { const d = { loudMinDb: 4, danmakuMinRatio: 2.5 }; return d; }\n"
  );
  a.throws(
    () => verifySingleCandidateSource(inlineMirror),
    /Duplicate highlight-candidate implementation detected in: app\/app\.js/
  );
});

test("2. montclip_highlights is untouched, zero dependencies added, and capability/manifest wiring is complete", () => {
  a.notStrictEqual(Highlights, H, "highlights.js (montage cut) and highlight-candidates.js (candidate cards) remain distinct");
  a.equal(typeof Highlights.pick, "function");

  const mcpSrc = fs.readFileSync(path.join(ROOT, "server", "mcp-server.js"), "utf8");
  a.match(mcpSrc, /case "montclip_highlights":\s*return highlightsTool\(args\);/);
  a.match(mcpSrc, /case "montclip_highlight_candidates":\s*return highlightCandidatesTool\(args\);/);

  const capEntry = Cap.get("montclip_highlight_candidates");
  a.ok(capEntry, "montclip_highlight_candidates registered in capabilities.js");
  a.equal(capEntry.risk, "read", "montclip_highlight_candidates is read-only");
  a.deepStrictEqual(capEntry.summary, {
    "zh-CN": "找出当前时间线或某段录像里的高光候选片段，和界面里用同一套找法",
    en: "Find highlight candidate ranges on the timeline or in a recording, the same way the editor does",
  });

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const toolNames = McpTools.map((t) => t.name);
  a.equal(toolNames.length, 34);
  a.ok(toolNames.includes("montclip_highlights"));
  a.ok(toolNames.includes("montclip_highlight_candidates"));
  a.deepStrictEqual(
    manifest.tools.map((t) => t.name).sort(),
    toolNames.slice().sort(),
    "manifest.json and server/mcp-tools.js list identical tools"
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  a.equal(pkg.dependencies, undefined, "zero runtime dependencies in package.json");
  a.equal(pkg.devDependencies, undefined, "zero devDependencies in package.json");
  a.equal(fs.existsSync(path.join(ROOT, "package-lock.json")), false, "no lockfile added");
});

test("3a. zero-tolerance UI vs REST vs MCP parity: 0 candidates (nothing-stands-out)", async (t) => {
  const doc = {
    name: "SYNTHETIC_ZERO",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 1,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a1", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("c1", 5, 5, "平稳合成语速甲乙丙丁"),
      captionClip("c2", 20, 5, "平稳合成语速戊己庚辛"),
      captionClip("c3", 40, 5, "平稳合成语速壬癸子丑"),
    ],
  };
  const flatCurve = makeLoudnessBins(60, () => -30);
  const { restGet, uiOut } = await assertFourWayZeroToleranceParity(t, doc, flatCurve);
  a.equal(restGet.count, 0);
  a.deepStrictEqual(restGet.candidates, []);
  a.equal(restGet.emptyReason, "nothing-stands-out");
  a.equal(uiOut.cards.length, 0);
  a.equal(uiOut.statusText, V.t("zh-CN", "own.hl-empty-nothing-stands-out"));
});

test("3b. zero-tolerance UI vs REST vs MCP parity: 1 candidate (zh-CN and en)", async (t) => {
  const doc = {
    name: "SYNTHETIC_ONE",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 3,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a1", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("c1", 4, 6, "前半段普通合成句子"),
      captionClip("c2", 18, 6, "唯一一处高能量合成段落"),
      captionClip("c3", 36, 6, "后半段普通合成句子"),
    ],
  };
  const oneCurve = makeLoudnessBins(60, (sec) => (sec >= 18 && sec < 24 ? -10 : -30));
  const zh = await assertFourWayZeroToleranceParity(t, doc, oneCurve, { lang: "zh-CN" });
  a.equal(zh.restGet.count, 1);
  a.equal(zh.restGet.emptyReason, null);
  a.equal(zh.restGet.candidates[0].rank, 1);
  a.equal(zh.restGet.candidates[0].from, 18);
  a.equal(zh.restGet.candidates[0].to, 24);
  a.deepStrictEqual(zh.restGet.candidates[0].loudestWindow, { from: 18, to: 24, peak: 18, db: -10 });

  const en = await assertFourWayZeroToleranceParity(t, doc, oneCurve, { lang: "en" });
  a.equal(en.restGet.count, 1);
  a.match(en.restGet.candidates[0].when, /0:18–0:24/);
  a.equal(en.restGet.candidates[0].reasonLabels[0].text, "Louder than usual");
});

test("3c. zero-tolerance UI vs REST vs MCP parity: multiple candidates with tied scores preserve exact tie-break order", async (t) => {
  const doc = {
    name: "SYNTHETIC_TIES",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 4,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a1", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("c_a", 10, 6, "并列得分甲段"),
      captionClip("c_b", 24, 6, "并列得分乙段"),
      captionClip("c_c", 40, 6, "并列得分丙段"),
    ],
  };
  // Baseline across 120 bins is -30 dBFS (84 bins at -30, 36 bins loud); all three captions have identical 6-char length (1.0 char/s).
  // At >= +24 dB above baseline, loudness score saturates at 0.55 (`Math.min(1, above / 24) * 0.55 = 0.55`):
  // - [10, 16) -> -6 dBFS (+24 dB mean, +24 dB peak) -> score = 0.55
  // - [24, 30) -> -6 dBFS (+24 dB mean, +24 dB peak) -> score = 0.55 (ties on score, value & peak; broken by earlier `from`: 10 < 24)
  // - [40, 46) -> -4 dBFS (+26 dB mean, +26 dB peak) -> score = 0.55 (ties on score = 0.55; broken first by louder `value`: 26 > 24)
  const tiedCurve = makeLoudnessBins(60, (sec) => {
    if (sec >= 10 && sec < 16) return -6;
    if (sec >= 24 && sec < 30) return -6;
    if (sec >= 40 && sec < 46) return -4;
    return -30;
  });

  const { restGet, mcpOut, uiOut } = await assertFourWayZeroToleranceParity(t, doc, tiedCurve);
  a.equal(restGet.count, 3);
  a.deepStrictEqual(
    restGet.candidates.map((c) => ({ rank: c.rank, from: c.from, to: c.to, score: c.score })),
    [
      { rank: 1, from: 40, to: 46, score: 0.55 },
      { rank: 2, from: 10, to: 16, score: 0.55 },
      { rank: 3, from: 24, to: 30, score: 0.55 },
    ],
    "Tied 0.55 candidates break ties by louder mean first ([40,46]), then earlier start time ([10,16] before [24,30])"
  );
  a.deepStrictEqual(
    mcpOut.candidates.map((c) => [c.rank, c.from, c.to, c.score]),
    uiOut.cards.map((c) => [c.rank, c.from, c.to, c.score])
  );
});

test("3d. zero-tolerance UI vs REST vs MCP parity: candidates touching start (0.0s) and end (60.0s) + main 22061e56 golden lock", async (t) => {
  // Pure synthetic danmaku: empty text "", zero nicknames, zero real chat strings.
  const danmakuItems = [];
  for (let i = 0; i < 20; i++) danmakuItems.push([34.2 + i * 0.25, 8, null, 1, 16777215, ""]);
  danmakuItems.push([2.0, 8, null, 1, 16777215, ""], [16.0, 8, null, 1, 16777215, ""]);

  const doc = {
    name: "SYNTHETIC_REDACTED",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 2,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a_main", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("cap_1", 0, 5, "开场试音紧贴起点段落"),
      captionClip("cap_2", 7, 5, "中间平稳过渡段落"),
      captionClip("cap_3", 14, 6, "第一处高声热闹段落"),
      captionClip("cap_4", 23, 8, "普通讲解平稳段落"),
      captionClip("cap_5", 34, 6, "第二处高声加弹幕爆发段落"),
      captionClip("cap_6", 43, 9, "收尾前平稳过渡段落"),
      captionClip("cap_7", 55, 5, "紧贴录像结尾收束高声段落"),
    ],
    danmaku: [{
      id: "dm_synth",
      mediaId: "m_synth",
      name: "synthetic.xml",
      format: "bilibili",
      recordStart: null,
      imported: "2026-12-08T00:00:00.000Z",
      count: danmakuItems.length,
      skipped: { special: 0, invalid: 0, gift: 0, sc: 0, guard: 0, toast: 0 },
      v: 1,
      fields: ["t", "dur", "sent", "mode", "color", "text"],
      items: danmakuItems,
    }],
  };

  const edgeCurve = makeLoudnessBins(60, (sec) => {
    if (sec >= 0 && sec < 5) return -12;
    if (sec >= 14 && sec < 20) return -10;
    if (sec >= 34 && sec < 40) return -10;
    if (sec >= 55 && sec <= 60) return -14;
    return -30;
  });

  const { dir, srv, mcp, restGet, uiOut } = await assertFourWayZeroToleranceParity(t, doc, edgeCurve);
  a.ok(restGet.candidates.some((c) => c.from === 0), "includes candidate touching recording start 0.0s");
  a.ok(restGet.candidates.some((c) => c.to === 60), "includes candidate touching recording end 60.0s");

  // Golden lock against Win11 baseline captured on main 22061e56a047e82c80502492143dfbea72c6ef5a
  a.deepStrictEqual(
    uiOut.cards.map((c) => ({ rank: c.rank, from: c.from, to: c.to, when: c.when, score: c.score, reasonLabels: c.reasonLabels })),
    [
      {
        rank: 1,
        from: 34,
        to: 40,
        when: "0:34–0:40（6 秒）",
        score: 0.908,
        reasonLabels: [
          { text: "比平时响", title: "比整场平时的音量高 20 分贝（最响处高 20 分贝） · 0:34–0:40" },
          { text: "弹幕 20 条，是平时的 9.1 倍", title: "0:34–0:40" },
        ],
      },
      {
        rank: 2,
        from: 14,
        to: 20,
        when: "0:14–0:20（6 秒）",
        score: 0.458,
        reasonLabels: [
          { text: "比平时响", title: "比整场平时的音量高 20 分贝（最响处高 20 分贝） · 0:14–0:20" },
        ],
      },
      {
        rank: 3,
        from: 55,
        to: 60,
        when: "0:55–1:00（5 秒）",
        score: 0.417,
        reasonLabels: [
          { text: "比平时响", title: "比整场平时的音量高 16 分贝（最响处高 16 分贝） · 0:55–1:00" },
          { text: "说话比平时快（约 1.5 倍）", title: "0:55–1:00" },
        ],
      },
      {
        rank: 4,
        from: 0,
        to: 5,
        when: "0:00–0:05（5 秒）",
        score: 0.413,
        reasonLabels: [
          { text: "比平时响", title: "比整场平时的音量高 18 分贝（最响处高 18 分贝） · 0:00–0:05" },
        ],
      },
    ],
    "UI and headless cards match main 22061e56a047e82c80502492143dfbea72c6ef5a baseline byte-for-byte"
  );

  // 3e: Also verify headless `mediaId` recording scope (matching Auto Slices recording inspection in app/app.js) and parked `sequenceId`
  const mediaRes = await fetch(`${srv.base}/api/highlight-candidates?mediaId=m_synth&computeSignals=false`);
  a.equal(mediaRes.status, 200);
  const mediaJson = await mediaRes.json();
  const mediaMcp = JSON.parse((await mcp.callTool("montclip_highlight_candidates", { mediaId: "m_synth", computeSignals: false })).text);
  a.deepStrictEqual(mediaMcp, mediaJson, "mediaId scope matches identically between REST and MCP");
  a.equal(mediaJson.scope, "media");
  a.equal(mediaJson.mediaId, "m_synth");
  const expectedMediaRaw = H.candidates({
    duration: 60,
    sentences: [],
    loudness: edgeCurve,
    danmaku: danmakuItems.map((it) => ({ t: it[0] })),
  });
  a.deepStrictEqual(
    mediaJson.candidates.map((c) => ({ rank: c.rank, from: c.from, to: c.to, score: c.score })),
    expectedMediaRaw.map((c) => ({ rank: c.rank, from: c.from, to: c.to, score: c.score })),
    "mediaId scope matches Auto Slices direct H.candidates({duration, sentences:[], loudness, danmaku}) with zero tolerance"
  );

  // Add a parked sequence to project.json and query it by sequenceId without switching the active sequence
  const docWithSeq = JSON.parse(fs.readFileSync(path.join(dir, "project.json"), "utf8"));
  docWithSeq.sequence = "main";
  docWithSeq.sequences = [
    { id: "main", name: "Main" },
    {
      id: "seq_parked",
      name: "Parked",
      width: 1280,
      height: 720,
      fps: 30,
      tracks: docWithSeq.tracks,
      clips: [
        { id: "a_p", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 14, duration: 20, props: { volume: 1 } },
        captionClip("cp_1", 0, 6, "停靠序列高光段"),
        captionClip("cp_2", 8, 12, "停靠序列平稳段"),
      ],
    },
  ];
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(docWithSeq, null, 2));

  const seqRes = await fetch(`${srv.base}/api/highlight-candidates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sequenceId: "seq_parked", computeSignals: false }),
  });
  a.equal(seqRes.status, 200);
  const seqJson = await seqRes.json();
  const seqMcp = JSON.parse((await mcp.callTool("montclip_highlight_candidates", { sequenceId: "seq_parked", computeSignals: false })).text);
  a.deepStrictEqual(seqMcp, seqJson);
  a.equal(seqJson.scope, "sequence");
  a.equal(seqJson.sequenceId, "seq_parked");
  a.equal(seqJson.count, 1);
  a.equal(seqJson.candidates[0].from, 0);
  a.equal(seqJson.candidates[0].to, 6);
});

test("4. missing project, missing sequence/media, ungenerated signals, and invalid parameters fail explicitly (never 0 candidates)", async (t) => {
  const username = os.userInfo().username;
  const doc = {
    name: "SYNTHETIC_ERR",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 1,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [
      { id: "m_uncached", name: "uncached.wav", kind: "audio", src: "/media/uncached.wav", duration: 30 },
      { id: "m_missing_file", name: "gone.wav", kind: "audio", src: "/media/gone.wav", duration: 30 },
    ],
    clips: [
      { id: "a1", mediaId: "m_uncached", kind: "audio", track: "A1", start: 0, in: 0, duration: 30, props: { volume: 1 } },
    ],
  };
  const dir = makeDataDir(t, doc);
  writeSyntheticWav(path.join(dir, "media", "uncached.wav"), 30);

  const srv = await startServer(t, dir);
  const mcp = startMcp(t, dir);
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  const assertNoPathLeak = (text) => {
    a.ok(!text.includes(dir), "error response must never leak MONTCLIP_DATA_DIR path");
    if (username && username.length >= 3) {
      a.ok(!text.toLowerCase().includes(`\\${username.toLowerCase()}\\`), "error response must never leak OS username path");
    }
  };

  // 4a. Signals not generated (uncached loudness with computeSignals:false) -> 422 SIGNALS_NOT_GENERATED
  {
    const res = await fetch(`${srv.base}/api/highlight-candidates?computeSignals=false`);
    a.equal(res.status, 422);
    const body = await res.json();
    a.equal(body.ok, false);
    a.equal(body.code, "SIGNALS_NOT_GENERATED");
    a.equal(body.candidates, undefined, "must not return candidates:[] when signals are missing");
    a.match(body.error, /m_uncached/);
    assertNoPathLeak(JSON.stringify(body));

    const mRes = await mcp.callTool("montclip_highlight_candidates", { computeSignals: false });
    a.equal(mRes.isError, true);
    a.match(mRes.text, /SIGNALS_NOT_GENERATED[\s\S]*m_uncached/);
    assertNoPathLeak(mRes.text);
  }

  // 4b. Media file missing on disk -> 422 SIGNALS_MISSING
  {
    const res = await fetch(`${srv.base}/api/highlight-candidates?mediaId=m_missing_file`);
    a.equal(res.status, 422);
    const body = await res.json();
    a.equal(body.ok, false);
    a.equal(body.code, "SIGNALS_MISSING");
    a.equal(body.candidates, undefined);
    a.match(body.error, /m_missing_file/);
    assertNoPathLeak(JSON.stringify(body));

    const mRes = await mcp.callTool("montclip_highlight_candidates", { mediaId: "m_missing_file" });
    a.equal(mRes.isError, true);
    a.match(mRes.text, /SIGNALS_MISSING[\s\S]*m_missing_file/);
    assertNoPathLeak(mRes.text);
  }

  // 4c. Unknown sequenceId and unknown mediaId -> 404 SEQUENCE_NOT_FOUND / MEDIA_NOT_FOUND
  {
    const sRes = await fetch(`${srv.base}/api/highlight-candidates?sequenceId=seq_does_not_exist`);
    a.equal(sRes.status, 404);
    const sBody = await sRes.json();
    a.equal(sBody.code, "SEQUENCE_NOT_FOUND");
    a.equal(sBody.candidates, undefined);

    const smRes = await mcp.callTool("montclip_highlight_candidates", { sequenceId: "seq_does_not_exist" });
    a.equal(smRes.isError, true);
    a.match(smRes.text, /SEQUENCE_NOT_FOUND/);

    const mRes = await fetch(`${srv.base}/api/highlight-candidates?mediaId=m_does_not_exist`);
    a.equal(mRes.status, 404);
    const mBody = await mRes.json();
    a.equal(mBody.code, "MEDIA_NOT_FOUND");
    a.equal(mBody.candidates, undefined);

    const mmRes = await mcp.callTool("montclip_highlight_candidates", { mediaId: "m_does_not_exist" });
    a.equal(mmRes.isError, true);
    a.match(mmRes.text, /MEDIA_NOT_FOUND/);
  }

  // 4d. Invalid arguments -> 400 INVALID_CANDIDATE_ARGS (REST + MCP)
  for (const badBody of [
    { max: 0 },
    { max: 1001 },
    { language: "fr" },
    { computeSignals: "yes" },
    { bogusField: 1 },
    { sequenceId: "main", mediaId: "m_uncached" },
  ]) {
    const res = await fetch(`${srv.base}/api/highlight-candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(badBody),
    });
    a.equal(res.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
    const body = await res.json();
    a.equal(body.ok, false);
    a.equal(body.code, "INVALID_CANDIDATE_ARGS");
    a.equal(body.candidates, undefined);

    const mRes = await mcp.callTool("montclip_highlight_candidates", badBody);
    a.equal(mRes.isError, true, `Expected MCP error for ${JSON.stringify(badBody)}`);
  }

  // Malformed JSON & explicit __proto__ key over raw HTTP POST -> 400 INVALID_CANDIDATE_ARGS
  {
    const badJson = await fetch(`${srv.base}/api/highlight-candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    a.equal(badJson.status, 400);
    a.equal((await badJson.json()).code, "INVALID_CANDIDATE_ARGS");

    const protoJson = await fetch(`${srv.base}/api/highlight-candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"__proto__":{"polluted":true}}',
    });
    a.equal(protoJson.status, 400);
    a.equal((await protoJson.json()).code, "INVALID_CANDIDATE_ARGS");
    a.equal(({}).polluted, undefined);
  }

  // 4e. Empty timeline & muted-video-only timeline -> 422 SIGNALS_MISSING (never 0 candidates)
  {
    const mutedDoc = {
      ...doc,
      media: [{ id: "m_vid", name: "v.mp4", kind: "video", src: "/media/v.mp4", duration: 20 }],
      clips: [{ id: "v1", mediaId: "m_vid", kind: "video", track: "V1", start: 0, in: 0, duration: 20, props: { volume: 0 } }],
    };
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(mutedDoc, null, 2));
    const res = await fetch(`${srv.base}/api/highlight-candidates`);
    a.equal(res.status, 422);
    a.equal((await res.json()).code, "SIGNALS_MISSING");

    const emptyDoc = { ...doc, clips: [] };
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(emptyDoc, null, 2));
    const eRes = await fetch(`${srv.base}/api/highlight-candidates`);
    a.equal(eRes.status, 422);
    a.equal((await eRes.json()).code, "SIGNALS_MISSING");
  }

  // 4f. Missing project.json -> 404 PROJECT_NOT_FOUND across REST and MCP
  {
    fs.unlinkSync(path.join(dir, "project.json"));
    const res = await fetch(`${srv.base}/api/highlight-candidates`);
    a.equal(res.status, 404);
    const body = await res.json();
    a.equal(body.ok, false);
    a.equal(body.code, "PROJECT_NOT_FOUND");
    a.equal(body.candidates, undefined);
    assertNoPathLeak(JSON.stringify(body));

    const mRes = await mcp.callTool("montclip_highlight_candidates", {});
    a.equal(mRes.isError, true);
    a.match(mRes.text, /PROJECT_NOT_FOUND/);
    assertNoPathLeak(mRes.text);
  }
});

test("5. embedded Cindy auth boundary (MONTCLIP_HOST=cindy) protects /api/highlight-candidates identically to other /api routes", async (t) => {
  const doc = {
    name: "SYNTHETIC_EMBED",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 1,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a1", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("c1", 18, 6, "鉴权边界合成高光句"),
    ],
  };
  const dir = makeDataDir(t, doc);
  const wavAbs = path.join(dir, "media", "synthetic_demo.wav");
  writeSyntheticWav(wavAbs, 60);
  seedLoudnessCache(dir, wavAbs, makeLoudnessBins(60, (sec) => (sec >= 18 && sec < 24 ? -10 : -30)), 0);

  const token = crypto.randomBytes(32).toString("hex");
  const base = await launch(t, dir, token);

  const unauth = await fetch(`${base}/api/highlight-candidates?computeSignals=false`);
  a.ok(unauth.status === 401 || unauth.status === 403, `Unauthenticated request must be rejected, got ${unauth.status}`);

  const authed = await fetch(`${base}/api/highlight-candidates?computeSignals=false`, {
    headers: { "X-MontClip-Session": token },
  });
  a.equal(authed.status, 200);
  const body = await authed.json();
  a.equal(body.ok, true);
  a.equal(body.count, 1);
  a.equal(body.candidates[0].from, 18);
  a.equal(body.candidates[0].to, 24);
});

test("6. zero network activity across the entire highlight-candidates call chain (static module closure + runtime socket/DNS/fetch interception)", async (t) => {
  // Static check over every module loaded by highlight-candidates + server/highlight-candidates-service
  const chainFiles = [
    "highlight-candidates.js",
    "server/highlight-candidates-service.js",
    "server/signals.js",
    "captions.js",
    "danmaku.js",
    "comp.js",
    "sequences.js",
    "media-lib.js",
    "ui-preferences.js",
    "server/external-ffmpeg.js",
  ];
  const netApiRe = /\brequire\(\s*["'](?:node:)?(?:http|https|http2|net|tls|dns|dgram|undici)["']\s*\)|\bfetch\s*\(|\bnew\s+WebSocket\s*\(|\bXMLHttpRequest\b/;
  for (const rel of chainFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    a.doesNotMatch(src, netApiRe, `${rel} must not import or invoke any network client API`);
  }
  // MCP handler also calls findHighlightCandidates directly in-process (never opening an HTTP socket)
  const mcpSrc = fs.readFileSync(path.join(ROOT, "server/mcp-server.js"), "utf8");
  const fnStart = mcpSrc.indexOf("async function highlightCandidatesTool(");
  const fnEnd = mcpSrc.indexOf("\n}\n", fnStart);
  a.ok(fnStart >= 0 && fnEnd > fnStart);
  const fnBody = mcpSrc.slice(fnStart, fnEnd);
  a.doesNotMatch(fnBody, /\bapiJSON\b|\bfetch\s*\(|\bhttp\b|\bhttps\b/, "highlightCandidatesTool runs purely in-process with zero network calls");

  // Runtime interception of Node http, https, net, tls, dns, and global fetch during sequence, mediaId, and error runs
  const http = require("node:http");
  const https = require("node:https");
  const net = require("node:net");
  const tls = require("node:tls");
  const dns = require("node:dns");

  const doc = {
    name: "SYNTHETIC_NO_NET",
    width: 1280,
    height: 720,
    fps: 30,
    revision: 1,
    tracks: [{ id: "V2", kind: "video" }, { id: "V1", kind: "video" }, { id: "A1", kind: "audio" }],
    media: [{ id: "m_synth", name: "synthetic_demo.wav", kind: "audio", src: "/media/synthetic_demo.wav", duration: 60 }],
    clips: [
      { id: "a1", mediaId: "m_synth", kind: "audio", track: "A1", start: 0, in: 0, duration: 60, props: { volume: 1 } },
      captionClip("c1", 18, 6, "纯本机零联网核验段落"),
    ],
  };
  const dir = makeDataDir(t, doc);
  const wavAbs = path.join(dir, "media", "synthetic_demo.wav");
  writeSyntheticWav(wavAbs, 60);
  seedLoudnessCache(dir, wavAbs, makeLoudnessBins(60, (sec) => (sec >= 18 && sec < 24 ? -10 : -30)), 0);
  const sigInst = Signals.createSignals({ dir: path.join(dir, "analysis", "signals"), ffmpeg: () => "unused" });
  const resolveSrc = (src) => (src === "/media/synthetic_demo.wav" ? wavAbs : null);
  const projectFile = path.join(dir, "project.json");

  const attempted = [];
  const patches = [
    [http, "request"],
    [http, "get"],
    [https, "request"],
    [https, "get"],
    [net, "connect"],
    [net, "createConnection"],
    [tls, "connect"],
    [dns, "lookup"],
    [dns, "resolve"],
    [globalThis, "fetch"],
  ];
  const saved = patches.map(([obj, key]) => [obj, key, obj[key]]);
  for (const [obj, key] of patches) {
    obj[key] = (...callArgs) => {
      attempted.push(`${key}(${String(callArgs[0] || "")})`);
      throw new Error(`Unexpected network call: ${key}`);
    };
  }
  try {
    const seqOut = await Service.findHighlightCandidates({ language: "zh-CN", computeSignals: false }, { projectFile, resolveSrc, signals: sigInst });
    a.equal(seqOut.count, 1);
    const mediaOut = await Service.findHighlightCandidates({ mediaId: "m_synth", computeSignals: false }, { projectFile, resolveSrc, signals: sigInst });
    a.equal(mediaOut.count, 1);
    await a.rejects(
      () => Service.findHighlightCandidates({ mediaId: "m_missing" }, { projectFile, resolveSrc, signals: sigInst }),
      (err) => err && err.code === "MEDIA_NOT_FOUND"
    );
  } finally {
    for (const [obj, key, orig] of saved) obj[key] = orig;
  }
  a.deepStrictEqual(attempted, [], "zero network/socket/DNS/fetch calls across sequence, mediaId, and error paths");
});
