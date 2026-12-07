'use strict';
// #387: 「听最响的 6 秒」 / "Play loudest 6s" on candidate clip cards (Spec v1: #387 comment 7385123348).
// Covers L1 (window boundaries + visibility), L2 (projectJSON / undo / IN-OUT zero side-effects + full-card keep/place),
// L3 (auto-stop <= 0.25s + 4 interruptions: switch card / switch project / close panel / manual pause with 0 leaked timers),
// and L4 (pure local loudness cache: 0 network requests & 0 re-analysis during audition).

const test = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const H = require('../app/highlight-candidates');
const RangePlan = require('../range-plan');
const EditOps = require('../edit-ops');
const V = require('../ui-preferences');

function makeCurve(duration, step, fn) {
  const n = Math.ceil(duration / step - 1e-9);
  const values = [];
  for (let i = 0; i < n; i++) values.push(fn(i * step, i));
  return { step, values };
}

test('L1: loudestWindow covers normal long card, peak near start, peak near end, short card (<6s), tie breaks earliest, and missing loudness', () => {
  a.equal(typeof H.loudestWindow, 'function', 'loudestWindow exported on MontClipHighlightCandidates');

  // 1. Normal long card [10, 30), peak at 20.0 -> [18, 24]
  const normal = makeCurve(40, 0.5, (t) => (Math.abs(t - 20) < 1e-6 ? -6 : -30));
  const w1 = H.loudestWindow(normal, 10, 30);
  a.deepEqual(w1, { from: 18, to: 24, peak: 20, db: -6 });
  a.ok(w1.from >= 10 && w1.to <= 30 && w1.peak >= w1.from && w1.peak < w1.to);

  // 2. Peak near card start [10, 30), peak at 10.5 -> [8.5, 14.5] clamped/shifted to [10, 16]
  const nearStart = makeCurve(40, 0.5, (t) => (Math.abs(t - 10.5) < 1e-6 ? -5 : -32));
  const w2 = H.loudestWindow(nearStart, 10, 30);
  a.deepEqual(w2, { from: 10, to: 16, peak: 10.5, db: -5 });
  a.ok(w2.from >= 10 && w2.to <= 30 && w2.peak >= w2.from && w2.peak < w2.to);

  // 3. Peak near card end [10, 30), peak at 28.5 -> [26.5, 32.5] clamped/shifted to [24, 30]
  const nearEnd = makeCurve(40, 0.5, (t) => (Math.abs(t - 28.5) < 1e-6 ? -4 : -32));
  const w3 = H.loudestWindow(nearEnd, 10, 30);
  a.deepEqual(w3, { from: 24, to: 30, peak: 28.5, db: -4 });
  a.ok(w3.from >= 10 && w3.to <= 30 && w3.peak >= w3.from && w3.peak < w3.to);

  // 4. Card shorter than 6s [10, 14.5), peak at 13 -> plays full card [10, 14.5]
  const shortCard = makeCurve(20, 0.5, (t) => (Math.abs(t - 13) < 1e-6 ? -7 : -28));
  const w4 = H.loudestWindow(shortCard, 10, 14.5);
  a.deepEqual(w4, { from: 10, to: 14.5, peak: 13, db: -7 });
  a.ok(w4.peak >= w4.from && w4.peak < w4.to);

  // 5. Tied peaks inside [10, 30) at 14.0 and 23.0 (even with louder bins outside [10, 30) at 9.5 and 30.0) -> earliest 14.0 -> [12, 18]
  const tied = makeCurve(40, 0.5, (t) => {
    if (Math.abs(t - 9.5) < 1e-6 || Math.abs(t - 30.0) < 1e-6) return 0; // outside [10, 30)
    if (Math.abs(t - 14.0) < 1e-6 || Math.abs(t - 23.0) < 1e-6) return -8;
    return -30;
  });
  const w5 = H.loudestWindow(tied, 10, 30);
  a.deepEqual(w5, { from: 12, to: 18, peak: 14, db: -8 });

  // 6. Missing / empty / out-of-range / unmeasured (-90 floor) loudness -> null (no button fabricated)
  a.equal(H.loudestWindow(null, 10, 30), null);
  a.equal(H.loudestWindow(undefined, 10, 30), null);
  a.equal(H.loudestWindow({ step: 0.5, values: [] }, 10, 30), null);
  a.equal(H.loudestWindow(normal, 50, 60), null);
  a.equal(H.loudestWindow(normal, 20, 20), null);
  a.equal(H.loudestWindow({ step: 0.5, values: new Array(80).fill(-90) }, 10, 30), null);
  a.equal(H.loudestWindow({ step: 0.5, values: new Array(80).fill(NaN) }, 10, 30), null);
});

