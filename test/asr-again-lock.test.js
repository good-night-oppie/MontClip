"use strict";
/* MontClip#405 / #388: `again: true` forgets what was already read and starts the file over.

   It costs the streamer minutes of decoding, so it may only be asked for by an explicit action: the agent
   tool argument, or the checkbox in the Transcript dialog. The automatic paths — migrating an old transcript,
   batch re-transcribing, the start-up self-heal, and the retry fallback — must never carry it: those run
   without anybody watching, and an `again` there would re-read whole recordings behind the user's back.

   This locks that shape: among the call sites of transcribeSrcs(…), exactly one may mention `again`, and it
   is the bridge that passes the agent's own argument through. The server keeps the strict `=== true` reading,
   so a missing field never becomes a re-read. */
const test = require("node:test");
const a = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

/** The text of each `name(` call: from the name to the matching close paren (parens only — the call sites here
 *  are single statements, and a template literal's braces do not affect the count). */
function calls(src, name) {
  const out = [];
  for (const m of src.matchAll(new RegExp("\\b" + name + "\\(", "g"))) {
    let depth = 0, i = m.index + m[0].length - 1;
    for (; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") { depth--; if (depth === 0) break; }
    }
    out.push({ at: src.slice(0, m.index).split("\n").length, text: src.slice(m.index, i + 1) });
  }
  return out;
}

test("only the agent bridge hands `again` to transcribeSrcs", () => {
  const app = read("app/app.js");
  const withAgain = calls(app, "transcribeSrcs").filter((c) => /\bagain\b/.test(c.text));
  a.equal(withAgain.length, 1, "expected exactly one call site that mentions again, got:\n" +
    withAgain.map((c) => "  line " + c.at + ": " + c.text.split("\n")[0]).join("\n"));
  a.match(withAgain[0].text, /again:\s*!!spec\.again/, "the one site is the bridge for montclip_transcribe's own argument");
});

test("the automatic transcribe paths carry no again at all", () => {
  const app = read("app/app.js");
  // the four paths that run without anybody watching.
  const auto = [
    ["start-up / migration self-heal", /try \{ await transcribeSrcs\(\[m\.src\]\); \}/],
    ["the Transcript dialog's default action", /await transcribeSrcs\(srcs\)/],
    ["the find/cut fallback", /transcribeSrcs\(\[m\.src\], \{ \.\.\.transcribeSettings\(\), via: find \}\)/],
  ];
  for (const [what, re] of auto) a.match(app, re, what + " must still call transcribeSrcs without again");
  // transcribeSettings() is what those defaults spread: it may not carry again either.
  const settings = app.slice(app.indexOf("function transcribeSettings("), app.indexOf("function transcribeSettings(") + 600);
  a.doesNotMatch(settings, /\bagain\b/, "transcribeSettings() must not hand back again");
});

test("the server reads again strictly, and nothing defaults it to true", () => {
  const server = read("server/server.js");
  a.match(server, /again: t\.again === true/, "/api/asr/transcribe takes again only from the request, strictly");
  const mcp = read("server/mcp-server.js");
  a.match(mcp, /again: args\.again === true/, "the agent tool passes the caller's own argument, strictly");
  /* A literal `again: true` is allowed only where it depends on the caller (a conditional): the editor sends
     it as `...(again ? { again: true } : {})`. Anything unconditional would re-read recordings on its own.
     Comments are stripped first — the server documents the flag in prose. */
  for (const file of ["server/server.js", "server/mcp-server.js", "server/asr-local.js", "server/transcripts.js", "app/app.js"]) {
    const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const bare = code.split("\n")
      .map((line, i) => ({ line, at: i + 1 }))
      .filter(({ line }) => /again:\s*true\b/.test(line) && !/[?(]\s*again\b|again\s*\?/.test(line));
    a.deepEqual(bare, [], file + " must not hard-code again: true:\n" + bare.map((b) => "  line " + b.at).join("\n"));
  }
});

test("the only other place that can ask for it is the dialog's checkbox", () => {
  const app = read("app/app.js");
  // the checkbox is read into the settings the dialog uses; it is an explicit gesture, so it may carry again.
  a.match(app, /transcribeSettings\(\)/, "the dialog builds its settings from transcribeSettings()");
  const dialog = app.slice(app.indexOf("async function transcribeSrcs("), app.indexOf("async function transcribeSrcs(") + 1200);
  a.match(dialog, /again/, "transcribeSrcs itself is where again is read");
});
