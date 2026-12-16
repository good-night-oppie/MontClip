'use strict';
/* #394 / #463 final version tests:
   1. JJ final copy (#394 7510396513, 7526907831, 7509423043) word-for-word in zh-CN and en:
      items 1-6, fallbacks 1, 2, 3-甲, 3-乙, 3-丙, status lines, clean & running lines.
   2. {count}{times} / {time} parameter chain: exportCheckPlan -> cleanPlan -> check -> failParams -> exportEndError -> errorText,
      including >5 overflow (…等 / , and more) and old plans without t falling back cleanly.
   3. EXPORT_PICTURE_UNCHECKED (with & without times), EXPORT_ORIGINALS_MISSING (video & audio),
      and EXPORT_CHECK_INCOMPLETE (blankCheck catch path returning ok:false, keeping file, rendering item 6). */
const test = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const V = require('../ui-preferences');
const C = require('../server/export-check');
const AS = require('../auto-slices');

const app = read('app/app.js');
const serverSrc = read('server/server.js');
const body = (src, head) => {
  const i = src.indexOf(head);
  a.ok(i >= 0, head);
  return src.slice(i, src.indexOf('\n}', i) + 2);
};

const makePageHelpers = (language) => new Function('uiText', 'mcView', 'MontClipAutoSlices', 'oneSidedWarning', [
  body(app, 'function exportTimesWords('),
  body(app, 'function exportBlankWords('),
  body(app, 'function exportEndError('),
  body(app, 'function exportClipWords('),
  body(app, 'function exportCheckText('),
].join('\n') + '\nreturn { exportTimesWords, exportBlankWords, exportEndError, exportCheckText };')(
  (k, v) => V.t(language, k, v), { get: () => ({ language }) }, AS, null
);

