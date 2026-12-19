/* MontClip#270 (JJ v4 revision 7861628396, PG 7861635773, VV 7861621820): at 1100 px and below the right edge (between the
   preview and the one side panel that is shown) must be there and drag both ways; the left one stays hidden (the media
   panel is not beside the preview). A real headless Chrome / Edge, own profile, mouse input over CDP; synthetic empty project. */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeDataDir, seedProject, startServer } = require("./helpers");
const { withPage } = require("./browser-contrast");

const browser = require("./find-browser").findBrowser();
const skip = !browser ? "no Chrome / Edge to run the page in" : typeof WebSocket !== "function" ? "needs Node's WebSocket (Node 22)" : false;

const LAYOUT = `(() => {
  const r = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); const s = getComputedStyle(e); return { x: b.left, y: b.top, w: Math.round(b.width), h: Math.round(b.height), shown: s.display !== "none" && b.width > 0 }; };
  const q = (s) => document.querySelector(s), cv = q("#preview").getBoundingClientRect();
  const ls = (k) => localStorage.getItem(k);
  return { bin: r(q(".upper > .bin")), monitor: r(q(".upper > .monitor")), inspector: r(q(".upper > .inspector")),
    left: r(q("#splitBinMonitor")), right: r(q("#splitMonitorInspector")), picture: cv.height ? cv.width / cv.height : 0,
    store: { bin: ls("montclip-bin-w"), inspector: ls("montclip-inspector-w"), agent: ls("montclip-agent-pane-w") },
    exportBtn: r(q("#btnExport")), tc: r(q("#monitorPanel .tc-playhead")), check: r(q("#monitorPanel .transport button:last-of-type")) };
})()`;

async function open(t, width, height, fn, init = "") {
  const dir = makeDataDir(t, seedProject({ media: [], clips: [] }));
  const { base } = await startServer(t, dir, { MONTCLIP_NO_FS_WATCH: "1" });
  await withPage({ browser, url: base + "/", width, height, settleMs: 1500, init }, async (page) => {
    const mouse = (type, x, y, more = {}) => page.send("Input.dispatchMouseEvent", { type, x, y, ...more });
    const h = {
      ...page,
      layout: () => page.evaluate(LAYOUT),
      drag: async (x1, y1, x2, y2) => {
        await mouse("mouseMoved", x1, y1);
        await mouse("mousePressed", x1, y1, { button: "left", clickCount: 1 });
        for (let i = 1; i <= 10; i++) await mouse("mouseMoved", x1 + (x2 - x1) * i / 10, y1 + (y2 - y1) * i / 10, { button: "left", buttons: 1 });
        await mouse("mouseReleased", x2, y2, { button: "left", clickCount: 1 });
        await new Promise((r) => setTimeout(r, 300));
      },
      dblclick: async (x, y) => {
        await mouse("mouseMoved", x, y);
        for (const n of [1, 2]) { await mouse("mousePressed", x, y, { button: "left", clickCount: n }); await mouse("mouseReleased", x, y, { button: "left", clickCount: n }); }
        await new Promise((r) => setTimeout(r, 300));
      },
      mid: (r) => [Math.round(r.x + r.w / 2), Math.round(r.y + r.h / 2)],
    };
    // the window's chrome eats a few px: pin the page to exactly width × height, then load again
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.reload", {});
    for (const until = Date.now() + 20000; Date.now() < until;) { if (await page.evaluate(`document.readyState === "complete" && document.querySelectorAll(".track-head").length > 0`)) break; await new Promise((r) => setTimeout(r, 250)); }
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(await page.evaluate("innerWidth"), width);
    await fn(h);
  });
}

