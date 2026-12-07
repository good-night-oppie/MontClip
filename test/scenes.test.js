'use strict';
// montclip.scenes (#395): the multi-sequence project as one lossless integer-tick document.
// V1 — a cut in 23.976 / 24 / 25 / 29.97 / 30 / 59.94 / 60 fps, hours long, exported, imported and
//      exported again: the ticks are identical to the tick, in every sequence.
// V2 — no `main` sequence, unknown extension fields, prototype pollution, a mediaId that is not there.
// V3 — the format reads and writes no third-party project format (a source check), and the REST + MCP
//      surfaces agree with it.
const { test } = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const S = require('../scenes');
const Seq = require('../sequences');
const TOOLS = require('../server/mcp-tools');
const { makeDataDir, startServer, readProject } = require('./helpers');

const clone = (v) => JSON.parse(JSON.stringify(v));
const RATES = [
  { name: '23.976', project: 23.976, rate: '24000/1001', per: 5005 },
  { name: '24', project: 24, rate: 24, per: 5000 },
  { name: '25', project: 25, rate: 25, per: 4800 },
  { name: '29.97', project: 29.97, rate: '30000/1001', per: 4004 },
  { name: '30', project: 30, rate: 30, per: 4000 },
  { name: '59.94', project: 59.94, rate: '60000/1001', per: 2002 },
  { name: '60', project: 60, rate: 60, per: 2000 },
];

test('the time contract: 120000 ticks a second and whole ticks per common frame', () => {
  a.equal(S.TICKS_PER_SECOND, 120000);
  for (const r of RATES) a.equal(S.ticksPerFrame(r.rate), r.per, r.name);
  a.equal(S.frameTicks(1, '30000/1001'), 4004);
  a.equal(S.frameTicks(1, '60000/1001'), 2002);
  a.equal(S.frameTicks(30000, '30000/1001'), 120120000);   // 30000 frames = 1001 s
  a.equal(S.frameOf(4004, '30000/1001').frame, 1);
  a.equal(S.frameOf(4003, '30000/1001').onFrame, false);
  // the decimal 29.97 is not 30000/1001 and has no whole ticks per frame: refused, not guessed
  a.equal(S.ticksPerFrame(29.97), null);
  a.throws(() => S.frameTicks(1, 29.97), /rational/);
  // seconds → ticks → seconds is the identity on the tick
  for (const t of [0, 1, 4004, 120000, 123456789, 12960000000]) a.equal(S.toTicks(S.fromTicks(t)), t);
  a.throws(() => S.toTicks(NaN), /finite/);
  a.throws(() => S.fromTicks(1.5), /safe integer/);
});

