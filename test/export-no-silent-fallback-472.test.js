/* #472: an export never goes on with a picture it could not read.
   Every place that used to fall back quietly (the frame source not opening, a decode error, the player's "draw what is
   there" last try) now stops the export with a code, and the code has JJ's sentence. Runs in CI: no browser, no encoder;
   the page's own functions are cut out of app/app.js and run with the page's collaborators replaced. */
"use strict";
const test = require("node:test");
const a = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Mp4 = require("../app/mp4-demux");
const V = require("../ui-preferences");
const AutoSlices = require("../auto-slices");

const app = fs.readFileSync(path.join(__dirname, "..", "app/app.js"), "utf8");
const slice = (from, to) => {
  const i = app.indexOf(from), j = app.indexOf(to, i + 1);
  a.ok(i >= 0 && j > i, "markers exist: " + from);
  return app.slice(i, j);
};
const SOURCE = slice("class ExportFrameSource {", "/** Export-time decode state:");
const ERRORS = slice("/* ── #472: an export never goes on", "/** Decode the frame of video clip c");
const DECODE = slice("/** Decode the frame of video clip c", "async function seekVideosTo");
const SEGMENTS = slice("function exportSegmentNumbers(", "/** The words a sentence names");

/* a page: the clips, their files (what each file says when probed), the language */
function page({ clips, media, probe, language = "zh-CN", bgRemove = new Set(), frameAt }) {
  const runtime = { exportDecode: { sources: new Map(), opening: new Map() }, exportFrames: new Map(), exportStrictSeek: true };
  class ExportFrameSource {
    static async probe(src) { return probe(src); }
  }
  const fn = new Function("runtime", "ExportFrameSource", "mediaClips", "clipRenders", "clipEnd", "getMedia", "mcView", "MontClipAutoSlices",
    "MontClipView", "evalProps", "mediaTimeAt", "playerStart", "fmt", "exportBgRemoveClip", "exportClipWords",
    `${SEGMENTS}\n${ERRORS}\n${DECODE}\nreturn { exportPictureUnreadable, exportFrameLost, exportPictureCheck, exportDecodeFrame };`)(
    runtime, ExportFrameSource, () => clips, () => true, (c) => c.start + c.duration, (id) => media[id], { get: () => ({ language }) }, AutoSlices,
    { t: (l, k) => k }, (c) => ({ bgRemove: bgRemove.has(c.id) }), (c, t) => t - c.start, () => 0, (t) => String(t),
    (range, only) => (only ? (bgRemove.has(only.id) ? only : undefined) : clips.find((c) => bgRemove.has(c.id))), null);
  return { runtime, ...fn, frameAt };
}
const clip = (id, mediaId, start, over = {}) => ({ id, kind: "video", mediaId, start, duration: 5, track: "V1", ...over });
const say = (e, language = "zh-CN") => V.errorText(language, e);

test("the frame source says why it can't read a file, and the reason is not a quiet null", async () => {
  const noDecoder = new Function("Mp4", "fetch", "VideoDecoder", `${SOURCE}; return ExportFrameSource;`)(Mp4, async () => ({}), undefined);
  a.deepEqual(await noDecoder.probe("/media/a.mp4"), { why: "no-decoder" });
  const reading = (bytes) => new Function("Mp4", "fetch", "VideoDecoder", `${SOURCE}; return ExportFrameSource;`)(
    Mp4, async (_, o) => (o.headers.Range === "bytes=0-0"
      ? { status: 206, headers: { get: () => "bytes 0-0/" + bytes.length }, arrayBuffer: async () => new ArrayBuffer(1) }
      : { status: 206, headers: { get: () => null }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }),
    function () {});
  // not an MP4 at all (an MKV starts with an EBML header): no moov to find
  const mkv = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0, 0, 0, 0, 0, 0, 0]);
  const r = await reading(mkv).probe("/media/a.mkv");
  a.equal(r.source, undefined);
  a.equal(r.why, "not-mp4");
  a.equal(await reading(mkv).open("/media/a.mkv"), null, "open() keeps its old answer for callers that only want the source");
});

test("a file that can't be read frame by frame stops the export, once, with the clip's own sentence", async () => {
  const p = page({ clips: [clip("c1", "m1", 12)], media: { m1: { src: "/media/a.mkv" } }, probe: async () => ({ why: "not-mp4" }) });
  await a.rejects(p.exportDecodeFrame(p.runtime && clip("c1", "m1", 12), 13), (e) => {
    a.equal(e.code, "EXPORT_PICTURE_UNREADABLE");
    const r = say(e);
    a.equal(r.known, true);
    a.equal(r.text, "第 1 段（时间线 12 处）的画面没法一帧一帧准确读出来。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。点〔帮我修好〕另存一份，再导出一次。".replace("12 处", AutoSlices.hms(12) + " 处"));
    return true;
  });
});

test("phone footage (a turned picture) stays on its player; it is not an error", async () => {
  const p = page({ clips: [clip("c1", "m1", 0)], media: { m1: { src: "/media/phone.mp4" } }, probe: async () => ({ why: "turned" }) });
  a.equal(await p.exportDecodeFrame(clip("c1", "m1", 0), 1), false);
  a.equal(p.runtime.exportDecode.sources.get("c1"), null);
});

test("a decode error that is not damaged bytes stops the export (it used to fall back to the element)", async () => {
  const source = { closed: false, close() { this.closed = true; }, frameAt: async () => { throw new Error("decoder crashed"); } };
  const p = page({ clips: [clip("c1", "m1", 0)], media: { m1: { src: "/media/a.mp4" } }, probe: async () => ({ source }) });
  await a.rejects(p.exportDecodeFrame(clip("c1", "m1", 0), 1), (e) => e.code === "EXPORT_PICTURE_UNREADABLE");
  a.equal(source.closed, true);
});

