"use strict";
/* MontClip#436: one place where a test asks "does this machine have ffmpeg?".

   The five call sites used to be

     try { HAS_FFMPEG = spawnSync(require("../server/ffmpeg-path").path("ffmpeg"), ["-version"], …).status === 0; }
     catch {}

   That catch answers two different questions with the same word: "this machine has no ffmpeg program"
   (a real skip) and "server/ffmpeg-path could not be loaded" (a broken test that must fail). #436 was the
   same mistake one module over: a wrong require path read as "no browser" and 420 lines of contrast tests
   were skipped for months.

   So: loading the module is never wrapped (a load error reaches the runner), and only a missing or failing
   *program* counts as "no ffmpeg here". */
const { spawnSync } = require("node:child_process");

/** The ffmpeg binary server/ffmpeg-path names; a load error is the test file's problem, not a skip. */
function bin(program = "ffmpeg") {
  const mod = require("../server/ffmpeg-path");
  if (typeof mod.path !== "function") throw new Error("server/ffmpeg-path has no path()");
  return mod.path(program);
}

/** True when this machine can run ffmpeg; false only when the program itself is missing or fails.
 *  Any other outcome (a module that cannot be loaded) throws, so a broken test fails loudly. */
function has(program = "ffmpeg") {
  const exe = bin(program);
  const r = spawnSync(exe, ["-version"], { stdio: "ignore" });
  if (r.error) {
    if (r.error.code === "ENOENT") return false;   // no ffmpeg on this machine: a real skip
    throw r.error;                                  // anything else is not a reason to skip
  }
  return r.status === 0;
}

/** The encoder names in `ffmpeg -encoders` output (V……/A……/S…… lines). Pure: the text in, the names out. */
function parseEncoders(text) {
  // " V....D libx264  …": one capability letter, five capability chars, then the name
  return new Set([...String(text || "").matchAll(/^\s*[VAS][.A-Z]{5}\s+(\S+)/gm)].map((m) => m[1]));
}

/** What this ffmpeg can encode, asked directly. A test that needs libx265 asks this instead of running ffmpeg and
 *  reading why it failed: error text is a moving target ("Unknown encoder", "Unrecognized option 'x265-params'"),
 *  and a list is not. A load/run failure here throws — it is never a reason to skip. */
function encoders() {
  const { execFileSync } = require("node:child_process");
  const out = execFileSync(bin("ffmpeg"), ["-hide_banner", "-encoders"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return parseEncoders(out);
}

module.exports = { bin, has, parseEncoders, encoders };