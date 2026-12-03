'use strict';
// #283 — from a long recording to the first exported slice, one path to the end (JJ's spec v2 6929555504, PG 6930012347,
// VV / JJ's interaction and words 6785777636 / 6785825413). The pure pieces are in auto-slices.js; this file checks them
// and runs the page's own search and placing code (cut out of app/app.js) with the page stubbed. E1–E5 are the spec's
// own checks; what needs a real window and a real export (E1's file, E3 on the real undo stack) is in the PR's run record.
const { test } = require('node:test'), a = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm'), crypto = require('node:crypto');
const A = require('../auto-slices'), H = require('../app/highlight-candidates'), V = require('../ui-preferences'), D = require('../desktop/export-downloads'), C = require('../captions');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const zh = (k, v) => V.t('zh-CN', 'own.' + k, v), en = (k, v) => V.t('en', 'own.' + k, v);
const APP = read('app/app.js');
const fnSrc = (name) => { const i = APP.search(new RegExp('^(async )?function ' + name + '\\(', 'm')); a.ok(i >= 0, name); return APP.slice(i, APP.indexOf('\n}\n', i) + 2); };

// a 15-minute synthetic recording: quiet talk, and two PK rounds far louder than it — 135 s and 100 s, each longer than
// the highlight engine's 45 s pieces
const DUR = 900, STEP = 0.5;
function recording() {
  const values = new Array(DUR / STEP).fill(-80), put = (f, t, db) => { for (let i = f / STEP; i < t / STEP; i++) values[i] = db; };
  put(10, 60, -34); put(100, 235, -14); put(300, 360, -34); put(400, 500, -13); put(600, 860, -34);
  return { step: STEP, values };
}
const PK = [[100, 235], [400, 500]];
function found() {
  const loudness = recording(), highlights = H.candidates({ duration: DUR, sentences: [], loudness, danmaku: [] });
  return { loudness, highlights, r: A.build({ recordings: [{ mediaId: 'm1', duration: DUR, songs: [], loudness, highlights }], kind: 'chat', count: 5 }) };
}

// renderTranscript as the page has it, from its first line to the line where it starts painting (the lookups it makes)
function redrawHead() { const s = fnSrc('renderTranscript'), i = s.indexOf('  paintTranscribeBusy();'); a.ok(i > 0 && /loadTranscript\(src\)\.then\(\(\) => renderTranscript\(true\)\)/.test(s.slice(0, i))); return s.slice(0, i) + '}'; }
/* The page's own search, run as it is: autoRun cut out of app/app.js, the page around it stubbed. fetch is a spy that
   answers as the editor's own server does. */
function runSearch({ subMode = 'local', kind = 'auto', host = '127.0.0.1', rec = null, dur = DUR } = {}) {
  const loudness = rec || recording(), asked = [], st = { picked: new Set(['m1']), subs: true, kind, count: 5, len: 'song', run: null, step: 'start', hist: [], histKept: [], recs: [], clips: [] };
  const project = { clips: [], media: [{ id: 'm1', src: '/media/rec.mp4', name: 'rec.mp4', duration: dur }] }, before = JSON.stringify(project);
  const toasts = []; let transcribed = false;
  const box = { MontClipAutoSlices: A, MontClipHighlightCandidates: H, project, console: { warn() { } }, JSON, Object, Error, Math, Promise, Set, encodeURIComponent,
    performance: { now: () => 0 }, setInterval: () => 1, clearInterval() { }, setTimeout: (f) => { f(); return 0; },
    AUTO: { el: { open: true, querySelector: () => null } }, $: () => null, uiText: (k) => k, autoToast: (m) => toasts.push(m), autoSlicesNotify() { }, autoWaitPaint() { }, autoMask: (x) => String(x),
    autoState: () => st, autoRecordings: () => project.media, autoRender: (step) => { st.step = step; }, autoSubMode: () => subMode, autoDanmaku: () => [],
    // the transcript and the transcription are the page's own functions too (QQ on #389): only what they draw is stubbed
    location: { hostname: host }, Map, MediaLib: { audioTrackOf: () => 0 }, transcriptCache: new Map(), transcriptGen: 0, MontClipTranscribe: { validate: (d) => d },
    transcribeAvailable: () => true, trState: { busy: null, open: true, built: true }, paintTranscribeBusy() { }, paintAsrStatus() { }, transcribeSettings: () => ({}),
    // the Transcript panel is open and the timeline has a second recording, B, whose transcript is not cached yet: the
    // panel's own redraw asks for it (QQ on #389). renderTranscript is the page's own, up to where it starts painting.
    els: { transcriptPage: {} }, transcriptGroups: () => [[{ mediaId: 'mB' }]], getMedia: () => ({ src: '/media/b.mp4' }), srcAudioKey: (src) => src,
    asrState: { status: null, asking: null },   // the status asked after a transcription is the page's own loadAsrStatus too
    autoApplyKept: async (clips) => clips,
    fetch: async (url, init) => { asked.push({ url: String(url), method: (init && init.method) || 'GET', redirect: init && init.redirect });
      if (String(url) === '/api/asr/status') return { ok: true, json: async () => ({ engine: { ready: true }, vad: { ready: true }, asr: { ready: true } }) };
      if (String(url).startsWith('/api/asr/transcribe')) { transcribed = true; return { ok: true, json: async () => ({}) }; }
      if (String(url).startsWith('/api/transcript?')) return { ok: true, json: async () => ({ transcript: transcribed ? { words: [['好', 1, 1.2]] } : null }) };
      if (String(url).startsWith('/api/signals/loudness')) return { ok: true, json: async () => loudness };
      if (String(url).startsWith('/api/songs?')) return { ok: true, json: async () => ({ state: 'done', songs: [], done: 1, total: 1 }) };
      return { ok: true, json: async () => ({}) }; } };
  vm.createContext(box);
  vm.runInContext(['ownFetch', 'loadTranscript', 'loadAsrStatus', 'transcribeFile', 'transcribeSrcs', 'autoRunsHere', 'autoRun'].map(fnSrc).join('\n') + '\n' + redrawHead(), box);
  return { st, asked, project, before, toasts, here: () => vm.runInContext('autoRunsHere(autoState())', box), go: () => vm.runInContext('autoRun()', box) };
}