test('V1: hours of cuts in every common frame rate survive export → import → export tick for tick', () => {
  for (const r of RATES) {
    a.equal(S.ticksPerFrame(r.rate), r.per);
    // 3 hours of cuts at frame boundaries, both near the start and near the end of the recording
    const frames = [0, 1, 479, 7199, 10791, Math.round(3 * 3600 * r.project) - 1];
    const doc = {
      revision: 7, name: `long ${r.name}`, fps: r.project, width: 1920, height: 1080,
      media: [
        { id: 'm_a', name: 'a.mp4', kind: 'video', src: '/media/a.mp4', duration: 3 * 3600, size: 12, sha256: 'aa' },
        { id: 'm_a2', name: 'a.mp4', kind: 'video', src: '/media/a2.mp4', duration: 3 * 3600, size: 13, sha256: 'bb' },
      ],
      clips: frames.map((f, i) => ({ id: 'c' + i, kind: 'video', track: 'V1', mediaId: i % 2 ? 'm_a2' : 'm_a',
        start: S.fromTicks(S.frameTicks(f, r.rate)), in: 0, duration: S.fromTicks(S.frameTicks(1, r.rate) * 2) })),
      markers: [{ t: S.fromTicks(S.frameTicks(10, r.rate)), label: 'cue' }],
      inPoint: S.fromTicks(S.frameTicks(1, r.rate)), outPoint: S.fromTicks(S.frameTicks(3, r.rate)),
      sequences: [
        { id: 'main', name: 'Main' },
        { id: 'highlights', name: 'Highlights', width: 1080, height: 1920, fps: r.project,
          clips: frames.map((f, i) => ({ id: 'h' + i, kind: 'video', mediaId: 'm_a',
            start: S.fromTicks(S.frameTicks(f, r.rate)), in: 0, duration: S.fromTicks(S.frameTicks(1, r.rate)) })) },
      ],
    };
    const once = S.exportScenes(doc);
    const back = S.importScenes(clone(once));
    const twice = S.exportScenes(back.document);
    a.deepEqual(twice.sequences, once.sequences, `${r.name}: ticks unchanged through a round trip`);
    a.deepEqual(twice.media, once.media, `${r.name}: media unchanged`);
    for (const seq of once.sequences) {
      a.equal(seq.durationTicks, S.lengthTicks(seq.clips), `${r.name}/${seq.id}: exact length`);
      for (const c of seq.clips) {
        a.ok(Number.isSafeInteger(c.startTicks) && Number.isSafeInteger(c.durationTicks), `${r.name}: safe integers`);
        a.equal(S.frameOf(c.startTicks, r.rate).onFrame, true, `${r.name}: the cut is on a frame boundary`);
      }
    }
    // cross-sequence: the same frame number is the same tick in every sequence
    const main = once.sequences.find((s) => s.id === 'main').clips.map((c) => c.startTicks);
    const hi = once.sequences.find((s) => s.id === 'highlights').clips.map((c) => c.startTicks);
    a.deepEqual(hi, main, `${r.name}: the same frame lands on the same tick in both sequences`);
    // and the seconds the editor sees are within a sub-microsecond of the exact time
    for (const c of once.sequences[0].clips) a.ok(Math.abs(c.startTicks / 120000 - S.fromTicks(c.startTicks)) < 1e-9);
  }
});

test('V2: a package without `main` gets an empty main first, and the open sequence points at a real one', () => {
  const pkg = {
    schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'gone', media: [],
    sequences: [{ id: 'clips', name: 'Clips', clips: [{ id: 'c1', kind: 'text', text: 'hi', startTicks: 4004, durationTicks: 8008 }] }],
  };
  const out = S.importScenes(clone(pkg));
  a.equal(out.addedMain, true);
  a.deepEqual(out.document.sequences.map((s) => s.id), ['main', 'clips']);
  a.equal(out.document.sequence, 'main');
  a.deepEqual(out.document.clips, []);
  a.equal(S.toTicks(out.sequences.find((s) => s.id === 'clips').duration), 12012);   // 0.1001 s, exactly on the tick
  // exporting it again carries main and the same ticks
  const again = S.exportScenes(out.document);
  a.equal(again.sequences[0].id, 'main');
  a.equal(again.sequences[1].clips[0].startTicks, 4004);
});

test('V2: unknown extension fields survive import → edit → export at every level', () => {
  const doc = {
    revision: 2, name: 'ext', fps: 30, width: 1280, height: 720,
    media: [{ id: 'm1', name: 'a.mp4', kind: 'video', duration: 5, size: 1, sha256: 'f'.repeat(64), myMediaExt: { keep: [1, 2] } }],
    clips: [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, in: 0, duration: 2, myClipExt: { note: 'keep me' } }],
    markers: [{ t: 1, label: 'm', myMarkerExt: 'x' }],
    sequences: [{ id: 'main', name: 'Main' }, { id: 'v', name: 'V', clips: [{ id: 'c2', kind: 'text', text: 't', start: 0, duration: 1, myClipExt: 7 }], mySeqExt: { a: 1 } }],
    myProjectExt: { vendor: 'ours' },
  };
  const once = S.exportScenes(doc);
  const back = S.importScenes(clone(once));
  const twice = S.exportScenes(back.document);
  a.deepEqual(twice, once);
  a.deepEqual(twice.media[0].myMediaExt, { keep: [1, 2] });
  a.equal(twice.sequences.find((s) => s.id === 'v').mySeqExt.a, 1);
  a.equal(twice.sequences[0].clips[0].myClipExt.note, 'keep me');
  a.equal(twice.sequences[0].markers[0].myMarkerExt, 'x');
  a.deepEqual(twice.project.myProjectExt, { vendor: 'ours' });
  // and the edit in between keeps it too: a clip added to the reopened project
  back.document.clips.push({ id: 'new', kind: 'text', text: 'n', start: 1, duration: 1 });
  a.equal(S.exportScenes(back.document).sequences[0].clips[0].myClipExt.note, 'keep me');
});