test("damaged bytes still say their own sentence", async () => {
  const err = Object.assign(new Error("bad"), { name: "EncodingError" });
  const source = { close() { }, frameAt: async () => { throw err; } };
  const p = page({ clips: [clip("c1", "m1", 0)], media: { m1: { src: "/media/a.mp4", name: "x" } }, probe: async () => ({ source }) });
  await a.rejects(p.exportDecodeFrame(clip("c1", "m1", 0), 1), (e) => e.code === "EXPORT_SOURCE_DAMAGED");
});

test("the player's last try does not draw what is there during an export", () => {
  const body = slice("function hardSeekVideo(", "if (presentedClose(el, mt, 0.002) && el.readyState >= 2)");
  a.match(body, /!runtime\.exportStrictSeek && el\.readyState >= 2/, "the old 'draw something' try is off while exporting");
  a.match(body, /runtime\.exportStats\.lastResort\+\+/, "a settled element whose frame callback stayed silent is taken, and counted (checked by its frame's time in holdElementFrame)");
  const begin = slice("function exportDecodeBegin()", "function exportDecodeEnd()");
  const end = slice("function exportDecodeEnd()", "/* ── #472");
  a.match(begin, /exportStrictSeek = true/);
  a.match(end, /exportStrictSeek = false/);
});

test("AI background removal: no frame in time stops the export with JJ's sentence and the copy button", () => {
  const c = clip("c2", "m1", 70);
  const p = page({ clips: [clip("c1", "m0", 0), c], media: {}, probe: async () => ({}), bgRemove: new Set(["c2"]) });
  const e = p.exportFrameLost(c, 71, new Error("no frame"));
  a.equal(e.code, "EXPORT_CUTOUT_FRAME_LOST");
  const zh = say(e), en = say(e, "en");
  a.equal(zh.copy, true);
  a.equal(zh.prefixed, true, "said after 「导出失败：」");
  const time = AutoSlices.hms(70);
  a.equal("导出失败：" + zh.text, `导出失败：第 2 段（时间线 ${time} 处）开了 AI 抠像，这一段的画面没能按时读出来。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。`);
  a.equal("Export failed: " + en.text, `Export failed: clip 2 (at ${time} on the timeline) uses AI background removal, and its picture couldn't be read in time. To keep black or stuttering frames out of your video, nothing was exported. Export again, and if it happens again, click “Copy problem details” and send it to us.`);
  a.ok(!/修好|Fix it for me/.test(zh.text + en.text), "no 〔帮我修好〕 for it: the repaired copy would still go through the player");
});

// History: this case used to assert `known === false` for EXPORT_FRAME_NOT_PRESENTED, because that code had no sentence of its own then.
// JJ's supplement v2 (3.2) gave it one, so the meaning changed: the code now has a sentence, and this locks it.
test("a lost frame of a clip with no cut-out: JJ's sentence (supplement v2 3.2), word for word, with the copy button and no 〔帮我修好〕", () => {
  const c = clip("c2", "m1", 70);
  const p = page({ clips: [clip("c1", "m0", 0), c], media: {}, probe: async () => ({}) });
  const e = p.exportFrameLost(c, 71, new Error("no frame"));
  a.equal(e.code, "EXPORT_FRAME_NOT_PRESENTED");
  const zh = say(e), en = say(e, "en");
  a.equal(zh.known, true);
  a.equal(zh.copy, true, "it asks for 〔复制问题信息〕");
  a.equal(zh.prefixed, true, "said after 「导出失败：」");
  const time = AutoSlices.hms(70);
  a.equal("导出失败：" + zh.text, `导出失败：第 2 段（时间线 ${time} 处）的画面没能按时读出来。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。`);
  a.equal("Export failed: " + en.text, `Export failed: the picture in clip 2 (at ${time} on the timeline) couldn't be read in time. To keep black or stuttering frames out of your video, nothing was exported. Export again, and if it happens again, click “Copy problem details” and send it to us.`);
  a.ok(!/修好|Fix it for me|旋转|rotat/i.test(zh.text + en.text), "no 〔帮我修好〕 (a repaired copy goes the same way), no word about the turning");
  a.ok(zh.what && en.what && !/复制问题信息|Copy problem details/.test(zh.what + en.what), "what happened, without what to do (the line 〔复制问题信息〕 copies)");
});

test("before anything is rendered: one MP4 and three MKV in one timeline → the three, listed at once, in one sentence", async () => {
  const clips = [clip("v1", "mp4", 0), clip("v2", "mkvA", 5), clip("v3", "mkvB", 10), clip("v4", "mkvC", 70)];
  const media = { mp4: { src: "/media/ok.mp4" }, mkvA: { src: "/media/a.mkv" }, mkvB: { src: "/media/b.mkv" }, mkvC: { src: "/media/c.mkv" } };
  const probed = [];
  const probe = async (src) => { probed.push(src); return src.endsWith(".mkv") ? { why: "not-mp4" } : { source: { close() { } } }; };
  const p = page({ clips, media, probe });
  let err = null;
  try { await p.exportPictureCheck(0, 75); } catch (e) { err = e; }
  a.ok(err, "the export does not start");
  a.equal(err.code, "EXPORT_CANT_START_PICTURE");
  a.deepEqual(err.params, { n: "2", time: AutoSlices.hms(5), N: "3", list: "2、3、4", mediaIds: ["mkvA", "mkvB", "mkvC"] });
  const zh = say(err);
  const enErr = await page({ clips, media, probe, language: "en" }).exportPictureCheck(0, 75).then(() => null, (e) => e);
  const en = say(enErr, "en");
  a.equal(zh.text, `有 3 段的画面没法一帧一帧准确读出来：第 2、3、4 段，第一段在时间线 ${AutoSlices.hms(5)} 处。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。对这几段点〔帮我修好〕另存一份，再导出一次。`);
  a.equal(en.text, `3 clips can't be read accurately frame by frame: clips 2, 3, 4. The first is at ${AutoSlices.hms(5)} on the timeline. To keep black or stuttering frames out of your video, nothing was exported. Click “Fix it for me” on those clips to save a copy of each, then export again.`);
  a.equal(V.t("zh-CN", "own.export-cant-start-prefix"), "没法开始导出：");
  a.equal(V.t("en", "own.export-cant-start-prefix"), "Can't start the export: ");
});

