"use strict";
/* #398 — Weighted CJK/ASCII/Emoji display-width line breaking (1.0 / 0.5, default max 18.0),
   UTF-16 surrogate-pair (Unicode codepoint) safe per-word karaoke/highlight on shared drawFrame(t),
   and automatic invalidation of stale word anchors when caption text is edited without new words. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const C = require("../captions.js");
const ProjectOps = require("../server/project-ops.js");
const { ROOT, makeDataDir, readProject, seedProject, startServer, startMcp } = require("./helpers");

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertNoLoneSurrogates(str, label = "") {
  assert.equal(typeof str, "string", label);
  assert.equal(LONE_SURROGATE_RE.test(str), false, `lone UTF-16 surrogate in ${label}: ${JSON.stringify(str)}`);
}

test("V1a: charWeight, weightedWidth and strict maxWeightedWidth validation", () => {
  assert.equal(C.DEFAULT_MAX_WEIGHTED_WIDTH, 18);
  // CJK Hanzi (BMP + Extension B 4-byte), fullwidth punctuation/symbols, and Emoji count as 1.0
  for (const ch of ["中", "文", "𠮷", "𠀋", "，", "。", "！", "？", "【", "】", "　", "🎤", "🔥", "🎉"]) {
    assert.equal(C.charWeight(ch), 1.0, `expected weight 1.0 for ${ch}`);
  }
  // ASCII letters, digits, halfwidth space and halfwidth punctuation count as 0.5
  for (const ch of ["A", "z", "0", "9", " ", ",", ".", "!", "?", "-", "/"]) {
    assert.equal(C.charWeight(ch), 0.5, `expected weight 0.5 for ${JSON.stringify(ch)}`);
  }
  assert.equal(C.weightedWidth("今天直播间"), 5.0);
  assert.equal(C.weightedWidth("MontClip 2026!"), 7.0);
  assert.equal(C.weightedWidth("嗨🎤𠮷A1 "), 4.5);

  // Invalid maxWeightedWidth values must throw rather than silently pass or loop forever
  for (const bad of [0, -1, -18, NaN, Infinity, -Infinity, null, "", "18", false, {}]) {
    assert.throws(() => C.breakLines("测试文本", { maxWeightedWidth: bad }), /maxWeightedWidth/);
    assert.throws(() => C.cues([{ w: "测试", s: 0, e: 0.5 }], { maxWeightedWidth: bad }), /maxWeightedWidth/);
    assert.throws(() => C.fit([{ start: 0, end: 1, text: "测试" }], { maxWeightedWidth: bad }), /maxWeightedWidth/);
    assert.throws(() => C.metrics("subtitle", 1920, 1080, { maxWeightedWidth: bad }), /maxWeightedWidth/);
  }
  assert.equal(C.metrics("subtitle", 1920, 1080, { maxWeightedWidth: 14.5 }).maxWeightedWidth, 14.5);
});

test("V1b: pure Chinese (<=18 stays intact, 19+ breaks at punctuation/pause), pure English (~36 halfwidth without splitting words/numbers), mixed CJK+EN+digits, and codepoint fallback", () => {
  // 1. Pure Chinese <= 18 chars: stays 1 line, weightedWidth <= 18.0
  const zh18 = "今天我们一起来测试全新的智能字幕系统";
  assert.equal([...zh18].length, 18);
  const zh18Lines = C.breakLines(zh18);
  assert.deepEqual(zh18Lines, [zh18]);
  assert.ok(zh18Lines.every((l) => C.weightedWidth(l) <= 18.0));

  // Pure Chinese 19+ chars with clause punctuation: breaks at punctuation first, every line <= 18.0
  const zhPunct = "今天直播间来了很多新朋友，欢迎大家一起交流互动";
  const zhPunctLines = C.breakLines(zhPunct);
  assert.deepEqual(zhPunctLines, ["今天直播间来了很多新朋友，", "欢迎大家一起交流互动"]);
  assert.ok(zhPunctLines.every((l) => C.weightedWidth(l) <= 18.0));

  // Pure Chinese 19+ chars in timed cues with speech pause: breaks at pause and keeps every line <= 18.0
  const zhPauseWords = [..."今天直播间来了很多新朋友欢迎大家一起来互动聊天呀"].map((ch, i) => ({
    w: ch,
    s: i < 12 ? i * 0.2 : 3.2 + (i - 12) * 0.2,
    e: i < 12 ? i * 0.2 + 0.18 : 3.2 + (i - 12) * 0.2 + 0.18,
  }));
  const zhCues = C.cues(zhPauseWords, { fps: 30 });
  assert.equal(zhCues.length, 2);
  assert.equal(zhCues[0].text, "今天直播间来了很多新朋友");
  assert.equal(zhCues[1].text, "欢迎大家一起来互动聊天呀");
  for (const cue of zhCues) {
    for (const line of cue.text.split("\n")) assert.ok(C.weightedWidth(line) <= 18.0, line);
  }

  // 2. Pure English: up to 36 halfwidth chars (18.0) on one line; >18.0 backs off at word boundary without splitting words or numbers
  const en36 = "Live stream 2026 with MontClip 1080p";
  assert.equal(en36.length, 36);
  assert.equal(C.weightedWidth(en36), 18.0);
  assert.deepEqual(C.breakLines(en36), [en36]);

  const enLong = "Welcome to MontClip 2026 live editing studio for 108060 creators";
  const enLines = C.breakLines(enLong);
  assert.ok(enLines.length >= 2);
  for (const line of enLines) {
    assert.ok(C.weightedWidth(line) <= 18.0, `English line exceeded 18.0: ${line} (${C.weightedWidth(line)})`);
    assertNoLoneSurrogates(line, "enLines");
  }
  assert.equal(enLines.join(" "), enLong, "English words and numbers must stay intact across line breaks");
  for (const token of ["Welcome", "MontClip", "2026", "editing", "studio", "108060", "creators"]) {
    assert.ok(enLines.some((l) => l.split(/\s+/).includes(token)), `token ${token} must not be split`);
  }

  // 3. Mixed Chinese + English + digits + Emoji
  const mixed = "今天用iPhone 16 Pro拍4K 60fps视频🎤，MontClip 2026剪辑超稳！";
  const mixedLines = C.breakLines(mixed);
  assert.ok(mixedLines.length >= 2);
  for (const line of mixedLines) {
    assert.ok(C.weightedWidth(line) <= 18.0, `Mixed line exceeded 18.0: ${line} (${C.weightedWidth(line)})`);
    assertNoLoneSurrogates(line, "mixedLines");
  }
  for (const token of ["iPhone", "16", "Pro", "4K", "60fps", "MontClip", "2026"]) {
    assert.ok(mixedLines.some((l) => l.includes(token)), `mixed token ${token} must not be split in half`);
  }

  // 4. Extreme unbroken single token fallback (Tier 3): wraps on Unicode codepoint boundaries, <= 18.0, never loops or splits surrogates
  const unbrokenAscii = "SuperCalifragilisticExpialidocious20269999XYZ"; // 45 ASCII = 22.5
  const asciiChunks = C.breakLines(unbrokenAscii);
  assert.deepEqual(asciiChunks.map((l) => l.length), [36, 9]);
  assert.equal(asciiChunks.join(""), unbrokenAscii);
  assert.ok(asciiChunks.every((l) => C.weightedWidth(l) <= 18.0));

  const unbrokenAstral = "🎤🔥🎉𠮷𠀋👍🏽".repeat(4); // 24 base astral glyphs > 18.0
  const astralChunks = C.breakLines(unbrokenAstral);
  assert.ok(astralChunks.length >= 2);
  assert.equal(astralChunks.join(""), unbrokenAstral);
  for (const chunk of astralChunks) {
    assertNoLoneSurrogates(chunk, "astralChunks");
    assert.ok(C.weightedWidth(chunk) <= 18.0, `Astral chunk exceeded 18.0: ${C.weightedWidth(chunk)}`);
  }

  // C.fit default (used by SRT/VTT import in UI & MCP) also enforces <= 18.0 weighted width
  const fitted = C.fit([{ start: 0, end: 4, text: mixed }]);
  for (const line of fitted[0].text.split("\n")) {
    assert.ok(C.weightedWidth(line) <= 18.0, `C.fit line exceeded 18.0: ${line}`);
    assertNoLoneSurrogates(line, "fitted");
  }
});

test("V2a: Emoji, ZWJ/skin-tone sequences and CJK Extension B 4-byte Hanzi produce zero lone surrogates across dense timestamps", () => {
  const words = [
    { w: "嗨", s: 0.0, e: 0.25 },
    { w: "🎤🔥🎉", s: 0.25, e: 0.85 },
    { w: "👍🏽", s: 0.85, e: 1.15 },
    { w: "👨‍💻", s: 1.15, e: 1.45 },
    { w: "𠮷𠀋", s: 1.45, e: 1.95 },
    { w: "MontClip", s: 1.95, e: 2.45 },
    { w: "2026!", s: 2.45, e: 2.9 },
  ];
  const [cue] = C.cues(words, { style: "karaoke", fps: 30 });
  assertNoLoneSurrogates(cue.text, "cue.text");
  const clip = C.clip(cue, { id: "c_emoji", style: "karaoke", width: 1080, height: 1920 });
  assert.ok(Array.isArray(clip.props.wordTimes) && clip.props.wordTimes.length === words.length);
  assert.ok(Array.isArray(clip.props.words) && clip.props.words.length === words.length);

  for (let step = 0; step <= 350; step++) {
    const t = +(step * 0.01).toFixed(2);
    const state = C.karaokeProgress(clip, t);
    assertNoLoneSurrogates(state.highlighted, `highlighted@t=${t}`);
    assertNoLoneSurrogates(state.unhighlighted, `unhighlighted@t=${t}`);
    assert.equal(state.highlighted + state.unhighlighted, clip.props.text, `reconstructed text mismatch at t=${t}`);
    for (const ln of state.lines) {
      assertNoLoneSurrogates(ln.highlighted, `line.highlighted@t=${t}`);
      assertNoLoneSurrogates(ln.unhighlighted, `line.unhighlighted@t=${t}`);
      for (const tok of ln.tokens) {
        assertNoLoneSurrogates(tok.text, `tok.text@t=${t}`);
        assertNoLoneSurrogates(tok.highlighted, `tok.highlighted@t=${t}`);
        assertNoLoneSurrogates(tok.unhighlighted, `tok.unhighlighted@t=${t}`);
      }
    }
  }
});

test("V2b: app/app.js shared drawFrame(t) -> drawText paints Emoji & 4-byte Hanzi deterministically with zero lone surrogates", () => {
  const appSrc = fs.readFileSync(path.join(ROOT, "app/app.js"), "utf8");
  const lift = (re) => {
    const m = re.exec(appSrc);
    assert.ok(m, `missing literal ${re}`);
    return new Function(`return (${m[1]});`)();
  };
  const slice = (a, b) => {
    const i = appSrc.indexOf(a), j = appSrc.indexOf(b, i);
    assert.ok(i >= 0 && j > i, `missing slice ${a} .. ${b}`);
    return appSrc.slice(i, j);
  };
  const TEXT_ANIMS = lift(/const TEXT_ANIMS = (\[[\s\S]*?\]);/);
  const EASE = lift(/const EASE = (\{[\s\S]*?\n\});/);
  const FONT_CUT_DEFAULT = lift(/const FONT_CUT_DEFAULT = (\[[\s\S]*?\]);/);
  const textEngineCode = slice("/* ── Text direction (LTR / RTL)", "/* ═══════════════════════════ FONTS");

  const calls = [];
  const ctx2d = {
    font: "",
    textBaseline: "middle",
    textAlign: "center",
    direction: "ltr",
    globalAlpha: 1,
    fillStyle: "#fff",
    strokeStyle: "#000",
    lineWidth: 1,
    lineJoin: "round",
    miterLimit: 2,
    shadowColor: "transparent",
    shadowBlur: 0,
    shadowOffsetY: 0,
    letterSpacing: "0px",
    save() {},
    restore() {},
    scale() {},
    translate() {},
    rotate() {},
    transform() {},
    beginPath() {},
    rect() {},
    roundRect() {},
    clip() {},
    fill() {},
    createLinearGradient() { return { addColorStop() {} }; },
    measureText(s) {
      const str = String(s);
      assertNoLoneSurrogates(str, "ctx2d.measureText");
      return { width: C.weightedWidth(str) * 48 };
    },
    fillText(s, x, y) {
      const str = String(s);
      assertNoLoneSurrogates(str, "ctx2d.fillText");
      calls.push({ op: "fill", str, x: +x.toFixed(3), y: +y.toFixed(3), alpha: +this.globalAlpha.toFixed(4), fill: this.fillStyle });
    },
    strokeText(s, x, y) {
      const str = String(s);
      assertNoLoneSurrogates(str, "ctx2d.strokeText");
      calls.push({ op: "stroke", str, x: +x.toFixed(3), y: +y.toFixed(3), alpha: +this.globalAlpha.toFixed(4) });
    },
  };

  const sandbox = {
    MontClipCaptions: C,
    MontClipAutoSlices: { fontCss: (p, size, weight) => `${weight} ${size}px "${p.font || "sans-serif"}"` },
    TEXT_ANIMS,
    EASE,
    FONT_CUT_DEFAULT,
    ctx2d,
    project: { width: 1080, height: 1920 },
    state: { time: 0 },
    clamp: (v, a, b) => Math.min(b, Math.max(a, v)),
    ensureFont() {},
    clipTextPath: () => null,
    drawTextOnPath() {},
    Intl,
    Map,
    Set,
    Math,
    Number,
    String,
    Array,
    Object,
     document: {
      createElement: () => ({ style: {} }),
      body: { appendChild() {} },
    },
    getComputedStyle: () => ({ direction: "ltr" }),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${textEngineCode}\nthis.drawText = drawText;`, sandbox);

  const cue = {
    start: 0,
    end: 2.4,
    text: "嗨🎤🔥🎉👍🏽𠮷𠀋\nMontClip 2026",
    words: [
      { w: "嗨", s: 0.0, e: 0.2 },
      { w: "🎤🔥🎉", s: 0.2, e: 0.8 },
      { w: "👍🏽", s: 0.8, e: 1.1 },
      { w: "𠮷𠀋", s: 1.1, e: 1.5 },
      { w: "MontClip", s: 1.5, e: 1.95 },
      { w: "2026", s: 1.95, e: 2.35 },
    ],
  };

  for (const style of ["karaoke", "highlight", "pop"]) {
    const clip = C.clip(cue, { id: `c_${style}`, style, width: 1080, height: 1920 });
    for (let step = 0; step <= 60; step++) {
      const local = +(step * 0.04).toFixed(2);
      calls.length = 0;
      sandbox.drawText(clip, clip.props, local);
      const firstPass = JSON.stringify(calls);
      assert.ok(calls.length > 0 || (style === "pop" && local === 0));
      calls.length = 0;
      sandbox.drawText(clip, clip.props, local);
      assert.equal(JSON.stringify(calls), firstPass, `drawText must be deterministic for ${style} at local=${local}`);
    }
  }

  // Also verify typewriter, letter-pop, wave on the same astral string
  for (const textAnim of ["typewriter", "letter-pop", "wave"]) {
    const clip = C.clip(cue, { id: `c_${textAnim}`, style: "subtitle", width: 1080, height: 1920 });
    clip.props.textAnim = textAnim;
    for (let step = 0; step <= 40; step++) {
      calls.length = 0;
      sandbox.drawText(clip, clip.props, +(step * 0.05).toFixed(2));
    }
  }
});

test("V3: editing caption text without new words clears stale words/wordTimes across pure API, REST/MCP updateClip, and serializeClip; providing matching new words keeps them", async (t) => {
  // 1. Pure API on clip & cue
  const cue = {
    start: 1,
    end: 3,
    text: "原句 🎤 测试",
    words: [
      { w: "原句", s: 1.0, e: 1.6 },
      { w: "🎤", s: 1.6, e: 2.1 },
      { w: "测试", s: 2.1, e: 2.8 },
    ],
  };
  const clip = C.clip(cue, { id: "c_v3", style: "highlight", width: 1080, height: 1920, track: "V2" });
  clip.words = cue.words.map((w) => ({ ...w }));
  assert.ok(Array.isArray(clip.props.wordTimes) && clip.props.wordTimes.length === 3);
  assert.ok(Array.isArray(clip.props.words) && clip.props.words.length === 3);

  const edited = C.updateCaptionText(JSON.parse(JSON.stringify(clip)), "主播手改后的新字幕内容");
  assert.equal(edited.props.text, "主播手改后的新字幕内容");
  assert.equal(edited.words, undefined);
  assert.equal(edited.props.words, undefined);
  assert.equal(edited.props.wordTimes, undefined);
  assert.equal(edited.props.textAnim, "none", "degrades smoothly to whole-sentence caption display");

  const reAlignedWords = [
    { w: "全新", s: 0.0, e: 0.7 },
    { w: "对齐🔥", s: 0.7, e: 1.6 },
  ];
  const withNewWords = C.updateCaptionText(JSON.parse(JSON.stringify(clip)), "全新 对齐🔥", reAlignedWords);
  assert.equal(withNewWords.props.text, "全新 对齐🔥");
  assert.equal(withNewWords.props.words.length, 2);
  assert.deepEqual(withNewWords.props.wordTimes, [[0, 0.7], [0.7, 1.6]]);
  assert.equal(withNewWords.props.textAnim, "highlight");

  // 2. REST /api/project/patch & MCP montclip_patch_project updateClip
  const initialClip = C.clip(cue, { id: "c_cap1", style: "karaoke", width: 1080, height: 1920, track: "V2" });
  initialClip.words = [{ w: "原句", s: 0, e: 0.6 }, { w: "🎤", s: 0.6, e: 1.1 }, { w: "测试", s: 1.1, e: 1.8 }];
  const dir = makeDataDir(t, seedProject({
    revision: 1,
    width: 1080,
    height: 1920,
    fps: 30,
    media: [],
    clips: [initialClip],
  }));
  const srv = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1", MONTCLIP_CHROME: path.join(dir, "no-browser") });
  const mcp = startMcp(t, dir, { MONTCLIP_PORT: String(srv.port) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25" });

  // Read projectId for transactional /api/project/patch
  const projectsRes = await fetch(srv.base + "/api/projects").then((r) => r.json());
  const projectId = projectsRes.active;

  // Edit text via REST /api/project/patch without passing words -> stale words & wordTimes cleared
  const patchRes1 = await fetch(srv.base + "/api/project/patch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId,
      baseRevision: 1,
      ops: [{ op: "updateClip", id: "c_cap1", set: { props: { text: "修改错别字但未重传逐字时间" } } }],
    }),
  });
  assert.equal(patchRes1.status, 200);
  const afterRest = readProject(dir).clips.find((c) => c.id === "c_cap1");
  assert.equal(afterRest.props.text, "修改错别字但未重传逐字时间");
  assert.equal(afterRest.words, undefined);
  assert.equal(afterRest.props.words, undefined);
  assert.equal(afterRest.props.wordTimes, undefined);
  assert.equal(afterRest.props.textAnim, "none");

  // Edit text via MCP montclip_patch_project WITH matching new words -> preserved
  await mcp.callTool("montclip_get_project", { compact: true });
  const mcpKeep = await mcp.callTool("montclip_patch_project", {
    baseRevision: 2,
    ops: [{
      op: "updateClip",
      id: "c_cap1",
      set: {
        props: {
          text: "重传 新词🎉",
          textAnim: "karaoke",
          words: [{ w: "重传", s: 0.1, e: 0.8 }, { w: "新词🎉", s: 0.85, e: 1.7 }],
        },
      },
    }],
  });
  assert.equal(mcpKeep.isError, false, mcpKeep.text);
  const afterMcpKeep = readProject(dir).clips.find((c) => c.id === "c_cap1");
  assert.equal(afterMcpKeep.props.text, "重传 新词🎉");
  assert.deepEqual(afterMcpKeep.props.wordTimes, [[0.1, 0.8], [0.85, 1.7]]);
  assert.equal(afterMcpKeep.props.words.length, 2);

  // Edit text via MCP montclip_patch_project WITHOUT new words -> cleared again
  const mcpClear = await mcp.callTool("montclip_patch_project", {
    baseRevision: 3,
    ops: [{ op: "updateClip", id: "c_cap1", set: { props: { text: "再次仅改字" } } }],
  });
  assert.equal(mcpClear.isError, false, mcpClear.text);
  const afterMcpClear = readProject(dir).clips.find((c) => c.id === "c_cap1");
  assert.equal(afterMcpClear.words, undefined);
  assert.equal(afterMcpClear.props.words, undefined);
  assert.equal(afterMcpClear.props.wordTimes, undefined);
  assert.equal(afterMcpClear.props.textAnim, "none");

  // 3. Editor serializeClip path in app/app.js cleans stale words if text diverged from timed words
  const appSrc = fs.readFileSync(path.join(ROOT, "app/app.js"), "utf8");
  const serStart = appSrc.indexOf("function serializeClip(");
  const serEnd = appSrc.indexOf("function projectJSON(", serStart);
  const serializeClip = new Function("MontClipCaptions", `${appSrc.slice(serStart, serEnd)}\nreturn serializeClip;`)(C);

  const dirtyClip = C.clip(cue, { id: "c_ser", style: "karaoke", width: 1080, height: 1920, track: "V2" });
  dirtyClip.words = [{ w: "原句", s: 0, e: 0.6 }, { w: "🎤", s: 0.6, e: 1.1 }, { w: "测试", s: 1.1, e: 1.8 }];
  dirtyClip.props.text = "UI直接修改后的文本";
  const savedDirty = serializeClip(dirtyClip);
  assert.equal(savedDirty.words, undefined);
  assert.equal(savedDirty.props.words, undefined);
  assert.equal(savedDirty.props.wordTimes, undefined);
  assert.equal(savedDirty.props.textAnim, "none");
});

// ═══════════════════════════════════════════════════════════════════════════
// V4a: Oversized single tokens (> 18.0 weighted width) in wrap / fit / breakLines
//      never drop to null / undefined / empty string (VV #433 review item 1)
// ═══════════════════════════════════════════════════════════════════════════
test("V4a (#398): oversized URLs, build IDs and unbroken words keep 100% of characters in wrap() and SRT/VTT fit()", () => {
  const wrapped = C.wrap(
    ["访问", "https://github.com/good-night-oppie/MontClip", "看看效果"],
    { maxWeightedWidth: 18, lines: 2 }
  );
  assert.ok(wrapped.length >= 2, `expected multi-line wrap, got ${JSON.stringify(wrapped)}`);
  for (const line of wrapped) {
    assert.ok(Array.isArray(line) && line.length > 0);
    for (const tok of line) {
      assert.equal(typeof tok, "string", `wrap() emitted non-string token: ${JSON.stringify(wrapped)}`);
      assert.ok(tok.length > 0, `wrap() emitted empty token: ${JSON.stringify(wrapped)}`);
    }
  }
  assert.equal(
    wrapped.flat().join(""),
    "访问https://github.com/good-night-oppie/MontClip看看效果"
  );

  const rawTexts = [
    "访问 https://github.com/good-night-oppie/MontClip 看看效果",
    "https://github.com/good-night-oppie/MontClip/releases/tag/v1.18.0",
    "MONTCLIP-2026-12-07-RELEASE-CANDIDATE-BUILD-1234567890 已发布",
    "averylongsingleenglishwordwithoutanyspacesatallhere 已经上线",
  ];
  const srt = rawTexts
    .map((txt, idx) => `${idx + 1}\n00:00:0${idx},000 --> 00:00:0${idx + 1},000\n${txt}\n`)
    .join("\n");
  const fitted = C.fit(C.parse(srt));
  assert.equal(fitted.length, rawTexts.length);

  fitted.forEach((cue, idx) => {
    assert.ok(cue.text.length > 0, `cue ${idx + 1} became empty`);
    assertNoLoneSurrogates(cue.text, `fitted oversized cue ${idx + 1}`);
    assert.equal(
      cue.text.replace(/\s+/g, ""),
      rawTexts[idx].replace(/\s+/g, ""),
      `cue ${idx + 1} dropped characters: ${JSON.stringify(cue.text)}`
    );
    for (const ln of cue.text.split("\n")) {
      assert.ok(ln.length > 0);
      assert.ok(
        C.weightedWidth(ln) <= 18.0,
        `line "${ln}" weightedWidth=${C.weightedWidth(ln)} > 18.0`
      );
    }
  });
  assert.equal(
    fitted[0].text,
    "访问\nhttps://github.com/good-night-oppie/\nMontClip 看看效果"
  );
  assert.equal(
    fitted[1].text,
    "https://github.com/good-night-oppie/\nMontClip/releases/tag/v1.18.0"
  );
  assert.equal(
    fitted[2].text,
    "MONTCLIP-2026-12-07-RELEASE-CANDIDAT\nE-BUILD-1234567890 已发布"
  );

  const bl = C.breakLines(["访问", "https://github.com/good-night-oppie/MontClip", "看看效果"]);
  assert.equal(bl.join("").replace(/\s+/g, ""), "访问https://github.com/good-night-oppie/MontClip看看效果");
  for (const ln of bl) assert.ok(C.weightedWidth(ln) <= 18.0);
});

// ═══════════════════════════════════════════════════════════════════════════
// V4b: Explicit CJK–ASCII spaces are preserved on SRT/VTT import while
//      spaceless CJK–ASCII and ASR cues() stay tight (VV #433 review item 2)
// ═══════════════════════════════════════════════════════════════════════════
test("V4b (#398): fit(parse(srt)) preserves author CJK-ASCII spaces without adding spaces to spaceless text or ASR cues()", () => {
  const spacedSrt = [
    "1",
    "00:00:00,000 --> 00:00:03,000",
    "全新的 MontClip 编辑器在 2026-12-07 发布了新版本，大家快来看",
    "",
    "2",
    "00:00:03,200 --> 00:00:06,000",
    "欢迎使用 MontClip 1.18 版本，",
    "支持 SRT 与 WebVTT 字幕",
    "",
  ].join("\n");
  const fittedSpaced = C.fit(C.parse(spacedSrt));
  assert.equal(
    fittedSpaced[0].text,
    "全新的 MontClip 编辑器在 2026-12-07\n发布了新版本，大家快来看"
  );
  assert.equal(
    fittedSpaced[1].text,
    "欢迎使用 MontClip 1.18 版本，\n支持 SRT 与 WebVTT 字幕"
  );
  assert.deepEqual(
    C.breakLines("全新的 MontClip 编辑器在 2026-12-07 发布了新版本，大家快来看"),
    ["全新的 MontClip 编辑器在 2026-12-07", "发布了新版本，大家快来看"]
  );
  for (const cue of fittedSpaced) {
    for (const ln of cue.text.split("\n")) {
      assert.equal(ln, ln.trim(), `unexpected leading/trailing space in "${ln}"`);
      assert.ok(C.weightedWidth(ln) <= 18.0, `line "${ln}" weightedWidth=${C.weightedWidth(ln)} > 18.0`);
    }
  }
  assert.ok(C.toSRT(fittedSpaced).includes("全新的 MontClip 编辑器在 2026-12-07\n发布了新版本，大家快来看"));

  // Control 1: Spaceless CJK-ASCII text must NOT gain spaces
  const tightSrt = "1\n00:00:00,000 --> 00:00:03,000\n全新的MontClip编辑器在2026-12-07发布了新版本\n";
  const fittedTight = C.fit(C.parse(tightSrt));
  assert.ok(!fittedTight[0].text.includes(" "), `unexpected space inserted: ${JSON.stringify(fittedTight[0].text)}`);
  assert.equal(fittedTight[0].text.replace(/\n/g, ""), "全新的MontClip编辑器在2026-12-07发布了新版本");

  // Control 2: ASR word stream cues() keeps tight CJK-ASCII and spaced ASCII-number
  const asrCues = C.cues([
    { w: "今天", s: 0.0, e: 0.4 },
    { w: "iPhone", s: 0.4, e: 0.8 },
    { w: "16", s: 0.8, e: 1.1 },
    { w: "发布了", s: 1.1, e: 1.6 },
  ]);
  assert.equal(asrCues.length, 1);
  assert.equal(asrCues[0].text, "今天iPhone 16发布了");
});
