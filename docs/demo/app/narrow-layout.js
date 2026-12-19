/* Narrow windows (VV, 2026-11-02): tools that do not fit a bar go into that bar's
   "More" menu instead of being cut off, and the timeline never takes the room the
   preview and the player need. Pure planning functions (tested in Node) plus a small
   DOM helper that moves the real elements, so their listeners and state come along. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else {
    root.MontClipNarrow = factory();
    // before app.js reads the timeline's height (this file is loaded first): see migrateTimelineHeight
    try { root.MontClipNarrow.migrateTimelineHeight(root.localStorage, root.innerHeight); } catch { }
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  // The upper area keeps room for the monitor header, the player and a picture;
  // the timeline keeps its toolbar, the ruler and one track.
  const UPPER_MIN = 150, TIMELINE_MIN = 140;
  // The side edges (MontClip#270, JJ's spec v3): the least width of the media panel (150), of the inspector (260; the
  // assistant's panel 280) and of the preview between them (280: its player buttons stay out of "More") — the same
  // numbers as the columns in style.css. A side panel is at most 40% of the window's width; the assistant's panel keeps
  // the 34% it had.
  const SIDE_LEFT_MIN = 150, SIDE_RIGHT_MIN = 260, SIDE_CENTER_MIN = 280, SIDE_AGENT_MIN = 280, SIDE_MAX_SHARE = 0.4, SIDE_AGENT_SHARE = 0.34;
  const sideMins = (agentOpen) => ({ left: SIDE_LEFT_MIN, right: agentOpen ? SIDE_AGENT_MIN : SIDE_RIGHT_MIN, center: SIDE_CENTER_MIN });

  /** The width a side panel gets when its edge is dragged to `want`: never under its own least width, and never so
      wide that the preview drops under its least width or the other side panel (`other`, as wide as it is now) is
      pushed. total: the width of the whole upper row; gap: between two panels. A row too narrow for all three
      leaves `min`. */
  function sideWidth({ want, min, other, total, gap = 0, centerMin = SIDE_CENTER_MIN, windowWidth = Infinity, maxShare = SIDE_MAX_SHARE, pair = false }) {
    // two columns (preview + one side panel, #270 v4): all the room beside the preview's least; no three-column share
    if (pair) {
      const pmax = Math.floor(total - gap - centerMin);
      const pw = Math.round(want === Infinity ? pmax : Number.isFinite(want) ? want : min);
      return Math.max(min, Math.min(pw, Math.max(min, pmax)));
    }
    // …and never more than its share of the window (40%; the assistant's panel 34%)
    const max = Math.min(Math.floor(total - 2 * gap - centerMin - other), Math.floor(windowWidth * maxShare));
    // Infinity: as wide as it may get (aria-valuemax asks this); no number: its least width
    const w = Math.round(want === Infinity ? max : Number.isFinite(want) ? want : min);
    return Math.max(min, Math.min(w, Math.max(min, max)));
  }

  /* The timeline's height (MontClip#270, DD on #354): until #270 style.css held the timeline at 32% of the window
     whatever height was stored, and adding a track stored "every track fits", uncapped. With that cap gone, a height an
     older version stored would make the timeline grow by itself after an update. So once, the first time this version
     runs, a stored height over 32% of the window is brought down to it — what she saw — and marked done; a height she
     drags to after that is hers. TL_H_KEY and the 32% are app.js's TL_H_KEY and TL_DEFAULT_SHARE (a test checks).
     → the height written back, or null when nothing changed. */
  const TL_H_KEY = "fablecut-timeline-h", TL_H_MIGRATED_KEY = "montclip-timeline-h-v2", TL_DEFAULT_SHARE = 0.32;
  function migrateTimelineHeight(storage, innerHeight) {
    const cap = Math.round(innerHeight * TL_DEFAULT_SHARE);
    if (!storage || !(cap > 0) || storage.getItem(TL_H_MIGRATED_KEY)) return null;   // no window yet: next time
    const saved = parseFloat(storage.getItem(TL_H_KEY));
    const capped = saved > cap ? cap : null;
    if (capped != null) storage.setItem(TL_H_KEY, String(capped));
    storage.setItem(TL_H_MIGRATED_KEY, "1");
    return capped;
  }

  /** items: [{id, width, rank}] in bar order; rank null = never moves, higher ranks leave first.
      Returns {keep, more, needsMore}: what stays (in order), what moves (in the order it left). */
  function planOverflow(items, { available, gap = 0, moreWidth = 0 }) {
    const span = (list) => list.reduce((s, x) => s + x.width, 0) + gap * Math.max(0, list.length - 1);
    if (span(items) <= available) return { keep: items.map((x) => x.id), more: [], needsMore: false };
    const keep = items.slice(), more = [];
    const movable = items.filter((x) => x.rank != null).sort((a, b) => b.rank - a.rank);
    for (const x of movable) {
      if (span(keep) + gap + moreWidth <= available) break;
      keep.splice(keep.indexOf(x), 1); more.push(x.id);
    }
    return { keep: keep.map((x) => x.id), more, needsMore: more.length > 0 };
  }

  /** The largest timeline height that still leaves UPPER_MIN for the upper area. */
  function timelineMax({ appHeight, fixed, gaps, gap, upperMin = UPPER_MIN }) {
    return Math.floor(appHeight - fixed.reduce((s, h) => s + h, 0) - gaps * gap - upperMin);
  }

  /** What the upper area needs: the monitor header, the player and a 90px-tall picture. */
  function upperNeed({ head, transport, stageMin = 90 }) {
    return Math.max(UPPER_MIN, Math.ceil(head + transport + stageMin));
  }

  /* Keep `bar`'s direct children with data-more-rank in the bar while they fit; move the
     rest (highest rank first) into `menu`, shown by `button`. Placeholders keep the order.
     floating: the menu lives in <body> and opens fixed under its button, so nothing the bar's
     panel draws (the monitor's picture) or clips can cover it (VV, #33: #preview did). */
  function attach(bar, button, menu, { onChange, floating = false } = {}) {
    const doc = bar.ownerDocument, slots = new Map(), view = doc.defaultView || window;
    if (floating) { doc.body.appendChild(menu); menu.classList.add("more-menu-floating"); }
    let lastWidth = -1; // the width our own last move left the bar at: not a reason to re-plan
    const ranked = () => [...bar.children, ...menu.children].filter((e) => e.dataset && e.dataset.moreRank != null);
    const restore = () => { for (const [el, mark] of slots) mark.replaceWith(el); slots.clear(); };
    function layout() {
      restore();
      button.hidden = true;
      const style = getComputedStyle(bar), gap = parseFloat(style.columnGap || style.gap) || 0;
      const available = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const kids = [...bar.children].filter((e) => e !== button && e !== menu && e.offsetParent !== null && !e.classList.contains("flex-spacer"));
      const items = kids.map((e, i) => ({ id: i, el: e, width: e.getBoundingClientRect().width, rank: e.dataset.moreRank != null ? +e.dataset.moreRank : null }));
      button.hidden = false;
      const moreWidth = button.getBoundingClientRect().width;
      const plan = planOverflow(items, { available, gap, moreWidth });
      button.hidden = !plan.needsMore;
      if (!plan.needsMore) close();
      for (const id of plan.more.slice().sort((a, b) => a - b)) {
        const el = items[id].el, mark = doc.createComment("more");
        el.replaceWith(mark); slots.set(el, mark); menu.appendChild(el);
      }
      button.classList.toggle("on", false);
      lastWidth = bar.getBoundingClientRect().width;
      if (onChange) onChange(plan.more.map((id) => items[id].el));
    }
    function place() {
      if (!floating || menu.hidden) return;
      const b = button.getBoundingClientRect(), w = menu.offsetWidth, top = Math.round(b.bottom + 4);
      menu.style.top = top + "px";
      menu.style.left = Math.round(Math.max(8, Math.min(b.right - w, view.innerWidth - w - 8))) + "px";
      menu.style.maxHeight = Math.max(80, view.innerHeight - top - 8) + "px";
    }
    function open() { menu.hidden = false; button.setAttribute("aria-expanded", "true"); place(); }
    function close() { menu.hidden = true; button.setAttribute("aria-expanded", "false"); }
    button.addEventListener("click", (e) => { e.stopPropagation(); menu.hidden ? open() : close(); });
    doc.addEventListener("pointerdown", (e) => { if (!menu.hidden && !menu.contains(e.target) && e.target !== button) close(); }, true);
    doc.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.hidden) { close(); button.focus(); } });
    let queued = false;
    const schedule = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; layout(); }); };
    new ResizeObserver((entries) => { if (Math.abs(entries[0].target.getBoundingClientRect().width - lastWidth) > 0.5) schedule(); }).observe(bar);
    // a bar that sizes to its content still re-plans when the window changes
    view.addEventListener("resize", () => { schedule(); place(); });
    // a tool that appears or disappears (IN/OUT tools, Source mode) or relabels (language) re-plans
    const watch = new MutationObserver(schedule);
    for (const el of ranked()) watch.observe(el, { attributes: true, attributeFilter: ["class", "hidden"], childList: true, subtree: true, characterData: true });
    close(); schedule();
    return { layout, open, close, place };
  }

  return { UPPER_MIN, TIMELINE_MIN, SIDE_LEFT_MIN, SIDE_RIGHT_MIN, SIDE_CENTER_MIN, SIDE_AGENT_MIN, SIDE_MAX_SHARE, SIDE_AGENT_SHARE, sideMins, sideWidth, TL_H_KEY, TL_H_MIGRATED_KEY, TL_DEFAULT_SHARE, migrateTimelineHeight, planOverflow, timelineMax, upperNeed, attach };
});
