"use strict";
/* MontClip#402 Sub-stage A — Standard NLE timeline interchange export tests:
     1. Single-source #395 (120,000 ticks/s) timebase consumption (zero duplicate tick library).
     2. Structural validity, special/control-char escaping (<script>&"'\r\n\0\x07\x7f), relative-only
        media paths, cross-cut caption truncation, and byte-identical determinism across
        23.976 / 24 / 25 / 29.97 / 30 / 59.94 / 60 fps for .otio, .fcpxml 1.10, CMX 3600 .edl,
        and .srt + .time-map.json.
     3. exports/ path containment, fs.realpath symlink / Windows directory junction escape refusal,
        and 409 EXPORT_EXISTS protection against silent overwrite (direct, REST, and MCP). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const Seq = require("../sequences");
const NleExport = require("../nle-export");
const Paths = require("../server/paths");
const { tmpDir, makeDataDir, startServer, startMcp, freePort } = require("./helpers");

/* Test-only mock of Deja's #395 scenes.js 120,000 ticks/s contract (#402#issuecomment-7479295594),
   used ONLY when scenes.js has not yet merged into main. Once scenes.js exists, the suite uses it directly. */
let RealScenes = null;
try {
  RealScenes = require("../" + "scenes");
} catch {
  RealScenes = null;
}

const TEST_395_STUB = {
  TICKS_PER_SECOND: 120000,
  parseFps(fps) {
    if (typeof fps === "number") {
      // Contract 7479295594: integer fps allowed; decimal 29.97 rejected (must be rational "30000/1001", [30000,1001], or {num,den})
      if (!Number.isInteger(fps) || fps <= 0 || 120000 % fps !== 0) {
        throw new Error("Decimal or non-dividing fps rejected by #395 contract: " + fps);
      }
      return { num: fps, den: 1 };
    }
    if (typeof fps === "string" && /^\d+\/\d+$/.test(fps)) {
      const [num, den] = fps.split("/").map(Number);
      return { num, den };
    }
    if (Array.isArray(fps) && fps.length === 2) return { num: fps[0], den: fps[1] };
    if (fps && typeof fps === "object" && Number.isInteger(fps.num) && Number.isInteger(fps.den)) {
      return { num: fps.num, den: fps.den };
    }
    throw new Error("Unsupported fps representation: " + JSON.stringify(fps));
  },
  ticksPerFrame(fps) {
    const { num, den } = this.parseFps(fps);
    if (!(num > 0 && den > 0) || (120000 * den) % num !== 0) {
      throw new Error("No integer ticksPerFrame for " + num + "/" + den);
    }
    return (120000 * den) / num;
  },
  toTicks(sec) {
    if (typeof sec !== "number" || !Number.isFinite(sec)) throw new Error("seconds must be finite");
    const t = Math.round(sec * 120000);
    if (!Number.isSafeInteger(t)) throw new Error("ticks out of safe integer range");
    return t;
  },
  fromTicks(ticks) {
    return ticks / 120000;
  },
  frameTicks(n, fps) {
    return n * this.ticksPerFrame(fps);
  },
  frameOf(ticks, fps) {
    const tpf = this.ticksPerFrame(fps);
    return { frame: Math.floor(ticks / tpf), onFrame: ticks % tpf === 0 };
  },
};

function activeTimebase() {
  if (RealScenes && RealScenes.TICKS_PER_SECOND === 120000) return undefined;
  return Seq.TICKS_PER_SECOND === 120000 ? undefined : TEST_395_STUB;
}

/** Strict well-formed XML 1.0 checker for FCPXML 1.10 outputs (zero external dependencies). */
function assertWellFormedFcpxml(xml) {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">'), "FCPXML 1.10 prolog");
  // No illegal XML 1.0 C0 control characters, DEL, or FFFE/FFFF
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/.test(xml), false, "no illegal XML 1.0 control chars");
  // Every '&' must start a valid XML entity / numeric char ref
  const badAmp = xml.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, "");
  assert.equal(badAmp.includes("&"), false, "every '&' must be properly entity-escaped");

  // Tokenize tags after prolog and verify balanced nesting + well-quoted attributes
  const body = xml.replace(/^<\?xml[^?]*\?>\s*<!DOCTYPE fcpxml>\s*/, "");
  const tagRe = /<\/?([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.:-]*="[^<>"]*")*)\s*(\/?)>|([^<]+)/g;
  const stack = [];
  let consumed = 0;
  let m;
  while ((m = tagRe.exec(body)) !== null) {
    assert.equal(m.index, consumed, `unexpected raw '<' or malformed tag at offset ${consumed}: ${body.slice(consumed, consumed + 60)}`);
    consumed = m.index + m[0].length;
    if (m[4] !== undefined) {
      assert.equal(m[4].includes(">"), false, "unescaped '>' in XML text node");
      continue;
    }
    const isClose = m[0].startsWith("</");
    const isSelf = m[3] === "/";
    const tag = m[1];
    const attrs = m[2] || "";
    const seenAttrs = new Set();
    for (const am of attrs.matchAll(/\s+([A-Za-z_][\w.:-]*)="([^<>"]*)"/g)) {
      assert.equal(seenAttrs.has(am[1]), false, `duplicate attribute ${am[1]} on <${tag}>`);
      seenAttrs.add(am[1]);
      assert.equal(am[2].includes("'"), false, `unescaped single quote in attribute ${am[1]} on <${tag}>`);
    }
    if (isClose) {
      assert.ok(!isSelf, "closing tag cannot self-close");
      const top = stack.pop();
      assert.equal(top, tag, `mismatched closing tag </${tag}> (expected </${top}>)`);
    } else if (!isSelf) {
      stack.push(tag);
    }
  }
  assert.equal(consumed, body.length, "entire FCPXML body must parse cleanly");
  assert.deepEqual(stack, [], "all FCPXML elements must be closed");
}

