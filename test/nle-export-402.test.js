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

const Scenes = require("../scenes");
const NleExport = require("../nle-export");
const Paths = require("../server/paths");
const { tmpDir, makeDataDir, startServer, startMcp, freePort } = require("./helpers");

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

test("1. #395 single-source timebase contract (7479295594): directly consumes scenes.js TICKS_PER_SECOND/toTicks/ticksPerFrame and rejects invalid tick fields", () => {
  assert.equal(Scenes.TICKS_PER_SECOND, 120000);
  const tb = NleExport.resolveTimebase({});
  assert.equal(tb.ticksPerSecond, Scenes.TICKS_PER_SECOND);
  assert.equal(tb.ticksPerFrame("30000/1001"), Scenes.ticksPerFrame("30000/1001"));
  assert.equal(tb.ticksPerFrame("60000/1001"), Scenes.ticksPerFrame("60000/1001"));
  assert.equal(tb.toTicks(1001), Scenes.toTicks(1001));
  assert.throws(
    () => NleExport.serializeInterchange(makeRichProject(30), { format: "otio", timebase: null }),
    (err) => err && err.code === "TIMEBASE_UNAVAILABLE" && err.status === 503
  );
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
    const res = NleExport.serializeInterchange(doc, { format: "otio" });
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
          { format: "otio" }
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
  const res = NleExport.serializeInterchange(proj, { format: "all", filename: "rough_cut" });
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
    const run1 = NleExport.serializeInterchange(doc, { format: "all", filename: "det" });
    const run2 = NleExport.serializeInterchange(doc, { format: "all", filename: "det" });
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
  const dfEdl = NleExport.toEDL(dfDoc, { dropFrame: true });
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

  // 5c. Start real HTTP server & MCP server directly using merged scenes.js (zero preload/stub)
  const extraEnv = { MONTCLIP_NO_FS_WATCH: "1" };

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

test("6. EDL single-frame-length invariant & comment ellipsis cap (Rea review #451)", () => {
  function parseSmpteFrames(tc, nominal) {
    const m = /^(\d{2}):(\d{2}):(\d{2})[:;](\d{2})$/.exec(tc);
    assert.ok(m, "valid SMPTE timecode: " + tc);
    return ((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * nominal) + Number(m[4]);
  }
  function firstEventFrames(edl, nominal) {
    const line = edl.split("\n").find((l) => /^001\s+/.test(l));
    assert.ok(line, "event 001 present in EDL:\n" + edl);
    const tcs = line.match(/\d{2}:\d{2}:\d{2}[:;]\d{2}/g);
    assert.equal(tcs && tcs.length, 4);
    const [sIn, sOut, rIn, rOut] = tcs.map((tc) => parseSmpteFrames(tc, nominal));
    return { tcs, srcFrames: sOut - sIn, recFrames: rOut - rIn };
  }

  // (1) 29.97 fps clip starting at 0.5 frame (2002 ticks), duration 1 frame (4004 ticks)
  const docHalf = {
    name: "HalfFrame",
    fps: "30000/1001",
    media: [{ id: "m1", name: "cam.mp4", src: "/media/cam.mp4", duration: 60 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "half", start: 2002 / 120000, in: 0, duration: 4004 / 120000 }],
  };
  const evHalf = firstEventFrames(NleExport.toEDL(docHalf), 30);
  assert.equal(evHalf.srcFrames, evHalf.recFrames);
  assert.equal(evHalf.srcFrames, 1);

  // (2) 59.94 fps non-boundary cut: start 7.3 s, duration 3.1 s -> srcFrames === recFrames === 186
  const doc5994 = {
    name: "NonBoundary5994",
    fps: "60000/1001",
    media: [{ id: "m1", name: "cam60.mp4", src: "/media/cam60.mp4", duration: 60 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "nb", start: 7.3, in: 0, duration: 3.1 }],
  };
  const ev5994 = firstEventFrames(NleExport.toEDL(doc5994), 60);
  assert.equal(ev5994.srcFrames, 186);
  assert.equal(ev5994.recFrames, 186);

  // (3) 29.97 fps 0.1-frame sub-frame clip: clamped to minimum 1 frame (never zero-length)
  const docSub = {
    name: "SubFrame01",
    fps: "30000/1001",
    media: [{ id: "m1", name: "cam.mp4", src: "/media/cam.mp4", duration: 60 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "tiny_" + "X".repeat(240), start: 0, in: 0, duration: 400 / 120000 }],
  };
  const edlSub = NleExport.toEDL(docSub);
  const evSub = firstEventFrames(edlSub, 30);
  assert.equal(evSub.srcFrames, 1);
  assert.equal(evSub.recFrames, 1);
  assert.deepEqual(evSub.tcs, ["00:00:00:00", "00:00:00:01", "00:00:00:00", "00:00:00:01"]);

  // (4) Overlong (>200 chars) * FROM CLIP NAME is capped at 200 chars with "..."
  const fromLine = edlSub.split("\n").find((l) => l.startsWith("* FROM CLIP NAME: "));
  assert.ok(fromLine);
  const clipCommentVal = fromLine.slice("* FROM CLIP NAME: ".length);
  assert.equal(clipCommentVal.length, 200);
  assert.equal(clipCommentVal.endsWith("..."), true);
});

test("7. Batch overwrite rollback & temp-write failure cleanup fault injection (QQ review #451)", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-nle402-tx-"));
  const exportsDir = path.join(dataDir, "exports");
  fs.mkdirSync(exportsDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });

  const doc = {
    name: "TxBatch",
    fps: 24,
    media: [{ id: "m1", name: "clip.mp4", src: "/media/clip.mp4", duration: 30 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "Shot1", start: 0, in: 1, duration: 4 }],
    captions: { tracks: [{ id: "cap1", cues: [{ start: 0.5, end: 2.0, text: "Hello" }] }] },
  };
  const batch = NleExport.serializeInterchange(doc, { format: "all", filename: "tx_cut" });
  assert.equal(batch.files.length, 5);

  // 7a. All 5 old outputs exist: fail 2nd commit rename (tmp -> target) AFTER 1st target was replaced
  const oldSnapshot = new Map();
  for (const f of batch.files) {
    const oldBuf = Buffer.from(`OLD_BYTES::${f.filename}::\x00\xff\n`, "utf8");
    oldSnapshot.set(f.filename, oldBuf);
    fs.writeFileSync(path.join(exportsDir, f.filename), oldBuf);
  }

  const origLink = fs.linkSync;
  const origRename = fs.renameSync;
  let commitLinks = 0;
  let sawFirstReplacedOnDisk = false;
  fs.linkSync = function patchedLink(src, dest) {
    if (String(src).endsWith(".tmp")) {
      commitLinks++;
      if (commitLinks === 2) {
        const firstOnDisk = fs.readFileSync(path.join(exportsDir, batch.files[0].filename), "utf8");
        sawFirstReplacedOnDisk = firstOnDisk === batch.files[0].content;
        const err = new Error("EBUSY: target locked during 2nd commit");
        err.code = "EBUSY";
        throw err;
      }
    }
    return origLink.call(this, src, dest);
  };
  let err7a = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err7a = e;
  } finally {
    fs.linkSync = origLink;
  }
  assert.equal(sawFirstReplacedOnDisk, true, "1st target really had been published before 2nd commit failed");
  assert.ok(err7a && err7a.code === "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err7a.status, 500);
  assert.equal(err7a.originalCode, "EBUSY");
  assert.equal(err7a.recovery.status, "incomplete");
  assert.equal(err7a.recovery.preservedTargets.length, 1);
  assert.equal(err7a.recovery.preservedTargets[0].target, "exports/" + batch.files[0].filename);
  assert.equal(err7a.recovery.preservedTargets[0].reasonCode, "PUBLISHED_TARGET_PRESERVED");
  assert.equal(err7a.recovery.retainedBackups.length, 1);
  const kept7a = err7a.recovery.retainedBackups[0];
  assert.equal(kept7a.filename, batch.files[0].filename);
  assert.equal(kept7a.reasonCode, "EEXIST");
  assert.equal(fs.readFileSync(path.join(exportsDir, batch.files[0].filename), "utf8"), batch.files[0].content);
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(exportsDir, kept7a.backupFilename)), oldSnapshot.get(batch.files[0].filename)),
    0,
    "1st file displaced original bytes preserved byte-for-byte in reported .bak-*"
  );
  for (const idx of [1, 2, 3, 4]) {
    const name = batch.files[idx].filename;
    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(exportsDir, name)), oldSnapshot.get(name)),
      0,
      `unpublished ${name} restored byte-for-byte after 2nd commit failure`
    );
  }
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [...batch.files.map((f) => f.filename), kept7a.backupFilename].sort(),
    "zero .tmp residue and exact 5 targets + 1 reported backup after non-destructive rollback"
  );

  // 7b. Mixed pre-existing + brand-new files with overwrite:true: fail 3rd commit -> published 0..1 preserved (not unlinked),
  // old 0 retained in .bak-*, unpublished old 2 restored byte-for-byte, unpublished new 3..4 absent, zero .tmp
  for (const f of fs.readdirSync(exportsDir)) fs.rmSync(path.join(exportsDir, f), { force: true });
  const preExisting = new Map([
    [batch.files[0].filename, Buffer.from("KEEP_OLD_0", "utf8")],
    [batch.files[2].filename, Buffer.from("KEEP_OLD_2", "utf8")],
  ]);
  for (const [name, buf] of preExisting.entries()) {
    fs.writeFileSync(path.join(exportsDir, name), buf);
  }
  let mixedCommits = 0;
  fs.linkSync = function patchedMixedLink(src, dest) {
    if (String(src).endsWith(".tmp")) {
      mixedCommits++;
      if (mixedCommits === 3) {
        const err = new Error("EACCES: 3rd commit denied");
        err.code = "EACCES";
        throw err;
      }
    }
    return origLink.call(this, src, dest);
  };
  let err7b = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err7b = e;
  } finally {
    fs.linkSync = origLink;
  }
  assert.ok(err7b && err7b.code === "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err7b.status, 500);
  assert.equal(err7b.originalCode, "EACCES");
  assert.deepEqual(
    err7b.recovery.preservedTargets.map((p) => p.target),
    ["exports/" + batch.files[0].filename, "exports/" + batch.files[1].filename]
  );
  assert.equal(err7b.recovery.retainedBackups.length, 1);
  const kept7b = err7b.recovery.retainedBackups[0];
  assert.equal(kept7b.filename, batch.files[0].filename);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, kept7b.backupFilename)), preExisting.get(batch.files[0].filename)), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[2].filename)), preExisting.get(batch.files[2].filename)), 0);
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [batch.files[0].filename, batch.files[1].filename, batch.files[2].filename, kept7b.backupFilename].sort(),
    "published targets 0..1 + restored target 2 + reported backup 0; zero .tmp and unpublished 3..4 absent"
  );

  // Reset exportsDir to preExisting [0, 2] for pre-publish Stage 2 & Stage 1 fault tests (7c, 7d)
  for (const f of fs.readdirSync(exportsDir)) fs.rmSync(path.join(exportsDir, f), { force: true });
  for (const [name, buf] of preExisting.entries()) {
    fs.writeFileSync(path.join(exportsDir, name), buf);
  }

  // 7c. Backup-stage failure (2nd existing file locked when moving target -> .bak-* BEFORE any target is published):
  // 1st file restored byte-for-byte with status === "rolled_back"
  let backupMoves = 0;
  fs.renameSync = function patchedBackupRename(src, dest) {
    if (String(dest).includes(".bak-")) {
      backupMoves++;
      if (backupMoves === 2) {
        const err = new Error("EPERM: 2nd existing file open in external app");
        err.code = "EPERM";
        throw err;
      }
    }
    return origRename.call(this, src, dest);
  };
  try {
    assert.throws(
      () => Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true }),
      (err) => err && err.code === "EPERM" && err.recovery && err.recovery.status === "rolled_back"
    );
  } finally {
    fs.renameSync = origRename;
  }
  assert.deepEqual(fs.readdirSync(exportsDir).sort(), [...preExisting.keys()].sort());
  for (const [name, expectedBuf] of preExisting.entries()) {
    assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, name)), expectedBuf), 0);
  }

  // 7d. Temp-file write failure (ENOSPC after partial bytes written to 2nd .tmp): zero .tmp residue & old files untouched
  const origWriteFileSync = fs.writeFileSync;
  let tmpWrites = 0;
  let partialTmpPath = null;
  fs.writeFileSync = function patchedWriteFileSync(file, data, options) {
    if (typeof file === "string" && file.endsWith(".tmp")) {
      tmpWrites++;
      if (tmpWrites === 2) {
        partialTmpPath = file;
        origWriteFileSync.call(this, file, Buffer.from("PARTIAL_TMP_BEFORE_ENOSPC", "utf8"), options);
        const err = new Error("ENOSPC: no space left on device");
        err.code = "ENOSPC";
        throw err;
      }
    }
    return origWriteFileSync.call(this, file, data, options);
  };
  try {
    assert.throws(
      () => Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true }),
      (err) => err && err.code === "ENOSPC" && err.recovery && err.recovery.status === "rolled_back"
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }
  assert.ok(partialTmpPath, "2nd .tmp write fault executed");
  assert.equal(fs.existsSync(partialTmpPath), false, "partially-written .tmp removed in finally");
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [...preExisting.keys()].sort(),
    "zero .tmp / .bak residue and zero half-batch files after ENOSPC temp write failure"
  );
  for (const [name, expectedBuf] of preExisting.entries()) {
    assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, name)), expectedBuf), 0);
  }

  // 7e. Subsequent clean overwrite:true succeeds and leaves only the 5 target files
  const okReceipts = Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  assert.equal(okReceipts.length, 5);
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    batch.files.map((f) => f.filename).sort(),
    "clean commit removes all .tmp and .bak files"
  );
  for (const f of batch.files) {
    assert.equal(fs.readFileSync(path.join(exportsDir, f.filename), "utf8"), f.content);
  }
});

