'use strict';
/* The editor's own downloads (an export from /exports/, captions or a mapping from a blob). VV, package fccc225: the
   Save dialog's title was the download URL, and every export stayed behind as a hidden copy in workspace/exports.
   attach() gives the dialog a plain title in the interface language and the file name, and once this session's export
   is saved, removes its copy (see attach). */
const fs = require('node:fs'), path = require('node:path');

const TITLES = {
  'zh-CN': { video: '保存导出的视频', captions: '保存字幕', file: '保存导出的文件' },
  en: { video: 'Save the exported video', captions: 'Save captions', file: 'Save the exported file' },
};
const VIDEO = new Set(['.mp4', '.mov', '.mkv', '.webm', '.mxf', '.m4v']), CAPTIONS = new Set(['.srt', '.vtt']);

function saveDialogOptions(filename, language, downloadsDir) {
  const t = TITLES[language] || TITLES['zh-CN'], ext = path.extname(filename).toLowerCase();
  const title = VIDEO.has(ext) ? t.video : CAPTIONS.has(ext) ? t.captions : t.file;
  return { title, defaultPath: downloadsDir ? path.join(downloadsDir, filename) : filename };
}

/* Where a save landed, for the page's 「已存进「切片」文件夹」 (#283, #248): the last folder's display name only — the page
   never gets a path or the user name. → {kind, label}: named (label = that folder's name; the system's Desktop,
   Downloads, Videos … by the name the interface language shows), home (her personal folder: its name is her user
   name, so no label), none (a drive's root, or nothing that can be said). file: the name it was saved under (she may
   have renamed it in the save window) — a file name, never a path. */
const SYSTEM_NAMES = { desktop: ['Desktop', '桌面'], downloads: ['Downloads', '下载'], videos: ['Videos', '视频'], documents: ['Documents', '文档'], music: ['Music', '音乐'], pictures: ['Pictures', '图片'] };
function savedFolder(saved, { language, home = '', system = {}, user = '' } = {}) {
  if (typeof saved !== 'string' || !saved) return { kind: 'none', label: '', file: '' };
  const P = /^[A-Za-z]:[\\/]|^\\\\/.test(saved) ? path.win32 : path.posix;
  const norm = (p) => { if (typeof p !== 'string' || !p) return ''; const r = P.resolve(p).replace(/[\\/]+$/, ''); return P === path.win32 ? r.toLowerCase() : r; };
  const dir = P.dirname(P.resolve(saved)), key = norm(dir), file = P.basename(P.resolve(saved)).slice(0, 255), none = { kind: 'none', label: '', file };
  if (P.dirname(dir) === dir) return none;
  if (home && key === norm(home)) return { kind: 'home', label: '', file };
  for (const [k, names] of Object.entries(SYSTEM_NAMES)) if (system && system[k] && key === norm(system[k])) return { kind: 'named', label: names[language === 'en' ? 0 : 1], file };
  // straight into another account's folder (C:\\Users\\Someone beside her own): its name is that account's name
  if (home && norm(P.dirname(dir)) === norm(P.dirname(P.resolve(home)))) return none;
  const label = P.basename(dir), low = label.toLowerCase();
  if (!label || (user && low === String(user).toLowerCase()) || (home && low === P.basename(P.resolve(home)).toLowerCase())) return none;
  return { kind: 'named', label: label.slice(0, 80), file };
}

// The workspace file behind an /exports/<name> download of this origin; null for anything else.
function exportCopy(url, { origin, exportsDir }) {
  let u; try { u = new URL(url); } catch { return null; }
  if (u.origin !== origin || !u.pathname.startsWith('/exports/')) return null;
  const raw = u.pathname.slice('/exports/'.length);
  if (!raw || raw.includes('/')) return null;
  let name; try { name = decodeURIComponent(raw); } catch { return null; }
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || path.basename(name) !== name) return null;
  return path.join(exportsDir, name);
}