function makeRichProject(fps = 30000 / 1001) {
  const frame = 1001 / 30000;
  const f = fps === 30000 / 1001 ? frame : 1 / fps;
  return {
    name: `主播粗剪 <script>alert("xss")</script> & 'quotes'\r\n002 FORGED\u0000\u0007`,
    width: 1920,
    height: 1080,
    fps,
    revision: 7,
    tracks: [
      { id: "V3", kind: "video" },
      { id: "V2", kind: "video" },
      { id: "V1", kind: "video" },
      { id: "A1", kind: "audio" },
      { id: "A2", kind: "audio" },
    ],
    disabledTracks: [],
    markers: [{ t: 30 * f, label: `Highlight <1> & "drop"\r\n`, color: "cyan" }],
    media: [
      {
        id: "m_main",
        name: `live_rec_<script>&"'\r\n099 AX V C 00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00.mp4`,
        kind: "video",
        src: "/media/live_rec.mp4",
        duration: 1200 * f,
        audioChannels: 2,
      },
      {
        id: "m_broll",
        name: "overlay_cam.mp4",
        kind: "video",
        // Deliberately simulate an unnormalized Windows path to assert host-path stripping
        src: "C:\\Users\\secret_streamer_user\\Desktop\\overlay_cam.mp4",
        duration: 600 * f,
        audioChannels: 2,
      },
      {
        id: "m_bgm",
        name: `bgm_&_"chill".wav`,
        kind: "audio",
        src: "/media/bgm.wav",
        duration: 900 * f,
        audioChannels: 2,
      },
    ],
    clips: [
      // V1 Shot 1: timeline [0..150f] <- m_main source [300f..450f]
      {
        id: "c_v1_a",
        kind: "video",
        mediaId: "m_main",
        track: "V1",
        name: `Opening <script>&"'\r\n002  AX       V     C        00:00:00:00 00:00:05:00 00:00:00:00 00:00:05:00\n* EVIL\u007f`,
        start: 0,
        in: 300 * f,
        duration: 150 * f,
        transitionOut: { type: "fade", duration: 10 * f },
      },
      // V1 Shot 2 (adjacent hard cut at 150f, jumping in source to 900f..1050f): timeline [150f..300f]
      {
        id: "c_v1_b",
        kind: "video",
        mediaId: "m_main",
        track: "V1",
        name: "Punchline & reaction",
        start: 150 * f,
        in: 900 * f,
        duration: 150 * f,
      },
      // Lifted/cut-out gap after 300f: [300f..450f] has NO active media!
      // V2 B-roll overlay over [60f..120f]
      {
        id: "c_v2_pip",
        kind: "video",
        mediaId: "m_broll",
        track: "V2",
        name: "PiP <cam>",
        start: 60 * f,
        in: 30 * f,
        duration: 60 * f,
      },
      // A1 linked dialogue stems + A2 music bed
      {
        id: "c_a1_a",
        kind: "audio",
        mediaId: "m_main",
        track: "A1",
        name: "Mic 1",
        start: 0,
        in: 300 * f,
        duration: 150 * f,
      },
      {
        id: "c_a1_b",
        kind: "audio",
        mediaId: "m_main",
        track: "A1",
        name: "Mic 2",
        start: 150 * f,
        in: 900 * f,
        duration: 150 * f,
      },
      {
        id: "c_a2_bgm",
        kind: "audio",
        mediaId: "m_bgm",
        track: "A2",
        name: "BGM <loop>",
        start: 0,
        in: 0,
        duration: 300 * f,
      },
      // Disabled clip in the gap (must NOT count as active media)
      {
        id: "c_disabled",
        kind: "video",
        mediaId: "m_main",
        track: "V1",
        disabled: true,
        start: 300 * f,
        in: 450 * f,
        duration: 150 * f,
      },
      // Captions on V3:
      // 1) Wholly inside Shot 1: [30f..90f]
      {
        id: "cap_1",
        kind: "text",
        mediaId: null,
        track: "V3",
        start: 30 * f,
        duration: 60 * f,
        props: { caption: true, text: `第一句 <script>&"'\r\n\r\n99\n00:00:00,000 --> 00:00:05,000\nFORGED_SRT\u0007` },
      },
      // 2) Crosses the cut at 150f: [120f..180f] -> must split into [120f..150f] (src 420f..450f) & [150f..180f] (src 900f..930f)
      {
        id: "cap_cross",
        kind: "text",
        mediaId: null,
        track: "V3",
        start: 120 * f,
        duration: 60 * f,
        props: { caption: true, text: "跨切点字幕 Cross-cut" },
      },
      // 3) Overhangs the end of Shot 2 (300f) into the cut-out region [300f..450f]: [270f..360f] -> truncated to [270f..300f]
      {
        id: "cap_overhang",
        kind: "text",
        mediaId: null,
        track: "V3",
        start: 270 * f,
        duration: 90 * f,
        props: { caption: true, text: "尾部截断字幕 Tail-cut" },
      },
      // 4) Wholly inside the cut-out region [330f..390f] -> must be completely eliminated!
      {
        id: "cap_deleted",
        kind: "text",
        mediaId: null,
        track: "V3",
        start: 330 * f,
        duration: 60 * f,
        props: { caption: true, text: "已被剪掉的字幕 MUST_NOT_APPEAR" },
      },
    ],
  };
}

