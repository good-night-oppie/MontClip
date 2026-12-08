"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const MontClipView = require("../ui-preferences.js");
const { world, clip, MIN_DUR, SRC } = require("./timeline-sandbox.js");

const COPY = {
  A: {
    key: "own.toast-split-off-selected",
    "zh-CN": "播放头不在选中的片段上，这一刀没有切。把播放头移到要切的片段上，再切一次。",
    en: "The playhead isn't on the selected clip, so nothing was cut. Move the playhead onto the clip you want to cut, then cut again.",
  },
  B: {
    key: "own.toast-split-no-clip",
    "zh-CN": "播放头这里没有能切的片段，这一刀没有切。",
    en: "There's no clip under the playhead to cut, so nothing was cut.",
  },
  C: {
    key: "own.toast-split-near-edge",
    "zh-CN": "播放头离片段边缘太近，这一刀没有切。把播放头往片段中间挪一点，再切一次。",
    en: "The playhead is too close to the edge of the clip, so nothing was cut. Move the playhead a little further into the clip, then cut again.",
  },
  C2: {
    key: "own.toast-split-too-short",
    "zh-CN": "这段片段太短了，切不开，这一刀没有切。",
    en: "This clip is too short to cut, so nothing was cut.",
  },
  D: {
    key: "own.toast-split-untargeted",
    "zh-CN": "播放头下面的片段在没有亮起的轨道上，这一刀没有切。点一下要切的那段片段选中它，再切一次。",
    en: "The clip under the playhead is on a track that isn't targeted, so nothing was cut. Click the clip you want to cut to select it, then cut again.",
  },
};

