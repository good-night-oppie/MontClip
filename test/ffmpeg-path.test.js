/* Which FFmpeg MontClip runs (ffmpeg-path.js). JJ P1 (2026-11-04): bundled first, then PATH, then the user's choice —
   the PATH / choice order is pinned in test/ffmpeg-detect.test.js; this file pins the bundled part.
   · no production code spawns a bare "ffmpeg" / "ffprobe" (PATH is looked up to an absolute path, never by spawn)
   · the resolver: packaged dir, dev overrides, vendor folder, plain errors
   · a server started with an empty PATH still previews and exports with the
     bundled build, and says so plainly — without hanging — when it is missing */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { makeDataDir, seedProject, startServer } = require("./helpers");
const FF = require("../server/ffmpeg-path");

const ROOT = path.join(__dirname, "..");
const PLAT = `${process.platform}-${process.arch}`;
const VENDOR = path.join(ROOT, "vendor", "ffmpeg", PLAT);
const exe = (n) => (process.platform === "win32" ? n + ".exe" : n);
const HAS_VENDOR = fs.existsSync(path.join(VENDOR, exe("ffmpeg"))) && fs.existsSync(path.join(VENDOR, exe("ffprobe")));
const vendorSkip = HAS_VENDOR ? false : `bundled FFmpeg not fetched for ${PLAT} (node desktop/fetch-ffmpeg.cjs)`;

test("no production code runs ffmpeg or ffprobe by bare name (that would search PATH)", () => {
  const files = fs.readdirSync(ROOT).filter((f) => f.endsWith(".js")).map((f) => path.join(ROOT, f))
    .concat(fs.readdirSync(path.join(ROOT, "desktop")).filter((f) => /\.c?js$/.test(f) && f !== "fetch-ffmpeg.cjs")
      .map((f) => path.join(ROOT, "desktop", f)));
  const bad = [];
  const call = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|run|runFfmpeg)\s*\(\s*["'`](ffmpeg|ffprobe)\b/g;
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(call)) bad.push(`${path.relative(ROOT, f)}: ${m[0]}`);
    if (/ffmpeg\s*=\s*["']ffmpeg["']/.test(src)) bad.push(`${path.relative(ROOT, f)}: default ffmpeg = "ffmpeg"`);
  }
  assert.deepEqual(bad, []);
});

test("resolver: packaged builds use only the bundled folder and ignore dev overrides", () => {
  const dir = path.resolve("/res/ffmpeg");
  const have = new Set([path.join(dir, exe("ffmpeg"))]);
  const r = FF.resolveTool("ffmpeg", { env: { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: dir, MONTCLIP_FFMPEG: path.resolve("/x/ffmpeg") }, exists: (p) => have.has(p) });
  assert.deepEqual(r, { ok: true, path: path.join(dir, exe("ffmpeg")), source: "packaged" });
  const miss = FF.resolveTool("ffprobe", { env: { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: dir }, exists: (p) => have.has(p) });
  assert.equal(miss.ok, false);
  assert.equal(miss.path, path.join(dir, exe("ffprobe")));
  assert.match(miss.error, /bundled ffprobe is missing.*Reinstall MontClip/);
});

test("resolver: a host that installs FFmpeg itself says what to do instead of reinstalling (MONTCLIP_FFMPEG_REMEDY, #215 E4)", () => {
  // the Cindy plugin downloads FFmpeg on first use: "reinstall MontClip" would send the streamer the wrong way
  const dir = path.resolve("/res/ffmpeg");
  const remedy = "In Cindy, install it from the MontClip editor tab's banner, or ask the chat to run montclip_install_ffmpeg.";
  const env = { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_REMEDY: remedy };
  const missing = FF.resolveTool("ffmpeg", { env: { ...env, MONTCLIP_FFMPEG_DIR: dir }, exists: () => false });
  assert.equal(missing.ok, false);
  assert.ok(missing.error.endsWith(" " + remedy), missing.error);
  assert.doesNotMatch(missing.error, /Reinstall MontClip/);
  const noDir = FF.resolveTool("ffprobe", { env, exists: () => false });
  assert.ok(noDir.error.endsWith(" " + remedy), noDir.error);
  // unset or blank: the Windows app's own advice
  for (const r of ["", "   "]) assert.match(FF.resolveTool("ffmpeg", { env: { ...env, MONTCLIP_FFMPEG_REMEDY: r, MONTCLIP_FFMPEG_DIR: dir }, exists: () => false }).error, /Reinstall MontClip to restore it\.$/);
});

test("resolver: development overrides must be full paths to existing files", () => {
  const p = path.resolve("/tools/ffmpeg.exe");
  // MONTCLIP_FFMPEG also passes the 6.0 gate (P10, 2026-11-05; test/ffmpeg-detect.test.js) — a passing one here
  assert.deepEqual(FF.resolveTool("ffmpeg", { env: { MONTCLIP_FFMPEG: p }, exists: (x) => x === p, usable: () => true }), { ok: true, path: p, source: "env" });
  const bare = FF.resolveTool("ffmpeg", { env: { MONTCLIP_FFMPEG: "ffmpeg" }, exists: () => true });
  assert.equal(bare.ok, false);
  assert.match(bare.error, /must be the full path/);
  const gone = FF.resolveTool("ffprobe", { env: { MONTCLIP_FFPROBE: path.resolve("/nope/ffprobe") }, exists: () => false });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /no file there/);
  const d = path.resolve("/ff");
  assert.equal(FF.resolveTool("ffprobe", { env: { MONTCLIP_FFMPEG_DIR: d }, platform: "linux", exists: (x) => x === path.join(d, "ffprobe") }).source, "env-dir");
});