test("1. #395 single-source timebase contract (7479295594): consumes scenes.js TICKS_PER_SECOND/toTicks/ticksPerFrame and rejects invalid tick fields", () => {
  if ((RealScenes && RealScenes.TICKS_PER_SECOND === 120000) || Seq.TICKS_PER_SECOND === 120000) {
    const tb = NleExport.resolveTimebase({});
    assert.equal(tb.ticksPerSecond, 120000);
    assert.equal(tb.ticksPerFrame("30000/1001"), 4004);
    assert.equal(tb.ticksPerFrame("60000/1001"), 2002);
  } else {
    assert.throws(
      () => NleExport.serializeInterchange(makeRichProject(30), { format: "otio" }),
      (err) => err && err.code === "TIMEBASE_UNAVAILABLE" && err.status === 503
    );
  }
  // Supports rational fps forms "30000/1001", [30000, 1001], {num:30000, den:1001} AND rejects negative/non-integer durationTicks
  for (const fpsForm of ["30000/1001", [30000, 1001], { num: 30000, den: 1001 }]) {
    const doc = {
      name: "Rational FPS",
      width: 1920,
      height: 1080,
      fps: fpsForm,
      revision: 1,
      media: [{ id: "m1", name: "a.mp4", kind: "video", src: "/media/a.mp4", durationTicks: 120120000 }],
      clips: [{ id: "c1", kind: "video", mediaId: "m1", track: "V1", startTicks: 0, inTicks: 0, durationTicks: 30000 * 4004 }],
    };
    const res = NleExport.serializeInterchange(doc, { format: "otio", timebase: activeTimebase() });
    assert.equal(res.durationTicks, 120120000, "30000 frames @ 30000/1001 = 1001s = 120120000 ticks exact");
  }
  for (const badDur of [-100, 0, 12.5, Number.MAX_SAFE_INTEGER + 10]) {
    assert.throws(
      () =>
        NleExport.serializeInterchange(
          {
            name: "Bad Ticks",
            fps: 30,
            media: [{ id: "m1", name: "a.mp4", kind: "video", src: "/media/a.mp4" }],
            clips: [{ id: "c1", kind: "video", mediaId: "m1", track: "V1", startTicks: 0, durationTicks: badDur }],
          },
          { format: "otio", timebase: activeTimebase() }
        ),
      (err) => err && err.code === "INVALID_TICKS"
    );
  }
  // Also refuses any non-120000 ticks/s custom object
  assert.throws(
    () =>
      NleExport.serializeInterchange(makeRichProject(30), {
        format: "otio",
        timebase: { TICKS_PER_SECOND: 90000, ticksPerFrame: () => 3000, toTicks: (s) => Math.round(s * 90000) },
      }),
    (err) => err && err.code === "TIMEBASE_UNAVAILABLE"
  );
});