for (const width of [1101, 1100, 1000]) {
  test(`${width} px: the right edge is there beside the preview and drags both ways (#270)`, { skip, timeout: 120000 }, async (t) => {
    await open(t, width, 800, async (h) => {
      const a = await h.layout();
      assert.ok(a.right.shown, `the right edge is shown at ${width} px (inspector ${a.inspector.w} wide)`);
      if (width <= 1100) assert.ok(!a.left.shown, "the left edge stays hidden: the media panel is not beside the preview");
      else assert.ok(a.left.shown, "1101: both edges");
      assert.equal(a.inspector.w, 320, `nothing stored: the properties panel starts at the same 320 on both sides of 1100 (PG 7862071769) (${a.inspector.w})`);
      assert.equal(a.store.inspector, null, "and nothing was written by the layout");
      const [x, y] = h.mid(a.right);
      await h.drag(x, y, x - 40, y);
      const b = await h.layout();
      assert.equal(b.inspector.w, a.inspector.w + 40, `dragged left 40: the inspector is 40 wider (${a.inspector.w} → ${b.inspector.w})`);
      assert.ok(b.monitor.w >= 280, "the preview keeps 280");
      assert.ok(Math.abs(b.picture - a.picture) < 0.01, "the picture keeps its shape");
      const [x2, y2] = h.mid(b.right);
      await h.drag(x2, y2, x2 + 40, y2);
      assert.equal((await h.layout()).inspector.w, a.inspector.w, "and back");
    });
  });
}

test("600 px, properties: 260 → 302 → 260; 800 px, assistant: 280 → 502 → 280 (#270 items 14)", { skip, timeout: 120000 }, async (t) => {
  await open(t, 600, 800, async (h) => {
    const a = await h.layout();
    assert.ok(a.right.shown, "600: the edge is shown");
    const [x, y] = h.mid(a.right);
    await h.drag(x, y, x - 200, y);
    const b = await h.layout();
    assert.ok(b.inspector.w >= 302 && b.monitor.w >= 280, `600: widest ≥302 with the preview ≥280 (${b.inspector.w} / ${b.monitor.w})`);
    const [x2, y2] = h.mid(b.right);
    await h.drag(x2, y2, x2 + 200, y2);
    assert.equal((await h.layout()).inspector.w, 260, "and back to its least");
    assert.equal((await h.layout()).store.agent, null, "the assistant's setting is not written by the properties edge");
  });
  await open(t, 800, 800, async (h) => {
    await h.evaluate(`document.getElementById("app").classList.add("agent-open")`);
    await new Promise((r) => setTimeout(r, 300));
    const a = await h.layout();
    assert.ok(a.right.shown, "800 assistant: the edge is shown");
    const [x, y] = h.mid(a.right);
    await h.drag(x, y, x - 400, y);
    const b = await h.layout();
    assert.ok(b.inspector.w >= 502 && b.monitor.w >= 280, `800: widest ≥502 with the preview ≥280 (${b.inspector.w} / ${b.monitor.w})`);
    assert.equal(b.store.agent, String(b.inspector.w), "it wrote the assistant's width");
    assert.equal(b.store.inspector, null, "and not the properties width");
    const [x2, y2] = h.mid(b.right);
    await h.drag(x2, y2, x2 + 400, y2);
    assert.equal((await h.layout()).inspector.w, 280, "and back to its least");
  });
});

test("1000 px, 素材 on: the edge drives the media panel and writes its own setting; off brings the preview and properties back (#270 item 16)", { skip, timeout: 120000 }, async (t) => {
  await open(t, 1000, 800, async (h) => {
    await h.evaluate(`document.getElementById("mcMediaToggle").click()`);
    await new Promise((r) => setTimeout(r, 300));
    const a = await h.layout();
    assert.ok(a.bin.shown && !a.inspector.shown, "the media panel replaces the properties");
    assert.ok(a.right.shown, "the edge is still there");
    const [x, y] = h.mid(a.right);
    await h.drag(x, y, x - 40, y);
    const b = await h.layout();
    assert.equal(b.bin.w, a.bin.w + 40, "the media panel follows");
    assert.ok(b.store.bin && !b.store.inspector, "it wrote the media setting, not the properties one");
    await h.evaluate(`document.getElementById("mcMediaToggle").click()`);
    await new Promise((r) => setTimeout(r, 300));
    const c = await h.layout();
    assert.ok(c.monitor.shown && c.inspector.shown && !c.bin.shown, "off: the preview and properties are back");
  });
});

