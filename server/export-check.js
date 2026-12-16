/* Export self-check (Deja, the black export): a finished file that is black from start to end, or silent, while the
   footage on the timeline at those moments is not, is not a finished export. It used to be called done — a recording
   whose timestamps start at 3600 s exported as 20 s of black with every check ticked — and the person streaming got a
   black video with no error.

   The editor sends a plan with /api/export/begin (app.js exportCheckPlan): at 8 moments of the range, the video clips on
   screen and where in their file they are, and up to 8 stretches of sound the mix plays. After the file is written:
     • picture: the file's frames at those moments, a 64×36 grey copy each. Mean under BLACK_MEAN, or under
       NON_BLACK_MIN % of pixels off black, in every one = black (#394, PG 7479675767).
       Only then are the source frames read (ffmpeg -ss, the same media time the editor uses): one brighter than SOURCE_LIT
       means the footage had a picture the export lost.
     • sound: silent = the measured loudness says so (delivery report), or the mix sent with the export is under
       QUIET_DB, or there was no mix although the plan has sound. Only then are the sources' stretches read
       (astats, RMS level dB): one above QUIET_DB means the footage had sound the export lost.
     • each piece (MC-14): the editor names the pieces (第 N 段) whose sound was silent where the mix played them
       (app.js exportSilentSegments). Each one's part of its file is read (astats, RMS): above QUIET_DB there means
       the mix lost it — the export failed (EXPORT_AUDIO_FAILED, with N; the file is deleted); silent there too is a
       warning in the report (EXPORT_CLIP_SILENT, 「第 N 段是无声的」), so loud music over the whole export never hides it.
       A read that ran out of time (TIMEOUT_MS) is neither (#231 follow-up, Video on europa): the file is kept, with a warning
       that the piece could not be checked (EXPORT_CLIP_UNCHECKED). A 2-hour MP4 written in fragments makes ffmpeg read
       ~949 MB just to open it — 23 s from a cold disk — however short the stretch, so a slow disk is not a lost sound.
   A normal export pays for the 8 frame reads of the picture check (and, without a delivery report, one read of the mix);
   the sources are read only when the file looks blank. Zero dependencies. */
"use strict";
const { execFile } = require("child_process");
const { hms } = require("../auto-slices");   // times as the page writes them (1:12:04 past an hour)

/* Thresholds from PG on #394 (issuecomment-7479675767). Changing any of them changes what counts as a good export:
   BLACK_MEAN / NON_BLACK_MIN decide "is this frame black", so a change needs the blank-picture cases re-run
   (test/export-check-black-frame.test.js plus the frame cases); QUIET_DB decides "is this sound audible", so a change
   needs the audio cases plus app.js's EXPORT_QUIET_DB, which carries the same number; TIMEOUT_MS decides
   "unknown vs measured", so a change needs the out-of-time cases re-run. */
const BLACK_MEAN = 8;         // mean 8-bit luma below this is a black frame (PG #394)
const NON_BLACK_MIN = 1;      // and under this share of pixels off black is black too (a mostly-black frame)
const BLACK = 40;          // 8-bit luma: limited-range black is 16; a dark but real shot has cells far above 40
const SOURCE_LIT = 60;
const QUIET_DB = -60;      // dBFS RMS (astats "RMS level dB"), the same number as app.js's EXPORT_QUIET_DB
const PARALLEL = 4;
const TIMEOUT_MS = 10000;  // one ffmpeg read of one piece; PG #394: past this it is unchecked, never a pass
/* QQ on #463: 64 points used to be a silent cut, and a long timeline lost its tail - the very cut points PG asked to
   sample. The cap is now a guard against a runaway plan, not a sampler: everything the page sends is measured, in
   batches, and a run that cannot measure them all says 未检 instead of reporting a pass. */
const MAX_POINTS = 4096;
/* #463 (Deja): a busy machine reads a point in ~190 ms, so 4096 points are ~13 minutes and the check stops being a
   check. A blank stretch is a property of the whole film, so a few hundred points spread evenly catch it just as
   well; what changes is that the answer arrives while she is still looking at the window. */
const MAX_SAMPLES = 256;