test('L1: bilingual UI copy and conditional button rendering in both Highlight candidates and Auto slices', () => {
  a.equal(V.t('zh-CN', 'own.hl-loudest'), '听最响的 6 秒');
  a.equal(V.t('en', 'own.hl-loudest'), 'Play loudest 6s');
  a.equal(V.t('zh-CN', 'own.as-loudest'), '听最响的 6 秒');
  a.equal(V.t('en', 'own.as-loudest'), 'Play loudest 6s');
  a.equal(V.t('zh-CN', 'own.hl-loudest-stop'), '停下');
  a.equal(V.t('en', 'own.hl-loudest-stop'), 'Stop');
  a.equal(V.t('zh-CN', 'own.as-loudest-stop'), '停下');
  a.equal(V.t('en', 'own.as-loudest-stop'), 'Stop');

  const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
  a.match(css, /\[data-hl-loudest\]\.on[\s\S]{0,120}#5b4be0/, 'active loudest button uses high-contrast >=4.5:1 fill #5b4be0');

  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'app.js'), 'utf8');
  const hlStart = app.indexOf('async function showHighlightCandidates(');
  const hlBody = app.slice(hlStart, app.indexOf('\n}\n', hlStart));
  a.match(hlBody, /data-hl-loudest/, 'Highlight candidate card wires data-hl-loudest');
  a.match(hlBody, /MontClipHighlightCandidates\.loudestWindow\(/, 'uses loudestWindow to decide visibility & bounds');
  a.doesNotMatch(hlBody, /fetch\(/, 'no network/re-analysis call inside showHighlightCandidates card actions');

  const asStart = app.indexOf('function autoCardHtml(');
  const asBody = app.slice(asStart, app.indexOf('function autoFooter(', asStart));
  a.match(asBody, /data-as-act="loudest"/, 'Auto-slices card wires data-as-act="loudest" when loudness exists');
});

/* ── Deterministic controller + card harness lifted from app/app.js ── */
function createEditorHarness({ lang = 'zh-CN', withLoudness = true } = {}) {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'app.js'), 'utf8');
  const liftFn = (sig) => {
    const i = app.indexOf(sig);
    a.ok(i >= 0, 'missing in app/app.js: ' + sig);
    const end = app.indexOf('\n}\n', i);
    a.ok(end > i, 'missing closing brace for: ' + sig);
    return app.slice(i, end + 3);
  };

  let nextTimerId = 1;
  const activeIntervals = new Map();
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = (id) => { activeIntervals.delete(id); };
  const tickTimers = (steps = 1) => {
    for (let s = 0; s < steps; s++) {
      for (const item of Array.from(activeIntervals.values())) item.fn();
    }
  };

  let fetchCalls = 0;
  let mixCalls = 0;
  const fakeFetch = () => { fetchCalls++; throw new Error('unexpected fetch during loudest preview'); };
  const fakeRenderAudioMix = () => { mixCalls++; throw new Error('unexpected renderAudioMix during loudest preview'); };

  class MiniEl {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this._className = '';
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.isConnected = false;
      this.open = false;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.textContent = '';
      this._html = '';
      this.listeners = new Map();
      this._classes = new Set();
      this.classList = {
        add: (...cs) => cs.forEach((c) => c && this._classes.add(c)),
        remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this._classes.has(c) : !!force;
          if (on) this._classes.add(c); else this._classes.delete(c);
          return on;
        },
        contains: (c) => this._classes.has(c),
      };
    }
    get className() { return Array.from(this._classes).join(' '); }
    set className(v) { this._classes.clear(); String(v || '').split(/\s+/).forEach((c) => c && this._classes.add(c)); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    addEventListener(type, fn, opts) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, once: !!(opts && opts.once) });
    }
    removeEventListener(type, fn) {
      if (!this.listeners.has(type)) return;
      this.listeners.set(type, this.listeners.get(type).filter((x) => x.fn !== fn));
    }
    dispatch(type, extra = {}) {
      const list = (this.listeners.get(type) || []).slice();
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.fn);
        entry.fn(Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, extra));
      }
    }
    click() { if (!this.disabled) this.dispatch('click'); }
    append(...els) {
      for (const el of els) {
        el.parentElement = this;
        el.isConnected = this.isConnected;
        this.children.push(el);
      }
    }
    remove() {
      this.isConnected = false;
      this.open = false;
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
    }
    showModal() { this.open = true; }
    close() { if (!this.open) return; this.open = false; this.dispatch('close'); }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      // Parse minimal controls needed by showHighlightCandidates & autoCardHtml
      const tagRe = /<(div|button|input|p|strong|ul|li|article|audio|footer)([^>]*)>([\s\S]*?)<\/\1>|<(input)([^>]*)\/?>/g;
      let m;
      while ((m = tagRe.exec(this._html))) {
        const tag = m[1] || m[4], attrs = m[2] || m[5] || '', inner = m[3] || '';
        const el = new MiniEl(tag);
        el.isConnected = this.isConnected;
        el.parentElement = this;
        el.textContent = inner.replace(/<[^>]+>/g, '');
        for (const am of attrs.matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
          const [, k, v = ''] = am;
          if (k === 'class') v.split(/\s+/).forEach((c) => el.classList.add(c));
          else if (k === 'disabled') el.disabled = true;
          else if (k === 'hidden') el.hidden = true;
          else if (k === 'checked') el.checked = true;
          else if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            el.dataset[camel] = v;
            el.setAttribute(k, v);
          } else el.setAttribute(k, v);
        }
        this.children.push(el);
        if (inner && /<(button|input|div)/.test(inner)) el.innerHTML = inner;
      }
    }
    get innerHTML() { return this._html; }
    querySelectorAll(sel) {
      const out = [];
      const match = (el) => {
        if (sel.startsWith('[') && sel.endsWith(']')) {
          const body = sel.slice(1, -1);
          const eq = body.indexOf('=');
          if (eq < 0) return el.attributes.has(body);
          const k = body.slice(0, eq), v = body.slice(eq + 1).replace(/^"|"$/g, '');
          return el.getAttribute(k) === v;
        }
        if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
        return el.tagName.toLowerCase() === sel.toLowerCase();
      };
      const walk = (node) => {
        for (const ch of node.children) {
          if (match(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    contains(target) {
      if (target === this) return true;
      return this.children.some((ch) => ch.contains && ch.contains(target));
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === '[data-as-act]' && cur.attributes && cur.attributes.has('data-as-act')) return cur;
        if (sel === '[data-as-card]' && cur.attributes && cur.attributes.has('data-as-card')) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  }

  class MiniAudioEl extends MiniEl {
    constructor() {
      super('audio');
      this.paused = true;
      this.currentTime = 0;
      this.readyState = 4;
      this.src = '';
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }

  const body = new MiniEl('body');
  body.isConnected = true;
  const document = {
    body,
    activeElement: null,
    createElement: (tag) => (tag === 'audio' ? new MiniAudioEl() : new MiniEl(tag)),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };

  const project = {
    name: 'Test stream',
    fps: 30,
    width: 1920,
    height: 1080,
    inPoint: 3.5,
    outPoint: 9.0,
    captionOmissions: [],
    disabledTracks: [],
    danmaku: [{ t: 12 }, { t: 12.2 }, { t: 12.4 }, { t: 12.6 }, { t: 32 }, { t: 32.2 }, { t: 32.4 }, { t: 32.6 }],
    media: [{ id: 'm1', name: 'stream.mp4', src: '/media/stream.mp4', kind: 'video', duration: 50, hasAudio: true, hasVideo: true }],
    clips: [
      { id: 'v1', kind: 'video', track: 'V1', mediaId: 'm1', start: 0, in: 0, duration: 50, props: { volume: 1 } },
      { id: 'c0', kind: 'caption', track: 'C1', start: 0, duration: 6, props: { text: '开场平静' } },
      { id: 'c1', kind: 'caption', track: 'C1', start: 10, duration: 20, props: { text: '第一段高潮长卡' } },
      { id: 'c2', kind: 'caption', track: 'C1', start: 32, duration: 14, props: { text: '第二段高潮长卡' } },
    ],
  };

  const state = {
    time: 0,
    playing: false,
    exporting: false,
    rendering: false,
    gesture: false,
    compCtx: null,
    workAreaPlay: true,
    previewRate: 1,
    audioHold: false,
    selIds: [],
    selId: null,
    source: { playing: false, time: 0 },
  };
  const runtime = {
    projectId: 'proj-1',
    undo: ['initial-snap'],
    redo: [],
    clipEls: new Map(),
    audio: { ctx: { resume() {} } },
    highlightFacts: null,
  };

  const loudnessCurve = withLoudness
    ? makeCurve(50, 0.5, (t) => {
        if (Math.abs(t - 20) < 1e-6) return -5;   // Card 1 [10, 30) -> loudest 6s [18, 24]
        if (Math.abs(t - 35) < 1e-6) return -6;   // Card 2 [32, 46) -> loudest 6s [33, 39]
        if (t >= 11 && t < 25) return -14;
        if (t >= 33 && t < 42) return -15;
        return -32;
      })
    : null;

  const sig = {
    duration: 50,
    sentences: [
      { id: 'c0', start: 0, end: 6, text: '开场平静' },
      { id: 'c1', start: 10, end: 30, text: '第一段高潮长卡' },
      { id: 'c2', start: 32, end: 46, text: '第二段高潮长卡' },
    ],
    loudness: loudnessCurve,
    danmaku: Array.from({ length: 30 }, (_, i) => ({ t: 11 + i * 0.2 })).concat([{ t: 1 }, { t: 2 }]),
  };

  const projectJSON = () => JSON.parse(JSON.stringify(project));
  const undoSnapshot = () => JSON.stringify({ project: projectJSON() });
  const pushUndo = (snap) => runtime.undo.push(snap);
  const applyProjectStub = (nextDoc) => {
    Object.assign(project, JSON.parse(JSON.stringify(nextDoc)));
  };

  // Lift real functions from app/app.js
  const blockStart = app.indexOf('/* ── Loudest 6s candidate preview (#387)');
  a.ok(blockStart >= 0, 'Loudest 6s preview controller block present in app/app.js');
  const blockEnd = app.indexOf('/* ── end Loudest 6s candidate preview (#387) ── */', blockStart);
  a.ok(blockEnd > blockStart, 'Loudest 6s preview controller end marker present in app/app.js');
  const controllerSrc = app.slice(blockStart, blockEnd);

  const playStopAtSrc = liftFn('function playStopAt(');
  const playSrc = liftFn('function play(');
  const pauseSrc = liftFn('function pause(');
  const keepHlSrc = liftFn('function keepHighlightRanges(');
  const showHlSrc = liftFn('async function showHighlightCandidates(');
  const autoListenSrc = liftFn('function autoListen(');
  const placeAutoSrc = liftFn('function placeAutoSlices(');

  const AUTO = { el: null, st: null };
  const autoState = () => AUTO.st;
  const autoRec = (mediaId) => (AUTO.st && AUTO.st.recs || []).find((r) => r.mediaId === mediaId) || null;
  const autoMedia = (mediaId) => project.media.find((m) => m.id === mediaId) || null;

  const fn = new Function(
    'env',
    `const {
      document, project, state, runtime, AUTO, autoState, autoRec, autoMedia,
      MontClipHighlightCandidates, MontClipRangePlan, EDIT,
      uiText, escapeHtml, setInterval, clearInterval, fetch, renderAudioMix,
      projectJSON, undoSnapshot, pushUndo, applyProjectImpl
    } = env;
    const hasWorkArea = () => project.inPoint != null || project.outPoint != null;
    const projDur = () => project.clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    const playRange = () => ({ start: project.inPoint ?? 0, end: Math.max(project.outPoint ?? projDur(), project.inPoint ?? 0) });
    const playLimited = () => state.workAreaPlay && !state.exporting && hasWorkArea();
    const playRate = () => state.previewRate;
    const setPreviewRate = (r) => { state.previewRate = r; };
    const setTime = (t) => { state.time = Math.max(0, t); };
    const setAudioHold = () => {};
    const pauseSource = () => {};
    const isSourceMode = () => false;
    const setMonitorMode = () => {};
    const ensureAudio = () => runtime.audio;
    const syncPlayButton = () => {};
    const noteActivity = () => {};
    const syncMedia = () => {};
    const finishExport = () => {};
    const setSelection = (ids) => { state.selIds = ids; state.selId = ids[0] || null; };
    const scheduleSave = () => {};
    const renderTranscript = () => {};
    const renderAll = () => {};
    const toast = () => {};
    const highlightSignals = async () => env.sig;
    const highlightReasonText = (r) => ({ text: r.signal, title: r.signal });
    const playerStart = () => 0;
    const setPlayerStart = () => {};
    const sourceEditTracks = () => ['V1', 'A1'];
    const eventIdOf = () => 'ev-1';
    const autoSubMode = () => 'none';
    const selectClip = (id) => setSelection([id]);
    const setSideTab = () => {};
    const ensurePlayheadVisible = () => {};
    const applyProject = (d) => { if (typeof stopLoudestPreview === 'function') stopLoudestPreview(); applyProjectImpl(d); };
    ${controllerSrc}
    ${playStopAtSrc}
    ${playSrc}
    ${pauseSrc}
    ${keepHlSrc}
    ${showHlSrc}
    ${autoListenSrc}
    ${placeAutoSrc}
    return { showHighlightCandidates, keepHighlightRanges, autoListen, placeAutoSlices, play, pause, playStopAt, setTime, applyProject, startLoudestPreview, stopLoudestPreview, autoLoudestToggle, getActive: () => loudestPreview };`
  )({
    document, project, state, runtime, AUTO, autoState, autoRec, autoMedia, sig,
    MontClipHighlightCandidates: H,
    MontClipRangePlan: RangePlan,
    EDIT: {
      overwriteAt: (m, s, dur, at) => {
        const clip = { id: 'placed_1', kind: m.kind, track: 'V1', mediaId: m.id, start: at, in: s, duration: dur, props: { volume: 1 } };
        project.clips.push(clip);
        return { clip };
      },
    },
    uiText: (k, vars) => V.t(lang, k, vars),
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    fetch: fakeFetch,
    renderAudioMix: fakeRenderAudioMix,
    projectJSON,
    undoSnapshot,
    pushUndo,
    applyProjectImpl: applyProjectStub,
  });

  return {
    ...fn,
    document, project, state, runtime, AUTO,
    projectJSON, activeIntervals, tickTimers,
    getFetchCalls: () => fetchCalls,
    getMixCalls: () => mixCalls,
    MiniAudioEl, MiniEl,
  };
}

test('L2 + L3 + L4 (Highlight candidates): auto-stop <=0.25s, 4 interruptions, zero project/undo/IN-OUT pollution, full-card keep, 0 network calls', async () => {
  const h = createEditorHarness({ withLoudness: true });
  const beforeDoc = JSON.stringify(h.projectJSON());

  await h.showHighlightCandidates();
  const dialog = h.document.body.querySelector('.highlight-dialog');
  a.ok(dialog && dialog.open, 'highlight dialog opened');
  const cards = dialog.querySelectorAll('.hl-card');
  a.equal(cards.length, 2, 'two candidate cards');

  const btn1 = cards[0].querySelector('[data-hl-loudest]');
  const btn2 = cards[1].querySelector('[data-hl-loudest]');
  a.ok(btn1 && btn2, 'both loudness-backed cards show Play loudest 6s');
  a.equal(btn1.textContent, '听最响的 6 秒');
  a.equal(btn1.getAttribute('aria-pressed'), 'false');

  // Click card 1 ([10, 30), peak 20 -> window [18, 24], even though project IN/OUT is [3.5, 9.0] with workAreaPlay=true!)
  btn1.click();
  a.equal(h.state.playing, true);
  a.equal(h.state.time, 18, 'jumped directly to [peak - 2s]');
  a.equal(btn1.getAttribute('aria-pressed'), 'true');
  a.equal(btn1.classList.contains('on'), true);
  a.equal(btn1.textContent, '停下', 'active button label changes to 停下 while playing');
  a.equal(h.playStopAt(50), 24, 'playStopAt caps playback at temporary window end 24s');

  // L2 during playback: projectJSON, IN/OUT, undo stack untouched
  a.equal(JSON.stringify(h.projectJSON()), beforeDoc, 'projectJSON untouched while previewing');
  a.equal(h.project.inPoint, 3.5);
  a.equal(h.project.outPoint, 9.0);
  a.equal(h.runtime.undo.length, 1);

  // Interruption 1: Switch to card 2 ([32, 46), peak 35 -> [33, 39]) mid-playback
  btn2.click();
  a.equal(h.activeIntervals.size, 1, 'no leaked timer from card 1');
  a.equal(btn1.getAttribute('aria-pressed'), 'false', 'card 1 button returned to idle');
  a.equal(btn1.classList.contains('on'), false);
  a.equal(btn1.textContent, '听最响的 6 秒', 'card 1 button label restored on switch');
  a.equal(btn2.getAttribute('aria-pressed'), 'true', 'card 2 button active');
  a.equal(btn2.textContent, '停下', 'card 2 button label is 停下 while playing');
  a.equal(h.state.playing, true);
  a.equal(h.state.time, 33, 'jumped to card 2 window start');

  // Auto-stop at window end (39s): advance playhead to 39.02s and tick
  h.state.time = 39.02;
  h.tickTimers(1);
  a.equal(h.state.playing, false, 'auto-paused at window end');
  a.ok(Math.abs(h.state.time - 39) <= 0.25, 'stop accuracy <= 0.25s');
  a.equal(btn2.getAttribute('aria-pressed'), 'false', 'button restored to idle after auto-stop');
  a.equal(btn2.textContent, '听最响的 6 秒', 'button label restored after auto-stop');
  a.equal(h.activeIntervals.size, 0, 'timer cleared on auto-stop');
  a.equal(h.state.workAreaPlay, true, 'workAreaPlay setting restored');

  // Interruption 2: Click same button again while playing -> immediate pause
  btn1.click();
  a.equal(h.state.playing, true);
  btn1.click();
  a.equal(h.state.playing, false, 'second click immediately pauses');
  a.equal(btn1.getAttribute('aria-pressed'), 'false');
  a.equal(h.activeIntervals.size, 0);

  // Interruption 2b: Manual pause() while playing -> immediate cleanup
  btn1.click();
  a.equal(h.state.playing, true);
  h.pause();
  a.equal(h.state.playing, false);
  a.equal(btn1.getAttribute('aria-pressed'), 'false');
  a.equal(h.activeIntervals.size, 0);

  // Original Go to button switches to playing from card start c.from (10s) without the 6s cap
  btn1.click();
  a.equal(h.state.time, 18);
  cards[0].querySelector('[data-hl-jump]').click();
  a.equal(h.activeIntervals.size, 0, 'loudest timer cleared when Go to is clicked');
  a.equal(btn1.getAttribute('aria-pressed'), 'false');
  a.equal(h.state.time, 10, 'Go to plays from card start c.from');
  a.equal(h.state.playing, true);
  h.pause();
  dialog.showModal();

  // Interruption 3: Close candidate panel while playing -> immediate stop & timer cleanup
  btn1.click();
  a.equal(h.state.playing, true);
  a.equal(h.activeIntervals.size, 1);
  dialog.close();
  a.equal(h.state.playing, false, 'closing panel stops playback immediately');
  a.equal(h.activeIntervals.size, 0, 'closing panel clears timer');

  // Re-open to test Interruption 4: Switch project while playing -> immediate stop & timer cleanup
  await h.showHighlightCandidates();
  const dialog2 = h.document.body.querySelector('.highlight-dialog');
  const card2Btn = dialog2.querySelectorAll('.hl-card')[0].querySelector('[data-hl-loudest]');
  card2Btn.click();
  a.equal(h.state.playing, true);
  a.equal(h.activeIntervals.size, 1);

  // Verify L2 before project switch: still zero mutation to projectJSON / IN-OUT / undo
  a.equal(JSON.stringify(h.projectJSON()), beforeDoc, 'zero mutation to projectJSON after all previews');
  a.equal(h.project.inPoint, 3.5);
  a.equal(h.project.outPoint, 9.0);
  a.equal(h.runtime.undo.length, 1);

  // L4: zero network or re-analysis calls throughout
  a.equal(h.getFetchCalls(), 0);
  a.equal(h.getMixCalls(), 0);

  // Switch project -> immediately stops
  const switched = h.projectJSON();
  switched.name = 'Other project';
  h.runtime.projectId = 'proj-2';
  h.applyProject(switched);
  a.equal(h.state.playing, false, 'switching project stops playback immediately');
  a.equal(h.activeIntervals.size, 0, 'switching project clears timer');
  a.equal(card2Btn.getAttribute('aria-pressed'), 'false');

  // L2 Keep comparison: keeping card [10, 30) after preview produces exact same timeline as keeping without preview
  const hDirect = createEditorHarness({ withLoudness: true });
  const hAfterPreview = createEditorHarness({ withLoudness: true });
  await hAfterPreview.showHighlightCandidates();
  const dPv = hAfterPreview.document.body.querySelector('.highlight-dialog');
  const pvCard = dPv.querySelectorAll('.hl-card')[0];
  pvCard.querySelector('[data-hl-loudest]').click();
  hAfterPreview.state.time = 24;
  hAfterPreview.tickTimers(1);

  hDirect.keepHighlightRanges([{ from: 10, to: 30 }]);
  const pick = pvCard.querySelector('[data-hl-pick]');
  pick.checked = true;
  pick.dispatch('change');
  dPv.querySelector('[data-hl-keep]').click();
  a.deepEqual(hAfterPreview.projectJSON(), hDirect.projectJSON(), 'kept timeline after preview equals direct keep of full [from, to)');
});

test('L1 + L4 (No loudness data): Highlight candidate card without loudness hides Play loudest 6s and keeps Go to', async () => {
  const h = createEditorHarness({ withLoudness: false });
  await h.showHighlightCandidates();
  const dialog = h.document.body.querySelector('.highlight-dialog');
  const cards = dialog.querySelectorAll('.hl-card');
  a.ok(cards.length >= 1, 'danmaku-backed candidate card still rendered');
  for (const card of cards) {
    a.equal(card.querySelector('[data-hl-loudest]'), null, 'no loudest button when loudness is absent');
    a.ok(card.querySelector('[data-hl-jump]'), 'original Go to button remains');
  }
  a.equal(h.getFetchCalls(), 0);
  a.equal(h.getMixCalls(), 0);
});

test('L2 + L3 + L4 (Auto slices cards): audio preview auto-stops, handles 4 interruptions, and places full [s, e) range', () => {
  const h = createEditorHarness({ withLoudness: true });
  const audio = new h.MiniAudioEl();
  const dlg = new h.MiniEl('dialog');
  dlg.isConnected = true;
  dlg.open = true;
  const btnA = new h.MiniEl('button');
  const btnB = new h.MiniEl('button');
  btnA.setAttribute('data-as-act', 'loudest');
  btnB.setAttribute('data-as-act', 'loudest');
  dlg.append(audio, btnA, btnB);
  h.document.body.append(dlg);
  h.AUTO.el = dlg;

  const curve = makeCurve(50, 0.5, (t) => (Math.abs(t - 20) < 1e-6 ? -5 : Math.abs(t - 35) < 1e-6 ? -6 : -30));
  const cardA = { id: 'm1_m100', mediaId: 'm1', kind: 'moment', s: 10, e: 30, on: true, picked: true, reasons: [] };
  const cardB = { id: 'm1_m320', mediaId: 'm1', kind: 'moment', s: 32, e: 46, on: true, picked: true, reasons: [] };
  h.AUTO.st = { projectId: 'proj-1', step: 'review', recs: [{ mediaId: 'm1', duration: 50, loudness: curve }], clips: [cardA, cardB], dropped: [], hist: [], histKept: [] };

  const beforeDoc = JSON.stringify(h.projectJSON());

  // Start card A -> [18, 24]
  h.autoLoudestToggle(cardA, btnA);
  a.equal(audio.paused, false);
  a.equal(audio.currentTime, 18);
  a.equal(btnA.getAttribute('aria-pressed'), 'true');

  // Switch to card B -> [33, 39], old timer cleared
  h.autoLoudestToggle(cardB, btnB);
  a.equal(h.activeIntervals.size, 1);
  a.equal(btnA.getAttribute('aria-pressed'), 'false');
  a.equal(btnB.getAttribute('aria-pressed'), 'true');
  a.equal(audio.currentTime, 33);

  // Auto-stop at 39s
  audio.currentTime = 39.01;
  h.tickTimers(1);
  a.equal(audio.paused, true);
  a.equal(btnB.getAttribute('aria-pressed'), 'false');
  a.equal(h.activeIntervals.size, 0);

  // Close panel while playing -> stops audio & clears timer
  h.autoLoudestToggle(cardA, btnA);
  a.equal(audio.paused, false);
  h.stopLoudestPreview();
  a.equal(audio.paused, true);
  a.equal(h.activeIntervals.size, 0);

  // Zero mutation to projectJSON, IN/OUT, undo stack, and card [s, e)
  a.equal(JSON.stringify(h.projectJSON()), beforeDoc);
  a.equal(h.project.inPoint, 3.5);
  a.equal(h.project.outPoint, 9.0);
  a.equal(h.runtime.undo.length, 1);
  a.equal(h.AUTO.st.hist.length, 0);

  // Placing cardA onto timeline places full [10, 30) (duration 20), not [18, 24]
  h.placeAutoSlices([cardA]);
  const placed = h.project.clips[h.project.clips.length - 1];
  a.equal(placed.in, 10);
  a.equal(placed.duration, 20);
  a.equal(h.getFetchCalls(), 0);
});

test('L1 + L4 (Auto slices card markup & local signals cache): hides button without loudness and reads cached loudness with 0 re-decode', async () => {
  const os = require('node:os');
  const { createSignals } = require('../server/signals');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-387-sig-'));
  try {
    const mediaFile = path.join(tmp, 'sample.mp4');
    fs.writeFileSync(mediaFile, 'fake-media-bytes');
    const st = fs.statSync(mediaFile);
    const crypto = require('node:crypto');
    const key = crypto.createHash('sha256').update(path.basename(mediaFile) + '\0' + st.size + '\0' + Math.round(st.mtimeMs)).digest('hex').slice(0, 32);
    const cachedDoc = { v: 1, step: 0.5, values: [-30, -28, -6, -25, -30], duration: 2.5 };
    fs.writeFileSync(path.join(tmp, key + '.loudness.json'), JSON.stringify(cachedDoc));

    let ffmpegSpawns = 0;
    const signals = createSignals({
      dir: tmp,
      ffmpeg: () => { ffmpegSpawns++; throw new Error('must not spawn ffmpeg when cache exists'); },
    });
    const readBack = await signals.loudness(mediaFile);
    a.deepEqual(readBack, cachedDoc);
    a.equal(ffmpegSpawns, 0, '0 ffmpeg spawns when local loudness cache exists');

    // Verify autoCardHtml renders [data-as-act="loudest"] iff loudness data exists
    const app = fs.readFileSync(path.join(__dirname, '..', 'app', 'app.js'), 'utf8');
    const cardIdx = app.indexOf('function autoCardHtml(');
    const cardFnSrc = app.slice(cardIdx, app.indexOf('\n}\n', cardIdx) + 3);
    const renderCard = (recLoudness) => new Function(
      'MontClipAutoSlices', 'MontClipHighlightCandidates', 'V', 'recLoudness',
      `const escapeHtml = (s) => String(s ?? '');
       const autoSay = (k, vars) => V.t('zh-CN', 'own.' + k, vars);
       const highlightReasonText = (r) => ({ text: r.signal, title: r.signal });
       const autoState = () => ({ subs: false });
       const autoSubMode = () => 'none';
       const autoSubCount = () => null;
       const autoName = () => '片段 1';
       const autoKindLineHtml = () => '';
       const autoHabitLineHtml = () => '';
       const autoEdgeHtml = () => '';
       const autoLyricsAvailable = () => false;
       const autoSongKey = (k) => k;
       const loudestPreview = null;
       const autoLoudestWindow = (c) => recLoudness ? MontClipHighlightCandidates.loudestWindow(recLoudness, c.s, c.e) : null;
       ${cardFnSrc}
       return autoCardHtml({ id: 'c1', mediaId: 'm1', kind: 'moment', s: 0, e: 2.5, on: true, reasons: [] }, 0);`
    )(require('../auto-slices'), H, V, recLoudness);

    const htmlWithLoudness = renderCard(cachedDoc);
    a.match(htmlWithLoudness, /data-as-act="loudest"/, 'shows Play loudest 6s when local loudness cache exists');
    a.match(htmlWithLoudness, /听最响的 6 秒/);

    const htmlWithoutLoudness = renderCard(null);
    a.doesNotMatch(htmlWithoutLoudness, /data-as-act="loudest"/, 'hides Play loudest 6s when local loudness cache is absent');
    a.match(htmlWithoutLoudness, /data-as-act="play"/, 'keeps original preview button');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ReviewInbox + VV regression: Auto-slices autoListen <-> autoLoudestToggle handoff without _asStopAt truncation and bilingual Stop/Play label toggle', async () => {
  const h = createEditorHarness({ lang: 'zh-CN', withLoudness: true });
  const audio = new h.MiniAudioEl();
  audio.setAttribute('data-as-audio', '');
  const dlg = new h.MiniEl('dialog');
  dlg.isConnected = true;
  dlg.open = true;
  const cardEl = new h.MiniEl('article');
  cardEl.setAttribute('data-as-card', 'm1_m100');
  const btnA = new h.MiniEl('button');
  btnA.setAttribute('data-as-act', 'loudest');
  btnA.textContent = '听最响的 6 秒';
  cardEl.append(btnA);
  dlg.append(audio, cardEl);
  h.document.body.append(dlg);
  h.AUTO.el = dlg;

  const curve = makeCurve(50, 0.5, (t) => (Math.abs(t - 20) < 1e-6 ? -5 : -30));
  const cardA = { id: 'm1_m100', mediaId: 'm1', kind: 'moment', s: 10, e: 30, on: true, picked: true, reasons: [] };
  h.AUTO.st = { projectId: 'proj-1', step: 'review', recs: [{ mediaId: 'm1', duration: 50, loudness: curve }], clips: [cardA], dropped: [], hist: [], histKept: [] };

  // 1. Start autoListen ("听开头") on [10, 30) -> registers _asStopAt at 18s
  h.autoListen(cardA, 's');
  a.equal(audio.paused, false);
  a.equal(audio.currentTime, 10);
  a.equal(typeof audio._asStopAt, 'function', 'autoListen registered _asStopAt');

  // Mid-playback (12s < 18s), user clicks "听最响的 6 秒" -> jumps to [18, 24)
  audio.currentTime = 12;
  h.autoLoudestToggle(cardA, btnA);
  a.equal(audio._asStopAt, null, 'stale _asStopAt cleared before loudest preview takes over');
  a.equal(audio.paused, false);
  a.equal(audio.currentTime, 18);
  a.equal(btnA.textContent, '停下');
  a.equal(btnA.getAttribute('aria-pressed'), 'true');

  // Next timeupdate events at 18.5s and 21.0s (>= 18s intro end!) MUST NOT pause playback!
  audio.currentTime = 18.5;
  audio.dispatch('timeupdate');
  h.tickTimers(1);
  a.equal(audio.paused, false, 'not truncated at 18.5s by stale _asStopAt');
  a.equal(btnA.textContent, '停下');

  audio.currentTime = 21.0;
  audio.dispatch('timeupdate');
  h.tickTimers(1);
  a.equal(audio.paused, false, 'still playing through peak at 21.0s');

  // Reaches loudest 6s end (24.0s) -> auto-pauses and restores label
  audio.currentTime = 24.0;
  h.tickTimers(1);
  a.equal(audio.paused, true, 'auto-paused at loudest window end 24s');
  a.equal(btnA.textContent, '听最响的 6 秒');
  a.equal(btnA.getAttribute('aria-pressed'), 'false');

  // 2. Pending loadedmetadata race: autoListen queued while readyState=0, then autoLoudestToggle clicked before metadata arrives
  audio.readyState = 0;
  audio.paused = true;
  h.autoListen(cardA, 's');
  h.autoLoudestToggle(cardA, btnA);
  audio.readyState = 4;
  audio.dispatch('loadedmetadata');
  a.equal(audio.currentTime, 18, 'pending autoListen loadedmetadata callback did not overwrite seek back to 10s');
  a.equal(audio.paused, false);

  // 3. Reverse switch: while autoLoudestToggle is playing, user clicks autoListen ("听开头")
  h.autoListen(cardA, 's');
  a.equal(h.getActive(), null, 'loudestPreview cleared immediately on autoListen');
  a.equal(h.activeIntervals.size, 0, 'loudestPreview timer cleared on autoListen');
  a.equal(btnA.textContent, '听最响的 6 秒', 'loudest button label restored when switching back to autoListen');
  a.equal(btnA.getAttribute('aria-pressed'), 'false');
  a.equal(btnA.classList.contains('on'), false);
  a.equal(audio.currentTime, 10);
  a.equal(audio.paused, false);

  // 4. English Stop / Play loudest 6s toggle on Highlight candidates & Auto-slices
  const hEn = createEditorHarness({ lang: 'en', withLoudness: true });
  await hEn.showHighlightCandidates();
  const enBtn = hEn.document.body.querySelector('.highlight-dialog').querySelector('[data-hl-loudest]');
  a.equal(enBtn.textContent, 'Play loudest 6s');
  enBtn.click();
  a.equal(enBtn.textContent, 'Stop');
  enBtn.click();
  a.equal(enBtn.textContent, 'Play loudest 6s');
});