test("8. Concurrent target creation, non-destructive public-path preservation & non-swallowed restore failure recovery (QQ review #451 rounds 2-4)", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-nle402-conc-"));
  const exportsDir = path.join(dataDir, "exports");
  fs.mkdirSync(exportsDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });

  const X = require("../server/external-ffmpeg");
  const { toolError } = require("../server/tool-error");
  const Idempotency = require("../server/idempotency");

  const doc = {
    name: "ConcBatch",
    fps: 24,
    media: [{ id: "m1", name: "clip.mp4", src: "/media/clip.mp4", duration: 30 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "Shot1", start: 0, in: 1, duration: 4 }],
    captions: { tracks: [{ id: "cap1", cues: [{ start: 0.5, end: 2.0, text: "Hello" }] }] },
  };
  const batch = NleExport.serializeInterchange(doc, { format: "all", filename: "conc_cut" });
  assert.equal(batch.files.length, 5);

  const origLink = fs.linkSync;
  const origCopy = fs.copyFileSync;

  // 8a. Concurrent writer creates 2nd target AFTER backup moved old files aside and 1st target published:
  // rollback MUST NOT clobber concurrent 2nd target OR unlink published 1st target; retains old backups for 0 and 1,
  // restores unpublished 2..4, and reports locatable relative paths.
  const old5 = new Map();
  for (const f of batch.files) {
    const b = Buffer.from(`ORIG_V1::${f.filename}`, "utf8");
    old5.set(f.filename, b);
    fs.writeFileSync(path.join(exportsDir, f.filename), b);
  }
  const concurrentFcpxml = Buffer.from("CONCURRENT_WRITER_NEW_FCPXML", "utf8");
  let tmpCommits8a = 0;
  fs.linkSync = function patchedLink8a(src, dest) {
    if (String(src).endsWith(".tmp")) {
      tmpCommits8a++;
      if (tmpCommits8a === 1) {
        const res = origLink.call(this, src, dest);
        // Right after 1st item commits, another legitimate writer creates the 2nd target path!
        fs.writeFileSync(path.join(exportsDir, batch.files[1].filename), concurrentFcpxml);
        return res;
      }
    }
    return origLink.call(this, src, dest);
  };
  let err8a = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err8a = e;
  } finally {
    fs.linkSync = origLink;
  }
  assert.ok(err8a, "concurrent target conflict threw");
  assert.equal(err8a.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err8a.status, 409);
  assert.equal(err8a.originalCode, "EXPORT_EXISTS");
  assert.equal(err8a.recovery.status, "incomplete");
  assert.equal(err8a.recovery.preservedTargets.length, 1);
  assert.equal(err8a.recovery.preservedTargets[0].target, "exports/" + batch.files[0].filename);
  assert.equal(err8a.recovery.preservedTargets[0].reasonCode, "PUBLISHED_TARGET_PRESERVED");
  assert.equal(err8a.recovery.retainedBackups.length, 2);
  const kept8aItem1 = err8a.recovery.retainedBackups.find((b) => b.filename === batch.files[1].filename);
  const kept8aItem0 = err8a.recovery.retainedBackups.find((b) => b.filename === batch.files[0].filename);
  assert.ok(kept8aItem1 && kept8aItem0);
  assert.equal(kept8aItem1.target, "exports/" + batch.files[1].filename);
  assert.equal(kept8aItem1.backup, "exports/" + kept8aItem1.backupFilename);
  assert.equal(kept8aItem1.reasonCode, "EEXIST");
  assert.equal(kept8aItem0.backup, "exports/" + kept8aItem0.backupFilename);
  assert.equal(kept8aItem0.reasonCode, "EEXIST");
  assert.equal(err8a.message.includes(kept8aItem1.backup), true, "error message names relative backup path");
  assert.equal(err8a.message.includes("exports/" + batch.files[0].filename), true, "error message names preserved target");
  assert.equal(err8a.message.includes(dataDir), false, "zero host path leak in error message");

  // Verify REST & MCP sanitizers preserve the locatable relative backup path without masking or leaking host paths
  const restMasked = X.maskUserPath(err8a.message);
  assert.equal(restMasked.includes(kept8aItem1.backup), true);
  assert.equal(restMasked.includes(dataDir), false);
  const mcpSanitized = Idempotency.sanitizeReceipt(
    toolError({ ok: false, code: err8a.code, message: err8a.message, recovery: err8a.recovery }, { dataDir }),
    { dataDir }
  );
  assert.equal(
    mcpSanitized.recovery.retainedBackups.find((b) => b.filename === batch.files[1].filename).backup,
    kept8aItem1.backup
  );
  assert.equal(JSON.stringify(mcpSanitized).includes(dataDir), false);

  // Concurrent writer's file is byte-for-byte untouched; published 1st target is preserved; both displaced backups preserved; 2..4 restored
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), concurrentFcpxml),
    0,
    "concurrent writer file was NOT overwritten during rollback"
  );
  assert.equal(fs.readFileSync(path.join(exportsDir, batch.files[0].filename), "utf8"), batch.files[0].content);
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8aItem1.backupFilename)), old5.get(batch.files[1].filename)),
    0,
    "retained backup holds exact original bytes of 2nd file"
  );
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8aItem0.backupFilename)), old5.get(batch.files[0].filename)),
    0,
    "retained backup holds exact original bytes of 1st file"
  );
  for (const idx of [2, 3, 4]) {
    const name = batch.files[idx].filename;
    assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, name)), old5.get(name)), 0, `${name} restored`);
  }
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [...batch.files.map((f) => f.filename), kept8aItem0.backupFilename, kept8aItem1.backupFilename].sort(),
    "only the 5 targets + 2 reported backups exist; zero .tmp or unreported .bak"
  );

  // 8b. Published-target non-destructive preservation: if a concurrent writer replaces item 0 AND modifies fresh item 1 in-place
  // before item 2 fails, rollback never unlinks public targets, leaving both concurrent files intact and retaining item 0's backup.
  for (const f of fs.readdirSync(exportsDir)) fs.rmSync(path.join(exportsDir, f), { force: true });
  const oldOtio8b = Buffer.from("OLD_OTIO_8B", "utf8");
  const oldEdl8b = Buffer.from("OLD_EDL_8B", "utf8");
  fs.writeFileSync(path.join(exportsDir, batch.files[0].filename), oldOtio8b);
  fs.writeFileSync(path.join(exportsDir, batch.files[2].filename), oldEdl8b);
  const concReplacedOtio = Buffer.from("CONCURRENT_REPLACED_OTIO_8B", "utf8");
  const concEditedFcpxml = Buffer.from("CONCURRENT_INPLACE_EDIT_FCPXML_8B", "utf8");

  let tmpCommits8b = 0;
  fs.linkSync = function patchedLink8b(src, dest) {
    if (String(src).endsWith(".tmp")) {
      tmpCommits8b++;
      if (tmpCommits8b === 3) {
        // Replace item 0 with a new inode, modify item 1 in place, then fail item 2 commit
        const p0 = path.join(exportsDir, batch.files[0].filename);
        const p1 = path.join(exportsDir, batch.files[1].filename);
        fs.rmSync(p0, { force: true });
        fs.writeFileSync(p0, concReplacedOtio);
        fs.writeFileSync(p1, concEditedFcpxml);
        const err = new Error("EBUSY: 3rd commit failed");
        err.code = "EBUSY";
        throw err;
      }
    }
    return origLink.call(this, src, dest);
  };
  let err8b = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err8b = e;
  } finally {
    fs.linkSync = origLink;
  }
  assert.ok(err8b);
  assert.equal(err8b.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err8b.status, 500);
  assert.equal(err8b.originalCode, "EBUSY");
  assert.deepEqual(
    err8b.recovery.preservedTargets.map((x) => x.target).sort(),
    ["exports/" + batch.files[0].filename, "exports/" + batch.files[1].filename].sort()
  );
  assert.equal(err8b.recovery.retainedBackups.length, 1);
  const kept8b = err8b.recovery.retainedBackups[0];
  assert.equal(kept8b.filename, batch.files[0].filename);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[0].filename)), concReplacedOtio), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), concEditedFcpxml), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[2].filename)), oldEdl8b), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8b.backupFilename)), oldOtio8b), 0);
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [batch.files[0].filename, batch.files[1].filename, batch.files[2].filename, kept8b.backupFilename].sort()
  );

  // 8c. Restore failure itself (EIO when restoring unpublished item 1's backup) is NEVER swallowed:
  // escalates status to 500, retains item 1's backup with reasonCode EIO + item 0's backup with EEXIST, and restores 2..4
  for (const f of fs.readdirSync(exportsDir)) fs.rmSync(path.join(exportsDir, f), { force: true });
  for (const [name, buf] of old5.entries()) fs.writeFileSync(path.join(exportsDir, name), buf);
  let tmpCommits8c = 0;
  fs.linkSync = function patchedLink8c(src, dest) {
    if (String(src).endsWith(".tmp")) {
      tmpCommits8c++;
      if (tmpCommits8c === 2) {
        const err = new Error("EBUSY: 2nd commit failed");
        err.code = "EBUSY";
        throw err;
      }
    }
    if (String(src).includes(".bak-") && String(dest).endsWith(batch.files[1].filename)) {
      const err = new Error("EIO: simulated I/O error during backup restore");
      err.code = "EIO";
      throw err;
    }
    return origLink.call(this, src, dest);
  };
  let err8c = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err8c = e;
  } finally {
    fs.linkSync = origLink;
  }
  assert.ok(err8c, "restore failure must not be swallowed");
  assert.equal(err8c.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err8c.status, 500);
  assert.equal(err8c.originalCode, "EBUSY");
  assert.equal(err8c.recovery.retainedBackups.length, 2);
  const kept8cEio = err8c.recovery.retainedBackups.find((b) => b.filename === batch.files[1].filename);
  const kept8cItem0 = err8c.recovery.retainedBackups.find((b) => b.filename === batch.files[0].filename);
  assert.ok(kept8cEio && kept8cItem0);
  assert.equal(kept8cEio.reasonCode, "EIO");
  assert.equal(kept8cEio.backup, "exports/" + kept8cEio.backupFilename);
  assert.equal(kept8cItem0.reasonCode, "EEXIST");
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8cEio.backupFilename)), old5.get(batch.files[1].filename)), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8cItem0.backupFilename)), old5.get(batch.files[0].filename)), 0);
  for (const idx of [2, 3, 4]) {
    const name = batch.files[idx].filename;
    assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, name)), old5.get(name)), 0);
  }
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [
      batch.files[0].filename,
      kept8cItem0.backupFilename,
      kept8cEio.backupFilename,
      ...batch.files.slice(2).map((f) => f.filename),
    ].sort()
  );

  // 8d. Non-hardlink filesystem fallback (ENOTSUP -> COPYFILE_EXCL): still refuses to clobber concurrent writer
  for (const f of fs.readdirSync(exportsDir)) fs.rmSync(path.join(exportsDir, f), { force: true });
  for (const [name, buf] of old5.entries()) fs.writeFileSync(path.join(exportsDir, name), buf);
  let copyCommits8d = 0;
  fs.linkSync = function noHardlinks() {
    const err = new Error("ENOTSUP: hardlinks unsupported");
    err.code = "ENOTSUP";
    throw err;
  };
  fs.copyFileSync = function patchedCopy8d(src, dest, mode) {
    assert.equal(mode, fs.constants.COPYFILE_EXCL, "fallback always enforces COPYFILE_EXCL");
    if (String(src).endsWith(".tmp")) {
      copyCommits8d++;
      if (copyCommits8d === 2) {
        fs.writeFileSync(path.join(exportsDir, batch.files[1].filename), concurrentFcpxml);
      }
    }
    return origCopy.call(this, src, dest, mode);
  };
  let err8d = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: true });
  } catch (e) {
    err8d = e;
  } finally {
    fs.linkSync = origLink;
    fs.copyFileSync = origCopy;
  }
  assert.ok(err8d);
  assert.equal(err8d.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err8d.status, 409);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), concurrentFcpxml), 0);
  const kept8dItem1 = err8d.recovery.retainedBackups.find((b) => b.filename === batch.files[1].filename);
  assert.ok(kept8dItem1);
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(exportsDir, kept8dItem1.backupFilename)), old5.get(batch.files[1].filename)),
    0
  );
});