/** → {ok, stdout, stderr, timedOut}: timedOut when ffmpeg was stopped for running past timeoutMs (Node kills it then). */
function run(ffmpeg, args, encoding, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(ffmpeg, args, { encoding, timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true },
      (err, stdout, stderr) => resolve({ ok: !err, stdout, stderr: String(stderr || ""),
        timedOut: !!(err && err.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") }));
  });
}
/** The frame at t as 64×36 grey: mean luma, and the share of pixels off black. PG's two tests on #394: the mean says
 *  how dark the frame is, the share says whether "dark" is the whole frame or a big black area with a lit corner.
 *  null when no frame could be read. */
async function frameStats(ffmpeg, file, t, runner = run) {
  const r = await runner(ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", "-ss", String(Math.max(0, t)), "-i", file,
    "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=64:36,format=gray", "-f", "rawvideo", "-"], "buffer");
  if (!r.ok || !r.stdout || r.stdout.length < 64 * 36) return null;
  let sum = 0, lit = 0;
  for (let i = 0; i < 64 * 36; i++) { const v = r.stdout[i]; sum += v; if (v > BLACK_MEAN) lit++; }
  return { mean: sum / (64 * 36), litShare: (lit * 100) / (64 * 36) };
}
/** True when this frame is black by PG's two tests (#394): a mean under BLACK_MEAN, or almost no lit pixels at all. */
const isBlackFrame = (st) => st != null && (st.mean < BLACK_MEAN || st.litShare < NON_BLACK_MIN);
/** The brightest cell of a 16×9 grey copy of the frame at t (0–255); null when no frame could be read. */
async function frameMax(ffmpeg, file, t, runner = run) {
  const r = await runner(ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", "-ss", String(Math.max(0, t)), "-i", file,
    "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=16:9,format=gray", "-f", "rawvideo", "-"], "buffer");
  if (!r.ok || !r.stdout || r.stdout.length < 144) return null;
  let max = 0;
  for (let i = 0; i < 144; i++) max = Math.max(max, r.stdout[i]);
  return max;
}
/** The peak of the first sound of file from `at` for `dur` seconds, dBFS: −Infinity for digital silence, or for a file
 *  with no sound stream at all; null when it could not be read (MC-14, QQ on #229): ffmpeg failed or ran out of time,
 *  or decoded nothing there — volumedetect says nothing then. A read that failed used to count as silence, so a
 *  source that couldn't be read never showed that the export had lost its sound.
 *  `track`: which audio stream of the source to read — the one the timeline's entry picks (#397, #425): a recording whose
 *  voice is on track 1 while track 0 is the game (or silent) must be read on track 1, or a lost sound looks like a file
 *  that never had one. */
/* The name says peak for history; what it answers is the RMS of the stretch (astats), which is what QUIET_DB judges
   (#394). Keep the name: callers and tests use it, and renaming would move every one of them for no behaviour. */
async function soundPeak(ffmpeg, file, at = 0, dur = null, track = 0) { return (await soundRead(ffmpeg, file, at, dur, TIMEOUT_MS, run, track)).db; }
/** soundPeak's answer, and whether the read ran out of time: {db, timedOut}. timedOut says nothing about the file.
 *  A read stopped for time stays timedOut even when ffmpeg printed a max_volume (QQ on #238): on Linux / macOS it is
 *  stopped with SIGTERM and still prints what it decoded so far, a part of the stretch, maybe only its quiet start.
 *  runner: run, or a stand-in with the same answer (tests). */
