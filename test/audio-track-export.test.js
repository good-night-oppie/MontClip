'use strict';
// 分轨录像的导出 (#397, spec 7390428698, PG 决定 7390577339): 多音流录像默认用第 0 路音频流，可以显式切到别的音流，
// 而「预览抽音、波形/响度分析、听写缓存键、导出映射」全链路用同一条选定音轨。
// #177 留下的缝：分析听的是 audioTrack，导出的声音（/api/audio-window，导出混音的来源）永远读第 0 轨，
// 主播的声音在第 1 轨时，听到的和导出的是两条不同的声音。这里用现场合成的双音流文件把它钉住：
// 第 0 轨 440 Hz 一直响，第 1 轨 2.000 s 起才响 1000 Hz（也是音画同步的标尺）。
const test = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const { makeDataDir, seedProject, startServer, writeProject, readProject } = require('./helpers');
const FF = require('../server/ffmpeg-path'), AW = require('../server/audio-window');
const skip = !FF.resolveTool('ffmpeg').ok && "MontClip's ffmpeg is not in vendor/ (node desktop/fetch-ffmpeg.cjs)";
const ffmpeg = () => FF.path('ffmpeg');
const LEN = 4, MIC_AT = 2.0;   // 第 1 轨（麦克风）从 2.000 s 开始
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'montclip-atex-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

