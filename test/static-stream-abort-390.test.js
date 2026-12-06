"use strict";
/* MontClip#390: aborting a static or media HTTP request while fs.stat (or async preparation) is still in flight
   must never crash server/server.js with ERR_STREAM_UNABLE_TO_PIPE (Node 24 / Electron 45 synchronous throw in
   stream.pipeline when res is already closed/destroyed) or leak an open ReadStream file handle. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ROOT, makeDataDir, seedProject, startServer, tmpDir, freePort, endTree, rawGet } = require("./helpers");

function makePcmWav(seconds = 2, sampleRate = 48000) {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

async function unlinkReleased(filePath, deadlineMs = 2000) {
  const deadline = Date.now() + deadlineMs;
  while (true) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      if ((err.code === "EBUSY" || err.code === "EPERM") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      throw err;
    }
  }
}

test("aborting Range or full static/media requests before fs.stat completes keeps server.js alive without opening dead streams", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const mediaDir = path.join(dir, "media");
  const exportsDir = path.join(dir, "exports");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });

  const slowRange = path.join(mediaDir, "slow-range.mp4");
  const slowFull = path.join(exportsDir, "slow-full.mp4");
  const keepFile = path.join(mediaDir, "keep.mp4");
  fs.writeFileSync(slowRange, Buffer.alloc(4096, 0x61));
  fs.writeFileSync(slowFull, Buffer.alloc(4096, 0x62));
  fs.writeFileSync(keepFile, Buffer.from("0123456789abcdef", "ascii"));

  const scratch = tmpDir(t, "mc390-hook-");
  const eventsLog = path.join(scratch, "events.log");
  const openedLog = path.join(scratch, "opened.log");
  const hookFile = path.join(scratch, "hook.cjs");
  /* Coordinate fs.stat deterministically via eventsLog + tracked ServerResponse (no competing sleep timers),
     log any ReadStream opened for slow-* files, and enforce Node 24's synchronous ERR_STREAM_UNABLE_TO_PIPE check
     on older CI Node versions (18/20/22) as well. */
  fs.writeFileSync(hookFile, `"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const stream = require("node:stream");

const inFlightRes = new Map();
const origEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function patchedEmit(ev, req, res, ...rest) {
  if (ev === "request" && req && req.url && res) {
    try {
      const base = path.basename(new URL(req.url, "http://localhost").pathname);
      if (/^slow-(range|full|missing)\\.mp4$/.test(base)) inFlightRes.set(base, res);
    } catch {}
  }
  return origEmit.call(this, ev, req, res, ...rest);
};

const origStat = fs.stat;
fs.stat = function patchedStat(p, ...rest) {
  const cb = rest[rest.length - 1];
  const base = typeof p === "string" ? path.basename(p) : "";
  if (/^slow-(range|full|missing)\\.mp4$/.test(base) && typeof cb === "function") {
    fs.appendFileSync(${JSON.stringify(eventsLog)}, "entered:" + base + "\\n");
    return origStat.call(this, p, ...rest.slice(0, -1), (...args) => {
      const deadline = Date.now() + 5000;
      const poll = () => {
        const res = inFlightRes.get(base);
        const gone = res && (res.closed || res.destroyed || (res.socket && res.socket.destroyed));
        if (gone || Date.now() >= deadline) {
          inFlightRes.delete(base);
          try {
            cb(...args);
          } finally {
            fs.appendFileSync(${JSON.stringify(eventsLog)}, "done:" + base + "\\n");
          }
          return;
        }
        setTimeout(poll, 10);
      };
      poll();
    });
  }
  return origStat.call(this, p, ...rest);
};

const origCreateReadStream = fs.createReadStream;
fs.createReadStream = function patchedCreateReadStream(p, ...rest) {
  const base = typeof p === "string" ? path.basename(p) : "";
  if (/^slow-(range|full)\\.mp4$/.test(base)) {
    fs.appendFileSync(${JSON.stringify(openedLog)}, base + "\\n");
  }
  return origCreateReadStream.call(this, p, ...rest);
};

const origPipeline = stream.pipeline;
stream.pipeline = function patchedPipeline(...args) {
  if (args.length >= 2) {
    const dst = args[1];
    if (dst && typeof dst === "object" && (dst.closed || dst.destroyed)) {
      const err = new Error("Cannot pipe to a closed or destroyed stream");
      err.code = "ERR_STREAM_UNABLE_TO_PIPE";
      throw err;
    }
  }
  return origPipeline.apply(this, args);
};
`);

  const port = await freePort();
  const child = spawn(process.execPath, ["--require", hookFile, path.join(ROOT, "server/server.js")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MONTCLIP_DATA_DIR: dir, MONTCLIP_NO_FS_WATCH: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stdout = "", stderr = "", exited = null;
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  child.on("close", (code, signal) => { exited = code ?? signal ?? "closed"; });
  t.after(() => { if (exited === null) endTree(child); });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && exited === null) {
    if (stdout.includes(`MontClip running →  http://localhost:${port}\n`)) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(exited, null, `server failed to start:\n${stderr}`);

  const readEvents = () => (fs.existsSync(eventsLog) ? fs.readFileSync(eventsLog, "utf8").split("\n").filter(Boolean) : []);
  const waitForEvent = async (token) => {
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline && exited === null) {
      if (readEvents().includes(token)) return;
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  const abortInFlight = async (reqPath, baseName, headers = {}) => {
    const sock = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => resolve(s));
      s.on("error", reject);
    });
    sock.on("error", () => {});
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    sock.write(`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extra}\r\n`);
    await waitForEvent(`entered:${baseName}`);
    sock.destroy();
    await waitForEvent(`done:${baseName}`);
  };

  await abortInFlight("/media/slow-range.mp4", "slow-range.mp4", { Range: "bytes=0-63" });
  assert.equal(exited, null, `server exited on aborted Range request (${exited}):\n${stderr}`);
  await abortInFlight("/exports/slow-full.mp4", "slow-full.mp4");
  assert.equal(exited, null, `server exited on aborted non-Range request (${exited}):\n${stderr}`);
  await abortInFlight("/media/slow-missing.mp4", "slow-missing.mp4", { Range: "bytes=0-15" });
  assert.equal(exited, null, `server exited on aborted 404 request (${exited}):\n${stderr}`);

  assert.doesNotMatch(stderr, /ERR_STREAM_UNABLE_TO_PIPE|uncaughtException/i);
  const opened = fs.existsSync(openedLog) ? fs.readFileSync(openedLog, "utf8").trim() : "";
  assert.equal(opened, "", "no ReadStream should be opened once the response is already closed");

  await unlinkReleased(slowRange);
  await unlinkReleased(slowFull);

  const rangeRes = await rawGet(port, "/media/keep.mp4", { Host: `127.0.0.1:${port}`, Range: "bytes=4-11" });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.body, "456789ab");

  const suffixRes = await rawGet(port, "/media/keep.mp4", { Host: `127.0.0.1:${port}`, Range: "bytes=-4" });
  assert.equal(suffixRes.status, 206);
  assert.equal(suffixRes.headers["content-range"], "bytes 12-15/16");
  assert.equal(suffixRes.body, "cdef");

  for (const badRange of ["bytes=16-", "bytes=600-", "bytes=600-550", "bytes=-", "bytes=-0", "bytes=-4-8"]) {
    const bad = await rawGet(port, "/media/keep.mp4", { Host: `127.0.0.1:${port}`, Range: badRange });
    assert.equal(bad.status, 416, `${badRange} should return 416, got ${bad.status}`);
    assert.equal(bad.headers["content-range"], "bytes */16");
  }

  const headRes = await fetch(`http://127.0.0.1:${port}/media/keep.mp4`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), "16");
  assert.equal(await headRes.text(), "");

  const projRes = await fetch(`http://127.0.0.1:${port}/api/project`);
  assert.equal(projRes.status, 200);
});