async function soundRead(ffmpeg, file, at = 0, dur = null, timeoutMs = TIMEOUT_MS, runner = run, track = 0) {
  const map = "0:a:" + (Number.isInteger(track) && track >= 0 ? track : 0);
  const r = await runner(ffmpeg, ["-hide_banner", "-nostdin", "-nostats", ...(at > 0 ? ["-ss", String(at)] : []), "-i", file,
    ...(dur > 0 ? ["-t", String(dur)] : []), "-map", map, "-af", "astats", "-f", "null", "-"], "utf8", timeoutMs);
  /* #394 (PG 7479675767): the sound is judged by its RMS, not its peak. volumedetect only ever printed max_volume (a
     peak), so this reads astats' "RMS level dB" instead - a different measurement, not a different number. A peak with
     no RMS is a read that measured nothing we can judge: null (unchecked), never a pass. astats prints one line per
     channel plus an Overall; the loudest of them is the piece's RMS. */
  /* astats prints one line per channel plus an Overall. QQ on #463: the page pools every channel (one RMS over all
     samples), which is astats' Overall - so the check reads the Overall line, not the loudest channel (they differ by
     3 dB on a one-sided source, and more on 5.1). When no Overall line is there, the loudest channel is all we have. */
  /* QQ on #463: the gap between astats' "Overall" line and its RMS is not bounded - a real 5.1 file puts the whole
     per-channel block in between, far past any fixed window. So cut at the last "Overall" and read the first RMS after
     it, however far that is; a fixed window silently fell back to the loudest channel (3 dB out on a one-sided source). */
  const overallAt = r.stderr.lastIndexOf("Overall");
  const afterOverall = overallAt >= 0 ? r.stderr.slice(overallAt) : "";
  const overall = /RMS level dB:\s*(-?[\d.]+|-inf)/.exec(afterOverall);
  const anyRms = [...r.stderr.matchAll(/RMS level dB:\s*(-?[\d.]+|-inf)/g)].map((x) => (x[1] === "-inf" ? -Infinity : Number(x[1])));
  const pick = overall ? (overall[1] === "-inf" ? -Infinity : Number(overall[1])) : (anyRms.length ? Math.max(...anyRms) : null);
  const m = pick == null ? null : [null, String(pick)];
  if (!m) {
    // no sound stream at all, in older ffmpeg's words and in 8 / 9's ("Failed to set value '0:a:0' for option 'map'")
    const esc = map.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const noSound = new RegExp(`Stream map '${esc}' matches no streams|does not contain any stream|value '${esc}' for option 'map'`, "i").test(r.stderr);
    /* #310: junk bytes that happen to hold a "[mm:ss]" line are read as lrc (a text subtitle format) or only guessed
       at ("detected only with low score ..., misdetection possible"). That is not a container without sound: a real
       silent video names a Video stream here. -Infinity would say "silent in its file too", which keeps the file and
       passes the export; null fails it (EXPORT_AUDIO_FAILED). */
    const guessed = /detected only with low score|misdetection possible/i.test(r.stderr);
    const textOnly = /Stream #\d+:\d+[^\n]*: Subtitle:/.test(r.stderr) && !/Stream #\d+:\d+[^\n]*: (?:Video|Audio):/.test(r.stderr);
    /* "Matched no streams" is a file without a sound stream; -inf from volumedetect is a stream that is digitally
       silent. Both used to come back as -Infinity, so a source with no sound track at all was read as "silent in its
       file too" and the export passed (#394, PG 7479675767: a missing track is a failure, never a silence). */
    return noSound && !guessed && !textOnly
      ? { db: -Infinity, noStream: true, timedOut: r.timedOut }
      /* #463 (QQ): a read that did not fail but shows no sound statistics at all is not the same as a read that ran and
         simply had no RMS line. A file ffmpeg could not open (a truncated MP4, junk bytes) must stay EXPORT_AUDIO_FAILED
         - the file is deleted - and never be softened into 未检 (kept, with a warning). So noStats needs positive proof
         that the decoder actually measured sound: any statistic line from the filter. */
      : { db: null, timedOut: r.timedOut, noStats: !!r.ok && !r.timedOut && /(?:RMS level dB|Peak level dB|n_samples|max_volume|mean_volume):/i.test(r.stderr) };
  }
  return { db: m[1] === "-inf" ? -Infinity : Number(m[1]), timedOut: r.timedOut };
}
async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}
/** The editor's plan, checked: numbers where numbers go, at most MAX_POINTS of each. */
function cleanPlan(plan) {
  const num = (v) => (Number.isFinite(+v) && +v >= 0 ? +v : null);
  const video = [], audio = [], silent = [];
  /* QQ on #463: a plan longer than the guard must not be measured "up to the cap and called fine". Count what is
     dropped and let check() report it as 未检. */
  /* Thin the raw list, not the 4096-guard slice: the guard is about what one plan may carry, while what a slow
     machine can actually read is a separate question, and the last point has to stay the last point of the film. */
  /* #463 (PG, comment 7509379978): at or below MAX_SAMPLES every point is measured - no thinning at all, because
     there is nothing to save. Above it the first and last points are kept and the rest are taken evenly, which
     covers the film without promising that every cut got its own sample: that promise is what this cannot keep.
     #463 (ReviewInbox 4851054809): thin by unique timestamp, then keep every source-track entry at each selected
     timestamp so a black V1 never hides a lit V2 at the same moment. */
  const rawVideo = (plan && Array.isArray(plan.video) ? plan.video : [])
    .map((p) => (p && typeof p.src === "string" && num(p.t) != null && num(p.at) != null ? { t: num(p.t), src: p.src, at: num(p.at) } : null))
    .filter(Boolean);
  const uniqueTimes = [...new Set(rawVideo.map((p) => p.t))].sort((a, b) => a - b);
  const planned = uniqueTimes.length;
  let pickedTimes, thinned = 0;
  if (uniqueTimes.length > MAX_SAMPLES) {
    pickedTimes = new Set();
    for (let i = 0; i < MAX_SAMPLES; i++) pickedTimes.add(uniqueTimes[Math.round(i * (uniqueTimes.length - 1) / (MAX_SAMPLES - 1))]);
    thinned = uniqueTimes.length - pickedTimes.size;
  } else {
    pickedTimes = new Set(uniqueTimes);
  }
  const keptVideo = rawVideo.filter((p) => pickedTimes.has(p.t)).sort((a, b) => a.t - b.t);
  const dropped = Math.max(0, keptVideo.length - MAX_POINTS)
    + Math.max(0, ((plan && plan.audio) || []).length - MAX_POINTS)
    + Math.max(0, ((plan && plan.silent) || []).length - MAX_POINTS);
  video.push(...keptVideo.slice(0, MAX_POINTS));
  for (const p of (plan && Array.isArray(plan.audio) ? plan.audio : []).slice(0, MAX_POINTS)) {
    const track = p && Number.isInteger(p.audioTrack) && p.audioTrack >= 0 && p.audioTrack < 64 ? p.audioTrack : 0;
    /* noAudio: the page already knows this file has no sound stream at all (#463 review); an export without sound
       there is correct, not a lost sound. */
    if (p && typeof p.src === "string" && num(p.at) != null && num(p.dur) > 0)
      audio.push({ ...(num(p.t) != null ? { t: num(p.t) } : {}), src: p.src, at: num(p.at), dur: Math.min(30, num(p.dur)), audioTrack: track, noAudio: p.noAudio === true });
  }
  for (const p of (plan && Array.isArray(plan.silent) ? plan.silent : []).slice(0, MAX_POINTS)) {
    // n: the number of a piece with a picture, null for a sound on its own; t: where it starts on the timeline
    if (p && (p.n == null || (Number.isInteger(p.n) && p.n > 0)) && num(p.t) != null && typeof p.src === "string" && num(p.at) != null && num(p.dur) > 0)
      silent.push({ n: p.n ?? null, t: num(p.t), src: p.src, at: num(p.at), dur: Math.min(30, num(p.dur)),
        audioTrack: Number.isInteger(p.audioTrack) && p.audioTrack >= 0 && p.audioTrack < 64 ? p.audioTrack : 0 });
  }
  const out = { video, audio, silent };
  /* PG: three numbers, so the page can say what was measured without claiming what was not. An empty plan keeps the
     shape it always had - a caller that compares the whole object should not see counters for nothing.
     Absent means 0, not "not counted": when there is nothing to count the three fields are left out, and any reader
     that adds them up should treat a missing one as zero. */
  if (planned) { out.planned = planned; out.sampled = pickedTimes.size; out.thinned = thinned; }
  if (dropped) out.dropped = dropped;
  return out;
}
/** → {ok, picture, sound, lost, quiet, unchecked, ms}: picture / sound true when the file lost the footage's picture / sound;
 *  lost: the pieces (N) whose sound the mix lost; quiet: the pieces silent in their files too (a warning); unchecked: the
 *  pieces whose file took longer than the time allowed to read (a warning: not known to be lost, the file is kept).
 *  o: {ffmpeg, file (the export), plan (cleanPlan), resolve(src) → file | null,
 *      silent: true | false | null (null: measure the mix), mix: the WAV sent with the export, or null,
 *      timeoutMs: how long one read of a piece's file may take (tests; default TIMEOUT_MS),
 *      run: a stand-in for run when the pieces' files are read (tests; default run)} */