test('V2 (review 1): a sequence carries its in/out points as ticks only, never both', () => {
  const doc = { fps: 30, width: 1280, height: 720, media: [], clips: [], inPoint: 1.5, outPoint: 4.25 };
  const pkg = S.exportScenes(doc);
  const seq = pkg.sequences[0];
  a.equal(seq.inPointTicks, 180000);
  a.equal(seq.outPointTicks, 510000);
  a.equal('inPoint' in seq, false, 'no seconds next to the tick');
  a.equal('outPoint' in seq, false);
  a.deepEqual(S.exportScenes(S.importScenes(clone(pkg)).document).sequences, pkg.sequences);
});

test('V2 (review 2): startTicks without durationTicks is refused, never imported as a zero-length clip', () => {
  const pkg = () => ({ schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'main', media: [],
    sequences: [{ id: 'main', name: 'Main', clips: [{ id: 'c1', kind: 'text', text: 't', startTicks: 600000 }] }] });
  a.throws(() => S.importScenes(pkg()), /durationTicks/, 'a clip is never imported without a length');
  const ok = pkg();
  ok.sequences[0].clips[0].durationTicks = 240000;
  a.doesNotThrow(() => S.importScenes(ok));
  // durationTicks alone is still fine: the clip starts at 0
  const onlyDuration = pkg();
  delete onlyDuration.sequences[0].clips[0].startTicks;
  onlyDuration.sequences[0].clips[0].durationTicks = 240000;
  a.deepEqual(S.importScenes(onlyDuration).document.clips[0].start, 0);
});

test('V2 (review 3): a project with a negative time is refused at export, not written as a package its own importer rejects', () => {
  const doc = (clip) => ({ fps: 30, media: [{ id: 'm1', name: 'a.mp4', kind: 'video', duration: 4 }], clips: [clip], sequence: 'main', sequences: [{ id: 'main', name: 'Main' }] });
  const bad = doc({ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, in: -0.25, duration: 2 });
  a.throws(() => S.exportScenes(bad), (e) => e.code === 'NEGATIVE_TIME' && /negative/.test(e.message));
  // every place a time is written refuses one too
  a.throws(() => S.exportScenes(doc({ id: 'c1', kind: 'video', mediaId: 'm1', start: -1, duration: 2 })), /negative/);
  a.throws(() => S.exportScenes(doc({ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, duration: -2 })), /negative/);
  a.throws(() => S.exportScenes({ ...doc({ id: 'c1', kind: 'text', start: 0, duration: 1 }), inPoint: -0.5 }), /negative/);
  a.throws(() => S.exportScenes({ ...doc({ id: 'c1', kind: 'text', start: 0, duration: 1 }), markers: [{ t: -1 }] }), /negative/);
  // and what exports is importable again
  const good = doc({ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, in: 0, duration: 2 });
  a.doesNotThrow(() => S.importScenes(clone(S.exportScenes(good))));
});