test("2. All 4 formats (.otio, .fcpxml 1.10, CMX 3600 .edl, truncated .srt + .time-map.json): structural validity, escaping, privacy, and cut-point fidelity at 29.97 fps", (t) => {
  const proj = makeRichProject(30000 / 1001);
  const beforeProjJson = JSON.stringify(proj);
  const res = NleExport.serializeInterchange(proj, { format: "all", filename: "rough_cut", timebase: activeTimebase() });
  assert.equal(JSON.stringify(proj), beforeProjJson, "source timeline object is never mutated by export");
  assert.equal(res.files.length, 5);

  const byRole = Object.fromEntries(res.files.map((f) => [f.role, f]));
  assert.equal(byRole.otio.filename, "rough_cut.otio");
  assert.equal(byRole.fcpxml.filename, "rough_cut.fcpxml");
  assert.equal(byRole.edl.filename, "rough_cut.edl");
  assert.equal(byRole.srt.filename, "rough_cut.srt");
  assert.equal(byRole["time-map"].filename, "rough_cut.time-map.json");

  // Privacy gate across ALL 5 files: no host paths, drive letters, or simulated username
  for (const f of res.files) {
    assert.equal(f.content.includes("secret_streamer_user"), false, `${f.filename} leaked username`);
    assert.equal(/[A-Za-z]:\\/.test(f.content), false, `${f.filename} leaked Windows drive path`);
  }

  /* ── A. Verify .otio ── */
  const otioRaw = byRole.otio.content;
  // No raw C0/DEL control chars other than \n
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(otioRaw), false, "no raw control bytes in .otio");
  const otio = JSON.parse(otioRaw);
  assert.equal(otio.OTIO_SCHEMA, "Timeline.1");
  assert.equal(otio.tracks.OTIO_SCHEMA, "Stack.1");
  assert.deepEqual(otio.metadata.montclip.fps, { den: 1001, num: 30000 });
  assert.equal(otio.metadata.montclip.ticksPerFrame, 4004);
  assert.equal(otio.metadata.montclip.ticksPerSecond, 120000);

  const vTracks = otio.tracks.children.filter((tr) => tr.OTIO_SCHEMA === "Track.1" && tr.kind === "Video");
  const aTracks = otio.tracks.children.filter((tr) => tr.OTIO_SCHEMA === "Track.1" && tr.kind === "Audio");
  assert.equal(vTracks.length, 3, "V1, V2, V3 present");
  assert.equal(aTracks.length, 2, "A1, A2 present");

  const v1 = vTracks.find((tr) => tr.name === "V1");
  assert.equal(v1.children.length, 2);
  assert.equal(v1.children[0].OTIO_SCHEMA, "Clip.1");
  assert.deepEqual(v1.children[0].source_range, {
    OTIO_SCHEMA: "TimeRange.1",
    duration: { OTIO_SCHEMA: "RationalTime.1", rate: 120000, value: 150 * 4004 },
    start_time: { OTIO_SCHEMA: "RationalTime.1", rate: 120000, value: 300 * 4004 },
  });
  assert.equal(v1.children[0].media_references.DEFAULT_MEDIA.OTIO_SCHEMA, "ExternalReference.1");
  assert.equal(v1.children[0].media_references.DEFAULT_MEDIA.target_url, "media/live_rec.mp4");
  assert.deepEqual(v1.children[1].source_range, {
    OTIO_SCHEMA: "TimeRange.1",
    duration: { OTIO_SCHEMA: "RationalTime.1", rate: 120000, value: 150 * 4004 },
    start_time: { OTIO_SCHEMA: "RationalTime.1", rate: 120000, value: 900 * 4004 },
  });

  // V2 starts at 60f -> must lead with a Gap.1 of 60 * 4004 ticks, then Clip.1 of 60 * 4004 ticks
  const v2 = vTracks.find((tr) => tr.name === "V2");
  assert.equal(v2.children[0].OTIO_SCHEMA, "Gap.1");
  assert.equal(v2.children[0].source_range.duration.value, 60 * 4004);
  assert.equal(v2.children[1].OTIO_SCHEMA, "Clip.1");
  assert.equal(v2.children[1].media_references.DEFAULT_MEDIA.target_url, "media/overlay_cam.mp4");

  /* ── B. Verify .fcpxml 1.10 ── */
  const fcpxml = byRole.fcpxml.content;
  assertWellFormedFcpxml(fcpxml);
  assert.match(fcpxml, /<format id="r1" [^>]*frameDuration="1001\/30000s" width="1920" height="1080"\/>/);
  assert.match(fcpxml, /<sequence format="r1" duration="1001\/100s" tcStart="0s" tcFormat="NDF">/);
  assert.match(fcpxml, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt; &amp; &apos;quotes&apos;/);
  assert.equal(fcpxml.includes("<script>"), false, "no unescaped <script> tag in FCPXML");
  assert.equal(fcpxml.includes("MUST_NOT_APPEAR"), false, "deleted caption excluded from FCPXML");

  /* ── C. Verify CMX 3600 .edl ── */
  const edl = byRole.edl.content;
  const edlLines = edl.trim().split("\n");
  assert.match(edlLines[0], /^TITLE: /);
  assert.equal(edlLines[1], "FCM: NON-DROP FRAME");
  // Every event line must match strict CMX 3600 syntax; newline injection in clip name must NOT forge an event!
  const eventRe = /^(\d{3,6})\s+([A-Z0-9_]{1,8})\s+(V|A|AA|A2|A3|A4)\s+C\s+(\d{2}:\d{2}:\d{2}:\d{2})\s+(\d{2}:\d{2}:\d{2}:\d{2})\s+(\d{2}:\d{2}:\d{2}:\d{2})\s+(\d{2}:\d{2}:\d{2}:\d{2})$/;
  const eventLines = edlLines.filter((l) => /^\d{3,6}\s/.test(l));
  assert.equal(eventLines.length, 6, "exactly 6 active media clips (2 V1 + 1 V2 + 2 A1 + 1 A2), zero forged events");
  eventLines.forEach((l, i) => {
    const m = eventRe.exec(l);
    assert.ok(m, `EDL event line ${i + 1} matches CMX 3600: ${l}`);
    assert.equal(parseInt(m[1], 10), i + 1, "monotonic event numbering");
  });
  // Event 001 is V1 Shot 1: src 300f..450f (00:00:10:00 -> 00:00:15:00), rec 0f..150f (00:00:00:00 -> 00:00:05:00)
  assert.match(eventLines[0], /^001\s+[A-Z0-9_]+\s+V\s+C\s+00:00:10:00 00:00:15:00 00:00:00:00 00:00:05:00$/);
  for (const l of edlLines) {
    assert.equal(/[\r\u0000-\u001f\u007f]/.test(l), false, "zero control chars in EDL line");
  }

  /* ── D. Verify truncated .srt + bidirectional .time-map.json ── */
  const srt = byRole.srt.content;
  const timeMap = JSON.parse(byRole["time-map"].content);
  assert.equal(srt.includes("MUST_NOT_APPEAR"), false, "caption in cut-out span removed from .srt");
  assert.equal(srt.includes("<script>"), false, "HTML/script tag escaped in .srt");
  assert.match(srt, /&lt;script&gt;&amp;"'/);

  // Cue blocks in .srt must be numbered 1..4 (FORGED_SRT blank-line injection did NOT create a 5th cue!)
  const srtBlocks = srt.trim().split(/\n{2,}/);
  assert.equal(srtBlocks.length, 4, "4 truncated cues (cap_1, cap_cross part 1, cap_cross part 2, cap_overhang)");
  assert.equal(timeMap.captions.length, 4);

  // Verify exact cut-point splitting & source-time closure on cap_cross ([120f..180f] split at 150f = 600,600 ticks)
  const [c1, c2, c3, c4] = timeMap.captions;
  assert.equal(c1.sourceCaptionId, "cap_1");
  assert.equal(c1.truncated, false);
  assert.equal(c1.timelineStartTicks, 30 * 4004);
  assert.equal(c1.timelineEndTicks, 90 * 4004);
  assert.equal(c1.sourceInTicks, 330 * 4004);
  assert.equal(c1.sourceOutTicks, 390 * 4004);

  assert.equal(c2.sourceCaptionId, "cap_cross");
  assert.equal(c2.truncated, true);
  assert.equal(c2.timelineStartTicks, 120 * 4004);
  assert.equal(c2.timelineEndTicks, 150 * 4004);
  assert.equal(c2.sourceInTicks, 420 * 4004);
  assert.equal(c2.sourceOutTicks, 450 * 4004);

  assert.equal(c3.sourceCaptionId, "cap_cross");
  assert.equal(c3.truncated, true);
  assert.equal(c3.timelineStartTicks, 150 * 4004);
  assert.equal(c3.timelineEndTicks, 180 * 4004);
  assert.equal(c3.sourceInTicks, 900 * 4004);
  assert.equal(c3.sourceOutTicks, 930 * 4004);

  assert.equal(c4.sourceCaptionId, "cap_overhang");
  assert.equal(c4.truncated, true);
  assert.equal(c4.timelineStartTicks, 270 * 4004);
  assert.equal(c4.timelineEndTicks, 300 * 4004);
  assert.equal(c4.sourceInTicks, 1020 * 4004);
  assert.equal(c4.sourceOutTicks, 1050 * 4004);

  // Bidirectional lookup closure
  const fwd1 = NleExport.timelineToSource(timeMap, 120 * 4004);
  assert.equal(fwd1.mediaId, "m_main");
  assert.equal(fwd1.sourceTicks, 420 * 4004);
  const back1 = NleExport.sourceToTimeline(timeMap, "m_main", 420 * 4004);
  assert.equal(back1.length, 1);
  assert.equal(back1[0].timelineTicks, 120 * 4004);

  const fwd2 = NleExport.timelineToSource(timeMap, 150 * 4004);
  assert.equal(fwd2.sourceTicks, 900 * 4004, "cut boundary at 150f maps cleanly to Shot 2 sourceIn 900f");
  const back2 = NleExport.sourceToTimeline(timeMap, "m_main", 900 * 4004);
  assert.equal(back2[0].timelineTicks, 150 * 4004);

  // Emit diagnostic real sample snippet for QQ's review gate
  t.diagnostic("Sample EDL lines:\n" + edlLines.slice(0, 6).join("\n"));
  t.diagnostic("Sample SRT cues:\n" + srtBlocks.slice(1, 3).join("\n\n"));
});