test('JJ final wording: items 1-3 with params, all fallbacks (1, 2, 3-甲/乙/丙), items 4-6 + status lines, clean & running (#463)', () => {
  // 1. EXPORT_BLANK_PICTURE main + fallback
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_PICTURE', params: { count: '4', times: '0:00、0:10、0:20、0:30' } }).text,
    '导出出了问题：成片里查了 4 个位置（0:00、0:10、0:20、0:30），全是黑屏，但时间线上的素材是有画面的。这个文件先别用，原片没有改动。请再导出一次；还是黑屏的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_PICTURE', params: { count: '4', times: '0:00, 0:10, 0:20, 0:30' } }).text,
    "The export went wrong: we checked 4 spots in the video (0:00, 0:10, 0:20, 0:30) and every one is black, but the clips on the timeline have picture. Don't use this file. Your originals are unchanged. Export again, and if it's still black, click “Copy problem details” and send it to us.");
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_PICTURE' }).text,
    '导出出了问题：成片里查过的几个位置全是黑屏，但时间线上的素材是有画面的。这个文件先别用，原片没有改动。请再导出一次；还是黑屏的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_PICTURE' }).text,
    "The export went wrong: every spot we checked in the video is black, but the clips on the timeline have picture. Don't use this file. Your originals are unchanged. Export again, and if it's still black, click “Copy problem details” and send it to us.");

  // 2. EXPORT_BLANK_SOUND main + fallback
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_SOUND', params: { time: '1:12' } }).text,
    '导出出了问题：成片从头到尾都没有声音，但时间线 1:12 处的素材是有声音的。这个文件先别用，原片没有改动。请再导出一次；还是没声音的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_SOUND', params: { time: '1:12' } }).text,
    "The export went wrong: the video has no sound from start to finish, but the clip at 1:12 on the timeline has sound. Don't use this file. Your originals are unchanged. Export again, and if there's still no sound, click “Copy problem details” and send it to us.");
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_SOUND' }).text,
    '导出出了问题：成片从头到尾都没有声音，但时间线上的素材是有声音的。这个文件先别用，原片没有改动。请再导出一次；还是没声音的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_SOUND' }).text,
    "The export went wrong: the video has no sound from start to finish, but the clips on the timeline have sound. Don't use this file. Your originals are unchanged. Export again, and if there's still no sound, click “Copy problem details” and send it to us.");

  // 3. EXPORT_BLANK_BOTH main + 3-甲 + 3-乙 + 3-丙
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_BOTH', params: { count: '3', times: '0:00、0:05、0:10', time: '1:12' } }).text,
    '导出出了问题：成片里查了 3 个位置（0:00、0:05、0:10），全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面，1:12 处也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_BOTH', params: { count: '3', times: '0:00, 0:05, 0:10', time: '1:12' } }).text,
    "The export went wrong: we checked 3 spots in the video (0:00, 0:05, 0:10) and every one is black, and the video has no sound from start to finish. But the clips on the timeline have picture, and the clip at 1:12 has sound. Don't use this file. Your originals are unchanged. Export again, and if it happens again, click “Copy problem details” and send it to us.");
  // 3-甲: no picture times, has sound time
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_BOTH', params: { time: '1:12' } }).text,
    '导出出了问题：成片里查过的几个位置全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面，1:12 处也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_BOTH', params: { time: '1:12' } }).text,
    "The export went wrong: every spot we checked in the video is black, and the video has no sound from start to finish. But the clips on the timeline have picture, and the clip at 1:12 has sound. Don't use this file. Your originals are unchanged. Export again, and if it happens again, click “Copy problem details” and send it to us.");
  // 3-乙: has picture times, no sound time
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_BOTH', params: { count: '3', times: '0:00、0:05、0:10' } }).text,
    '导出出了问题：成片里查了 3 个位置（0:00、0:05、0:10），全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_BOTH', params: { count: '3', times: '0:00, 0:05, 0:10' } }).text,
    "The export went wrong: we checked 3 spots in the video (0:00, 0:05, 0:10) and every one is black, and the video has no sound from start to finish. But the clips on the timeline have picture and sound. Don't use this file. Your originals are unchanged. Export again, and if it happens again, click “Copy problem details” and send it to us.");
  // 3-丙: neither
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_BLANK_BOTH' }).text,
    '导出出了问题：成片里查过的几个位置全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
  a.equal(V.errorText('en', { code: 'EXPORT_BLANK_BOTH' }).text,
    "The export went wrong: every spot we checked in the video is black, and the video has no sound from start to finish. But the clips on the timeline have picture and sound. Don't use this file. Your originals are unchanged. Export again, and if it happens again, click “Copy problem details” and send it to us.");

  // 4-6. Unchecked / missing / incomplete + status lines
  const p4zh = V.errorText('zh-CN', { code: 'EXPORT_PICTURE_UNCHECKED', params: { times: '0:00、0:12' } });
  a.equal(p4zh.text, '成片 0:00、0:12 处的画面没读出来，所以没能查完有没有黑屏。成片已经导出，请先自己从头看一遍，再决定要不要发。');
  a.equal(p4zh.what, '有的地方画面没读出来，没能查完有没有黑屏。成片已经导出。');
  a.equal(p4zh.copy, true);
  const p4en = V.errorText('en', { code: 'EXPORT_PICTURE_UNCHECKED', params: { times: '0:00, 0:12' } });
  a.equal(p4en.text, "The picture at 0:00, 0:12 in the video couldn't be read, so we couldn't finish checking it for black screens. The export was made; please watch it yourself from start to finish before you share it.");
  a.equal(p4en.what, "Part of the picture couldn't be read, so the check for black screens didn't finish. The export was made.");
  // 4 without times does not leak "undefined"
  a.equal(V.errorText('zh-CN', { code: 'EXPORT_PICTURE_UNCHECKED' }).text, '有的地方画面没读出来，没能查完有没有黑屏。成片已经导出。');

  const p5zh = V.errorText('zh-CN', { code: 'EXPORT_ORIGINALS_MISSING' });
  a.equal(p5zh.text, '成片里有的地方是黑屏或没有声音，但对照用的原片找不到了，没法确认是不是本来就这样。成片已经导出，请先自己从头看一遍、听一遍，再决定要不要发。');
  a.equal(p5zh.what, '成片里有黑屏或没声音的地方，对照用的原片找不到了。成片已经导出。');
  a.equal(p5zh.copy, true);
  const p5en = V.errorText('en', { code: 'EXPORT_ORIGINALS_MISSING' });
  a.equal(p5en.text, "Parts of the video are black or silent, but we couldn't find the originals to compare them with, so we can't tell whether that's how they should be. The export was made; please watch and listen to it yourself from start to finish before you share it.");
  a.equal(p5en.what, "Parts of the video are black or silent, and the originals to compare them with couldn't be found. The export was made.");

  const p6zh = V.errorText('zh-CN', { code: 'EXPORT_CHECK_INCOMPLETE' });
  a.equal(p6zh.text, '成片已经导出，但导出后的检查没能做完，没法确认里面有没有黑屏或没声音的地方。请先自己从头看一遍、听一遍，再决定要不要发。');
  a.equal(p6zh.what, '导出后的检查没能做完。成片已经导出。');
  a.equal(p6zh.copy, true);
  const p6en = V.errorText('en', { code: 'EXPORT_CHECK_INCOMPLETE' });
  a.equal(p6en.text, "The export was made, but the check after exporting couldn't finish, so we can't confirm whether it has black or silent parts. Please watch and listen to it yourself from start to finish before you share it.");
  a.equal(p6en.what, "The check after exporting couldn't finish. The export was made.");

  // Clean & running (7509423043)
  a.equal(V.t('zh-CN', 'own.bg-export-check-clean'), '自动检查没有发现黑屏或没声音的地方。');
  a.equal(V.t('en', 'own.bg-export-check-clean'), 'The automatic check found no black or silent spots.');
  a.equal(V.t('zh-CN', 'own.bg-export-check-running'), '正在检查成片里有没有黑屏或没声音…');
  a.equal(V.t('en', 'own.bg-export-check-running'), 'Checking the video for black or silent spots…');
});