test("resolver: with nothing set it uses vendor/, and when that is empty it says how to fix it — never PATH", () => {
  const app = path.resolve("/app");
  const v = path.join(app, "vendor", "ffmpeg", "linux-x64", "ffmpeg");
  assert.deepEqual(FF.resolveTool("ffmpeg", { env: { PATH: "/usr/bin" }, appDir: app, platform: "linux", arch: "x64", exists: (x) => x === v }),
    { ok: true, path: v, source: "vendor" });
  const r = FF.resolveTool("ffmpeg", { env: { PATH: "/usr/bin" }, appDir: app, platform: "linux", arch: "x64", exists: () => false });
  assert.equal(r.ok, false);
  assert.ok(path.isAbsolute(r.path), "a missing tool still resolves to an absolute path, so spawn cannot search PATH");
  assert.match(r.error, /fetch-ffmpeg\.cjs.*MONTCLIP_FFMPEG/);
});

/* Environment for a server that cannot see any system ffmpeg. */
function noPathEnv(t, extra) {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "fc-nopath-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  return { PATH: empty, Path: empty, MONTCLIP_FFMPEG: "", MONTCLIP_FFPROBE: "", MONTCLIP_FFMPEG_DIR: "",
    MONTCLIP_FFMPEG_PACKAGED: "", MONTCLIP_NO_FS_WATCH: "1", ...extra };
}
const post = (base, p, body) => fetch(base + p, { method: "POST", body: JSON.stringify(body) });