test("3. Multi-frame-rate exactness & byte-for-byte determinism across 23.976, 24, 25, 29.97, 30, 59.94, 60 fps + SMPTE drop-frame", () => {
  const cases = [
    { fps: 24000 / 1001, tpf: 5005, frameDur: "1001/24000s" },
    { fps: 24, tpf: 5000, frameDur: "1/24s" },
    { fps: 25, tpf: 4800, frameDur: "1/25s" },
    { fps: 30000 / 1001, tpf: 4004, frameDur: "1001/30000s" },
    { fps: 30, tpf: 4000, frameDur: "1/30s" },
    { fps: 60000 / 1001, tpf: 2002, frameDur: "1001/60000s" },
    { fps: 60, tpf: 2000, frameDur: "1/60s" },
  ];

  for (const c of cases) {
    const doc = makeRichProject(c.fps);
    const run1 = NleExport.serializeInterchange(doc, { format: "all", filename: "det", timebase: activeTimebase() });
    const run2 = NleExport.serializeInterchange(doc, { format: "all", filename: "det", timebase: activeTimebase() });
    assert.equal(run1.fps.ticksPerFrame, c.tpf, `tpf for ${c.fps}`);
    assert.equal(run1.durationTicks, 300 * c.tpf, `exact 300-frame durationTicks at ${c.fps}`);

    for (let i = 0; i < run1.files.length; i++) {
      assert.equal(
        Buffer.compare(Buffer.from(run1.files[i].content, "utf8"), Buffer.from(run2.files[i].content, "utf8")),
        0,
        `byte-identical output on repeated run for ${run1.files[i].filename} @ ${c.fps}`
      );
    }
    const fcpxml = run1.files.find((f) => f.role === "fcpxml").content;
    assertWellFormedFcpxml(fcpxml);
    assert.ok(fcpxml.includes(`frameDuration="${c.frameDur}"`), `expected ${c.frameDur} in FCPXML`);
  }

  // Verify 1-hour SMPTE 12M drop-frame exactness at 29.97 (frame 1800 -> 00:01:00;02, frame 17982 -> 00:10:00;00)
  const dfDoc = {
    name: "DF Check",
    width: 1920,
    height: 1080,
    fps: 30000 / 1001,
    revision: 1,
    media: [{ id: "m1", name: "long.mp4", kind: "video", src: "/media/long.mp4", duration: 4000 }],
    clips: [
      { id: "c1", kind: "video", mediaId: "m1", track: "V1", startTicks: 0, inTicks: 1800 * 4004, durationTicks: 17982 * 4004, start: 0, duration: 600 },
    ],
  };
  const dfEdl = NleExport.toEDL(dfDoc, { dropFrame: true, timebase: activeTimebase() });
  assert.match(dfEdl, /FCM: DROP FRAME/);
  assert.match(dfEdl, /00:01:00;02 00:11:00;02 00:00:00;00 00:10:00;00/);
});

