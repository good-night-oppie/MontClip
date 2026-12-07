'use strict';
// 图片按音乐节拍自动踩点排布 (#397, spec 7390428698 V2, PG 决定 7390577339): 给一组有序图片和一段节拍
// （一段配乐检出来的，或已经算好的节拍时间序列），每张图落在相邻的节拍区间里，首尾相接、零重叠零缝隙，
// 整批写回是一次可撤销的步骤（一个 revision）。目标视频轨锁定时整批拒绝，不做一半。
// 这里的鼓点是自己合成的点击音（纯 JS，没有录音、没有 ffmpeg）：每 0.5 s 一下，6 s 共 12 下。
const test = require('node:test'), a = require('node:assert/strict');
const Beats = require('../beats'), Ops = require('../server/project-ops'), MediaLib = require('../media-lib');

/** A click track at `every` seconds: 8 ms of decaying noise after each hit, in −1…1 samples at Beats.SR. */
function clicks(len = 6, every = 0.5) {
  const x = new Float32Array(Math.round(len * Beats.SR));
  for (let t = 0; t < len; t += every) {
    const o = Math.round(t * Beats.SR);
    for (let i = 0; i < Math.round(0.008 * Beats.SR) && o + i < x.length; i++) x[o + i] = (Math.random() * 2 - 1) * Math.exp(-i / 40);
  }
  return x;
}
/** Six pictures in the bin. */
const PICS = () => Array.from({ length: 6 }, (_, i) => ({ id: `m_p${i}`, name: `p${i}.png`, kind: 'image', src: `/media/p${i}.png`, duration: 5 }));
const docWith = (over = {}) => ({
  name: 'P', width: 1920, height: 1080, fps: 30, revision: 1,
  media: PICS(), clips: [], ...over,
});

test('a click track every 0.5 s gives a beat grid on the hits', () => {
  const a1 = Beats.analyze(clicks());
  a.ok(a1.beats.length >= 10, `beats found: ${a1.beats.length}`);
  const g = Beats.grid(a1.beats, a1.bpm, 0, 6);
  a.ok(g.length >= 10, `grid: ${g.length}`);
  for (const t of g.slice(0, 8)) a.ok(Math.abs(t - Math.round(t * 2) / 2) <= 0.04, `beat ${t} sits on a 0.5 s hit`);
});

test('six pictures on the beats: each takes one beat interval, back to back, no overlap and no gap', () => {
  const g = [0, 0.5, 1, 1.5, 2, 2.5, 3];
  const doc = docWith();
  const p = Beats.imagePlan(doc, g, PICS().map((m) => m.id), {});
  a.equal(p.ops.length, 6);
  a.deepEqual(p.ops.map((o) => o.clip.mediaId), ['m_p0', 'm_p1', 'm_p2', 'm_p3', 'm_p4', 'm_p5'], 'the order is kept');
  a.deepEqual(p.ops.map((o) => o.clip.track), Array(6).fill('V1'), 'V1 by default');
  for (let i = 0; i < p.ops.length; i++) {
    const c = p.ops[i].clip;
    a.equal(c.start, g[i], `picture ${i} starts on beat ${i}`);
    a.equal(+((c.start + c.duration) * 1e6).toFixed(0) / 1e6, g[i + 1], `picture ${i} ends on the next beat`);
    a.ok(Math.abs(c.duration - 0.5) < 1e-9, `one beat long: ${c.duration}`);
    if (i) a.equal(c.start, p.ops[i - 1].clip.start + p.ops[i - 1].clip.duration, 'touching, never overlapping or leaving a hole');
  }
  a.equal(p.span, 3, 'the batch covers beat 0 → beat 6');
});

test('every: 2 gives each picture two beats; a locked target track refuses the whole batch', () => {
  const g = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6];
  const two = Beats.imagePlan(docWith(), g, PICS().map((m) => m.id), { every: 2 });
  a.equal(two.ops.length, 6);
  a.ok(two.ops.every((o) => Math.abs(o.clip.duration - 1) < 1e-9), 'two beats each');
  a.equal(two.ops[5].clip.start + two.ops[5].clip.duration, 6);
  const locked = docWith({ lockedTracks: ['V1'] });
  a.throws(() => Beats.imagePlan(locked, g, PICS().map((m) => m.id), { every: 2 }), /V1.*locked/, 'a locked track takes nothing');
  a.equal(locked.clips.length, 0, 'and nothing was half written');
  a.throws(() => Beats.imagePlan(docWith(), g, PICS().map((m) => m.id), { track: 'A1' }), /video/, 'pictures go on a video track');
});

test('too few beats, or a picture that is not a picture: refused, nothing written', () => {
  const g = [0, 0.5, 1];
  a.throws(() => Beats.imagePlan(docWith(), g, PICS().map((m) => m.id), {}), /6 pictures.*beats/, 'six pictures need six intervals');
  a.throws(() => Beats.imagePlan(docWith(), [0, 0.5, 1, 1.5, 2, 2.5, 3], ['m_p0', 'nope'], {}), /nope/, 'unknown media');
  a.throws(() => Beats.imagePlan(docWith(), [0, 0.5, 1, 1.5, 2, 2.5, 3], ['m_p0', 'm_p1', 'm_p2', 'm_p3', 'm_p4', 'm_p5'].slice(0, 2).concat(['m_p0']), {}), /twice|same/, 'the same picture twice in one batch');
  a.throws(() => Beats.imagePlan(docWith(), [0, 5, 10, 15, 20, 25, 30], PICS().map((m) => m.id), { maxDur: 3 }), /maxDur 3/, 'a beat too slow for the pictures is refused, not silently cut');
});

