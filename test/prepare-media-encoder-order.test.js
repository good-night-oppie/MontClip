"use strict";
/* MontClip#436 (Deja): the hardware-vs-software encoder choice, tested without hardware.

   `usableH264()` walks H264_ORDER (h264_nvenc → h264_qsv → h264_amf → h264_videotoolbox → h264_mf) over what the
   build lists and what actually encodes, so the interesting behaviour is the two branches: a machine WITH the GPU
   uses it, and a machine that lists it but cannot use it falls through. Both are checked here by injecting the list
   and the probe — no ffmpeg, no GPU, nothing to skip. */
const test = require("node:test"), a = require("node:assert/strict");
const { usableH264 } = require("../server/prepare-media");

const run = ({ listed, works }) => usableH264({ list: async () => new Set(listed), tryEncoder: async (e) => works.includes(e) });

test("a machine with the graphics card uses it first", async () => {
  a.deepEqual(await run({ listed: ["h264_nvenc", "h264_qsv", "h264_mf"], works: ["h264_nvenc", "h264_qsv", "h264_mf"] }),
    ["h264_nvenc", "h264_qsv", "h264_mf"], "H264_ORDER decides, not the list order");
});

test("listed but unusable falls through to the next one, down to Media Foundation", async () => {
  a.deepEqual(await run({ listed: ["h264_nvenc", "h264_qsv", "h264_mf"], works: ["h264_mf"] }), ["h264_mf"],
    "a listed encoder the machine cannot run is not chosen");
});

test("no usable hardware encoder leaves the list empty (caller then falls back to libx264 itself)", async () => {
  a.deepEqual(await run({ listed: ["h264_nvenc", "h264_qsv"], works: [] }), [],
    "empty means: nothing hardware here; libx264 is chosen elsewhere");
});

test("an encoder the build does not list is never probed", async () => {
  const probed = [];
  const out = await usableH264({ list: async () => new Set(["h264_mf"]), tryEncoder: async (e) => { probed.push(e); return true; } });
  a.deepEqual(out, ["h264_mf"]);
  a.deepEqual(probed, ["h264_mf"], "h264_nvenc / _qsv / _amf are not even tried when unlisted");
});

test("only the encoders this file names are considered", async () => {
  a.deepEqual(await run({ listed: ["libx264", "h264_nvenc", "hevc_nvenc"], works: ["libx264", "h264_nvenc", "hevc_nvenc"] }),
    ["h264_nvenc"], "software x264 and HEVC encoders are not what usableH264 answers");
});
