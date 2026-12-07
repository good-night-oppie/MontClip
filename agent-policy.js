/* The AI's permission modes (P4; Deja, 2026-11-03; docs/decisions/2026-11-03-agent-permission-modes.md): 计划 / 手动 /
   自动 / Yolo, 手动 by default. The host — never the AI — decides what happens to a step, from the capability's risk in the
   table (capabilities.js, fixed in the program) and the mode:
     mode   | read                         | undoable                 | sensitive              | external
     计划   | run                          | list only                | list only              | list only
     手动   | whitelist runs, else ask     | ask (until 「都批准」)    | ask, every time        | ask (until 「都批准」)
     自动   | run                          | run (undoable)           | ask (until 「都批准」)  | ask (until 「都批准」)
     Yolo   | run                          | run                      | run                    | run, if the switch is on and the domain allowlisted
   The blacklist and every name not in the table are refused in every mode. An external step always shows what it sends
   and where (QQ's revision 1, the owner's ruling 11): 「都批准」 spares the click only. External sends are capped per send
   and per scope in every mode, Yolo too (QQ 8), by the capability's own caps in the table (Deja on #83: text and audio
   differ); over a cap the send is refused with by how much, never cut down to fit. Pure: the main process (desktop/agent-policy-host.js) keeps the mode and
   the approvals, in memory. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./capabilities"));
  else root.MontClipPolicy = factory(root.MontClipCapabilities);
})(typeof globalThis !== "undefined" ? globalThis : this, function (Cap) {
  "use strict";
  const MODES = Object.freeze(["plan", "manual", "auto", "yolo"]);
  const DEFAULT_MODE = "manual";
  const NAMES = Object.freeze({ "zh-CN": { plan: "计划", manual: "手动", auto: "自动", yolo: "全自动" }, en: { plan: "Plan", manual: "Manual", auto: "Auto", yolo: "Full auto" } });
  // read-only steps 手动 runs without asking (only looking at the project's own summary); the rest ask the first time
  const DEFAULT_WHITELIST = Object.freeze(["montclip_status", "montclip_docs", "montclip_get_project", "montclip_encode_profiles"]);
  const ALL = Object.freeze(["once", "session", "deny"]), EVERY_TIME = Object.freeze(["once", "deny"]);

  const modeLabel = (mode, language) => NAMES[language === "zh-CN" ? "zh-CN" : "en"][mode] || "";
  const refuse = (code, risk, label) => ({ action: "refuse", code, risk, label, showContent: false, choices: [] });

  /** One step's fate. Reads only these keys: anything else (the AI's reply, its args) is never looked at. */
  function decide({ mode, capability, args, language, whitelist = DEFAULT_WHITELIST, approved, external, bytes = 0, scopeBytes = 0 } = {}) {
    // args are read only where the table says the risk depends on them (montclip_import_media: a web address is blocked)
    const risk = Cap.riskOf(capability, args), label = Cap.label(capability, language), ok = approved === true;
    if (risk === "blocked") return refuse("BLOCKED", risk, label);
    if (!MODES.includes(mode)) return refuse("MODE_UNKNOWN", risk, label);
    const out = (action, choices = []) => ({ action, code: null, risk, label, showContent: risk === "external", choices: action === "ask" ? choices : [] });
    // run only because of an earlier 「这个聊天中都批准」 (not by the mode itself): the page says so after applying (JJ, 2026-11-04)
    const allowed = () => ({ ...out("run"), byApproval: true });
    if (risk === "external") {
      const L = Cap.limits(capability), over = (code, limit, more) => ({ ...refuse(code, risk, label), showContent: true, ...more, limit });
      if (!L) return over("NO_LIMITS", 0, {});
      if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(scopeBytes) || scopeBytes < 0) return over("SEND_INVALID", L.perSend, {});
      if (bytes > L.perSend) return over("SEND_TOO_LARGE", L.perSend, { over: bytes - L.perSend });
      if (scopeBytes + bytes > L.perScope) return over("SCOPE_LIMIT", L.perScope, { over: scopeBytes + bytes - L.perScope, used: scopeBytes });
      if (mode === "plan") return out("list");
      if (mode === "yolo") {
        if (!external || external.enabled !== true) return { ...refuse("EXTERNAL_OFF", risk, label), showContent: true };
        if (external.allowlisted !== true) return { ...refuse("DOMAIN_NOT_ALLOWED", risk, label), showContent: true };
        return out("run");
      }
      return ok ? allowed() : out("ask", ALL);
    }
    if (mode === "plan") return risk === "read" ? out("run") : out("list");
    // asked every time in every mode, Yolo too (capabilities.js CONFIRM_EVERY_TIME): no 「都批准」, an earlier yes counts for nothing
    if (Cap.confirmEveryTime(capability, args)) return out("ask", EVERY_TIME);
    if (mode === "yolo") return out("run");
    if (mode === "auto") return risk !== "sensitive" ? out("run") : ok ? allowed() : out("ask", ALL);
    // 手动
    if (risk === "sensitive") return out("ask", EVERY_TIME);
    if (risk === "read" && Array.isArray(whitelist) && whitelist.includes(capability)) return out("run");
    return ok ? allowed() : out("ask", ALL);
  }

  /** A target as the host compares it: an https origin (no path, query or credentials), or a project id. */
  function target(kind, value) {
    const bad = () => { throw new Error("TARGET_INVALID"); };
    if (kind === "project") return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? "project:" + value : bad();
    if (kind !== "origin" || typeof value !== "string") return bad();
    let u;
    try { u = new URL(value); } catch { return bad(); }
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return bad();
    return u.origin.toLowerCase();
  }
  /** What the approval box shows for a target: the domain (and a port other than 443); a project shows its name. */
  const targetText = (t) => (typeof t === "string" && t.startsWith("https://") ? t.slice(8) : "");


  const RESTART_NOTE = Object.freeze({
    "zh-CN": "这次同意只管这一次；重启 MontClip 后需要再确认一次。",
    en: "This OK counts once; if MontClip restarts, you will need to confirm again.",
  });
  const SAFE_LANE_RE = /^[A-Za-z]{1,4}\d{1,4}$/;
  const isCaptionLike = (c) => Boolean(c && c.kind === "text" && c.props && c.props.caption === true);
  const safeLane = (tid) => {
    const s = typeof tid === "string" ? tid.trim() : "";
    return SAFE_LANE_RE.test(s) ? s.toUpperCase() : null;
  };
  const trackOrderKey = (lane) => {
    const m = /^([A-Z]+)(\d+)$/.exec(lane || "");
    if (!m) return "9_" + String(lane || "");
    const grp = m[1] === "V" ? "0" : (m[1] === "A" ? "1" : "2_" + m[1]);
    return grp + "_" + String(m[2]).padStart(4, "0");
  };
  const sortLanes = (lanes) => [...lanes].sort((a, b) => trackOrderKey(a).localeCompare(trackOrderKey(b)));
  const formatClipTime = (sec) => {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const hh = Math.floor(total / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    return hh > 0
      ? `${hh}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
      : `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  };
  const formatClipLoc = (c, zh) => {
    const lane = safeLane(c && c.track);
    const tc = formatClipTime(c && c.start);
    return zh
      ? (lane ? `${lane} 轨 ${tc} 那一段` : `${tc} 处那一段`)
      : (lane ? `the clip at ${tc} on track ${lane}` : `the clip at ${tc}`);
  };
  const joinEn = (list) => {
    if (list.length <= 1) return list[0] || "";
    if (list.length === 2) return `${list[0]} and ${list[1]}`;
    return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
  };
  const ensurePeriod = (s, zh) => {
    const t = String(s || "").trim();
    if (!t) return "";
    if (zh) return /[。！？]$/.test(t) ? t : t + "。";
    return /[.!?]$/.test(t) ? t : t + ".";
  };

  /** Plain-language summary of a single controlled patch batch (#393).
   *  Never exposes sha256/hex digests, internal op names, clip text, media paths, or user names. */
  function describeBatch(project, request, language = "zh-CN") {
    const zh = !/^en(?:\b|[-_])/i.test(String(language || "").trim());
    const doc = project && typeof project === "object" ? project : {};
    const req = Array.isArray(request) ? { ops: request } : (request && typeof request === "object" ? request : {});
    const rawOps = Array.isArray(req.ops) ? req.ops : [];
    const clips = Array.isArray(doc.clips) ? doc.clips : [];
    const clipById = new Map();
    for (const c of clips) {
      if (c && typeof c.id === "string") clipById.set(c.id, c);
    }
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
    const lockedTouchedClips = new Map();
    const explicitUnlockedClips = new Map();
    const unlockedTracks = new Set();
    const lockedTouchedTracks = new Set();
    const affectedTrackSet = new Set();

    const deletedClipIds = new Set();
    const deletedClipList = [];
    let unmatchedDeleteCount = 0;
    const editedClipIds = new Set();
    let unmatchedEditCount = 0;
    const splitClipIds = new Set();
    let splitPointCount = 0;
    let addCount = 0;
    let replaceCaptionsCount = null;
    const replacedTracks = [];
    let projectSettingsChanged = false;
    let removesSequence = false;

    const noteTrack = (tid) => {
      const lane = safeLane(tid);
      if (!lane) return;
      affectedTrackSet.add(lane);
      if (lockedTrackSet.has(tid) || lockedTrackSet.has(lane)) lockedTouchedTracks.add(lane);
    };
    const noteClip = (c) => {
      if (!c || typeof c.id !== "string") return;
      touchedClips.add(c.id);
      noteTrack(c.track);
      if (isClipLocked(c)) lockedTouchedClips.set(c.id, c);
    };
    const recordDelete = (c, fallbackId) => {
      if (c && typeof c.id === "string") {
        if (!deletedClipIds.has(c.id)) {
          deletedClipIds.add(c.id);
          deletedClipList.push(c);
        }
        noteClip(c);
      } else if (typeof fallbackId === "string" && fallbackId) {
        if (!deletedClipIds.has(fallbackId)) deletedClipIds.add(fallbackId);
        touchedClips.add(fallbackId);
      } else {
        unmatchedDeleteCount += 1;
      }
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
          const id = typeof op.id === "string" ? op.id : "";
          recordDelete(id ? clipById.get(id) : null, id);
        } else if (kind === "rippleDelete") {
          const ids = Array.isArray(op.ids) ? op.ids : [];
          if (!ids.length) unmatchedDeleteCount += 1;
          for (const rawId of ids) {
            const id = String(rawId);
            recordDelete(clipById.get(id), id);
          }
        } else if (kind === "lift" || kind === "extract") {
          const t0 = typeof op.from === "number" ? op.from : Number(doc.inPoint);
          const t1 = typeof op.to === "number" ? op.to : Number(doc.outPoint);
          let matched = 0;
          if (Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0) {
            for (const c of clips) {
              if (c && Number(c.start) < t1 && Number(c.start) + Number(c.duration) > t0) {
                recordDelete(c, c.id);
                matched += 1;
              }
            }
          }
          if (!matched) unmatchedDeleteCount += 1;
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
          for (const rawId of ids) {
            const c = clipById.get(String(rawId));
            if (c) noteClip(c);
          }
        } else if (kind === "split") {
          splitPointCount += 1;
          const ids = Array.isArray(op.ids) ? op.ids : [];
          if (ids.length) {
            for (const rawId of ids) {
              const c = clipById.get(String(rawId));
              if (c) { noteClip(c); splitClipIds.add(c.id); }
            }
          } else if (typeof op.at === "number") {
            for (const c of clips) {
              if (c && Number(c.start) < op.at && Number(c.start) + Number(c.duration) > op.at) {
                noteClip(c);
                splitClipIds.add(c.id);
              }
            }
          }
        } else if (kind === "setProject") {
          const s = op.set && typeof op.set === "object" ? op.set : {};
          const keys = Object.keys(s);
          let nonLockSetting = false;
          for (const k of keys) {
            if (k !== "lockedTracks" && k !== "hiddenTracks") nonLockSetting = true;
          }
          if (nonLockSetting || !keys.length) projectSettingsChanged = true;
          for (const prop of ["lockedTracks", "hiddenTracks"]) {
            if (Object.prototype.hasOwnProperty.call(s, prop)) {
              const nextSet = new Set(Array.isArray(s[prop]) ? s[prop] : []);
              for (const tid of (Array.isArray(doc[prop]) ? doc[prop] : [])) {
                if (!nextSet.has(tid)) {
                  const lane = safeLane(tid);
                  if (lane) { unlockedTracks.add(lane); affectedTrackSet.add(lane); }
                }
              }
            }
          }
        } else if (kind === "removeSequence") {
          removesSequence = true;
        } else {
          const isLockOnlyToggle = kind === "updateClip" && op.set && typeof op.set === "object" && Object.keys(op.set).length > 0 && Object.keys(op.set).every((k) => k === "locked");
          const ids = Array.isArray(op.ids) ? op.ids : (op.id != null ? [op.id] : []);
          let matchedAny = false;
          for (const rawId of ids) {
            const id = String(rawId);
            const c = clipById.get(id);
            if (c) {
              noteClip(c);
              matchedAny = true;
              if (isLockOnlyToggle && op.set.locked === false) explicitUnlockedClips.set(c.id, c);
              else if (!isLockOnlyToggle) editedClipIds.add(c.id);
            } else if (!isLockOnlyToggle) {
              touchedClips.add(id);
              editedClipIds.add(id);
              matchedAny = true;
            }
          }
          if (!isLockOnlyToggle && !matchedAny) unmatchedEditCount += 1;
          if (op.set && op.set.track) noteTrack(op.set.track);
        }
      }
    };
    walk(rawOps);

    // Exclude deleted clips from edited/unlocked sets so numbers never double-count the same clip
    for (const id of deletedClipIds) {
      editedClipIds.delete(id);
      explicitUnlockedClips.delete(id);
    }

    const affectedTracks = sortLanes(affectedTrackSet);
    const unlockedLaneList = sortLanes(unlockedTracks);
    const lockedLaneList = sortLanes([...lockedTouchedTracks].filter((t) => !unlockedTracks.has(t)));
    const deleteCount = deletedClipIds.size + unmatchedDeleteCount;
    const editCount = editedClipIds.size + unmatchedEditCount;
    const splitCount = splitClipIds.size || splitPointCount;
    const affectedClipCount = touchedClips.size + addCount + unmatchedDeleteCount;
    const lockedClipList = [...lockedTouchedClips.values()];

    const actions = [];
    if (unlockedLaneList.length) {
      actions.push(zh
        ? `解开 ${unlockedLaneList.join("、")} 轨的锁定`
        : `unlock track${unlockedLaneList.length > 1 ? "s" : ""} ${unlockedLaneList.join(", ")}`);
    }
    const pureUnlocked = [...explicitUnlockedClips.values()];
    if (pureUnlocked.length) {
      const locs = pureUnlocked.slice(0, 2).map((c) => formatClipLoc(c, zh)).join(zh ? "、" : ", ");
      const more = pureUnlocked.length > 2 ? (zh ? `等 ${pureUnlocked.length} 段` : ` and ${pureUnlocked.length - 2} more`) : "";
      actions.push(zh ? `解开 ${locs}${more}的锁定` : `unlock ${locs}${more}`);
    }
    if (deleteCount > 0) {
      if (deleteCount === 1 && deletedClipList.length === 1) {
        const c = deletedClipList[0];
        const loc = formatClipLoc(c, zh);
        const lockTag = isClipLocked(c) ? (zh ? "（那段是锁着的）" : " (locked)") : "";
        actions.push(zh ? `删掉 ${loc}${lockTag}` : `delete ${loc}${lockTag}`);
      } else {
        const lockedDel = deletedClipList.filter((c) => isClipLocked(c));
        const lockHint = lockedDel.length
          ? (zh ? (lockedDel.length > 1 ? `（含 ${formatClipLoc(lockedDel[0], true)}等已锁定片段）` : `（含 ${formatClipLoc(lockedDel[0], true)}，那段是锁着的）`)
                : ` (including ${formatClipLoc(lockedDel[0], false)}, which is locked)`)
          : "";
        actions.push(zh ? `删掉 ${deleteCount} 个片段${lockHint}` : `delete ${deleteCount} clips${lockHint}`);
      }
    }
    for (const rt of replacedTracks) {
      const where = rt.lane ? (zh ? `${rt.lane} 轨` : `track ${rt.lane}`) : (zh ? "指定轨道" : "the target track");
      actions.push(zh
        ? `把 ${where}整轨换成 ${rt.nextCount} 个片段`
        : `replace ${where} with ${rt.nextCount} clip${rt.nextCount === 1 ? "" : "s"}`);
    }
    if (replaceCaptionsCount !== null) {
      actions.push(replaceCaptionsCount === 0
        ? (zh ? "清空时间线上的全部字幕" : "clear all subtitles on the timeline")
        : (zh ? `替换时间线字幕（共 ${replaceCaptionsCount} 句）` : `replace timeline subtitles (${replaceCaptionsCount} line${replaceCaptionsCount === 1 ? "" : "s"})`));
    }
    if (splitCount > 0) {
      actions.push(zh ? `切开 ${splitCount} 个片段` : `split ${splitCount} clip${splitCount === 1 ? "" : "s"}`);
    }
    if (addCount > 0) {
      actions.push(zh ? `新增 ${addCount} 个片段` : `add ${addCount} clip${addCount === 1 ? "" : "s"}`);
    }
    if (editCount > 0) {
      actions.push(zh ? `调整 ${editCount} 个片段的时间或效果` : `change timing or effects on ${editCount} clip${editCount === 1 ? "" : "s"}`);
    }
    if (removesSequence) {
      actions.push(zh ? "删除 1 条剪辑序列" : "delete 1 sequence");
    }
    if (projectSettingsChanged && !actions.length) {
      actions.push(zh ? "修改工程画幅或设置" : "change project settings");
    }
    if (!actions.length) {
      actions.push(zh ? "改动当前时间线" : "change the current timeline");
    }

    let rawSummary;
    if (zh) {
      rawSummary = actions.join("，");
    } else {
      const joined = joinEn(actions);
      rawSummary = joined.charAt(0).toUpperCase() + joined.slice(1);
    }
    const summary = ensurePeriod(rawSummary, zh);

    const trackClauseZh = affectedTracks.length ? `（涉及 ${affectedTracks.join("、")} 轨）` : "";
    const trackClauseEn = affectedTracks.length ? ` (track${affectedTracks.length > 1 ? "s" : ""} ${affectedTracks.join(", ")})` : "";
    let lockClauseZh = "";
    let lockClauseEn = "";
    if (lockedClipList.length > 0) {
      lockClauseZh = `，其中 ${lockedClipList.length} 段处于锁定状态，这次会一起改动`;
      lockClauseEn = `; ${lockedClipList.length} of them ${lockedClipList.length === 1 ? "is" : "are"} locked and will be changed too`;
    } else if (lockedLaneList.length > 0) {
      lockClauseZh = `，其中 ${lockedLaneList.join("、")} 轨是锁着的，这次会一起改动`;
      lockClauseEn = `; locked track${lockedLaneList.length > 1 ? "s" : ""} ${lockedLaneList.join(", ")} will be changed too`;
    }

    let scopeLine;
    if (affectedClipCount > 0) {
      scopeLine = zh
        ? `一共动到 ${affectedClipCount} 个片段${trackClauseZh}${lockClauseZh}。`
        : `${affectedClipCount} clip${affectedClipCount === 1 ? "" : "s"} in all${trackClauseEn}${lockClauseEn}.`;
    } else if (affectedTracks.length > 0) {
      scopeLine = zh
        ? `涉及 ${affectedTracks.join("、")} 轨${lockClauseZh}。`
        : `Affects track${affectedTracks.length > 1 ? "s" : ""} ${affectedTracks.join(", ")}${lockClauseEn}.`;
    } else {
      scopeLine = zh ? "只改动当前打开的这一份工程。" : "Affects the currently open project only.";
    }

    const canBatchUndo = !removesSequence;
    const undoLine = canBatchUndo
      ? (zh ? "改完按 Ctrl+Z 可以整批撤回。" : "Press Ctrl+Z afterwards to undo all of it at once.")
      : (zh ? "这次包含删除序列，改完不能用 Ctrl+Z 直接撤回，但可以在项目版本里找回。" : "This deletes a sequence, so Ctrl+Z cannot undo it directly, though saved project versions remain available.");
    const denyLine = zh ? "不同意就什么都不改。" : "Saying no changes nothing.";
    const restartLine = zh ? RESTART_NOTE["zh-CN"] : RESTART_NOTE.en;
    const title = zh ? "助手想改这几处，要你同意才会动" : "The assistant wants to change these — your OK first";
    const approveLabel = zh ? "同意，改吧" : "OK, apply it";
    const denyLabel = zh ? "不改了" : "Cancel";
    const text = [summary, scopeLine, undoLine, denyLine, restartLine].join(zh ? "" : " ");

    return {
      language: zh ? "zh-CN" : "en",
      title,
      summary,
      scopeLine,
      undoLine,
      denyLine,
      restartLine,
      approveLabel,
      denyLabel,
      affectedTracks,
      affectedClipCount,
      lockedClipCount: lockedClipList.length,
      canBatchUndo,
      text,
    };
  }

  return Object.freeze({ MODES, DEFAULT_MODE, DEFAULT_WHITELIST, CHOICES: ALL, decide, target, targetText, modeLabel, RESTART_NOTE, describeBatch });
});