test("one unreadable clip before the start: the one-clip sentence, English too", async () => {
  const p = page({ clips: [clip("v1", "m", 72)], media: { m: { src: "/media/a.webm" } }, probe: async () => ({ why: "not-mp4" }), language: "en" });
  const err = await p.exportPictureCheck(0, 80).then(() => null, (e) => e);
  a.equal(err.code, "EXPORT_CANT_START_PICTURE");
  a.equal(say(err, "en").text, `The picture in clip 1 (at ${AutoSlices.hms(72)} on the timeline) can't be read accurately frame by frame. To keep black or stuttering frames out of your video, nothing was exported. Click “Fix it for me” to save a copy, then export again.`);
});

test("the list stops at five clips: 「…等」 / ', and more'", async () => {
  const clips = Array.from({ length: 7 }, (_, i) => clip("v" + i, "m" + i, i * 5));
  const media = Object.fromEntries(clips.map((c, i) => ["m" + i, { src: `/media/${i}.mkv` }]));
  for (const language of ["zh-CN", "en"]) {
    const p = page({ clips, media, probe: async () => ({ why: "not-mp4" }), language });
    const err = await p.exportPictureCheck(0, 40).then(() => null, (e) => e);
    a.equal(err.params.N, "7");
    a.equal(err.params.list, language === "en" ? "1, 2, 3, 4, 5, and more" : "1、2、3、4、5…等");
  }
});

test("clips that are not listed: AI background removal, phone footage, clips outside the range, files read once per file", async () => {
  const clips = [clip("cut", "m1", 0), clip("turn", "m2", 5), clip("late", "m3", 100), clip("a", "m4", 10), clip("b", "m4", 15)];
  const media = { m1: { src: "/media/cut.mkv" }, m2: { src: "/media/phone.mp4" }, m3: { src: "/media/late.mkv" }, m4: { src: "/media/ok.mp4" } };
  const probed = [];
  const probe = async (src) => { probed.push(src); return src.endsWith("phone.mp4") ? { why: "turned" } : { source: { close() { } } }; };
  const p = page({ clips, media, probe, bgRemove: new Set(["cut"]) });
  await p.exportPictureCheck(0, 30);
  a.deepEqual(probed.sort(), ["/media/ok.mp4", "/media/phone.mp4"], "the cut-out clip and the clip outside the range are not even opened; a file is opened once");
});

test("both export paths run the check before the audio mix, the encoder and the first frame", () => {
  for (const [name, mark] of [["fastExport", "async function fastExport("], ["webCodecsExport", "async function webCodecsExport("]]) {
    const i = app.indexOf(mark);
    a.ok(i > 0, name);
    const body = app.slice(i, i + 12000);
    const check = body.indexOf("await exportPictureCheck(t0, t1)");
    a.ok(check > 0, name + " runs the check");
    a.ok(check < body.indexOf("renderAudioMix(") && check < body.indexOf("/api/export/begin"), name + ": before the mix and before the export is begun");
    a.ok(check > body.indexOf("noteExportBgRemove("), name + ": after the cut-out refusal");
  }
});

test("the sentences are JJ's, word for word, and the prefixes are the two JJ named", () => {
  a.equal(V.t("zh-CN", "own.export-failed-prefix"), "导出失败：");
  a.equal(V.t("en", "own.export-failed-prefix"), "Export failed: ");
  for (const l of ["zh-CN", "en"]) for (const k of ["own.export-picture-unreadable", "own.export-picture-unreadable-many", "own.export-cutout-lost"]) {
    const s = V.t(l, k);
    a.ok(s && !/原片没有改动|已检查每一帧|every frame (was )?checked/i.test(s), k);
  }
  a.match(V.t("zh-CN", "own.export-picture-unreadable"), /〔帮我修好〕/);
  a.match(V.t("en", "own.export-picture-unreadable"), /“Fix it for me”/);
});