test('V2 (review 4): a package keeps its `extensions` bag through export → import → export', () => {
  const pkg = {
    schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'main', media: [],
    sequences: [{ id: 'main', name: 'Main', clips: [] }],
    project: { name: 'ext' },
    extensions: { clipPlugin: { version: 3 }, vendorNote: 'ours' },
    someTopLevelExtra: { kept: true },
  };
  const back = S.importScenes(clone(pkg));
  const again = S.exportScenes(back.document);
  a.deepEqual(again.extensions.clipPlugin, { version: 3 }, 'the bag is written back');
  a.deepEqual(again.extensions.vendorNote, 'ours');
  a.deepEqual(again.extensions.someTopLevelExtra, { kept: true }, 'an unknown top-level key becomes an extension, never lost');
  a.equal(back.document.someTopLevelExtra, undefined, 'and is not spliced into the project as a second copy');
  a.deepEqual(S.exportScenes(S.importScenes(clone(again)).document).extensions, again.extensions);
  // a project without a bag writes none
  a.equal('extensions' in S.exportScenes({ fps: 30, clips: [], sequences: [{ id: 'main', name: 'Main' }] }), false);
});

test('V2 (review 5): a marker is placed by tTicks only — a seconds value is refused on import', () => {
  const base = (marker) => ({ schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'main', media: [],
    sequences: [{ id: 'main', name: 'Main', clips: [], markers: [marker] }] });
  a.throws(() => S.importScenes(base({ t: 1.5, label: 'x' })), /tTicks/, 'seconds alone are refused');
  a.throws(() => S.importScenes(base({ tTicks: 180000, t: 1.5, label: 'x' })), /tTicks only/, 'both is a second truth, refused');
  const ok = S.importScenes(base({ tTicks: 180000, label: 'x' }));
  a.equal(ok.document.markers[0].t, 1.5);
  a.equal('tTicks' in ok.document.markers[0], false);
  a.deepEqual(S.exportScenes(ok.document).sequences[0].markers, [{ label: 'x', tTicks: 180000 }]);
});

test('V2: __proto__ / constructor / prototype are refused, not merged into an object', () => {
  const base = { schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'main', media: [], sequences: [{ id: 'main', name: 'Main', clips: [] }] };
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const bad = JSON.parse(JSON.stringify(base));
    Object.defineProperty(bad, key, { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
    a.throws(() => S.importScenes(bad), (e) => e.code === 'PROTOTYPE_KEY', key);
  }
  a.equal({}.polluted, undefined);
  // nested too, inside a clip
  const nested = clone(base);
  nested.sequences[0].clips = [{ id: 'c', kind: 'text', startTicks: 0, durationTicks: 1 }];
  const inner = JSON.parse(JSON.stringify(nested.sequences[0].clips[0]));
  Object.defineProperty(nested.sequences[0].clips[0], '__proto__', { value: {}, enumerable: true, configurable: true, writable: true });
  a.throws(() => S.importScenes(nested), (e) => e.code === 'PROTOTYPE_KEY');
  a.equal(inner.id, 'c');
});

test('V2: seconds in a clip, an unknown mediaId, a wrong schema and a wrong tick rate are refused', () => {
  const good = { schema: 'montclip.scenes', version: 1, ticksPerSecond: 120000, activeSequenceId: 'main', media: [{ id: 'm1', name: 'a.mp4', kind: 'video', durationTicks: 120000 }], sequences: [{ id: 'main', name: 'Main', clips: [{ id: 'c', kind: 'video', mediaId: 'm1', startTicks: 0, durationTicks: 120000 }] }] };
  a.doesNotThrow(() => S.importScenes(clone(good)));
  const seconds = clone(good); seconds.sequences[0].clips[0] = { id: 'c', kind: 'video', mediaId: 'm1', start: 0, duration: 1 };
  a.throws(() => S.importScenes(seconds), /ticks/);
  const missing = clone(good); missing.sequences[0].clips[0].mediaId = 'nope';
  a.throws(() => S.importScenes(missing), /unknown mediaId/);
  const schema = clone(good); schema.schema = 'other.scenes';
  a.throws(() => S.importScenes(schema), /schema/);
  const ticks = clone(good); ticks.ticksPerSecond = 1000;
  a.throws(() => S.importScenes(ticks), /ticksPerSecond/);
  const version = clone(good); version.version = 2;
  a.throws(() => S.importScenes(version), /version/);
});

test('V3: the format is our own — no third-party project format name or version anywhere in it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scenes.js'), 'utf8');
  const banned = /\b(capcut|jianying|剪映|draft_content|draft_info|premiere|fcpxml|final cut|resolve|otio|kdenlive)\b/i;
  const hit = src.split('\n').filter((l) => banned.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
  a.deepEqual(hit, [], 'no third-party project format is named or read');
  a.ok(!/require\(/.test(src.replace(/require\("\.\/sequences"\)/, '')), 'no other module reads a project format');
});