test("an empty PATH still previews and exports with the bundled FFmpeg (packaged layout)", { skip: vendorSkip }, async (t) => {
  const ffmpeg = path.join(VENDOR, exe("ffmpeg")), ffprobe = path.join(VENDOR, exe("ffprobe"));
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x90:r=10:d=2", "-c:v", "mpeg4", path.join(dir, "media", "clip.mp4")]);
  const { base } = await startServer(t, dir, noPathEnv(t, { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: VENDOR }));

  assert.deepEqual(await (await fetch(base + "/api/export/ffmpeg")).json(), { available: true });

  const still = await fetch(base + "/api/frame?src=/media/clip.mp4&t=1&w=64");
  assert.equal(still.status, 200);
  assert.equal(still.headers.get("content-type"), "image/jpeg");
  const jpg = Buffer.from(await still.arrayBuffer());
  assert.deepEqual([...jpg.subarray(0, 2)], [0xff, 0xd8]);

  const info = await (await fetch(base + "/api/media-info?src=/media/clip.mp4")).json();
  assert.equal(info.info.probe, "ffprobe");
  assert.equal(info.info.width, 160);

  const begin = await post(base, "/api/export/begin", { fps: 10, name: "nopath", hasAudio: false, duration: 0.3,
    delivery: { preset: "archive" }, canvasW: 64, canvasH: 64 });
  const sess = await begin.json();
  assert.equal(begin.status, 200, sess.error);
  // full-chroma outputs (archive is FFV1 4:2:2 10-bit) take raw RGBA canvas frames instead of JPEG
  const body = sess.input === "rgba" ? Buffer.alloc(64 * 64 * 4 * 3, 0x80) : Buffer.concat(Array(3).fill(jpg));
  const up = await fetch(base + "/api/export/frame?id=" + sess.id, { method: "POST", body });
  assert.equal(up.status, 200);
  const end = await (await fetch(base + "/api/export/end?id=" + sess.id, { method: "POST" })).json();
  assert.ok(end.src, end.error);
  const out = path.join(dir, end.src.replace(/^\//, ""));
  const probe = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name,nb_read_frames", "-count_frames", "-of", "json", out], { encoding: "utf8" }));
  assert.equal(probe.streams[0].codec_name, "ffv1");
  assert.equal(+probe.streams[0].nb_read_frames, 3);
});

test("without the bundled FFmpeg the server says so plainly and does not hang", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  fs.mkdirSync(path.join(dir, "media"), { recursive: true });
  fs.writeFileSync(path.join(dir, "media", "clip.mp4"), "not really a video");
  const gone = path.join(dir, "no-ffmpeg-here");
  const { base } = await startServer(t, dir, noPathEnv(t, { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: gone }));

  const ff = await (await fetch(base + "/api/export/ffmpeg")).json();
  assert.equal(ff.available, false);
  assert.match(ff.reason, /bundled ffmpeg is missing.*Reinstall MontClip/);

  const t0 = Date.now();
  const frame = await fetch(base + "/api/frame?src=/media/clip.mp4&t=0");
  assert.ok(frame.status >= 400 && frame.status < 600);
  assert.match((await frame.json()).error, /bundled ffmpeg is missing/);
  const begin = await post(base, "/api/export/begin", { fps: 10, name: "x", hasAudio: false, delivery: { preset: "archive" }, canvasW: 64, canvasH: 64 });
  assert.equal(begin.status, 400);
  assert.match((await begin.json()).error, /bundled ffmpeg is missing/);
  const info = await (await fetch(base + "/api/media-info?src=/media/clip.mp4")).json();
  assert.equal(info.info.probe, "stat");
  assert.ok(Date.now() - t0 < 10000, "the refusals come back promptly");
});

test("resolver (#411): explicit overrides, MONTCLIP_FFMPEG_DIR and packaged mode fail closed without falling back to PATH or chosen", () => {
  {
    const plat = process.platform, pMod = path, root = path.parse(process.cwd()).root;
    const x = (n) => (plat === "win32" ? n + ".exe" : n);
    const app = pMod.join(root, "app"), goodDir = pMod.join(root, "good", "bin"), oldDir = pMod.join(root, "old", "bin");
    const chosenDir = pMod.join(root, "chosen", "bin"), emptyDir = pMod.join(root, "empty"), packDir = pMod.join(root, "res", "ffmpeg");
    const settings = pMod.join(root, "cfg", "external-ffmpeg.json");
    const missingFf = pMod.join(root, "nope", x("ffmpeg")), missingFp = pMod.join(root, "nope", x("ffprobe"));
    const have = new Set([
      pMod.join(goodDir, x("ffmpeg")), pMod.join(goodDir, x("ffprobe")),
      pMod.join(oldDir, x("ffmpeg")), pMod.join(oldDir, x("ffprobe")),
      pMod.join(chosenDir, x("ffmpeg")), pMod.join(chosenDir, x("ffprobe")),
    ]);
    const usable = (f) => f.startsWith(oldDir)
      ? { ok: false, version: "4.4.2", why: "version" }
      : { ok: true, version: "6.1.1", why: null };
    const ask = (name, env, withChoice = true) => FF.resolveTool(name, {
      env, appDir: app, platform: plat, arch: "x64",
      exists: (f) => have.has(f),
      chosenFile: withChoice ? settings : null,
      readChoice: (f) => (f === settings ? { path: pMod.join(chosenDir, x("ffmpeg")) } : null),
      usable,
    });

    for (const [name, key, missing] of [["ffmpeg", "MONTCLIP_FFMPEG", missingFf], ["ffprobe", "MONTCLIP_FFPROBE", missingFp]]) {
      // E2E 1 & 6: missing explicit file + >=6.0 on PATH (+ valid chosen) -> fail closed as env
      const r1 = ask(name, { [key]: missing, PATH: goodDir, Path: goodDir });
      assert.equal(r1.ok, false, `${plat} ${name} E2E-1`);
      assert.equal(r1.source, "env");
      assert.equal(r1.path, missing);
      assert.equal(r1.tooOld, undefined);
      assert.match(r1.error, /points to .* but there is no file there\.$/);

      // E2E 2 & 6: missing explicit file + only 4.4.2 on PATH -> still "no file there", never "too old"
      const r2 = ask(name, { [key]: missing, PATH: oldDir, Path: oldDir }, false);
      assert.equal(r2.ok, false, `${plat} ${name} E2E-2`);
      assert.equal(r2.source, "env");
      assert.equal(r2.tooOld, undefined);
      assert.equal(FF.missingCode(r2), "ffmpegDev");
      assert.match(r2.error, /there is no file there\.$/);
      assert.doesNotMatch(r2.error, /4\.4\.2|too old/i);

      // E2E 3 & 6: relative explicit path -> "must be the full path", no PATH fallback
      for (const pathVal of [goodDir, oldDir]) {
        const r3 = ask(name, { [key]: "rel/" + x(name), PATH: pathVal, Path: pathVal });
        assert.equal(r3.ok, false, `${plat} ${name} E2E-3`);
        assert.equal(r3.source, "env");
        assert.equal(r3.tooOld, undefined);
        assert.match(r3.error, /must be the full path/);
      }

      // E2E 4 & 6: MONTCLIP_FFMPEG_DIR has no tool -> its own env-dir error, no PATH fallback
      for (const pathVal of [goodDir, oldDir]) {
        const r4 = ask(name, { MONTCLIP_FFMPEG_DIR: emptyDir, PATH: pathVal, Path: pathVal });
        assert.equal(r4.ok, false, `${plat} ${name} E2E-4`);
        assert.equal(r4.source, "env-dir");
        assert.equal(r4.tooOld, undefined);
        assert.match(r4.error, /MONTCLIP_FFMPEG_DIR is set to .*, but .* is not in it\.$/);
      }

      // E2E 5 & 6: MONTCLIP_FFMPEG_PACKAGED=1 with missing bundled binary -> packaged reinstall message, no PATH fallback
      for (const pathVal of [goodDir, oldDir]) {
        const r5 = ask(name, { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: packDir, PATH: pathVal, Path: pathVal });
        assert.equal(r5.ok, false, `${plat} ${name} E2E-5`);
        assert.equal(r5.source, "packaged");
        assert.equal(r5.tooOld, undefined);
        assert.equal(FF.missingCode(r5), "ffmpegMissing");
        assert.match(r5.error, new RegExp(`MontClip's bundled ${name} is missing .* Reinstall MontClip to restore it\\.$`));

        const r5NoDir = ask(name, { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: "rel/ffmpeg", PATH: pathVal, Path: pathVal });
        assert.equal(r5NoDir.ok, false);
        assert.equal(r5NoDir.source, "packaged");
        assert.match(r5NoDir.error, /Reinstall MontClip to restore it\.$/);
      }

      // E2E 7: nothing specified (non-packaged, no env) -> PATH -> chosen fallback (with gate) preserved
      const rPath = ask(name, { PATH: goodDir, Path: goodDir });
      assert.deepEqual(rPath, { ok: true, path: pMod.join(goodDir, x(name)), source: "path" });
      const rChosen = ask(name, { PATH: emptyDir, Path: emptyDir });
      assert.deepEqual(rChosen, { ok: true, path: pMod.join(chosenDir, x(name)), source: "chosen" });
    }
    const rOldFf = ask("ffmpeg", { PATH: oldDir, Path: oldDir }, false);
    assert.equal(rOldFf.ok, false);
    assert.equal(rOldFf.tooOld, true);
    assert.equal(rOldFf.code, "FFMPEG_TOO_OLD");
    assert.equal(rOldFf.version, "4.4.2");
    assert.equal(rOldFf.source, "path");
  }
});

test("resolver (#411, POSIX): real >=6.0 and 4.4.2 stand-in executables on PATH never mask explicit or packaged failures", (t) => {
  if (process.platform === "win32") return t.skip("stand-in programs are POSIX shell scripts; Windows runs the real-binary server test below");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-411-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const goodBin = path.join(root, "good-bin"), oldBin = path.join(root, "old-bin"), emptyDir = path.join(root, "empty"), noApp = path.join(root, "app");
  for (const d of [goodBin, oldBin, emptyDir, noApp]) fs.mkdirSync(d, { recursive: true });
  for (const n of ["ffmpeg", "ffprobe"]) {
    fs.writeFileSync(path.join(goodBin, n), "#!/bin/sh\ncase \"$*\" in *-version*) echo \"ffmpeg version 6.1.1 Copyright\"; exit 0;; esac\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(oldBin, n), "#!/bin/sh\ncase \"$*\" in *-version*) echo \"ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright\"; exit 0;; *framelog*|*measure=*) exit 1;; esac\nexit 0\n", { mode: 0o755 });
  }
  assert.equal(FF.passesGate(path.join(goodBin, "ffmpeg")), true);
  assert.equal(FF.passesGate(path.join(oldBin, "ffmpeg")), false);

  for (const [name, key] of [["ffmpeg", "MONTCLIP_FFMPEG"], ["ffprobe", "MONTCLIP_FFPROBE"]]) {
    const missing = path.join(root, "missing-" + name);
    const g1 = FF.resolveTool(name, { env: { [key]: missing, PATH: goodBin }, appDir: noApp, chosenFile: null });
    assert.equal(g1.ok, false); assert.equal(g1.source, "env"); assert.match(g1.error, /there is no file there\.$/);
    const g2 = FF.resolveTool(name, { env: { [key]: missing, PATH: oldBin }, appDir: noApp, chosenFile: null });
    assert.equal(g2.ok, false); assert.equal(g2.source, "env"); assert.equal(g2.tooOld, undefined); assert.match(g2.error, /there is no file there\.$/);
    const g3 = FF.resolveTool(name, { env: { [key]: "rel/" + name, PATH: goodBin }, appDir: noApp, chosenFile: null });
    assert.equal(g3.ok, false); assert.equal(g3.source, "env"); assert.match(g3.error, /must be the full path/);
    const g4 = FF.resolveTool(name, { env: { MONTCLIP_FFMPEG_DIR: emptyDir, PATH: goodBin }, appDir: noApp, chosenFile: null });
    assert.equal(g4.ok, false); assert.equal(g4.source, "env-dir"); assert.match(g4.error, /MONTCLIP_FFMPEG_DIR is set to/);
    const g5 = FF.resolveTool(name, { env: { MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: emptyDir, PATH: goodBin }, appDir: noApp, chosenFile: null });
    assert.equal(g5.ok, false); assert.equal(g5.source, "packaged"); assert.match(g5.error, /Reinstall MontClip to restore it\.$/);
    const g7 = FF.resolveTool(name, { env: { PATH: goodBin }, appDir: noApp, chosenFile: null });
    assert.deepEqual(g7, { ok: true, path: path.join(goodBin, name), source: "path" });
  }
});

test("server (#411): packaged or explicit missing FFmpeg never silently uses a >=6.0 FFmpeg on PATH", { skip: vendorSkip }, async (t) => {
  const pathBin = fs.mkdtempSync(path.join(os.tmpdir(), "mc-411-srvpath-"));
  t.after(() => fs.rmSync(pathBin, { recursive: true, force: true }));
  for (const n of ["ffmpeg", "ffprobe"]) {
    const src = path.join(VENDOR, exe(n)), dst = path.join(pathBin, exe(n));
    try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
    if (process.platform !== "win32") fs.chmodSync(dst, 0o755);
  }
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const gone = path.join(dir, "no-bundled-ffmpeg");

  // Packaged mode with missing bundled directory + working >=6.0 FFmpeg on PATH
  const srvPack = await startServer(t, dir, {
    PATH: pathBin, Path: pathBin, MONTCLIP_FFMPEG: "", MONTCLIP_FFPROBE: "",
    MONTCLIP_FFMPEG_PACKAGED: "1", MONTCLIP_FFMPEG_DIR: gone,
    MONTCLIP_EXTERNAL_FFMPEG_SETTINGS: "", MONTCLIP_EXTERNAL_FFMPEG: "", MONTCLIP_NO_FS_WATCH: "1",
  });
  const stPack = await (await fetch(srvPack.base + "/api/ffmpeg")).json();
  assert.equal(stPack.state, "missing");
  assert.equal(stPack.ffmpeg.ok, false);
  assert.equal(stPack.ffmpeg.source, "packaged");
  assert.equal(stPack.ffprobe.ok, false);
  assert.equal(stPack.ffprobe.source, "packaged");
  const exPack = await (await fetch(srvPack.base + "/api/export/ffmpeg")).json();
  assert.equal(exPack.available, false);
  assert.equal(exPack.code, "ffmpegMissing");
  assert.match(exPack.reason, /bundled ffmpeg is missing.*Reinstall MontClip/);
  const beginPack = await post(srvPack.base, "/api/export/begin", { fps: 10, name: "x", hasAudio: false, delivery: { preset: "archive" }, canvasW: 64, canvasH: 64 });
  assert.equal(beginPack.status, 400);
  const beginPackBody = await beginPack.json();
  assert.equal(beginPackBody.code, "ffmpegMissing");
  assert.match(beginPackBody.error, /Reinstall MontClip/);
  await srvPack.stop();

  // Explicit MONTCLIP_FFMPEG / MONTCLIP_FFPROBE pointing to missing files + working >=6.0 FFmpeg on PATH
  const srvEnv = await startServer(t, makeDataDir(t, seedProject({ revision: 1 })), {
    PATH: pathBin, Path: pathBin,
    MONTCLIP_FFMPEG: path.join(gone, exe("ffmpeg")), MONTCLIP_FFPROBE: path.join(gone, exe("ffprobe")),
    MONTCLIP_FFMPEG_PACKAGED: "", MONTCLIP_FFMPEG_DIR: "",
    MONTCLIP_EXTERNAL_FFMPEG_SETTINGS: "", MONTCLIP_EXTERNAL_FFMPEG: "", MONTCLIP_NO_FS_WATCH: "1",
  });
  const stEnv = await (await fetch(srvEnv.base + "/api/ffmpeg")).json();
  assert.equal(stEnv.state, "missing");
  assert.equal(stEnv.ffmpeg.ok, false);
  assert.equal(stEnv.ffmpeg.source, "env");
  const exEnv = await (await fetch(srvEnv.base + "/api/export/ffmpeg")).json();
  assert.equal(exEnv.available, false);
  assert.equal(exEnv.code, "ffmpegDev");
  assert.match(exEnv.reason, /there is no file there/);
  await srvEnv.stop();
});

// QQ (#28, 5c986adf): every runtime file anywhere in the repository — .js, .cjs and .mjs, not only the root and desktop/ —
// so a new file cannot slip past. Allowed by name, and only these: CI scripts (they make fixtures with the runner's own
// ffmpeg and never ship), tests (test/ and the opt-in sweeps in slow-tests/, which are never shipped either), and the
// demo-media generator (a development script; the demo ships its outputs only).
test("no runtime .js / .cjs / .mjs file anywhere runs ffmpeg or ffprobe by name", () => {
  const { execFileSync } = require("node:child_process");
  const ALLOWED_DIRS = [".github/scripts/", "test/", "slow-tests/"];
  const ALLOWED_FILES = ["docs/demo/make-media.js"];
  for (const f of ALLOWED_FILES) assert.ok(fs.existsSync(path.join(ROOT, f)), "an allowed file that no longer exists: " + f);
  const files = execFileSync("git", ["ls-files", "*.js", "*.cjs", "*.mjs"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n")
    .filter((f) => f && !ALLOWED_DIRS.some((d) => f.startsWith(d)) && !ALLOWED_FILES.includes(f));
  assert.ok(files.length > 100, "the scan sees the repository's files: " + files.length);
  const call = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|run|runFfmpeg)\s*\(\s*["'`](ffmpeg|ffprobe)\b/g;
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const m of src.matchAll(call)) bad.push(`${f}: ${m[0]}`);
    if (/\b(?:ffmpeg|ffprobe)\s*=\s*["'`](?:ffmpeg|ffprobe)["'`]/.test(src)) bad.push(`${f}: a default that names ffmpeg / ffprobe`);
  }
  assert.deepEqual(bad, []);
});