test("mid-stream aborts, concurrent Range bursts, and empty or inverted Ranges neither crash server.js nor hold file handles", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const mediaDir = path.join(dir, "media");
  const exportsDir = path.join(dir, "exports");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });

  const big = path.join(mediaDir, "big.mp4");
  const empty = path.join(exportsDir, "empty.mp4");
  fs.writeFileSync(big, Buffer.alloc(2 * 1024 * 1024, 0x58));
  fs.writeFileSync(empty, Buffer.alloc(0));

  const awTmp = tmpDir(t, "mc390-awtmp-");
  const { base, port, child } = await startServer(t, dir, {
    MONTCLIP_NO_FS_WATCH: "1",
    TMPDIR: awTmp,
    TMP: awTmp,
    TEMP: awTmp,
  });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });

  // Empty file Range and inverted Range return 416 instead of throwing synchronous ERR_OUT_OF_RANGE
  const rEmpty = await rawGet(port, "/exports/empty.mp4", { Host: `127.0.0.1:${port}`, Range: "bytes=0-" });
  assert.equal(rEmpty.status, 416);
  const rInverted = await rawGet(port, "/media/big.mp4", { Host: `127.0.0.1:${port}`, Range: "bytes=100-20" });
  assert.equal(rInverted.status, 416);

  // Concurrent immediate disconnects + mid-stream disconnects after first chunk
  await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((resolve) => {
    const headers = i % 2 === 0 ? { Range: "bytes=0-1048575" } : {};
    const req = http.get({ host: "127.0.0.1", port, path: "/media/big.mp4", headers }, (res) => {
      res.once("data", () => { req.destroy(); resolve(); });
      res.once("end", resolve);
      res.once("close", resolve);
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
    if (i % 3 === 0) setImmediate(() => { req.destroy(); resolve(); });
  })));

  // Project thumbnail mid-stream abort against the seeded active project
  const listRes = await fetch(`${base}/api/projects`);
  assert.equal(listRes.status, 200);
  const { active: projectId } = await listRes.json();
  assert.ok(projectId, "active project id exists");
  const jpegBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128 * 1024, 0xaa), Buffer.from([0xff, 0xd9])]);
  const putThumb = await fetch(`${base}/api/projects/thumb?id=${encodeURIComponent(projectId)}`, {
    method: "PUT",
    headers: { "Content-Type": "image/jpeg" },
    body: jpegBuf,
  });
  assert.equal(putThumb.status, 200);
  const thumbStatus = await new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: `/api/projects/thumb?id=${encodeURIComponent(projectId)}` }, (res) => {
      const code = res.statusCode;
      res.once("data", () => { req.destroy(); resolve(code); });
      res.once("end", () => resolve(code));
      res.once("close", () => resolve(code));
      res.on("error", () => resolve(code));
    });
    req.on("error", reject);
  });
  assert.equal(thumbStatus, 200);

  // Audio-window mid-stream abort when bundled FFmpeg is installed (synthetic PCM WAV, zero lavfi dependency)
  const FF = require("../server/ffmpeg-path");
  if (FF.available("ffmpeg")) {
    const wavMedia = path.join(mediaDir, "tone.wav");
    fs.writeFileSync(wavMedia, makePcmWav(2, 48000));
    const awStatus = await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/audio-window?src=/media/tone.wav&from=0&to=2" }, (res) => {
        const code = res.statusCode;
        res.once("data", () => { req.destroy(); resolve(code); });
        res.once("end", () => resolve(code));
        res.once("close", () => resolve(code));
        res.on("error", () => resolve(code));
      });
      req.on("error", reject);
    });
    assert.equal(awStatus, 200);

    const awDeadline = Date.now() + 2000;
    while (Date.now() < awDeadline) {
      if (fs.readdirSync(awTmp).filter((n) => n.startsWith("montclip-aw-")).length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(
      fs.readdirSync(awTmp).filter((n) => n.startsWith("montclip-aw-")),
      [],
      "audio-window temp folder must be cleaned after mid-stream client abort"
    );

    const flvSrc = path.join(ROOT, "test/fixtures/flv-truth-v2/C0-clean.flv");
    const flvDest = path.join(mediaDir, "clip.flv");
    fs.copyFileSync(flvSrc, flvDest);
    const frameStatus = await new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/frame?src=/media/clip.flv&t=0.1" }, (res) => {
        const code = res.statusCode;
        res.once("data", () => { req.destroy(); resolve(code); });
        res.once("end", () => resolve(code));
        res.once("close", () => resolve(code));
        res.on("error", () => resolve(code));
      });
      req.on("error", reject);
    });
    assert.equal(frameStatus, 200);
  }

  assert.equal(child.exitCode, null, `server exited unexpectedly:\n${stderr}`);
  assert.doesNotMatch(stderr, /ERR_STREAM_UNABLE_TO_PIPE|ERR_OUT_OF_RANGE|uncaughtException/i);

  await unlinkReleased(big);
  await unlinkReleased(empty);

  const ok = await fetch(`${base}/api/project`);
  assert.equal(ok.status, 200);
});