/* ── a turned clip (phone footage): the player's last try is back, but its frame is checked by its own time ── */
const HOLD = slice("async function holdElementFrame(", "/** Decode the frame of video clip c");
const SEEK_SRC = slice("function notePresented(", "function playAdvanceVideo(").replace("globalThis.MontClipMp4.SEEK_INSIDE_FRAME_S", "0.001");
const WAIT = 40;   // the page waits EXPORT_FRAME_WAIT_MS (600) for each ask; the tests shrink it, the rule is the same
const SEEK = SEEK_SRC.replace(/EXPORT_FRAME_WAIT_MS = \d+/, "EXPORT_FRAME_WAIT_MS = " + WAIT);
function holder({ turned, frames, hasVideoFrame = true, fps = 30 }) {
  const runtime = { exportHeld: new Map(), exportFrames: new Map() };
  const seeks = [], queue = frames.slice();
  const VideoFrame = hasVideoFrame ? function () { const ts = queue.length > 1 ? queue.shift() : queue[0]; return { timestamp: ts * 1e6, rotation: 90, flip: false, displayWidth: 1, displayHeight: 1, close() { } }; } : undefined;
  const lost = (c, t, e) => Object.assign(new Error("EXPORT_FRAME_NOT_PRESENTED: " + (e && e.message)), { code: "EXPORT_FRAME_NOT_PRESENTED" });
  const fn = new Function("runtime", "VideoFrame", "getMedia", "projectFps", "SEEK_INSIDE_FRAME_S", "hardSeekVideo", "exportFrameLost",
    "const frameTraceOn = () => false, frameTrace = () => {}; " + HOLD + "; return holdElementFrame;")(runtime, VideoFrame, () => ({ fps }), () => 30, 0.001, async () => { seeks.push(1); }, lost);
  const el = { _fcExportVerify: turned, _fcStart: 0, videoWidth: 2, videoHeight: 2 };
  return { run: (mt) => fn({ id: "c1", mediaId: "m1" }, el, mt), seeks };
}
test("turned clip: the frame the rule picks is taken on the first look; a stale one is sought again, never drawn", async () => {
  const mt = 10, fd = 1 / 30;
  // exact time, and the millisecond-rounded kind (0.3 ms late or early)
  for (const ts of [mt, mt + 0.0003, mt - 0.0003]) {
    const h = holder({ turned: true, frames: [ts] });
    await h.run(mt);
    a.equal(h.seeks.length, 0, "no second look for " + ts);
  }
  // the frame before it (even when its millisecond-rounded time is a hair later than n frames back) is refused, then the right one comes
  for (const stale of [mt - fd, mt - fd + 0.0003, mt - fd + 0.0009]) {
    const h = holder({ turned: true, frames: [stale, mt] });
    await h.run(mt);
    a.equal(h.seeks.length, 1, "sought once for the stale frame at " + stale);
  }
  // a frame that never gets right: the export stops with a code, after two more looks (not drawn)
  const h = holder({ turned: true, frames: [mt - fd] });
  await a.rejects(h.run(mt), (e) => e.code === "EXPORT_FRAME_NOT_PRESENTED");
  a.equal(h.seeks.length, 2);
});
test("turned clip at a lower frame rate than the timeline: the latest frame before mt is right, up to one source frame back", async () => {
  const fd = 1 / 24, mt = 10 + 0.4 * fd;   // mt falls inside the frame that starts at 10 s of a 24 fps file
  const h = holder({ turned: true, frames: [10], fps: 24 });
  await h.run(mt);
  a.equal(h.seeks.length, 0);
  const early = holder({ turned: true, frames: [10 - fd], fps: 24 });
  await a.rejects(early.run(mt), (e) => e.code === "EXPORT_FRAME_NOT_PRESENTED");
});
test("turned clip: nothing to check the picture with (no VideoFrame) stops the export; a plain clip keeps its behaviour", async () => {
  await a.rejects(holder({ turned: true, frames: [1], hasVideoFrame: false }).run(1), (e) => e.code === "EXPORT_FRAME_NOT_PRESENTED");
  await holder({ turned: false, frames: [1], hasVideoFrame: false }).run(1);   // returns quietly as before
  // a plain clip's frame is not held to the turned clip's window (its frame callback is strict instead)
  const h = holder({ turned: false, frames: [10 - 1 / 30] });
  await h.run(10);
  a.equal(h.seeks.length, 0);
});
/* History: this test used to say "a turned clip keeps the last try, every other clip stays strict". Deja (#472 arena) found that an
   element that has settled and only stays silent looks the same as a stuck one, and that main's last try is exactly for it; so
   every clip read through its element now takes it, but only once the element has settled and a whole wait passed with nothing
   moving, only counted (exportStats.lastResort), and only if holdElementFrame then confirms the frame's own time. */