async function check(o) {
  const t0 = Date.now();
  const plan = o.plan || { video: [], audio: [] };
  let picture = false, sound = false, unread = 0, uncheckedPicture = plan.dropped > 0, originalsMissing = false;   // #463: a plan we could not take whole is 未检
  let blackTimes = [], unreadTimes = [], soundTime = null;
  const times = [...new Set(plan.video.map((p) => p.t))];
  if (times.length) {
    /* #463 (Deja): the budget must scale with how many points were asked for. A fixed ceiling that ignores real
       speed is a second unchecked black hole: 4096 points at ~30 ms a read need ~123 s, so a 60 s cap would never
       finish. This is an estimate, not a cap; one read keeps its own timeoutMs. */
    /* #463 (Deja): no estimate of how fast this machine is - that estimate is exactly what failed on a busy
       runner (30 ms a point became 190). The number of points is bounded instead, and one read keeps its own
       timeout, so a slow machine reports fewer points read rather than every one of them unchecked. */
    const outs = [];
    for (let i = 0; i < times.length; i += 16) {
      outs.push(...await pool(times.slice(i, i + 16), (t) => frameStats(o.ffmpeg, o.file, t, o.run || run)));
    }
    /* #463 review: a frame the reader could not get is not evidence that the picture is fine. A sample past the last
       frame (a range export that asks for its own end) used to come back null and quietly turned "black" into "not
       black". An unreadable sample is now 未检: the file is kept, but the report does not pass. */
    const read = outs.filter((v) => v != null);
    unreadTimes = times.filter((_, i) => outs[i] == null);
    unread = unreadTimes.length;
    if (unread) uncheckedPicture = true;
    const enough = read.length >= Math.ceil(outs.length / 2) && read.length >= 2;
    if (read.length > 0 && !enough && read.every(isBlackFrame)) uncheckedPicture = true;
    if (read.length && enough && read.every(isBlackFrame)) {
      /* #463 review: judge only the samples we actually read. A sample whose export frame could not be read says
         nothing about what was shown there, so its bright source frame must not turn a correct export into a
         blank-picture report. Those moments stay reported as unread (uncheckedPicture above). */
      blackTimes = times.filter((_, i) => outs[i] != null);
      const wasRead = new Set(blackTimes);
      const seen = new Map();
      let unresolved = 0;
      for (const p of plan.video) {
        if (!wasRead.has(p.t)) continue;
        const f = o.resolve(p.src);
        if (f) seen.set(f + "\0" + p.at.toFixed(3), [f, p.at]);
        /* #463 (Deja/JJ): the export frame here is black and there is nothing to compare it with. Not evidence of a
           lost picture, and equally not evidence that the picture is fine - 未检, so the "found no black or silent
           spots" sentence cannot rest on a comparison that never happened. This is the 定稿's item 5
           (EXPORT_ORIGINALS_MISSING), never item 4 or item 6: we only look for originals once the export is already
           measured as black or silent, so "it is black" is a measured fact here. */
        else unresolved++;
      }
      const lit = await pool([...seen.values()], ([f, at]) => frameMax(o.ffmpeg, f, at, o.run || run));
      picture = lit.some((v) => v != null && v > SOURCE_LIT);
      if (unresolved && !picture) originalsMissing = true;
    }
  }
  if (plan.audio.length) {
    let silent = o.silent;
    // a mix that can't be read is not known to have sound: the sources are read
    if (silent == null) silent = o.mix ? await soundPeak(o.ffmpeg, o.mix).then((db) => db == null || db < QUIET_DB) : true;
    if (silent) {
      const seen = new Map();
      let audioUnresolved = 0;
      /* noAudio: the page already knows this file has no sound stream at all (#463 review) - an export without sound
         there is the correct result, not a lost sound, so those entries are read but never counted as a loss. */
      for (const p of plan.audio) {
        const f = o.resolve(p.src);
        if (f) seen.set(f + "\0" + p.at.toFixed(3) + "\0a" + p.audioTrack, [f, p.at, p.dur, p.audioTrack, p.noAudio === true, p.t]);
        else if (!p.noAudio) audioUnresolved++;
      }
      const entries = [...seen.values()];
      const reads = await pool(entries, ([f, at, dur, track]) =>
        soundRead(o.ffmpeg, f, at, dur, o.timeoutMs, o.run || run, track));
      /* A source that couldn't be read never counts as silent (MC-14), and neither does one with no sound stream at
         all (#394): the timeline says sound plays there, so a file without a track is a lost sound, not a quiet one.
         The one exception is an entry the page marked noAudio (#463 review). */
      sound = reads.some((x, i) => !entries[i][4] && (x.noStream || x.db == null || x.db > QUIET_DB));
      /* #394 / #463 (JJ 7510396513): {time} is the timeline start of the first entry whose original actually measured
         above QUIET_DB (-60 dBFS). Old plans without t leave soundTime null so the page uses the fallback sentence. */
      const heard = entries.find((e, i) => !e[4] && reads[i].db != null && reads[i].db > QUIET_DB && e[5] != null);
      if (heard) soundTime = heard[5];
      if (audioUnresolved && !sound) originalsMissing = true;
    }
  }
  const lost = [], quiet = [], unchecked = [];
  const silent = plan.silent || [];
  if (silent.length) {
    const reads = await pool(silent, (p) => { const f = o.resolve(p.src); return f ? soundRead(o.ffmpeg, f, p.at, p.dur, o.timeoutMs, o.run || run, p.audioTrack) : { db: null, timedOut: false }; });
    // out of time: not known either way — kept, with a warning; sound there, or its file couldn't be read: lost — never
    // "silent in its file too"
    /* #394 (PG 7479675767): a piece whose file was never measured is 未检 (kept, with a warning) - out of time, or a
       read that finished without an RMS. Neither may pass as quiet, and neither deletes a file over a measurement that
       did not happen. Only a measurement that says the piece has sound makes it lost. #463 (QQ): -60 is the line and it
       lands on the same side in both places - audible only above -60, so exactly -60 is silent; app.js writes the same
       rule as `rms <= EXPORT_QUIET_DB`. */
    silent.forEach((p, i) => ((reads[i].timedOut || reads[i].noStats) ? unchecked : reads[i].db == null || reads[i].db > QUIET_DB ? lost : quiet)
      .push({ n: p.n, t: p.t }));
  }
  /* #463 (Deja, A): 未检 is not a pass. `ok` carries both kinds of unchecked now, so a caller cannot read
     "no failure found" as "checked". The file is still kept - a read that ran out of time is not a reason to
     delete the user's export - which is why ok:false and a kept file travel together. */
  const passed = !picture && !sound && !lost.length && !unchecked.length && !uncheckedPicture && !originalsMissing;
  return { ok: passed, picture, sound, lost, quiet, unchecked, uncheckedPicture, unread, unreadTimes,
    originalsMissing, blackTimes, soundTime,
    planned: plan.planned != null ? plan.planned : times.length, sampled: plan.sampled != null ? plan.sampled : times.length, thinned: plan.thinned || 0,
    ms: Date.now() - t0 };
}
/** The reason code of a failed check (app.js CODE_TEXT says it in the interface language). */
function failCode(r) {
  if (r.lost && r.lost.length) return "EXPORT_AUDIO_FAILED";
  return r.picture && r.sound ? "EXPORT_BLANK_BOTH" : r.picture ? "EXPORT_BLANK_PICTURE" : r.sound ? "EXPORT_BLANK_SOUND" : null;
}
/** What a delivery report's loudness says about silence, for check()'s `silent`: true / false as measured, null where the report did not judge it (a clip
 *  under the 400 ms ebur128 needs: silent: null) or there is no report: then the mix itself is measured against QUIET_DB. */