test("even if stream.pipeline throws ERR_STREAM_UNABLE_TO_PIPE synchronously after ReadStream creation, pipeFileStream destroys the file handle without crashing", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const mediaDir = path.join(dir, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const target = path.join(mediaDir, "sync-throw.mp4");
  fs.writeFileSync(target, Buffer.alloc(8192, 0x7a));

  const scratch = tmpDir(t, "mc390-syncthrow-");
  const closedLog = path.join(scratch, "closed.log");
  const hookFile = path.join(scratch, "sync-throw-hook.cjs");
  /* Simulate a micro-race where res was still open at the outer check, ReadStream was constructed, and
     stream.pipeline synchronously throws ERR_STREAM_UNABLE_TO_PIPE before attaching its own destroyer. */
  fs.writeFileSync(hookFile, `"use strict";
const fs = require("node:fs");
const stream = require("node:stream");
const origCreate = fs.createReadStream;
fs.createReadStream = function(p, ...rest) {
  const rs = origCreate.call(this, p, ...rest);
  if (typeof p === "string" && p.endsWith("sync-throw.mp4")) {
    rs._mc390ForceThrow = true;
    rs.on("close", () => { fs.appendFileSync(${JSON.stringify(closedLog)}, "closed\\n"); });
  }
  return rs;
};
const origPipeline = stream.pipeline;
stream.pipeline = function(...args) {
  if (args[0] && args[0]._mc390ForceThrow) {
    const err = new Error("Cannot pipe to a closed or destroyed stream");
    err.code = "ERR_STREAM_UNABLE_TO_PIPE";
    throw err;
  }
  return origPipeline.apply(this, args);
};
`);

  const port = await freePort();
  const child = spawn(process.execPath, ["--require", hookFile, path.join(ROOT, "server/server.js")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", MONTCLIP_DATA_DIR: dir, MONTCLIP_NO_FS_WATCH: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stdout = "", stderr = "", exited = null;
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  child.on("close", (code, signal) => { exited = code ?? signal ?? "closed"; });
  t.after(() => { if (exited === null) endTree(child); });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && exited === null) {
    if (stdout.includes(`MontClip running →  http://localhost:${port}\n`)) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(exited, null, `server failed to start:\n${stderr}`);

  for (const headers of [{ Range: "bytes=0-31" }, {}]) {
    await new Promise((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/media/sync-throw.mp4", headers }, (res) => {
        res.resume();
        res.on("end", resolve);
        res.on("close", resolve);
      });
      req.on("error", () => resolve());
    });
  }

  const closeDeadline = Date.now() + 2000;
  while (Date.now() < closeDeadline) {
    const lines = fs.existsSync(closedLog) ? fs.readFileSync(closedLog, "utf8").trim().split("\n").filter(Boolean) : [];
    if (lines.length >= 2) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const closedLines = fs.existsSync(closedLog) ? fs.readFileSync(closedLog, "utf8").trim().split("\n").filter(Boolean) : [];
  assert.equal(closedLines.length, 2, "both ReadStreams must be destroyed and emit close despite synchronous pipeline throw");
  assert.equal(exited, null, `server exited unexpectedly:\n${stderr}`);
  await unlinkReleased(target);

  const ok = await fetch(`http://127.0.0.1:${port}/api/project`);
  assert.equal(ok.status, 200);
});

test("HEAD ignores valid and invalid Range headers and sends no file body", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const mediaDir = path.join(dir, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, "head-probe.mp4"), "0123456789abcdef");

  const hookFile = path.join(tmpDir(t, "mc390-head-"), "hook.cjs");
  fs.writeFileSync(hookFile, `
    const fs = require("node:fs");
    const createReadStream = fs.createReadStream;
    fs.createReadStream = function (file, ...args) {
      if (String(file).endsWith("head-probe.mp4")) throw new Error("HEAD opened a file stream");
      return createReadStream.call(this, file, ...args);
    };
  `);
  // In quoted NODE_OPTIONS, Node treats backslashes as escapes.
  const hookPath = hookFile.split(path.sep).join("/");
  const { port } = await startServer(t, dir, { NODE_OPTIONS: `--require "${hookPath}"` });

  const head = (range) => new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const header = range ? `Range: ${range}\r\n` : "";
      socket.write(`HEAD /media/head-probe.mp4 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n${header}\r\n`);
    });
    socket.setEncoding("utf8");
    let response = "";
    socket.on("data", (chunk) => { response += chunk; });
    socket.on("error", reject);
    socket.on("end", () => resolve(response));
  });
  const [status, ...fields] = (await head()).split("\r\n");
  assert.match(status, /^HTTP\/1\.1 200 /);
  assert.ok(fields.includes("Content-Length: 16"));
  assert.ok(fields.includes("Content-Type: video/mp4"));
  assert.ok(fields.includes("Accept-Ranges: bytes"));
  assert.ok(fields.includes("Cache-Control: no-cache"));

  for (const range of ["bytes=1-3", "bytes=16-", "bytes=oops"]) {
    await t.test(range, async () => {
      const response = await head(range);
      const [headers, body] = response.split("\r\n\r\n", 2);
      assert.match(headers, /^HTTP\/1\.1 200 /);
      assert.deepEqual(headers.split("\r\n").slice(1).filter((line) => !line.startsWith("Date:")),
        fields.filter((line) => line && !line.startsWith("Date:")));
      assert.equal(body, "");
    });
  }
});

