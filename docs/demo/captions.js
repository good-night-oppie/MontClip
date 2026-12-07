/* MontClip captions — a transcript's words become caption clips, and caption
   clips become subtitle files. Zero dependencies; loaded by the editor as a
   plain script (global `MontClipCaptions`) and required by the MCP server, so
   the Transcript tab's Add captions and `montclip_captions` make the same clips.

   cues(words) groups timeline words (transcribe.js layout) into captions using
   weighted CJK/ASCII/Emoji display width (default maxWeightedWidth = 18.0):
   ① sentence/clause punctuation and speech pauses break first; ② lines over 18.0
   back off to word/whitespace boundaries without splitting English words or
   numbers; ③ extreme unbroken tokens wrap on full Unicode codepoint boundaries
   without splitting UTF-16 surrogate pairs. clip() turns a cue into a text clip
   with `wordTimes` + `words` and `caption: true`; editing text without matching
   new `words` clears stale word anchors automatically. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MontClipCaptions = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** The looks. Sizes and placement follow the canvas: `size` is a fraction of its shorter
   *  side, `y` of its height below the centre. `words` caps a caption (pop, highlight). */
  const STYLES = {
    subtitle: {
      label: "Subtitle", lines: 2, size: 0.042, y: 0.38, maxDur: 6, glyph: 0.52,
      props: { font: "Roboto", weight: 500, color: "#ffffff", bgColor: "#000000", bgOpacity: 0.6, textShadow: 0, textAnim: "none" },
    },
    karaoke: {
      label: "Karaoke", lines: 2, size: 0.05, y: 0.34, maxDur: 5, glyph: 0.62,
      props: { font: "Montserrat", weight: 800, color: "#ffffff", strokeWidth: 6, strokeColor: "#000000", textShadow: 10, textAnim: "karaoke" },
    },
    highlight: {
      label: "Highlight", lines: 2, size: 0.065, y: 0.22, maxDur: 3, words: 5, glyph: 0.78,
      props: { font: "Archivo Black", color: "#ffffff", highlightColor: "#ffd166", uppercase: true, strokeWidth: 10, strokeColor: "#000000", textShadow: 12, textAnim: "highlight" },
    },
    pop: {
      label: "Word pop", lines: 1, size: 0.085, y: 0.18, maxDur: 2, words: 3, glyph: 0.55,
      props: { font: "Anton", color: "#ffffff", uppercase: true, strokeWidth: 10, strokeColor: "#000000", textShadow: 14, textAnim: "word-pop" },
    },
  };
  const DEFAULT_STYLE = "subtitle";
  const DEFAULT_MAX_WEIGHTED_WIDTH = 18;
  const SPEECH_ANIMS = new Set(["karaoke", "highlight", "word-pop"]);
  /** An average glyph's width as a fraction of the font size, when a style doesn't give its own. */
  const GLYPH = 0.56;

  const r4 = (x) => Math.round(x * 10000) / 10000 || 0;
  const num = (x) => typeof x === "number" && Number.isFinite(x);

  function validateMaxWeightedWidth(v) {
    if (v === undefined) return DEFAULT_MAX_WEIGHTED_WIDTH;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      throw new Error("maxWeightedWidth must be a finite positive number");
    }
    return v;
  }

  /* ── Unicode codepoint & grapheme helpers (UTF-16 surrogate-pair safe) ── */
  const ZERO_WIDTH_CP = /^[\r\n\u200B-\u200D\uFE00-\uFE0F\uFEFF\p{Mn}\p{Me}\u{E0100}-\u{E01EF}]$/u;
  const EMOJI_MOD_CP = /^[\u{1F3FB}-\u{1F3FF}]$/u;
  const HALFWIDTH_FORM_CP = /^[\uFF61-\uFF9F\uFFA0-\uFFDC\uFFE8-\uFFEE]$/u;
  const WIDE_CP = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u2014\u2026\u2E80-\u303F\u3130-\u318F\u31C0-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}]$/u;
  const EXTEND_AFTER_BASE = /^[\u200D\uFE00-\uFE0F\p{M}\u{1F3FB}-\u{1F3FF}\u{E0100}-\u{E01EF}]$/u;
  const REGIONAL_IND = /^[\u{1F1E6}-\u{1F1FF}]$/u;

  function codePoints(str) {
    return Array.from(String(str == null ? "" : str));
  }

  function sliceByCodePoints(str, start = 0, end) {
    const cps = codePoints(str);
    return cps.slice(start, end).join("");
  }

  /** Deterministic grapheme clustering over full Unicode codepoints: preserves UTF-16
   *  surrogate pairs, ZWJ emoji sequences, skin-tone modifiers, VS16 and combining marks. */
  function graphemeUnits(str) {
    const cps = codePoints(str);
    const out = [];
    let i = 0;
    while (i < cps.length) {
      let g = cps[i++];
      if (REGIONAL_IND.test(g) && i < cps.length && REGIONAL_IND.test(cps[i])) {
        g += cps[i++];
      }
      while (i < cps.length) {
        if (cps[i] === "\u200D" && i + 1 < cps.length) {
          g += cps[i] + cps[i + 1];
          i += 2;
          continue;
        }
        if (EXTEND_AFTER_BASE.test(cps[i])) {
          g += cps[i++];
          continue;
        }
        break;
      }
      out.push(g);
    }
    return out;
  }

  function singleCpWeight(cp, afterBase) {
    if (ZERO_WIDTH_CP.test(cp)) return 0;
    if (EMOJI_MOD_CP.test(cp)) return afterBase ? 0 : 1.0;
    if (HALFWIDTH_FORM_CP.test(cp)) return 0.5;
    if (WIDE_CP.test(cp)) return 1.0;
    return 0.5;
  }

  /** Display weight of one character/cluster (CJK/fullwidth/Emoji = 1.0, ASCII/halfwidth = 0.5). */
  function charWeight(ch) {
    const cps = codePoints(ch);
    if (!cps.length) return 0;
    if (cps.length === 1) return singleCpWeight(cps[0], false);
    return weightedWidth(ch);
  }

  /** Total weighted display width of a string, iterating complete Unicode codepoints. */
  function weightedWidth(str) {
    const cps = codePoints(str);
    let total = 0, hasBase = false;
    for (const cp of cps) {
      if (cp === "\r" || cp === "\n") { hasBase = false; continue; }
      total += singleCpWeight(cp, hasBase);
      if (!ZERO_WIDTH_CP.test(cp)) hasBase = true;
    }
    return Math.round(total * 10000) / 10000;
  }

  function style(s) {
    const k = s == null || s === "" ? DEFAULT_STYLE : String(s);
    if (!STYLES[k]) throw new Error(`style must be ${Object.keys(STYLES).join(", ")}`);
    return k;
  }
  /** The style's font size and line length on a canvas. */
  function metrics(st, width, height, opts = {}) {
    const S = STYLES[style(st)];
    const maxWeightedWidth = validateMaxWeightedWidth(opts.maxWeightedWidth);
    const fontSize = Math.round(Math.min(width, height) * S.size * (+opts.scale > 0 ? +opts.scale : 1));
    const chars = Math.max(8, Math.floor((width * 0.84) / (fontSize * (S.glyph || GLYPH))));
    return {
      fontSize,
      chars,
      maxWeightedWidth,
      lines: opts.lines > 0 ? Math.min(3, Math.round(opts.lines)) : S.lines,
      words: opts.words > 0 ? Math.round(opts.words) : S.words || Infinity,
      maxDur: S.maxDur,
    };
  }

  const sentenceEnd = (t) => /[.!?…。！？]["')\]”’）)】》]*$/u.test(t) && !/^(\p{L}\.)+$/u.test(t);
  const softEnd = (t) => /[,;:—–，、；：]["')\]”’）)】》]*$/u.test(t);
  /** Words read as text (as transcribe.js join): no space next to CJK script or full-width punctuation, or between Emojis. */
  const TIGHT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
  const EMOJI_EDGE = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}\uFE0F]/u;

  function needsSpaceBetween(left, right) {
    if (!left || !right) return false;
    const lcps = codePoints(left), rcps = codePoints(right);
    if (!lcps.length || !rcps.length) return false;
    const a = lcps[lcps.length - 1], b = rcps[0];
    if (/\s/.test(a) || /\s/.test(b)) return false;
    if (TIGHT.test(a) || TIGHT.test(b)) return false;
    if (EMOJI_EDGE.test(a) && EMOJI_EDGE.test(b)) return false;
    return true;
  }

  function join(list) {
    let out = "";
    for (const w of list) {
      const t = String(w == null ? "" : w);
      if (!t) continue;
      if (out && needsSpaceBetween(out, t)) out += " ";
      out += t;
    }
    return out;
  }
  const wordOf = (w) => (w && typeof w === "object" ? (w.w != null ? w.w : w.text != null ? w.text : w[0]) : w);
  const startOf = (w) => (w.s != null ? w.s : w.start != null ? w.start : w[1]);
  const endOf = (w) => (w.e != null ? w.e : w.end != null ? w.end : w[2]);

  /* ── Tokenization & 3-tier weighted line-breaking ── */
  const ATOMIC_WIDE_UNIT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Extended_Pictographic}\p{Emoji_Presentation}\u{1F1E6}-\u{1F1FF}]/u;
  const TRAILING_PUNCT_UNIT = /^[，。！？、；：,.!?;:…—–”’）)】》」』"'\]}%]+$/u;
  const LEADING_OPEN_UNIT = /^[“‘（(【《「『"'\[{]+$/u;

  /** Split a single unbroken token whose weightedWidth exceeds maxW onto safe grapheme/codepoint boundaries. */
  function splitOversizedToken(token, maxW) {
    const text = String(token == null ? "" : token);
    if (!text || weightedWidth(text) <= maxW) return text ? [text] : [];
    const out = [];
    const pushUnits = (units) => {
      let cur = "", curW = 0;
      for (const u of units) {
        const w = weightedWidth(u);
        if (cur && curW + w > maxW + 1e-9) {
          out.push(cur);
          cur = u;
          curW = w;
        } else {
          cur += u;
          curW += w;
        }
      }
      if (cur) out.push(cur);
    };
    const gs = graphemeUnits(text);
    if (gs.some((g) => weightedWidth(g) > maxW + 1e-9 && codePoints(g).length > 1)) {
      pushUnits(codePoints(text));
    } else {
      pushUnits(gs);
    }
    return out;
  }

  /** Segment one line into [{text, space}] runs: spaces stay separate, CJK/Emoji are individual
   *  units (with attached punctuation), and ASCII/number words stay intact. */
  function segmentLineTokens(line) {
    const units = graphemeUnits(line);
    const raw = [];
    let i = 0;
    while (i < units.length) {
      if (/\s/.test(units[i])) {
        let sp = "";
        while (i < units.length && /\s/.test(units[i])) sp += units[i++];
        raw.push({ text: sp, space: true });
        continue;
      }
      let open = "";
      while (i < units.length && LEADING_OPEN_UNIT.test(units[i])) open += units[i++];
      if (i >= units.length) {
        if (open) raw.push({ text: open, space: false });
        break;
      }
      if (ATOMIC_WIDE_UNIT.test(units[i])) {
        let tok = open + units[i++];
        while (i < units.length && !/\s/.test(units[i]) && TRAILING_PUNCT_UNIT.test(units[i])) tok += units[i++];
        raw.push({ text: tok, space: false });
      } else {
        let tok = open;
        while (i < units.length && !/\s/.test(units[i]) && !ATOMIC_WIDE_UNIT.test(units[i])) tok += units[i++];
        raw.push({ text: tok, space: false });
      }
    }
    return raw;
  }

  function captionTokens(text) {
    const out = [];
    for (const ln of String(text == null ? "" : text).split("\n")) {
      for (const seg of segmentLineTokens(ln)) if (!seg.space && seg.text) out.push(seg.text);
    }
    return out;
  }

  function joinSpan(tokens, from, to) {
    let out = "";
    for (let k = from; k <= to; k++) {
      const tok = tokens[k];
      const txt = tok ? String((tok.text ?? tok.w) ?? "") : "";
      if (!txt) continue;
      const addSpace = typeof tok.spaceBefore === "boolean" ? tok.spaceBefore : needsSpaceBetween(out, txt);
      if (k > from && out && addSpace) out += " ";
      out += txt;
    }
    return out;
  }

  function expandWrapTokens(tokens, maxW) {
    const expanded = [];
    for (const tok of tokens) {
      const tokText = String((tok && (tok.text ?? tok.w)) ?? "");
      if (!tokText) continue;
      if (weightedWidth(tokText) <= maxW + 1e-9) {
        expanded.push(tok.w != null && tok.text != null ? tok : { ...tok, text: tokText, w: tokText });
        continue;
      }
      const pieces = splitOversizedToken(tokText, maxW);
      const totalCp = Math.max(1, pieces.reduce((n, p) => n + codePoints(p).length, 0));
      let consumed = 0;
      pieces.forEach((piece, idx) => {
        const len = codePoints(piece).length;
        const nextConsumed = consumed + len;
        const hasTime = num(tok.s) && num(tok.e);
        const s = hasTime ? r4(tok.s + (tok.e - tok.s) * (consumed / totalCp)) : undefined;
        const e = hasTime ? (idx === pieces.length - 1 ? r4(tok.e) : r4(tok.s + (tok.e - tok.s) * (nextConsumed / totalCp))) : undefined;
        expanded.push({
          text: piece,
          w: piece,
          spaceBefore: idx === 0 ? tok.spaceBefore : false,
          pauseBefore: idx === 0 ? tok.pauseBefore || 0 : 0,
          ...(hasTime ? { s, e } : {}),
        });
        consumed = nextConsumed;
      });
    }
    return expanded;
  }

  /** Pack pre-tokenized items into weighted lines <= maxW using 3-tier priority:
   *  ① sentence/clause punctuation and pauses; ② word/whitespace backoff; ③ codepoint fallback. */
  function packWeightedTokens(rawTokens, maxW, { gap = 0.6, softPause = 0.25 } = {}) {
    const list = expandWrapTokens(rawTokens, maxW);
    if (!list.length) return [];
    const groups = [];
    let idx = 0;
    while (idx < list.length) {
      let maxEnd = idx;
      for (let j = idx + 1; j < list.length; j++) {
        if (weightedWidth(joinSpan(list, idx, j)) <= maxW + 1e-9) maxEnd = j;
        else break;
      }
      // Hard sentence end or >= gap pause inside idx..maxEnd breaks first
      let hardAt = -1;
      for (let k = idx; k <= maxEnd && k < list.length - 1; k++) {
        const isSent = sentenceEnd(list[k].text) && (k > idx || /[。！？]/u.test(list[k].text));
        const isGap = (list[k + 1].pauseBefore || 0) >= gap;
        if (isSent || isGap) { hardAt = k; break; }
      }
      if (hardAt >= idx) {
        groups.push(list.slice(idx, hardAt + 1));
        idx = hardAt + 1;
        continue;
      }
      if (maxEnd === list.length - 1) {
        groups.push(list.slice(idx));
        break;
      }
      // Remaining exceeds maxW: Priority ① clause punctuation / soft pause within maxEnd, else Priority ② maxEnd
      let softAt = -1;
      for (let k = maxEnd; k >= idx; k--) {
        const isSoft = softEnd(list[k].text);
        const isPause = (list[k + 1] && (list[k + 1].pauseBefore || 0) >= softPause);
        if (isSoft || isPause) { softAt = k; break; }
      }
      const cut = softAt >= idx ? softAt : maxEnd;
      groups.push(list.slice(idx, cut + 1));
      idx = cut + 1;
    }
    return groups;
  }

  /** Public weighted line-breaker: breaks a string or word array into lines with weightedWidth <= maxWeightedWidth (default 18.0). */
  function breakLines(input, opts = {}) {
    const maxW = validateMaxWeightedWidth(opts.maxWeightedWidth);
    const gap = opts.gap != null ? opts.gap : opts.pauseThreshold != null ? opts.pauseThreshold : 0.6;
    const softPause = opts.softPause != null ? opts.softPause : Math.min(0.25, gap * 0.5);
    if (Array.isArray(input)) {
      const toks = [];
      for (let i = 0; i < input.length; i++) {
        const w = input[i], t = String(wordOf(w) ?? "").trim();
        if (!t) continue;
        const s = w && typeof w === "object" ? startOf(w) : undefined;
        const e = w && typeof w === "object" ? endOf(w) : undefined;
        const prev = toks[toks.length - 1];
        const pauseBefore = prev && num(s) && num(prev.e) ? Math.max(0, s - prev.e) : 0;
        const sub = segmentLineTokens(t);
        let spaceBefore = false;
        sub.forEach((seg, si) => {
          if (seg.space) { spaceBefore = true; return; }
          toks.push({
            text: seg.text,
            w: seg.text,
            spaceBefore: si === 0
              ? (toks.length > 0 && (w && typeof w === "object" && typeof w.spaceBefore === "boolean" ? w.spaceBefore : needsSpaceBetween(toks[toks.length - 1].text, seg.text)))
              : spaceBefore,
            pauseBefore: si === 0 ? pauseBefore : 0,
            ...(num(s) && num(e) ? { s, e } : {}),
          });
          spaceBefore = false;
        });
      }
      return packWeightedTokens(toks, maxW, { gap, softPause }).map((g) => joinSpan(g, 0, g.length - 1));
    }
    const paragraphs = String(input == null ? "" : input).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    for (const para of paragraphs) {
      const segs = segmentLineTokens(para);
      const toks = [];
      let spaceBefore = false;
      for (const seg of segs) {
        if (seg.space) { spaceBefore = toks.length > 0; continue; }
        toks.push({ text: seg.text, spaceBefore });
        spaceBefore = false;
      }
      if (!toks.length) continue;
      for (const g of packWeightedTokens(toks, maxW, { gap, softPause })) {
        out.push(joinSpan(g, 0, g.length - 1));
      }
    }
    return out;
  }

  /** Wrap timed cue tokens into <= lines lines, each <= maxW, honoring Priority ①/② and balance. */
  function wrapWeightedWords(wordObjs, maxW, lines, gap) {
    const wordText = (x) => String((x && (x.w ?? x.text)) ?? "");
    const toks = wordObjs.map((x, i) => {
      const txt = wordText(x);
      return {
        text: txt,
        w: txt,
        s: x.s,
        e: x.e,
        spaceBefore: i > 0 && (typeof x.spaceBefore === "boolean" ? x.spaceBefore : needsSpaceBetween(wordText(wordObjs[i - 1]), txt)),
        pauseBefore: i > 0 && num(x.s) && num(wordObjs[i - 1].e) ? Math.max(0, x.s - wordObjs[i - 1].e) : (x.pauseBefore || 0),
      };
    }).filter((x) => x.text);
    if (!toks.length) return [];
    const full = joinSpan(toks, 0, toks.length - 1);
    if (weightedWidth(full) <= maxW + 1e-9) return [toks];
    if (lines === 2 && toks.length >= 2) {
      let best = null;
      for (let k = 1; k < toks.length; k++) {
        const a = weightedWidth(joinSpan(toks, 0, k - 1));
        const b = weightedWidth(joinSpan(toks, k, toks.length - 1));
        if (a > maxW + 1e-9 || b > maxW + 1e-9) continue;
        const priority = softEnd(toks[k - 1].text) || (toks[k].pauseBefore || 0) >= 0.2 ? 1 : 0;
        const worst = Math.max(a, b);
        if (
          !best ||
          priority > best.priority ||
          (priority === best.priority && (worst < best.worst || (worst === best.worst && a >= b)))
        ) {
          best = { k, worst, priority };
        }
      }
      if (best) return [toks.slice(0, best.k), toks.slice(best.k)];
    }
    return packWeightedTokens(toks, maxW, { gap, softPause: 0.2 });
  }

  /** Break words into at most `lines` lines. Positional numerical `chars` preserves legacy character-count
   *  calls; omitted or options object `{maxWeightedWidth, lines}` uses weighted display width (default 18.0). */
  function wrap(words, charsOrOpts, lines) {
    if (charsOrOpts == null || typeof charsOrOpts === "object") {
      const o = charsOrOpts || {};
      const maxW = validateMaxWeightedWidth(o.maxWeightedWidth);
      const maxLines = o.lines > 0 ? o.lines : lines || 2;
      const objs = (words || []).map((w) => ({
        w: String(wordOf(w) ?? ""),
        spaceBefore: w && typeof w === "object" && typeof w.spaceBefore === "boolean" ? w.spaceBefore : undefined,
      })).filter((x) => x.w);
      const expanded = expandWrapTokens(
        objs.map((x, i) => ({
          text: x.w,
          w: x.w,
          spaceBefore: i > 0 && (typeof x.spaceBefore === "boolean" ? x.spaceBefore : needsSpaceBetween(objs[i - 1].w, x.w)),
          pauseBefore: 0,
        })),
        maxW
      );
      return wrapWeightedWords(expanded, maxW, maxLines, 0.6).map((g) => g.map((x) => x.text));
    }
    const chars = charsOrOpts;
    const text = join(words);
    if (lines <= 1 || words.length < 2 || text.length <= chars) return [words.slice()];
    let best = null;
    for (let k = 1; k < words.length; k++) {
      const a = join(words.slice(0, k)).length, b = join(words.slice(k)).length;
      const worst = Math.max(a, b);
      if (!best || worst < best.worst || (worst === best.worst && a >= b)) best = { k, worst };
    }
    return [words.slice(0, best.k), words.slice(best.k)];
  }

  /** Timeline words [{w, s, e, clip?}] → cues [{start, end, text, words:[{w, s, e}]}], in time order.
   *  Uses maxWeightedWidth (default 18.0) unless legacy `chars` is explicitly passed without `maxWeightedWidth`. */
  function cues(words, opts = {}) {
    const useLegacyChars = opts.chars != null && opts.maxWeightedWidth === undefined;
    const maxW = useLegacyChars ? null : validateMaxWeightedWidth(opts.maxWeightedWidth);
    const chars = opts.chars || 42, lines = opts.lines || 2, maxWords = opts.words || Infinity;
    const maxDur = opts.maxDur || 6;
    const gap = opts.gap != null ? opts.gap : opts.pauseThreshold != null ? opts.pauseThreshold : 0.6;
    const minDur = opts.minDur != null ? opts.minDur : 0.7;
    const linger = opts.linger != null ? opts.linger : 0.25, frame = 1 / Math.max(1, +opts.fps || 30);

    const groups = [];
    let cur = [];
    const flush = () => { if (cur.length) groups.push(cur); cur = []; };

    if (useLegacyChars) {
      const room = chars * lines;
      for (let k = 0; k < words.length; k++) {
        const w = words[k], t = String(wordOf(w)).trim();
        if (!t) continue;
        const word = { w: t, s: startOf(w), e: endOf(w) };
        if (cur.length) {
          const prev = cur[cur.length - 1], len = join([...cur.map((x) => x.w), t]).length;
          if (word.s - prev.e >= gap || len > room || cur.length >= maxWords || word.e - cur[0].s > maxDur ||
            (sentenceEnd(prev.w) && cur.length >= 2) || (softEnd(prev.w) && (cur.length >= 3 || len > room * 0.5))) flush();
        }
        cur.push(word);
      }
      flush();
    } else {
      const normalized = [];
      for (let k = 0; k < words.length; k++) {
        const w = words[k], t = String(wordOf(w) ?? "").trim();
        if (!t) continue;
        const s = startOf(w), e = endOf(w);
        if (weightedWidth(t) <= maxW + 1e-9) {
          normalized.push({ w: t, s, e });
        } else {
          const pieces = breakLines(t, { maxWeightedWidth: maxW, gap });
          const totalCp = Math.max(1, pieces.reduce((n, p) => n + codePoints(p).length, 0));
          let at = 0;
          pieces.forEach((p, idx) => {
            const cLen = codePoints(p).length;
            const nextAt = at + cLen;
            normalized.push({
              w: p,
              s: r4(s + (e - s) * (at / totalCp)),
              e: idx === pieces.length - 1 ? r4(e) : r4(s + (e - s) * (nextAt / totalCp)),
            });
            at = nextAt;
          });
        }
      }
      const roomW = maxW * lines;
      for (let k = 0; k < normalized.length; k++) {
        const word = normalized[k];
        if (cur.length) {
          const prev = cur[cur.length - 1];
          const trial = [...cur, word];
          const trialW = weightedWidth(join(trial.map((x) => x.w)));
          const packed = wrapWeightedWords(trial, maxW, lines, gap);
          if (
            word.s - prev.e >= gap ||
            trialW > roomW + 1e-9 ||
            packed.length > lines ||
            cur.length >= maxWords ||
            word.e - cur[0].s > maxDur ||
            (sentenceEnd(prev.w) && (cur.length >= 2 || /[。！？]/u.test(prev.w))) ||
            (softEnd(prev.w) && (cur.length >= 3 || trialW > roomW * 0.5))
          ) {
            flush();
          }
        }
        cur.push(word);
      }
      flush();
    }

    const out = groups.map((g) => {
      if (useLegacyChars) {
        const ls = wrap(g.map((x) => x.w), chars, lines);
        return { start: g[0].s, end: g[g.length - 1].e, text: ls.map((l) => join(l)).join("\n"), words: g };
      }
      const ls = wrapWeightedWords(g, maxW, lines, gap);
      return { start: g[0].s, end: g[g.length - 1].e, text: ls.map((l) => joinSpan(l, 0, l.length - 1)).join("\n"), words: g };
    });
    // on frames; linger after the last word and stretch short ones, never into the next cue
    for (let k = 0; k < out.length; k++) {
      const c = out[k], next = out[k + 1];
      const limit = next ? next.start : Infinity;
      let end = Math.max(c.end + linger, c.start + minDur);
      end = Math.min(end, limit);
      c.start = r4(Math.round(c.start / frame) * frame);
      c.end = r4(Math.max(c.start + frame, Math.round(end / frame) * frame));
      if (next && c.end > Math.round(next.start / frame) * frame) c.end = r4(Math.round(next.start / frame) * frame);
    }
    return out.filter((c) => c.end > c.start);
  }

  /** Re-break cues' text. When `charsOrOpts` is omitted or an options object `{maxWeightedWidth, lines}`,
   *  re-flows each cue by weighted display width (default 18.0); numerical `chars` keeps legacy behavior. */
  function fit(list, charsOrOpts, lines) {
    if (charsOrOpts == null || typeof charsOrOpts === "object") {
      const o = charsOrOpts || {};
      const maxW = validateMaxWeightedWidth(o.maxWeightedWidth);
      const maxLines = o.lines > 0 ? o.lines : lines || 2;
      return (list || []).map((c) => {
        const flat = String(c.text == null ? "" : c.text).replace(/\s*\n\s*/g, (m, off, s) => {
          if (/[ \t]/.test(m)) return " ";
          const left = s.slice(0, off);
          const right = s.slice(off + m.length);
          return needsSpaceBetween(left, right) ? " " : "";
        });
        const segs = segmentLineTokens(flat);
        const toks = [];
        let spaceBefore = false;
        for (const seg of segs) {
          if (seg.space) { spaceBefore = toks.length > 0; continue; }
          toks.push({ text: seg.text, w: seg.text, spaceBefore, pauseBefore: 0 });
          spaceBefore = false;
        }
        const expanded = expandWrapTokens(toks, maxW);
        const ls = expanded.length ? wrapWeightedWords(expanded, maxW, maxLines, 0.6) : [];
        return { ...c, text: ls.length ? ls.map((l) => joinSpan(l, 0, l.length - 1)).join("\n") : "" };
      });
    }
    const chars = charsOrOpts;
    return list.map((c) => {
      const ws = String(c.text).split(/\s+/).filter(Boolean), len = ws.join(" ").length;
      let out;
      if (len <= chars || (lines <= 1 && len <= chars)) out = [ws];
      else if (len <= chars * 2) out = wrap(ws, chars, 2);
      else {
        out = [[]];
        for (const w of ws) {
          const line = out[out.length - 1];
          if (line.length && (line.join(" ") + " " + w).length > chars) out.push([w]); else line.push(w);
        }
      }
      return { ...c, text: out.map((l) => l.join(" ")).join("\n") };
    });
  }

  /* ── Word alignment, codepoint-safe karaoke progress & stale-anchor cleanup ── */
  const stripWhitespace = (s) => String(s == null ? "" : s).replace(/\s+/g, "");

  /** Validate and align `rawWords` against `text` over `[start, start + duration]`.
   *  Returns `{wordTimes: [[s, e], …], words: [{w, s, e}, …]}` in clip-relative seconds, or `null`.
   *  Note: wrap/join callers preserve an explicit boolean `spaceBefore` as-is and fall back to `needsSpaceBetween()` when omitted. */
  function alignWordsToText(text, rawWords, { start = 0, duration = Infinity, relativeOnly = false } = {}) {
    const str = String(text == null ? "" : text);
    if (!str.trim() || !num(start) || !(duration > 0) || !Array.isArray(rawWords) || !rawWords.length) return null;
    // Allow [[s, e], ...] pair list (wordTimes) as well as [{w, s, e}, ...]
    const isPairs = rawWords.every((w) => Array.isArray(w) && w.length === 2 && num(w[0]) && num(w[1]));
    let entries;
    if (isPairs) {
      entries = rawWords.map(([s, e]) => ({ w: null, s, e }));
    } else {
      entries = rawWords.map((w) => {
        if (!w || typeof w !== "object") return null;
        const tok = Array.isArray(w) ? w[0] : (w.w != null ? w.w : w.text != null ? w.text : null);
        const s = Array.isArray(w) ? w[1] : (w.s != null ? w.s : w.start);
        const e = Array.isArray(w) ? w[2] : (w.e != null ? w.e : w.end);
        return { w: typeof tok === "string" && tok.trim() ? tok.trim() : null, s, e };
      });
    }
    if (entries.some((x, i) => !x || !num(x.s) || !num(x.e) || !(x.e > x.s) || (i > 0 && x.s < entries[i - 1].s))) return null;

    // Determine whether timestamps are clip-relative [0..duration] or timeline-absolute [start..start+duration]
    let times = null;
    const fitsRel = Number.isFinite(duration)
      ? entries.every((x) => x.s >= -1e-6 && x.e > 0 && x.s < duration && x.e <= duration + 1e-3)
      : entries.every((x) => x.s >= 0);
    const fitsAbs = !relativeOnly && Number.isFinite(duration) &&
      entries.every((x) => x.e > start && x.s < start + duration);
    if (relativeOnly && fitsRel) {
      times = entries.map((x) => [r4(Math.max(0, x.s)), Number.isFinite(duration) ? r4(Math.min(duration, x.e)) : r4(x.e)]);
    } else if (fitsAbs && (!fitsRel || start > 0 && entries[0].s >= start - 1e-6 && entries[entries.length - 1].e > duration + 1e-3)) {
      times = entries.map((x) => [r4(Math.max(0, x.s - start)), r4(Math.min(duration, x.e - start))]);
    } else if (fitsRel) {
      times = entries.map((x) => [r4(Math.max(0, x.s)), Number.isFinite(duration) ? r4(Math.min(duration, x.e)) : r4(x.e)]);
    } else if (fitsAbs) {
      times = entries.map((x) => [r4(Math.max(0, x.s - start)), r4(Math.min(duration, x.e - start))]);
    } else {
      return null;
    }
    if (!times.every(([a, b]) => b > a)) return null;

    const allHaveText = entries.every((x) => typeof x.w === "string" && x.w.length > 0);
    let tokenStrings = null;
    if (allHaveText) {
      if (stripWhitespace(entries.map((x) => x.w).join("")) !== stripWhitespace(str)) return null;
      tokenStrings = entries.map((x) => x.w);
    } else if (entries.every((x) => x.w === null)) {
      const wsTokens = str.split(/\s+/).filter(Boolean);
      const capTokens = captionTokens(str);
      if (wsTokens.length === entries.length) tokenStrings = wsTokens;
      else if (capTokens.length === entries.length) tokenStrings = capTokens;
      else return null;
    } else {
      return null;
    }

    return {
      wordTimes: times,
      words: tokenStrings.map((w, i) => ({ w, s: times[i][0], e: times[i][1] })),
    };
  }

  /** Measured word intervals, or null for sentence-only subtitles. Never infer
   *  speech timing from character count (SRT/VTT do not contain word alignment). */
  function wordTimes(cue) {
    if (!cue || !num(cue.start) || !num(cue.end) || !(cue.end > cue.start) || !Array.isArray(cue.words)) return null;
    const dur = cue.end - cue.start;
    if (!cue.words.every((w, i) => w && num(startOf(w)) && num(endOf(w)) && endOf(w) > startOf(w) &&
        endOf(w) > cue.start && startOf(w) < cue.end && (!i || startOf(w) >= startOf(cue.words[i - 1])))) return null;
    const aligned = alignWordsToText(cue.text, cue.words.map((w) => ({
      w: typeof wordOf(w) === "string" ? wordOf(w) : null,
      s: r4(Math.max(0, startOf(w) - cue.start)),
      e: r4(Math.min(dur, endOf(w) - cue.start)),
    })), { start: 0, duration: dur, relativeOnly: true });
    return aligned ? aligned.wordTimes : null;
  }

  function cueAlignment(cue) {
    if (!cue || !num(cue.start) || !num(cue.end) || !(cue.end > cue.start) || !Array.isArray(cue.words)) return null;
    const dur = cue.end - cue.start;
    if (!cue.words.every((w, i) => w && num(startOf(w)) && num(endOf(w)) && endOf(w) > startOf(w) &&
        endOf(w) > cue.start && startOf(w) < cue.end && (!i || startOf(w) >= startOf(cue.words[i - 1])))) return null;
    return alignWordsToText(cue.text, cue.words.map((w) => ({
      w: typeof wordOf(w) === "string" ? wordOf(w) : null,
      s: r4(Math.max(0, startOf(w) - cue.start)),
      e: r4(Math.min(dur, endOf(w) - cue.start)),
    })), { start: 0, duration: dur, relativeOnly: true });
  }

  /** Segment `rawLines` (already uppercased if `p.uppercase`) into per-line runs `[{text, space, wi}]`,
   *  matching `p.words` / `p.wordTimes` when valid, or falling back to codepoint-safe CJK/Emoji/word tokens. */
  function lineSegments(rawLines, p = {}) {
    const lines = Array.isArray(rawLines) ? rawLines : String(rawLines || "").split("\n");
    const fullText = lines.join("\n");
    const upper = !!p.uppercase;

    // 1. Try explicit p.words token boundaries
    if (Array.isArray(p.words) && p.words.length) {
      const targetTokens = p.words.map((w) => {
        const t = String(wordOf(w) ?? "");
        return codePoints(upper ? t.toUpperCase() : t);
      });
      const flatTarget = targetTokens.flat().join("");
      if (flatTarget && flatTarget === stripWhitespace(fullText)) {
        let wi = 0, ti = 0;
        const perLine = lines.map((ln) => {
          const cps = codePoints(ln), segs = [];
          let i = 0;
          while (i < cps.length) {
            if (/\s/.test(cps[i])) {
              let sp = "";
              while (i < cps.length && /\s/.test(cps[i])) sp += cps[i++];
              segs.push({ text: sp, space: true, wi: -1 });
              continue;
            }
            if (wi >= targetTokens.length) {
              segs.push({ text: cps.slice(i).join(""), space: false, wi: Math.max(0, targetTokens.length - 1) });
              break;
            }
            let chunk = "";
            while (i < cps.length && !/\s/.test(cps[i]) && ti < targetTokens[wi].length) {
              chunk += cps[i++];
              ti++;
            }
            const curWi = wi;
            if (ti >= targetTokens[wi].length) { wi++; ti = 0; }
            if (chunk) segs.push({ text: chunk, space: false, wi: curWi });
          }
          return segs;
        });
        return { lines: perLine, wordCount: targetTokens.length };
      }
    }

    // 2. Try whitespace-delimited words when p.wordTimes matches whitespace word count
    const wsTotal = lines.reduce((n, ln) => n + ln.split(/\s+/).filter(Boolean).length, 0);
    if (Array.isArray(p.wordTimes) && p.wordTimes.length === wsTotal && wsTotal > 0) {
      let wi = 0;
      const perLine = lines.map((ln) => {
        const parts = ln.split(/(\s+)/).filter(Boolean);
        return parts.map((part) => (/\s/.test(part) ? { text: part, space: true, wi: -1 } : { text: part, space: false, wi: wi++ }));
      });
      return { lines: perLine, wordCount: wi };
    }

    // 3. Codepoint-safe CJK / Emoji / ASCII word segmentation
    let wi = 0;
    const perLine = lines.map((ln) =>
      segmentLineTokens(ln).map((seg) => (seg.space ? { text: seg.text, space: true, wi: -1 } : { text: seg.text, space: false, wi: wi++ }))
    );
    return { lines: perLine, wordCount: wi };
  }

  /** Check whether a clip currently carries valid speech word alignment matching its text. */
  function resolveClipWords(clip) {
    if (!clip || typeof clip !== "object") return null;
    const p = clip.props || {};
    const text = typeof p.text === "string" ? p.text : (typeof clip.text === "string" ? clip.text : "");
    if (!text.trim()) return null;
    if (typeof p.captionMade === "string" && p.captionMade !== text && !Array.isArray(p.words) && !Array.isArray(clip.words)) {
      return null;
    }
    const start = num(clip.start) ? clip.start : 0;
    const duration = num(clip.duration) && clip.duration > 0 ? clip.duration : Infinity;
    const raw = Array.isArray(p.words) && p.words.length ? p.words
      : Array.isArray(clip.words) && clip.words.length ? clip.words
      : Array.isArray(p.wordTimes) && p.wordTimes.length ? p.wordTimes : null;
    if (!raw) return null;
    return alignWordsToText(text, raw, { start, duration });
  }

  function hasValidClipWords(clip) {
    return resolveClipWords(clip) !== null;
  }

  /** Deterministic codepoint-safe karaoke/highlight state at timeline timestamp `t`.
   *  Every returned substring (`highlighted`, `unhighlighted`, per-line and per-token) is
   *  cut strictly on grapheme/codepoint boundaries, never splitting UTF-16 surrogate pairs. */
  function karaokeProgress(clipOrCue, t) {
    const isClip = !!(clipOrCue && clipOrCue.props && typeof clipOrCue.props === "object");
    const start = +(clipOrCue && clipOrCue.start) || 0;
    const duration = isClip
      ? (+(clipOrCue.duration) || 0)
      : Math.max(0, (+(clipOrCue && clipOrCue.end) || 0) - start);
    const text = isClip ? String(clipOrCue.props.text ?? "") : String((clipOrCue && clipOrCue.text) ?? "");
    const local = (+t || 0) - start;
    const rawLines = text.split("\n");
    const aligned = isClip
      ? resolveClipWords(clipOrCue)
      : cueAlignment(clipOrCue);

    if (!aligned || !aligned.wordTimes.length) {
      const shown = local >= 0 && (duration <= 0 || local <= duration);
      const highlighted = local >= 0 ? (shown || local > duration ? text : "") : "";
      const unhighlighted = highlighted ? "" : text;
      return {
        active: local >= 0 && local < duration,
        sentenceOnly: true,
        activeIndex: -1,
        highlighted,
        unhighlighted,
        lines: rawLines.map((ln) => ({
          text: ln,
          highlighted: highlighted ? ln : "",
          unhighlighted: highlighted ? "" : ln,
          tokens: [{ text: ln, space: false, highlighted: highlighted ? ln : "", unhighlighted: highlighted ? "" : ln, progress: highlighted ? 1 : 0, current: false }],
        })),
      };
    }

    const { wordTimes: wt, words } = aligned;
    const segInfo = lineSegments(rawLines, { words, wordTimes: wt });
    const nWords = wt.length;

    let completedUpTo = -1;
    for (let i = 0; i < nWords; i++) {
      if (local >= wt[i][1]) completedUpTo = i;
    }
    const nextIdx = completedUpTo + 1;
    const inMidWord = nextIdx < nWords && local > wt[nextIdx][0] && local < wt[nextIdx][1];
    const activeIndex = inMidWord ? nextIdx : (nextIdx < nWords && local >= wt[nextIdx][0] ? nextIdx : -1);

    // Flatten segments (including "\n" between lines) so highlighted + unhighlighted === text identically
    let cutReached = completedUpTo < 0 && !inMidWord;
    let allDone = completedUpTo >= nWords - 1;
    let globalHi = "", globalLo = "";
    const outLines = [];

    segInfo.lines.forEach((lineSegs, li) => {
      if (li > 0) {
        if (allDone || !cutReached) globalHi += "\n";
        else globalLo += "\n";
      }
      let lineHi = "", lineLo = "";
      const outTokens = [];
      for (const seg of lineSegs) {
        if (seg.space) {
          if (allDone || !cutReached) {
            lineHi += seg.text;
            globalHi += seg.text;
            outTokens.push({ text: seg.text, space: true, highlighted: seg.text, unhighlighted: "", progress: 1, current: false });
          } else {
            lineLo += seg.text;
            globalLo += seg.text;
            outTokens.push({ text: seg.text, space: true, highlighted: "", unhighlighted: seg.text, progress: 0, current: false });
          }
          continue;
        }
        const wi = seg.wi;
        if (allDone || wi <= completedUpTo) {
          lineHi += seg.text;
          globalHi += seg.text;
          outTokens.push({ text: seg.text, space: false, highlighted: seg.text, unhighlighted: "", progress: 1, current: false });
          if (wi === completedUpTo && !inMidWord) cutReached = true;
        } else if (inMidWord && wi === nextIdx && !cutReached) {
          const [a, b] = wt[wi];
          const u = Math.max(0, Math.min(1, (local - a) / Math.max(1e-6, b - a)));
          const gs = graphemeUnits(seg.text);
          const cut = Math.min(gs.length, Math.max(0, Math.floor(u * gs.length)));
          const hi = gs.slice(0, cut).join("");
          const lo = gs.slice(cut).join("");
          lineHi += hi;
          lineLo += lo;
          globalHi += hi;
          globalLo += lo;
          outTokens.push({ text: seg.text, space: false, highlighted: hi, unhighlighted: lo, progress: u, current: true });
          cutReached = true;
        } else {
          cutReached = true;
          lineLo += seg.text;
          globalLo += seg.text;
          outTokens.push({ text: seg.text, space: false, highlighted: "", unhighlighted: seg.text, progress: 0, current: wi === activeIndex });
        }
      }
      outLines.push({ text: rawLines[li], highlighted: lineHi, unhighlighted: lineLo, tokens: outTokens });
    });

    return {
      active: local >= 0 && local < duration,
      sentenceOnly: false,
      activeIndex,
      highlighted: globalHi,
      unhighlighted: globalLo,
      lines: outLines,
    };
  }

  function clearClipWordFields(clip, preserveExplicitAnim = false) {
    const hadTiming = !!(clip && (clip.words !== undefined || (clip.props && (clip.props.words !== undefined || clip.props.wordTimes !== undefined))));
    if (!clip) return false;
    delete clip.words;
    if (clip.props && typeof clip.props === "object") {
      delete clip.props.words;
      delete clip.props.wordTimes;
      if (hadTiming && !preserveExplicitAnim && SPEECH_ANIMS.has(clip.props.textAnim)) {
        clip.props.textAnim = "none";
      }
    }
    return hadTiming;
  }

  /** Reconcile a clip after an edit (`updateClip`, UI inspector edit, etc.).
   *  Clears stale `words`/`wordTimes` when `text` changed without matching new `words`. */
  function reconcileClipWords(clip, prevText, patchSet) {
    if (!clip || typeof clip !== "object") return clip;
    const p = clip.props && typeof clip.props === "object" ? clip.props : null;
    const nextText = p && typeof p.text === "string" ? p.text : (typeof clip.text === "string" ? clip.text : undefined);
    const setProps = patchSet && patchSet.props && typeof patchSet.props === "object" && !Array.isArray(patchSet.props) ? patchSet.props : null;
    const explicitAnim = !!(setProps && Object.hasOwn(setProps, "textAnim"));
    const hasTopWords = !!(patchSet && Object.hasOwn(patchSet, "words"));
    const hasPropWords = !!(setProps && Object.hasOwn(setProps, "words"));
    const hasPropWordTimes = !!(setProps && Object.hasOwn(setProps, "wordTimes"));
    const hasExplicitTiming = hasTopWords || hasPropWords || hasPropWordTimes;

    if (hasExplicitTiming) {
      const raw = hasPropWords ? setProps.words : hasTopWords ? patchSet.words : setProps.wordTimes;
      if (raw == null || (Array.isArray(raw) && !raw.length)) {
        clearClipWordFields(clip, explicitAnim);
        return clip;
      }
      const aligned = alignWordsToText(nextText ?? "", raw, {
        start: num(clip.start) ? clip.start : 0,
        duration: num(clip.duration) && clip.duration > 0 ? clip.duration : Infinity,
      });
      if (!aligned) {
        clearClipWordFields(clip, explicitAnim);
        return clip;
      }
      clip.props = p || {};
      clip.props.words = aligned.words;
      clip.props.wordTimes = aligned.wordTimes;
      if (clip.props.caption && typeof nextText === "string") clip.props.captionMade = nextText;
      if (hasTopWords && Array.isArray(patchSet.words)) clip.words = aligned.words.map((w) => ({ ...w }));
      else delete clip.words;
      return clip;
    }

    if (prevText !== undefined && nextText !== undefined && nextText !== prevText) {
      clearClipWordFields(clip, explicitAnim);
    }
    return clip;
  }

  /** Pure helper to update a caption clip or cue's text, clearing stale `words`/`wordTimes`
   *  unless valid matching `nextWords` is supplied alongside the new text. */
  function updateCaptionText(target, nextText, nextWords) {
    if (!target || typeof target !== "object") throw new Error("target must be a caption clip or cue object");
    const text = String(nextText == null ? "" : nextText);
    if (target.props && typeof target.props === "object") {
      const prevText = typeof target.props.text === "string" ? target.props.text : "";
      target.props.text = text;
      const patchSet = nextWords === undefined
        ? { props: { text } }
        : { props: { text, words: nextWords } };
      return reconcileClipWords(target, prevText, patchSet);
    }
    const prevText = typeof target.text === "string" ? target.text : "";
    target.text = text;
    if (nextWords === undefined) {
      if (text !== prevText) delete target.words;
      return target;
    }
    const dur = num(target.start) && num(target.end) && target.end > target.start ? target.end - target.start : Infinity;
    const aligned = alignWordsToText(text, nextWords, { start: +target.start || 0, duration: dur });
    if (aligned) {
      const base = +target.start || 0;
      target.words = aligned.words.map((w) => ({ w: w.w, s: r4(base + w.s), e: r4(base + w.e) }));
    } else {
      delete target.words;
    }
    return target;
  }

  /** Sanitize a text clip during `serializeClip` (`projectJSON`) so direct UI/state mutations
   *  never persist stale `words`/`wordTimes` that no longer match `props.text`. */
  function cleanSerializedTextClip(clip) {
    if (!clip || clip.kind !== "text" || !clip.props || typeof clip.props !== "object") {
      return { props: clip ? clip.props : undefined, words: undefined };
    }
    const p = clip.props;
    const hasStored = clip.words !== undefined || p.words !== undefined || p.wordTimes !== undefined;
    if (!hasStored) return { props: p, words: undefined };
    const valid = resolveClipWords(clip);
    if (!valid) {
      const nextProps = { ...p };
      delete nextProps.words;
      delete nextProps.wordTimes;
      if (SPEECH_ANIMS.has(nextProps.textAnim)) nextProps.textAnim = "none";
      return { props: nextProps, words: undefined };
    }
    return {
      props: p,
      words: Array.isArray(clip.words) && clip.words.length ? valid.words.map((w) => ({ ...w })) : undefined,
    };
  }

  /** A caption clip (for addClip) for a cue: the style on this canvas, `y` placed by the style. */
  function clip(cue, { style: st, width, height, track, id, scale } = {}) {
    const k = style(st), S = STYLES[k], m = metrics(k, width || 1920, height || 1080, { scale });
    const aligned = cueAlignment(cue);
    const props = Object.assign({}, S.props, {
      text: cue.text, fontSize: m.fontSize, y: Math.round((height || 1080) * S.y),
      ...(aligned ? { wordTimes: aligned.wordTimes, words: aligned.words } : { textAnim: "none" }), caption: true, captionStyle: k,
      captionMade: cue.text,   // the text it was made with: one that differs was edited (#177: redo only unedited captions)
    });
    return { ...(id ? { id } : {}), kind: "text", mediaId: null, track: track || "V2", start: r4(cue.start), duration: r4(cue.end - cue.start), name: "Caption", props };
  }

  /** Cues of the caption clips in a clip list (props.caption), in time order — the ones that show:
   *  not disabled, and not on a track in `disabledTracks`. */
  function fromClips(clips, disabledTracks = []) {
    const off = new Set(disabledTracks || []);
    return (clips || []).filter((c) => c && c.kind === "text" && c.props && c.props.caption === true && c.disabled !== true && !off.has(c.track))
      .map((c) => ({ start: +c.start || 0, end: (+c.start || 0) + (+c.duration || 0), text: String(c.props.text || "") }))
      .filter((c) => c.text.trim() && c.end > c.start).sort((a, b) => a.start - b.start);
  }

  function stamp(t, sep) {
    const ms = Math.max(0, Math.round(t * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, f = ms % 1000;
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${p(h)}:${p(m)}:${p(s)}${sep}${p(f, 3)}`;
  }
  /** SubRip text. */
  function toSRT(list) {
    return list.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${c.text}\n`).join("\n");
  }
  /** WebVTT text. */
  function toVTT(list) {
    return "WEBVTT\n\n" + list.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${c.text}\n`).join("\n");
  }
  /** "01:02:03,456", "02:03.456" or "3.5" → seconds, or null. */
  function readStamp(s) {
    const m = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*$/.exec(s);
    if (m) return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, "0")) / 1000;
    return null;
  }
  /** An SRT or WebVTT file → cues [{start, end, text}] (formatting tags dropped). Throws when nothing reads. */
  function parse(text) {
    const src = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const out = [];
    for (const block of src.split(/\n{2,}/)) {
      const lines = block.split("\n").filter((l) => l.trim() !== "");
      const at = lines.findIndex((l) => l.includes("-->"));
      if (at < 0) continue;
      const [a, b] = lines[at].split("-->");
      const start = readStamp(a), end = readStamp(String(b).trim().split(/\s+/)[0]);
      if (start == null || end == null || !(end > start)) continue;
      const body = lines.slice(at + 1).map((l) => l.replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "").trim()).filter(Boolean).join("\n");
      if (body) out.push({ start: r4(start), end: r4(end), text: body });
    }
    if (!out.length) throw new Error("no subtitles found — expected an SRT or WebVTT file (00:00:01,000 --> 00:00:03,000 lines)");
    return out.sort((x, y) => x.start - y.start);
  }

  const isCaption = (c) => !!(c && c.kind === "text" && c.props && c.props.caption === true);
  const DEFAULT_TRACKS = ["V3", "V2", "V1", "A1", "A2", "A3", "A4"].map((id) => ({ id, kind: id[0] === "V" ? "video" : "audio" }));
  /** The lane captions from `from` to `to` go on: where captions already are; else the top video
   *  lane when it is free then; else a new one above it ({track, add:true}). */
  function trackFor(doc, from, to) {
    const clips = Array.isArray(doc.clips) ? doc.clips : [];
    const protectedSet = new Set([
      ...(Array.isArray(doc.lockedTracks) ? doc.lockedTracks : []),
      ...(Array.isArray(doc.hiddenTracks) ? doc.hiddenTracks : []),
    ]);
    const caps = clips.filter(isCaption);
    if (caps.length) return { track: caps[0].track, add: false };
    const lanes = (Array.isArray(doc.tracks) && doc.tracks.length ? doc.tracks : DEFAULT_TRACKS).filter((t) => t && t.kind === "video").map((t) => t.id);
    for (const c of clips) if (/^V\d+$/.test(c.track) && !lanes.includes(c.track)) lanes.push(c.track);
    lanes.sort((a, b) => +b.slice(1) - +a.slice(1));
    const top = lanes[0] || "V1";
    const busy = protectedSet.has(top) || clips.some((c) => c.track === top && c.start < to && c.start + c.duration > from);
    const n = +top.slice(1) + 1;
    if (!busy || n > 16) return { track: top, add: false };
    return { track: "V" + n, add: true };
  }

  /** Keep selected sentence intervals, removing their complement on every lane.
   * The plan is read-only; callers apply all ops in one revision/undo transaction. */
  function selectionPlan(doc, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string"))
      throw new Error("Select at least one caption sentence");
    const selected = [...new Set(ids)].map((id) => {
      const c = doc.clips.find((c) => c.id === id);
      if (!c || !isCaption(c) || c.disabled || (doc.disabledTracks || []).includes(c.track))
        throw new Error("Selected caption is missing or disabled: " + id);
      return { from: c.start, to: r4(c.start + c.duration) };
    }).sort((a, b) => a.from - b.from);
    for (const c of doc.clips) if (!num(c.start) || !num(c.duration) || c.start < 0 || c.duration <= 0)
      throw new Error("Invalid clip timing: " + c.id);
    const end = Math.max(0, ...doc.clips.map((c) => r4(c.start + c.duration)));
    const keep = [];
    for (const range of selected) {
      const last = keep[keep.length - 1];
      if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
      else keep.push({ ...range });
    }
    const remove = [];
    let cursor = 0;
    for (const range of keep) {
      if (range.from > cursor) remove.push({ from: cursor, to: range.from });
      cursor = range.to;
    }
    if (cursor < end) remove.push({ from: cursor, to: end });
    if (remove.some((r) => r4(r.to - r.from) <= 0.05))
      throw new Error("A gap is too short for the timeline edit engine (<=0.05s); adjust the sentence boundary first");
    if (remove.length && doc.clips.some((c) => c.locked || (doc.lockedTracks || []).includes(c.track)))
      throw new Error("Unlock clips and tracks before joining sentence ranges");
    // Nested sequences and speed ramps require their own mapping; do not silently approximate.
    if (doc.clips.some((c) => c.kind === "comp" || (c.keyframes?.speed || []).length))
      throw new Error("Sentence selection currently requires clips without compositions or speed ramps");
    const tracks = [...new Set(doc.clips.map((c) => c.track))];
    return { keep, remove, duration: r4(keep.reduce((s, r) => s + r.to - r.from, 0)),
      ops: remove.slice().reverse().map((r) => ({ op: "extract", ...r, tracks })) };
  }

  /** Independent JSON sidecar: current output seconds ↔ original source seconds.
   * This describes the edit, not measured encoder/A-V accuracy. */
  function sourceMap(doc) {
    for (const c of (doc.clips || []).filter(isCaption)) {
      const saved = c.props.captionSource?.output;
      if (saved && (Math.abs(saved.start - c.start) > 1e-6 || Math.abs(saved.end - c.start - c.duration) > 1e-6))
        throw Object.assign(new Error("Caption timing changed after the range plan; source mapping needs rebuilding / 选段后字幕时间已改变，请重新建立源时间映射"), { code: "source-changed" });
    }
    const off = new Set(doc.disabledTracks || []), segments = [];
    for (const c of doc.clips || []) {
      if (c.disabled || off.has(c.track)) continue;
      if (c.kind === "comp") throw new Error("Source mapping for compositions is not supported yet");
      if (c.kind !== "video" && c.kind !== "audio") continue;
      if ((c.keyframes?.speed || []).length) throw new Error("Source mapping for speed ramps is not supported yet");
      const m = (doc.media || []).find((m) => m.id === c.mediaId);
      const speed = Math.max(0.1, Math.min(8, Number(c.props?.speed) || 1)), inn = c.in == null ? 0 : c.in;
      if (!m || !num(inn) || inn < 0 || !num(c.start) || c.start < 0 || !num(c.duration) || c.duration <= 0)
        throw Object.assign(new Error("Invalid source mapping for clip " + c.id), { code: "source-invalid" });
      const end = r4(inn + c.duration * speed);
      if (num(m.duration) && end > m.duration + 0.001)
        throw Object.assign(new Error("Clip exceeds source duration; looping mapping is not supported yet: " + c.id), { code: "source-loop" });
      segments.push({ clipId: c.id, mediaId: c.mediaId, track: c.track,
        source: { start: inn, end }, output: { start: c.start, end: r4(c.start + c.duration) }, speed });
    }
    segments.sort((a, b) => a.output.start - b.output.start || a.track.localeCompare(b.track));
    return { format: "montclip-source-map", version: 1, unit: "seconds", revision: doc.revision,
      sequence: doc.sequence || null, segments, omittedCaptions: doc.captionOmissions || [],
      captions: (doc.clips || []).filter(isCaption).filter((c) => c.props.captionSource).map((c) => ({
        ...c.props.captionSource, clipId: c.id, output: { start: c.start, end: r4(c.start + c.duration) },
        hidden: !!c.disabled || off.has(c.track),
      })) };
  }

  return {
    STYLES,
    DEFAULT_STYLE,
    DEFAULT_TRACKS,
    DEFAULT_MAX_WEIGHTED_WIDTH,
    validateMaxWeightedWidth,
    codePoints,
    sliceByCodePoints,
    graphemeUnits,
    charWeight,
    weightedWidth,
    segmentLineTokens,
    captionTokens,
    lineSegments,
    breakLines,
    style,
    metrics,
    join,
    wrap,
    fit,
    cues,
    alignWordsToText,
    wordTimes,
    resolveClipWords,
    hasValidClipWords,
    karaokeProgress,
    reconcileClipWords,
    updateCaptionText,
    cleanSerializedTextClip,
    clip,
    fromClips,
    toSRT,
    toVTT,
    parse,
    readStamp,
    isCaption,
    trackFor,
    selectionPlan,
    sourceMap,
  };
});