test('{count}{times}/{time} parameter chain end-to-end, including >5 overflow and old plan without t (#463)', async () => {
  const plan = C.cleanPlan({
    video: [0, 10, 20, 30, 40, 50, 60].map((t) => ({ src: '/media/v.mp4', t, at: t })),
    audio: [
      { t: 15, src: '/media/quiet.mp4', at: 0, dur: 5 },
      { t: 72, src: '/media/loud.mp4', at: 2, dur: 5 },
    ],
    silent: [],
  });
  const run = async (ffmpeg, args) => {
    const s = args.join(' ');
    if (s.includes('scale=16:9')) return { ok: true, stdout: Buffer.alloc(144, 200), stderr: '', timedOut: false };
    if (s.includes('scale=64:36')) return { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false };
    if (s.includes('quiet.mp4')) return { ok: true, stdout: '', stderr: 'Overall\nRMS level dB: -75.0\n', timedOut: false };
    return { ok: true, stdout: '', stderr: 'Overall\nRMS level dB: -18.0\n', timedOut: false };
  };
  const r = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan, resolve: (src) => src, silent: true, mix: null, timeoutMs: 1000, run });
  a.equal(r.ok, false);
  a.equal(C.failCode(r), 'EXPORT_BLANK_BOTH');
  const raw = C.failParams(r);
  a.equal(raw.count, 7);
  a.deepEqual(raw.times, [0, 10, 20, 30, 40, 50]);
  a.equal(raw.time, 72);

  const zh = makePageHelpers('zh-CN');
  const en = makePageHelpers('en');
  const errZh = zh.exportEndError({ code: C.failCode(r), params: raw, error: C.failText(r) }, 'fail');
  a.equal(V.errorText('zh-CN', errZh).text,
    '导出出了问题：成片里查了 7 个位置（0:00、0:10、0:20、0:30、0:40…等），全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面，1:12 处也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
  const errEn = en.exportEndError({ code: C.failCode(r), params: raw, error: C.failText(r) }, 'fail');
  a.equal(V.errorText('en', errEn).text,
    "The export went wrong: we checked 7 spots in the video (0:00, 0:10, 0:20, 0:30, 0:40, and more) and every one is black, and the video has no sound from start to finish. But the clips on the timeline have picture, and the clip at 1:12 has sound. Don't use this file. Your originals are unchanged. Export again, and if it happens again, click “Copy problem details” and send it to us.");

  // Old plan without audio `t`: does not crash, falls back cleanly to 3-乙 (picture times present, sound time absent)
  const oldPlan = C.cleanPlan({
    video: [0, 5, 10].map((t) => ({ src: '/media/v.mp4', t, at: t })),
    audio: [{ src: '/media/loud.mp4', at: 2, dur: 5 }],
    silent: [],
  });
  const rOld = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan: oldPlan, resolve: (src) => src, silent: true, mix: null, timeoutMs: 1000, run });
  a.deepEqual(C.failParams(rOld), { count: 3, times: [0, 5, 10] });
  const errOldZh = zh.exportEndError({ code: C.failCode(rOld), params: C.failParams(rOld), error: C.failText(rOld) }, 'fail');
  a.equal(V.errorText('zh-CN', errOldZh).text,
    '导出出了问题：成片里查了 3 个位置（0:00、0:05、0:10），全是黑屏，成片从头到尾也没有声音；但时间线上的素材有画面也有声音。这个文件先别用，原片没有改动。请再导出一次；还是这样的话，点〔复制问题信息〕发给我们。');
});