test("9. Non-overwrite partial staging, zero-inode preservation & zero public-path unlink syscall proof (QQ review #451 rounds 3-4)", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-nle402-own-"));
  const exportsDir = path.join(dataDir, "exports");
  fs.mkdirSync(exportsDir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });

  const doc = {
    name: "OwnBatch",
    fps: 24,
    media: [{ id: "m1", name: "clip.mp4", src: "/media/clip.mp4", duration: 30 }],
    tracks: [{ id: "V1", kind: "video" }],
    clips: [{ id: "c1", track: "V1", kind: "video", mediaId: "m1", name: "Shot1", start: 0, in: 1, duration: 4 }],
    captions: { tracks: [{ id: "cap1", cues: [{ start: 0.5, end: 2.0, text: "Hello" }] }] },
  };
  const batch = NleExport.serializeInterchange(doc, { format: "all", filename: "own_cut" });
  assert.equal(batch.files.length, 5);
  const publicNames = new Set(batch.files.map((f) => f.filename));

  const origWriteFileSync = fs.writeFileSync;
  const origLstatSync = fs.lstatSync;
  const origLinkSync = fs.linkSync;
  const origUnlinkSync = fs.unlinkSync;
  const origRmSync = fs.rmSync;

  // 9a. overwrite:false partial write failure mid-staging while another writer creates the target path:
  // writes happen strictly in private .tmp files before publish, so concurrent writer's target is NEVER unlinked!
  const otherOtio = Buffer.from("OTHER_WRITER_OTIO_9A", "utf8");
  const otherFcpxml = Buffer.from("OTHER_WRITER_FCPXML_9A", "utf8");
  let tmpWrites9a = 0;
  fs.writeFileSync = function patchedWrite9a(file, data, options) {
    if (typeof file === "string" && file.endsWith(".tmp")) {
      tmpWrites9a++;
      if (tmpWrites9a === 2) {
        // Another writer concurrently lands files at target paths 0 and 1 right before 2nd .tmp hits ENOSPC
        origWriteFileSync.call(this, path.join(exportsDir, batch.files[0].filename), otherOtio);
        origWriteFileSync.call(this, path.join(exportsDir, batch.files[1].filename), otherFcpxml);
        origWriteFileSync.call(this, file, Buffer.from("PARTIAL_TMP_9A", "utf8"), options);
        const err = new Error("ENOSPC: disk full while staging 2nd .tmp");
        err.code = "ENOSPC";
        throw err;
      }
    }
    return origWriteFileSync.call(this, file, data, options);
  };
  try {
    assert.throws(
      () => Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: false }),
      (err) => err && err.code === "ENOSPC"
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
  }
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[0].filename)), otherOtio), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), otherFcpxml), 0);
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [batch.files[0].filename, batch.files[1].filename].sort(),
    "both concurrent writer files preserved and zero .tmp left behind"
  );

  // 9b. Unreliable / zero inode (ino === 0n) + concurrent target replacement on overwrite:false:
  // published public paths are never unlinked, preserving concurrent writer's file and returning EXPORT_ROLLBACK_INCOMPLETE!
  for (const f of fs.readdirSync(exportsDir)) origRmSync(path.join(exportsDir, f), { force: true });
  const otherNoIno0 = Buffer.from("OTHER_WRITER_ZERO_INO_0", "utf8");
  const otherNoIno1 = Buffer.from("OTHER_WRITER_ZERO_INO_1", "utf8");
  fs.lstatSync = function zeroInoLstat(p, opts) {
    const st = origLstatSync.call(this, p, opts);
    if (st && opts && opts.bigint) {
      return Object.create(Object.getPrototypeOf(st), {
        ...Object.getOwnPropertyDescriptors(st),
        ino: { value: 0n, enumerable: true },
      });
    }
    return st;
  };
  let pubLinks9b = 0;
  fs.linkSync = function patchedLink9b(src, dest) {
    if (String(src).endsWith(".tmp")) {
      pubLinks9b++;
      if (pubLinks9b === 1) {
        const r = origLinkSync.call(this, src, dest);
        // Concurrent writer replaces target 0 and creates target 1!
        origRmSync(path.join(exportsDir, batch.files[0].filename), { force: true });
        fs.writeFileSync(path.join(exportsDir, batch.files[0].filename), otherNoIno0);
        fs.writeFileSync(path.join(exportsDir, batch.files[1].filename), otherNoIno1);
        return r;
      }
    }
    return origLinkSync.call(this, src, dest);
  };
  let err9b = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: false });
  } catch (e) {
    err9b = e;
  } finally {
    fs.linkSync = origLinkSync;
    fs.lstatSync = origLstatSync;
  }
  assert.ok(err9b);
  assert.equal(err9b.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err9b.status, 409);
  assert.equal(err9b.originalCode, "EXPORT_EXISTS");
  assert.equal(err9b.recovery.status, "incomplete");
  assert.equal(err9b.recovery.preservedTargets.length, 1);
  assert.equal(err9b.recovery.preservedTargets[0].target, "exports/" + batch.files[0].filename);
  assert.equal(err9b.recovery.preservedTargets[0].reasonCode, "PUBLISHED_TARGET_PRESERVED");
  assert.equal(err9b.message.includes("exports/" + batch.files[0].filename), true);
  assert.equal(err9b.message.includes(dataDir), false);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[0].filename)), otherNoIno0), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), otherNoIno1), 0);
  assert.deepEqual(
    fs.readdirSync(exportsDir).sort(),
    [batch.files[0].filename, batch.files[1].filename].sort(),
    "concurrent writer files preserved under zero-inode rollback and zero .tmp left"
  );

  // 9c. overwrite:false WITH reliable inode, target 0 replaced by concurrent writer before target 1 conflicts:
  // preserves concurrent writer's file and returns EXPORT_ROLLBACK_INCOMPLETE even without .bak files!
  for (const f of fs.readdirSync(exportsDir)) origRmSync(path.join(exportsDir, f), { force: true });
  const otherWithIno0 = Buffer.from("OTHER_WRITER_REAL_INO_0", "utf8");
  const otherWithIno1 = Buffer.from("OTHER_WRITER_REAL_INO_1", "utf8");
  let pubLinks9c = 0;
  fs.linkSync = function patchedLink9c(src, dest) {
    if (String(src).endsWith(".tmp")) {
      pubLinks9c++;
      if (pubLinks9c === 1) {
        const r = origLinkSync.call(this, src, dest);
        origRmSync(path.join(exportsDir, batch.files[0].filename), { force: true });
        fs.writeFileSync(path.join(exportsDir, batch.files[0].filename), otherWithIno0);
        fs.writeFileSync(path.join(exportsDir, batch.files[1].filename), otherWithIno1);
        return r;
      }
    }
    return origLinkSync.call(this, src, dest);
  };
  let err9c = null;
  try {
    Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: false });
  } catch (e) {
    err9c = e;
  } finally {
    fs.linkSync = origLinkSync;
  }
  assert.ok(err9c);
  assert.equal(err9c.code, "EXPORT_ROLLBACK_INCOMPLETE");
  assert.equal(err9c.status, 409);
  assert.equal(err9c.recovery.preservedTargets.length, 1);
  assert.equal(err9c.recovery.preservedTargets[0].target, "exports/" + batch.files[0].filename);
  assert.equal(err9c.recovery.preservedTargets[0].reasonCode, "PUBLISHED_TARGET_PRESERVED");
  assert.equal(err9c.message.includes("exports/" + batch.files[0].filename), true);
  assert.equal(err9c.message.includes(dataDir), false);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[0].filename)), otherWithIno0), 0);
  assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[1].filename)), otherWithIno1), 0);

  // 9d. Syscall-level TOCTOU proof (QQ review #451 round 4):
  // Spy on fs.unlinkSync and fs.rmSync across BOTH overwrite:false and overwrite:true mid-publish failures,
  // while injecting a late same-name replacement onto target 0 inside rollback (post-lstat window).
  // Assert zero unlink/rm syscalls EVER target any public export filename; only private .nle-*.tmp or *.bak-* paths are removed.
  for (const overwriteMode of [false, true]) {
    for (const f of fs.readdirSync(exportsDir)) origRmSync(path.join(exportsDir, f), { force: true });
    const old0 = Buffer.from(`PRIOR_9D_0::${overwriteMode}`, "utf8");
    const old2 = Buffer.from(`PRIOR_9D_2::${overwriteMode}`, "utf8");
    if (overwriteMode) {
      fs.writeFileSync(path.join(exportsDir, batch.files[0].filename), old0);
      fs.writeFileSync(path.join(exportsDir, batch.files[2].filename), old2);
    }
    const lateNewcomer0 = Buffer.from(`LATE_SWAP_AFTER_LSTAT_0::${overwriteMode}`, "utf8");
    const deletedTargets = [];
    let stage3Failed = false;
    let swappedAfterFail = false;
    let pubLinks9d = 0;

    fs.unlinkSync = function spyUnlink(p) {
      deletedTargets.push({ op: "unlinkSync", base: path.basename(String(p)) });
      return origUnlinkSync.call(this, p);
    };
    fs.rmSync = function spyRm(p, opts) {
      deletedTargets.push({ op: "rmSync", base: path.basename(String(p)) });
      return origRmSync.call(this, p, opts);
    };
    fs.linkSync = function patchedLink9d(src, dest) {
      if (String(src).endsWith(".tmp")) {
        pubLinks9d++;
        if (pubLinks9d === 2) {
          stage3Failed = true;
          const err = new Error("EBUSY: 2nd publish failed");
          err.code = "EBUSY";
          throw err;
        }
      }
      return origLinkSync.call(this, src, dest);
    };
    fs.lstatSync = function lateSwapLstat(p, opts) {
      const st = origLstatSync.call(this, p, opts);
      // If rollback calls lstat on ANY path, simulate another process swapping target 0 right after lstat returns!
      if (stage3Failed && !swappedAfterFail) {
        swappedAfterFail = true;
        const p0 = path.join(exportsDir, batch.files[0].filename);
        origUnlinkSync(p0);
        origWriteFileSync(p0, lateNewcomer0);
      }
      return st;
    };

    let err9d = null;
    try {
      Paths.writeSafeExportFiles(exportsDir, batch.files, { dataDir, overwrite: overwriteMode });
    } catch (e) {
      err9d = e;
      if (!swappedAfterFail) {
        // When overwrite:false has no backups, rollback never even calls lstat on target 0; swap right after catch to verify file intact
        const p0 = path.join(exportsDir, batch.files[0].filename);
        origUnlinkSync(p0);
        origWriteFileSync(p0, lateNewcomer0);
      }
    } finally {
      fs.unlinkSync = origUnlinkSync;
      fs.rmSync = origRmSync;
      fs.linkSync = origLinkSync;
      fs.lstatSync = origLstatSync;
    }

    assert.ok(err9d && err9d.code === "EXPORT_ROLLBACK_INCOMPLETE");
    assert.equal(err9d.status, 500);
    assert.equal(err9d.originalCode, "EBUSY");
    assert.equal(err9d.recovery.preservedTargets.length, 1);
    assert.equal(err9d.recovery.preservedTargets[0].target, "exports/" + batch.files[0].filename);

    // Crucial invariant: ZERO unlinkSync or rmSync calls on ANY public export filename!
    for (const d of deletedTargets) {
      assert.equal(
        publicNames.has(d.base),
        false,
        `${d.op} must NEVER be called on public export filename ${d.base} (overwrite=${overwriteMode})`
      );
      assert.match(
        d.base,
        /^\.nle-[0-9a-f-]+-\d+\.tmp$|\.bak-[0-9a-f-]+-\d+$/,
        `only private .tmp or .bak-* files may be unlinked, saw ${d.op}(${d.base})`
      );
    }

    assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[0].filename)), lateNewcomer0), 0);
    if (overwriteMode) {
      assert.equal(swappedAfterFail, true, "post-lstat concurrent swap executed during rollback");
      assert.equal(err9d.recovery.retainedBackups.length, 1);
      const kept9d = err9d.recovery.retainedBackups[0];
      assert.equal(kept9d.filename, batch.files[0].filename);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, kept9d.backupFilename)), old0), 0);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(exportsDir, batch.files[2].filename)), old2), 0);
    }
  }
});
