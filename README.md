# MontClip

**MontClip: a video editor for streamers who cut their own streams.** Bring in your recordings, pick the parts to keep sentence by sentence from the subtitles, and export an MP4 with subtitles. Keeping by sentence and subtitle export are still being verified; what works today is importing and exporting MP4.

There is no installer yet: for now you run it from source. [Get started](#get-started) · [What it can do today](#what-it-can-do-today) · [Planned](#planned) · [简体中文](docs/i18n/README.zh-CN.md)

Based on [ronak-create/FableCut](https://github.com/ronak-create/FableCut) (MIT).

<p align="center">
  <img src="docs/assets/demo/readme-demo-cover.png" width="720" alt="One frame from the MontClip demo: on the left, the original picture of a synthetic live room; on the right, the MontClip export after cropping, zooming in and hiding one area. The footage is synthetic, not a real recording.">
  <br><sub>Demo (22 seconds, synthetic footage, not a real recording). <a href="https://github.com/good-night-oppie/MontClip/releases/tag/readme-demo-2026-11-07">Watch the demo video</a></sub>
</p>

## What it can do today

- **Import local recordings**: add video files from your computer to a project.
- **Export MP4**: export the finished clip as MP4.

Your recordings are processed on your computer by default.

## Going online

MontClip does not send anything out unless you use one of these:

- **Review check (“Check these N seconds”) - desktop app only.** Off by default, and nothing is sent without a saved key. One click sends it: there is no second question and no box first. What goes: the stretch you selected plus a few lead-in seconds before it (3 seconds by default, stopping at the start of the timeline - for example, selecting 10-15 s sends 7-15 s) as picture (the video carries no sound) and a separate WAV for sound, along with the subtitle text overlapping that sent range, the cut points, and the good/bad examples you saved; with “Send only these N seconds” on, the last three are left out, but the picture and sound still include the lead-in seconds. Whatever is visible in the picture - viewer names, chat - goes along as it is. At most 16 MB per check. Where: openrouter.ai, which hands it to Google AI Studio. The request asks that this content not be used for training; we cannot verify that it is not. To stop: turn the setting off, or remove the key. The “see what would be sent” page exists, but it is not a step you must go through.
- **AI assistant - desktop app only.** The switch is on by default, but nothing is sent until you save a key for the service you pick (openrouter.ai, api.meta.ai, api.deepseek.com, api.openai.com). Every send shows a box listing all of it: what you typed, the parts you quoted, and a facts list that holds only numbers. No recordings, audio, screenshots or project files. To stop: turn off “use the AI assistant”, or remove the connection.
- **Transcription model download.** About 232 MB, from hf-mirror.com, then github.com; the punctuation model, 76 MB more, comes from github.com only. Only when you click Download, and the box shows the size and the site first.
- **Browser way only** (running `node server/server.js` and opening it in a browser): Google Fonts, the files AI background removal needs from cdn.jsdelivr.net, and “+ URL” import from an address you type. Each asks first. The desktop app does none of these three, and it refuses “+ URL” import.

If you drive MontClip through its MCP tools (a development feature), the review check uses the same setting and does not wait for a click. An agent connected this way can also import media from a web address: in the browser way it downloads without asking you; inside Cindy (through the MontClip plugin) it asks you first and downloads only after your own click on “下载” (Download); the desktop app refuses it.

Everything else stays on your computer: importing, transcription once the model is downloaded, finding highlights, and export. There is no auto-update, no crash reporting and no telemetry.

## Get started

There is no installer yet. For now MontClip runs from source, the developer way.

You need:

- [Git](https://git-scm.com/downloads) (to download MontClip)
- [Node.js](https://nodejs.org/) 18 or newer
- A Chromium-based browser (Chrome or Edge)
- Recommended: [FFmpeg](https://ffmpeg.org/download.html) 6.0 or newer, for fast export. If it is missing or too old, MontClip tells you.

So far these steps have been walked through on Windows 11; on Linux, only starting MontClip has been tried.

Then, in a terminal:

```bash
git clone https://github.com/good-night-oppie/MontClip.git
cd MontClip
node server/server.js
```

Open <http://localhost:7777> in your browser. Keep the terminal window open while you edit. You start with an empty project. To bring in a video, drag it into the window, or click **+ 导入** (the Import button; most of the interface is in Chinese for now). If you don't see that button, open the **素材** (Media) panel first. If the terminal says `EADDRINUSE`, port 7777 is already in use, often by a MontClip you started earlier. Close that one first; otherwise the page you open is the old one. Your projects and exports are saved inside the MontClip folder (the folder you downloaded); to keep them somewhere else, see [DEVELOPMENT.md](DEVELOPMENT.md).

## Planned

These are still in progress or not yet verified, and are not available now:

- Keep by sentence: still being verified; it counts only once verified.
- Export a matching SRT subtitle file: still being verified.
- Optional AI assistant: still being verified.
- More of the interface in Chinese (some panels and dialogs are still in English)
- An installer (for now MontClip runs the developer way)
- Cutting Chinese by individual words (Chinese transcription currently has sentence-level timing only)
- macOS and Linux versions (not fully verified yet; on Linux, only starting MontClip has been tried)

## About the upstream project

MontClip is a modified version of FableCut and keeps its MIT license. FableCut has many more features that MontClip has not verified one by one, so they are not listed here. See the [upstream FableCut documentation](https://github.com/ronak-create/FableCut).

## License

MIT. See [LICENSE](LICENSE) and the [third-party notices](LICENSES.md).

## For developers

Running from source in detail: [DEVELOPMENT.md](DEVELOPMENT.md). Architecture diagrams, export and agent/API notes: [technical reference](docs/technical-reference.md).

For edits to a populated timeline, pass the revision you read as `baseRevision` to `montclip_patch_project`. Use `dryRun:true` to inspect the affected clips before saving.