/** A 4 s clip with two audio streams: track 0 「游戏」 440 Hz all the way, track 1 「麦克风」 silence until 2.000 s, then 1000 Hz. */
function synth(file) {
  const r = spawnSync(ffmpeg(), ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=gray:s=64x36:r=5:d=${LEN}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${LEN}`,
    '-f', 'lavfi', '-i', `sine=frequency=1000:sample_rate=48000:duration=${LEN - MIC_AT},adelay=${MIC_AT * 1000}:all=1`,
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-c:v', 'mpeg4', '-c:a', 'aac',
    '-metadata:s:a:0', 'title=Game', '-metadata:s:a:1', 'title=Mic', file]);
  a.equal(r.status, 0, String(r.stderr));
  return file;
}

/** Per 0.125 s of a window: level in dB and the tone's frequency from its zero crossings (two a cycle, so 440 Hz → 110 crossings in 0.125 s). */
function stats(buf) {
  const h = AW.wavChunks(buf);
  a.ok(h, 'a WAV came back');
  const ch = h.fmt.channels, n = h.data.size / 4 / ch, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = buf.readFloatLE(h.data.offset + i * ch * 4);
  return { rate: h.fmt.rate, ch, n, x };
}
/** Level (dB) and crossings in the 0.125 s starting at `t`. */
function at(s, t) {
  const per = Math.round(s.rate * 0.125), i0 = Math.round(t * s.rate);
  let sum = 0, z = 0;
  for (let k = i0; k < i0 + per && k < s.n; k++) { sum += s.x[k] * s.x[k]; if (k > i0 && (s.x[k - 1] < 0) !== (s.x[k] < 0)) z++; }
  return { db: 10 * Math.log10(sum / per + 1e-12), hz: z / 0.125 / 2 };
}
/** The first sample louder than −40 dBFS, in seconds. */
function firstSound(s) {
  for (let i = 0; i < s.n; i++) if (Math.abs(s.x[i]) > 0.01) return i / s.rate;
  return Infinity;
}

/** The exported sound's source: GET /api/audio-window, exactly what the export mix fetches (no `track` unless named). */
async function window(base, src, from, to, track) {
  const q = `src=${encodeURIComponent(src)}&from=${from}&to=${to}` + (track == null ? '' : `&track=${track}`);
  const r = await fetch(base + '/api/audio-window?' + q);
  return { status: r.status, body: r.ok ? Buffer.from(await r.arrayBuffer()) : await r.json().catch(() => ({})) };
}
/** The project with one recording, and the track the entry picks (0 = the default, not stored). */
function projectWith(pick, extra = {}) {
  const m = { id: 'm_r', name: '双音流.mp4', kind: 'video', src: '/media/双音流.mp4', duration: LEN,
    audioChannels: 1, audioTracks: [{ channels: 1, title: 'Game' }, { channels: 1, title: 'Mic' }] };
  if (pick) m.audioTrack = pick;
  return seedProject({ media: [m], clips: [], ...extra });
}

test('导出默认读第 0 路：440 Hz，没有 1000 Hz 混进来', { skip }, async (t) => {
  const dir = makeDataDir(t, projectWith(0));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  synth(path.join(dir, 'media', '双音流.mp4'));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: '1' });
  const r = await window(base, '/media/双音流.mp4', 0, LEN);
  a.equal(r.status, 200);
  const s = stats(r.body);
  for (const at0 of [0.25, 1.5, 2.5, 3.5]) {
    const v = at(s, at0);
    a.ok(v.db > -30, `sound at ${at0}s: ${v.db.toFixed(1)} dB`);
    a.ok(Math.abs(v.hz - 440) < 8, `440 Hz at ${at0}s, not the microphone (${v.hz.toFixed(1)} Hz from the zero crossings)`);
  }
});

test('切到第 1 路后导出只读第 1 路：2.000 s 前静音，之后 1000 Hz，音画同步 < 40 ms', { skip }, async (t) => {
  const dir = makeDataDir(t, projectWith(1));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  synth(path.join(dir, 'media', '双音流.mp4'));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: '1' });
  const r = await window(base, '/media/双音流.mp4', 0, LEN);
  a.equal(r.status, 200);
  const s = stats(r.body);
  a.ok(at(s, 0.5).db < -60, `silence before the microphone comes in: ${at(s, 0.5).db.toFixed(1)} dB`);
  a.ok(at(s, 1.5).db < -60, `still silence at 1.5 s: ${at(s, 1.5).db.toFixed(1)} dB`);
  a.ok(at(s, 2.5).db > -30, `the microphone at 2.5 s: ${at(s, 2.5).db.toFixed(1)} dB`);
  a.ok(Math.abs(at(s, 2.5).hz - 1000) < 12, `1000 Hz after the cut-in, not the game (${at(s, 2.5).hz.toFixed(1)} Hz from the zero crossings)`);
  const lead = firstSound(s) - MIC_AT;
  a.ok(Math.abs(lead) <= 0.04, `the sound lands at ${MIC_AT} s of container time (± 40 ms), off by ${(lead * 1000).toFixed(1)} ms`);
});

test('显式 track 仍然优先（试听另一条轨），越界的音轨被拒绝', { skip }, async (t) => {
  const dir = makeDataDir(t, projectWith(1));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  synth(path.join(dir, 'media', '双音流.mp4'));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: '1' });
  // 试听：显式 track=0 覆盖工程的选定轨
  const zero = await window(base, '/media/双音流.mp4', 0, LEN, 0);
  a.equal(zero.status, 200);
  a.ok(Math.abs(at(stats(zero.body), 1.5).hz - 440) < 8, 'track=0 named: the game, whatever the project picks');
  // 越界：出口处的工程修改被拒绝，且这条轨不存在时导出不会静默换成第 0 路
  const Ops = require('../server/project-ops');
  const doc = readProject(dir);
  a.throws(() => Ops.applyPatch(doc, [{ op: 'setAudioTrack', id: 'm_r', track: 5 }]), /0…1/, 'audioTrack 5 is refused: the file has two streams');
  a.throws(() => Ops.applyPatch(doc, [{ op: 'setAudioTrack', id: 'm_r', track: -1 }]), /0…1/);
  const bad = await window(base, '/media/双音流.mp4', 0, LEN, 5);
  a.equal(bad.status, 422, 'a stream the file does not have is refused, never mixed down to track 0');
});

test('一个工程里换选定轨，导出的声音跟着换（同一台服务器，没有重启）', { skip }, async (t) => {
  const dir = makeDataDir(t, projectWith(0));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  synth(path.join(dir, 'media', '双音流.mp4'));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: '1' });
  const before = stats((await window(base, '/media/双音流.mp4', 0, LEN)).body);
  a.ok(Math.abs(at(before, 1.5).hz - 440) < 8, 'starts on track 0');
  const doc = readProject(dir);
  doc.media[0].audioTrack = 1;
  writeProject(dir, doc);
  const after = stats((await window(base, '/media/双音流.mp4', 0, LEN)).body);
  a.ok(at(after, 1.5).db < -60, `after the pick: silence where the game was (${at(after, 1.5).db.toFixed(1)} dB)`);
  a.ok(Math.abs(at(after, 2.5).hz - 1000) < 12, 'after the pick: the microphone');
});

test('导出混音不再写死 track=0，波形/预览抽音与导出读同一条轨', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  const fn = app.slice(app.indexOf('async function exportAudioSource('), app.indexOf('async function renderAudioMix('));
  a.ok(fn.length > 200, 'exportAudioSource found');
  a.doesNotMatch(fn, /track=0/, 'the export mix never asks for track 0 by name');
  a.match(fn, /const track = pickedTrack\(m\);/, 'the export mix names the entry\'s track through the one helper');
  const buf = app.slice(app.indexOf('function getAudioBuffer('), app.indexOf('function shiftAudioBuffer('));
  a.match(buf, /track = pickedTrack\(m\);/, 'the decoded sound is the picked track (waveform, preview extraction, export)');
  a.match(buf, /track = pickedTrack\(m\)/, 'the preview\'s decode names the same track as the export');
});

/* ── #425 评审的三条 ── */

test('预览与导出用同一条轨：两边都从 pickedTrack(m) 取名，谁也回不到固定的第 0 路', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  a.match(app, /function pickedTrack\(m\) \{ return MediaLib\.audioTrackOf\(m\); \}/, 'one helper names the track for every reader');
  const buf = app.slice(app.indexOf('function getAudioBuffer('), app.indexOf('function shiftAudioBuffer('));
  a.match(buf, /track = pickedTrack\(m\);/, 'the preview\'s decoder (waveform, scrub, source) uses it');
  const ex = app.slice(app.indexOf('async function exportAudioSource('), app.indexOf('async function renderAudioMix('));
  a.match(ex, /const track = pickedTrack\(m\);/, 'the export mix uses it');
  a.match(ex, /&track=\$\{track\}`/, 'and names it in the window it fetches');
});