test("4. keepRanges compaction: truncates & shifts cross-cut captions onto the compacted post-edit timeline", () => {
  const doc = {
    name: "Compacted Cut",
    width: 1920,
    height: 1080,
    fps: 30,
    revision: 3,
    media: [{ id: "m1", name: "talk.mp4", kind: "video", src: "/media/talk.mp4", duration: 60 }],
    clips: [
      { id: "v1", kind: "video", mediaId: "m1", track: "V1", start: 0, in: 10, duration: 30 },
      { id: "cap_before", kind: "text", track: "V2", start: 1, duration: 2, props: { caption: true, text: "Dropped before" } },
      { id: "cap_straddle_in", kind: "text", track: "V2", start: 4, duration: 3, props: { caption: true, text: "Straddle start" } },
      { id: "cap_mid_gap", kind: "text", track: "V2", start: 12, duration: 2, props: { caption: true, text: "Dropped middle" } },
      { id: "cap_second", kind: "text", track: "V2", start: 19, duration: 4, props: { caption: true, text: "Straddle second" } },
    ],
  };
  // Keep [5..10s] (5s) and [20..25s] (5s) -> compacted output is [0..5s] + [5..10s] = 10s total
  const { srt, timeMap } = NleExport.toTruncatedSRT(doc, {
    keepRanges: [
      { from: 5, to: 10 },
      { from: 20, to: 25 },
    ],
    timebase: activeTimebase(),
  });
  assert.equal(srt.includes("Dropped before"), false);
  assert.equal(srt.includes("Dropped middle"), false);
  assert.equal(timeMap.durationTicks, 10 * 120000);
  assert.equal(timeMap.captions.length, 2);
  // cap_straddle_in [4..7s] intersected with [5..10s] -> output [0..2s], source [15..17s]
  assert.equal(timeMap.captions[0].timelineStartTicks, 0);
  assert.equal(timeMap.captions[0].timelineEndTicks, 2 * 120000);
  assert.equal(timeMap.captions[0].sourceInTicks, 15 * 120000);
  assert.equal(timeMap.captions[0].sourceOutTicks, 17 * 120000);
  assert.equal(timeMap.captions[0].truncated, true);
  // cap_second [19..23s] intersected with [20..25s] -> output [5..8s], source [30..33s]
  assert.equal(timeMap.captions[1].timelineStartTicks, 5 * 120000);
  assert.equal(timeMap.captions[1].timelineEndTicks, 8 * 120000);
  assert.equal(timeMap.captions[1].sourceInTicks, 30 * 120000);
  assert.equal(timeMap.captions[1].sourceOutTicks, 33 * 120000);
  assert.equal(timeMap.captions[1].truncated, true);
});