const lastEl = (extra = {}) => {
  const seeks = [], calls = [];
  const el = { readyState: 4, seeking: false, paused: true, networkState: 1, buffered: { length: 0 }, quality: { totalVideoFrames: 0, droppedVideoFrames: 0 },
    getVideoPlaybackQuality() { return this.quality; },
    requestVideoFrameCallback(cb) { calls.push(cb); },   // a frame callback that never comes
    addEventListener(n, f) { if (n === "seeked") setTimeout(f, 0); }, removeEventListener() { }, pause() { }, ...extra };
  let t = 5.001;
  Object.defineProperty(el, "currentTime", { get() { return t; }, set(v) { seeks.push(v); t = "currentTime" in extra ? extra.currentTime : v; } });
  return { el, calls, seeks };
};
const lastRun = (el, stats) => new Function("runtime", "exportStopped", SEEK + "; return hardSeekVideo;")({ exportStrictSeek: true, exportStats: stats }, () => false)(el, 5);
test("an element that has settled and stays silent for a whole wait: its frame is taken at once and counted, not asked for again and again", async () => {
  const { el, calls } = lastEl();
  const stats = { lastResort: 0 };
  const t0 = Date.now();
  await lastRun(el, stats);
  a.equal(stats.lastResort, 1, "counted");
  a.equal(calls.length, 1, "after one wait, no further ask");
  a.ok(Date.now() - t0 < WAIT * 3, "one wait, not eight");
});
test("an element that is not settled is not taken: it is asked again, and with nothing moving the export stops", async () => {
  for (const extra of [{ seeking: true }, { readyState: 1 }, { currentTime: 4.5 }]) {
    const { el, calls } = lastEl(extra);
    const stats = { lastResort: 0 };
    const err = await lastRun(el, stats).then(() => null, (e) => e);
    a.ok(err, "rejected for " + JSON.stringify(extra));
    a.match(err.message, /^presented frame timeout: no frame after 8 asks/);
    a.equal(stats.lastResort, 0, "never counted");
    a.equal(calls.length, 8);
  }
});
test("an element that works (frames counted) is not a silent one: no last resort while it moves", async () => {
  const { el, calls } = lastEl();
  const stats = { lastResort: 0 };
  const tick = setInterval(() => { el.quality.totalVideoFrames++; }, WAIT / 4);
  const poll = setInterval(() => { if (calls.length >= 3) { clearInterval(poll); clearInterval(tick); calls[2](0, { mediaTime: 5 }); } }, 2);
  await lastRun(el, stats);
  clearInterval(poll); clearInterval(tick);
  a.equal(stats.lastResort, 0, "the third ask got its frame from the callback");
});
test("the count of last resorts is kept for the export and shown after it", () => {
  const begin = slice("function exportDecodeBegin()", "function exportDecodeEnd()");
  const end = slice("function exportDecodeEnd()", "/* ── #472");
  a.match(begin, /exportStats = \{ lastResort: 0 \}/);
  a.match(end, /__montclipExportStats/, "readable by whoever measures an export");
  a.match(end, /console\.info\(/, "and written to the log when it was used");
});

/* ── an export asks again with a new seek instead of waiting (Deja, #472 arena: 216 of 791 waits sat 4 s doing nothing) ── */
function askEl(extra = {}) {
  const calls = [], seeks = [];
  const el = { readyState: 4, seeking: false, paused: true, networkState: 1, buffered: { length: 0 }, quality: { totalVideoFrames: 0, droppedVideoFrames: 0 },
    getVideoPlaybackQuality() { return this.quality; },
    requestVideoFrameCallback(cb) { calls.push(cb); },
    addEventListener(n, f) { if (n === "seeked") setTimeout(f, 0); }, removeEventListener() { }, pause() { }, ...extra };
  let t = 5.001;
  Object.defineProperty(el, "currentTime", { get() { return t; }, set(v) { seeks.push(v); t = v; } });   // each ask is a seek
  return { el, calls, seeks };
}
const askRun = (el, stopped = () => false) => new Function("runtime", "exportStopped", SEEK + "; return hardSeekVideo;")({ exportStrictSeek: true }, stopped)(el, 5);
test("a frame callback gone silent is asked for again with a new seek, not waited for", async () => {
  const { el, calls, seeks } = askEl();
  // the first ask stays silent (canplay came, no callback); the player is brought round by the second seek
  const poll = setInterval(() => { if (calls.length >= 2) { clearInterval(poll); calls[1](0, { mediaTime: 5 }); } }, 2);
  const t0 = Date.now();
  await askRun(el);
  clearInterval(poll);
  const took = Date.now() - t0;
  a.ok(seeks.length >= 2, "a second seek was made: " + seeks.length);
  a.ok(took < WAIT * 3, "one wait and one re-seek, not a long wait: " + took + " ms for a wait of " + WAIT);
});
test("a slow frame while the element works is not given up on: asks in which it moved do not count against the export", async () => {
  const { el, calls } = askEl();
  const tick = setInterval(() => { el.quality.totalVideoFrames++; }, WAIT / 4);   // the decoder is working the whole time
  const poll = setInterval(() => { if (calls.length >= 14) { clearInterval(poll); clearInterval(tick); calls[13](0, { mediaTime: 5 }); } }, 2);   // 14 asks, more than the no-progress count (8)
  await askRun(el);   // would have failed after 8 asks if working asks counted
  clearInterval(poll); clearInterval(tick);
  a.ok(calls.length >= 14);
});
test("a frame that never comes and an element that moves not at all: it fails after the no-progress asks, with what the element showed", async () => {
  const { el, calls } = askEl({ readyState: 1 });   // not settled (no data yet): nothing to take, asking again is all there is
  const t0 = Date.now();
  const err = await askRun(el).then(() => null, (e) => e);
  a.ok(err, "rejected");
  a.match(err.message, /^presented frame timeout: no frame after 8 asks, the last 8 with nothing moving/);
  a.match(err.message, /readyState 1/);
  a.match(err.message, /asked for 5\.000 s/);
  a.equal(calls.length, 8, "eight asks, each with its own seek");
  a.ok(Date.now() - t0 < WAIT * 8 * 5, "a few seconds at most, not for ever");
});
test("Cancel takes effect while a frame is awaited: the wait ends as a cancel, not as a lost frame, with no further ask", async () => {
  const { el, calls } = askEl();
  const tick = setInterval(() => { el.quality.totalVideoFrames++; }, WAIT / 4);
  let stopped = false;
  setTimeout(() => { stopped = true; }, WAIT * 1.5);
  const giveUp = new Promise((res) => setTimeout(() => res(new Error("still waiting after the cancel")), WAIT * 40));   // a broken wait fails the test, it does not hang it
  const t0 = Date.now();
  const err = await Promise.race([askRun(el, () => stopped).then(() => null, (e) => e), giveUp]);
  clearInterval(tick);
  a.ok(err, "rejected");
  a.equal(err.message, "cancelled", "exactly the message the export's cancel path knows");
  a.equal(err.code, undefined, "no error code: it is not a failure");
  a.ok(calls.length <= 2, "no more asks after the cancel: " + calls.length);
  a.ok(Date.now() - t0 < WAIT * 20, "ended soon after the cancel");
});
test("a cancelled wait passes through exportFrameLost unchanged (never turned into the lost-frame sentence)", () => {
  const lost = new Function("exportSegmentNumbers", "mediaClips", "evalProps", "MontClipAutoSlices", "EXPORT_LIST_MAX",
    slice("function exportFrameLost(", "/** Before anything is rendered: every video clip") + "; return exportFrameLost;")();
  const c = new Error("cancelled");
  a.equal(lost({ id: "c1" }, 0, c), c);
});
test("outside an export the old ladder is unchanged (80, 250, 600 ms); an export asks every 600 ms, 8 asks without movement", () => {
  a.match(SEEK_SRC, /\[80, 250, 600\]\[attempt\]/);
  a.match(SEEK_SRC, /EXPORT_FRAME_WAIT_MS = 600/);
  a.match(SEEK_SRC, /EXPORT_FRAME_NO_PROGRESS = 8/);
  a.doesNotMatch(SEEK_SRC, /EXPORT_FRAME_IDLE_MS/, "the 4 s idle wait is gone");
});
test("every clip read through its element in an export is verified by its frame's time; an unreadable file still stops the export", async () => {
  const p = page({ clips: [clip("c1", "m1", 0), clip("c2", "m2", 0)], media: { m1: { src: "/media/phone.mp4" }, m2: { src: "/media/a.mkv" } },
    probe: async (src) => (src.endsWith("mp4") ? { why: "turned" } : { why: "not-mp4" }) });
  a.equal(await p.exportDecodeFrame(clip("c1", "m1", 0), 1), false, "phone footage stays on its element");
  await a.rejects(p.exportDecodeFrame(clip("c2", "m2", 0), 1), (e) => e.code === "EXPORT_PICTURE_UNREADABLE");
  a.match(slice("async function seekVideosTo(", "\nfunction "), /_fcExportVerify = !!runtime\.exportStrictSeek/);
});

/* ── frame trace (locating the +1 offset): off by default, records only, and shows the same frame taken twice ── */
test("the frame trace is off unless asked, and then shows a frame taken twice (dup) and the one skipped (skipped)", () => {
  const code = slice("function frameTraceOn() {", "function beginExportWindow(");
  const make = () => new Function("runtime", "location", "localStorage", code + "; return { frameTraceOn, frameTrace };");
  const runtime = {};
  delete globalThis.__montclipFrameTrace; delete globalThis.__montclipFrameLog;
  const off = make()(runtime, { search: "" }, { getItem: () => null });
  a.equal(off.frameTraceOn(), false);
  off.frameTrace({ clip: "c", ts: 1, asked: 1 }, 1 / 30);
  a.equal(globalThis.__montclipFrameLog, undefined, "nothing recorded while off");
  const on = make()(runtime, { search: "?frameTrace=1" }, { getItem: () => null });
  a.equal(on.frameTraceOn(), true);
  const old = console.info; console.info = () => { };
  try {
    on.frameTrace({ path: "direct", clip: "c", ts: 1.0, asked: 1.0 }, 1 / 30);
    on.frameTrace({ path: "direct", clip: "c", ts: 1 + 2 / 30, asked: 1 + 1 / 30 }, 1 / 30);   // frame N+1 skipped: N+2 taken
    on.frameTrace({ path: "direct", clip: "c", ts: 1 + 2 / 30, asked: 1 + 2 / 30 }, 1 / 30);   // …and taken again
  } finally { console.info = old; }
  const log = globalThis.__montclipFrameLog;
  a.equal(log.length, 3);
  a.equal(log[1].skipped, 1); a.equal(log[1].offset, 1);
  a.equal(log[2].dup, true);
  delete globalThis.__montclipFrameLog;
});

test("strict element verification rejects a stuck future frame (N+1) too, never drawing it", async () => {
  const mt = 10, fd = 1 / 30;
  const h = holder({ turned: true, frames: [mt + fd] });
  await a.rejects(h.run(mt), (e) => e.code === "EXPORT_FRAME_NOT_PRESENTED");
  a.equal(h.seeks.length, 2, "sought back twice before stopping");
});

test("EXPORT_CANT_START_PICTURE and EXPORT_PICTURE_UNREADABLE carry deduplicated mediaIds (N=1 and N>=2)", async () => {
  const clips = [
    clip("c1", "m2", 10),
    clip("c2", "m1", 0),
    clip("c3", "m1", 4),
    clip("c4", "m3", 20),
  ];
  const media = { m1: { src: "/media/a.mkv" }, m2: { src: "/media/b.mkv" }, m3: { src: "/media/c.mkv" } };
  const p = page({ clips, media, probe: async () => ({ why: "not-mp4" }) });
  await a.rejects(p.exportPictureCheck(0, 30), (e) => {
    a.equal(e.code, "EXPORT_CANT_START_PICTURE");
    a.equal(e.params.N, "4");
    a.deepEqual(e.params.mediaIds, ["m1", "m2", "m3"], "deduplicated in timeline order");
    return true;
  });
  await a.rejects(p.exportDecodeFrame(clips[1], 1), (e) => {
    a.equal(e.code, "EXPORT_PICTURE_UNREADABLE");
    a.deepEqual(e.params.mediaIds, ["m1"]);
    return true;
  });
});

test("pinned repair toast: stays past 8 s without auto-hide, closes on ×, and triggers deduplicated repairMediaFile across foreground, finishBgExport and export queue", async () => {
  const BgExport = require("../app/bg-export");
  const TOAST_PINNED = slice("function closeToast() {", "/* step 4: export");
  const BATCH_REPAIR = slice("async function repairMediaBatch(", "async function cancelRepair(");
  const SAY_FAIL = slice("const isPictureRepairCode = ", "/** opts.job: an agent's export job id");
  const FINISH_BG = slice("const bgClock = ", "/* The export page's side:");
  const RENDER_QUEUE = slice("function renderQueue() {", "function renderQueueProgress()");

  const makeEl = (tag) => ({
    tag, _text: "", innerHTML: "", className: "", type: "", title: "", disabled: false, dataset: {}, attrs: {}, children: [], listeners: {},
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); this.children = []; },
    classList: {
      set: new Set(),
      add(...xs) { for (const x of xs) this.set.add(x); },
      remove(...xs) { for (const x of xs) this.set.delete(x); },
      contains(x) { return this.set.has(x); },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(k, fn) { this.listeners[k] = fn; },
    append(...xs) { this.children.push(...xs); },
    click() { if (this.listeners.click) this.listeners.click(); },
  });

  const toastEl = makeEl("div");
  const qElems = { exportQueueList: makeEl("ul"), exportQueueNote: makeEl("div"), btnOpenQueue: makeEl("button"), btnQueueStart: makeEl("button"), btnQueueClose: makeEl("button"), btnQueueClear: makeEl("button") };
  const repaired = [];
  let holdStarted = 0;
  const document = { createElement: makeEl };
  const mediaMap = { m1: { id: "m1", name: "a.mkv" }, m2: { id: "m2", name: "b.mkv" } };
  const exportQueue = [];
  const ctx = new Function(
    "els", "document", "$", "EXPORT_WORKER", "bgWorker", "toastHold", "toastTimer", "clearTimeout",
    "MontClipView", "mcView", "uiText", "sayError", "toastProblem", "getMedia", "repairMediaFile",
    "hideBgExportOverlay", "renderBgExport", "exportQueue", "queueRunning", "Delivery", "deliveryFrame", "projectFps",
    "exportProfileMeta", "exportWaitText", "escapeHtml", "fmt", "exportSaveLine", "oneSidedWarning",
    "toast", "toastHeld", "BgExport", "projectJSON",
    "exportClipWords", "exportBlankWords", "exportReportLine", "saveDownload", "showOneSidedWarning",
    `${TOAST_PINNED}\n${BATCH_REPAIR}\n${SAY_FAIL}\n${RENDER_QUEUE}\n${FINISH_BG}\nreturn { sayExportFailure, finishBgExport, renderQueue, closeToast };`
  )(
    { toast: toastEl }, document, (id) => qElems[id] || null, false, null,
    { start() { holdStarted++; }, stop() { } },
    null, () => { },
    V, { get: () => ({ language: "zh-CN" }) }, (k, vars) => V.t("zh-CN", k, vars),
    (e) => V.errorText("zh-CN", e),
    () => { throw new Error("should not fall through to 3.2 s toastProblem"); },
    (id) => mediaMap[id] || null,
    async (m) => { repaired.push(m.id); },
    () => { }, () => { }, exportQueue, false,
    { CONTAINERS: { mp4: { ext: ".mp4" } }, describe: () => "1080p" }, () => ({ outW: 1920, outH: 1080 }), () => 25,
    () => ({ summary: "1080p" }), () => "", (s) => String(s), (t) => String(t), () => "", () => ({}),
    () => { }, () => { }, BgExport, () => ({ clips: [] }),
    (x) => x, (x) => x, () => "", () => { }, () => { }
  );

  // 1) Foreground EXPORT_CANT_START_PICTURE: pinned, exact JJ copy, 〔帮我修好〕 + ×, no auto-hide timer
  ctx.sayExportFailure({ code: "EXPORT_CANT_START_PICTURE", params: { n: "1", time: "0:00", mediaIds: ["m1"] } });
  a.equal(toastEl.classList.contains("show"), true);
  a.equal(toastEl.classList.contains("pinned"), true);
  a.equal(holdStarted, 0, "no 8 s holdToast countdown started");
  const [span1, , btn1, , close1] = toastEl.children;
  a.equal(span1.textContent, "没法开始导出：第 1 段（时间线 0:00 处）的画面没法一帧一帧准确读出来。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。点〔帮我修好〕另存一份，再导出一次。");
  a.equal(btn1.textContent, "帮我修好");
  a.equal(close1.textContent, "×");
  close1.click();
  a.equal(toastEl.classList.contains("show"), false, "× closes the pinned toast");
  a.deepEqual(repaired, [], "× does not trigger repair");

  // 2) Background worker finishBgExport round-trip + queue row action button (N=3 clips across 2 distinct mediaIds)
  const workerMsg = BgExport.workerMessage({
    bgExport: 1, id: "bg1", type: "done",
    result: { error: "unreadable", code: "EXPORT_PICTURE_UNREADABLE", params: { n: "1", time: "0:00", N: "3", list: "1、2、3", mediaIds: ["m1", "m1", "m2"] } },
  }, "bg1");
  const q = { id: "q1", label: "Master", name: "out", spec: { container: "mp4" }, range: "entire", status: "running" };
  exportQueue.push(q);
  ctx.finishBgExport({ id: "bg1", q, doc: { clips: [] }, startedAt: 0 }, workerMsg.result);
  a.equal(q.status, "failed");
  a.equal(q.code, "EXPORT_PICTURE_UNREADABLE");
  a.deepEqual(q.params.mediaIds, ["m1", "m1", "m2"], "worker message preserved mediaIds");
  a.match(qElems.exportQueueList.innerHTML, /data-q-repair="q1"[^>]*>帮我修好<\/button>/, "failed queue row renders clickable 〔帮我修好〕");
  a.equal(toastEl.classList.contains("pinned"), true);
  const [span2, , btn2] = toastEl.children;
  a.equal(span2.textContent, "导出失败：有 3 段的画面没法一帧一帧准确读出来：第 1、2、3 段，第一段在时间线 0:00 处。为了不让成片里混进黑屏或卡顿的画面，这次没有导出。对这几段点〔帮我修好〕另存一份，再导出一次。");
  a.equal(btn2.textContent, "帮我修好");
  btn2.click();
  await new Promise((r) => setTimeout(r, 10));
  a.equal(toastEl.classList.contains("show"), false, "clicking 〔帮我修好〕 closes the pinned toast");
  a.deepEqual(repaired, ["m1", "m2"], "batch repair deduplicates mediaIds and repairs both");
});

