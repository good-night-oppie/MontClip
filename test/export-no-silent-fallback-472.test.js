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
  a.match(body, /!runtime\.exportStrictSeek && el\.readyState >= 2/, "the 'draw something' try is off while exporting");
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

test("a lost frame of a clip with no cut-out has no sentence that sends her to 〔帮我修好〕", () => {
  const c = clip("c1", "m1", 0);
  const p = page({ clips: [c], media: {}, probe: async () => ({}) });
  const e = p.exportFrameLost(c, 1, new Error("no frame"));
  a.equal(e.code, "EXPORT_FRAME_NOT_PRESENTED");
  a.equal(say(e).known, false);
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
  a.deepEqual(err.params, { n: "2", time: AutoSlices.hms(5), N: "3", list: "2、3、4" });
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