test('V3: sequences report every sequence\'s exact length, recomputed from its clips', () => {
  const doc = { fps: 30, clips: [{ id: 'c1', start: 0.1, duration: 2.2 }], sequence: 'seq_b',
    sequences: [{ id: 'seq_a', name: 'A', clips: [{ id: 'x', start: 0, duration: 1 }, { id: 'y', start: 3.5, duration: 0.25 }] }, { id: 'seq_b', name: 'B' }] };
  const d = Seq.durations(doc);
  a.deepEqual(d, [{ id: 'seq_a', name: 'A', clips: 2, duration: 3.75 }, { id: 'seq_b', name: 'B', clips: 1, duration: 0.1 + 2.2 }]);
  a.equal(Seq.durationOf(doc, 'seq_a'), 3.75);
});

test('V3: GET /api/scenes exports, POST /api/scenes imports with a baseRevision guard', async (t) => {
  const dir = makeDataDir(t);
  const s = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: '1', MONTCLIP_NO_AUTOSTART: '1' });
  const get = async (p) => (await fetch(s.base + p)).json();
  const post = async (p, body, headers) => {
    const r = await fetch(s.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const pkg = await get('/api/scenes');
  a.equal(pkg.schema, 'montclip.scenes');
  a.equal(pkg.ticksPerSecond, 120000);
  a.equal(pkg.sequences[0].clips[0].startTicks, 0);
  a.equal(pkg.sequences[0].clips[0].durationTicks, 600000);
  const before = readProject(dir).revision;

  // the package imports back as the open project, one revision on
  pkg.sequences[0].clips[0].durationTicks = 240000;   // 2 s at the tick
  const ok = await post('/api/scenes', pkg, { 'x-montclip-base-revision': String(before) });
  a.equal(ok.status, 200, JSON.stringify(ok.body));
  a.equal(ok.body.revision, before + 1);
  const after = readProject(dir);
  a.equal(after.revision, before + 1);
  a.equal(after.clips[0].duration, 2);

  // the same baseRevision again: refused, nothing written
  const stale = await post('/api/scenes', pkg, { 'x-montclip-base-revision': String(before) });
  a.equal(stale.status, 409);
  a.equal(stale.body.code, 'CONFLICT');
  a.equal(readProject(dir).revision, before + 1);

  // prototype pollution over HTTP is refused with its own code
  const bad = JSON.parse(JSON.stringify(pkg));
  Object.defineProperty(bad, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
  const refused = await post('/api/scenes', bad);
  a.equal(refused.status, 400);
  a.equal(refused.body.code, 'PROTOTYPE_KEY');
  a.equal(readProject(dir).revision, before + 1);
});

test('V3: a 7-sequence project keeps every cut point through save, import and a server restart', async (t) => {
  // the same independent table as scripts/verify-scenes-ticks.cjs: whole ticks a frame, from the rate's fraction
  const RATES = [
    { name: '24', num: 24, den: 1, per: 5000, project: 24 },
    { name: '25', num: 25, den: 1, per: 4800, project: 25 },
    { name: '30', num: 30, den: 1, per: 4000, project: 30 },
    { name: '30000/1001', num: 30000, den: 1001, per: 4004, project: 29.97 },
    { name: '60000/1001', num: 60000, den: 1001, per: 2002, project: 59.94 },
  ];
  for (const r of RATES) a.equal(BigInt(120000) * BigInt(r.den) / BigInt(r.num), BigInt(r.per), `${r.name}: the table is the rate's own fraction`);
  const seqId = (r) => 'seq_' + r.name.replace(/[^0-9]/g, '_');
  const secs = (frame, per) => Number(BigInt(frame) * BigInt(per)) / 120000;   // plain arithmetic, not toTicks
  const frames = [0, 1, 2, 240, 241, 3600];                                     // 0, 1, adjacent, and an hour in
  const doc = {
    revision: 1, name: 'save and reopen', fps: 30, width: 1920, height: 1080,
    media: [{ id: 'm_a', name: 'a.mp4', kind: 'video', src: '/media/a.mp4', duration: 3600, size: 11, sha256: 'aa' }],
    clips: frames.map((f, i) => ({ id: 'c' + i, kind: 'video', track: 'V1', mediaId: 'm_a', start: secs(f, 4000), in: 0, duration: secs(2, 4000) })),
    sequences: [
      { id: 'main', name: 'Main' },
      { id: 'highlights', name: 'Highlights', width: 1080, height: 1920, fps: 30,
        clips: frames.map((f, i) => ({ id: 'h' + i, kind: 'video', mediaId: 'm_a', start: secs(f, 4000), in: 0, duration: secs(1, 4000) })) },
      ...RATES.map((r) => ({ id: seqId(r), name: `Rate ${r.name}`, fps: r.project,
        clips: frames.map((f, i) => ({ id: `${seqId(r)}_${i}`, kind: 'video', mediaId: 'm_a', start: secs(f, r.per), in: 0, duration: secs(1, r.per) })) })),
    ],
  };
  const dir = makeDataDir(t, doc);
  const env = { MONTCLIP_NO_FS_WATCH: '1', MONTCLIP_NO_AUTOSTART: '1' };
  const ticks = (pkg) => pkg.sequences.map((x) => [x.id, (x.clips || []).map((c) => c.startTicks), x.durationTicks]);
  const get = async (s) => (await fetch(s.base + '/api/scenes')).json();
  const post = async (s, body, base) => {
    const r = await fetch(s.base + '/api/scenes', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-montclip-base-revision': String(base) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };

  const s1 = await startServer(t, dir, env);
  const first = await get(s1);
  a.equal(first.sequences.length, 7, '7 sequences in the package');
  // independent ticks, from the table above
  frames.forEach((f, i) => a.equal(first.sequences[0].clips[i].startTicks, f * 4000, `main frame ${f}`));
  for (const r of RATES) {
    const seq = first.sequences.find((x) => x.id === seqId(r));
    frames.forEach((f, i) => a.equal(seq.clips[i].startTicks, f * r.per, `${r.name} frame ${f}`));
  }
  a.deepEqual(first.sequences.find((x) => x.id === 'main').clips.map((c) => c.startTicks),
    first.sequences.find((x) => x.id === 'highlights').clips.map((c) => c.startTicks), 'the same frame is the same tick in both');

  // save it back as the package: one revision on, then the same ticks
  const saved = await post(s1, first, 1);
  a.equal(saved.status, 200, JSON.stringify(saved.body));
  const second = await get(s1);
  a.deepEqual(ticks(second), ticks(first), 'export → import → export keeps every cut point');

  // stop the server and reopen the same data folder
  await s1.stop();
  const s2 = await startServer(t, dir, env);
  const third = await get(s2);
  a.deepEqual(ticks(third), ticks(first), 'after a restart the ticks are unchanged');
});

test('V3: the MCP tool is declared, and the manual lists it', () => {
  const tool = TOOLS.find((x) => x.name === 'montclip_scenes');
  a.ok(tool, 'montclip_scenes is an MCP tool');
  a.deepEqual(tool.inputSchema.properties.action.enum, ['export', 'import']);
  a.equal(tool.inputSchema.properties.scenes.type, 'object');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  a.ok(manifest.tools.some((x) => x.name === 'montclip_scenes'), 'manifest.json lists it');
  const caps = require('../capabilities');
  a.equal(caps.riskOf('montclip_scenes'), 'sensitive');
  const manual = fs.readFileSync(path.join(__dirname, '..', 'CLAUDE.md'), 'utf8');
  a.ok(manual.includes('montclip_scenes'), 'CLAUDE.md names it');
  a.ok(manual.includes('montclip.scenes'), 'CLAUDE.md describes the package');
});