test('the batch is one undoable revision: applyPatch writes six clips and one revision', () => {
  const doc = docWith();
  const g = [0, 0.5, 1, 1.5, 2, 2.5, 3];
  const p = Beats.imagePlan(doc, g, PICS().map((m) => m.id), {});
  Ops.applyPatch(doc, p.ops);
  a.equal(doc.clips.length, 6);
  a.equal(doc.revision, 1, 'applyPatch itself does not bump: the caller writes one revision for the batch');
  for (const c of doc.clips) {
    a.equal(c.kind, 'image');
    a.equal(c.in, 0);
    a.ok(c.id, 'each clip has an id');
  }
});

test('montclip_beats with images: a beat list and six pictures in one call, then a locked track answers with an error', async (t) => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const { makeDataDir, startMcp, readProject } = require('./helpers');
  const doc = docWith();
  const dir = makeDataDir(t, doc);
  const mcp = startMcp(t, dir, { MONTCLIP_NO_AUTOSTART: '1' });
  await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const r = await mcp.callTool('montclip_beats', { beats: [0, 0.5, 1, 1.5, 2, 2.5, 3], images: { mediaIds: PICS().map((m) => m.id) } });
  a.equal(r.isError, false, r.text);
  const onDisk = readProject(dir);
  a.equal(onDisk.clips.length, 6, 'six clips written in one revision');
  a.equal(onDisk.revision, 2, 'revision 1 → 2 for the whole batch');
  const starts = onDisk.clips.map((c) => c.start).sort((x, y) => x - y);
  a.deepEqual(starts, [0, 0.5, 1, 1.5, 2, 2.5]);
  const lockedDoc = { ...readProject(dir), lockedTracks: ['V1'] };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(lockedDoc, null, 2));
  const bad = await mcp.callTool('montclip_beats', { beats: [0, 0.5, 1, 1.5, 2, 2.5, 3], images: { mediaIds: PICS().map((m) => m.id) } });
  a.equal(bad.isError, true);
  a.match(bad.text, /locked/);
  a.equal(readProject(dir).clips.length, 6, 'the locked track took nothing new');
});

/* ── #425 评审：节拍时钟必须带上 music clip 的入点（server/mcp-server.js 的 src0） ── */
const fs2 = require('node:fs'), path2 = require('node:path'), FF = require('../server/ffmpeg-path');
const skipFf = !FF.resolveTool('ffmpeg').ok && "MontClip's ffmpeg is not in vendor/ (node desktop/fetch-ffmpeg.cjs)";
/** A 16-bit mono WAV of clicks every 0.5 s — the drum track the tool listens to (no recording, no model). */
function writeClicks(file, len = 20, rate = 16000, every = 0.5) {
  const n = Math.round(len * rate), data = Buffer.alloc(n * 2);
  for (let t = 0; t < len; t += every) {
    const o = Math.round(t * rate);
    for (let i = 0; i < Math.round(0.008 * rate) && o + i < n; i++) {
      const v = Math.round((Math.random() * 2 - 1) * Math.exp(-i / (0.0015 * rate)) * 32000);
      data.writeInt16LE(Math.max(-32768, Math.min(32767, v)), (o + i) * 2);
    }
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  fs2.writeFileSync(file, Buffer.concat([h, data]));
  return file;
}

test('montclip_beats {images}: a music clip that starts 3.37 s in — the grid is on the timeline clock, not the clip\'s own (#425)', { skip: skipFf }, async (t) => {
  const { makeDataDir, startMcp, readProject } = require('./helpers');
  const music = { id: 'm_music', name: 'clicks.wav', kind: 'audio', src: '/media/clicks.wav', duration: 20 };
  const dir = makeDataDir(t, docWith({
    media: [...PICS(), music],
    clips: [{ id: 'c_music', mediaId: 'm_music', kind: 'audio', track: 'A1', start: 0, in: 3.37, duration: 5, props: {} }],
  }));
  fs2.mkdirSync(path2.join(dir, 'media'), { recursive: true });
  writeClicks(path2.join(dir, 'media', 'clicks.wav'));
  const mcp = startMcp(t, dir, { MONTCLIP_NO_AUTOSTART: '1' });
  await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const r = await mcp.callTool('montclip_beats', { clipId: 'c_music', images: { mediaIds: ['m_p0', 'm_p1', 'm_p2'] } });
  a.equal(r.isError, false, r.text);
  const pics = readProject(dir).clips.filter((c) => c.kind === 'image').sort((x, y) => x.start - y.start);
  a.equal(pics.length, 3);
  // a picture at timeline t plays file time t + in: that is where the click has to be (the timeline clock, #425)
  for (const c of pics) {
    const fileT = c.start + 3.37, off = Math.abs(fileT - Math.round(fileT * 2) / 2);
    a.ok(off <= 0.05, `picture at ${c.start} s plays file time ${fileT.toFixed(3)} s, which is ${(off * 1000).toFixed(0)} ms off a 0.5 s click`);
  }
  a.ok(pics[1].start - pics[0].start > 0.4 && pics[1].start - pics[0].start < 0.6, 'one click per picture');
});