test('EXPORT_PICTURE_UNCHECKED, EXPORT_ORIGINALS_MISSING (audio), and EXPORT_CHECK_INCOMPLETE (blankCheck catch) (#463)', async () => {
  const zh = makePageHelpers('zh-CN');
  const en = makePageHelpers('en');

  // EXPORT_PICTURE_UNCHECKED with unreadable timestamps
  const pUn = C.cleanPlan({ video: [0, 12, 72].map((t) => ({ src: '/media/v.mp4', t, at: t })), audio: [], silent: [] });
  const rUn = await C.check({
    ffmpeg: 'ffmpeg', file: 'out.mp4', plan: pUn, resolve: (s) => s, silent: false, mix: null, timeoutMs: 1000,
    run: async (ff, args) => (args.includes('12') || args.includes('72')
      ? { ok: true, stdout: Buffer.alloc(0), stderr: '', timedOut: false }
      : { ok: true, stdout: Buffer.alloc(64 * 36, 120), stderr: '', timedOut: false }),
  });
  a.deepEqual(rUn.unreadTimes, [12, 72]);
  const repUn = C.warningReport(rUn.quiet, rUn.unchecked, rUn.uncheckedPicture, { unreadTimes: rUn.unreadTimes });
  a.equal(repUn.ok, false);
  a.equal(repUn.checks[0].code, 'EXPORT_PICTURE_UNCHECKED');
  a.equal(zh.exportCheckText(repUn.checks[0]), '成片 0:12、1:12 处的画面没读出来，所以没能查完有没有黑屏。成片已经导出，请先自己从头看一遍，再决定要不要发。');
  a.equal(en.exportCheckText(repUn.checks[0]), "The picture at 0:12, 1:12 in the video couldn't be read, so we couldn't finish checking it for black screens. The export was made; please watch it yourself from start to finish before you share it.");

  // EXPORT_ORIGINALS_MISSING on silent audio when original cannot be resolved
  const pMissAudio = C.cleanPlan({ video: [], audio: [{ t: 5, src: '/media/gone.mp4', at: 0, dur: 3 }], silent: [] });
  const rMissAudio = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan: pMissAudio, resolve: () => null, silent: true, mix: null, timeoutMs: 1000 });
  a.equal(rMissAudio.ok, false);
  a.equal(rMissAudio.originalsMissing, true);
  const repMiss = C.warningReport(rMissAudio.quiet, rMissAudio.unchecked, rMissAudio.uncheckedPicture, { originalsMissing: rMissAudio.originalsMissing });
  a.equal(repMiss.ok, false);
  a.equal(repMiss.checks[0].code, 'EXPORT_ORIGINALS_MISSING');
  a.equal(zh.exportCheckText(repMiss.checks[0]), '成片里有的地方是黑屏或没有声音，但对照用的原片找不到了，没法确认是不是本来就这样。成片已经导出，请先自己从头看一遍、听一遍，再决定要不要发。');
  a.equal(en.exportCheckText(repMiss.checks[0]), "Parts of the video are black or silent, but we couldn't find the originals to compare them with, so we can't tell whether that's how they should be. The export was made; please watch and listen to it yourself from start to finish before you share it.");

  // EXPORT_CHECK_INCOMPLETE: execute server.js's blankCheck catch branch directly
  const blankCheckSrc = body(serverSrc, 'async function blankCheck(');
  const blankCheck = new Function('ExportCheck', 'FF', 'resolveSrc', blankCheckSrc + '\nreturn blankCheck;')(
    { ...C, check: async () => { throw new Error('simulated check crash'); } },
    { path: () => 'ffmpeg' },
    () => null
  );
  const sess = { check: C.cleanPlan({ video: [{ src: '/media/a.mp4', t: 0, at: 0 }], audio: [], silent: [] }), wav: null };
  const ret = await blankCheck(sess, 'out.mp4', null);
  a.deepEqual(ret, { ok: false, code: 'EXPORT_CHECK_INCOMPLETE', incomplete: true }, 'catch returns ok:false + EXPORT_CHECK_INCOMPLETE');
  a.equal(sess.checkIncomplete, true);
  const repInc = C.warningReport(sess.quiet, sess.unchecked, sess.uncheckedPicture, { checkIncomplete: sess.checkIncomplete });
  a.equal(repInc.ok, false);
  a.deepEqual(repInc.checks.map((c) => c.code), ['EXPORT_CHECK_INCOMPLETE']);
  a.equal(zh.exportCheckText(repInc.checks[0]), '成片已经导出，但导出后的检查没能做完，没法确认里面有没有黑屏或没声音的地方。请先自己从头看一遍、听一遍，再决定要不要发。');
  a.equal(en.exportCheckText(repInc.checks[0]), "The export was made, but the check after exporting couldn't finish, so we can't confirm whether it has black or silent parts. Please watch and listen to it yourself from start to finish before you share it.");
});