test('1 one entry: an empty timeline with a recording in shows one primary button that opens the search', () => {
  const html = read('index.html'), i = html.indexOf('id="firstSliceCta"');
  a.ok(i > html.indexOf('<div class="timeline">') && i < html.indexOf('id="trackHeaders"'), 'on the timeline itself');
  a.match(html, /id="firstSliceCta" hidden>\s*<button type="button" class="btn primary" id="btnFindClips" data-i18n="own\.fs-find">/);
  a.equal(zh('fs-find'), '✨ 帮我找片段'); a.equal(en('fs-find'), '✨ Find clips for me');
  const fn = fnSrc('renderFirstSliceCta');
  a.match(fn, /!project\.clips\.length/, 'only while the timeline is empty'); a.match(fn, /autoRecordings\(\)\.length > 0/, 'only once a recording is in');
  a.match(APP, /\$\("btnFindClips"\)\?\.addEventListener\("click", \(\) => openAutoSlices\(\)\);/);
  a.match(read('style.css'), /\.first-slice-cta\[hidden\] \{ display: none; \}/);
});

test('2 the steps: 「第 n 步，共 total 步：name」 follows the page, forward and back', () => {
  a.deepEqual(A.STEPS, ['start', 'run', 'review', 'done']);
  a.deepEqual(A.STEPS.map((s) => A.stepLine(s).n), [1, 2, 3, 4]);
  const line = (s, t) => { const l = A.stepLine(s); return t('as-stepline', { n: l.n, total: l.total, name: t(l.key) }); };
  a.equal(line('run', zh), '第 2 步，共 4 步：找高光'); a.equal(line('review', zh), '第 3 步，共 4 步：看一遍');
  a.equal(line('start', zh), '第 1 步，共 4 步：选录像', 'back to the first page: 1 again');
  a.equal(line('run', en), 'Step 2 of 4: ' + en('as-step-run'));
  a.match(fnSrc('autoRender'), /MontClipAutoSlices\.stepLine\(step\)[\s\S]*line\.textContent = uiText\("own\.as-stepline"/, 'drawn on every page change');
});

test('2 how long is left: estimating first, minutes rounded up, a number that does not jump about', () => {
  let e = A.eta(0);
  a.deepEqual(e.update(5, 0.5), { kind: 'estimating' }, 'the first 10 s');
  e = A.eta(0); a.deepEqual(e.update(20, 0.02), { kind: 'estimating' }, 'under 3 %');
  e = A.eta(0);
  a.deepEqual(e.update(10, 0.10), { kind: 'left', seconds: 90 });
  a.deepEqual(e.update(12, 0.12), { kind: 'left', seconds: 90 }, 'at most one change every 5 s');
  a.equal(e.update(15, 0.15).seconds, 85);
  a.equal(e.update(20, 0.19).seconds, 80, 'a little slower: the number keeps counting down, it does not creep up');
  const up = e.update(25, 0.195).seconds; a.ok(up > 80 * 1.2, 'more than 20 % above the one shown: now it goes up (' + up + ')');
  a.deepEqual(e.update(56, 0.195), { kind: 'slow' }, 'nothing moved for 30 s');
  a.deepEqual(A.eta(100).update(125, null), { kind: 'used', seconds: 25 }, 'no percentage: the seconds so far, never a made-up rest');
  const w = (r) => { const x = A.etaWords(r); return zh(x.key, x.vars); }, we = (r) => { const x = A.etaWords(r); return en(x.key, x.vars); };
  a.equal(w({ kind: 'estimating' }), '正在估算还要多久…'); a.equal(w({ kind: 'slow' }), '还在处理，这一步比较慢');
  a.equal(w({ kind: 'left', seconds: 59 }), '不到 1 分钟'); a.equal(w({ kind: 'left', seconds: 60 }), '大约还要 1 分钟');
  a.equal(w({ kind: 'left', seconds: 421 }), '大约还要 8 分钟', 'rounded up'); a.equal(w({ kind: 'left', seconds: 4200 }), '大约还要 1 小时 10 分');
  a.equal(w({ kind: 'used', seconds: 25.9 }), '已用 25 秒'); a.equal(w({ kind: 'used', seconds: 185 }), '已用 3 分钟'); a.equal(w({ kind: 'used', seconds: 4200 }), '已用 1 小时 10 分');
  a.equal(we({ kind: 'left', seconds: 421 }), 'about 8 min left'); a.equal(we({ kind: 'left', seconds: 30 }), 'Less than 1 min left'); a.equal(we({ kind: 'used', seconds: 25 }), '25 s so far');
  a.equal(zh('wait-line', { action: zh('wait-act-import'), pct: 37, rest: w({ kind: 'left', seconds: 480 }) }), '导入录像 37% · 大约还要 8 分钟');
  a.equal(en('wait-line', { action: en('wait-act-import'), pct: 37, rest: we({ kind: 'left', seconds: 480 }) }), 'Importing 37% · about 8 min left');
  a.deepEqual(['find', 'export'].map((k) => zh('wait-act-' + k)), ['找片段', '导出']);
});

test('2 the waits that show it: import, the search, export (the progress window and the queue); a narrow top bar keeps 「⬇ 37%」', () => {
  a.match(fnSrc('importingRest'), /it\.eta\.update\(/); a.match(fnSrc('importingHtml'), /data-importing-rest/);
  a.match(fnSrc('autoRunHtml'), /data-as-wait role="status">\$\{escapeHtml\(autoWaitText\(r\)\)\}/);
  a.match(fnSrc('renderQueueProgress'), /st\.textContent = exportWaitText\(q, q\.progress\)/);
  const b = fnSrc('renderBgExport');
  a.match(b, /b\.dataset\.exportShort = j\.hasProgress \? "⬇ " \+ Math\.round\(\(j\.progress \|\| 0\) \* 100\) \+ "%" : "⬇ …";/, 'the icon and the percentage');
  a.match(b, /b\.textContent = b\.dataset\.exportShort;/, 'shown wide and narrow alike (QQ on #389)'); a.match(b, /b\.title = words;\s*\n\s*b\.setAttribute\("aria-label", words\);/, 'its name in words stays as the tooltip and the label');
  a.ok(!APP.includes('data-q-reveal="'), 'a finished row has no open-folder button: 保存 and 重试 only');
  a.match(b, /els\.exportTitle\.textContent = bgExportTitle\(j\);/); a.match(fnSrc('bgExportTitle'), /return exportWaitText\(j, pct \/ 100, !!j\.hasProgress\);/, 'the progress window has the wait line');
  // the queue's buttons are buttons: written out as markup, not as text (escaped, 〔保存〕 showed as code and broke the row)
  const q = fnSrc('renderQueue');
  a.match(q, /<div class="xq-actions">\$\{\[/); a.ok(!/escapeHtml\(actions\)/.test(q)); a.match(q, /data-q-save="\$\{escapeHtml\(q\.id\)\}"/);
  a.match(q, /exportSaveLine\(q\) \? `<span class="xq-save-line" data-q-save-line>\$\{escapeHtml\(exportSaveLine\(q\)\)\}<\/span>`/, '「导好了，点「保存」…」 sits in the row beside it');
});

test('3 before it starts: 「这一步在你的电脑上完成。」 is drawn by the judgment the search runs by', () => {
  a.equal(zh('as-here'), '这一步在你的电脑上完成。'); a.equal(en('as-here'), 'This step runs on your computer.');
  a.equal(A.runsHere({ subs: true, subMode: 'local', local: true }), true, 'the speech model installed on this computer');
  a.equal(A.runsHere({ subs: true, subMode: 'none', local: true }), true, 'no model: no subtitles are made');
  a.equal(A.runsHere({ subs: false, subMode: 'cloud', local: true }), true, 'subtitles off: that way is not used');
  for (const way of ['cloud', 'remote', '', 'toString', '__proto__']) a.equal(A.runsHere({ subs: true, subMode: way, local: true }), false, 'a way not known to stay here: ' + way);
  // where the editor's server is (QQ on #389): only a loopback address is this computer; not known is not said
  for (const local of [false, undefined, null, 'true', 1]) a.equal(A.runsHere({ subs: false, subMode: 'none', local }), false, 'not this computer, or not known: ' + String(local));
  for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.8.9.1', '::1', '[::1]']) a.equal(A.localHost(h), true, h);
  for (const h of ['192.168.1.20', '10.0.0.5', 'studio-pc', 'studio-pc.local', '0.0.0.0', '127.0.0.1.example.com', 'localhost.example.com', '1127.0.0.1', '', null, undefined]) a.equal(A.localHost(h), false, String(h));
  a.match(fnSrc('autoRunsHere'), /local: MontClipAutoSlices\.localHost\(location\.hostname\)/, 'the page asks by its own address');
  const start = fnSrc('autoStartHtml'), i = start.indexOf('data-as-here'), go = start.indexOf('data-as-act="go"');
  a.match(start, /\$\{autoRunsHere\(st\) \? `<p class="as-here" data-as-here>/, 'drawn only when the judgment says here');
  a.ok(i > 0 && i < go && !start.slice(i, go).includes('<details'), 'right above the button, outside 更多设置');
  a.ok(start.indexOf('as-sub-go') < start.indexOf('</details>') && start.indexOf('</details>') < i, '〔去装〕 (a download) is not beside it');
  const run = fnSrc('autoRun');
  a.ok(run.indexOf('MontClipAutoSlices.staysOnEditor(') > 0 && run.indexOf('MontClipAutoSlices.staysOnEditor(') < run.indexOf('find('), 'the search asks the same judgment before its first request');
  a.match(run, /MontClipAutoSlices\.hereFetch\(\(url, init\) => fetch\(url, init\), true\)/, 'and is held to the editor\'s own server everywhere, said or not');
  a.match(run, /await loadTranscript\(m\.src, false, null, find\)/, 'reading the transcript goes through it');
  a.match(run, /await transcribeSrcs\(\[m\.src\], \{ \.\.\.transcribeSettings\(\), via: find \}\)/, 'and so does the transcription');
  a.equal((run.replace('(url, init) => fetch(url, init)', '').match(/(?<![A-Za-z_.])fetch\(/g) || []).length, 0, 'every request of the search goes through the guarded fetch');
  for (const other of ['XMLHttpRequest', 'WebSocket', 'sendBeacon', 'EventSource', 'import(']) a.ok(!run.includes(other), other);
});

test('3 LOCK: while the line is shown, a search sends 0 requests off this computer (the page\'s own search, run)', async () => {
  const s = runSearch({ subMode: 'local', kind: 'auto' });
  a.equal(s.here(), true, 'the line is shown');
  await s.go();
  a.equal(s.st.step, 'review', 'the search ran to its end'); a.ok(s.st.clips.length >= 2, 'and found the lively parts');
  a.ok(s.asked.length >= 3, 'it did ask the editor\'s own server: ' + s.asked.length);
  const off = s.asked.filter((q) => !A.ownPath(q.url));
  a.deepEqual(off, [], 'requests to anything but the editor\'s own server: 0');
  for (const q of s.asked) a.match(q.url, /^\/api\/(signals\/loudness\?src=|songs(\?src=|\/cancel|$)|transcript\?src=|asr\/transcribe$|asr\/status$)/, q.url);
  // the subtitle branch really ran, through the same guard: the transcript was read, the recording transcribed, read again
  a.equal(s.asked.filter((q) => q.url.startsWith('/api/transcript?src=%2Fmedia%2Frec.mp4')).length, 2);
  // the panel was open while it ran: its redraw asked for B's transcript once — through the same rule, not the page's bare fetch
  a.deepEqual(s.asked.filter((q) => q.url.startsWith('/api/transcript?src=%2Fmedia%2Fb.mp4')).map((q) => q.redirect), ['error']); a.equal(s.asked.filter((q) => q.url === '/api/asr/transcribe' && q.method === 'POST').length, 1);
  // and the status the transcription asks for when it ends (QQ on #389): the real request, through the same guard
  a.equal(s.asked.filter((q) => q.url === '/api/asr/status').length, 1); a.match(fnSrc('transcribeSrcs'), /loadAsrStatus\(opts\.via \|\| null\);/);
  const own = ['loadTranscript', 'loadAsrStatus', 'transcribeFile', 'transcribeSrcs', 'cancelTranscribe'].map(fnSrc).join('\n');
  a.equal((own.replace('const fetch = via || ownFetch;', '').match(/(?<![A-Za-z_.])fetch\(/g) || []).length, 1, 'the only fetch( left is the one transcribeFile names its request function (via || ownFetch)');
  a.equal((own.match(/via \|\| ownFetch/g) || []).length, 3); a.match(own, /ownFetch\("\/api\/asr\/cancel", \{ method: "POST" \}\)/, 'the cancel too');
  a.match(fnSrc('ownFetch'), /MontClipAutoSlices\.hereFetch\(\(u, i\) => fetch\(u, i\), true\)\(url, init\)/, 'ownFetch is the guard, always on');
  for (const q of s.asked) a.equal(q.redirect, 'error', 'a redirect is never followed: ' + q.url);
  a.equal(JSON.stringify(s.project), s.before, 'and the project is as it was: nothing changes before she picks');
  // the guard itself: with the line shown, a request to another origin is refused before anything is asked
  let sent = 0; const f = A.hereFetch(async () => { sent += 1; return { ok: true }; }, true);
  for (const url of ['https://example.invalid/upload', 'http://127.0.0.1:9/api/x', '//example.invalid/api/x', 'api/x', '/api/x?to=https://example.invalid', '/media/a.mp4', null])
    await a.rejects(f(url), { code: 'FIND_NOT_LOCAL' }, String(url));
  a.equal(sent, 0); a.deepEqual(f.sent(), []);
  await f('/api/songs?src=%2Fmedia%2Fa.mp4'); a.equal(sent, 1);
  let got = null; const g = A.hereFetch(async (url, init) => { got = init; return { ok: true }; }, true);
  await g('/api/songs', { method: 'POST', redirect: 'follow' }); a.deepEqual(got, { method: 'POST', redirect: 'error' }, 'redirects are refused, whatever the caller asked');
  await g('/api/songs'); a.deepEqual(got, { redirect: 'error' });
});

test('3 a second computer on the local network: the line is not said, and the search still asks only the editor\'s own server', async () => {
  for (const host of ['192.168.1.20', 'studio-pc.local']) {
    const s = runSearch({ subMode: 'none', kind: 'chat', host });
    a.equal(s.here(), false, 'the work is done on the editor\'s computer, so the line is not shown: ' + host);
    await s.go();
    a.equal(s.st.step, 'review', 'the search itself still works there');
    a.ok(s.asked.length >= 1); a.deepEqual(s.asked.filter((q) => !A.ownPath(q.url)), []);
    for (const q of s.asked) a.equal(q.redirect, 'error', q.url);
  }
  a.equal(runSearch({ subMode: 'none', host: 'localhost' }).here(), true);
});

test('3 a way that would open the network: no line, and the search is not started from here (0 requests of any kind)', async () => {
  const s = runSearch({ subMode: 'cloud' });
  a.equal(s.here(), false, 'the line is not shown');
  await s.go();
  a.deepEqual(s.asked, []); a.equal(s.st.run, null); a.equal(s.st.step, 'start'); a.deepEqual(s.toasts, ['own.as-not-here']);
  a.equal(zh('as-not-here'), '这次找片段要联网，所以没有开始。');
});

test('E1 a synthetic recording of a known length through the search: cards inside it, with their times and a reason', async () => {
  const s = runSearch({ kind: 'chat' }); await s.go();
  a.equal(s.st.step, 'review');
  for (const c of s.st.clips) {
    a.ok(c.s >= 0 && c.e <= DUR && c.e - c.s >= 4, `inside the recording: ${c.s}–${c.e}`);
    a.ok(A.cardReasons(c).length >= 1, 'a reason it was picked'); a.match(A.hms(c.s), /^\d+:\d\d$/);
  }
  a.equal(s.project.clips.length, 0, 'the timeline is untouched until 〔放到时间线上〕');
});

test('E2 two PK rounds in one recording: each is one card with its start and end, and neither is cut in two', () => {
  const { highlights, r } = found();
  a.ok(highlights.length > 2, 'the engine cuts a long round into 45 s pieces: ' + highlights.length);
  a.ok(highlights.some((h) => h.from > PK[0][0] && h.from < PK[0][1]), 'so a piece starts in the middle of the first round');
  const cards = r.clips.slice().sort((x, y) => x.s - y.s);
  a.deepEqual(cards.map((c) => [c.s, c.e]), PK, 'one card per round, from its start to its result');
  a.deepEqual(r.rounds.map((x) => [x.from, x.to]), PK);
  for (const c of cards) { a.ok(Number.isFinite(c.s) && Number.isFinite(c.e)); a.deepEqual(c.round, [c.s, c.e]); a.ok(c.reasons.length >= 1); }
  a.deepEqual(A.brokenRounds(r.clips, r.rounds), [], 'the check is green');
  a.equal(A.rounds([{ from: 0, to: 45, score: 0.2 }, { from: 45.5, to: 60, score: 0.5, reasons: [{ signal: 'loudness' }] }, { from: 62, to: 70, score: 0.1 }]).length, 2, 'pieces within a second are one round; a real gap starts another');
});

// a long recording drawn by hand: silence, a long stretch of quiet talk (the usual level), and the lively parts given
function longRec(dur, parts) {
  const values = new Array(dur / STEP).fill(-80), put = (f, t, db) => { for (let i = f / STEP; i < t / STEP; i++) values[i] = db; };
  put(dur - 1500, dur - 100, -34); for (const [f, t, db] of parts) put(f, t, db);
  return { step: STEP, values };
}
test('E2 a round of more than 12 pieces, through the search as the page runs it: one card from its start to its end', async () => {
  // 14 pieces of 45 s = one 630 s round; the list the panel shows stops at 12 cards, which would end the round 90 s early
  const rec = longRec(3600, [[100, 730, -14]]), dur = 3600;
  a.equal(H.candidates({ duration: dur, sentences: [], loudness: rec, danmaku: [] }).length, 12, 'the panel still lists its best 12');
  const s = runSearch({ kind: 'chat', rec, dur }); await s.go();
  a.equal(s.st.step, 'review');
  a.equal(s.st.recs[0].highlights.length, 14, 'the search takes every piece');
  a.deepEqual(s.st.clips.map((c) => [c.s, c.e]), [[100, 730]], 'not a second less at either end');
  a.deepEqual(A.brokenRounds(s.st.clips, [{ mediaId: 'm1', from: 100, to: 730 }]), []);
  a.equal(s.asked.filter((q) => !A.ownPath(q.url)).length, 0);
});
test('E2 a round whose middle piece is the 13th best of the recording is not cut through it, and no more cards than asked for', async () => {
  // a 3-piece round (100 to 235) whose middle piece is quieter than 10 lively moments elsewhere: 12 pieces score above it
  const singles = Array.from({ length: 10 }, (_, i) => [400 + i * 60, 430 + i * 60, -14]);
  const rec = longRec(3600, [[100, 145, -10], [145, 190, -22], [190, 235, -10], ...singles]), dur = 3600;
  const best = H.candidates({ duration: dur, sentences: [], loudness: rec, danmaku: [] });
  a.equal(best.length, 12); a.ok(!best.some((h) => h.from === 145), 'the middle piece is the one the best 12 leave out');
  const s = runSearch({ kind: 'chat', rec, dur }); await s.go();
  a.equal(s.st.recs[0].highlights.length, 13);
  a.equal(s.st.clips.length, 5, 'count is 5: 11 rounds were found, 5 cards are shown'); a.equal(s.st.few, null);
  const round = s.st.clips.filter((c) => c.e > 100 && c.s < 235);
  a.deepEqual(round.map((c) => [c.s, c.e]), [[100, 235]], 'one card, the whole round');
  a.deepEqual(A.brokenRounds(s.st.clips, [{ mediaId: 'm1', from: 100, to: 235 }]), []);
  a.match(fnSrc('autoRun'), /MontClipHighlightCandidates\.candidates\(\{[^\n]*\}, \{ max: Infinity \}\)/);
  a.equal(H.DEFAULTS.max, 12, 'the panel keeps its own limit');
});

test('E3 〔用这几条〕 then one undo: the timeline is back to 0 clips and the recording file is byte for byte the same', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc283-')), file = path.join(dir, 'rec.bin');
  try {
    fs.writeFileSync(file, crypto.randomBytes(64 * 1024));
    const sha = () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), before = sha();
    const { r } = found(), project = { clips: [] }, undoStack = [], state = { selIds: new Set(), selId: null, playing: false, time: 0 };
    const box = { project, state, runtime: { undo: undoStack }, Math, JSON, uiText: (k) => k,
      autoMedia: () => ({ id: 'm1', src: '/media/rec.bin', duration: DUR }), sourceEditTracks: () => [true], pause() { }, autoState: () => ({ subs: false }), autoSubMode: () => 'none',
      undoSnapshot: () => JSON.stringify(project.clips), pushUndo: (snap) => undoStack.push({ id: 'e' + undoStack.length, snap }), eventIdOf: (u) => u && u.id,
      undo: () => { const u = undoStack.pop(); project.clips = JSON.parse(u.snap); }, getClip: (id) => project.clips.find((c) => c.id === id),
      EDIT: { overwriteAt: (m, inn, duration, at) => { const clip = { id: 'c' + project.clips.length, mediaId: m.id, kind: 'video', track: 'V1', start: at, in: inn, duration }; project.clips.push(clip); return { clip, at }; } },
      selectClip: (id) => { state.selId = id; }, setSelection() { }, setSideTab() { }, scheduleSave() { }, ensurePlayheadVisible() { } };
    vm.createContext(box); vm.runInContext(fnSrc('placeAutoSlices') + '\n' + fnSrc('undoAutoSlices'), box);
    box.cards = r.clips;
    const p = vm.runInContext('globalThis.p = placeAutoSlices(cards)', box);
    a.equal(p.ok, true); a.equal(box.project.clips.length, 2, 'both rounds are on the timeline'); a.equal(undoStack.length, 1, 'as one undo step');
    a.deepEqual(box.project.clips.map((c) => [c.in, c.duration]).sort((x, y) => x[0] - y[0]), PK.map(([s, e]) => [s, e - s]), 'each round whole');
    a.equal(vm.runInContext('undoAutoSlices(p)', box), true);
    a.equal(box.project.clips.length, 0, 'one undo: back to the imported state, 0 clips'); a.equal(sha(), before, 'the recording is unchanged');
    a.equal(zh('as-placed', { n: 2 }), '已把 2 条放到时间线上，可以接着细剪。');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E4 the round face: the font name is what the export draws with, and a computer without it gets no other face', () => {
  a.equal(A.ROUND_FONT.family, 'YouYuan');
  const cue = (text, start) => ({ text, start, end: start + 2, words: [] });
  const doc = { width: 1920, height: 1080, disabledTracks: [], clips: [
    { ...C.clip(cue('第一句', 0), { style: C.DEFAULT_STYLE, width: 1920, height: 1080, track: 'V2' }), id: 'c1' },
    { ...C.clip(cue('第二句', 2), { style: C.DEFAULT_STYLE, width: 1920, height: 1080, track: 'V2' }), id: 'c2' },
    { id: 't1', kind: 'text', track: 'V3', start: 0, duration: 4, props: { text: 'a title', font: 'Anton' } }] };
  const own = doc.clips[0].props.font;
  a.ok(own && own !== 'YouYuan');
  // this computer lacks the face: the option is grey, says so, and choosing it changes nothing (no quiet fallback)
  a.deepEqual(A.captionFaces(() => false).map((f) => [f.value, f.disabled]), [['', false], ['round', true]]);
  a.equal(A.setCaptionFace(doc.clips, 'round', { has: () => false }), 0); a.equal(doc.clips[0].props.font, own);
  a.equal(zh('cap-face-missing'), '这台电脑上没有这个字体'); a.equal(en('cap-face-missing'), "This computer doesn't have this font.");
  a.match(APP, /\$\{f\.disabled \? " disabled" : ""\}[^\n]*\(f\.disabled \? " — " \+ uiText\("own\.cap-face-missing"\) : ""\)/, 'the page greys the option and writes why');
  a.match(fnSrc('captionFace'), /!f\.disabled/, 'a remembered choice is not used where the face is missing');
  // the face is here: captions take it, the title keeps its own
  a.equal(A.setCaptionFace(doc.clips, 'round', { has: (f) => f === 'YouYuan' }), 2);
  const exported = JSON.parse(JSON.stringify(doc));   // the copy of the timeline an export renders
  a.deepEqual(exported.clips.filter((c) => c.props.caption).map((c) => c.props.font), ['YouYuan', 'YouYuan']);
  a.deepEqual(A.exportFonts(exported), ['Anton', 'YouYuan']); a.deepEqual(A.exportFonts(exported, 0, 4).includes('YouYuan'), true);
  a.equal(A.fontCss(exported.clips[0].props, 45, 500), '500 45px "YouYuan", sans-serif', 'the canvas font of every caption frame');
  a.match(fnSrc('setTextFont'), /ctx\.font = MontClipAutoSlices\.fontCss\(p, size, weight\);/, 'preview and export draw text with that one string');
  // and back: each caption style's own face again
  a.equal(A.setCaptionFace(doc.clips, '', { has: () => true, styleFont: (k) => C.STYLES[C.style(k || C.DEFAULT_STYLE)].props.font }), 2);
  a.equal(doc.clips[0].props.font, own); a.equal(doc.clips[2].props.font, 'Anton');
});

test('E5 negative control: a round cut through the middle turns the check red', () => {
  const { r } = found();
  const cut = r.clips.flatMap((c) => (c.s === PK[0][0] ? [{ ...c, e: 160 }, { ...c, id: c.id + 'b', s: 160 }] : [c]));
  a.deepEqual(A.brokenRounds(cut, r.rounds), [{ mediaId: 'm1', from: 100, to: 235, cuts: [160] }], 'cut in two at 160 s');
  const short = r.clips.map((c) => (c.s === PK[1][0] ? { ...c, e: 445 } : c));
  a.deepEqual(A.brokenRounds(short, r.rounds).map((b) => [b.from, b.to, b.cuts]), [[400, 500, [445]]], 'ended at 45 s by a length cap, before the result');
  // what the search made before this change — one card per 45 s piece — is red too
  const pieces = found().highlights.map((h, i) => ({ id: 'p' + i, mediaId: 'm1', s: h.from, e: h.to }));
  a.equal(A.brokenRounds(pieces, r.rounds).length, 2);
  a.deepEqual(A.brokenRounds(r.clips.filter((c) => c.s !== PK[0][0]), r.rounds), [], 'a round she did not take at all is not a cut');
});

test('6 export: getting ready counts its seconds; done but not saved says to save; saved names the last folder only', () => {
  a.equal(zh('export-preparing-long'), '准备导出… 长录像要等一会儿'); a.equal(en('export-preparing-long'), 'Getting ready to export… long recordings take a while');
  const w = fnSrc('exportWaitText');
  a.match(w, /used >= 10 \? " · " \+/, 'the seconds so far join after 10 s'); a.match(w, /kind: "used"/, 'never a rest without a percentage');
  a.equal(zh('export-ready-save'), '导好了，点「保存」选个文件夹存起来'); a.equal(en('export-ready-save'), 'Export finished. Click Save to choose a folder.');
  a.ok(!/已保存|已存/.test(zh('export-ready-save')), 'not saved yet: it does not say saved');
  a.equal(zh('saved-folder', { folder: '切片', file: '01 55：34 那段.mp4' }), '已存进「切片」文件夹：01 55：34 那段.mp4');
  a.equal(en('saved-folder', { folder: 'Clips', file: 'a.mp4' }), 'Saved to the "Clips" folder: a.mp4');
  a.equal(zh('saved-home', { file: 'a.mp4' }), '已存进你的个人文件夹：a.mp4'); a.equal(zh('saved-plain', { file: 'a.mp4' }), '已存好：a.mp4');
  // the main process works out the name; C:\Users\<name> stands for any personal folder
  const o = (language) => ({ language, home: 'C:\\Users\\streamer', user: 'streamer', system: { desktop: 'C:\\Users\\streamer\\Desktop', downloads: 'C:\\Users\\streamer\\Downloads', videos: 'D:\\Media\\Videos' } });
  const f = (p, language = 'zh-CN') => { const r = D.savedFolder(p, o(language)); return { kind: r.kind, label: r.label }; };
  // the name it was saved under comes with it (she may rename it in the save window): a file name, never a path
  a.deepEqual(D.savedFolder('E:\\直播\\切片\\我改的名字.mp4', o('zh-CN')), { kind: 'named', label: '切片', file: '我改的名字.mp4' });
  a.equal(D.savedFolder('D:\\a.mp4', o('zh-CN')).file, 'a.mp4'); a.match(read('desktop/view-preload.js'), /file:String\([^)]*\)\.replace\(\/\[\\\\\/\]\/g,''\)\.slice\(0,255\)/);
  a.deepEqual(f('E:\\直播\\切片\\a.mp4'), { kind: 'named', label: '切片' }, 'the last folder only');
  a.deepEqual(f('C:\\Users\\streamer\\a.mp4'), { kind: 'home', label: '' }, 'her personal folder: its name is her user name, so none is given');
  a.deepEqual(f('c:\\users\\STREAMER\\desktop\\a.mp4'), { kind: 'named', label: '桌面' }); a.deepEqual(f('C:\\Users\\streamer\\Desktop\\a.mp4', 'en'), { kind: 'named', label: 'Desktop' });
  a.deepEqual(f('C:\\Users\\streamer\\Downloads\\a.mp4'), { kind: 'named', label: '下载' }); a.deepEqual(f('D:\\Media\\Videos\\a.mp4'), { kind: 'named', label: '视频' });
  a.deepEqual(f('D:\\a.mp4'), { kind: 'none', label: '' }, 'a drive\'s root'); a.deepEqual(f('F:\\backup\\Streamer\\a.mp4'), { kind: 'none', label: '' }, 'a folder named as the user');
  // another account's folder (QQ on #389): its name is that account's name, so none is given
  a.deepEqual(f('C:\\Users\\OtherUser\\a.mp4'), { kind: 'none', label: '' }); a.deepEqual(f('c:/users/Public/a.mp4'), { kind: 'none', label: '' });
  a.deepEqual(D.savedFolder('/home/other/a.mp4', { language: 'en', home: '/home/streamer', user: 'streamer' }), { kind: 'none', label: '', file: 'a.mp4' });
  a.deepEqual(f('C:\\Users\\OtherUser\\clips\\a.mp4'), { kind: 'named', label: 'clips' }, 'a folder inside it: the last folder only, as anywhere');
  a.deepEqual(f(''), { kind: 'none', label: '' }); a.deepEqual(D.savedFolder('/home/streamer/clips/a.mp4', { language: 'en', home: '/home/streamer', user: 'streamer' }), { kind: 'named', label: 'clips', file: 'a.mp4' });
  for (const p of ['E:\\直播\\切片\\a.mp4', 'C:\\Users\\streamer\\a.mp4', 'C:\\Users\\streamer\\Desktop\\a.mp4', 'F:\\backup\\Streamer\\a.mp4'])
    a.ok(!/streamer|[\\/:]/i.test(f(p).label), 'no path, no drive, no user name: ' + JSON.stringify(f(p)));
  // only that reaches the page, and only after the save completed
  const main = read('desktop/main.js'), pre = read('desktop/view-preload.js'), ed = read('desktop/export-downloads.js');
  a.match(main, /folderOf: \(saved\) => require\("\.\/export-downloads"\)\.savedFolder\(saved,/); a.match(main, /removed: v\.removed, folder: v\.folder \}\)/);
  a.match(ed, /if \(saved && folderOf\)/, 'a cancel or a failed save names no folder'); a.match(pre, /folder:\{kind:[^}]*label:String\([^)]*\)\.slice\(0,80\),file:/);
  a.ok(!/getSavePath|savePath/.test(pre), 'the preload passes no path');
  const done = APP.slice(APP.indexOf('window.montclipDownloads?.onDone('), APP.indexOf('const UNDO_TOAST_MS'));
  a.match(done, /if \(state === "completed"\) \{[\s\S]*exportSavedText\(folder, \(folder && folder\.file\) \|\| name\)/, 'said only once the save completed, with the name it was saved under');
  a.ok(!/q-reveal|montclipReveal/.test(fnSrc('exportSavedText') + fnSrc('exportSaveLine')), 'no open-folder button comes with it');
});

test('every new string has both languages, and the English has no Chinese', () => {
  const keys = ['as-stepline', 'as-here', 'as-not-here', 'fs-find', 'fs-find-hint', 'wait-act-import', 'wait-act-find', 'wait-act-export', 'wait-estimating', 'wait-min', 'wait-hm', 'wait-under', 'wait-used-s', 'wait-used-min',
    'wait-used-hm', 'wait-slow', 'export-preparing-long', 'export-ready-save', 'saved-folder', 'saved-home', 'saved-plain', 'cap-face', 'cap-face-default', 'cap-face-round', 'cap-face-missing', 'cap-face-done'];
  const v = { n: 2, total: 4, name: 'x', min: 3, h: 1, m: 2, sec: 5, folder: 'x', file: 'a.mp4' };
  for (const k of keys) { const e = en(k, v), c = zh(k, v); a.ok(e && c && e !== c, k); a.ok(!/[\u4e00-\u9fff]/.test(e), k + ': ' + e); a.ok(!/[A-Za-z]:\\|\/Users\//.test(e + c), k); }
});

test('6 a file name with markup in it goes through the page\'s own save flow as text: the queue row and the toast (QQ on #389)', () => {
  // the page's own code, cut out: the handler of a finished save, the queue's drawing, the two sentences, the escaping
  const i = APP.indexOf('window.montclipDownloads?.onDone('), done = APP.slice(i, APP.indexOf('\n});\n', i) + 5);
  a.ok(i > 0 && /exportSavedText\(folder/.test(done));
  const el = () => ({ textContent: '', innerHTML: '', disabled: false }), els = {}, toasts = [];
  const NAME = '<img src=x onerror=alert(1)>"\'&.mp4', RENAMED = '改名<script>alert(1)</script>&"\'.mp4', FOLDER = '<b>切片</b>"&';
  const box = { JSON, Object, String, Map, Set, Math, console, uiText: (k, v) => zh(k.replace(/^own\./, ''), v), toast: (m) => toasts.push(m), toastAction() { }, saySaved: (m) => toasts.push(m),
    $: (id) => (els[id] = els[id] || el()), queueRunning: false, projectFps: () => 30, exportProfileMeta: () => ({ summary: 'H.264 <fast>' }), exportWaitText: () => '',
    MontClipView: { batchReason: () => '', errorText: () => ({}) }, mcView: { get: () => ({ language: 'zh-CN' }) }, Delivery: { CONTAINERS: {} },
    pendingSaves: new Map(), pendingExports: new Set([NAME]), pendingKinds: new Map(),
    exportQueue: [{ id: 'q"1', status: 'done', src: '/exports/x.mp4', file: NAME, name: NAME, profile: 'p', saving: true }] };
  box.window = { montclipDownloads: { onDone(f) { box.finished = f; }, expect() { } } };
  vm.createContext(box);
  vm.runInContext(['escapeHtml', 'exportSavedText', 'exportSaveLine', 'renderQueue'].map(fnSrc).join('\n') + '\n' + done, box);
  box.finished({ state: 'completed', name: NAME, removed: true, folder: { kind: 'named', label: FOLDER, file: RENAMED } });
  const line = '已存进「' + FOLDER + '」文件夹：' + RENAMED;
  a.deepEqual(toasts, [line], 'the toast is text: the name as she typed it');
  a.equal(box.exportQueue[0].savedLine, line); a.equal(box.exportQueue[0].saved, true); a.equal(box.exportQueue[0].saving, false);
  const html = els.exportQueueList.innerHTML;
  a.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && html.includes('&lt;b&gt;切片&lt;/b&gt;'), 'the row says the name and the folder, escaped');
  // read as a page would: every tag in the row is one the editor wrote, and no attribute is broken out of
  const tags = [...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z-]+(?:="[^"<>]*")?)*)\s*>/g)];
  a.equal(html.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z-]+(?:="[^"<>]*")?)*)\s*>/g, '').includes('<'), false, 'nothing else opens a tag');
  for (const t of tags) a.ok(['li', 'div', 'span', 'button', 'b', 'small'].includes(t[1].toLowerCase()), 'a tag the editor wrote: ' + t[0]);
  for (const bad of ['<img', '<script', 'onerror=alert(1)>', '<b>切片']) a.ok(!html.includes(bad), bad);
  a.match(html, /data-q-remove="q&quot;1"/, 'an id with a quote stays inside its attribute');
  a.ok(!/data-q-reveal/.test(html), 'and the finished row has no open-folder button');
});