test("a width stored by a wide window is not overwritten by a narrow window's clamp or by a click (#270 items 10-12)", { skip, timeout: 120000 }, async (t) => {
  await open(t, 1000, 800, async (h) => {
    await h.evaluate(`localStorage.setItem("montclip-inspector-w", "420")`);
    await h.evaluate(`dispatchEvent(new Event("resize"))`);
    const a = await h.layout();
    const [x, y] = h.mid(a.right);
    await h.dblclick(x, y);   // resets its own value only
    assert.equal((await h.layout()).store.inspector, null, "double-click resets it");
  });
});

test("1101 px with large stored widths: the time code and 「检查这 10 秒」 do not overlap (PG 7861621820)", { skip, timeout: 120000 }, async (t) => {
  await open(t, 1101, 800, async (h) => {
    const a = await h.layout();
    const hit = await h.evaluate(`(() => { const tc = document.querySelector("#monitorPanel .tc-playhead"), bs = [...document.querySelectorAll("#monitorPanel .transport button")].filter((b) => /10/.test(b.textContent)); const t = tc.getBoundingClientRect(); const vis = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility === "visible" && s.display !== "none"; }; return { tcVisible: vis(tc), n: bs.length, buttonsVisible: bs.map(vis), overlap: bs.map((b) => { const r = b.getBoundingClientRect(); return r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top; }) }; })()`);
    assert.equal(a.monitor.w, 297, "the preview is the squeezed 297 px PG measured (bin 636, properties 340)");
    assert.ok(hit.tcVisible && hit.n === 1 && hit.buttonsVisible.every(Boolean), `the time code and the 10 s button were found and are visible (${JSON.stringify(hit)})`);
    assert.ok(!hit.overlap.some(Boolean), `no overlap (${JSON.stringify(hit.overlap)})`);
  }, `localStorage.setItem("montclip-bin-w","636");localStorage.setItem("montclip-inspector-w","340");`);
});

test("≤760 px with the assistant open it lies over the editor: no edge to see or Tab to, and the full-screen width is never stored (PG 7861635773)", { skip, timeout: 120000 }, async (t) => {
  await open(t, 700, 800, async (h) => {
    await h.evaluate(`document.getElementById("app").classList.add("agent-open")`);
    await new Promise((r) => setTimeout(r, 400));
    const r = await h.evaluate(`(() => { const e = document.getElementById("splitMonitorInspector"), s = getComputedStyle(e), b = e.getBoundingClientRect(); e.focus(); return { visibility: s.visibility, display: s.display, w: b.width, focused: document.activeElement === e, inert: e.hasAttribute("data-inert"), agent: localStorage.getItem("montclip-agent-pane-w") }; })()`);
    const hidden = r.display === "none" || r.visibility === "hidden" || r.w === 0;
    assert.ok(hidden, `the edge is out of sight (${JSON.stringify(r)})`);
    assert.ok(!r.focused, "and out of the Tab order: it cannot take focus");
    assert.equal(r.agent, null, "no assistant width stored");
  });
});