test('multi-track plan >256 entries: thin by unique timestamp and keep all tracks at each selected t (ReviewInbox 4851054809)', async () => {
  const mkPlan = (nTimes) => {
    const video = [];
    for (let i = 0; i < nTimes; i++) {
      // V1 is a black background, V2 has real picture at the same timestamp
      video.push({ src: '/media/black-bg.mp4', t: i * 0.5, at: i * 0.5 });
      video.push({ src: '/media/cam.mp4', t: i * 0.5, at: i * 0.5 });
    }
    return C.cleanPlan({ video, audio: [], silent: [] });
  };
  const run = async (ffmpeg, args) => {
    const s = args.join(' ');
    if (s.includes('scale=16:9')) {
      const lit = s.includes('cam.mp4') ? 200 : 0;
      return { ok: true, stdout: Buffer.alloc(144, lit), stderr: '', timedOut: false };
    }
    return { ok: true, stdout: Buffer.alloc(64 * 36, 0), stderr: '', timedOut: false };
  };

  // Case A: 300 unique timestamps × 2 tracks = 600 entries (>256 unique timestamps)
  const p300 = mkPlan(300);
  const t300 = new Set(p300.video.map((x) => x.t));
  a.equal(t300.size, 256, 'thinned to 256 unique timestamps');
  a.equal(p300.video.length, 512, 'both tracks kept at every selected timestamp');
  a.ok(p300.video.some((x) => x.src === '/media/cam.mp4'), 'V2 track is preserved');
  a.equal(p300.planned, 300);
  a.equal(p300.sampled, 256);
  a.equal(p300.thinned, 44);
  const r300 = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan: p300, resolve: (s) => s, silent: false, mix: null, timeoutMs: 1000, run });
  a.equal(r300.ok, false, 'all-black export with bright V2 must not pass');
  a.equal(r300.picture, true, 'must detect lost picture from V2');
  a.equal(C.failCode(r300), 'EXPORT_BLANK_PICTURE');

  // Case B: 200 unique timestamps × 2 tracks = 400 entries (>256 total entries, <=256 unique timestamps)
  const p200 = mkPlan(200);
  a.equal(new Set(p200.video.map((x) => x.t)).size, 200);
  a.equal(p200.video.length, 400, 'all 400 entries kept without dropping tracks');
  a.equal(p200.thinned, 0);
  const r200 = await C.check({ ffmpeg: 'ffmpeg', file: 'out.mp4', plan: p200, resolve: (s) => s, silent: false, mix: null, timeoutMs: 1000, run });
  a.equal(r200.ok, false);
  a.equal(r200.picture, true);
  a.equal(C.failCode(r200), 'EXPORT_BLANK_PICTURE');
});