test("GET compares long decimal ranges by value before clipping to the file", async (t) => {
  const dir = makeDataDir(t, seedProject({ revision: 1 }));
  const mediaDir = path.join(dir, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const sample = "0123456789abcdef";
  fs.writeFileSync(path.join(mediaDir, "range-probe.mp4"), sample);
  const { port } = await startServer(t, dir);
  const zeros = "0".repeat(64);
  const huge = "9".repeat(400);
  for (const [range, start, end] of [
    [`bytes=${zeros}-${zeros}3`, 0, 3],
    [`bytes=4-${huge}`, 4, 15],
    [`bytes=-${huge}`, 0, 15],
    [`bytes=-${zeros}4`, 12, 15],
    [`bytes=${huge}-`, -1, -1],
    [`bytes=${zeros}16-`, -1, -1],
    [`bytes=${zeros}4-${zeros}3`, -1, -1],
    [`bytes=-${zeros}`, -1, -1],
  ]) {
    await t.test(range.length > 150 ? range.slice(0, 18) + "…" : range, async () => {
      const result = await rawGet(port, "/media/range-probe.mp4", { Range: range });
      if (start < 0) {
        assert.equal(result.status, 416);
        assert.equal(result.headers["content-range"], "bytes */16");
      } else {
        assert.equal(result.status, 206);
        assert.equal(result.headers["content-range"], `bytes ${start}-${end}/16`);
        assert.equal(result.body, sample.slice(start, end + 1));
      }
    });
  }
});