test("5. exports/ path boundary, fs.realpath junction/symlink escape refusal & 409 EXPORT_EXISTS no-silent-overwrite (unit + REST + MCP)", async (t) => {
  const workRoot = tmpDir(t, "montclip-402-sec-");
  const outsideDir = path.join(workRoot, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  const sentinelFile = path.join(outsideDir, "keep.txt");
  fs.writeFileSync(sentinelFile, "DO_NOT_TOUCH", "utf8");

  const dataDir = makeDataDir(t, makeRichProject(30));
  const exportsDir = path.join(dataDir, "exports");

  // 5a. Direct path gate negative matrix: .., slashes, drive letters, UNC, NUL, control chars, reserved device names
  const badNames = [
    "../evil.otio",
    "..\\evil.otio",
    "sub/evil.otio",
    "sub\\evil.otio",
    "C:\\evil.otio",
    "C:evil.otio",
    "/etc/evil.otio",
    "\\\\server\\share\\evil.otio",
    "//server/share/evil.otio",
    "evil\u0000.otio",
    "evil\r\n.otio",
    "CON.otio",
    "AUX",
    "trailing.",
    "trailing ",
    ".",
    "..",
    "",
  ];
  for (const bad of badNames) {
    const check = Paths.resolveSafeExportTarget(exportsDir, bad, { dataDir, overwrite: true });
    assert.equal(check.ok, false, `must reject filename: ${JSON.stringify(bad)}`);
    assert.ok(check.status === 400 || check.status === 403, `status for ${JSON.stringify(bad)}: ${check.status}`);
  }

  // 5b. Windows directory junction / POSIX symlink escape on exports/ itself -> MUST reject with 403 and zero outside writes!
  fs.rmSync(exportsDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, exportsDir, process.platform === "win32" ? "junction" : "dir");
  assert.throws(
    () =>
      Paths.writeSafeExportFiles(exportsDir, [{ role: "otio", filename: "escape.otio", content: "{}" }], {
        dataDir,
        overwrite: true,
      }),
    (err) => err && err.code === "EXPORT_PATH_OUTSIDE_ROOT" && err.status === 403
  );
  assert.deepEqual(fs.readdirSync(outsideDir), ["keep.txt"], "outside directory untouched after junction escape attempt");
  assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_TOUCH");

  // Restore real exports/ directory
  fs.rmSync(exportsDir, { recursive: true, force: true });
  fs.mkdirSync(exportsDir, { recursive: true });

  // Optional file-symlink inside exports/ pointing to sentinelFile (when OS privilege allows creating file symlinks)
  const innerLink = path.join(exportsDir, "keep.otio");
  let madeFileLink = false;
  try {
    fs.symlinkSync(sentinelFile, innerLink, "file");
    madeFileLink = true;
  } catch {
    madeFileLink = false;
  }
  if (madeFileLink) {
    assert.throws(
      () =>
        Paths.writeSafeExportFiles(exportsDir, [{ role: "otio", filename: "keep.otio", content: "OVERWRITTEN" }], {
          dataDir,
          overwrite: true,
        }),
      (err) => err && err.code === "EXPORT_PATH_OUTSIDE_ROOT" && err.status === 403
    );
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_TOUCH", "outside target untouched even with overwrite:true");
    fs.rmSync(innerLink, { force: true });
  }

  // 5c. Start real HTTP server & MCP server (injecting test-only #395 preload ONLY until scenes.js merges)
  let extraEnv = { MONTCLIP_NO_FS_WATCH: "1" };
  if (!(RealScenes && RealScenes.TICKS_PER_SECOND === 120000) && Seq.TICKS_PER_SECOND !== 120000) {
    const preloadFile = path.join(workRoot, "preload-395-stub.cjs");
    const seqUrl = pathToFileURL(path.resolve(__dirname, "..", "sequences.js")).href;
    fs.writeFileSync(
      preloadFile,
      `"use strict";
const seqPath = require("node:url").fileURLToPath(${JSON.stringify(seqUrl)});
const Seq = require(seqPath);
if (Seq.TICKS_PER_SECOND !== 120000) {
  Seq.TICKS_PER_SECOND = 120000;
  Seq.ticksPerFrame = function (fps) {
    if (typeof fps === "number") {
      if (!Number.isInteger(fps) || fps <= 0 || 120000 % fps !== 0) throw new Error("Unsupported fps " + fps);
      return 120000 / fps;
    }
    if (typeof fps === "string" && /^\\d+\\/\\d+$/.test(fps)) {
      const [num, den] = fps.split("/").map(Number);
      if ((120000 * den) % num !== 0) throw new Error("No integer tpf for " + fps);
      return (120000 * den) / num;
    }
    throw new Error("Unsupported fps " + fps);
  };
  Seq.toTicks = function (sec) {
    return Math.round(sec * 120000);
  };
}
`,
      "utf8"
    );
    const prevNodeOpts = process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : "";
    extraEnv.NODE_OPTIONS = `${prevNodeOpts}--require "${preloadFile.replace(/\\/g, "/")}"`;
  }

  const srv = await startServer(t, dataDir, extraEnv);
  const beforeDiskProject = fs.readFileSync(path.join(dataDir, "project.json"), "utf8");

  // REST traversal & UNC rejection
  for (const bad of ["../outside.otio", "C:\\outside.otio", "\\\\unc\\share\\evil.otio"]) {
    const r = await fetch(srv.base + "/api/export/interchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "otio", filename: bad }),
    });
    assert.equal(r.status, 403);
    const body = await r.json();
    assert.equal(body.code, "EXPORT_PATH_OUTSIDE_ROOT");
    assert.equal(body.error.includes(dataDir), false, "error never leaks host dataDir");
  }
  assert.deepEqual(fs.readdirSync(exportsDir), [], "0 leftover files in exports/ after rejected path escapes");

  // REST positive write (all 4 formats)
  const okRes = await fetch(srv.base + "/api/export/interchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "all", filename: "handoff_v1" }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.files.length, 5);
  for (const f of okBody.files) {
    assert.match(f.src, /^\/exports\/handoff_v1\./, "receipt exposes only /exports/... relative path");
    assert.equal(JSON.stringify(f).includes(dataDir), false, "receipt contains zero host path");
    assert.equal(fs.existsSync(path.join(exportsDir, f.filename)), true);
  }

  // REST 409 EXPORT_EXISTS refusal when repeated without overwrite:true (original bytes untouched!)
  const originalOtio = fs.readFileSync(path.join(exportsDir, "handoff_v1.otio"), "utf8");
  fs.writeFileSync(path.join(exportsDir, "handoff_v1.otio"), "SENTINEL_EXISTING_CONTENT", "utf8");
  const conflictRes = await fetch(srv.base + "/api/export/interchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "otio", filename: "handoff_v1" }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.code, "EXPORT_EXISTS");
  assert.equal(fs.readFileSync(path.join(exportsDir, "handoff_v1.otio"), "utf8"), "SENTINEL_EXISTING_CONTENT");

  // Multi-file atomic pre-check: if partial.time-map.json exists while partial.srt does NOT, neither is written!
  fs.writeFileSync(path.join(exportsDir, "partial.time-map.json"), "KEEP_MAP", "utf8");
  const partialRes = await fetch(srv.base + "/api/export/interchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "srt", filename: "partial" }),
  });
  assert.equal(partialRes.status, 409);
  assert.equal(fs.existsSync(path.join(exportsDir, "partial.srt")), false, "partial.srt not left behind on 409");
  assert.equal(fs.readFileSync(path.join(exportsDir, "partial.time-map.json"), "utf8"), "KEEP_MAP");

  // Explicit overwrite:true replaces regular file cleanly
  const owRes = await fetch(srv.base + "/api/export/interchange", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: "otio", filename: "handoff_v1", overwrite: true }),
  });
  assert.equal(owRes.status, 200);
  assert.equal(fs.readFileSync(path.join(exportsDir, "handoff_v1.otio"), "utf8"), originalOtio);

  // 5d. MCP stdio tool test: positive write, 409 refusal, traversal refusal, zero host path leakage
  const mcp = startMcp(t, dataDir, { ...extraEnv, MONTCLIP_PORT: String(await freePort()) });
  await mcp.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} });

  const mcpOk = await mcp.callTool("montclip_export_interchange", { format: "fcpxml", filename: "mcp_cut" });
  assert.equal(mcpOk.isError, false, mcpOk.text);
  const mcpReceipt = JSON.parse(mcpOk.text);
  assert.equal(mcpReceipt.ok, true);
  assert.equal(mcpReceipt.files[0].src, "/exports/mcp_cut.fcpxml");
  assert.equal(mcpOk.text.includes(dataDir), false, "MCP receipt never leaks host dataDir");
  assert.equal(mcpOk.text.includes(os.userInfo().username), false, "MCP receipt never leaks OS username");

  const mcpDup = await mcp.callTool("montclip_export_interchange", { format: "fcpxml", filename: "mcp_cut" });
  assert.equal(mcpDup.isError, true);
  assert.match(mcpDup.text, /EXPORT_EXISTS/);

  const mcpTrav = await mcp.callTool("montclip_export_interchange", { format: "otio", filename: "../evil.otio" });
  assert.equal(mcpTrav.isError, true);
  assert.match(mcpTrav.text, /EXPORT_PATH_OUTSIDE_ROOT/);
  assert.deepEqual(fs.readdirSync(outsideDir), ["keep.txt"]);
  assert.equal(
    fs.readFileSync(path.join(dataDir, "project.json"), "utf8"),
    beforeDiskProject,
    "project.json on disk is byte-for-byte unchanged after all REST and MCP interchange exports"
  );
});