test("VFR long frame [1.000, 1.100) at nominal 30 fps (mt = 1.067) is accepted without false stale rejection, while a player frozen on [0.500, 0.533) still rejects", async () => {
  // Build a VFR sample table: 30 nominal frames up to 1.000 s, one 100 ms long frame [1.000, 1.100), then [1.100, 1.133)
  const samples = [];
  for (let i = 0; i < 30; i++) samples.push({ pts: +(i / 30).toFixed(6), dur: 1 / 30, key: i === 0, offset: i, size: 1 });
  samples.push({ pts: 1.000, dur: 0.100, key: false, offset: 30, size: 1 });
  samples.push({ pts: 1.100, dur: 1 / 30, key: false, offset: 31, size: 1 });
  const vfrTable = { samples, order: Mp4.presentationOrder(samples) };

  const makeVfrHolder = ({ src = "/media/vfr.mp4", table = vfrTable, frames, bgRemove = false, playerStartOffset = 0, settledEl = false }) => {
    const runtime = {
      exportHeld: new Map(),
      exportFrames: new Map(),
      exportSampleTables: new Map(table !== undefined ? [[src, Promise.resolve(table)]] : []),
    };
    const seeks = [], queue = frames.slice();
    const VideoFrame = function () {
      const ts = queue.length > 1 ? queue.shift() : queue[0];
      return { timestamp: Math.round((ts + playerStartOffset) * 1e6), rotation: 0, flip: false, displayWidth: 4, displayHeight: 4, close() {} };
    };
    const code = bgRemove ? "EXPORT_CUTOUT_FRAME_LOST" : "EXPORT_FRAME_NOT_PRESENTED";
    const lost = (c, t, e) => Object.assign(new Error(code + ": " + (e && e.message)), { code });
    const fn = new Function("runtime", "VideoFrame", "getMedia", "projectFps", "SEEK_INSIDE_FRAME_S", "hardSeekVideo", "exportFrameLost",
      "const frameTraceOn = () => false, frameTrace = () => {}; " + HOLD + "; return holdElementFrame;")(
      runtime, VideoFrame, () => ({ src, fps: 30 }), () => 30, 0.001,
      async (e, mt) => { seeks.push(mt); if (settledEl) { e.currentTime = mt + 0.001; e.seeking = false; e.readyState = 4; } },
      lost);
    const el = { _fcExportVerify: true, _fcStart: playerStartOffset, videoWidth: 4, videoHeight: 4 };
    if (settledEl) { el.seeking = false; el.readyState = 4; el.currentTime = 0; }
    return { run: (mt) => fn({ id: "c1", mediaId: "m1" }, el, mt), seeks, runtime, el };
  };

  // 1a) MP4 VFR long frame [1.000, 1.100) (with non-zero playerStart too): mt = 1.067 accepts ts = 1.000 on first look (0 extra seeks)
  for (const offset of [0, 3600]) {
    const okMp4 = makeVfrHolder({ frames: [1.000], bgRemove: true, playerStartOffset: offset });
    await okMp4.run(1.067);
    a.equal(okMp4.seeks.length, 0, `MP4 VFR long frame accepted immediately (offset=${offset})`);
    a.equal(okMp4.runtime.exportFrames.get("c1").timestamp, Math.round((1.000 + offset) * 1e6));
  }

  // 1b) MP4 player genuinely stuck on old frame [0.500, 0.533) when mt = 1.067: rejects with EXPORT_CUTOUT_FRAME_LOST / EXPORT_FRAME_NOT_PRESENTED
  for (const [bgRemove, expectedCode] of [[true, "EXPORT_CUTOUT_FRAME_LOST"], [false, "EXPORT_FRAME_NOT_PRESENTED"]]) {
    const stuckMp4 = makeVfrHolder({ frames: [0.500], bgRemove });
    await a.rejects(stuckMp4.run(1.067), (e) => e.code === expectedCode);
    a.equal(stuckMp4.seeks.length, 2);
  }

  // 2a) Non-MP4 container (table = null, e.g. VFR WebM with bgRemove): sequential export entering [1.000, 1.100) at mt = 1.000,
  //     then asking mt = 1.067 where re-seek settles at 1.068 and still holds ts = 1.000 → accepted without error
  const okWebm = makeVfrHolder({ src: "/media/vfr.webm", table: null, frames: [1.000, 1.000, 1.000], bgRemove: true, settledEl: true });
  okWebm.el.currentTime = 1.001;
  await okWebm.run(1.000);
  okWebm.el.currentTime = 1.068;
  await okWebm.run(1.067);
  a.equal(okWebm.seeks.length, 1, "settled re-seek confirms VFR hold on non-MP4 clip");
  a.equal(okWebm.runtime.exportFrames.get("c1").timestamp, 1e6);

  // 2b) Non-MP4 player frozen on old frame [0.500, 0.533) at mt = 1.067 (even if currentTime moved to 1.068): still rejects!
  for (const [bgRemove, expectedCode] of [[true, "EXPORT_CUTOUT_FRAME_LOST"], [false, "EXPORT_FRAME_NOT_PRESENTED"]]) {
    const stuckWebm = makeVfrHolder({ src: "/media/vfr.webm", table: null, frames: [0.500], bgRemove, settledEl: true });
    stuckWebm.el._fcLastVerified = { mt: 0.500, ts: 0.500 };
    stuckWebm.el.currentTime = 1.068;
    await a.rejects(stuckWebm.run(1.067), (e) => e.code === expectedCode);
    a.equal(stuckWebm.seeks.length, 2);
  }
});
