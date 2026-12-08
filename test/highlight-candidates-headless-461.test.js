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
//__PART2__