// PG 7861908573: 558 × 600 against 558 × 601. At ≤600 px high the page's padding is 3 instead of 6, so the row is 6 px
// wider (266 for the panel, not 260): the CSS cap and the edge's own largest value must agree, or the edge stops moving
// while the pointer still does. At 601 the panel has no room to change (260 = least = largest): no edge is drawn.
test("558 × 600: the panel can be 266 wide, and 4 px back moves it 4 at once; 558 × 601: 260, and the edge is not offered (#270)", { skip, timeout: 180000 }, async (t) => {
  await open(t, 558, 600, async (h) => {
    const a = await h.layout();
    assert.ok(a.right.shown, "600: the edge is shown");
    const [x, y] = h.mid(a.right);
    await h.drag(x, y, x - 400, y);
    const b = await h.layout();
    console.log("558x600: start " + a.inspector.w + ", widest " + b.inspector.w + ", stored " + b.store.inspector + ", preview " + b.monitor.w);
    assert.equal(b.inspector.w, 266, "600: widest 266");
    assert.equal(Number(b.store.inspector), 266, "600: what is stored is what is shown");
    assert.ok(b.monitor.w >= 280, "600: the preview keeps 280 (" + b.monitor.w + ")");
    const [x2, y2] = h.mid(b.right);
    await h.drag(x2, y2, x2 + 4, y2);
    assert.equal((await h.layout()).inspector.w, 262, "600: 4 px back, 4 narrower at once (no dead zone)");
  });
  await open(t, 558, 601, async (h) => {
    const a = await h.layout();
    const vis = await h.evaluate(`getComputedStyle(document.querySelector("#splitMonitorInspector")).visibility`);
    console.log("558x601: inspector " + a.inspector.w + ", preview " + a.monitor.w + ", edge visibility " + vis);
    assert.equal(a.inspector.w, 260, "601: 260");
    assert.ok(a.monitor.w >= 280, "601: the preview keeps 280");
    assert.equal(vis, "hidden", "601: nothing to drag, so no edge is offered");
  });
});

// PG 7862171271: 1000 px, 素材 on, the pointer held on the right edge and the window crossing 1100 before it lets go
// (or Esc): the edge went on to write the properties panel's width (--inspector-w and its stored value) — a panel it
// never started to drag. An edge keeps to the panel it took at the press.
for (const end of ["release", "escape"]) {
  test(`1000 px, media on: a drag that crosses 1100 before ${end} leaves the properties width alone (PG 7862171271)`, { skip, timeout: 120000 }, async (t) => {
    await open(t, 1000, 800, async (h) => {
      await h.evaluate(`document.getElementById("mcMediaToggle").click()`);
      await new Promise((r) => setTimeout(r, 300));
      const a = await h.layout();
      assert.ok(a.bin.shown && a.right.shown, "media panel and the edge are there");
      const [x, y] = h.mid(a.right);
      const mouse = (type, px, py, more = {}) => h.send("Input.dispatchMouseEvent", { type, x: px, y: py, ...more });
      await mouse("mouseMoved", x, y);
      await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
      for (let i = 1; i <= 5; i++) await mouse("mouseMoved", x - 6 * i, y, { button: "left", buttons: 1 });
      await h.send("Emulation.setDeviceMetricsOverride", { width: 1101, height: 800, deviceScaleFactor: 1, mobile: false });
      await new Promise((r) => setTimeout(r, 400));
      for (let i = 1; i <= 5; i++) await mouse("mouseMoved", x - 30 - 6 * i, y, { button: "left", buttons: 1 });
      if (end === "escape") { await h.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await h.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); }
      else await mouse("mouseReleased", x - 60, y, { button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 400));
      const got = await h.evaluate(`({ inspectorVar: document.getElementById("app").style.getPropertyValue("--inspector-w"), inspectorKey: localStorage.getItem("montclip-inspector-w"), binKey: localStorage.getItem("montclip-bin-w"), agentKey: localStorage.getItem("montclip-agent-pane-w"), resizing: document.body.classList.contains("resizing-columns") })`);
      console.log("cross 1100 / " + end + ": " + JSON.stringify(got));
      assert.equal(got.inspectorKey, "333", "the stored properties width is the one she had");
      assert.equal(got.inspectorVar, "333px", "the properties panel's own width is what was stored (set at start-up), not a dragged one");
      assert.equal(got.agentKey, null, "no assistant width written");
      assert.equal(got.resizing, false, "nothing left locked");
    }, `localStorage.setItem("montclip-inspector-w", "333");`);
  });
}
