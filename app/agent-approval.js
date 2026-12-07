/* The host's approval cards (P4; 助手面板 v7.2 §2 「要你点头的卡」; Deja, step 3: in the message stream, no longer a box over the
   page). QQ 4: only the host shows them. A card is made only by ask(), from a decision the main process issued with a ticket
   (agent-policy-host.js); nothing a reply says can make one, approve one or answer one. It belongs to the reply (or plan) it
   is about, and waits until one of its own buttons is clicked: answer(id, choice) settles the waiting card once, with one of
   the choices the main process offered (anything else counts as 「不同意」). The caller then sends that answer to the main
   process with the ticket, which answers once too. While a card waits the AI's step waits, and the page lets nothing be sent.
   Leaving the chat, the project changing, or a newer card while one waits: 「不同意」.
   Inside another app (?host=cindy, host-embed.js) the pane is hidden, so no card could be seen (QQ on #219): ask() is
   「不同意」 at once, with code HOST_EMBEDDED — no card, nothing waits, nothing runs. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MontClipApproval = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const ORDER = ["once", "session", "deny"];
  const HOST_EMBEDDED = "HOST_EMBEDDED";
  const RESTART_NOTE = Object.freeze({
    "zh-CN": "本次仅对当前这一批修改生效一次；重启 MontClip 后需要再确认一次。",
    en: "Applies once to this exact batch only; if MontClip restarts, you will need to confirm again.",
  });
  const SAFE_LANE_RE = /^[A-Za-z]{1,4}\d{1,4}$/;
  const isCaptionLike = (c) => Boolean(c && c.kind === "text" && c.props && c.props.caption === true);
  const safeLane = (tid) => {
    const s = typeof tid === "string" ? tid.trim() : "";
    return SAFE_LANE_RE.test(s) ? s.toUpperCase() : null;
  };

  /** Plain-language summary of a single controlled patch batch (#393).
   *  Never exposes sha256/hex digests, internal op names, clip text, media paths, or user names. */
  function describeBatch(project, request, language = "zh-CN") {
    const zh = !/^en(?:\b|[-_])/i.test(String(language || "").trim());
    const doc = project && typeof project === "object" ? project : {};
    const req = Array.isArray(request) ? { ops: request } : (request && typeof request === "object" ? request : {});
    const rawOps = Array.isArray(req.ops) ? req.ops : [];
    const clips = Array.isArray(doc.clips) ? doc.clips : [];
    const sorted = clips.slice().sort((a, b) => ((Number(a?.start) || 0) - (Number(b?.start) || 0)) || String(a?.track || "").localeCompare(String(b?.track || "")));
    const ordinalById = new Map();
    const clipById = new Map();
    sorted.forEach((c, idx) => {
      if (c && typeof c.id === "string") {
        ordinalById.set(c.id, idx + 1);
        clipById.set(c.id, c);
      }
    });
    const lockedTrackSet = new Set([
      ...(Array.isArray(doc.lockedTracks) ? doc.lockedTracks : []),
      ...(Array.isArray(doc.hiddenTracks) ? doc.hiddenTracks : []),
    ]);
    const isClipLocked = (c) => {
      if (!c) return false;
      const group = c.linkGroup ? clips.filter((x) => x && x.linkGroup === c.linkGroup) : [c];
      return group.some((x) => x.locked === true || (typeof x.track === "string" && lockedTrackSet.has(x.track)));
    };

    const touchedClips = new Set();
    const lockedOrdinals = new Set();
    const unlockedTracks = new Set();
    const lockedTouchedTracks = new Set();
    const affectedTrackSet = new Set();
    let deleteCount = 0;
    let addCount = 0;
    let editCount = 0;
    let splitCount = 0;
    let replaceCaptionsCount = null;
    const replacedTracks = [];
    let projectSettingsChanged = false;
    let removesSequence = false;

    const noteClip = (c) => {
      if (!c || typeof c.id !== "string") return;
      touchedClips.add(c.id);
      const lane = safeLane(c.track);
      if (lane) affectedTrackSet.add(lane);
      if (isClipLocked(c)) {
        const ord = ordinalById.get(c.id);
        if (ord) lockedOrdinals.add(ord);
        if (lane && lockedTrackSet.has(c.track)) lockedTouchedTracks.add(lane);
      }
    };
    const noteTrack = (tid) => {
      const lane = safeLane(tid);
      if (!lane) return;
      affectedTrackSet.add(lane);
      if (lockedTrackSet.has(tid) || lockedTrackSet.has(lane)) lockedTouchedTracks.add(lane);
    };

    const walk = (list) => {
      if (!Array.isArray(list)) return;
      for (const op of list) {
        if (!op || typeof op !== "object") continue;
        const kind = String(op.op || "");
        if (Array.isArray(op.tracks)) for (const t of op.tracks) noteTrack(t);
        if (typeof op.track === "string") noteTrack(op.track);
        if (kind === "inComp" || kind === "inSequence") {
          walk(op.ops);
          continue;
        }
        if (kind === "removeClip") {
          deleteCount += 1;
          if (typeof op.id === "string") {
            const c = clipById.get(op.id);
            if (c) noteClip(c); else touchedClips.add(op.id);
          }
        } else if (kind === "rippleDelete") {
          const ids = Array.isArray(op.ids) ? op.ids : [];
          deleteCount += Math.max(1, ids.length);
          for (const id of ids) {
            const c = clipById.get(String(id));
            if (c) noteClip(c); else touchedClips.add(String(id));
          }
        } else if (kind === "lift" || kind === "extract") {
          const t0 = typeof op.from === "number" ? op.from : Number(doc.inPoint);
          const t1 = typeof op.to === "number" ? op.to : Number(doc.outPoint);
          let matched = 0;
          if (Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0) {
            for (const c of clips) {
              if (c && Number(c.start) < t1 && Number(c.start) + Number(c.duration) > t0) {
                noteClip(c);
                matched += 1;
              }
            }
          }
          deleteCount += Math.max(1, matched);
        } else if (kind === "replaceCaptions") {
          const prevCaps = clips.filter(isCaptionLike);
          for (const c of prevCaps) noteClip(c);
          const nextCaps = Array.isArray(op.captions) ? op.captions : [];
          for (const c of nextCaps) if (c && c.track) noteTrack(c.track);
          replaceCaptionsCount = nextCaps.length;
        } else if (kind === "replaceTrack") {
          const lane = safeLane(op.track);
          noteTrack(op.track);
          const prevOnTrack = clips.filter((c) => c && c.track === op.track);
          for (const c of prevOnTrack) noteClip(c);
          const nextCount = Array.isArray(op.clips) ? op.clips.length : 0;
          replacedTracks.push({ lane, prevCount: prevOnTrack.length, nextCount });
        } else if (kind === "addClip" || kind === "insert" || kind === "overwrite" || kind === "addTemplate" || kind === "duplicateToOverlay") {
          addCount += 1;
          if (op.clip && op.clip.track) noteTrack(op.clip.track);
          const ids = Array.isArray(op.ids) ? op.ids : (op.id != null ? [op.id] : []);
          for (const id of ids) { const c = clipById.get(String(id)); if (c) noteClip(c); }
        } else if (kind === "split") {
          splitCount += 1;
          const ids = Array.isArray(op.ids) ? op.ids : [];
          if (ids.length) {
            for (const id of ids) { const c = clipById.get(String(id)); if (c) noteClip(c); }
          } else if (typeof op.at === "number") {
            for (const c of clips) {
              if (c && Number(c.start) < op.at && Number(c.start) + Number(c.duration) > op.at) noteClip(c);
            }
          }
        } else if (kind === "setProject") {
          projectSettingsChanged = true;
          const s = op.set && typeof op.set === "object" ? op.set : {};
          if (Object.prototype.hasOwnProperty.call(s, "lockedTracks")) {
            const nextSet = new Set(Array.isArray(s.lockedTracks) ? s.lockedTracks : []);
            for (const tid of (Array.isArray(doc.lockedTracks) ? doc.lockedTracks : [])) {
              if (!nextSet.has(tid)) {
                const lane = safeLane(tid);
                if (lane) { unlockedTracks.add(lane); affectedTrackSet.add(lane); }
              }
            }
          }
          if (Object.prototype.hasOwnProperty.call(s, "hiddenTracks")) {
            const nextSet = new Set(Array.isArray(s.hiddenTracks) ? s.hiddenTracks : []);
            for (const tid of (Array.isArray(doc.hiddenTracks) ? doc.hiddenTracks : [])) {
              if (!nextSet.has(tid)) {
                const lane = safeLane(tid);
                if (lane) { unlockedTracks.add(lane); affectedTrackSet.add(lane); }
              }
            }
          }
        } else if (kind === "removeSequence") {
          removesSequence = true;
          editCount += 1;
        } else {
          const isLockOnlyToggle = kind === "updateClip" && op.set && typeof op.set === "object" && Object.keys(op.set).length > 0 && Object.keys(op.set).every((k) => k === "locked");
          if (!isLockOnlyToggle) editCount += 1;
          const ids = Array.isArray(op.ids) ? op.ids : (op.id != null ? [op.id] : []);
          for (const id of ids) {
            const c = clipById.get(String(id));
            if (c) noteClip(c);
          }
          if (op.set && op.set.track) noteTrack(op.set.track);
          if (isLockOnlyToggle && op.set.locked === false && typeof op.id === "string") {
            const ord = ordinalById.get(op.id);
            if (ord) lockedOrdinals.add(ord);
          }
        }
      }
    };
    walk(rawOps);

    const ordList = [...lockedOrdinals].sort((a, b) => a - b);
    const unlockedLaneList = [...unlockedTracks];
    const lockedLaneList = [...lockedTouchedTracks].filter((t) => !unlockedTracks.has(t));
    const affectedTracks = [...affectedTrackSet];
    const affectedClipCount = Math.max(touchedClips.size, deleteCount);

    const parts = [];
    if (unlockedLaneList.length) {
      parts.push(zh
        ? `把 ${unlockedLaneList.join("、")} 轨的锁解开`
        : `unlock track${unlockedLaneList.length > 1 ? "s" : ""} ${unlockedLaneList.join(", ")}`);
    }
    if (ordList.length) {
      const shown = ordList.slice(0, 3).map((n) => (zh ? `第 ${n} 段` : `clip ${n}`)).join(zh ? "、" : ", ");
      const more = ordList.length > 3 ? (zh ? `等 ${ordList.length} 段` : ` and ${ordList.length - 3} more`) : "";
      parts.push(zh ? `把${shown}${more}的锁解开` : `override the lock on ${shown}${more}`);
    } else if (lockedLaneList.length && !unlockedLaneList.length) {
      parts.push(zh
        ? `强行改动已锁定的 ${lockedLaneList.join("、")} 轨`
        : `modify locked track${lockedLaneList.length > 1 ? "s" : ""} ${lockedLaneList.join(", ")}`);
    }

    const actions = [];
    if (deleteCount > 0) {
      actions.push(zh ? `删除 ${deleteCount} 个片段` : `delete ${deleteCount} clip${deleteCount === 1 ? "" : "s"}`);
    }
    for (const rt of replacedTracks) {
      const where = rt.lane ? (zh ? `${rt.lane} 轨` : `track ${rt.lane}`) : (zh ? "指定轨道" : "the target track");
      actions.push(zh
        ? `整轨替换 ${where}上的内容（改为 ${rt.nextCount} 个片段）`
        : `replace ${where} with ${rt.nextCount} clip${rt.nextCount === 1 ? "" : "s"}`);
    }
    if (replaceCaptionsCount !== null) {
      actions.push(replaceCaptionsCount === 0
        ? (zh ? "清空时间线上的全部字幕" : "clear all subtitles on the timeline")
        : (zh ? `整批替换时间线字幕（共 ${replaceCaptionsCount} 句）` : `replace timeline subtitles (${replaceCaptionsCount} line${replaceCaptionsCount === 1 ? "" : "s"})`));
    }
    if (splitCount > 0) {
      actions.push(zh ? `切分 ${splitCount} 处片段` : `split clips at ${splitCount} point${splitCount === 1 ? "" : "s"}`);
    }
    if (addCount > 0) {
      actions.push(zh ? `新增 ${addCount} 个片段` : `add ${addCount} new clip${addCount === 1 ? "" : "s"}`);
    }
    if (removesSequence) {
      actions.push(zh ? "删除 1 条序列" : "delete 1 sequence");
    }
    const pureUnlockOnly = editCount > 0 && !deleteCount && !replacedTracks.length && replaceCaptionsCount === null && !splitCount && !addCount && !removesSequence && (ordList.length > 0 || unlockedLaneList.length > 0) && rawOps.every((o) => (o?.op === "updateClip" && Object.keys(o.set || {}).every((k) => k === "locked")) || o?.op === "setProject");
    if (editCount > 0 && !pureUnlockOnly && !removesSequence) {
      const targetCount = touchedClips.size || editCount;
      actions.push(zh
        ? `调整 ${targetCount} 个片段的位置、时长或效果`
        : `adjust timing, placement, or effects on ${targetCount} clip${targetCount === 1 ? "" : "s"}`);
    }
    if (projectSettingsChanged && !unlockedLaneList.length && !actions.length) {
      actions.push(zh ? "修改当前工程的设置" : "update current project settings");
    }

    let summary = "";
    if (parts.length && actions.length) {
      summary = zh
        ? `${parts.join("、")}，并${actions.join("、")}`
        : `${parts[0][0].toUpperCase() + parts[0].slice(1)}${parts.length > 1 ? ", " + parts.slice(1).join(", ") : ""} and ${actions.join(", ")}`;
    } else if (parts.length) {
      summary = zh ? parts.join("、") : (parts[0][0].toUpperCase() + parts[0].slice(1) + (parts.length > 1 ? ", " + parts.slice(1).join(", ") : ""));
    } else if (actions.length) {
      summary = zh ? actions.join("，并") : (actions[0][0].toUpperCase() + actions[0].slice(1) + (actions.length > 1 ? ", and " + actions.slice(1).join(", ") : ""));
    } else {
      summary = zh ? "对当前时间线执行一批强制修改" : "Apply a forced batch of edits to the current timeline";
    }

    const trackPart = affectedTracks.length
      ? (zh ? `涉及 ${affectedTracks.join("、")} 轨` : `tracks ${affectedTracks.join(", ")}`)
      : (zh ? "涉及当前时间线" : "current timeline");
    const clipPart = zh
      ? `共影响 ${affectedClipCount} 个片段`
      : `${affectedClipCount} clip${affectedClipCount === 1 ? "" : "s"} affected`;
    const lockNote = (ordList.length || unlockedLaneList.length || lockedLaneList.length)
      ? (zh ? "（包含已锁定的轨道或片段）" : " (includes locked tracks or clips)")
      : "";
    const scopeLine = zh
      ? `影响范围：${trackPart}，${clipPart}${lockNote}。`
      : `Scope: ${trackPart}, ${clipPart}${lockNote}.`;

    const canBatchUndo = !removesSequence;
    const undoLine = canBatchUndo
      ? (zh ? "撤回方式：批准执行后，可按 Ctrl+Z 一步整批撤回。" : "Undo: after applying, press Ctrl+Z to undo this entire batch in one step.")
      : (zh ? "撤回方式：包含删除序列的操作，执行后无法用 Ctrl+Z 直接撤回，但可在项目版本里恢复。" : "Undo: deleting a sequence cannot be undone directly with Ctrl+Z, though saved project versions remain available.");
    const restartLine = zh ? RESTART_NOTE["zh-CN"] : RESTART_NOTE.en;
    const title = zh ? "需要你确认这一批修改" : "Confirm this batch of edits";
    const approveLabel = zh ? "只批准这一批" : "Approve this batch once";
    const denyLabel = zh ? "不同意" : "Don't allow";
    const text = [summary, scopeLine, undoLine, restartLine].join(" ");

    return {
      language: zh ? "zh-CN" : "en",
      title,
      summary,
      scopeLine,
      undoLine,
      restartLine,
      approveLabel,
      denyLabel,
      affectedTracks,
      affectedClipCount,
      lockedClipCount: ordList.length,
      canBatchUndo,
      text,
    };
  }
  let seq = 0;
  /** onChange(): the page redraws. context(): the project the card is about, as a string (a change denies the card).
   *  embedded(): true inside another app's page — every ask() is denied at once, and onEmbedded() is told. */
  function create({ onChange = () => {}, context = () => "", embedded = () => false, onEmbedded = () => {} } = {}) {
    const cards = new WeakMap(), loose = {};
    let pending = null;
    const settle = (card, choice, why) => {
      if (!card || card.answered) return false;
      card.answered = card.d.choices.includes(choice) ? choice : "deny";
      card.why = why || null;  // settled by the host, not clicked: 'stale' | 'left' — the line says so (QQ/DD on #120)
      if (pending === card) pending = null;
      onChange();
      card.resolve(card.answered);
      return true;
    };
    return {
      /** A card for a decision with a ticket; resolves to once | session | deny. Embedded: deny now, and the promise
       *  carries code HOST_EMBEDDED. */
      ask(d, { result = null, summary = "", content = null, detail = "" } = {}) {
        if (embedded()) { onEmbedded(); return Object.assign(Promise.resolve("deny"), { code: HOST_EMBEDDED }); }
        if (!d || typeof d.ticket !== "string" || !Array.isArray(d.choices) || !d.choices.length) return Promise.resolve("deny");
        if (pending) settle(pending, "deny", "stale");
        return new Promise((resolve) => {
          const card = { id: "approval-" + (++seq), d, summary, content, detail, answered: null, context: context(), resolve };
          const key = result && typeof result === "object" ? result : loose;
          cards.set(key, (cards.get(key) || []).concat(card));
          pending = card;
          onChange();
        });
      },
      /** A card's own button: the waiting card only, once. */
      answer(id, choice) { return !!pending && pending.id === id && settle(pending, choice); },
      leave() { return settle(pending, "deny", "left"); },
      /** Called now and then: the project changed under a waiting card → 「不同意」. */
      check() { return !!pending && pending.context !== context() && settle(pending, "deny", "stale"); },
      waiting() { return !!pending; },
      /** What the pane draws for a reply: its cards, the waiting one with its buttons, the answered ones as one line.
       *  say(key, vars) gives the words; projectName for 「改的是项目」. */
      view(result, say, projectName = "") {
        return ((result && cards.get(result)) || []).map((card) => {
          const d = card.d;
          return {
            id: card.id, kind: "approval", title: say("own.ap-title"),
            first: card.detail || d.label, second: card.detail ? d.label : "",
            // v7.2: what changes, the capability's sentence, the buttons. Only what the streamer must also know is added: where an
            // external step sends to, and that a step that can't be undone asks every time. (The summary and 「改的是项目」 said
            // the first line again; a card that does not fit the stream hides its own title.)
            more: [d.risk === "external" ? say("own.ap-sends-to", { domain: d.target }) : "", d.choices.includes("session") ? "" : say("own.ap-every-time")].filter(Boolean),
            content: card.content, contentLabel: say("own.ap-content"),
            actions: card.answered ? [] : ORDER.filter((c) => d.choices.includes(c)).map((c) => ({ id: c, label: say("own.ap-" + c), kind: c === "once" ? "primary" : c === "session" ? "secondary" : "plain" })),
            answered: card.answered ? say("own.ap-done-" + (card.why || card.answered)) : null,
          };
        });
      },
    };
  }
  return Object.freeze({ create, ORDER, HOST_EMBEDDED, RESTART_NOTE, describeBatch });
});