const silentFromLoudness = (loud) => (loud ? (loud.silent === null ? null : !!loud.silent) : null);
/** The failure's params: every lost piece {n, t} — the page names them (app.js exportClipWords: the pieces with a
 *  picture, at most 5, 「第 3、5、8 段」; else the sounds' times); or blank picture/sound timestamps ({count, times, time})
 *  so the page formats JJ's #394 sentences in the interface language. */
function failParams(r) {
  if (r.lost && r.lost.length) return { clips: r.lost.map((x) => ({ n: x.n, t: x.t })) };
  if (!r.picture && !r.sound) return null;
  const out = {};
  if (r.picture && Array.isArray(r.blackTimes) && r.blackTimes.length) {
    out.count = r.blackTimes.length;
    out.times = r.blackTimes.slice(0, 6);
  }
  if (r.sound && Number.isFinite(r.soundTime) && r.soundTime >= 0) out.time = r.soundTime;
  return Object.keys(out).length ? out : null;
}
/** English, for agents and logs: "clip 3, 5 (at 1:12, 1:30)", or "the sound at 0:10". */
function clipsText(list) {
  const pic = list.filter((x) => x.n != null);
  return pic.length ? `clip ${pic.map((x) => x.n).join(", ")} (at ${pic.map((x) => hms(x.t)).join(", ")})` : `the sound at ${list.map((x) => hms(x.t)).join(", ")}`;
}
/** English, for agents and logs. */
function failText(r) {
  if (r.lost && r.lost.length) return `${r.lost.some((x) => x.n != null) ? "the sound of " : ""}${clipsText(r.lost)} could not be read (the export is silent there, ` +
    "its file is not) — the export stopped and no file was kept; the originals are unchanged";
  const what = r.picture && r.sound ? "black and silent" : r.picture ? "black" : "silent";
  return `the exported file is ${what} from start to end, but the footage on the timeline is not — the export went wrong; ` +
    "don't use this file (the originals are unchanged)";
}