test('波形按轨缓存：换轨之后不再画出旧轨的波形', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  a.match(app, /function waveKey\(m\) \{ const t = pickedTrack\(m\); return t \? `\$\{m\.id\}#a\$\{t\}` : m\.id; \}/,
    'peaks are kept per file and track');
  const wave = app.slice(app.indexOf('function ensureWave('), app.indexOf('function wavePeaksFor('));
  a.match(wave, /const key = waveKey\(m\)/, 'ensureWave writes under that key');
  a.doesNotMatch(wave, /wavePeaks\.get\(m\.id\)|wavePeaks\.set\(m\.id/, 'never under the bare media id');
  a.match(app, /function wavePeaksFor\(c\) \{\n  const m = getMedia\(c\.mediaId\);\n  if \(!m\) return null;\n  const w = runtime\.wavePeaks\.get\(waveKey\(m\)\);/,
    'drawing reads the same key');
  const set = app.slice(app.indexOf('function setAudioTrack('), app.indexOf('function setAudioTrack(') + 2000);
  a.match(set, /ensureWave\(m\)/, 'picking a track reads its waveform, it does not keep the old one');
});

test('MCP: the stems an insert makes follow the picked track\'s channel count, not track 0\'s', { skip }, async (t) => {
  // track 0 is stereo, track 1 is mono: picking track 1 must make one audio clip, not two
  const dir = makeDataDir(t, seedProject({ media: [{ id: 'm_r', name: '双声道.mp4', kind: 'video', src: '/media/双声道.mp4', duration: 4,
    audioChannels: 2, audioTracks: [{ channels: 2, title: 'Game' }, { channels: 1, title: 'Mic' }] }], clips: [] }));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const file = path.join(dir, 'media', '双声道.mp4');
  const r = spawnSync(ffmpeg(), ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=gray:s=64x36:r=5:d=4`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4,pan=stereo|c0=c0|c1=c0',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=4,pan=mono|c0=c0',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac', file]);
  a.equal(r.status, 0, String(r.stderr));
  const { startMcp, readProject } = require('./helpers');
  const mcp = startMcp(t, dir, { MONTCLIP_NO_AUTOSTART: '1' });
  await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const stems = async (pick) => {
    const doc = readProject(dir);
    doc.media[0].audioTrack = pick; doc.clips = []; doc.revision = (doc.revision || 1) + 1;
    writeProject(dir, doc);
    const got = await mcp.callTool('montclip_patch_project', { ops: [{ op: 'insert', mediaId: 'm_r', at: 0, duration: 2 }] });
    a.equal(got.isError, false, got.text);
    return readProject(dir).clips.filter((c) => c.kind === 'audio').length;
  };
  a.equal(await stems(0), 2, 'track 0 is stereo: two stems');
  a.equal(await stems(1), 1, 'track 1 is mono: one stem');
});

/* ── #425 评审（QQ 终审）：导出的自检也要读选定轨 ── */
test('导出自检读的是选定轨：0 号静音、1 号有声时，静音的成片要被判成丢了声音', { skip }, async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'two-tracks.mp4');
  const r = spawnSync(ffmpeg(), ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=5:d=4',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac', file]);
  a.equal(r.status, 0, String(r.stderr));
  const EC = require('../server/export-check');
  const run1 = (pick, extra = {}) => EC.check({
    ffmpeg: ffmpeg(), file, plan: EC.cleanPlan({ audio: [{ src: '/media/two-tracks.mp4', at: 0, dur: 2, audioTrack: pick }], ...extra }),
    resolve: () => file, silent: true, mix: null,
  });
  const on1 = await run1(1);
  a.equal(on1.sound, true, 'track 1 has a tone: a silent export lost it — the check must not call the source silent');
  a.equal(on1.ok, false);
  const on0 = await run1(0);
  a.equal(on0.sound, false, 'track 0 is silent in the file too (analysed per track, no downmix): nothing was lost');
  // the same for a piece: 第 1 段 is silent in the mix, and its file's picked track has sound
  const piece = (pick) => EC.check({ ffmpeg: ffmpeg(), file,
    plan: EC.cleanPlan({ silent: [{ n: 1, t: 3, src: '/media/two-tracks.mp4', at: 0, dur: 2, audioTrack: pick }] }),
    resolve: () => file, silent: false, mix: null });
  const lost1 = await piece(1);
  a.deepEqual(lost1.lost, [{ n: 1, t: 3 }], 'the mix lost the sound of 第 1 段 (its track 1 is not silent)');
  a.equal(lost1.ok, false);
  const at0 = await piece(0);
  a.deepEqual(at0.lost, [], 'track 0 of that file is silent: 第 1 段 is silent in its own file too, a warning at most');
  a.deepEqual(at0.quiet, [{ n: 1, t: 3 }]);
});

/* ── Deja 决定 C：选非第 0 轨时预览静音（只翻静音开关），选轨控件旁常显一行 ── */

test('C：规则是“多条轨且选中的不是第 0 条才静音”，一条轨和选回第 0 条都不静音', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  const i = app.indexOf('function previewPlaysAnotherTrack(');
  a.ok(i > 0, 'previewPlaysAnotherTrack is in app.js');
  const src = app.slice(i, app.indexOf('\n}\n', i) + 3);
  const f = new Function('MediaLib', src + '\nreturn previewPlaysAnotherTrack;')({
    audioTrackOf: (m) => (m && Number.isInteger(m.audioTrack) && m.audioTrack >= 0 ? m.audioTrack : 0),
  });
  a.equal(f({ audioTracks: [{ channels: 2 }, { channels: 1 }] }), false, 'two tracks, track 0 picked: the browser plays it');
  a.equal(f({ audioTracks: [{ channels: 2 }, { channels: 1 }], audioTrack: 1 }), true, 'track 1 picked: muted, never the wrong sound');
  a.equal(f({ audioTracks: [{ channels: 2 }, { channels: 1 }], audioTrack: 0 }), false, 'back to track 0: sound again');
  a.equal(f({ audioTracks: [{ channels: 2 }], audioTrack: 1 }), false, 'one stream: nothing to get wrong');
  a.equal(f({ audioTrack: 1 }), false, 'tracks not known: track 0');
  a.equal(f(null), false);
});

test('C：元素按规则置 muted，换轨与撤销都会同步已有元素；消息以外的东西不动', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  const fn = app.slice(app.indexOf('function previewPlaysAnotherTrack('), app.indexOf('function trackPreviewNotice('));
  a.match(fn, /if \(el\.muted !== mute\) el\.muted = mute;/, 'only the element\'s own muted flag is set');
  a.doesNotMatch(fn, /hookAudio|createMediaElementSource|\.connect\(|clipGain|gain\.value/, 'the playback path and the Web Audio graph stay as they are');
  const sync = app.slice(app.indexOf('function syncPreviewTrackMute('), app.indexOf('function trackPreviewNotice('));
  a.match(sync, /for \(const \[id, el\] of runtime\.clipEls\) applyPreviewTrackMute\(id, el\);/, 'the elements already made are brought in line');
  const set = app.slice(app.indexOf('function setAudioTrack('), app.indexOf('async function redoTrackAnalysis('));
  a.match(set, /syncPreviewTrackMute\(\)/, 'a pick mutes the clips playing that file');
  a.match(set, /refreshTrackNotice\(m\)/, 'and the open picker\'s line changes with it');
  a.match(app, /syncPreviewTrackMute\(\); refreshTrackNotice\(back\);/, 'undoing a pick does both too');
  a.match(app, /runtime\.clipEls\.set\(c\.id, el\);\n  applyPreviewTrackMute\(c\.id, el\);/, 'a new element starts in the right state');
});

test('C：提示常显在选轨控件旁，选轨后立即更新；中英文是约定的两句', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  const V = require('../ui-preferences');
  a.equal(V.text['zh-CN']['own.at-preview-muted'], '选了这条音轨，预览就不出声；想听，导出一小段。');
  a.equal(V.text.en['own.at-preview-muted'], 'Preview is silent for this track. Export a short clip to hear it.');
  const picker = app.slice(app.indexOf('function audioTrackPicker(m)'), app.indexOf('/* A few seconds of one stream'));
  a.match(picker, /box\.appendChild\(trackPreviewNotice\(m\)\);/, 'the line sits with the radios, not behind a hover or a help page');
  const notice = app.slice(app.indexOf('function trackPreviewNotice(m)'), app.indexOf('function refreshTrackNotice(m)'));
  a.match(notice, /el\.hidden = !previewPlaysAnotherTrack\(m\);/, 'hidden while the first track is the one read');
  a.match(notice, /textContent = el\.hidden \? "" : uiText\("own\.at-preview-muted"\);/);
  const refresh = app.slice(app.indexOf('function refreshTrackNotice(m)'), app.indexOf('/** 「3 条音轨'));
  a.match(refresh, /for \(const el of document\.querySelectorAll\("\.bin-track-notice"\)\)/, 'every open picker of that file updates at once');
});

/* ── 导出自检的三条（QQ 终审 / Deja）：轨号进 -map、越界回退、同点不同轨不去重 ── */

test('导出自检：计划里的 audioTrack 进 -map，缺失或越界回退 0:a:0，且不报错', async () => {
  const EC = require('../server/export-check');
  const calls = [];
  const runner = async (ff, args) => {
    calls.push(args[args.indexOf('-map') + 1]);
    return { ok: true, stdout: '', stderr: '[Parsed_astats_0 @ 0x1] RMS level dB: -3.0\n[Parsed_astats_0 @ 0x1] Peak level dB: -1.0', timedOut: false };
  };
  const read = (track) => EC.soundRead('ffmpeg', '/m/a.mp4', 0, 2, 1000, runner, track);
  a.equal((await read(1)).db, -3);
  a.equal(calls.pop(), '0:a:1', 'track 1 picked: -map 0:a:1, never 0:a:0');
  await read(0); a.equal(calls.pop(), '0:a:0');
  await read(undefined); a.equal(calls.pop(), '0:a:0', 'no track named: the first stream');
  await read('1'); a.equal(calls.pop(), '0:a:0', 'a string is not a stream number');
  await read(-1); a.equal(calls.pop(), '0:a:0', 'a negative number falls back, it does not throw');
  // the plan itself clamps 0–63, so a wild number never reaches ffmpeg as 0:a:64
  const plan = EC.cleanPlan({ audio: [{ src: '/m/a.mp4', at: 0, dur: 2, audioTrack: 64 }, { src: '/m/a.mp4', at: 0, dur: 2, audioTrack: -3 }] });
  a.deepEqual(plan.audio.map((p) => p.audioTrack), [0, 0], 'out of range falls back to track 0 (the cap is 63)');
});

test('导出自检：同一个文件的同一时刻、两条不同的轨，不能被去重成一条', { skip }, async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'two-tracks.mp4');
  const r = spawnSync(ffmpeg(), ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=5:d=4',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'aac', file]);
  a.equal(r.status, 0, String(r.stderr));
  const EC = require('../server/export-check');
  // track 1 first: a reader that keys only on file + second keeps track 0 (the silent one) and says "the source is silent too"
  const plan = EC.cleanPlan({ audio: [{ src: '/media/two-tracks.mp4', at: 0, dur: 2, audioTrack: 1 },
    { src: '/media/two-tracks.mp4', at: 0, dur: 2, audioTrack: 0 }] });
  const got = await EC.check({ ffmpeg: ffmpeg(), file, plan, resolve: () => file, silent: true, mix: null });
  a.equal(got.sound, true, 'track 1 has a tone: the silent export lost it — both entries must be read');
  a.equal(got.ok, false);
});

/* ── 界面 → 导出这一条链：提示说“导出一小段”，导出的自检计划读的就是选中的那条轨 ── */

test('界面选了哪条轨，导出的自检计划里就是哪条轨（选轨控件 → 工程 → 导出计划）', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app/app.js'), 'utf8');
  const src = app.slice(app.indexOf('function exportCheckPlan('), app.indexOf('/** An /api/export/end that failed'));
  a.ok(src.length > 500, 'exportCheckPlan found');
  const ML = require('../media-lib');
  const media = { id: 'm1', src: '/media/a.mp4', audioTracks: [{ channels: 1 }, { channels: 1 }] };
  const clip = { id: 'c1', mediaId: 'm1', kind: 'video', track: 'V1', start: 0, in: 0, duration: 2 };
  const run = new Function('mediaClips', 'clipRenders', 'activeAt', 'getMedia', 'isLocalSrc', 'evalProps',
    'clipAudioGain', 'clipEnd', 'mediaTimeAt', 'pickedTrack', 'clipSpeed',
    src + '\nreturn exportCheckPlan;')(
    () => [clip], () => true, () => true, () => media, () => true, () => ({ opacity: 1, gain: 1 }),
    () => 1, (c) => c.start + c.duration, (c, t) => t - c.start, (m) => ML.audioTrackOf(m), () => 1);
  const first = run(0, 2);
  a.deepEqual(first.audio.map((p) => p.audioTrack), [0], 'nothing picked: the first stream, the one the picker shows first');
  media.audioTrack = 1;   // what the picker writes on the media entry
  const second = run(0, 2);
  a.deepEqual(second.audio.map((p) => p.audioTrack), [1], 'the pick reaches the plan the export is checked against');
  a.equal(second.audio[0].src, '/media/a.mp4');
});