/* The copy is removed only when all three hold (QQ / Deja, 0a2c13b): `expected` — the page's own export download asked
   for this file; `claim(name)` — the server says it is this session's new export (registered by /api/export/end, once);
   and the save completed somewhere other than the copy itself. A cancel or a failed save keeps it: it may be the only
   copy of a long render. onDone hears every outcome ({state, name, removed}).
   One download of an export file at a time (VV, 71cd650): while one is open, attach refuses another of the same file
   (returns false; the caller cancels it), so a copy is never removed while a second save is still reading it.
   `busy` holds the open ones; `take(name)` uses up the page's expectation — only for a download that goes ahead. */
function attach(item, { origin, exportsDir, language, downloadsDir, onDone, onSaved, folderOf = null, expected, take = () => false, claim = async () => false, busy = new Set(),
  stallMs = 120000, checkMs = 5000 } = {}) {
  const copy = exportCopy(item.getURL(), { origin, exportsDir });
  const key = copy ? path.resolve(copy).toLowerCase() : null;
  if (key && busy.has(key)) return false;
  if (key) busy.add(key);
  const name = item.getFilename();
  if (expected === undefined) expected = take(name) === true;
  item.setSaveDialogOptions(saveDialogOptions(name, language, downloadsDir));
  /* Every download ends exactly once (VV, 2333c24): 'done', or — when Chromium reports an interruption only through
     'updated' (saving over a file another program holds open), or nothing moves for stallMs after the save path is
     set — as interrupted, with the download cancelled. Progress keeps it alive; while the save window is still open
     (no save path yet) the watchdog does not run. */
  let ended = false, last = Date.now();
  const watchdog = setInterval(() => {
    if (ended || !item.getSavePath()) { last = item.getSavePath() ? last : Date.now(); return; }
    if (Date.now() - last > stallMs) end('interrupted', true);
  }, checkMs);
  if (watchdog.unref) watchdog.unref();
  const end = async (state, cancel) => {
    if (ended) return;
    ended = true; clearInterval(watchdog);
    if (key) busy.delete(key);
    if (cancel) { try { item.cancel(); } catch { /* already gone */ } }
    let removed = false;
    const saved = state === 'completed' ? item.getSavePath() : '';
    // Main-process-only receipt, never part of onDone's renderer payload.
    if (copy && expected && path.basename(copy) === name && saved && onSaved) onSaved(copy, saved);
    // one name throughout (QQ, 71cd650): the file the URL points at must be the one the page asked for and the server
    // made; when the download's file name differs, nothing is removed
    if (copy && expected && path.basename(copy) === name && saved && path.resolve(saved).toLowerCase() !== path.resolve(copy).toLowerCase()) {
      let fresh = false; try { fresh = (await claim(path.basename(copy))) === true; } catch { fresh = false; }
      // the server may still be closing its read of the file: try again for a few seconds, then leave it
      if (fresh) removed = await new Promise((resolve) => { const remove = (tries) => { try { fs.rmSync(copy, { force: true }); resolve(true); } catch { if (tries > 0) setTimeout(() => remove(tries - 1), 500); else resolve(false); } }; remove(10); });
    }
    // where it landed, as the last folder's display name (savedFolder): only for a save that completed
    let folder = { kind: 'none', label: '', file: '' };
    if (saved && folderOf) { try { const f = folderOf(saved); if (f && typeof f.kind === 'string') folder = { kind: f.kind, label: String(f.label || ''), file: String(f.file || '') }; } catch { /* nothing to say */ } }
    if (onDone) onDone(folderOf ? { state, name, removed, folder } : { state, name, removed });
  };
  item.on('updated', (_e, state) => { last = Date.now(); if (state === 'interrupted') end('interrupted', true); });
  item.once('done', (_e, state) => end(state, false));
  return true;
}

module.exports = { saveDialogOptions, exportCopy, attach, savedFolder, SYSTEM_NAMES };