test("1. #466 approved bilingual copy keys exist verbatim and contain no mixed-language text", () => {
  const fnStart = SRC.indexOf("function splitAtPlayhead(");
  const fnBody = SRC.slice(fnStart, SRC.indexOf("function splitAtWorkArea(", fnStart));
  assert.ok(fnStart >= 0 && fnBody.length > 0);
  const literals = fnBody.match(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || [];
  for (const s of literals) {
    assert.ok(!/[\u4e00-\u9fff]/.test(s), "no hardcoded Chinese literal in splitAtPlayhead: " + s);
  }
  for (const [label, item] of Object.entries(COPY)) {
    assert.ok(fnBody.includes(`"${item.key}"`), `splitAtPlayhead uses ${item.key} (${label})`);
    assert.equal(MontClipView.t("zh-CN", item.key), item["zh-CN"], `${label} zh-CN verbatim`);
    assert.equal(MontClipView.t("en", item.key), item.en, `${label} en verbatim`);
    assert.equal(item["zh-CN"].match(/[A-Za-z]{2,}/), null, `${label} zh-CN has no English words`);
    assert.ok(!/[\u4e00-\u9fff]/.test(item.en), `${label} en has no Chinese characters`);
  }
});

test("2. Case A (#1): playhead off the selected clip (including over another unselected clip) explains why in zh-CN and en", () => {
  for (const lang of ["zh-CN", "en"]) {
    // VV Win11 reproduction: clip a [0, 3] selected, playhead at 4s and 8s over unselected clip b [3, 10]
    for (const t of [4, 8, 12]) {
      const w = world({
        clips: [clip("a", "V1", 0, 3), clip("b", "V1", 3, 7)],
        selected: ["a"],
        time: t,
        language: lang,
      });
      w.splitAtPlayhead();
      assert.equal(w.project.clips.length, 2, "nothing cut");
      assert.equal(w.calls.undo, 0, "no undo step recorded");
      assert.deepEqual(w.calls.toast, [COPY.A[lang]]);
    }
  }
});

test("3. Case B (#5a): no selected clip (or only stale deleted selection IDs) and no clip under playhead in zh-CN and en", () => {
  for (const lang of ["zh-CN", "en"]) {
    const emptyW = world({ clips: [], selected: [], time: 0, language: lang });
    emptyW.splitAtPlayhead();
    assert.equal(emptyW.calls.undo, 0);
    assert.deepEqual(emptyW.calls.toast, [COPY.B[lang]]);

    // Gap between clips + stale deleted selection ID normalized to no selection
    const gapW = world({
      clips: [clip("a", "V1", 0, 3), clip("b", "V1", 5, 4)],
      selected: ["gone_clip"],
      time: 4,
      language: lang,
    });
    gapW.splitAtPlayhead();
    assert.equal(gapW.project.clips.length, 2);
    assert.equal(gapW.calls.undo, 0);
    assert.deepEqual(gapW.calls.toast, [COPY.B[lang]]);
  }
});

test("4. Case C (#2 and #5d): playhead at seam or within MIN_DUR (0.05s) edge guard in zh-CN and en", () => {
  for (const lang of ["zh-CN", "en"]) {
    // With selection (#2): exact start (0), exact MIN_DUR guard (0.05), near tail (3.96), exact seam (4)
    for (const t of [0, MIN_DUR, 4 - MIN_DUR + 0.01, 4]) {
      const w = world({
        clips: [clip("a", "V1", 0, 4), clip("b", "V1", 4, 4)],
        selected: ["a"],
        time: t,
        language: lang,
      });
      w.splitAtPlayhead();
      assert.equal(w.project.clips.length, 2);
      assert.equal(w.calls.undo, 0);
      assert.deepEqual(w.calls.toast, [COPY.C[lang]], `selected at t=${t} (${lang})`);
    }
    // Without selection (#5d): seam between two clips on targeted track V1
    const seamW = world({
      clips: [clip("a", "V1", 0, 4), clip("b", "V1", 4, 4)],
      time: 4,
      language: lang,
    });
    seamW.splitAtPlayhead();
    assert.equal(seamW.project.clips.length, 2);
    assert.equal(seamW.calls.undo, 0);
    assert.deepEqual(seamW.calls.toast, [COPY.C[lang]]);
  }
});

test("5. Case C2 (#2/#5d <= 0.10s): clip duration <= 2 * MIN_DUR emits C2 (not C), while 0.11s splits or emits C", () => {
  for (const lang of ["zh-CN", "en"]) {
    // Exact 0.10s (including 0.3 + 0.1 IEEE-754 float) and 0.06s, selected and unselected
    for (const [start, dur, sel] of [[0, 0.10, ["s"]], [0.3, 0.10, []], [1, 0.06, ["s"]]]) {
      const w = world({
        clips: [clip("s", "V1", start, dur)],
        selected: sel,
        time: start + dur / 2,
        language: lang,
      });
      w.splitAtPlayhead();
      assert.equal(w.project.clips.length, 1);
      assert.equal(w.calls.undo, 0);
      assert.deepEqual(w.calls.toast, [COPY.C2[lang]], `start=${start} dur=${dur} (${lang})`);
    }
    // Mixed seam: 0.08s short clip ending at 4.0 + 4.0s clip starting at 4.0 -> not all <= 0.10s, so Case C
    const mixedSeam = world({
      clips: [clip("short", "V1", 3.92, 0.08), clip("long", "V1", 4.0, 4.0)],
      time: 4.0,
      language: lang,
    });
    mixedSeam.splitAtPlayhead();
    assert.deepEqual(mixedSeam.calls.toast, [COPY.C[lang]]);

    // 0.11s clip at midpoint splits cleanly with 0 toasts; near edge emits C (not C2)
    const cuttable = world({ clips: [clip("ok", "V1", 0, 0.11)], selected: ["ok"], time: 0.055, language: lang });
    cuttable.splitAtPlayhead();
    assert.equal(cuttable.project.clips.length, 2);
    assert.deepEqual(cuttable.calls.toast, []);

    const nearEdge = world({ clips: [clip("ok", "V1", 0, 0.11)], selected: ["ok"], time: 0.03, language: lang });
    nearEdge.splitAtPlayhead();
    assert.deepEqual(nearEdge.calls.toast, [COPY.C[lang]]);
  }
});

test("6. Case D (#5c) and premise proof: unselected clip on untargeted track emits D, and selecting it splits cleanly", () => {
  for (const lang of ["zh-CN", "en"]) {
    const w = world({
      clips: [clip("b", "V2", 0, 4)],
      untargeted: ["V2"],
      selected: [],
      time: 2,
      language: lang,
    });
    w.splitAtPlayhead();
    assert.equal(w.project.clips.length, 1, "unselected clip on untargeted track is not cut");
    assert.equal(w.calls.undo, 0);
    assert.deepEqual(w.calls.toast, [COPY.D[lang]]);

    // Follow Case D's exact advice: select the clip on still-untargeted V2 and split again
    w.calls.toast.length = 0;
    w.state.selIds = new Set(["b"]);
    w.splitAtPlayhead();
    assert.equal(w.project.clips.length, 2, "selected clip on untargeted track splits cleanly");
    assert.equal(w.calls.undo, 1);
    assert.deepEqual(w.calls.toast, [], "successful cut emits no toast");
  }
});

test("7. Lock & partial-lock feedback (#3, #4b, #5b, #5e): never fails silently on locked/protected tracks or clips", () => {
  for (const lang of ["zh-CN", "en"]) {
    // #5b: no selection, clip under playhead on explicitly locked track V1
    const lockedTrk = world({
      clips: [clip("a", "V1", 0, 4)],
      locked: ["V1"],
      time: 2,
      language: lang,
    });
    lockedTrk.splitAtPlayhead();
    assert.equal(lockedTrk.project.clips.length, 1);
    assert.equal(lockedTrk.calls.undo, 0);
    assert.deepEqual(lockedTrk.calls.toast, [MontClipView.t(lang, "own.toast-blocked-track", { id: "V1" })]);

    // #5b: no selection, clip under playhead on hidden-protected track V2
    const hiddenTrk = world({
      clips: [clip("b", "V2", 0, 4)],
      hidden: ["V2"],
      time: 2,
      language: lang,
    });
    hiddenTrk.splitAtPlayhead();
    assert.equal(hiddenTrk.project.clips.length, 1);
    assert.deepEqual(hiddenTrk.calls.toast, [MontClipView.t(lang, "own.toast-blocked-hidden", { id: "V2" })]);

    // #3 / #5e: clip-level lock
    const lockedClip = world({
      clips: [clip("a", "V1", 0, 4, { locked: true })],
      selected: ["a"],
      time: 2,
      language: lang,
    });
    lockedClip.splitAtPlayhead();
    assert.deepEqual(lockedClip.calls.toast, [MontClipView.t(lang, "own.toast-blocked-clip")]);

    // #4b: multi-select where one clip splits and another is locked -> toastLocked(true)
    const partialSel = world({
      clips: [clip("a", "V1", 0, 4), clip("b", "V2", 0, 4, { locked: true })],
      selected: ["a", "b"],
      time: 2,
      language: lang,
    });
    partialSel.splitAtPlayhead();
    assert.equal(partialSel.project.clips.filter((c) => c.track === "V1").length, 2);
    assert.equal(partialSel.project.clips.filter((c) => c.track === "V2").length, 1);
    assert.equal(partialSel.calls.undo, 1);
    assert.deepEqual(partialSel.calls.toast, [MontClipView.t(lang, "own.toast-blocked-partial")]);

    // #4b without selection: V1 splits while targeted V2 is track-locked
    const partialTrk = world({
      clips: [clip("a", "V1", 0, 4), clip("b", "V2", 0, 4)],
      locked: ["V2"],
      time: 2,
      language: lang,
    });
    partialTrk.splitAtPlayhead();
    assert.equal(partialTrk.project.clips.filter((c) => c.track === "V1").length, 2);
    assert.equal(partialTrk.project.clips.filter((c) => c.track === "V2").length, 1);
    assert.deepEqual(partialTrk.calls.toast, [MontClipView.t(lang, "own.toast-blocked-partial")]);
  }
  // Fallback (no uiText) carries the exact track id in #5b
  const fallbackLocked = world({ clips: [clip("a", "V2", 0, 4)], locked: ["V2"], time: 2 });
  fallbackLocked.splitAtPlayhead();
  assert.match(fallbackLocked.calls.toast[0], /track V2/);
});

test("8. Successful cuts (including #4a multi-select partial overlap without locks) emit zero toasts", () => {
  for (const lang of ["zh-CN", "en"]) {
    const single = world({ clips: [clip("a", "V1", 0, 4)], selected: ["a"], time: 2, language: lang });
    single.splitAtPlayhead();
    assert.equal(single.project.clips.length, 2);
    assert.equal(single.calls.undo, 1);
    assert.deepEqual(single.calls.toast, []);

    // #4a: two clips selected, only one under playhead, no lock -> cuts the one under playhead silently
    const multi = world({
      clips: [clip("a", "V1", 0, 4), clip("b", "V1", 6, 4)],
      selected: ["a", "b"],
      time: 2,
      language: lang,
    });
    multi.splitAtPlayhead();
    assert.equal(multi.project.clips.length, 3);
    assert.equal(multi.calls.undo, 1);
    assert.deepEqual(multi.calls.toast, []);
  }
});

test("9. Priority order (1. Lock > 2. C2 > 3. C > 4. D > 5. A/B): emits exactly one toast when multiple conditions overlap", () => {
  const lang = "zh-CN";
  // 1 > 2/3/4/5: locked straddler + short clip + edge clip + untargeted clip + off-playhead selected clip
  const p1 = world({
    clips: [
      clip("lck", "V1", 0, 4, { locked: true }),
      clip("short", "V2", 1.96, 0.08),
      clip("off", "V3", 6, 3),
    ],
    selected: ["lck", "short", "off"],
    time: 2,
    language: lang,
  });
  p1.splitAtPlayhead();
  assert.deepEqual(p1.calls.toast, [MontClipView.t(lang, "own.toast-blocked-clip")]);

  // 2 > 4: unselected targeted short clip (<= 0.10s) + untargeted straddler -> C2
  const p2 = world({
    clips: [clip("short", "V1", 1.96, 0.08), clip("untarget", "V2", 0, 4)],
    untargeted: ["V2"],
    time: 2,
    language: lang,
  });
  p2.splitAtPlayhead();
  assert.deepEqual(p2.calls.toast, [COPY.C2[lang]]);

  // 3 > 4: unselected targeted seam + untargeted straddler -> C
  const p3 = world({
    clips: [clip("edge", "V1", 0, 2), clip("untarget", "V2", 0, 4)],
    untargeted: ["V2"],
    time: 2,
    language: lang,
  });
  p3.splitAtPlayhead();
  assert.deepEqual(p3.calls.toast, [COPY.C[lang]]);

  // 3 > 5(A): selected seam clip + selected off-playhead clip -> C
  const p3a = world({
    clips: [clip("edge", "V1", 0, 2), clip("off", "V1", 5, 3)],
    selected: ["edge", "off"],
    time: 2,
    language: lang,
  });
  p3a.splitAtPlayhead();
  assert.deepEqual(p3a.calls.toast, [COPY.C[lang]]);

  // 4 > 5(B): empty targeted V1 + untargeted straddler on V2 -> D
  const p4 = world({
    clips: [clip("untarget", "V2", 0, 4)],
    untargeted: ["V2"],
    time: 2,
    language: lang,
  });
  p4.splitAtPlayhead();
  assert.deepEqual(p4.calls.toast, [COPY.D[lang]]);
});