/** A delivery report with a warning for each silent piece (EXPORT_CLIP_SILENT, n) and each piece that could not be
 *  checked in time (EXPORT_CLIP_UNCHECKED, n): the report is then not "passed", however loud the whole export measured.
 *  The page says them in the interface language (app.js exportCheckText). */
function withQuiet(report, quiet, unchecked, uncheckedPicture = false, extra = null) {
  const unreadTimes = extra && Array.isArray(extra.unreadTimes) && extra.unreadTimes.length ? extra.unreadTimes.slice(0, 6) : null;
  const originalsMissing = !!(extra && extra.originalsMissing);
  const checkIncomplete = !!(extra && extra.checkIncomplete);
  const warn = [...(quiet || []).map(({ n, t }) => ({ ok: false, code: "EXPORT_CLIP_SILENT", n, t, text: `${clipsText([{ n, t }])} is silent — check that it is meant to be` })),
    ...(unchecked || []).map(({ n, t }) => ({ ok: false, code: "EXPORT_CLIP_UNCHECKED", n, t,
      text: `${n != null ? "the sound of " : ""}${clipsText([{ n, t }])} could not be checked in time — the file was kept; listen to it` })),
    /* #463 review: part of the picture could not be read, so "not black" was never actually checked. */
    ...(uncheckedPicture ? [{ ok: false, code: "EXPORT_PICTURE_UNCHECKED", ...(unreadTimes ? { times: unreadTimes } : {}),
      text: "part of the picture could not be read, so this export was not checked all the way — watch it yourself" }] : []),
    /* #463 (JJ 7510396513 item 5): export measured black or silent, originals could not be resolved. */
    ...(originalsMissing ? [{ ok: false, code: "EXPORT_ORIGINALS_MISSING",
      text: "parts of the video are black or silent, and the originals to compare them with couldn't be found — watch and listen to it yourself" }] : []),
    /* #463 (JJ 7510396513 item 6): the check itself crashed or could not finish. */
    ...(checkIncomplete ? [{ ok: false, code: "EXPORT_CHECK_INCOMPLETE",
      text: "the check after exporting couldn't finish — watch and listen to it yourself" }] : [])];
  if (!report || !warn.length) return report;
  const checks = [...report.checks, ...warn];
  return { ...report, ok: false, checks, line: checks.map((x) => (x.ok ? "" : "⚠ ") + x.text).join(" · ") };
}
/** The warnings of an export with no delivery report (a profile export): withQuiet on an empty report, or null. */
function warningReport(quiet, unchecked, uncheckedPicture = false, extra = null) { const r = withQuiet({ ok: true, checks: [], line: "" }, quiet, unchecked, uncheckedPicture, extra); return r.checks.length ? r : null; }

module.exports = { frameStats, isBlackFrame, BLACK_MEAN, NON_BLACK_MIN, silentFromLoudness, check, cleanPlan, frameMax, soundPeak, soundRead, warningReport, TIMEOUT_MS, failCode, failParams, failText, withQuiet, BLACK, SOURCE_LIT, QUIET_DB };
