# MontClip — browser video editor, drivable by Claude Code

A production-style non-linear video editor (Premiere-style) that runs in the
browser. An AI agent edits videos by **editing `project.json`** (or calling the
REST API / MCP tools) — the open browser UI live-reloads within ~150 ms via SSE.
No build step, no npm dependencies.

**This file is the master manual.** Any model pointed at this document (or at
the `montclip_docs` MCP tool, which returns it) has everything needed to fully
drive the editor.

## MCP connection (preferred — works from any session, any directory)

Register the MCP server once at user scope as `fablecut`, from a clone:
`claude mcp add -s user fablecut -- node "<path-to>/MontClip/mcp-server.js"`.
(MontClip is not published to npm; see `docs/decisions/2026-11-02-brand-montclip.md`.)
Every Claude Code session then has these tools:

- `montclip_status` — auto-starts the editor server, returns URL + project summary. Call first.
- `montclip_docs` — returns this document (`section: "…"` returns only matching `## ` sections).
- `montclip_get_project` / `montclip_set_project` — read / replace the timeline JSON.
  `montclip_get_project {compact:true}` returns a one-line-per-clip summary instead.
- `montclip_patch_project` — apply targeted ops (add/update/remove clip/media,
  set project fields, add and open sequences) without round-tripping the document. **Prefer this for edits.**
- `montclip_import_media` — copy a local file (or download an `https://` URL)
  into `./media/` and register it. The stored `src` is always `/media/…`.
  `link:true` hard-links a local file on the same drive instead of copying it
  (a several-GB recording imports at once; another drive falls back to a copy).
  An `https://` URL is refused in the desktop app (`NETWORK_DISABLED`, as `/api/import-url`), and embedded in
  Cindy it is asked about first on the streamer's editor window (see `/api/import-url`).
- `montclip_analyze_reference` — turn a reference video into an edit blueprint
  (shots, beats, BPM, energy, drop) + extract its music. See "Remake a reference video".
- `montclip_frame` — **look at** a moment and get back an actual image.
  `{path, t}` returns one frame of a source clip; `{path, frames}` returns a
  contact sheet across it; with no `path`, `{time}` renders the composed
  timeline. See "Look at the footage" below.
- `montclip_encode_profiles` — list the **delivery presets** (YouTube, Shorts, Reels, TikTok,
  X, LinkedIn, Master, Broadcast, Web, Archive, saved ones) and the raw ffmpeg **encoding
  profiles** from `encoding-profiles.json`. `{preset:"youtube"}` returns one preset's spec.
  See "Export" below.
- `montclip_normalize_audio` — measure clips (BS.1770 LUFS or sample peak, via ffmpeg) and
  set their clip gain to a loudness target. See "Audio mix" below.
- `montclip_auto_duck` — find where the voice tracks speak and write `duck` keyframes that
  dip the music under it. See "Audio mix" below.
- `montclip_frame` — **see** a moment. `{path, t}` → one JPEG frame of a source
  clip; `{path, frames:12}` → a contact sheet across it; `{time}` → the composed
  timeline, graded, as export renders it. Returns a real image, not numbers.
  See "Look at the footage" below.
- `montclip_denoise` — reduce background noise on audio clips (renders a cleaned copy of the
  file and switches the clip's stems to it). See "Audio mix" below.
- `montclip_silence` — find the pauses in speech and, with `cut:true`, cut them out
  (extract on the targeted tracks, stems in step). See "Audio mix" below.
- `montclip_beats` — find a music clip's tempo, beat and drop; mark the beats, snap the
  cuts to them, or re-cut a track's clips on the beat. See "Audio mix" below.
- `montclip_reframe` — reframe for another shape (9:16, 1:1, 4:5): a copy of the sequence
  on that canvas whose shots follow the subject. See "Sequences" below.
- `montclip_highlights` — the best moments of long footage cut into a short edit, in a new
  sequence. See "Sequences" below.
- `montclip_highlight_candidates` — ranked highlight candidate ranges on the open (or named)
  sequence or one recording without an editor window, sharing `highlight-candidates.js` with the
  Transcript tab's Highlight candidates dialog (read-only; leaves `montclip_highlights` untouched).
  See "Captions" below.
- `montclip_audio_track` — a recording with several audio tracks (OBS: microphone, game,
  music…): list them, cut a few seconds of each to listen to, pick the streamer's voice.
  See "Media management" below.
- `montclip_songs` — where each song in a long recording starts and ends, from the sound
  alone, with the guessed spots marked; kept in the project. See "Songs in a recording" below.
- `montclip_transcribe` — turn speech into words with times (on this computer: sherpa-onnx Paraformer zh),
  read them on the timeline, find a phrase and cut it out. See "Transcripts and
  text-based editing" below.
- `montclip_lyrics` — line up lyrics the user pasted with the singing (on this computer, nothing
  sent): a proposal only, each line `{text, start, end, matched, confidence}` with `n` and `k`.
  `montclip_lyrics_apply {proposalId}` then asks the user on the editor's card and, if they agree,
  puts the lines on a new caption track (unmatched lines grey), one undo step. It never names a song.
- `montclip_captions` — caption clips from the transcript, timed word by word (subtitle,
  karaoke, highlight, word pop); export or import SRT / WebVTT. See "Captions" below.
- `montclip_export` — render the timeline to a file in `exports/` with the editor's own
  Fast export (open tab, or headless Chrome / Edge). See "Export" below.
- `montclip_export_interchange` — export the timeline as public standard NLE interchange
  files under `exports/` (`.otio`, `.fcpxml` 1.10, CMX 3600 `.edl`, or cut-aligned `.srt` +
  `.time-map.json`), with exact `120,000 ticks/s` integer/rational time conversion, full
  escaping, relative media paths and `fs.realpath` containment (never silently overwriting
  existing files). See "Export" below.
- `montclip_scopes` — measure the graded picture at a moment (levels, clipping, colour
  cast), as the editor's scopes see it; also what a grade layer or a clip's masks
  select. See "Color" and "Masks" below.
- `montclip_track` — motion tracking: follow a region of a video clip, store it as
  a track, and make a mask or another clip follow it. See "Tracking" below.
- `montclip_repair_media` — make a video MontClip can cut: a recording cut off mid-way, or any format the editor
  can't cut (FLV too). A new MP4 replaces the entry; a background job. See "Media management" below.
- `montclip_proxy` — make, check or delete proxies: light copies of heavy footage
  the editor plays while editing (export always reads the originals). See
  "Media management" below.
- `montclip_projects` — list, open, create (from a canvas or a saved template),
  duplicate, rename, annotate, archive and delete projects. `./project.json` is
  always the open one. See "Projects" below.
- `montclip_versions` — a project's saved versions: save one before big edits, compare
  a version with now, restore one (never destructive), mark the final cut. See "Versions" below.
- `montclip_scenes` — a whole project, every sequence, as one lossless integer-tick document
  (`schema: "montclip.scenes"`, 120000 ticks/s): export it, import it back with no cut drifting by a
  frame. See "Multi-sequence packages" below.
- `montclip_danmaku` — import a Bilibili recording's danmaku XML (录播姬 or Bilibili's own) for one
  recording, list or remove them. See "Danmaku (Bilibili recordings)" below.

Long speech/song/highlight calls can use `wait_ms` (0–15000, default 6000 in Cindy). The same tool returns a durable `taskId`, `status` and `progress`; retrieve the result with `{taskId, wait_ms}` in the originating project. Do not busy-poll. Supply `idempotency_key` for modifications: retry the same key and arguments to retrieve the original result, use a new key for a new intended edit. With bounded calls and no explicit key, identical arguments reuse the previous task. Completed results survive worker restart; an interrupted mutation is reported as interrupted and is never automatically repeated. Receipts are local files in `analysis/tool-tasks/`. Completion is reported only after its receipt is saved. A permanent receipt-write failure returns `TASK_RECEIPT_SAVE_FAILED` without replaying the edit; another process may still see the last durable running state while that owner remains alive. Task replies omit the internal session scope and process id. Error text and error metadata pass through one privacy boundary before storage and return. Legacy terminal receipts (including warnings in successful envelopes) are scrubbed on disk before replay, without rerunning any edit. Saved paths under the data root remain relative; outside-root error path fields are omitted or null rather than presented as usable local files.

Transcription saves completed paragraphs to `analysis/transcripts/` before the next paragraph. A transcription `timeout` stops its editor job and reports incomplete work with data-root-relative saved transcript paths, using forward slashes. The `saved` field and incomplete-work notices never include the local absolute data root; local clients resolve them themselves. With no completed paragraph the notice names `analysis/transcripts/` without claiming a file exists. Direct and bounded calls use the same notice. This timeout is separate from `wait_ms`, which only limits how long the caller waits and does not stop the background work. A worker exit can interrupt remaining work; saved paragraphs remain. No model is downloaded automatically.

### Token-efficient editing (important for agents)

Editing via full get→modify→set costs thousands of tokens per change. Cheaper:

1. **Plan** from `montclip_get_project {compact:true}` (≈10× smaller than the JSON)
   and `montclip_status` — fetch the full JSON only to inspect exact keyframes.
2. **Edit** with `montclip_patch_project` ops — send only what changes, e.g.
   `{baseRevision:7,ops:[{op:"updateClip",id:"c_v2",set:{props:{filterPreset:"noir"}}}]}`.
   Read the revision from the project you plan to edit. The timeline edit
   contract below describes preview, commit and conflict recovery.
3. **Docs**: request `montclip_docs {section:"schema"}` (or "Recipes", "Remake", …)
   instead of the whole manual; skip it entirely if the schema is already in context.
4. **Media questions** (duration, resolution, fps, codec, audio channels, file
   size, how often it is used): read them from the registered media entries or
   the compact view's MEDIA lines — don't shell out to ffprobe; the editor
   probes every file and writes them back (see "Media management").
   For what the footage *looks like*, use `montclip_frame` — it is far cheaper
   than reading a file, and far more reliable than inferring from a number.
5. Batch related changes into ONE patch call (ops apply in order, one revision bump).
6. **Cut and trim with the edit ops** (next section) rather than recomputing
   `start` / `in` / `duration` by hand — they keep linked stems in sync.

### Timeline edit ops (`montclip_patch_project`)

Send ordered `ops` with the exact `baseRevision` observed on the target
timeline. A populated timeline — and any patch request carrying
`idempotencyKey` (even on an empty project) — requires a non-negative safe
integer; numeric zero is valid at revision zero, and omitting `baseRevision`
when `idempotencyKey` is present returns `BASE_REVISION_REQUIRED`. Requests
without `idempotencyKey` that omit `baseRevision` on an empty project remain
allowed, but are not idempotently retryable. `replaceTrack` takes `track` and `clips`.
`replaceCaptions` takes `captions`, the complete logical caption collection for
the open sequence. It replaces only entries in `doc.clips` with `kind:"text"`
and `props.caption:true`. An empty list clears that selection. Supply stable
clip IDs for additions. Caption edits check both source and destination locks.

`dryRun:true` returns the expected changes without a save, revision increment,
broadcast or approval consumption. Requests containing `force:true` (or any
caller-supplied `confirmed` / `approval` / `approvalTicket` field) require a
single-turn, exact-target-bound, single-use runtime approval (#393) and return
`APPROVAL_REQUIRED` (even for an unlocked target) with a plain-language summary
(`userMessage`, `messages`, `approvalRequired.card` — no `sha256` or internal op
names in card prose) and the exact 64-hex `targetDigest` covering
`{projectId, sequenceId, baseRevision, turnId, batchId, force, ops, lockedTargets}`.
Free-text chat history ("可以 / 同意 / 都批准") and self-filled booleans
(`confirmed:true`, `force:true`) never authorize writes. Only an HTTP
`POST /api/approval` call carrying the explicit 64-hex `targetDigest` shown on
the approval card (never recomputed by the server from current project state,
and never exposed in `server/mcp-tools.js` or `manifest.json`) issues a
single-use in-memory ticket: `dryRun:true` and pre-save validation failures do
not consume it, the first successful disk commit consumes it immediately, any
change to ops/targets/`baseRevision`/`turnId` or a MontClip restart invalidates
it (`重启 MontClip 后需要再确认一次`), and `analysis/approval-audit.jsonl` records a
bounded zero-privacy audit log (`{ts, action, result, targetDigest, channel}`
with `"ui"` vs `"non_ui"`, never read back to restore tickets). **Non-security-boundary
note:** the local HTTP API has no OS-process identity authentication, so a
malicious local process running under the same OS user account can still call
local loopback endpoints directly; this gate prevents accidental edits and
unconfirmed AI force-edits and leaves an audit trail rather than acting as a
security sandbox boundary against malicious same-user local processes. A
transaction blocked by an actual clip or track lock without `force:true` returns `LOCKED`.
This protection applies to patch transactions. The existing whole-document
save routes (`montclip_set_project` and `PUT /api/project`) check revisions
but do not enforce per-clip or per-track locks. For a failed timeline operation,
inspect `{ok:false,code,message,currentRevision,failedOpIndex,snapshot,recovery}`.
The index is zero-based, or null for a request-level failure. Read the current
timeline and preview a revised batch before submitting. HTTP clients use
`POST /api/project/patch` with the active `projectId` from the project's
`X-FableCut-Project` response header. Pass optional `batchId` (1–128 chars) across consecutive patches in the same assistant turn so the editor coalesces them into a single Undo/Redo unit alongside single-call multi-op batches; `PUT /api/project` also accepts `{ops, baseRevision?, batchId?}` and returns HTTP 409 (`STALE_PLAN`) with plain-language `userMessage` (`zh-CN` / `en`) when `baseRevision` is stale. `montclip_patch_project`, `POST /api/project/patch` and `PUT /api/project` `{ops}` accept a single optional `idempotencyKey` (1–128 identifier characters; `toolCallId` is never accepted): every patch request carrying `idempotencyKey` must explicitly provide `baseRevision` regardless of whether the project is empty (missing or `null` `baseRevision` returns HTTP **400** / MCP error `BASE_REVISION_REQUIRED`; unkeyed empty-project requests that omit `baseRevision` are unchanged and cannot be retried idempotently), `dryRun`, formal commits and `idempotencyKey` request digests share `checkBaseRevision` (`typeof baseRevision === "number" && Number.isSafeInteger(baseRevision) && baseRevision >= 0`), exact retries at the committed revision return the stored receipt with `replayed: true` and zero disk writes, changed parameters with the same key return **409** `IDEMPOTENCY_CONFLICT`, retries after a newer revision return **409** `CONFLICT` (or `STALE_PLAN` if the local ledger was lost), and `dryRun: true` never writes to the bounded local ledger (`analysis/idempotency-ledger.json`).

The editor's own split / ripple / trim code (`edit-ops.js`), run on the
document — so linked audio stems ride along, edits land on the **targeted**
tracks (`untargetedTracks`, see Semantics), and locked clips stay put, exactly
as with the keyboard shortcuts. Times are seconds.

| op | does |
|---|---|
| `{op:"duplicateToOverlay", id \| ids, track?}` | copy visual clip(s) in-place onto an upper available video overlay track (creating sequential `V*` when full) with identical `start`, `in`, `duration` — never appended to timeline end or lengthening project duration |
| `{op:"split", at, ids?}` | cut at `at` — the named clips (and their stems), or every targeted track |
| `{op:"rippleDelete", ids}` | remove clips; later clips on those tracks close the hole |
| `{op:"closeGap", at}` | close the gap under `at` on every targeted track |
| `{op:"lift" \| "extract", from?, to?}` | remove a range (default: `inPoint`→`outPoint`, which then clear); extract also closes it |
| `{op:"insert" \| "overwrite", mediaId, at, in?, duration?}` | three-point edit: place `in`→`in+duration` of the media at `at` (default: the rest of the media). Insert pushes later clips right; overwrite replaces what is under it. A video brings one linked audio stem per channel. |
| `{op:"rippleTrim", id, side:"in"\|"out", delta}` | move a head / tail; everything after follows |
| `{op:"roll", id, side, delta}` | move the cut between two clips; nothing else moves |
| `{op:"slip", id, delta}` · `{op:"slide", id, delta}` | new source window in place · move a clip between its neighbors |
| `{op:"crossfade", ids? \| at, duration?}` | constant-power audio crossfade at the cuts touching `ids`, or the cut nearest `at` (handles borrowed from both sides) |

Trims are clamped to the source media, the free room and `MIN_DUR`; the result
note shows the applied delta (`… (asked +5, clamped)`). Any edit op takes
`tracks:[…]` to target lanes for that op only, and `force:true` to edit locked
material (only when the user asked). A refused op (nothing under `at`, a
locked clip, a media window past the file's end) aborts the whole patch unsaved.
`setProject` also sets `inPoint` / `outPoint` (`null` clears).

A picture-only `updateClip {mediaId}` keeps its recorded audio companions when
their timeline start and duration still match, including after save/reopen.
The replacement picture may have a different source In; original-sound channels
from the same file must still agree on theirs. Roll checks allow the editor's
four-decimal split/trim rounding (150 microseconds), not a frame-sized gap.
Mixed-source links are never guessed from overlapping clips; `unlinked:true`
still opts out. Rolling such a cut moves both original-sound channels with the
picture, preserving their continuous source window. If the paired channels,
speeds, source handles or locks prevent that, the whole patch is refused; a
replacement roll never silently applies a smaller delta. Old projects whose
mixed-source link metadata was already lost need their relationship restored
explicitly before using this behavior.

Example — cut the 2 s from 10 s to 12 s out of the edit, then crossfade the new cut:
`{ops:[{op:"extract", from:10, to:12}, {op:"crossfade", at:10, duration:0.5}]}`

**`montclip_set_project` is conflict-checked.** The MCP server remembers the
`revision` from the most recent `montclip_get_project` call. If `project.json`
has been written by anyone else since that read (e.g. the user dragged a clip in
the UI), `montclip_set_project` refuses with a "CONFLICT — not saved" error
instead of overwriting. Protocol:

1. `montclip_get_project` → read the document and note its `revision`.
2. Apply your edits in memory, bump `revision`.
3. `montclip_set_project` → if it succeeds you're done.
4. **On conflict**: call `montclip_get_project` again to get the latest document,
   re-apply your intended changes on top of it, bump `revision`, and call
   `montclip_set_project` again.

Pass `force: true` to `montclip_set_project` only when the user explicitly
asks to overwrite conflicting changes. `montclip_import_media` only appends a
new media entry and always merges safely — no conflict check needed.

For Claude Desktop, add to its MCP config:
`{"mcpServers":{"fablecut":{"command":"node","args":["<path-to>/MontClip/mcp-server.js"]}}}`
Direct file editing of `project.json` (below) works too and is equivalent.

### Where the files are

`project.json`, `projects/`, `media/`, `exports/`, `analysis/` and `library/` normally sit in
the repo next to `server.js`; when the code sits under `node_modules` they sit in
`~/FableCut`. Set **`MONTCLIP_DATA_DIR`** to move all six
somewhere else; the code and the static app files stay in the install directory
either way. The plugin sets this so a plugin update can replace the install
directory without touching anyone's timeline or footage. **Don't assume
`project.json` is beside `mcp-server.js`** — call `montclip_status`, which
reports the real paths.

**One engine writes a data folder.** The first `server.js` to start holds
`<data dir>/.montclip-writer.lock` (`{pid, shell, port, started}`; `shell` is
`MONTCLIP_SHELL`, else `desktop` or `server`). Another one started on the same
folder — the Windows app and the Cindy plugin pointed at one folder, say —
refuses to start and names the first. A lock whose process is gone is taken over.

**Embedded in Cindy** (the MontClip-Cindy plugin, see its README) the engine runs
with `MONTCLIP_HOST=cindy` and a fresh 64-hex `MONTCLIP_EMBED_TOKEN`, bound to
`127.0.0.1` only (anything else, or desktop mode, refuses to start). It answers
only requests that carry the token: as `X-MontClip-Session` (the plugin worker, and
`mcp-server.js` when it runs with the same two variables), or as the
`montclip_embed` cookie (HttpOnly, `SameSite=None; Secure; Partitioned`), which a
page load (GET) of any URL with `?token=<token>` receives together with a 302 to the
same URL without it. The cookie is not the token: each such page load gets its own
random session, which the server remembers (the newest 64) and can end on its own.
Everything else gets 403. Every answer says
`Referrer-Policy: no-referrer`, and the token is never put in a redirect, a log
line or an error. A headless export or measurement browser gets a one-time ticket
(one use, one minute) in its URL instead of the token. Without
`MONTCLIP_HOST=cindy` none of this applies. The plugin downloads FFmpeg itself and sets
`MONTCLIP_FFMPEG_REMEDY` to the advice `ffmpeg-path.js` adds when that copy is missing (unset or blank:
"Reinstall MontClip to restore it.", the Windows app's advice).

**Which task an embedded editor belongs to** (MontClip-Cindy#18, QQ's option ①) is bound to its event-stream
connection, never to the cookie: one Cindy page frames every task's editor, and they share one cookie jar (the cookie
only says "an embedded editor"). The worker registers a ticket for a task, `POST /api/embed/ticket {project, session}`
(worker only) → `{ticket, expiresInMs}`: 256 random bits, one use, 60 s. The parent page puts it once in the frame's
first address, `?host=cindy&ticket=<ticket>`. The page takes it out of its address at once and hands it in with the
id its event stream got (SSE event `conn`), `POST /api/embed/claim {ticket, conn}`; that one connection is bound to
the task, in memory, until it closes. A reused, expired, unknown (another engine's) ticket, a connection that is not
open or is already bound: 403 `TASK_TICKET_REFUSED`, nothing bound. When the stream reconnects, the page posts
`{type:"montclip-need-ticket"}` to its parent and takes `{type:"montclip-host-ticket", ticket}` only from the
parent window and origin. `POST /api/ui/command` is the worker's only; with `{session, project?}` it goes to that
task's bound connections alone (none: 409 `NO_EDITOR` at once), and the answer is taken by its one-time command id,
never by what the page says about itself. Error text drops `ticket=` / `token=` (tool-error.js, problem-redact.js);
the engine keeps no access log.

**The side panel and its task's editor** (MontClip#215 E3) talk over `BroadcastChannel("montclip-editor:<channel>")`.
Every page of the engine's origin shares channel names, so `<channel>` is the task's own: 32 hex of an HMAC-SHA256 of
`project + "\0" + session` under a key drawn when the engine starts (not the embed token; a restart changes it). The
claim answers `{bound: true, channel}`; the panel trades its own task ticket with `POST /api/embed/channel {ticket}`
→ `{channel}`, which binds no connection and gets no UI commands (refused like a claim: 403 `TASK_TICKET_REFUSED`).
No channel, no BroadcastChannel: the editor never falls back to a shared name. The editor sends
`{type:"editor-state", time, playing, selId, revision}` on a change and at least once a second, and takes
`{type:"seek", t}` and `{type:"hello"}` only; messages carry no project, session, ticket or channel. The channel
stays in the page's memory; a `channel` key, and a 32-hex value after `channel=` / `channel:`, are dropped from
error text like a ticket.

The editor page opened with `?host=cindy` (`host-embed.js`) hides its built-in
assistant (Cindy's chat takes its place) and keeps it from sending anything: it reads no
service key, reaches no AI service and sends no message (the desktop main process refuses its
requests from such a page too); an approval it would ask for is 「不同意」 at once, with code
`HOST_EMBEDDED`. The lyrics card is the page's own dialog and still asks. The editor follows Cindy's theme: `?theme=light|dark`
at load (any other value is ignored), then `postMessage({type:"montclip-host-theme", scheme})`,
taken only when it comes from the framing page: `event.source` is `window.parent` and
`event.origin` is that page's origin (`location.ancestorOrigins`, else the referrer;
when neither names one, no message is taken).

`mcp-server.js` run as a program speaks MCP on stdio; required as a module (the
Cindy plugin's Node worker does) it only hands over `{TOOLS, callTool,
ensureUIServer}` and leaves stdin alone. `callTool(name, args, {signal})` takes an
`AbortSignal` for the host giving up on a call: a job the call started on the
editor's queue (export, scope reading, timeline frame, tracking, transcription)
is cancelled then. On stdio, `notifications/cancelled` and SIGTERM / SIGINT do the same.

Tests (and nothing else) may set **`MONTCLIP_NO_FS_WATCH=1`** to skip `fs.watch`.
On Windows, libuv can abort the process when a file is created under a temp
data dir. Production leaves watching on so the UI live-reloads.
Tests may also set **`MONTCLIP_NO_AUTOSTART=1`** so `ensureUIServer()` reports
a missing editor server instead of spawning one — the auto-start is detached,
so a test that triggers it would leave a `server.js` running after it finishes.
Tests may set **`MONTCLIP_EXPORT_CHECK_TIMEOUT_MS`** to change how long the export's
self-check may spend reading back one clip's file (default 20000), standing in for a slow
disk. A read that runs out of time is a warning on a kept file, never a failed export
(`EXPORT_CLIP_UNCHECKED`; a file that really can't be read still fails it, `EXPORT_AUDIO_FAILED`).

## Run

MontClip also has an experimental Electron host in `desktop/`; see
`desktop/README.md` for development startup, isolation and offline limitations.
It uses this same server/project/compositor and has no renderer Node API.
Desktop task requests reject `where: "headless"` with HTTP 409 and code
`HEADLESS_DISABLED`. `auto` requires an existing editor connection, otherwise
409 `EDITOR_NOT_READY`; it never launches a system browser. These guards cover
export, transcription, scopes and tracking, including the shared job queue.
It is not yet a portable release or offline transcription distribution.

MontClip runs its bundled LGPL FFmpeg for everything (`ffmpeg-path.js`; packaged, `resources/ffmpeg/`; in
development, `vendor/ffmpeg/<platform>-<arch>/` from `node desktop/fetch-ffmpeg.cjs`, or `MONTCLIP_FFMPEG` /
`MONTCLIP_FFPROBE` full paths). The LGPL build has no libx264: H.264 export uses a graphics-card encoder (NVENC /
Quick Sync / AMF), else Windows' own `h264_mf`, else libx264 from an FFmpeg the user installed — the one they chose,
then `PATH` (looked up to an absolute path, never spawned by name). That FFmpeg only encodes H.264 (exports, and
proxies when the bundled build has none); probing, frames, analysis and loudness stay on the bundled build. Only with
no bundled build at all is an FFmpeg on PATH (or the chosen one) used for everything, and only if it is 6.0 or newer
and runs the options MontClip uses — `ebur128` framelog for loudness, song-scan's `aspectralstats` measure — (Debian
12's 5.1 does neither; the card then says which version it found). An FFmpeg named in `MONTCLIP_FFMPEG` passes the
same gate: refused, MontClip uses no other, and every "no FFmpeg" answer (`/api/ffmpeg`, `/api/export/ffmpeg`,
`/api/songs` …) carries `code: "FFMPEG_TOO_OLD"` with its `version`, never a path or ffmpeg's own error. Nothing in a folder the server writes (media,
uploads, analysis …) is ever started. With nothing that can export MP4 the editor shows one card (`ffmpeg-card.js`:
install command, 「重新检测」, choose the file); simple mode then greys Export, advanced mode only the MP4 choices.
`GET /api/ffmpeg`, `POST /api/ffmpeg/detect`, `POST /api/ffmpeg/choose {path}`, `POST /api/ffmpeg/check {path}`
(can this program export H.264? not in the desktop app). The choice is kept in `<data dir>/external-ffmpeg.json`.
**Advanced:** whoever starts a server can name an FFmpeg with libx264 in `MONTCLIP_EXTERNAL_FFMPEG` (a full path); it
is never mentioned in the interface. MontClip ships and downloads only LGPL builds; a GPL FFmpeg is the user's own.
See `docs/decisions/2026-11-05-ffmpeg-detect-and-download.md`, `docs/decisions/2026-11-02-h264-encoder.md`, `LICENSES.md`.

```
node server.js        # → http://localhost:7777
```

Files: `index.html` + `style.css` + `app/app.js` (editor UI; the page's own scripts are in `app/`), `server.js` (API + hosting),
`project.json` (the timeline — THE file to edit), `media/` (project footage),
`library/` (default asset library, see below).

## How Claude Code edits a video

1. Ensure the server is running (background: `node server.js`, or `montclip_status`).
2. Put source files in `./media/` (copy them in, import via the UI / **+ URL**,
   or `montclip_import_media` with a local path or HTTPS URL).
3. Read `project.json`, modify `media` / `clips`, **increment `revision`**, write it back.
4. The browser UI (if open) reloads instantly. The user previews/exports from the UI.

Rules:
- **Prefer `montclip_set_project`** over direct file writes — it detects conflicts
  automatically (see the MCP section above). If you do write `project.json`
  directly, read it **immediately** before writing (never write from a stale read:
  if the user tweaked something in the UI between your read and write, that write
  destroys their changes). The UI detects external changes by revision comparison,
  so a write that does not bump `revision` is invisible to it.
- Make each edit a single atomic write (read → modify → write once), and bump
  `revision` (integer). Partial multi-step edits can be picked up half-finished.
- New media entries may omit `duration` — the browser probes it and writes it back.
  If you need the duration yourself, re-read `project.json` after a second or two,
  or probe with ffprobe.
- Don't edit `project.json` while the UI may be mid-drag — the UI defers external
  reloads during gestures, then picks up the next change.

## The asset library (`./library/`) — default media

Reusable assets, visible in the editor's left-panel tabs and never copied:

| Folder      | Editor tab   | Purpose |
| ----------- | ------------ | ------- |
| `library/sfx/`      | **Sound FX** | whooshes, impacts, risers, UI clicks |
| `library/elements/` | **Elements** | overlay art: alpha PNGs, light leaks, textures, stickers |
| `library/svg/`      | **SVG**      | animated vector graphics **you author** (convention below) |
| `library/fonts/`    | font editor  | `.ttf/.otf/.woff/.woff2`, auto-registered, family name = file name; a variable font draws every `weight` |
| `library/presets/`  | Inspector → Motion → Presets | saved animation presets, one `.json` each (see "Presets and templates") |
| `library/templates/`| **Templates** | saved templates, one `.json` each, listed after the built-in ones |

- List via `GET /api/library?dir=sfx|elements|svg|fonts|presets|templates` (recursive; subfolders OK).
- To use one in the timeline, add a media entry whose `src` is its library path,
  e.g. `{ "id":"m_x", "name":"whoosh.mp3", "kind":"audio", "src":"/library/sfx/whoosh.mp3" }`
  — then reference it from clips like any other media.
- Dropping files into these folders live-refreshes the open UI.

## Authoring animated SVGs (the `svg` clip kind)

You can create your own vector animations/overlays: write an `.svg` file into
`library/svg/` (or `media/`), register it as media with `"kind": "svg"`, and
place it on a video track. The compositor renders it frame-accurately, driven
by the clip's local time (preview and export).

**Conventions (required for time-driven animation):**
1. Root `<svg>` must carry `width` and `height` attributes (or a `viewBox`).
2. Animate with **CSS `@keyframes` inside a `<style>` block** — SMIL
   (`<animate>`) is NOT time-controlled.
3. Never write a literal `animation-delay`. For staggered starts set the custom
   property `--d` on the element instead: `style="--d:0.4s"`. (The engine drives
   time by overriding `animation-delay` to `calc(var(--d,0s) - t)` with
   animations paused.)
4. `animation-fill-mode: both` (or the `both` keyword in the shorthand) for
   one-shot intros; `infinite` for loops — both work.
5. For rotations/scales around an element's own center add
   `transform-box: fill-box; transform-origin: center;`.
6. Keep files self-contained (no external hrefs).

Skeleton:

```svg
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450">
  <style>
    .a { transform-box: fill-box; transform-origin: center;
         animation: pop 0.5s cubic-bezier(.34,1.56,.64,1) both; }
    @keyframes pop { from { transform: scale(0); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  </style>
  <circle class="a" style="--d:0s"   cx="200" cy="225" r="60" fill="#7b6cff"/>
  <circle class="a" style="--d:0.2s" cx="400" cy="225" r="60" fill="#ffd166"/>
</svg>
```

Examples in `library/svg/`: `sparkles.svg` (loop), `lower-third.svg`,
`confetti-burst.svg`, `underline-swoosh.svg` (draw-on via stroke-dashoffset).

## project.json schema

```jsonc
{
  "name": "My Edit",
  "width": 1280, "height": 720, "fps": 30,   // composition canvas + timeline/export rate — sole FPS source (UI: FPS select)
  "exportFrame": { "x": 438, "y": 0, "w": 404, "h": 720 },  // optional delivery crop (even w/h for H.264)
  // ^ omit = export the full canvas. Preview dims outside this rect; Fast export crops
  // JPEGs to w×h. Clip x/y/scale stay relative to the composition center, not the frame.
  // Frame size is always even (yuv420p / libx264); 9:16 on 1280×720 → 404×720, not 405.
  "background": "#000000",                    // canvas color behind all clips (optional)
  "revision": 7,                              // bump on every write!
  "panSchema": 1,                             // 1 = pan-aware; omit only on pre-pan projects (UI migrates once)
  "monoPanReviewed": true,                    // optional — the left-ear mono question is settled (see "Audio mix")
  "markers": [ { "t": 2.5 }, { "t": 5.0, "label": "drop", "color": "red" } ],
  // ^ beat/cue markers: diamonds on the ruler (label shown beside them), snap
  //   targets for clip edges. color: gold (default) · red · orange · green ·
  //   cyan · blue · purple · pink. Kept sorted by t; the UI rounds t to 1 ms.
  "inPoint": 10.023, // IN work-area marker (Limit playback + optional export range)
  "outPoint": 21.500, // OUT work-area marker; omit = timeline end
  "folders": [
    // Project-bin virtual folders (tree). Media reference them via folderId.
    { "id": "f_broll", "name": "B-roll", "parentId": null, "open": true }
  ],
  "disabledTracks": [ "A2" ],
  // ^ optional — track ids (e.g. V4 V3 V2 V1 A1 A2 A3) omitted from preview/export when listed
  "lockedTracks": [ "A3" ],
  // ^ optional — locked lanes: nothing on them may be edited or moved (see Semantics)
  "hiddenTracks": [ "V3" ],
  // ^ optional — protected hidden lanes: hidden from output and write-protected like lockedTracks
  "untargetedTracks": [ "V2" ],
  // ^ optional — lanes edits skip (split, insert, ripple, close gap…); default: all targeted
  "encodeProfile": "hq",  // optional — fast-export profile id (see encoding-profiles.json)
  "delivery": { "preset": "youtube", "width": 1920, "height": 1080, "…": "…" },
  // ^ optional — the delivery spec exports use by default (see "Delivery presets"); setProject takes a preset id
  "outputs": [ { "id": "o_1", "on": true, "preset": "master", "…": "…" } ],
  // ^ optional — batch outputs: files made together, one render per frame rate (see "Batch outputs and the export queue")
  "master": { "gain": -1.5, "fx": [ { "type": "limiter", "ceiling": -1 } ] },
  // ^ optional — master fader, dB (−60 = silence … +12; omit = 0 dB) and master effects (see "Audio mix")
  "tracks": [                          // optional — timeline lanes (default V3…V1 + A1…A4)
    { "id": "V3", "kind": "video" },   // video: higher number drawn on top (V1 under V2 under V3…)
    { "id": "V2", "kind": "video" },
    { "id": "V1", "kind": "video" },
    { "id": "A1", "kind": "audio", "gain": -6, "pan": 0, "out": "B1" },   // audio: A1…An top→bottom; +V/+A appends Vn+1 / An+1
    // ^ gain = track fader in dB (−60 = silence … +12), pan = −1…1, fx = track effects,
    //   out = the submix bus it feeds (default: the master); all optional
    { "id": "A2", "kind": "audio" },
    { "id": "A3", "kind": "audio" },
    { "id": "A4", "kind": "audio" }
  ],
  "buses": [ { "id": "B1", "name": "Dialogue", "gain": -2, "fx": [ { "type": "compressor" } ] } ],
  // ^ optional — submix buses B1…B8: name, gain (dB), pan, mute, fx; tracks route in with `out`
  "collections": [ { "id": "col_sel", "name": "Selects", "media": [ "m_abc" ] } ],
  // ^ optional — Project-bin collections: media grouped across folders; see "Media management"
  "comps": [ { "id": "lt", "name": "Lower third", "width": 1280, "height": 720, "duration": 5, "clips": [ /* … */ ] } ],
  "danmaku": [ { "id": "dm_x", "mediaId": "m_abc", "name": "rec.xml", "format": "bililive-recorder", "count": 2, "fields": ["t","dur","sent","mode","color","text"], "items": [ [1.5, 8, 1761998401500, 1, 16777215, "…"] ] } ],
  // ^ optional — Bilibili danmaku per recording; see "Danmaku (Bilibili recordings)"
  // ^ optional — compositions (nested sequences), placed with kind:"comp" clips; see "Compositions (nested sequences)"
  "sequence": "main", "sequences": [ { "id": "main", "name": "Main" }, { "id": "seq_v9", "name": "Reel 9:16", "width": 1080, "height": 1920, "clips": [ /* … */ ] } ],
  // ^ optional — several timelines in one project; the open one is this top level; see "Sequences"
  "media": [
    { "id": "m_abc", "name": "intro.mp4", "kind": "video",  // video|audio|image|svg
      "src": "/media/intro.mp4",             // path under ./media or ./library (never a raw https:// URL)
      "duration": 12.4, "width": 1920, "height": 1080,
      "fps": 29.97, "codec": "h264", "audioCodec": "aac", "audioChannels": 2, "sampleRate": 48000,
      "size": 45200000, "bitrate": 29300000, // probed from the file (read-only; see "Media management")
      // "audioTracks": [ {"channels": 2, "title": "Mic"}, … ], "audioTrack": 1,  // several audio streams: which one is read
      "favorite": true, "tags": [ "interview", "day 1" ],   // optional: bin organization
      "folderId": null },                    // optional: id of a folders[] entry
    { "id": "m_abd", "name": "intro.denoise-medium.flac", "kind": "audio", "src": "/media/intro.denoise-medium.flac",
      "derivedFrom": "m_abc", "denoise": "medium" }  // a noise-reduced copy of m_abc (see "Audio mix")
  ],
  "clips": [
    {
      "id": "c_xyz",             // unique string
      "mediaId": "m_abc",        // null for kind:"text", "adjust", "shape", "null" and "comp"
      "kind": "video",           // video | audio | image | svg | text | adjust | shape | null | comp
      // kind:"comp" also has "compId" (a comps[] entry) — see "Compositions (nested sequences)"
      "track": "V1",             // Vn…V1 (video) | A1…An (audio); extras via UI +V/+A or tracks[]
      "start": 0,                // timeline position, seconds
      "in": 2.5,                 // offset into source media, seconds (0 for image/svg/text)
      "duration": 5,             // clip length on timeline, seconds
      "name": "intro",
      "linkGroup": "lg_abc",     // OPTIONAL — AV link: video + per-channel audio stems share one id
      "locked": true,            // OPTIONAL — locked by the user: leave it alone (MCP patch refuses edits)
      "disabled": true,          // OPTIONAL — stays on the timeline, hidden from preview / audio / export
      "unlinked": true,          // OPTIONAL — the user unlinked this clip; never auto-relinked on load
      "parent": "c_null",        // OPTIONAL — moves, turns and scales with that clip (see "Shapes, nulls and parenting")
      "props": { /* all optional — see the props reference below */ },
      // OPTIONAL — keyframe animation. Times are seconds RELATIVE TO CLIP START.
      // "ease" sits on the DESTINATION keyframe of each segment:
      // linear | ease-in | ease-out | ease-in-out (default ease-in-out).
      // x and y keys at the same time are a position key; pin / pout on them (px)
      // are motion-path curve handles (see "Motion paths, motion blur and text on a path").
      "keyframes": {
        "scale":   [ { "t": 0, "v": 1 }, { "t": 5, "v": 1.25, "ease": "linear" } ],
        "opacity": [ { "t": 0, "v": 0 }, { "t": 0.8, "v": 1 } ]
      },
      // OPTIONAL — audio effects (audio clips), processed in order. See "Audio mix".
      "fx": [ { "type": "highpass", "freq": 80 }, { "type": "compressor", "threshold": -20, "ratio": 4 } ],
      // OPTIONAL — transitions at the clip's head/tail.
      "transitionIn":  { "type": "fade", "duration": 0.8 },
      "transitionOut": { "type": "slide-left", "duration": 0.6 }
    }
  ]
}
```

### props reference

**Transform & compositing** (all visual kinds):
| prop | default | notes |
|---|---|---|
| `x`, `y` | 0 | px offset from canvas center |
| `scale` | 1 | |
| `rotation` | 0 | degrees |
| `opacity` | 1 | 0–1 |
| `anchorX`, `anchorY` | 0 | anchor point, px from the picture's centre: the point `x`/`y` place and `rotation`/`scale` turn around |
| `autoOrient` | false | turn the clip with its direction of travel along its motion path (`rotation` adds on top) |
| `motionBlur` · `motionBlurSamples` | 0 · 8 | motion blur: shutter angle in degrees (0 = off, 180 = film look, up to 720) · sub-frame samples 2–32 |
| `blend` | "normal" | how the clip lays over what is under it (see Track mattes and blending) |
| `matte` · `matteTrack` | — | a track matte (see Track mattes and blending) |

**Layout** (video/image/svg):
| prop | default | notes |
|---|---|---|
| `fit` | "contain" | contain · cover (fill canvas, crop overflow) · stretch · none (native px) |
| `cropL` `cropR` `cropT` `cropB` | 0 | % of the source file's whole frame trimmed off each edge (the encoded frame, padding included), before `fit` / `scale` / `x` / `y`; what is left is fitted and centred |
| `cornerRadius` | 0 | px, rounded corners — the PiP look |
| `reframe` | — | set by Reframe (`"follow"` or `"centre"`): the clip's `fit` and position are Reframe's own, so running it again replaces them (see "Sequences") |
| `flipH`, `flipV` | false | mirror |

**Filter / color** (video/image/svg):
| prop | default | notes |
|---|---|---|
| `filterPreset` | "none" | one of: cinematic · teal-orange · noir · vintage · faded · warm · cold · pop · dreamy · retro · bw-soft · cyberpunk · sunset · midnight. Combines non-destructively with the sliders below. |
| `brightness` `contrast` `saturation` | 100 | % (100 = neutral) |
| `hue` | 0 | degrees |
| `temperature` | 0 | −100 (cool blue) … +100 (warm orange) |
| `tint` | 0 | −100 (magenta) … +100 (green) |
| `blur` | 0 | px |
| `grayscale` `sepia` `invert` `vignette` | 0 | % |

These are quick looks. For real grading use `props.grade` (see "Color" below).

**Motion FX** (video/image/svg/adjust — all animatable):
| prop | default | notes |
|---|---|---|
| `shake` | 0 | camera-shake amplitude in px (deterministic — identical in export) |
| `shakeSpeed` | 8 | shake frequency |
| `rgbSplit` | 0 | chromatic aberration / RGB channel split, px |
| `grain` | 0 | animated film grain, % |

**Keying / cut-out** (video/image):
| prop | default | notes |
|---|---|---|
| `chromaKey` | "" | hex key color, e.g. `"#00ff00"` for green screen ("" = off) |
| `chromaTolerance` | 26 | 0–100, how much color distance is keyed out |
| `chromaSoftness` | 12 | 0–100, edge feather + spill suppression |
| `bgRemove` | false | AI person cut-out (MediaPipe from cdn.jsdelivr.net, downloaded only after the user confirms in the browser editor; preview stays uncut until ready, but export fails if a required mask cannot be generated; the desktop app never loads it) |

**Audio / time** (video/audio):
| prop | default | notes |
|---|---|---|
| `volume` | 1 | 0–2 (linear; animatable — fades, ducking) |
| `gain` | 0 | clip gain in dB (−60…+24), applied **before** `volume`, so keyframes and fades ride on top. Set by Normalize. |
| `channelMode` | "stereo" | stereo · mono (L+R folded to one channel) · left · right (use one side) · swap (exchange L/R). Ignored on linked stems — `audioChannel` already picks their channel. |
| `duck` | 0 | ducking in dB (≤ 0), multiplied into `volume`. Normally keyframed by Auto-duck (`keyframes.duck`), so the clip's own volume, keyframes and fades are untouched. |
| `pan` | 0 | −1 (full left) … 0 (center) … +1 (full right). Linked stems default L `−1` / R `+1` / other `0`; the only stem of a mono file defaults to `0` (centre). A pan the program gave a stem carries `panAuto: true`; editing the pan (the slider, a reset, a keyframe, or an agent's `updateClip` with a `pan`) removes it. Projects saved before pan migrate once on load (`panSchema`); keep `panSchema: 1` (and explicit `pan` on stems) when rewriting the document so a centered stem is not re-hard-panned. |
| `speed` | 1 | 0.25–4× playback rate. **Keyframable → speed ramps**: with `keyframes.speed` the engine time-remaps (media time = `in` + ∫speed dt), in preview and in the export audio mix. Static case: source window consumed = `duration × speed`, so `in + duration×speed ≤ media.duration`. |

**Text clips only:**
| prop | default | notes |
|---|---|---|
| `text` | "Title" | `\n` for multi-line |
| `fontSize` | 72 | px |
| `color` | "#ffffff" | fill |
| `color2` | "" | if set: vertical gradient fill color→color2 |
| `font` | "Segoe UI" | system font, a `library/fonts` family, or a Google Font name — loaded from Google Fonts only after the user confirms it in the editor (desktop: never); until then it draws and exports in the fallback face |
| `bold` / `weight` | true / 0 | `weight` (300–900) overrides `bold` when non-zero |
| `italic` `uppercase` | false | |
| `align` | "center" | left · center · right · **justify** (inserts spaces between words to fill the text box width, or ~85% of the canvas when no box) |
| `boxW` `boxH` | 0 | px text box; **0 = hug content**. When both > 0, corner handles resize the box (not `scale`). Default: fixed `fontSize`, word-wrap inside the box. |
| `boxFit` | false | when a box is set: `false` = wrap at fixed font size; `true` = scale font down (up to `fontSize`) so the whole text fits |
| `vAlign` | "middle" | top · middle · bottom — vertical alignment of the text block inside the box |
| `direction` | "auto" | auto · ltr · rtl — `auto` detects per line (Hebrew/Arabic → RTL); all `textAnim` modes honor reading direction (wipe, typewriter reveal, word/letter layout) |
| `letterSpacing` | 0 | px |
| `lineHeight` | 1.2 | multiplier |
| `textShadow` | 12 | soft drop shadow amount, 0 = off |
| `glow` | 0 | neon glow strength (0–100); replaces the drop shadow |
| `glowColor` | "" | glow color ("" = use the text color) |
| `strokeWidth` `strokeColor` | 0, "#000" | text outline |
| `bgColor` `bgOpacity` | "#000", 0 | rounded pill behind each line |
| `textAnim` | "none" | typewriter · word-pop · word-slide · karaoke · **highlight** (every word shown; the one being said in `highlightColor`) · **letter-pop** (per-character entrance; Arabic/Indic auto-fallback to per-word clusters so joined letters shape correctly) · **wave** (looping per-character ride; same shaping fallback) · **bounce** (looping per-word hop) · **shake** (looping jitter) · **clip-reveal** (wipe-mask sweep, per line) · **zoom-in** (scale + opacity settle) · **font-cut** (rhythmically swaps typeface, then settles — see `fontCutSet`) · **rise-mask** (line rises from behind its baseline, lower-third reveal) |
| `wordRate` | 0.15 | seconds per word (typewriter: /4, letter-pop: /3 per character); also staggers `clip-reveal`/`zoom-in`/`rise-mask` per line |
| `wordTimes` · `words` | — | `wordTimes`: `[[start, end], …]`, one pair per word/token (seconds from the clip's start); `words`: `[{w, s, e}, …]` keeping exact CJK/Emoji/English token boundaries. `word-pop`, `word-slide`, `karaoke` and `highlight` follow these on complete Unicode codepoint/grapheme boundaries in `drawFrame(t)`. Editing `props.text` without supplying matching `words` clears stale `words` and `wordTimes` automatically and degrades speech-timed caption `textAnim` to `"none"`. See "Captions" |
| `highlightColor` | "#ffd166" | the colour of the word being said in `highlight` |
| `caption` · `captionStyle` | — | set on caption clips (see "Captions"): how they are found, replaced and exported |
| `textPath` | — | set the title along a path: one shape item (`path`, `line`, `ellipse`, `rect`, `polygon`, `star`) whose outline is the baseline; more lines follow on parallel curves below it. See "Motion paths, motion blur and text on a path" |
| `pathOffset` · `pathAlign` | 0 · "start" | where along the path the text sits (% of its length, keyframable, wraps on closed paths) · which end of the text sits there: start · center · end |
| `fontCutSet` | (curated) | array of font family names cycled by `font-cut`, e.g. `["Anton","Bebas Neue","Archivo Black","Oswald"]`; each is auto-loaded |

**Title styles (one-tap cohesive looks).** Text clips created in the UI now
rotate through curated styles so titles vary instead of all looking basic (the
old flat `Segoe UI` / no-animation default). Each style bundles a **different
font**, placement and animation. Apply one in the inspector (Title style
dropdown + Shuffle), or reproduce it from an agent by writing the same props:

| Style | Font | Look |
| --- | --- | --- |
| `impact` | Anton | uppercase, lower third, `word-pop`, big shadow |
| `elegant` | Playfair Display | white→gold gradient, centered, `clip-reveal` |
| `kinetic` | Bebas Neue | gold, `font-cut` cycling Anton/Bebas/Archivo/Oswald |
| `neon` | Bebas Neue | cyan `glow`, `wave` |
| `handwritten` | Caveat | rotated −4°, lower-left, `word-slide` |
| `serifDrop` | Abril Fatface | centered, `zoom-in` |
| `subtitle` | Roboto | small, bottom, bg pill, `karaoke` |
| `boldRise` | Archivo Black | uppercase, lower third, `rise-mask` |
| `luxury` | Cinzel | uppercase, cream→gold gradient, wide `letterSpacing`, `clip-reveal` |

**Rule for agents: vary the font per title — never reuse one font across a whole
edit.** The display faces above ship in `library/fonts/` and need no network;
prefer them. Another Google Font loads only after the user confirms it (see `font`). Placement props (`x`/`y`) are canvas-aware in the styles
(lower third ≈ `y: height*0.30`).

Switching the style on an **existing** title (inspector dropdown/Shuffle) only
restyles the look (font, size, colors, shadow/glow, animation) — the clip's
`x`/`y`/`scale`/`rotation`/`align` and its `text` are preserved. The style's
canvas-aware placement is applied only when a title is first created.

**Adjustment layers** (`kind:"adjust"`, `mediaId:null`): a clip that re-renders
everything drawn *below* it (lower tracks + earlier clips) through its own
filter stack — Premiere-style. Supports all Filter/Color props, vignette,
grain, rgbSplit, temperature/tint, whole-frame `shake`, and `opacity` as the
intensity. Keyframe/transition it like any clip. Put it on V2/V3 above the
footage. Example: 0.3 s impact shake over everything =
`{kind:"adjust", track:"V3", duration:0.3, props:{shake:18}}`.

**Masks** (`masks`, video/image/svg/text/adjust): shapes that cut what the clip
shows — rect, ellipse, bezier, free-hand; feather, expand, invert, add /
subtract / intersect, keyframes. See "Masks" below.

**Shape layers** (`kind:"shape"`): `props.shapes` (rectangles, ellipses,
polygons, stars, lines, bezier paths, groups) and `trimStart` / `trimEnd` /
`trimOffset` (%, a draw-on of every path). **Null objects** (`kind:"null"`)
never render; other clips are parented to them. See "Shapes, nulls and parenting".

**Comp clips** (`kind:"comp"`, `compId`): a composition placed as one clip — it
draws like a picture of the comp's size (`fit` defaults to `none`) and its media
plays and exports. See "Compositions (nested sequences)".

**Animatable props** (usable in `keyframes`): x, y, scale, rotation, opacity, anchorX, anchorY, trimStart, trimEnd, trimOffset, pathOffset,
volume, pan, duck, speed, brightness, contrast, saturation, hue, blur, grayscale, sepia,
invert, temperature, tint, vignette, cornerRadius, shake, rgbSplit, grain,
fontSize, letterSpacing, glow.

**Transition types**: fade · slide-left/right/up/down · zoom · wipe (=wipe-left)
· wipe-right/up/down · iris (circular) · spin · blur · whip (whip-pan) ·
glitch (RGB split + jitter) · pop (overshoot scale — stickers/captions).

### Audio mix

Every clip runs through the same chain in preview **and** export:
`source → channels (audioChannel / channelMode) → gain (dB) → clip fx → volume (keyframes, fades, duck) → pan → its A-track`,
then `track fx → track fader → track pan → (submix bus fx → fader → pan) → master sum → master fx → master fader`.
A track has a fader (`tracks[].gain`, dB), a pan (`tracks[].pan`) and effects
(`tracks[].fx`); the master has a fader (`master.gain`) and effects (`master.fx`).
**Submix buses** (`buses[]`, B1…B8) group tracks: a track with `out:"B1"` feeds
that bus instead of the master, and the bus has its own effects, fader, pan and
mute — e.g. every dialogue lane into one bus with one compressor and one fader.
Audio on a video lane (a clip with `volume > 0` on V1…) goes straight to the
master. In the UI these are the strips in the **Mixer** tab beside the
Inspector (its **FX** button edits that track's or the master's effects);
mute / solo are the existing track switches (`disabledTracks`).

**Effects** (`fx` — an array processed in order; every parameter optional, out-of-range
values are clamped; `on:false` bypasses one without losing its settings):

| type | parameters (default) |
|---|---|
| `eq` | `lowFreq` 120 Hz, `lowGain` 0 dB (low shelf) · `midFreq` 1000, `midGain` 0, `midQ` 1 (peak) · `highFreq` 8000, `highGain` 0 (high shelf); gains −18…+18 |
| `highpass` / `lowpass` | `freq` (80 / 8000 Hz), `q` 0.71 |
| `compressor` | `threshold` −20 dB, `ratio` 4, `attack` 10 ms, `release` 200 ms, `knee` 6 dB, `makeup` 0 dB |
| `limiter` | `ceiling` −1 dB, `release` 80 ms — brickwall, 5 ms lookahead; nothing passes the ceiling |
| `gate` | `threshold` −50 dB, `range` −40 dB (how far it closes), `attack` 2, `hold` 80, `release` 150 ms |
| `delay` | `time` 0.3 s, `feedback` 0.35, `mix` 0.25 |
| `reverb` | `decay` 2 s, `predelay` 20 ms, `mix` 0.25 |
| `distortion` | `drive` 0.3, `mix` 1 |
| `widener` | `width` 1.5 (0 = mono, 1 = as is, 2 = extra wide) |
| `pitch` | `semitones` 0 (−12…+12; changes pitch, not speed — about 30 ms of delay), `mix` 1 |

**Presets** fill the chain with tweakable effects: Voice — `clean-voice`, `podcast`,
`radio`, `deep-voice` (pitch down 4 semitones + a warmer EQ), `telephone`;
Music — `cinematic`, `wide`, `muffled` (next room). Agents apply them (or any chain)
with the patch op `setFx`:
`{op:"setFx", target:"clip", id:"c_vo", preset:"podcast"}` ·
`{op:"setFx", target:"track", id:"A3", fx:[{type:"eq", highGain:-3}]}` ·
`{op:"setFx", target:"master", fx:[{type:"limiter", ceiling:-1}], append:true}` ·
`{op:"setFx", target:"bus", id:"B1", preset:"podcast"}` ·
`fx:null` clears. On a clip it applies to its linked stems too; chains are
validated (unknown effect or preset → the whole patch is refused). The compact
project view shows chains as `fx:highpass·eq·…` (`lowpass~freq` = automated).

**Effect automation** — any effect parameter except reverb `decay` can follow
keyframes: `keys` on the effect, `{param: [{t, v, ease?}]}`. `t` is seconds from
the clip's start for a clip's effects, and timeline seconds for a track's, a
bus's or the master's; `ease` (linear · ease-in · ease-out · ease-in-out, default
ease-in-out) shapes the segment arriving at that key, as with clip keyframes.
While a parameter has keys they set it. Preview and export follow them the same
way (export steps every 20 ms with a short glide). In the effects panel each
parameter has a ◆: set or remove a key at the playhead; with keys, the slider
edits the key under the playhead. Agents:
`{op:"setFxKeys", target:"bus", id:"B1", type:"lowpass", param:"freq", keys:[{t:0, v:18000}, {t:8, v:500, ease:"ease-in"}]}`
(`index` picks the effect when the type repeats; `keys:null` clears) — or write
`keys` inside a `setFx` chain. Example — a filter sweep into the drop: a
`lowpass` on the music clip keyed from 400 Hz up to 20000 Hz over the build.

- Set a track fader / pan: `{op:"setTrack", id:"A2", set:{gain:-8, pan:0}}`
  (`null` or `0` resets). Master: `{op:"setProject", set:{master:{gain:-1}}}`.
- Buses: `{op:"setBus", id:"B1", set:{name:"Dialogue", gain:-2, pan?, mute?}}`
  creates or updates one; route a track in with `{op:"setTrack", id:"A1", set:{out:"B1"}}`
  (`out:"master"` or `null` routes it back); `{op:"removeBus", id:"B1"}` sends
  its tracks back to the master. In the Mixer: **+ Bus**, the **→** menu under a
  track's name, double-click a bus name to rename it.
- **Noise reduction** — `montclip_denoise {clipIds, amount?:"light"|"medium"|"strong"|"off"}`
  (default medium; the inspector's **Noise** control does the same). The file's
  noise floor is measured (its quietest 50 ms windows), then ffmpeg's FFT
  denoiser pulls everything near it down (10 / 18 / 30 dB) into a FLAC copy of
  the **whole** source file in `media/`, registered with `derivedFrom` (the
  original) and `denoise` (the amount). The clip and its linked audio stems
  switch to that copy; the picture keeps its own file, so links, `in` points
  and timing stay as they were. `off` switches back; a level already rendered
  is reused. Works on audio clips (a video's sound is on its linked stems).
  Needs ffmpeg. Use it before normalizing — the measured loudness changes.
- **Normalize** — `montclip_normalize_audio {clipIds, mode?:"lufs"|"peak", target?}`
  measures each clip's source window after its channel routing (ITU-R BS.1770
  integrated loudness with EBU R128 gating, or sample peak) and sets
  `props.gain` to hit the target. Linked stems are measured together and share
  one gain; passing a video clip normalizes its stems. Targets: **−14 LUFS**
  streaming / social, **−16 LUFS** podcast / dialogue, **−23 LUFS** broadcast,
  or `mode:"peak", target:-1`. Locked clips are skipped unless `force:true`.
  The inspector's **Normalize** in the editor does the same measurement.
- **Fade curves** — a `fade` transition on an audio clip may carry `curve`:
  `"power"` (constant power — the crossfade default, no dip in the middle),
  `"linear"` (constant gain — for crossfading the *same* material, e.g. a split
  of one take) or `"exp"` (slow start, natural fade to silence). No `curve` keeps
  the original eased shape. Only the volume follows the curve; picture fades
  are unchanged. `{transitionOut:{type:"fade", duration:3, curve:"exp"}}`.
- **Crossfades** — overlap A and B on one track and give A
  `transitionOut:{type:"fade", duration:d, curve:"power"}` and B
  `transitionIn` the same, with `d` = the overlap. **Shift+D** in the editor does
  it for you: it borrows the overlap from spare media on both sides of the cut
  (half each, or more from the side that has it), so nothing after the cut
  moves; for a linked shot the stems crossfade and B's picture dissolves in.
- **Auto-duck** — `montclip_auto_duck {clipIds:[music…], under?:["A1"], amount?:-12,
  threshold?:-40, attack?:0.3, release?:0.6}` finds where the voice tracks
  (default: every other audio track) are above `threshold` dBFS — short gaps are
  bridged so the music doesn't pump between words — and writes `keyframes.duck`
  on the music: ramp down `attack` s before speech, hold, back up over
  `release` s. It replaces earlier ducking; `amount:0` clears it. Same as the
  inspector's **Auto-duck** section or the clip menu's *Auto-duck under other tracks*.
- **Silence** — `montclip_silence {clipIds, threshold?:-40, minSilence?:0.5, padding?:0.15, cut?, tracks?, force?}`
  listens to the speech clips (a video brings its linked stems; each measured after
  its channel routing, gain and volume) and finds every stretch where none of them
  is above `threshold` dBFS for at least `minSilence` seconds. It keeps `padding`
  seconds of quiet after the phrase before and before the phrase after, so words
  aren't clipped; a clip's own start and end are cut to the first and last word.
  Cuts land on whole frames, and the gaps *between* clips are left alone. Without
  `cut` it only reports the spans (timeline seconds). With `cut:true` each one is
  removed with an `extract` on the targeted tracks (`tracks` picks others), last
  first, in one revision: later material moves up, linked stems stay in step, and
  locked tracks and clips stay where they are — **lock the music bed first** if it
  should keep running under the tightened edit. `force:true` cuts through locked
  material too, so pass it only when the user asked. Only time that was actually
  heard is cut: a clip with no audio stream (or disabled) is left alone, and so is
  one with a speed ramp (`keyframes.speed`) — its sound doesn't sit on the timeline
  at one speed. A version
  of the project as it was is kept before the cut; if that fails the reply says
  so in a warning, and then there is no version to go back to. Raise `threshold`
  toward −30 in a noisy room; lower `minSilence` for a tighter, jump-cut feel. In
  the editor: the Inspector's **Silence** section on an audio or video clip (or
  right-click → **Find silences**) — **Find** marks the silences on the timeline
  as amber bands, **Cut N** extracts them (one undo step), **Clear** removes the
  marks. The marks drop when the timeline, a clip's file, speed or level, or the
  frame rate changes.
- **Beats** — `montclip_beats {clipId, markers?, snap?, retime?, every?, force?}`
  listens to a music clip (an audio clip, or a video's sound) and finds its tempo
  (BPM), a **steady beat grid** — the tempo's period, phased and fitted to the
  hits, so it doesn't drift over a song — and the drop, all in timeline seconds
  through the clip's in point and speed. On its own it only reports. Then, in one
  revision: `markers:true` puts a cyan marker on every beat (other markers stay, and a
  beat that already has one keeps it);
  `snap:true` (or `{tracks, maxShift}`) rolls each cut on the targeted video tracks
  to the nearest beat within half a beat — a roll, so nothing else moves and
  linked stems follow; a cut whose clips have no spare footage to reach the beat
  stays where it is, and the reply says how many; `retime:{track?, every?, from?}`
  lays a track's clips (default the lowest video track with clips) back to back
  on the beat, `every` beats each (1, 2, 4, 8 or 16; default 2), from the first
  beat at or after `from` (default the music's start), in their order — a clip
  whose footage runs out gets fewer beats, clips past the music keep their
  length, and one with less than a beat of footage refuses the whole re-cut.
  Locked clips are left alone by snap and refuse retime, unless `force:true`
  (only when the user asked). A version is kept before snap or retime; if saving it
  fails, the edit still goes ahead and the reply says so in a warning. A re-cut clip
  that gets shorter loses the keyframes past its new end, and its transitions are
  kept no longer than the clip, as with a trim. The music clip itself (and its linked
  stems) is never re-cut, even when it sits on the track being re-cut. Cuts land
  on whole frames. A clip with a speed ramp is refused: its music doesn't keep
  time on the timeline. `images:{mediaIds:[…], track?, every?, from?, minDur?, maxDur?}`
  is the pictures' way in: each picture takes `every` beats (default 1) of the
  grid in the order given, back to back on one video track (V1 by default) from
  the first beat — no overlap, no hole, the whole batch one revision. A locked
  track, more pictures than the grid holds, or a beat interval longer than
  `maxDur` refuses everything and writes nothing; a beat shorter than `minDur`
  (default 0.05 s) merges, so the picture takes the next beat too. `clipId` may
  be left out when `beats` already gives the grid as a list of timeline seconds
  (a beat found earlier, or one the user measured). In the editor: the
  Inspector's **Beats** section on an
  audio or video clip — **Find beats** shows the beat as ticks across the
  timeline and the BPM and drop below; then **Mark**, **Snap cuts**, and
  **Re-cut** a track every N beats (each one undo step).
- In the editor, each audio clip shows its **volume line** (yellow; dashed =
  after ducking): drag it to change the level, Ctrl/Cmd-click to add a keyframe,
  drag a point to move it, Alt-click or double-click to remove one. The corner
  **fade grips** drag a constant-power fade in or out. Both edit linked stems together.
- **Mono in the left ear (old projects)** — projects saved before mono files got a
  centred stem can have one at `pan: -1`, which exports with sound on the left only. A
  stem of a mono file on channel 0, at exactly −1, with no pan keyframes and no other stem
  in its link group, might be the program's old default or the streamer's choice (no
  `panAuto` then), so on open the editor asks once, in a toast that blocks nothing:
  centre them (one undo step) or keep them. Showing the question writes nothing; either
  answer sets `monoPanReviewed: true` in project.json (never the window's storage);
  a project with no such stem (and every stem's channel count known) is set quietly, by
  the editor or the next `montclip_patch_project`. Until then `montclip_status` warns;
  centre them (`updateClip set:{props:{pan:0}}`, then `setProject {monoPanReviewed:true}`)
  only when the user asks. The check after an export never reports these stems (no
  `panAuto`, so the streamer's): the open-project question is their only path.
- Use **gain** for "this clip is too quiet / loud", **volume keyframes** for
  shaping, **duck** for dipping under dialogue, the **track fader** to
  balance whole lanes (dialogue against the music bed), and a **bus** when
  several lanes need the same processing or one fader.

### Transcripts and text-based editing

MontClip turns the speech in a clip into **words with times**, so an edit can be
read, searched and cut like text. Transcription runs **on this computer, in the
editor's local server** (`asr-local.js`; MontClip #70, Deja 2026-11-03): ffmpeg reads
the file's sound, the silero VAD finds the speech, and sherpa-onnx-node 2.0.1 runs
the **Paraformer zh** model (`sherpa-onnx-paraformer-zh-2023-09-14`, int8, 232 MB) on
each stretch of it, with per-character times; the **CT-Transformer** model adds
punctuation when it is installed (optional, 76 MB). Nothing is sent anywhere.
A stretch of speech longer than 20.3 s is transcribed in pieces of at most 20 s, each
cut in the longest pause (about 0.2 s or more) 12 to 20 s into the piece
(`server/asr-split.js`, #388). With no pause there it is cut at 20 s and both pieces
read 0.3 s past the cut, so a piece is decoded for at most 20.6 s; at the seam a
word heard on both sides is kept once, and a word only one side heard is kept; but
two separate words there become one word if their times overlap, or if they are at
most 30 ms apart and one's text is the same as or contains the other's. The merged
word runs from the earlier start to the later end and keeps the fuller text, not the
text of whichever lasts longer: the one whose text contains the other's, otherwise
the one with more characters, otherwise the one that lasts longer, otherwise the
earlier one. The exception: when the later word starts no later than the word before
the earlier one, the merged word keeps the earlier one's text and start. Keeping the
fuller text leans toward extra characters that may not have been said (「好」 on the
left and 「好的」 on the right become 「好的」); it is chosen because the other way is sure
to drop a character, and what decides which text is right is the S3 listening
comparison. At a seam cut in a pause no words are merged, so a word there may appear
twice. Speech that never pauses for 55 s is also cut there by the VAD itself, with no
overlap. When a split segment of up to 60 s has a piece (at least 3 s of active
voice) that decodes fewer than 1.2 spoken characters per active-voice second (#445),
the segment is also decoded whole (without the trailing 0.5 s VAD pause tail on
mid-stream pause-ended segments) and whichever side has more spoken characters is
kept (`SPLIT.target` stays 20 s). Every word keeps its time in the file. A transcript made before stays as it
was until the file is transcribed again (`again:true`).

The model hears Mandarin, with English words mixed in. Chinese words are single
characters and read without spaces (`MontClipTranscribe.join`); English words keep
their spaces. On the europa benchmark (`~/asr-bench/RESULT.md`, measured there, not
here): FLEURS character error rate 3.33% on Chinese characters, 4-thread real-time
factor about 0.05. On the Win11 test machine (i7-11800H) a 10-minute recording took
about 15 s (decoding RTF 0.028). Singing is transcribed with many wrong characters, and long accompanied singing
passages may still miss individual characters when split into pieces rather than fed
whole to the speech model.

**Where the model comes from** (`desktop/asr-manifest.json` pins every file's
SHA-256 and size; a file that does not match is never used):

- the **完整版** package carries both models (`resources/asr/models`);
- otherwise the Transcript tab offers **Download** — the desktop main process asks
  first (size and sites), then fetches from hf-mirror.com (pinned commit), else the
  k2-fsa GitHub release, following redirects only to the hosts written in
  `desktop/main.js` (`ASR_HOSTS`). Downloads resume with HTTP Range from
  `asr-models/.partial/<sha256>.part`; a finished file is checked before it is renamed
  into place, and one that fails is deleted (`ASR_CHECK_FAILED`); a dropped
  connection or **Cancel download** keeps the part (`ASR_DOWNLOAD_INTERRUPTED`);
  too little disk space is said first (`ASR_NO_SPACE`) — or **Import
  from a USB drive or a file**: pick a folder; model files (and the official
  `.tar.bz2` archives) are recognised by their SHA-256, whatever their names.
  Downloaded and imported models live in the app's user data (`asr-models/`).

The first time the desktop app opens without a model, a **setup page** asks: transcribe
on this computer (download), or not now; it shows the download's states (downloading,
done, network gone, no room, a file that failed its check). Settings › Transcription
reopens it. The choice is kept by the main process (`asr-choice.json`).

The engine and the VAD are in every package. `GET /api/asr/status` says what is
there; without the model, transcribing answers `ASR_MODEL_MISSING` and downloads
nothing.

**One transcript per file**, kept by the server in `analysis/transcripts/`:
`{v, src, model, language, duration, created, words:[[text, start, end], …]}`,
times in seconds of the file. Like a proxy it belongs to the file's size and
modification time, so a replaced or re-rendered file has none until it is
transcribed again. It is not stored in `project.json`, so it never bloats the
timeline, and every clip and sequence that uses the file reads the same one.

**On the timeline** a clip shows the words its window of the file holds, placed
through its `in` point and `speed` (a word counts when its middle is inside the
clip). A clip with a speed ramp is left out, and so are disabled clips and pictures
whose sound is off.

**Cutting words** extracts on the targeted tracks, from just before the first word
to just before the word after the last one: the pause after the cut goes too, the
pause before it stays. Cuts land on whole frames, never in a neighbouring word or
past the clip. Several cuts go last first, as one undo step (one revision for an
agent): later material moves up, linked stems stay in step, and locked clips stay
put — **lock the music bed first** if it should keep running under the tightened
edit. Find matches whole words and ignores case, accents, punctuation and spacing:
"ai powered" finds "A.I.-powered", and "cat" doesn't find "category".

In the editor, the **Transcript** tab beside the Inspector:

- The model line says whether the speech model is ready, with **Download** and
  **Import from a USB drive or a file** when it is not (and **Download the
  punctuation model** when only that is missing).
- **Transcribe** works on the selected clips' files, else on every file on the
  timeline that has no transcript yet. Progress shows below, with **Cancel**.
- The timeline's words, in paragraphs with timecodes. Click a word to go there;
  the word under the playhead is underlined and followed while playing. ⇧-click or
  drag to select a run of words, then press **Delete** (or **Cut**) to extract it.
- **Find words** marks every match, Enter steps through them, and **Cut N**
  extracts them all. **Copy** copies the text with its timecodes.

**Agents** use `montclip_transcribe`. It transcribes through an open editor tab
(else headless Chrome / Edge), which asks the local server:

- `{}` transcribes every clip with sound that has no transcript yet, then returns
  the timeline's words as timed lines: `[0:12.08] 打开演示，不用安装。`
  `clipIds` limits it to some clips; `from` / `to` limit the time (the reply stops
  at 300 lines); `mediaIds` reads whole files in file seconds instead.
- `again:true` transcribes again. (`model` is `paraformer-zh`, `language` is `zh`.)
- When the speech model is not installed the reply says so: tell the user to
  download or import it in the Transcript tab; never fetch it yourself.
- `find:"phrase"` (or a list) reports each place it is said, with its span, the words
  around it and how much cutting them would remove; `cut:true` extracts them
  (`tracks` and `force` as for `montclip_silence`). A version of the project is kept
  before the cut. A Chinese phrase matches any run of characters.

The model writes clean text: it often leaves out fillers and false starts, so find
those by ear (`montclip_silence` for the pauses), not by text. Character times are
good to about a tenth of a second; listen to a cut that matters, or check it with
`montclip_frame`.

### Captions

**Ordered sentence/range proposals (MontClip development)**

`montclip_captions` accepts `keepIds` in user order, or `keepRanges` as an ordered
array of `{from,to}` half-open timeline intervals in seconds. Both require the
exact `baseRevision` and must be separate from import/export/remove. Applying
reuses the native trimming engine across tracks in one revision; locks refuse.
Nested/parented clips, speed ramps and unsupported short media intersections
refuse rather than approximate. A boundary within half a frame (at least 1.5 ms) counts as the
same boundary: a range that is exactly a sentence is not reported as truncated, and a media overlap
that small (rounding, e.g. a range taken from a millisecond-rounded caption) is dropped, not refused.
The editor's sentence dialog previews a plan and applies it in one undo step, in the interface
language. These are development features, not M0 package acceptance.

Boundary captions retain their whole text and use the intersection display time.
`props.captionSource` records source caption ID, original/intersection/output
intervals, segment index and truncation. `captionOmissions` stores positive
intersections that round to zero milliseconds; no fake 1ms cue is emitted.
`montclip_captions {export:"mapping"}` writes a separate JSON source/output map
with caption provenance; SRT stays standard. Ordinary editing may change current
clip positions, so mapping output times are read from the current clips.



Captions are made from a transcript (see "Transcripts and text-based editing"):
the timeline's words are grouped into captions, and each caption is an ordinary
**text clip** with `wordTimes` (each word's start and end), so its animation follows
the speech word by word, and `caption: true`, so captions can be found, replaced
and exported as a group. Because they are text clips they render the same way in
preview and export (burned into the picture), and the Inspector restyles them like
any title.

| style | look |
|---|---|
| `subtitle` (default) | plain text on a dark bar, low on the frame, up to two lines |
| `karaoke` | bold outlined text; each word lights up as it is said |
| `highlight` | big uppercase outlined words, the one being said in a colour (`highlightColor`) — the short-video look; up to five words |
| `pop` | one to three big words at a time, each popping in as it is said |

A new caption starts at a pause of 0.6 s or more, after a sentence, after a comma
once it has three words, or when it would run too long (lines, words or seconds).
Lines are broken by weighted CJK/ASCII/Emoji display width (`maxWeightedWidth`,
default `18.0`: CJK Hanzi, fullwidth punctuation/symbols and Emoji count as `1.0`,
ASCII letters, digits, spaces and punctuation count as `0.5`): ① sentence/clause
punctuation and speech pauses break first; ② lines exceeding `18.0` back off to
the nearest word or whitespace boundary without splitting English words or numbers;
③ extreme unbroken single tokens wrap on full Unicode codepoint/grapheme boundaries
without splitting UTF-16 surrogate pairs. Each caption stays about a quarter of a
second after its last word, never into the next one, and starts and ends on whole
frames. Editing a caption's text without providing matching `words` clears stale
`words` / `wordTimes` anchors and degrades speech-driven caption animation to whole-cue
display over `[start, start + duration]`.

They go on the video lane captions are already on; otherwise on the top video
lane when nothing is there while they run, else on a new lane above it. Making
captions again **replaces** the ones there. Make them **after the cutting is done**:
a cut through a caption shortens it but doesn't re-time its words, so make them
again after you change the edit. The editor says so for a moment whenever an edit shortens a caption.

In the editor, the **Captions** row of the **Transcript** tab: pick a style, then
**Add captions** (one undo step). **SRT** and **VTT** download the timeline's
captions as a subtitle file; **Import…** places the captions of an SRT or WebVTT
file instead, re-broken to the style's line length. Imported subtitles have only
sentence timestamps: they carry no `wordTimes`, and word animations are disabled
instead of inventing alignment. Real transcript word timestamps enable word
animation. Select a caption to restyle it in the Inspector: the **Highlight**
colour sits under **Animation**, and a note says its words follow the speech.

**Agents** use `montclip_captions`:

- `{}` or `{style:"highlight"}` makes captions from every clip with sound
  (transcribing what has no transcript yet, as `montclip_transcribe` does), and
  answers with where they went and the first few. `clipIds`, `from` / `to` limit
  it; `lines`, `words`, `maxWeightedWidth` (default `18.0`, finite positive number)
  and `size` (a scale on the style's size) adjust it;
  `track` picks the lane; `replace:false` keeps the captions already there.
- `{export:"srt"}` or `{export:"vtt"}` writes the captions that show (not disabled,
  not on a disabled track) to `exports/<project name>.srt` or `.vtt`, adding a number
  when that name is taken (`<project name> 2.srt`), and returns the path: use that one.
- `{import:"<path to .srt or .vtt>"}` places a file's captions (the file's text
  works too).
- `{remove:true}` deletes every caption clip. Locked captions are left alone and
  refuse the call unless `force:true`.
- Check one with `montclip_frame {time}` while a word is being said. Restyle them
  all with `updateClip` (e.g. `props:{highlightColor:"#22d3ee", y:500}`) on each
  caption id from the compact view, which lists a caption as
  `[5 words timed to speech]` instead of its times.

### Color

A clip's color grade lives in `props.grade` on any video, image, svg or
adjustment clip (an adjustment layer grades everything below it). It runs on
the GPU (WebGL2; CPU fallback) **before** the clip is composited, in preview and
export alike, so it comes before the Filter / color sliders and presets, which
still apply on top. In the editor: the **Color** workspace (top bar) shows
scopes beside the program monitor and the **Color** tab beside the Inspector
has the wheels and sliders for the selected clip.

The grade is sparse: only keys that differ from neutral are stored.

| key | neutral | range | does |
|---|---|---|---|
| `exposure` | 0 | −5…5 | stops, in linear light |
| `temp` · `tint` | 0 | −100…100 | white balance in linear light: temp > 0 warmer, tint > 0 magenta (±100 ≈ ±1 stop per channel) |
| `lift` · `gamma` · `gain` · `offset` | [0,0,0,0] | each −1…1 | colour wheels, `[r, g, b, master]`; a channel's amount is its own value + master. offset adds, lift raises blacks keeping white (`x + l·(1−x)`), gain multiplies (`x·(1+g)`), gamma bends mids (`x^(1/2^γ)`, > 0 brighter) |
| `contrast` · `pivot` | 1 · 0.435 | 0…3 · 0.05…0.95 | log-style contrast `pivot·(x/pivot)^c` — blacks never crush |
| `blacks` `shadows` `midtones` `highlights` `whites` | 0 | −100…100 | tone bands on luma, darkest → brightest (smooth, overlapping) |
| `lowSoft` · `highSoft` | 0 | 0…100 | soft rolloff into black / white instead of a hard clip |
| `saturation` | 100 | 0…200 | around Rec.709 luma |
| `curves` | — | `{y?, r?, g?, b?}` | tone curves, each `[[x, y], …]` on 0…1 (see Curves below) |
| `hueHue` · `hueSat` · `hueLuma` · `satLuma` | — | `[[x, value], …]` | hue / saturation curves (see Curves below) |
| `layers` | — | up to 8 | secondaries: grades limited by a qualifier and / or a mask (see Layers below) |
| `on` | true | — | `false` bypasses the grade without losing it |

Order: exposure + white balance → offset → lift → gain → gamma → contrast →
tone bands → rolloff → saturation → curves (luma, then R G B) → hue curves →
layers, in order.

**Curves.** Point lists drawn through a smooth curve that never overshoots
(monotone cubic) — at most 24 points each.

| key | x | value | neutral | does |
|---|---|---|---|---|
| `curves.y` | level 0…1 | level 0…1 | the diagonal | luma curve: brightness only, the colour is kept |
| `curves.r` / `.g` / `.b` | level 0…1 | level 0…1 | the diagonal | one channel |
| `hueHue` | hue 0…360° | shift −180…180° | 0 | rotate one hue toward another |
| `hueSat` | hue 0…360° | factor 0…2 | 1 | saturate / desaturate one hue (0 = grey) |
| `hueLuma` | hue 0…360° | −0.5…0.5 | 0 | brighten / darken one hue (scaled by its saturation, so greys never move) |
| `satLuma` | saturation 0…1 | −0.5…0.5 | 0 | brighten / darken by how saturated a pixel is |

Tone curves get `[0, 0]` and `[1, 1]` added when missing, so
`curves:{y:[[0.25, 0.2], [0.75, 0.8]]}` is a gentle S. Hue curves wrap around
360°, and **a hue curve with one point is a band**: that value at the hue,
easing back to neutral 40° either side — `hueSat:[[220, 0.6]]` mutes blues
only. Hues: red 0, yellow 60, green 120, cyan 180, blue 240, magenta 300;
skin sits near 20–30. A curve equal to neutral is dropped.

In the editor the **Curves** section of the Color tab edits them: tabs for
Curves (Y / R / G / B) and the four hue curves; click to add a point on the
curve, drag to move it, double-click to remove it, **Pick** then click the
monitor to mark that colour's level or hue on the curve (new points snap to
the mark), **Reset** clears the curve shown.

**Layers (secondaries).** Each layer is a grade of its own — any keys above
except `layers` — mixed into the picture where its **matte** says:
matte = qualifier × mask (either may be left out; with neither, the layer
grades the whole frame). Layers run after the primary grade, in order, and
each one's qualifier looks at the picture as it reaches that layer.

```jsonc
"layers": [
  { "name": "Skin", "qualifier": { "hue": [25, 40, 20], "sat": [0.15, 0.7, 0.1] },
    "saturation": 90, "hueHue": [[25, -4]] },
  { "name": "Vignette", "mask": { "shape": "ellipse", "x": 0.5, "y": 0.5, "w": 0.8, "h": 0.9, "feather": 0.25, "invert": true },
    "exposure": -0.6 }
]
```

| key | does |
|---|---|
| `name` · `on` | a label; `on:false` turns the layer off |
| `qualifier.hue` | `[centre°, width°, soft°]` — hues within ±width/2 of the centre, easing out over `soft`; wraps through red. Greys carry no hue, so a hue range leaves them out |
| `qualifier.sat` · `qualifier.luma` | `[low, high, soft]` on 0…1 — saturation (HSV) / Rec.709 luma between low and high |
| `qualifier.invert` | select everything else |
| `mask.shape` | `ellipse` · `rect` · `poly` · `bezier` (or `freehand` with a `stroke`, fitted into a bezier — see "Masks") |
| `mask.x` · `mask.y` | centre, as fractions of the clip's picture (0…1, y down) |
| `mask.w` · `mask.h` | size, fractions of the picture's width / height (ellipse, rect) |
| `mask.rotation` | degrees, clockwise |
| `mask.feather` | soft edge, a fraction of the picture's height (0…0.5), centred on the outline |
| `mask.points` | poly: 3–16 `[dx, dy]` corners around `x, y` (fractions of width / height); bezier: 3–24 anchors `[dx, dy]` or `[dx, dy, inX, inY, outX, outY]` with curve handles |
| `mask.invert` | grade outside the shape |
| `mask.keys` | animate it: `[{t, x?, y?, w?, h?, rotation?, feather?, ease?}]`, `t` in seconds from the clip's start; each param eases between the keys that set it (`ease` on the arriving key, as for clip keyframes) |

Masks live in the clip's own picture, so they follow the clip when it is
moved, scaled, rotated, cropped or flipped. On an adjustment layer they are
fractions of the canvas.

In the editor the strip under **Copy / Paste** lists **Primary** and the
layers; **+ Layer** adds one. With a layer picked, the wheels, sliders and
curves edit that layer, and three more sections appear: the layer's name,
**On**, **Matte** (the monitor shows what it selects, white = graded), ↑ ↓ to
reorder, **Delete**; **Qualifier** — **Pick** then click a colour in the
monitor to select its hue, saturation and luma, then tune the ranges; and
**Mask** — pick a shape and drag it on the monitor (inside moves it, the
handles resize it, the knob rotates it, Shift snaps to 15°; on a poly or
bezier, Ctrl-click adds a point and double-click removes one), or **Draw** a
free-hand outline on the monitor (it becomes a bezier). **◆ Key** keys the
shape at the playhead; once it has keys, every change to the shape keys.

**Wheel colours.** A wheel's `r, g, b` normally carry no brightness: they are a
point on the vectorscope's Cb / Cr plane, so pushing a wheel toward a colour
moves the picture's trace toward that colour's target. To tint shadows teal by
about 0.03: `lift: [-0.034, 0.008, 0.012, 0]` (r = 1.5748·Cr, g = −0.1873·Cb −
0.4681·Cr, b = 1.8556·Cb, with Cb = 0.0065, Cr = −0.0216 here). Small values go a
long way — ±0.02…0.05 on lift and offset, ±0.05…0.15 on gamma and gain.

**Agents** set a grade with the patch op `setGrade` and check it with
`montclip_scopes`:

- `{op:"setGrade", id:"c_a", grade:{exposure:0.3, temp:-15, contrast:1.15}}` — merges
  into the clip's grade key by key; `null` on a key resets it; `replace:true`
  starts from neutral; `grade:null` clears it; `ids:[…]` grades several clips
  at once. `curves` merges per channel: `grade:{curves:{r:[[0.5, 0.55]]}}`
  keeps the other channels, `curves:{y:null}` removes the luma curve. `layers`
  replaces the whole layer list. Unknown keys or bad values refuse the whole patch. Locks apply
  (`force:true` as elsewhere).
- `{op:"setGradeLayer", id, layer, set:{…}}` edits one layer: `layer` is an
  index (0 = first) or a name. A name that isn't there yet — or the index one
  past the end — adds a layer. `set` takes any layer key and merges like
  `setGrade`; `qualifier` and `mask` also merge key by key (`mask:{x:0.6}`
  moves it, `qualifier:{luma:null}` drops the luma range). `replace:true`
  starts the layer from scratch (keeping its name), `remove:true` deletes it.
  `ids:[…]` works too.
- `montclip_scopes {time}` renders the graded frame at `time` (default: the
  playhead) exactly as export would — an open editor tab, else headless — and
  returns numbers: luma min / 1st percentile / median / mean / 99th percentile /
  max (0–1), the % of pixels at pure black and pure white, mean R/G/B, average
  saturation, and the midtones' colour cast (hue name, hue angle, strength;
  "neutral" below 0.01), plus the clips on screen and their grades. With an
  `exportFrame` it measures the delivered crop.
- `montclip_scopes {time, matte:{clip, layer}}` also measures what one layer
  selects: the matte's coverage (% of that clip's own picture, measured
  alone — other clips and adjustment layers don't count) and the levels, mean
  RGB, saturation and cast of the selected pixels after grading. A coverage
  near 0 means the qualifier or mask misses; check it before trusting a
  secondary.

Reading the numbers: a normally exposed shot has its median near 0.35–0.5;
`whitePct` above ~1 means clipped highlights (lower `highlights` / `whites`, or
add `highSoft`); `blackPct` above ~2 means crushed shadows. A cast strength
above ~0.03 on a scene that should be neutral wants white balance: move `temp`
against the cast (orange / yellow → lower temp; blue / cyan → raise it) and
`tint` against green / magenta, then measure again.

Secondary workflow: grade the whole shot first (primary), then add a layer
for the one thing that needs its own correction — e.g. skin:
`{op:"setGradeLayer", id, layer:"Skin", set:{qualifier:{hue:[25, 40, 20], sat:[0.12, 0.7, 0.1]}, saturation:92}}`,
then `montclip_scopes {matte:{clip:id, layer:0}}` — expect a coverage that
matches how much of the frame is skin and a cast near orange (hue ~25–35°).
A sky: `qualifier:{hue:[210, 50, 25], luma:[0.45, 1, 0.1]}` with `hueSat:[[210, 1.25]]`.
A vignette or a relight: a feathered ellipse `mask` with `invert:true` and
`exposure:-0.5`, or without `invert` and `exposure:+0.3` on a face; give it
`keys` to follow a move.

Workflow for matching shots: grade the hero shot, measure it, then grade every
other shot of the scene until its median and cast land near the hero's. In the
editor, **Copy** / **Paste** on the Color tab pastes one clip's grade onto every
selected clip.

### Masks

A clip's masks cut what it shows: only the parts the masks keep reach the
frame, so a clip can be isolated, revealed or cut through, and anything under
it shows in the gaps. They live in `props.masks` on any video, image, svg,
text or adjustment clip. On an adjustment layer they limit where its effects
and grade apply. They run in preview and export alike. The clip draws as usual,
the masks cut it, and then its `opacity` and `blend` composite it.

**Privacy:** masks and blur are compositing effects, not a privacy guarantee.
A blurred duplicate over a sharp original can reveal the original through
partial alpha, including blur near the picture boundary even with zero mask
feather. Increasing blur can make this worse. Feather, reduced opacity and
blend modes can also expose layers underneath. Do not automatically cut holes
in lower tracks: that changes legitimate compositions.

For sensitive content, use a fully opaque, hard-edged solid shape above every
copy of the content, with normal blend, opacity 1, no blur, feather or fade,
and extra coverage around all edges. Shape item x/y are centres in pixels
relative to the canvas centre (unlike mask fractions). For a 320×180 canvas,
this covers canvas pixels x=0…96, y=0…42:
`{kind:"shape", track:"V3", start:0, duration:1, props:{opacity:1, blend:"normal", shapes:[{type:"rect", x:-112, y:-69, w:96, h:42, radius:0, fill:"#000000"}]}}`.
V3 must actually be above every relevant layer; extend the time range to cover
every sensitive frame. Reposition/animate the cover after crop, movement,
scaling or reframing. Inspect every frame in preview and in the decoded final
export, including cuts and edges. Tracking confidence is not privacy evidence.
Neither a blur strength nor an unverified mosaic setting guarantees unreadable
text. See `dev/reference/privacy-cover.md` for the synthetic test and its limits.
This is an agent recipe, not an accepted end-to-end button workflow. The ordinary
shape button is not a privacy preset: set square corners (`radius:0`), and do
not assume its default track, duration or geometry covers the sensitive content.
Manual precise placement, motion following, independent fill-change undo and
Cindy visible-window operation have not been validated by this recipe test.

```jsonc
"masks": [
  { "name": "Subject", "shape": "ellipse", "x": 0.52, "y": 0.45, "w": 0.4, "h": 0.7, "feather": 40 },
  { "name": "Hole", "shape": "rect", "mode": "subtract", "x": 0.6, "y": 0.4, "w": 0.1, "h": 0.1 },
  { "shape": "bezier", "x": 0.3, "y": 0.7, "expand": 8,
    "points": [[0, -0.1], [0.12, 0.08, 0, -0.05, 0, 0.05], [-0.12, 0.08]],
    "keys": [{ "t": 0, "x": 0.3 }, { "t": 2, "x": 0.6, "ease": "linear" }] }
]
```

| key | default | does |
|---|---|---|
| `shape` | — | `rect` · `ellipse` · `bezier` (write `freehand` with a `stroke` to have one drawn for you) |
| `x` · `y` | 0.5 | the mask's **centre**, 0…1 of the clip's picture — for video / image / svg / comp the picture left after the crop (origin its top-left corner, y down); see "Mask and crop coordinates" below |
| `w` · `h` | 0.5 | size, fractions of that picture's width / height (rect, ellipse) |
| `points` | — | bezier: 3–64 anchors around `x, y`, each `[dx, dy]` (a corner) or `[dx, dy, inX, inY, outX, outY]` (with curve handles relative to the anchor), all fractions of the picture's width / height |
| `stroke` | — | freehand only: `[[u, v], …]` picture fractions along an outline; it is simplified and stored as an editable `bezier` |
| `scale` · `rotation` | 1 · 0 | about the mask's centre (`x`, `y`); degrees clockwise |
| `mode` | `add` | how this mask combines with the ones before it: `add` · `subtract` · `intersect` · `difference` |
| `invert` | false | use everything outside the shape |
| `opacity` | 1 | 0…1, how strongly this mask counts |
| `feather` | 0 | soft edge, project pixels, centred on the outline |
| `expand` | 0 | grow (+) or shrink (−) the outline, project pixels |
| `name` · `on` | — | a label; `on:false` turns the mask off |
| `keys` | — | animate it: `[{t, x?, y?, w?, h?, scale?, rotation?, feather?, expand?, opacity?, points?, ease?}]`, `t` in seconds from the clip's start; each param eases between the keys that set it (`ease` on the arriving key, as for clip keyframes). `points` keys morph the outline and need the shape's point count |

Masks combine bottom-up (first in the list first). The first one starts from
nothing when it adds and from the whole picture otherwise, so a lone
`subtract` cuts a hole in a full picture. At most 8 masks per clip.

**Mask and crop coordinates** (measured, and locked by `test/render-geometry.test.js`
on the `montclip_frame {time}` still and on a real export):

| | origin and units | measured on |
|---|---|---|
| `cropL` `cropR` `cropT` `cropB` | percent (0…95) trimmed off each edge | the source file's **whole encoded frame**, padding included |
| mask `x`, `y` | the mask's **centre**, 0…1, origin top-left, y down | the picture **left after the crop** (video, image, svg, comp) · the text block (text) · the canvas (adjustment layer) |
| mask `w`, `h` | 0…1 of that picture's width / height | the same picture |
| mask `feather`, `expand` | project pixels | — |

Order, for a video / image / svg / comp clip: the crop is cut out of the source
frame; what is left is fitted to the canvas (`fit`) and scaled (`scale`); the
masks cut that picture in its own box; then rotation, flips and `x` / `y` (and
their keyframes, at the clip's own speed) move the picture **and its masks
together**. So a mask follows a push-in, a move or a zoom with no keys of its
own. Changing the crop changes the picture the fractions refer to: a mask at
`x: 0.5` stays in the middle of whatever the crop keeps. With `fit: "cover"`
the picture runs past the canvas and the fractions still span the whole
picture, the hidden part included.

**Where the numbers come from.** Mask and crop numbers are never canvas
positions. Read them off the **source**, not the timeline:
`montclip_frame {path, t}` (the clip's `in` + seconds into it × `speed`), and
divide a pixel position by that image's own width and height — that gives
`u_frame`, `v_frame` on the whole frame (what crop uses). For a mask on a
cropped clip, turn it into the picture's fractions:
`x = (u_frame − cropL/100) / (1 − cropL/100 − cropR/100)`, and `y` the same
with `cropT` / `cropB`. A file can carry padding in its frame — a screen
recording whose picture fills only part of 1920×1080, black bars, a
pillarboxed phone video — and the padding counts as part of the frame: crop
it off first (e.g. `cropR: 20, cropB: 20` for a recording that fills the
top-left 80 %), then the mask fractions are of the real picture. A
`montclip_frame {time}` still shows the composed timeline (zoomed, moved,
cropped); its reply gives the image size and the frame size. Check a mask with
`montclip_scopes {time, mask:{clip}}` or `montclip_frame {time}`.

In the editor, the **Masks** section of the Inspector has **+ Rect**,
**+ Ellipse**, **Pen** (click points on the monitor, drag while placing one to
pull curve handles, click the first point or press Enter to close) and
**Draw** (drag a free-hand outline). **Matte** shows the clip's matte in the
monitor (white = visible). Pick a mask's chip to edit it: mode, **Invert**,
the sliders, ↑ ↓ to reorder, **Copy**, **Delete**, and on the monitor, drag
inside to move it, the edge handles to resize it and the knob to rotate it
(Shift snaps to 15°). On a bezier, drag a point to move it, drag its handles
to curve it (Alt breaks the pair), Alt-drag a point to pull fresh handles,
Ctrl-click the outline to add a point, and double-click a point to remove
it. **◆ Key** keys the whole mask at the playhead; once it has keys, every
change keys. Esc steps back (point, then mask).

**Agents** edit masks with patch ops:

- `{op:"setMask", id, set:{shape:"ellipse", x:0.5, y:0.45, w:0.4, h:0.7, feather:40}}`
  adds a mask (no `mask`, an index one past the end or a new name adds one; a
  new mask needs `shape`). `{op:"setMask", id, mask:"Subject", set:{x:0.6}}`
  edits one, by index (0 = first) or name, merging key by key (`null` resets a
  key). `replace:true` starts it over, keeping its name. `ids:[…]` edits several clips.
- A drawn outline: `set:{shape:"freehand", stroke:[[0.4, 0.3], [0.6, 0.32], …]}`.
  It is stored as an editable bezier.
- `{op:"setMaskKeys", id, mask, keys:[{t:0, x:0.3}, {t:2, x:0.7}]}` animates
  one (`keys:null` stops it); `{op:"removeMask", id, mask}` deletes one.
- `props.masks` written through `addClip` / `updateClip` is validated the same
  way. Bad keys, shapes or values refuse the whole patch. Locks apply
  (`force:true` as elsewhere).
- `montclip_scopes {time, mask:{clip}}` measures them: the % of the clip's
  picture its masks keep (the feathered matte, measured alone) and the % of
  the frame the masked clip covers. The compact project view lists each
  clip's masks as `[2 masks: ellipse feather 40, rect subtract]`.

Recipes: **spotlight** — a feathered ellipse on the clip; **split screen** —
two clips on V1 / V2, a `rect` on the top one covering its half; **cut a
logo out of the background** — a bezier around it, `feather` 2–4;
**reveal** — a rect whose `w` (or `x`) keys from 0 to full; **effects only
on the face** — an adjustment layer with a feathered ellipse, keyed to follow
it; **vignette through an adjustment layer** — an inverted ellipse with
`feather:200` and the layer's `brightness` down.

### Track mattes and blending

A **track matte** cuts a clip with the picture on another track: where that
picture is opaque (alpha) or bright (luma), the clip shows. Set it on the
clip being cut, the fill:

| prop | does |
|---|---|
| `matte` | `alpha` · `alpha-inverted` · `luma` · `luma-inverted`. Alpha keeps the clip where the matte's pixels are opaque, luma where they are bright (white = shows, black = gone, Rec. 709 weights). The inverted modes keep the opposite |
| `matteTrack` | the video track the matte comes from. Default: the video track directly above the clip (V2 for a clip on V1) |

The matte track does not draw into the frame while a clip on screen uses it;
it only cuts. Its clips keep their own transform, keyframes, opacity, masks
and effects, so the matte can move, scale and animate on its own. When the
matte track has nothing at that moment, `alpha` / `luma` show nothing of the
clip and the inverted modes show all of it. Track mattes and masks combine:
the matte cuts the clip, then its masks cut what is left, then `opacity` and
`blend` composite it. A clip used as a matte is drawn without its own track
matte. Audio clips take neither.

`blend` is how a clip lays over what is under it: `normal` · `multiply` ·
`screen` · `overlay` · `darken` · `lighten` · `color-dodge` · `color-burn` ·
`hard-light` · `soft-light` · `difference` · `exclusion` · `hue` ·
`saturation` · `color` · `luminosity` · `lighter` (add). Blending happens after
masks and mattes, so a masked clip only blends where it is kept.

In the editor, **Track matte** and **Matte track** sit under **Blend** in the
Inspector's Transform section (the Adjustment layer section for an adjustment
layer). The timeline marks a clip with a track matte ◐ and shows the clips
that serve as its matte hatched, labelled **Matte**.

**Agents:** `{op:"setMatte", id, matte:"luma"}` (or `ids:[…]`; `track:"V3"`
picks the matte track, `track:null` goes back to the one above;
`matte:null` removes it). `blend`, `matte` and `matteTrack` written through
`addClip` / `updateClip` are validated too. `montclip_scopes` lists each clip
on screen with its `matte` (e.g. `luma from V2`), `blend`, and whether it is a
matte itself.

Recipes: **text filled with video** — the text on V2, the video on V1 with
`matte:"alpha"`; **a shape reveal** — an svg or a masked solid on V2 whose
scale keys up, the shot on V1 with `matte:"alpha"`; **light leaks / film
burn** on V2 with `blend:"screen"`; **a grade only in the bright areas** — an
adjustment layer with `matte:"luma"` over a copy of the shot;
**a cut-out through a texture** — `luma-inverted` against a black-and-white
texture.

### Tracking

Motion tracking follows something in a video clip frame by frame: a corner, a
logo, a face, a sign. The result is a **track** stored on the clip, and masks
and other clips **follow** it by having it written into their keys. Rendering
never reads a track, so a followed mask or title renders and exports exactly
like a hand-keyed one, and you can edit its keys afterwards.

```jsonc
"tracks": [
  { "name": "Logo", "kind": "point", "w": 0.08, "h": 0.14,
    "samples": [[0, 0.31, 0.42, 1, 0, 1], [0.0333, 0.312, 0.421, 1, 0, 0.98]] }
]
```

| key | does |
|---|---|
| `name` | how masks, clips and agents refer to it (default `Track n`, or the mask's name) |
| `kind` | `point` (position) or `box` (position, size and rotation were followed) |
| `w` · `h` | the region that was matched, fractions of the clip's picture |
| `samples` | one per frame: `[t, x, y, s, r, q]`. `t` is seconds from the clip's start, `x, y` is the centre (fractions of the picture, like masks), `s` is the scale and `r` the rotation (°) relative to the first sample, `q` is the match quality 0…1 |

The tracker matches a small greyscale template of the region (normalized
cross-correlation, sub-pixel, optionally over scale and rotation) and keeps
the template fresh while anchoring it to the first frame so it does not
drift. It stops where the match quality drops below 0.45 (the region was
covered, left the frame or changed too much) and keeps what it tracked up to
there. Pick regions with detail: corners, text, edges. Flat sky or a blank
wall can't be tracked. A track without scale follows position only: if the
thing grows, shrinks or turns noticeably, turn on Scale / Rotate (`scale` /
`rotation`), or the match fades and the track stops early. Tracks are stored in clip time, so they move with the clip and follow
trims and splits (re-track after changing its speed).

In the editor:

- **Mask tracking.** Select a mask on a video clip. Under its mode row,
  **◀ Back** and **On ▶** follow what the mask covers from the playhead to
  the clip's start or end, and key the mask's `x` / `y`. Turn on **Scale**
  and **Rotate** to key those too. The keys are linear and simplified (a key
  only where the motion turns, within ~1.5 px). Keys the mask had in that range lose their
  position and keep everything else.
- **Point tracking.** The Inspector's **Tracking** section (video clips):
  **+ Track point**, then click the spot on the monitor. It tracks from the
  playhead to the clip's end. **Region** sets the matched area (% of the
  picture's width). Pick a track's chip to see its path and region on the
  monitor, **◀ Track back** / **Track on ▶** to extend it from the playhead,
  and **Delete** it.
- **Attach a clip.** With a track picked, choose a clip in **Attach**
  (any visual clip that overlaps it in time) and press **Attach to the track**. The clip
  gets `x` / `y` keyframes (plus `scale` / `rotation` with those toggles on)
  that ride on the track and keep it where it is at the playhead. Stickers,
  titles, a blur box or a highlight then stay pinned to the moving thing.
- Tracking runs from a private copy of the video, so the monitor does not
  move. Progress shows in the Inspector, and **Esc** stops it and keeps what
  it has. Each finished track is one undo step.

**Agents:** `montclip_track` runs the tracker in the editor (an open tab, else
headless Chrome / Edge) and saves the result:

- `{clip, point:{x:0.62, y:0.4}, at:12}` follows a spot from `at` to the
  clip's end. `region:{x, y, w, h}` gives the area instead, `size` sets a
  point's region (default 0.08 of the width), `direction:"backward"|"both"`
  and `to` (timeline seconds) set the range, and `scale` / `rotation` follow
  those too.
- `apply:{mask:"Face"}` bakes the result into that mask's keys. Leave out
  `point` / `region` and the mask's own outline is what gets followed.
- `apply:{clip:"c_sticker", scale?, rotation?, at?}` pins another clip to
  the track.
- `name` names the track. Passing an existing name with `apply` and no
  region re-applies the stored track without tracking again.
- The reply gives the range, the match quality (min / mean; ≥ 0.8 is solid),
  where it was lost, and what was keyed.
- `{op:"removeTrack", id, track}` deletes a stored track; what followed it
  keeps its keys. The compact project view lists tracks as
  `[tracks: "Logo" point 0.00–4.20 s (127 samples)]`, never their samples.

Recipes: **a title that follows a car** — track a point on the car, attach
the title; **a tracked artistic blur (not privacy redaction)** — an ellipse
mask on a blurred copy of the shot on the track above, then
`apply:{mask:"Effect"}`; for sensitive content use the opaque-cover procedure
in Masks and check every exported frame; **a screen replacement** —
track the screen with Scale and Rotate on and attach the new picture, cropped
to fit; **a highlight that stays on a UI element** in a screen recording —
track the button, attach a rect svg.

### Shapes, nulls and parenting

Motion graphics are built from three pieces: **shape layers** (vector shapes
drawn by the editor, crisp at any size), **null objects** (invisible layers that
carry a transform) and **parenting** (a clip moves, turns and scales with
another clip). Every visual clip also has an **anchor point**. All of it runs
the same in preview and export.

**Shape layers.** A clip with `kind:"shape"` (no `mediaId`) draws
`props.shapes`, a list drawn bottom-up (first = bottom):

```jsonc
{ "id": "c_lt", "kind": "shape", "mediaId": null, "track": "V2", "start": 0, "duration": 5,
  "props": { "x": -300, "y": 220, "shapes": [
    { "type": "rect", "name": "Bar", "w": 520, "h": 90, "radius": 12, "fill": "#ffd166",
      "keys": [ { "t": 0, "w": 0 }, { "t": 0.6, "w": 520, "ease": "ease-out" } ] },
    { "type": "line", "y": 60, "points": [[-260, 0], [260, 0]], "stroke": "#ffffff", "strokeWidth": 6,
      "keys": [ { "t": 0.3, "trimEnd": 0 }, { "t": 1.1, "trimEnd": 100 } ] },
    { "type": "group", "x": 300, "items": [
      { "type": "star", "sides": 5, "inner": 0.45, "w": 80, "h": 80, "fill": "#ff7ac8" },
      { "type": "ellipse", "w": 120, "h": 120, "fill": "none", "stroke": "#ff7ac8", "strokeWidth": 4 } ],
      "keys": [ { "t": 0, "rotation": 0 }, { "t": 5, "rotation": 360, "ease": "linear" } ] }
  ] } }
```

| key | default | does |
|---|---|---|
| `type` | `rect` | `rect` · `ellipse` · `polygon` · `star` · `line` · `path` · `group` |
| `x` · `y` | 0 | position in layer px, from the layer's origin (the clip's `x`/`y`, y down) |
| `rotation` · `scale` · `opacity` | 0 · 1 · 1 | about the item's own `x, y` |
| `w` · `h` | 200 | size, px (rect, ellipse, polygon, star) |
| `radius` | 0 | rect corner radius, px |
| `sides` · `inner` | 6 / 5 · 0.5 | polygon / star point count (3–64); a star's inner radius as a fraction of the outer |
| `points` | — | line: exactly 2 · path: 2–128 points `[x, y]` or `[x, y, inX, inY, outX, outY]` (curve handles relative to the point), px around the item's `x, y` |
| `closed` | true | path only; `false` leaves it open (lines are always open) |
| `fill` · `stroke` | `#ffffff` · `none` | `"#rrggbb"`, `"#rrggbbaa"` or `"none"`; lines and open paths default to a white stroke and no fill |
| `strokeWidth` | 6 (8 open) | px; set with `stroke` |
| `lineCap` · `lineJoin` | `round` · `round` | `butt` · `round` · `square` / `miter` · `round` · `bevel` |
| `dash` | — | `[on, off, …]` px, e.g. `[24, 12]` |
| `trimStart` · `trimEnd` | 0 · 100 | the part of the outline drawn, % — key `trimEnd` 0→100 to draw a path on |
| `trimOffset` | 0 | % of the outline the drawn part is shifted round by (key it to make a dash run round a loop) |
| `items` | — | group only: its items. A group moves, turns, scales, fades and trims them together (groups nest 4 deep) |
| `name` · `on` | — | a label (agents address items by it); `on:false` hides it |
| `keys` | — | `[{t, ease?, …}]`, `t` in seconds from the clip's start. Keyable: `x y rotation scale opacity w h radius inner strokeWidth trimStart trimEnd trimOffset fill stroke points`. Each value eases between the keys that set it (`ease` on the arriving key); colours blend; `points` keys morph the path and need its point count |

At most 64 items per layer (group children included). The layer itself is a
normal visual clip: its `x`, `y`, `scale`, `rotation`, `opacity`, `blend`,
masks, transitions and keyframes all work, as do `blur` and `shake`. Its own
`trimStart` / `trimEnd` / `trimOffset` (clip props, keyframable) trim every
path in it at once. A trimmed shape fills the part that is drawn.

**Null objects.** `kind:"null"` (no `mediaId`) is a clip that never renders.
Give it `x`, `y`, `rotation`, `scale` (and keyframes), and parent clips to it to
move them as one. The monitor shows it as a red square while it is on screen.

**Parenting.** `"parent": "<clip id>"` (top-level, next to `track`) makes a
clip move, turn and scale with that clip. Its own `x`/`y` are then measured
in the parent's space: from the parent's centre, turned and scaled with it.
Parents chain (a parent can have a parent), and loops are refused. Only the
transform follows: the parent's opacity, transitions, shake and effects do
not, and the parent's keyframes are read even outside its time range (held
at its first or last value). Splitting a parent leaves the children on the
left half.

**Anchor point.** `anchorX` / `anchorY` (px from the picture's centre, for any
visual clip) pick the point that `x`/`y` place and that `rotation` and `scale`
turn around: `anchorY: 200` on a 400 px tall shape spins it about its bottom
edge. Moving the anchor without moving the picture means changing `x`/`y`
with it (the editor's anchor tool does that).

In the editor: the bin's **Shapes** tab adds a rectangle, ellipse, polygon,
star, line or pen-path layer, or a null object, at the playhead. The **Shape layer** section lists the
items; pick one to edit it — the sliders, Fill / Stroke (colour or **None**),
ends and joins, trim, **Group** / **Ungroup** / **Out**, ↑ ↓, **Copy**,
**Delete** — and on the monitor drag it to move, the knob to turn it (Shift:
15°) and the corners to resize it. On a line or path, drag points and their
handles (Alt breaks the pair, Alt-drag pulls new handles); on a path,
Ctrl-click the outline to add a point and double-click one to remove it.
**Pen** draws a new path: click points (drag to curve), click the first point
to close it or press Enter to keep it open. Each value has its own **◆**: key
it at the playhead, and from then on changing it keys it. Every visual clip's
Transform section has **Anchor** (**✥ Move**: drag on the monitor to move the
anchor point while the picture stays put, Shift snaps to the centre;
**Centre** puts it back) and **Parent**. Right-click clips → **Parent to a
new null** groups them under a fresh null at their centre.

**Agents:**

- Add a layer with `addClip {kind:"shape", track, start, duration, props:{shapes:[…]}}`,
  a null with `addClip {kind:"null", track, start, duration, props:{x, y}}`.
- `{op:"setShape", id, set:{type:"rect", w:400, h:80, fill:"#ffd166"}}` adds an
  item (no `shape`, an index one past the end or a new name adds one; a new
  item needs `type`). `{op:"setShape", id, shape:"Bar", set:{fill:"#22d3ee"}}`
  edits one — by index (0 = first), name, or a path into groups like `"2.0"`
  (item 0 of group 2; `"2.3"` with 3 items adds one there) — merging key by
  key (`null` resets a key; a new `type` keeps the position and paint).
  `replace:true` starts it over. `keys` in `set` replaces its keys.
  `{op:"removeShape", id, shape}` deletes one. `ids:[…]` edits several clips.
- `{op:"setParent", id | ids, parent:"c_null"}` parents clips and keeps them
  where they are on screen (at time `at`, default each clip's start; keyed
  channels are left as they are). `keep:false` keeps the numbers instead.
  `parent:null` unparents. Removing a parent clip unparents its children
  where they stand.
- `props.shapes` and `parent` written through `addClip` / `updateClip` are
  validated the same way; bad input refuses the whole patch. The compact
  view lists a layer as `[3 shapes: rect #ffd166 2 keys, line stroke #ffffff/6, group(star(5) #ff7ac8)]`
  and a child as `parent:c_null`.

Recipes: **draw-on logo** — the logo as `path` items with a stroke and no fill,
`trimEnd` keyed 0→100 (stagger the items' keys), then `fill` keyed from
`"#ffffff00"` to `"#ffffff"`; **lower third** — a `rect` bar whose `w` keys
from 0, a `line` drawn on under it, a title on the track above parented to the
shape layer so they slide out together; **loading ring** — an ellipse with a
stroke, `trimEnd: 25`, `trimOffset` keyed 0→100 with `ease:"linear"`;
**orbit** — a null at the centre with `rotation` keyed 0→360, a shape parented
to it with `x: 300`; **swing from the top** — `anchorY` at the top edge
(minus half the height) and `rotation` keyed −10↔10; **burst** — a group of
lines at different `rotation`s with `scale` keyed 0→1 and `opacity` 1→0.

### Motion paths, motion blur and text on a path

**Motion paths.** When `keyframes.x` and `keyframes.y` both have a key at the
same time, that is a **position key**. Give position keys curve handles and
the clip travels along a bezier path between them instead of a straight line.
The handles are `pin` (arriving) and `pout` (leaving) on the x and y keys,
in px relative to the key's position, in the clip's `x`/`y` space:

```jsonc
"keyframes": {
  "x": [ { "t": 0, "v": -450, "pout": 250 }, { "t": 2, "v": 0, "pin": -250, "pout": 250 }, { "t": 4, "v": 450, "pin": -250 } ],
  "y": [ { "t": 0, "v": 150, "pout": -300 }, { "t": 2, "v": 0 },                        { "t": 4, "v": 150, "pin": -300 } ]
}
```

Between two position keys the clip moves along the curve at the pace of the
arriving key's `ease`, measured along the curve, so a `linear` key gives an
even speed around a bend. A segment with an extra x or y key inside it, or
with no handles, runs the channels as before. `autoOrient: true` turns the
clip to face its direction of travel, and its `rotation` adds on top. A
parent on a curved path carries its children along it.

**Motion blur.** `motionBlur` is a shutter angle: the clip is drawn at
`motionBlurSamples` moments across `motionBlur / 360` of a frame, centred on
the frame, and the samples are averaged. 180 is the film look; 360 smears a
whole frame. It blurs whatever changes: position, scale, rotation, a parent's
motion, keyed shapes and trims. A clip that does not move draws once. During
playback the preview uses as many samples as fit in the frame time (all of them
on a fast machine); a paused frame and export always use them all. It works on
video, image, svg, text and shape clips.

**Text on a path.** `textPath` on a text clip is one shape item (`path`, `line`,
`ellipse`, `rect`, `polygon` or `star`, with the same geometry keys and
`keys` as in "Shapes, nulls and parenting", but no paint or trim) whose
outline is the baseline, in the title's own px. The first line of text runs
along it, each letter turned with the path; each further line (`\n`) runs on a
parallel curve one line-height below, so its letters space by that curve's own
length. `pathOffset` (% of the path's length, keyframable) is where the text
sits, and `pathAlign` says which end of each line sits there. On a closed path
the text wraps around; keying `pathOffset` 0 → 100 sends it once around a
circle. Every text animation plays along the path. Font, size, colour,
gradient, stroke, glow, shadow, `lineHeight` and `letterSpacing` all apply;
text boxes and `align` do not (`pathAlign` takes their place).

```jsonc
{ "kind": "text", "props": { "text": "AROUND AND AROUND • ", "font": "Anton", "fontSize": 40, "letterSpacing": 4,
  "textPath": { "type": "ellipse", "w": 300, "h": 300 }, "pathAlign": "start" },
  "keyframes": { "pathOffset": [ { "t": 0, "v": 0 }, { "t": 6, "v": 100, "ease": "linear" } ] } }
```

In the editor: when the selected clip has two or more position keys, its path
shows on the monitor: the curve, a dot per frame (their spacing is the speed),
a square per key and the keys' handles. Drag a key to move it, drag a handle to
bend the path (Alt breaks the pair), Alt-drag a key to pull new handles, and
double-click a key to make it a corner again. Moving the clip on the monitor
or typing X / Y keys both channels together. The Inspector's **Motion**
section has **Smooth** (handles through every position key), **Straight**,
**Auto-orient**, **Motion blur** and **Blur samples**. A title's **Text path**
section sets it on a **Line**, **Arc**, **Circle**, **Wave** or a **Pen** path
(click points, drag to curve, Enter to finish, click the first point to close
it). **Edit path** shows the path's points on the monitor, and **Offset** and
**Align** place the text along it.

**Agents:**

- Write `pin` / `pout` on x / y keys directly, or
  `{op:"setMotionPath", id | ids, path:"smooth" | "straight", autoOrient?: true}`.
  `"smooth"` needs the position keys first (x and y keyed together at two or more times).
- Motion blur: `updateClip` with `props:{motionBlur:180, motionBlurSamples:12}`.
- `{op:"setTextPath", id | ids, path:"line" | "arc" | "circle" | "wave" | {type:"path", points:[…], closed:false, …} | null, offset?, align?}`
  sets, replaces or removes (`null`) a title's path; animate `pathOffset` with
  keyframes.
- These are validated on `addClip` / `updateClip` too. The compact view shows
  `path:curved` after a clip's keyframes, and a title's `"textPath":"ellipse 300×300"`.

Recipes: **fly-in on a curve** — two position keys, `setMotionPath` smooth,
`autoOrient:true`, `motionBlur:180`; **orbiting label** — circle `textPath`,
`pathOffset` keyed 0 → 100 linear; **stamp along a road** — an open `path`
textPath that follows the shape in the footage, `pathAlign:"center"`,
`textAnim:"letter-pop"`; **whip without the transition** — a fast `x` move over
4–6 frames with `motionBlur:360`.

### Compositions (nested sequences)

A **composition** (comp) is a timeline of its own, with its own size, length,
tracks and clips, that is placed on the main timeline (or inside another comp)
as one clip. Build a lower third, a logo sting or a whole scene once, then use
it as many times as you like: every clip that shows the comp changes when the
comp is edited. Comps live in `project.comps`:

```jsonc
"comps": [
  { "id": "lt", "name": "Lower third", "width": 1280, "height": 720, "duration": 5,
    "background": "#00000000",   // optional; leave it out for transparent
    "tracks": [ { "id": "V2", "kind": "video" }, { "id": "V1", "kind": "video" }, { "id": "A1", "kind": "audio" } ],
    "clips": [
      { "id": "bar", "kind": "shape", "track": "V1", "start": 0, "duration": 5, "props": { "shapes": [ … ] } },
      { "id": "name", "kind": "text", "track": "V2", "start": 0.3, "duration": 4.7, "props": { "text": "Ada Lovelace" } },
      { "id": "whoosh", "kind": "audio", "mediaId": "m_whoosh", "track": "A1", "start": 0, "in": 0, "duration": 0.6 }
    ] }
],
"clips": [
  { "id": "c_lt1", "kind": "comp", "compId": "lt", "mediaId": null, "track": "V3", "start": 4, "in": 0, "duration": 5,
    "props": { "fit": "none", "y": 220 } }
]
```

| key | default | does |
|---|---|---|
| `id` · `name` | — · the id | how clips and agents refer to it · the label shown on its clips and in the bin |
| `width` · `height` | the project's | the comp's frame, px (16…8192) |
| `duration` | — | seconds; what the comp shows past its clips is transparent (or its `background`) |
| `background` | none | a colour behind the comp's clips; leave it out for transparent |
| `tracks` | V3…V1, A1, A2 | the comp's own lanes, like the project's `tracks` |
| `clips` | [] | ordinary clips of any kind (comp clips too), with times inside the comp |
| `template` | — | set on a placed template: `{id, hold, fields}` (see "Presets and templates") |

**A comp clip** (`kind:"comp"`, `compId`, no `mediaId`) shows the comp from its
`in` (comp seconds) for its `duration`, at speed 1. It draws like a picture of
the comp's size: `fit` defaults to `none` (the comp's own pixels), and its
transform, keyframes, opacity, transitions, masks, track matte, blend, grade and
filters all apply to the comp's frame as a whole. Trims and splits move its
`in` like a video clip's; the window can't run past the comp's length.

The media inside a comp **plays and exports as if it were on the timeline**:
its video frames, and its audio, which goes through the main timeline's audio
track of the same name (its fader, effects and bus). A comp clip that is
disabled, or sits on a disabled track, silences the comp's audio too. Comps
nest up to 4 deep, and a comp can never contain itself.

In the editor: the bin's **Project** tab lists the comps; drag one onto the
timeline to place it, and double-click it (or a comp clip, or **Open** in the
Inspector's **Composition** section) to open it. An open comp takes over the
timeline: every tool, shortcut and inspector works on its clips, and the
breadcrumb above the timeline (or **Esc**, once nothing is selected) goes back
out. Right-click clips → **Precompose** moves them into a new comp and puts a
comp clip in their place; right-click the Project tab → **New composition**
starts an empty one. The Composition section also sets the comp's name, size,
length and background.

**Agents:**

- `{op:"addComp", comp:{id?, name, duration, width?, height?, background?, tracks?, clips?:[…]}}`
  adds one (its clips go through the same checks as `addClip`).
  `{op:"updateComp", id, set:{name?, width?, height?, duration?, background?, tracks?}}`
  changes it; `{op:"removeComp", id}` is refused while a clip still uses it.
- Place it with `addClip {kind:"comp", compId, track, start, duration, in?}`.
- `{op:"inComp", comp, ops:[…]}` runs clip and timeline ops on the comp's own
  clips: `addClip`, `updateClip`, `removeClip`, `split`, `rippleDelete`, the
  trims, `setShape`, `setMask`, `setGrade`, `setParent`, `setMotionPath`,
  `setTextPath`, clip `setFx`, `precompose`, and `inComp` for a comp inside it.
- `{op:"precompose", ids:[…], name?, id?}` moves those clips (here, or in the
  comp an `inComp` is running in) into a new comp that starts at the earliest
  of them; a comp clip of the same length takes their place.
- The compact view shows a comp clip as `comp(lt in:1.5)` and lists every comp
  under `COMPS` with its clips.

Recipes: **reusable lower third** — a template (next section) gives every
speaker their own copy with their own name; a plain comp suits a graphic that
is the same every time; **logo sting** — a draw-on logo comp at the head and tail of the edit;
**picture in picture of a whole scene** — precompose the scene's clips, then
scale the comp clip down and move it into a corner;
**one grade for a sequence** — precompose it and grade the comp clip once.

### Presets and templates

Two ways to reuse motion: an **animation preset** keys a named animation onto a
clip, and a **template** is a ready-made comp (lower third, logo animation,
social layout) whose text, colours and pictures are **fields** you fill in.

**Presets.** A preset keys the clip's own channels, relative to where the clip
already is: `scale` and `opacity` multiply the clip's value and everything else
adds to it, so "Slide up" works wherever the clip sits and however big it is.
Each has an anchor: **in** plays from the clip's start and settles on its
values, **out** starts from them and ends at the clip's end, **at** is an
emphasis at a time you pick (the playhead, or `at`), and **loop** spans the
whole clip. Keys already in the window a preset covers are replaced; the rest
stay, so an In, an Out and a loop on another channel live side by side.

| group | presets |
|---|---|
| In | `fade-in` · `pop-in` · `slide-up-in` · `slide-down-in` · `slide-left-in` (from the right) · `slide-right-in` (from the left) · `drop-in` · `zoom-in` · `spin-in` · `whip-in` (with motion blur) · `rise-blur` · `draw-on` (shape layers) |
| Out | `fade-out` · `pop-out` · `slide-up-out` · `slide-down-out` · `slide-left-out` · `slide-right-out` · `zoom-out` · `spin-out` · `whip-out` · `sink-blur` · `draw-off` |
| At (emphasis) | `pulse` · `shake` · `wobble` · `bounce` · `flash` |
| Loop | `float` · `breathe` · `sway` · `spin` · `wiggle` |

Every In / Out / At preset is 0.35–1 s long; `length` stretches it (a clip
shorter than the preset squeezes it in). A saved preset is a JSON file in
`library/presets/`, shared by every project:

```jsonc
{ "id": "fly-in", "name": "Fly in", "group": "Saved", "anchor": "in", "length": 0.6,
  "keys": { "x": [ { "t": 0, "v": -500 }, { "t": 0.6, "v": 0, "ease": "ease-out" } ],
            "opacity": [ { "t": 0, "v": 0 }, { "t": 0.3, "v": 1 } ] },
  "props": { "motionBlur": 180 } }   // optional: motionBlur, motionBlurSamples
```

`t` is seconds into the preset (for a loop, 0…1 of the clip). Channels: `x y
scale rotation opacity blur anchorX anchorY trimStart trimEnd trimOffset
brightness saturation hue grayscale shake rgbSplit glow fontSize letterSpacing
pathOffset`.

**Templates.** Placing one adds its own comp (so two lower thirds can show two
names) and a comp clip showing it with `fit:"contain"`; a template made for
another shape than the canvas sits inside it, letterboxed. The comp carries
what makes it a template:

```jsonc
{ "id": "comp_x1", "name": "Lower third — Bar", "width": 1920, "height": 1080, "duration": 5, "clips": [ … ],
  "template": { "id": "lower-third-bar", "hold": 4.5, "fields": [
    { "key": "name", "label": "Name", "type": "text", "targets": [ "name:props.text" ], "value": "Ava Moreno" },
    { "key": "accent", "label": "Accent", "type": "color", "targets": [ "bar:props.shapes.1.fill" ], "value": "#ffd166" } ] } }
```

| template | name | size | length | fields |
|---|---|---|---|---|
| `lower-third-bar` | Lower third — Bar | 1920×1080 | 5 s | `name` `title` `accent` `panel` |
| `lower-third-underline` | Lower third — Underline | 1920×1080 | 5 s | `name` `title` `accent` |
| `lower-third-boxes` | Lower third — Boxes | 1920×1080 | 5 s | `name` `title` `accent` `box` |
| `logo-ring` | Logo — Ring reveal | 1920×1080 | 4 s | `logo` `brand` `accent` |
| `logo-slam` | Logo — Slam | 1920×1080 | 3.5 s | `logo` `accent` |
| `logo-lines` | Logo — Lines | 1920×1080 | 4 s | `logo` `tagline` `lines` |
| `social-story` | Story — Headline (9:16) | 1080×1920 | 6 s | `headline` `subline` `button` `accent` `background` |
| `social-quote` | Post — Quote (1:1) | 1080×1080 | 6 s | `quote` `author` `accent` `background` |
| `social-end-card` | End card — Follow (16:9) | 1920×1080 | 6 s | `heading` `button` `accent` `background` |

Field types: `text` (a string), `color` (`#rgb`, `#rrggbb` or `#rrggbbaa`) and
`media` (a media id of a picture: image, svg or video; the clip's kind follows
it). A target is `"<clip id>:<path>"` inside the comp (`props.text`,
`props.shapes.1.fill`, `mediaId`, …) or `"comp:background"`; one field can set
several. The logo templates start with a placeholder,
`/library/elements/logo-placeholder.svg`, until the `logo` field gets a
picture. **`hold`** is when the exit starts: changing a template's length
keeps everything after it at the same distance from the end, so a longer lower
third just holds longer (it can't get shorter than its entrance needs).

A saved template (`library/templates/<id>.json`) is a template object:
`{id, name, group, width, height, duration, hold, background?, tracks?, clips,
media?, fields}`; `media` lists the `{id, name, kind, src}` entries its clips
use (`/library/…` or `/media/…`), matched by `src` when it is placed. A saved
preset or template whose name a built-in already has is saved as
"<name> (saved)".

In the editor: the bin's **Templates** tab lists them by group (Lower thirds,
Logo animations, Social, then Saved); drag one onto the timeline or click ＋.
The Inspector's **Template** section on its clip edits the fields, its
**Length**, and offers **Use W×H canvas** when the template was made for
another shape. Right-click a comp in the Project tab → **Save as template**
keeps it (every title's text and every picture become fields). The
**Motion** section's **Presets** menus (In, Out, At playhead, Loop) put a
preset on the selected clips, and **Save as preset** keeps this clip's
keyframes (In: from its start to its last key; Out: from its first key to its
end; Loop: the whole clip).

**Agents:**

- `{op:"applyPreset", id | ids, preset, length?, at?}` — `preset` is a name,
  a saved one's id, or an inline preset object; `at` is timeline seconds (for
  an At preset; default the clip's start). Visual clips only.
- `{op:"addTemplate", template, start?, track?, duration?, fields?:{key: value}, id?, compId?, name?}`
  places one (default track V2, at 0, its own length).
- `{op:"setTemplate", id, fields?:{key: value}, duration?}` — `id` is its comp
  clip or its comp; a new `duration` retimes it, and clips that showed it to
  its end keep doing so.
- `{op:"savePreset", id, name, anchor?, from?, to?}` (`from`/`to` in clip
  seconds) or `{op:"savePreset", preset:{…}}`; `{op:"saveTemplate", comp,
  name?, fields?, hold?}` or `{op:"saveTemplate", template:{…}}`. Files are
  written once the patch is saved, and later ops in the same patch can use them.
- `applyPreset`, `addTemplate` and `setTemplate` also run inside `inComp`.
- The compact view prints a placed template's fields under its comp:
  `template lower-third-bar — fields (setTemplate): name="Ava Moreno" …`.

Recipes: **name every speaker** — `addTemplate lower-third-bar` once per
speaker with `fields:{name, title}`; **branded intro** — `addTemplate logo-ring`
with `fields:{logo:"<your logo's media id>", brand, accent}` at 0;
**vertical teaser** — set the canvas to 1080×1920, `addTemplate social-story`;
**house style** — build a comp the way you like it, `saveTemplate`, then place
it in every project; **titles that arrive and leave the same way** —
`applyPreset` an In and an Out on every title in one patch.

### Media management

The Project bin knows each file's details and helps find, group and track
footage. Everything here is organization: none of it changes what plays or
exports.

**Metadata.** The editor reads every file in `media/` and `library/` with
ffprobe (via `GET /api/media-info`) and writes what it finds onto the media
entry. These fields are read-only — they describe the file:

| key | does |
|---|---|
| `fps` | video frame rate (29.97, 25, 59.94 …); absent for stills and audio |
| `codec` | video codec (`h264`, `hevc`, `prores`, `vp9` …), or the image format (`png`, `mjpeg`) |
| `audioCodec` · `audioChannels` · `sampleRate` | first audio stream: codec, channel count (`0` = the file has no audio), Hz |
| `audioTracks` | only for a file with two or more audio streams (OBS records up to six): `[{channels, title?, default?}]` in stream order, `title` being the name the recorder wrote |
| `size` · `bitrate` | file size in bytes · overall bitrate, bits per second |
| `start` · `audioOffset` | only on a file whose clock doesn't start at 0 (an OBS recording whose timestamps start at 3600 s, an MP4 edit list): `start` is where media time 0 — the file's start, the 0 of `ffmpeg -ss` — sits on the file's own clock, seconds; `audioOffset` is where its decoded sound starts in media time (−0.021 for the AAC priming ahead of such a recording). The editor's players, the export's decoder and its audio mix are shifted by them, so `in` and every media time mean the same thing as for any other file |
| `storedWidth` · `storedHeight` | only when the pixels aren't square: the size the file stores (the compact view prints `2389×1920 (stored as 1080×1920)`). Agents read `width` / `height` |
| `width` · `height` · `duration` | as before; filled in when missing (phone footage shot rotated reports its upright size). `width` × `height` is the **display** size: a file with non-square pixels shows as it is drawn (a replay stored as 1080×1920 with pixels 896:405 is 2389×1920), and an entry that still holds the stored size is corrected when the agent or the editor reads it. An MKV whose timestamps start late (3600 s) is as long as it plays; one whose header has no length takes it from its streams (their durations, then their DURATION tags), from the earliest start to the latest end; when nothing there says it either (a recording stopped before it was saved), it is read from the packets' times, first to last (`montclip_import_media` says so). When even that fails — or ffprobe can't open the file at all, as with an MP4 whose index was never written — there is no `duration`, the entry gets `durationUnknown: true`, the editor says so, and the file can't be placed: `addClip`, `insert` and `overwrite` refuse it, and so does dragging it onto the timeline. Without ffprobe nothing is marked; the browser's length is used. The editor asks once about every MKV / WebM and every recording without a length, old projects included (`durationChecked` marks it), and MCP imports read the length the same way. Clips already placed from a wrong (too long) length are fitted to the corrected one, as one undo step |

Without ffprobe on PATH only `size` is filled in; the browser still probes
`duration`, `width` and `height`.

**Organizing.** `favorite: true` stars a file; `tags` is a list of free-form
labels (at most 24, each up to 32 characters, matched without regard to case).
`collections` at the top of the document group media across folders — a file
can be in any number of them, while it sits in one folder (`folderId`).

**Usage.** A file's *placements* are the clips that show it, on the main
timeline and inside every composition. A video and the audio stems linked to it
count as one placement, so a shot used twice reads "used 2×".

In the editor, the Project tab has:

- **Search** — every word must match the name, kind, extension, codec,
  resolution (`3840x2160`, `2160p`) or a tag; `#word` matches tags only. Esc clears it.
- **Show** — All media · ★ Favorites · Used in the edit · Unused · a kind · a
  collection · a tag. While searching or filtering, the bin lists the hits flat
  (each with its folder), with a count and **Clear**; a collection's view also
  has **Rename** and **Delete** (its media stay).
- **Sort** — name (natural: `shot 2` before `shot 10`), kind, duration,
  resolution, frame rate, codec, audio channels, file size or times used, with
  ↑ / ↓. Files missing a value sort last either way. Folders keep their tree;
  the sort applies inside each.
- **☰ List view** — one row per file with columns: name, duration, resolution,
  FPS, codec, audio, size and uses; click a column heading to sort by it. On a
  narrow bin the columns drop out right to left; widen the panel to see them all.
- On each file: **☆** stars it, the **uses** badge opens its placements.
  Right-click a file → **Open in Source**, **Find timeline instances** (every
  placement, main timeline and comps, with track and time — click one to jump
  there, opening its comp if needed), **Media info…**, favorites, **Tags…**,
  **Add to / Remove from** a collection, **New collection…**, **Remove from project**.
- Right-click a clip on the timeline → **Reveal in project** scrolls the bin to
  its file (or its comp), opening folders and clearing a search that hides it.

**Offline media.** A file is *offline* when its `src` names nothing under
`media/` or `library/` — it was moved, renamed or deleted. The editor checks
on load and whenever those folders change. An offline file's clips stay where
they are: the timeline hatches them red (**⚠ Offline**), the monitor and the
export draw a **Media offline** slate in the picture's place, and its audio is
silent. The bin marks the file **OFFLINE**, says how many are missing, and the
Show filter gains **⚠ Offline**. The Export dialog warns before rendering one.
Files under `media/` may sit in subfolders (`/media/archive/a.mp4`).

- **Relink** points a media entry at the same footage where it is now; clips
  keep their In points, edits and everything else. Right-click the file →
  **Relink…** (or **Relink…** on the offline banner for all of them). The
  dialog looks through `media/` and `library/` for each file — same name, the
  same name with another extension, a similar name, the same size — and
  picks a same-name match for you. **Browse…** picks one file and **Choose
  folder…** matches a whole folder by name; either copies the chosen files
  into `media/`. A relinked file whose length differs from the original gets
  a warning (is it really the same footage?).
- **Replace file…** (right-click a file) puts a *different* file behind the
  media entry — a new render, a better take. Every clip using it switches;
  each keeps its In point and timing, trimmed to fit a shorter file. The name
  and details follow the new file; favorites, tags and collections stay. To
  swap the file of one clip only, use the Inspector's **Source** menu instead.
- Relink and replace are one undo step each.

**Fix it for me (〔帮我修好〕).** One button for every repair and conversion. A recording whose length can't be read
(it stopped before it was saved) shows "This video wasn't recorded to the end…" on the file in the bin, with a
**Fix it for me** button; one whose length came only from its packets (it can be cut, seeking may be slow) gets a
small ◔ mark instead, no dialog. Right-click any video → **Fix it for me…** runs the same thing (FLV included, no
`allowTranscode`). When re-encoding is needed and no encoder here can do it, it is refused and nothing is written. A new MP4 is written into `media/` as `<name>.repaired.mp4` — the original file is never
touched — and takes the entry's place: every clip, composition and sequence that used it switches, fitted to
the usable part, as one undo step (the new entry has `derivedFrom` and `replaced: {id, name, src}`). First a
quick remux (`-fflags +genpts` before the input, `-c copy`, `+faststart`), checked: the new file states a finite
length of at least 0.5 s, close to what the original holds, and decodes
cleanly end to end. Only if that doesn't hold (VP8 can't go into an MP4, a broken frame …) it is re-encoded,
with the encoders exports use: your own FFmpeg's libx264, else a bundled LGPL H.264 encoder that works here, else
the bundled LGPL VP9 (no GPL encoder is ever bundled). An FLV goes through the FLV preparation first. Progress and
**Cancel** sit on the file. Done: "Fixed. Clips that use it now use the fixed copy, in the same place. The original
is still there." One that can't be fixed (an MP4 whose index was never written): "“name” stopped recording before
it was saved, and this kind can't be fixed. The original file is unchanged — please use a complete file." The
length check after a remux or re-encode is ±1 s against what the original holds.
`+genpts` can generate missing presentation timestamps; it does not guarantee repair of existing timestamp jumps.
`node scripts/repair-timestamps-bench.js` reproduces a synthetic jump with a truncated tail and compares both paths.

Missing lengths read by the agent are sent to `POST /api/media-backfill`. An open editor receives the metadata
over SSE, merges it with its pending edits and saves both through `PUT /api/project`; without an editor, the server
merges onto the current document. Only entries still pointing at the same file and still missing a length change.
If the server refuses or times out, no direct write follows. A connection refusal (no server) retains the standalone
MCP fallback. This protects the duration backfill; it does not change other MCP writes or add multi-editor locking.

**Agents:** `montclip_repair_media {mediaId}` answers at once with a job — `{job, status, progress, phase}` —
the long-operation convention: call again with `{job}` for progress and, when `status` is `done`,
`result.mediaId` (the NEW id) and `result.duration`; `{cancel}` stops it (nothing changes); the same
`{mediaId}` again while it runs joins that job. `failed` carries `error.code` (`REPAIR_FAILED`, or `REPAIR_ENCODER_MISSING`: re-encoding was needed and nothing here can do it — nothing written). A version is
kept first, so `montclip_versions` can undo the swap.

**Proxies.** Heavy footage — 4K, HEVC, ProRes, long phone clips — can stutter
while you scrub and play. A *proxy* is a light copy the editor plays instead
while you edit: H.264 at 540p (or 720p / 1080p, never larger than the
source), a keyframe every 12 frames so seeking is quick, the source's own
timestamps (frame for frame — no frames added or dropped) and its first audio
stream. The edit always refers to the original: the timeline, `project.json`
and every clip stay the same whether proxies are on or off.

**Export always reads the originals**, and so do `montclip_frame` (timeline
mode), `montclip_scopes`, tracking and every other measurement — the
players switch to the original files for the render and back afterwards. A
proxy only changes how smoothly the preview runs, never the result.

- Right-click a video in the bin → **Create proxy (540p)** / **(720p)**;
  right-click the **Project** tab → **Create proxies for N videos**. ffmpeg
  makes them on the server one at a time in the background; the bin shows
  each file's progress (**P 42%**), then a green **P** once it is ready.
  **Delete proxy** removes one. The bin's list view has a **Proxy** column,
  Show has **Has a proxy** / **Video without a proxy**, and **Media info**
  says which file is playing.
- The monitor's **Proxy** button turns proxy playback on and off (on by
  default; remembered in this browser). The Source monitor follows it too.
- Proxies live in `analysis/proxies/`, a disposable cache: each is named
  after its source file *and that file's size and modification time*, so a
  re-rendered or replaced original simply has no proxy until you make a new
  one. Deleting the folder loses nothing but time. Proxies need ffmpeg.

**Agents:**

- `{op:"updateMedia", id | ids, set:{name?, favorite?, tags?, folderId?}, addTags?, removeTags?}`
  — organize files (`favorite:false` unstars; `tags:[]` clears). Metadata keys
  are refused: they come from the file.
- **Audio tracks.** A recording with several audio streams (`audioTracks`) has
  one every reader of its sound uses: `audioTrack` (0 = the first, the default,
  and not stored). Songs, loudness, the transcript and captions, beats,
  silences, highlights, the waveform, the stems, the export mix and normalize /
  auto-duck all read it (#397) — no reader takes one stream and writes another.
  Nothing is ever mixed down: a recording with six streams is read one stream
  at a time, and the default is the first, which in an OBS recording is usually
  everything mixed together. Change it only when the streamer's voice is on its
  own track. `{op:"setAudioTrack", id, track}` picks
  one (only tracks the file has; the songs found from the old one are dropped),
  or `montclip_audio_track {mediaId}` lists them, `{mediaId, listen: seconds}`
  cuts 6 s of each into `analysis/listen/` to play, `{mediaId, track}` picks one.
  Loudness, songs and transcripts are kept per track, so going back finds the
  first results again. The REST readers `/api/signals/loudness`, `/api/songs`,
  `/api/transcript`, `/api/asr/transcribe` and `/api/audio-window` take
  `track`, and without it read the open project's `audioTrack` for that file
  (the export mix names it explicitly). In the editor: right-click the file →
  **Media info…** lists the tracks with **Listen**. Picking one reads the songs
  and loudness again in the background; captions are made again from the new
  track unless they were edited (a caption keeps the text it was made with in
  `props.captionMade`; captions without it, or imported from a subtitle file,
  count as edited), and then **Redo subtitles from this track** offers it.
- `{op:"setCollection", id?, name?, media?, add?, remove?}` creates a collection
  (a new `id`, or a `name` no collection has) or changes one: `media` replaces
  its list, `add` / `remove` edit it. `{op:"removeCollection", id}` deletes it;
  its media stay. `removeMedia` takes a file out of every collection.
- The compact view lists each file with its metadata, ★, tags, folder and
  `uses:N`, and the collections on one line:
  `m_abc video "intro.mp4" 12.4s 1920×1080 29.97 fps h264 stereo 48 kHz 45 MB ★ #interview uses:2`.
- `montclip_import_media` probes the file as it imports it, so the entry it
  returns already has these fields.
- `montclip_status` warns about **mono audio in the left ear only** (see "Audio mix"), and lists offline media, and the compact view marks each
  `OFFLINE (file missing — relinkMedia)` and each video with a proxy `proxy:540p`.
- `montclip_proxy {}` reports every video's proxy; `{create:true, mediaIds?, height?}`
  makes them (waits until done unless `wait:false`); `{delete:true, mediaIds?}`
  removes them. Proxies never change what you measure or export, so an agent
  only needs them when the user asks for smoother playback.
- `{op:"relinkMedia", id, src:"/media/…", name?}` (and `POST /api/media/relink`
  `{projectId?, baseRevision, mediaId, src}` for REST/agent callers; the UI's
  **Relink…** dialog saves through `PUT /api/project` and flags same-name
  candidates whose size or `sha256` differs) — the same footage moved inside
  `media/`: updates `src` and probed metadata (`POST /api/media/relink` and
  media import compute `sha256` asynchronously via `hashFile`'s 256-entry LRU
  cache keyed on `realpath + size + mtimeNs + ctimeNs + head/tail 4 KiB sample`,
  never inside patch gates) while keeping `mediaId` and every sequence/comp
  clip's cuts, keyframes and effects intact. Targets are verified inside
  `media/` via dual-side `fs.realpath` (blocking `..`, symlinks and junctions
  without leaking host paths), and `POST /api/media/relink` writes through
  `server/project-save.js` with `baseRevision` `409` conflict protection.
- `{op:"replaceMedia", id, src, name?}` — a different file behind the entry;
  clips keep their timing, trimmed to fit (the note says how many). `src` must
  be an existing file under `/media/` or `/library/` of the same kind (an
  audio entry may use a video container).

### Projects

One MontClip keeps any number of projects. **`./project.json` is always the
open project**: the editor, every MCP tool, the REST API and scripts read and
edit that file as before. The others wait in `projects/`, and opening one
swaps it in:

| path | holds |
|---|---|
| `projects/index.json` | `{active}` — the open project's id |
| `projects/<id>/meta.json` | `{id, created, opened, archived, notes, tags, template?}` |
| `projects/<id>/project.json` | the document (while that project is open, `./project.json` is the live copy) |
| `projects/<id>/thumb.jpg` | the editor's last picture of it |
| `library/project-templates/<id>.json` | a saved project template `{name, created, project}` |

`media/`, `exports/`, `analysis/` and `library/` are shared by every project,
so a duplicate or a project made from a template copies no footage. The first
time projects are used, the existing `./project.json` becomes the first
project, unchanged. Ids look like `p_3f9a01c2de`.

**Opening a project** saves the open one into its folder, then copies the
chosen one to `./project.json` with a `revision` above both. A save based on
the project that was open before (an editor tab, an agent's
`montclip_set_project`, a `baseRevision` patch) is therefore refused as a
CONFLICT instead of landing in the wrong project. Editor tabs reload, clear
their undo history and close an open composition. `GET /api/project` names the
open project in the `X-FableCut-Project` header, and the editor sends it back on
every save, so an edit made for one project can never be written into another.

In the editor: **Projects** in the top bar (**Ctrl/Cmd+O**, or a click on the
project name) opens the dashboard: cards with a picture, size, frame rate and length; search
by name, notes or `#tag`; sort by last opened, last modified, created or name.
Pick one to rename it, write notes, tag it, **Open** (or double-click / **Enter** on its card), **Duplicate**, **Save as
template** or **Archive** it. **Archived** lists archived projects, where
**Unarchive** brings one back and **Delete…** (click twice) removes it; only
archived projects can be deleted, and the open one can be neither archived
nor deleted. **+ New project** starts one from a canvas (Landscape 16:9 1080p,
Vertical 9:16, Square 1:1, Portrait 4:5, 4K UHD, Landscape 720p) or a saved
template, with its own frame rate. **Import…** adds a project file from
elsewhere (an old backup, another machine); its media must be in `media/`,
and Relink finds files that moved.

**Agents** use `montclip_projects` (or `GET /api/projects`, `POST /api/projects`):

- `{}` or `{action:"list", archived?:"only"|"all"}` lists them: id, name, size,
  length, clips, tags, notes, and which is `(OPEN)`.
- `{action:"open", id}` switches the editor to that project; re-read it with
  `montclip_get_project {compact:true}` before editing.
- `{action:"new", name, template?, fps?, width?, height?, notes?, tags?, open?}` —
  `template` is `landscape-1080` (default), `vertical-1080`, `square-1080`,
  `portrait-1350`, `uhd-4k`, `landscape-720` or a saved template's id; it opens
  unless `open:false`.
- `{action:"duplicate", id, name?, open?}` · `{action:"update", id, name?, notes?, tags?}` ·
  `{action:"archive" | "unarchive" | "delete", id}`.
- `montclip_status` also counts the open project's versions; see "Versions" for them.
- `{action:"templates"}` · `{action:"save_template", id, name}` (the project's
  canvas, tracks, clips and media references) · `{action:"delete_template", template}`.
- Opening, archiving or deleting changes what the user sees: do it only when
  they asked. `montclip_status` says how many projects there are.

Recipes: **one edit, three versions** — `duplicate` the project per client
cut, put the brief in `notes`; **house canvas** — build an empty project with
your tracks, intro and outro, `save_template`, then `new` from it for every
episode; **park finished work** — `archive` delivered projects to keep the
list short without deleting anything.

### Versions

Every edit is saved as it happens, and undo covers the session. An edit that
reaches the open editor from outside (an agent, another tab) is one undo step of
its own there: Ctrl+Z takes it back first, then the user's own edits. **Versions** are
what you come back to later: full copies of a project, kept beside it, that are
never overwritten. Restoring one is not destructive either — what is there is
saved as a version first, so a restore can be undone by restoring that.

| path | holds |
|---|---|
| `projects/<id>/history/v0007.json` | the project as it was |
| `projects/<id>/history/v0007.meta.json` | `{v, name, note, kind, created, revision, clips, duration, final}` |

A version's `kind` says where it came from:

| kind | made |
|---|---|
| `manual` | by you (**Save version**, **Ctrl/Cmd+S**) or an agent (`montclip_versions {action:"save"}`) |
| `auto` | every 10 minutes while the open project changes, whoever changes it (`MONTCLIP_AUTO_VERSION_MIN` sets the minutes); the newest 30 are kept |
| `agent` | before an agent's first edit of a session (again after 10 quiet minutes), and before every `montclip_set_project` rewrite |
| `restore` | what was there just before a restore |

One version per project can be marked **final** (the cut that went out); a final
version can't be deleted until it is unmarked. Manual, agent and restore
versions are never pruned.

**Compare** tells what changed between a version and now (or two versions):
clips added, removed and changed (timing, which props, keyframes, effects,
transitions, source, track), media added and removed, the length, and project
settings (name, canvas, frame rate, IN / OUT, tracks, markers, comps, mix,
delivery, …).

**Backup and recovery.** **Download backup** saves a project with all its
versions as one `.fablecut-backup.json` file; **Import…** in the dashboard brings
it back, versions included. When `project.json` can't be read as the server
starts (another tool crashed mid-write, a bad hand edit), the server keeps the
broken file as `project.corrupt-<time>.json` and puts back the newest good copy:
the latest version, or the project's last parked copy.

In the editor: **Ctrl/Cmd+S** saves a version of the open project. In the
Projects dashboard, a project's **Versions…** lists its versions, newest first,
with **Save version** (name and note), and per version **Compare with now**,
**Restore…** (click twice), **Mark final**, **Rename**, **Download** and
**Delete…** (click twice). Esc goes back to the projects.

**Agents** use `montclip_versions` (or `GET` / `POST /api/versions`):

- `{}` lists the open project's versions (`project` picks another one).
- `{action:"save", name?, note?, final?}` — **save one before a big or risky
  change** (a restructure, a remake, a new grade on every shot) and when the user
  is happy with a cut, so there is a named point to go back to.
- `{action:"diff", version, to?}` — what changed since that version (to now, or
  to version `to`). Use it to tell the user what an edit session changed.
- `{action:"restore", version}` — only when the user asked; then re-read the
  project. `{action:"update", version, name?, note?, final?}` ·
  `{action:"delete", version}`.

Recipes: **try a bold alternative** — save a version, make the change, compare,
and restore if the user prefers the old one; **client rounds** — save "Round 1",
"Round 2", … with the feedback in the note, mark the approved one final;
**what did the agent do?** — `diff` against the "Before agent edits" version.

### Sequences

A project can hold several **sequences**: timelines of their own that share
the project's media, folders, collections and compositions. Typical uses: a
16:9 cut and a 9:16 cut of the same edit, a 30 s and a 15 s version, a client
cut beside an alternative, or a stringout of selects next to the edit. A
project with one sequence (every project, until you add one) is exactly the
document described above.

**The open sequence is the document's top level.** `clips`, `tracks`,
`markers`, `inPoint` / `outPoint`, the canvas (`width`, `height`, `fps`,
`background`, `exportFrame`), the mix (`master`, `buses`), the track switches
and the delivery settings (`delivery`, `outputs`, `encodeProfile`) are the open
sequence's. Every tool, op, export and the compact view work on them, as
always. The others wait in `sequences`, each with its own copy of those keys:

```jsonc
"sequence": "main",                          // the open one
"sequences": [
  { "id": "main", "name": "Main" },          // the open one: its timeline is the top level
  { "id": "seq_v9", "name": "Reel 9:16", "width": 1080, "height": 1920, "fps": 30,
    "clips": [ /* … */ ], "tracks": [ /* … */ ], "markers": [ /* … */ ], "delivery": { "preset": "instagram-reels" } }
]
```

Opening another sequence parks the top-level keys in the open one's entry and
brings the other's up, with a new `revision` — like any edit. A clip in a
sequence that isn't open still counts: its media shows "used" in the bin,
can't be removed while it is there (`removeMedia` and **Remove from project**
refuse and name the sequence), and **Replace file…** trims it too; a comp it
places can't be removed either. A project with one sequence named Main has
neither key.

In the editor: the **sequence menu** at the left of the timeline toolbar (it
shows the open sequence's name, and how many there are) lists them — click one
to open it — and has **New sequence…** (a name, a canvas — the same as the open
one, or 16:9, 9:16, 4:5, 1:1 — and, optionally, a copy of the open sequence's
timeline to start from), **Duplicate**, **Rename…** and **Delete…** (click
twice; the project is first kept as a version, so a deleted sequence can be
restored from **Projects → Versions**). For the session each sequence keeps its
own undo history, playhead and selection. The Export dialog, the Mixer, IN /
OUT and the canvas settings all belong to the open sequence. **Find timeline
instances** lists placements in other sequences too; clicking one opens its
sequence.

**Agents** (`montclip_patch_project`):

- `{op:"addSequence", name?, id?, from?, width?, height?, fps?, open?:true}` —
  `from:"empty"` (default; the open sequence's canvas and frame rate, no clips),
  `"open"` (a copy of the open sequence's timeline) or a sequence id (a copy of
  that one). `width` / `height` / `fps` change the copy's canvas: the clips keep
  their positions relative to the centre, and an `exportFrame` is dropped.
- `{op:"inSequence", sequence, ops:[…]}` runs ops on a sequence **without
  opening it**: clip and timeline ops, `setProject` (its canvas, markers, IN /
  OUT, delivery), `setTrack`, `setBus`, `setFx` on its tracks, and
  `updateSequence` (name, index) — not `addSequence`, `openSequence`,
  `removeSequence` or another `inSequence`. The user's editor stays where it is.
- `{op:"openSequence", id}` changes what the user's editor shows, and what
  `montclip_export`, `montclip_frame {time}` and `montclip_scopes` render: do it
  when the user asked, or to export that sequence.
- `{op:"updateSequence", id, set:{name?, index?}}` renames or reorders one;
  `{op:"removeSequence", id}` deletes one (only when asked; the last one stays,
  deleting the open one opens its neighbour, and one holding locked clips or
  tracks needs `force:true`).
- The compact view and `montclip_status` list every sequence (id, name,
  canvas, clips, length, which is open). A version's **Compare** reports each
  sequence's changes on its own, sequences added and removed, and which one
  was open.

**Reframe** — `montclip_reframe {aspect?:"9:16"|"1:1"|"4:5"|"16:9"|"4:3"|"2:3", name?, clipIds?, follow?, smooth?, force?}`
makes a copy of the open sequence on that canvas shape and opens it (the
project's shorter side kept: 1920×1080 → 1080×1920 for 9:16, 1080×1080 for
1:1), so the original cut stays as it was; without `aspect` it reframes the
open sequence on its own canvas. Each full-frame shot — a video or still that
isn't moved, scaled, cropped or keyed by hand — gets `fit:"cover"` and an `x`
(or `y`) that keeps its subject in view. Frames are sampled 5 times a second at
96 px, plus the shot's last frame (reframe.js sampleTimes: read once more at its length − 1 frame, so the
camera follows to the end; the editor and this tool share it); the subject is where motion (against the shot's own movement, so a pan
or a flicker doesn't count), detail and colour gather, pulled gently toward
the centre. A virtual camera operator then holds still while the subject
stays inside a dead zone and eases after it no faster than a pan speed, and
the path becomes ordinary keyframes (thinned to within ~2 px), or one steady
position. Shots with no clear subject are centred. Titles, picture-in-picture,
clips placed or animated by hand and locked clips (unless `force:true`) are
left alone and listed in the reply — check them on the new canvas with
`montclip_frame {time}`. `follow:false` only fits and centres; `smooth` 0…1
(default 0.5) holds longer and pans slower as it rises. `props.reframe` marks
what Reframe did, so running it again replaces its own keys. A version is kept
first. In the editor: **New sequence…** with a copy of the open sequence on
another shape has **Follow the subject in each shot**; the Inspector's
**Reframe** section on a video or picture of another shape than the canvas
has **Follow subject**, **Centre** and Lively / Balanced / Steady (the selected
clips, one undo step, with Cancel).

MCP reframe tail sampling decodes from the preceding keyframe and selects the source frame displayed at the final timeline sample. Selection uses decoded PTS within the clip window, normalized to source playback time, including VFR and mismatched source/project frame rates. The tail sample carries its decoded timestamp; empty or failed tail reads are refused. This changes newly computed reframe plans only. A source window with no decoded PTS is refused rather than extended into the next shot.

**Highlights** — `montclip_highlights {duration?, shot?, clipIds?, mediaIds?, name?, aspect?}`
finds the best moments of long footage and cuts them into a short edit: a new
sequence (`Highlights 30 s`, or `name`), opened, so the timeline it came from
stays as it was. It reads the video clips on the open timeline (`clipIds`
limits them; `mediaIds` reads whole files instead), up to an hour of footage
at a time: frames twice a second at 64 px, and the sound. Every half second is
scored for movement, sound louder than the 20 s around it (a moment that is clearly louder than the
seconds around it), its overall level, and a clear picture; black frames and flat colour
count for little. Cuts already in the footage are found, and a moment never
crosses one. It then takes the best moments of `shot` seconds (default
`duration` / 8, kept within 1.5–4 s), apart in the same footage (by half a
moment, at least a second) and spread over its shots, until the edit is `duration` seconds
(default 30; 5…600), trims the last ones to fit exactly, and nudges each end up
to 0.3 s to the quietest point near it, so no word or hit is cut through. The
moments go back to back on V1 in story order, each a clip of its source with
its props (a reframed clip's framing isn't carried over) and its linked sound
clips beside it (their own tracks, linked again); their keyframes aren't
carried over. A moment from a whole file (`mediaIds`) is one video clip that
plays its own sound, with no separate audio clips. A clip played faster or
slower counts by its length on the timeline: `duration` and `shot` are always
seconds of the edit. In the editor (and Studio) the sound of a file longer than
30 minutes isn't read, so as not to decode it whole in the browser; its picture
decides. Disabled clips and clips with a speed ramp are not read. `aspect`
makes the new sequence 9:16, 1:1 or 4:5: the shots are then letterboxed, and
`montclip_reframe {}` fits them and follows the subject. The reply lists each
moment (its source, times, length, why it was picked and its score). A version
is kept first. In the editor: the sequence menu's **Highlights…** (15, 30, 60 or
90 s; a canvas, and **Follow the subject in each shot** on another shape)
reads the selected video clips, else every video clip on the timeline, with
progress and **Cancel**.

Recipes: **vertical cut of a finished edit** — `montclip_reframe {aspect:"9:16"}`,
then check the titles with `montclip_frame`; by hand, `addSequence {name:"Reel 9:16",
from:"open", width:1080, height:1920}`, then `inSequence` ops to re-position
or re-scale the shots and `setProject {delivery:"instagram-reels"}` in it;
**reel from a long video** — `montclip_highlights {duration:30, aspect:"9:16"}`,
then `montclip_reframe {}`, music on an audio track and `montclip_beats {clipId:<the music>, retime:{every:2}}`,
then captions; **cut-downs** — duplicate the edit as "30 s" and "15 s" and tighten each with
the trim ops inside `inSequence`; **selects reel** — an empty sequence the
user drops favourite takes on, cut into the edit from the Source monitor.

### Multi-sequence packages (`montclip.scenes`, #395)

A project that holds a main cut and several highlight cuts can leave this editor as **one document**
and come back without a cut moving: `montclip_scenes` (default action `export`), `GET /api/scenes`,
and `POST /api/scenes` / `montclip_scenes {action:"import", scenes}` to bring one back. It replaces the
open project in one save, keeps a version first, and refuses a package prepared from an older revision
unless `force:true`. This is MontClip's own format; it reads and writes no third-party project file.

**Times are integer ticks, and that is the whole point.** `ticksPerSecond: 120000`:

| rate | ticks per frame | rate | ticks per frame |
| --- | --- | --- | --- |
| 24 | 5000 | 24000/1001 | 5005 |
| 25 | 4800 | 30000/1001 | 4004 |
| 30 | 4000 | 60000/1001 | 2002 |
| 48 | 2500 | 60 | 2000 |
| 50 | 2400 | 120 | 1000 |

`ticks(seconds) = round(seconds × 120000)` once, never accumulated; `seconds(ticks) = ticks / 120000`
for the editor. A frame boundary is an exact tick count, so frame 30000 of a 29.97 timeline is
120120000 ticks (1001 s) in every sequence: cuts line up across a 16:9 and a 9:16 sequence of the same
recording. Give a fractional rate as the rational it is (`"30000/1001"`, `[30000,1001]`,
`{num,den}`); the decimal `29.97` is a different number and has no whole ticks per frame, so
`scenes.frameTicks(1, 29.97)` throws instead of rounding. The project itself keeps the number it always
had (`fps: 29.97`), and the package stores it unchanged.

The document:

```json
{ "schema": "montclip.scenes", "version": 1, "ticksPerSecond": 120000,
  "activeSequenceId": "main",
  "media": [ {"id": "m_a", "name": "a.mp4", "size": 1234, "sha256": "…", "durationTicks": 1200000} ],
  "sequences": [
    {"id": "main", "name": "Main", "fps": 29.97, "width": 1920, "height": 1080, "durationTicks": 120120000,
     "clips": [ {"id": "c1", "kind": "video", "mediaId": "m_a", "startTicks": 0, "inTicks": 0, "durationTicks": 8008} ],
     "markers": [ {"tTicks": 4004, "label": "cue"} ] },
    {"id": "highlights", "name": "Highlights", "clips": [] } ],
  "project": { "folders": [], "collections": [], "comps": [] } }
```

- Every clip's `start` / `in` / `duration` becomes `startTicks` / `inTicks` / `durationTicks`; a
  sequence's `inPoint` / `outPoint` become `inPointTicks` / `outPointTicks`; a marker's `t` becomes
  `tTicks`; a media entry's `duration` becomes `durationTicks`. A subtitle is an ordinary clip, so its
  start and length travel the same way. Everything else in a clip is kept verbatim.
- **Ticks only, one truth per time.** The package never carries a seconds field next to a tick: export
  drops `start` / `in` / `duration` / `inPoint` / `outPoint` / `t` / a media `duration`, and import
  refuses a marker written with `t` instead of `tTicks`. A clip with `startTicks` must also have
  `durationTicks` (a length without a position starts at 0); a package is never imported with a clip
  that has lost its length. A project whose time is negative (a hand-edited `in: -0.25`) is **refused
  at export** with `NEGATIVE_TIME` rather than written as a package the importer would reject.
- Every sequence carries **`durationTicks`**, its exact length (`max(startTicks + durationTicks)`),
  recomputed on export and on import. `sequences.durations(project)` reports the same length in seconds
  for every sequence in a live project.
- Media keep their `id`, `size` and `sha256`: two files with the same name are told apart by `mediaId`,
  and a clip whose `mediaId` is not in the package is refused rather than silently pointing at a
  same-named file. `mediaId` is how a clip names its footage everywhere else in the schema too.
- A package with no `main` sequence gets an empty `main` added first, and `activeSequenceId` is pointed
  at a sequence that exists.
- Unknown fields at sequence, clip, marker and media level are kept in place. The document's own extras
  travel in one bag: import puts a package's `extensions` and any unknown top-level key there (as the
  project's `extensions`), and export writes that bag back under `extensions`, so a package keeps its
  shape through export → import → export. (The editor's own save keeps the fields it knows, so this bag
  is for documents exchanged by agents and tools.) `__proto__`, `constructor` and `prototype` are
  refused with `PROTOTYPE_KEY`.
- Seconds where ticks belong are refused (`INVALID_SCENES`): a package is not a place to round.

Client side, `scenes.js` is the one implementation (`MontClipScenes` in the page): `toTicks`,
`fromTicks`, `parseFps`, `ticksPerFrame`, `frameTicks`, `frameOf`, `exportScenes`, `importScenes`,
`assertClean`, `lengthTicks`.


### Semantics

- Rendering order: V1 is drawn first, then V2, V3, … on top. SVG/image/text clips
  go on any V track (higher V lanes are handy overlay lanes). Add lanes with the
  timeline **+V** / **+A** buttons (or by listing them in `tracks`); up to 16 per kind.
  Right-click an empty track header → **Remove track** (disabled if the lane has
  clips or is the last video/audio track).
- **Audio tracks A1–An** hold both standalone audio files *and* linked companions
 for imported video. Dropping a video creates the picture on a V track
 (`props.volume: 0` so it isn't doubled) plus one `kind:"audio"` clip per source
 channel on consecutive A-tracks that share a `linkGroup` (and the same
 `mediaId` / timing). Each stem is mono-isolated then placed with `pan` (defaults
 preserve stereo: L `−1`, R `+1`; a mono file's single stem is centred, `0`). Standalone music/SFX also live on A-tracks. Linked partners
 move/trim/split together — edit timing on any member of the group; do not treat
 A-tracks as music-only.
- **Three track switches** (Premiere-style), all in the track header and all
  persisted on `project.json`:
  - **Enable (eye / speaker)** → `disabledTracks`. Output only: a disabled lane
    is left out of preview, audio and export. It does *not* affect editing.
  - **Target (click the track name — lit = targeted)** → `untargetedTracks`.
    Decides which lanes an edit touches when nothing is selected: split at
    playhead (S), insert ripple (`,`), replace punches (`.`), ripple-delete
    shifting (⇧Del), close gap (⇧G), next gap (G), split / trim at IN/OUT
    (T / ⇧T) and jump to cut (↑ / ↓). Source placement follows targeting too:
    the picture lands on V1 if it is targeted, else the lowest targeted video
    lane (none → the edit lands audio-only); stems land on the first two
    targeted audio lanes. A **selection** is always edited wherever it sits.
  - **Lock (padlock)** → `lockedTracks`, and **Protect & hide (shield)** on the
    track header (or right-click **Hide & protect track**) → `hiddenTracks`.
    The three track switches (`disabledTracks`, `hiddenTracks`, `lockedTracks`)
    are independent on the track header; nothing on a locked or protected hidden
    lane can be moved, trimmed, split, deleted, replaced or targeted by
    `duplicateToOverlay`; patch batches touching them are rejected atomically
    (`code: "LOCKED"`) with `project.json` bytes and `revision` unchanged.
- **Clip lock / enable** — right-click a clip, or use the toggles at the top of
  the inspector. `locked: true` pins one clip the same way a locked lane does.
  `disabled: true` (⇧E) keeps the clip on the timeline but drops it from
  preview, audio and export — like a disabled lane, for a single clip. Both
  apply to the clip's whole linked group.
- **Locks and linked groups** — a linked A/V group with *any* locked member
  (its own flag or its lane) counts as locked as a whole, so sync is never
  broken by a partial move.
- **Sync lock** — edits that shift clips move the targeted lanes; linked AV
  partners always ride along, even on an untargeted lane, and locked groups
  stay put. On reload `relinkClips` rebuilds `linkGroup` from matching
  mediaId / start / in / duration.
- **Unlink / link (Ctrl/Cmd+L)** — unlinking a group removes its `linkGroup`
  and stamps `unlinked: true` on each member, so the reload-time relink leaves
  them apart; picture and audio then move, trim and delete separately. Link
  (select one video clip plus its audio, Ctrl/Cmd+L) only joins clips of the
  same file that line up exactly — same start, in and duration — because a
  link here means identical timing.
- **Agents and locks** — `montclip_patch_project` refuses `updateClip` /
  `removeClip` on locked material (own flag, locked lane, or a linked partner
  of one) and `addClip` onto a locked lane. Treat locked clips as the user's
  finished work: leave them alone. Only when the user asks you to change one,
  pass `force: true` on that op, or unlock first with
  `updateClip set:{locked:null}` (always allowed). `montclip_set_project`,
  REST `PUT` and direct file edits are not guarded — respect locks there too.
- Media is `fit`-ted to the canvas (default "contain"), then crop → scale/x/y/
  rotation → flips apply.
- `props` keys are all optional — missing keys get the defaults above.
- Video/audio clips must satisfy `in + duration×speed ≤ media.duration`.
- Keyframes fully override the static prop value while present; they are
  clip-local and are re-based automatically when clips are split or trimmed.
- Transitions modulate the evaluated props (fade also fades audio); they render
  on top of keyframes, so both can coexist.
- Same-track overlap IS the crossfade idiom: overlap A and B by ~1 s and give B
  `transitionIn: {type:"fade"}` (for audio also A `transitionOut`, both with
  `curve:"power"` — see "Audio mix").
- A cut/split is just two clips: first with `duration: t`, second with
  `start: +t, in: +t×speed, duration: rest`.
- **Edit tools** (timeline toolbar picker, or V / B / R / Y / U) change what a
  clip drag does. Agents run the same edits with the patch ops `rippleTrim`,
  `roll`, `slip` and `slide` (see "Timeline edit ops").
  - **Selection (V)** — move and trim, as always.
  - **Ripple edit (B)** — drag a clip edge; everything after it on the targeted
    tracks (and the clip's own lanes) moves with it, so no gap opens or closes.
    Dragging a head keeps the clip's start and trims its source In.
  - **Rolling edit (R)** — drag a cut; the clip on one side lengthens by what
    the other loses, nothing else moves.
  - **Slip (Y)** — drag a clip to change its source In only (dragging left shows
    later source); position and length stay. Video / audio clips only.
  - **Slide (U)** — drag a clip along its track; the clip before it trims its
    tail and the clip after it its head, so the sequence length stays.
  All four are clamped to the available source media, MIN_DUR and the free
  room on the track, take linked partners with them, and refuse on locked
  clips; a readout by the pointer shows the offset while dragging.
- **Lift (;) / Extract (')** — remove IN→OUT on the targeted tracks. Lift
  leaves the gap; Extract closes it. Linked partners are cut too, locked clips
  stay whole, and IN / OUT clear afterwards.
- **Jump to cut** — `↑` / `↓` move the playhead to the previous / next clip
  In or Out. Selection first (that clip’s start then end); no selection walks
  targeted-track cuts. Source monitor: 0 / In / Out / duration. Does not change
  `project.json`.
- `bgRemove` and `chromaKey` can combine with all filters; heavy pixel work is
  automatic (only runs when those props are set).

### Project values in the editor's markup (#366)

A project can come from anywhere — an import, a backup, a template, another tool, an agent — so nothing it says is trusted as
HTML. Every value the editor writes into its own markup goes through `escapeHtml` (quotes included, so it is right inside
attributes too); only numbers, fixed text and markup the editor builds itself go in as they are. `test/html-sinks.test.js`
keeps it that way: it reads every script the editor page loads (and `desktop/`), and fails on any `${…}` of an HTML template,
or any `innerHTML` / `outerHTML` / `srcdoc` / `insertAdjacentHTML` / `document.write` / `setHTMLUnsafe` /
`parseFromString` / `createContextualFragment`, that is not escaped, a number, fixed text or markup
the check itself covers — except the reviewed places listed in `test/html-allow.json`, each with its reason. The rule is in
`test/html-check.js`. Show text with `textContent`, or wrap it in `escapeHtml(…)` when it goes into a template.

As a project loads (`applyProject`), its sizes are whole numbers 16…8192 (else the default), clip and composition times are
finite seconds, track ids are `V<n>` / `A<n>` (a clip on anything else goes to V1 / A1; a bad track entry is dropped) and a
composition needs a short plain id. A saved template's clips must sit on `V<n>` / `A<n>` tracks, or it is refused.

## Look at the footage (`montclip_frame`)

`montclip_analyze_reference` gives you the **ears** — where the cuts are, how hard
each shot hits. `montclip_frame` gives you the **eyes**. It answers with a real
image (an MCP `image` content block), so you can judge a shot instead of
inferring it from an `energy` value.

| call | returns |
|---|---|
| `{path:"/media/x.mp4", t:3.2}` | that exact frame |
| `{path:"/media/x.mp4", frames:12}` | a 4×3 contact sheet across the whole clip |
| `{path:"/media/x.mp4", frames:12, from:30, to:90}` | a contact sheet across part of it |
| `{time:8.5}` (no `path`) | the **composed timeline** at 8.5 s, graded, all tracks |

**Checking masks, crops or captions: use `{time}`.** The `path` modes
(one frame, contact sheet) decode the source file with ffmpeg, so they show the
raw footage — no masks, no crop, no blur, no titles. Only `{time}` goes
through the editor's compositor and shows what export renders.
| `{path}` with an absolute path | the file is read in place without copying into `media/` |
| `{path, text:true}` | text-only statistics (luma, colors, texture, saturation, motion) for non-vision agents |

Each answer leads with a text line naming the source, the timestamp(s) and (in
timeline mode) the clips on screen, so you always know what you are looking at.
`width` sets the pixel width in the source modes (default 768 for one frame,
320 per contact-sheet cell); a timeline still is the whole frame at up to 960 px
wide, and its reply says `Image 960x540 px = the whole 1920x1080 frame` so a
position read off it can be converted; `text:true` returns descriptive statistics instead of an image block, for
agents without vision capability — luma levels (min, p1, median, mean, p99, max,
all 0–1 like `montclip_scopes`), dominant colors, texture, saturation and
per-cell motion; `where`/`timeout` apply to timeline mode only.

The REST endpoint `/api/frame` accepts `src`, `t`, `frames`, `from`, `to`, `w`,
`q` (JPEG quality 1–31) and `text=1` (statistics mode) as query parameters.

**When it pays.** Before choosing a clip's `in` point, sample a few candidate
moments — the blueprint tells you a shot spans 2.1 s–4.9 s and reads
`energy: 88`, but only a frame tells you whether that is a car jump or a pan
across a landscape. Contact sheets are the cheap survey: one call shows you
what a whole 3-minute clip holds, then you grab single frames where it matters.
Timeline mode answers "what did I actually build?" — the same picture the user
sees and export renders, grades and transitions included.

Needs ffmpeg on PATH for the source modes. Timeline mode runs in the open editor
tab, else a headless browser, like `montclip_export`.

## Remake a reference video (analyze → blueprint → rebuild)

Given a reference edit (a reel/montage the user likes), MontClip can analyze it
and hand back an **edit blueprint** so the same idea can be rebuilt with
different footage over the same music.

**Run the analysis** (any of):
- MCP: `montclip_analyze_reference {path:"C:\\…\\ref.mp4"}` (absolute path or an
  existing `/media/...` src; copies the file into `media/` if needed)
- REST: `POST /api/analyze` body `{"src":"/media/ref.mp4", "threshold":0.3, "music":true}`
  (GET `/api/analyze?src=/media/ref.mp4` returns the cached result)
- CLI: `node analyze.js media/ref.mp4` (results also cached in `./analysis/<name>.json`)

**The blueprint** (needs ffmpeg on PATH):
```jsonc
{
  "duration": 21.4, "fps": 30, "width": 1080, "height": 1920,
  "cuts": [1.8, 3.1, ...],            // detected shot boundaries, seconds
  "shots": [                           // one entry per shot between cuts
    { "index": 0, "start": 0, "end": 1.8, "duration": 1.8, "energy": 42 } ],
  "avgShotLen": 1.4, "cutsPerSecond": 0.7,
  "beats": [0.51, 1.02, ...],          // music onsets — snap cut points to these
  "bpm": 118,                          // detected tempo
  "energy": { "step": 0.5, "values": [12, 30, ...] },  // loudness curve 0–100
  "drop": 8.5,                         // biggest musical rise — the money moment
  "music": { "name": "ref-music.m4a", "src": "/media/…", "mediaId": "m_x" }
}                                      // ^ extracted + registered by the MCP tool
```
`threshold` tunes cut sensitivity (default adapts 0.30→0.20→0.12): lower it if
obvious cuts were missed, raise it if motion is being misread as cuts.

**Rebuild recipe** — the analysis is deterministic; the creative mapping is yours:
1. `setProject`: copy the reference's `width/height/fps`; write `beats`
   (or the `cuts`) into `markers` so the user sees the grid.
2. Music: the extracted track on A1, `in:0, duration:<ref duration>`.
3. Structure: one clip per `shots[]` entry on V1 at the same `start`/`duration`
   (hard cuts by default — that's what shot detection saw). Pick source footage
   whose motion matches each shot's `energy` (calm ≤40, action ≥70), and choose
   each clip's `in` so something interesting happens inside the window.
   **Then look**: `montclip_frame {path, frames:12}` to survey a candidate clip,
   `{path, t}` at the exact moment you want, before committing to an `in`.
4. The `drop`: put the hero shot there; classic garnish = a speed ramp landing
   on it, an impact `adjust` layer (shake+rgbSplit), or a whip transition.
5. Pacing garnish to taste: shots shorter than ~0.6 s read as beat-flashes;
   `avgShotLen` tells you the reference's overall pace. Captions/grade/SFX per
   the Recipes section — the blueprint gives structure, not style.

## REST API (alternative to file editing)

Request bodies are limited: 1 MB, except `PUT /api/project`, `POST /api/scenes` and `PUT /api/ui/undo-stack` (64 MB), `POST /api/projects` (128 MB, imports and backups), `POST /api/transcript` (16 MB) and `POST /api/export/frame` (one raw frame of the largest canvas). A larger body gets **413** `{code:"BODY_TOO_LARGE", limit}` and is not kept. `POST /api/upload` and `/api/export/audio` stream to disk and have no such limit.

An `/api/` path must be written plainly: lower case, no percent-encoding, no `//`, no `.` / `..` segments, no backslash. Any other spelling that could name an API route (`/api/%72eview/…`, `/API/…`, `/api//…`, `/api/x/../…`) gets **400** `{code:"NONCANONICAL_PATH"}` before anything else is read (MontClip #326 review). In the desktop app the main process stops such a request from the editor window before it leaves, with the same check (`server/api-path.js`). Query strings may be encoded as usual. The main process also stops every request to the server that does not come from the editor window itself (a SharedWorker or a Service Worker belongs to no window), and the window starts workers only from the app's own files (`worker-src 'self'`, no `blob:`). **Who is an agent is said positively** (MontClip #369): only a request carrying the MCP client's key (`X-MontClip-Mcp`, `server/mcp-key.js`: drawn when the server starts and written to `.montclip-mcp-key` in the data folder, which is never served; `mcp-server.js` — on its own or inside the Cindy plugin's worker — reads it and sends it on every request). Any other request — the page, a worker, an iframe, another program without the key — is read like the page: a review `send:true` needs the streamer's click.

- `GET  /api/project` — current project JSON
- `PUT  /api/project` — replace project JSON (body = full document).
  **Conflict-safe**: if the body's `revision` ≤ the revision currently on disk,
  the server rejects with **409** and returns `{"error":"…","revision":<current>}`.
  Append `?force=1` to overwrite unconditionally. A request with an `X-FableCut-Project`
  header (the editor sends the id of the project it loaded) is also refused with 409 when
  another project is open (see "Projects"). Writes are atomic (tmp file +
  rename), so a crashed write never corrupts the file.
- `GET  /api/media`   — list files in ./media (name, src, size)
- `POST /api/export/interchange` — body `{format:"otio"|"fcpxml"|"edl"|"srt"|"all", filename?, sequenceId?, range?:"entire"|"in-out", keepRanges?:[{from,to}], dropFrame?, overwrite?}` writes standard timeline interchange files into `./exports/` and returns `{ok:true, format, sequenceId, revision, fps, durationTicks, durationRational, files:[{role, filename, src:"/exports/…", bytes}]}` (relative paths only; never host paths). Rejects traversal, drive letters, UNC paths, symlinks and Windows directory junctions with **403** `EXPORT_PATH_OUTSIDE_ROOT`, and refuses existing files with **409** `EXPORT_EXISTS` unless `overwrite:true`.
- `GET  /api/highlight-candidates` · `POST /api/highlight-candidates` — query/body `{sequenceId?, mediaId?, language?:"zh-CN"|"en", computeSignals?:boolean, max?:1..1000}` runs the shared `highlight-candidates.js` engine without an editor window and returns `{ok:true, projectId, scope:"sequence"|"media", sequenceId, mediaId, revision, duration, count, emptyReason, skipped:[{mediaId, reason}], candidates:[{rank, from, to, duration, when, score, reasons, reasonLabels:[{text, title}], sentenceIds, text, loudestWindow}]}`. Fails explicitly (never returning an empty candidate list) with **404** `PROJECT_NOT_FOUND` / `SEQUENCE_NOT_FOUND` / `MEDIA_NOT_FOUND`, **400** `INVALID_CANDIDATE_ARGS`, or **422** `SIGNALS_NOT_GENERATED` / `SIGNALS_MISSING` when the target or local signals are missing. `projectId` is the project the server bound the request to when it arrived (never taken from the caller); if that project is no longer open at the same revision when the result is ready (another project opened, A→B or A→B→A, or an edit), the answer is **409** `CONTEXT_STALE` (上下文已失效) and no candidates. On a timeline, a sound source whose media entry, `src` or file is gone is left out, as in the Transcript tab, and listed in `skipped` (`MEDIA_ENTRY_MISSING` · `MEDIA_SOURCE_MISSING` · `MEDIA_FILE_MISSING`; ids only, no paths); when every source is gone and there are no caption sentences: **422** `NO_ANALYZABLE_MEDIA` (无可分析素材) with `skipped`. A `mediaId` named on its own whose file is gone still fails with `SIGNALS_MISSING`.
- `GET  /api/media-info?src=/media/x.mp4` → `{src, info}` · `POST /api/media-info {srcs:[…], stat?}` →
  `{info:{src: info}}` (up to 2000; `stat:true` answers only `{size, mtimeMs}`, no ffprobe —
  how the editor checks for offline files) — a file's metadata from ffprobe: `size`, `fps`, `codec`,
  `audioCodec`, `audioChannels`, `sampleRate`, `bitrate`, `duration`, `width`, `height` and
  `probe` (`"ffprobe"`, or `"stat"` when only the size could be read). `info` is `null` when
  the src names no file under `/media/` or `/library/`. Cached per file version.
- `POST /api/proxy {srcs:[…], height?:540|720|1080}` → `{status:{src: status}}` queues proxies
  (ffmpeg, one at a time); `POST /api/proxy/status {srcs}` → `{status:{src: status | null}}`;
  `POST /api/proxy/delete {srcs}` → `{deleted:{src: n}}`. A status is
  `{state:"ready", src:"/proxies/…", width, height, size}`, `{state:"queued"|"running", progress, height}`,
  `{state:"failed", error}` or `{state:"none"}` (`null` = no such source file). Progress and
  results are also pushed as SSE event `proxy` (`{src, status}`). `GET /proxies/<name>` serves
  a proxy file from `analysis/proxies/`. `/api/proxy` answers 503 without ffmpeg.
- `POST /api/relink/candidates {media:[{id, name, src?, size?, kind?}]}` →
  `{candidates:{id:[{src, name, size, score, why}]}}` — where a missing file might be now:
  files under `media/` and `library/` (subfolders included) of the same kind, ranked by
  name (same name, same name with another extension, similar name) and size, best 5 each.
- `GET  /api/projects[?archived=only|all]` → `{active, projects:[{id, name, active, archived, notes, tags, created,
  opened, modified, width, height, fps, duration, clips, media, thumb}], templates:[…]}` ·
  `POST /api/projects {action, …}` — the actions of `montclip_projects` (plus `import {project, name?}`).
  The answer depends on the action: `{id, project}` for open / new / duplicate / update / archive /
  unarchive / import (plus `from` when the open project changed, `already` when it was open), `{id, deleted}`
  for delete, `{templates}` for templates, `{template}` for save_template (the saved one) and
  `{template, deleted}` for delete_template · `GET` / `PUT /api/projects/thumb?id=`
  — a project's JPEG thumbnail (1 MB max). SSE event `projects` (`{action, id, active}`) after each
  change. See "Projects".
- `GET  /api/scenes` → the open project as one `montclip.scenes` document (every sequence, cut points in
  120000/s integer ticks, media with size + SHA-256). `POST /api/scenes` (body = that document,
  optional `x-montclip-base-revision` header or `baseRevision` in the body) → `{ok, revision,
  activeSequenceId, addedMain, sequences}`; **409** `CONFLICT` when the project is newer, **400**
  `INVALID_SCENES` / `PROTOTYPE_KEY` when the package is not one. See "Multi-sequence packages".
- `GET  /api/versions[?project=]` → `{project, versions:[{v, name, note, kind, created, revision, clips, duration,
  final}]}` (newest first; default the open project) · `POST /api/versions {action, project?, version?, …}` —
  `save {name?, note?, final?}` → `{project, version}` · `diff {version, to?}` → `{same, lines, added, removed,
  changed, mediaAdded, mediaRemoved, settings}` · `restore {version}` → `{restored, saved}` · `update {version,
  name?, note?, final?}` → `{version}` · `delete {version}` → `{deleted}`. `GET /api/versions/file?project=&version=`
  is that version's document; `GET /api/projects/backup?id=` a project with all its versions (import it with
  `POST /api/projects {action:"import", project:<the backup>}`). SSE event `versions` (`{project, action}`). See "Versions".
- `POST /api/mobile-cut` (Cindy embedded worker only, #480) takes
  `{action:"cut", project, expectedRevision, from, to}` for the active project. Times are seconds,
  using the existing `extract` operation. Success returns `{project, revision, next}`.
  Keep `next` in the originating task. On explicit undo or redo, post that exact object
  (action, project, cutId, version, expectedRevision) to the same route and replace it with the
  returned one. Only the latest cut in this running engine is reversible. On conflict (409),
  lost response or restart, discard the receipt and reload. Never substitute desktop undo
  or ordinary version restore. See the #480 ADR for writer and integration limits.
- `GET  /api/library?dir=sfx|elements|svg|fonts|presets|templates` — list library assets
- `GET  /api/presets` · `GET /api/templates` — the saved presets / templates, validated (bad files skipped);
  `POST /api/presets {preset}` · `POST /api/templates {template}` — validate one and save it as
  `library/presets/<id>.json` / `library/templates/<id>.json`, returning `{id, name, file}`
- `POST /api/upload?name=foo.mp4` — raw body saved into ./media, returns `{src}`. The file keeps its name,
  Chinese included; only what Windows refuses changes (`Delivery.mediaFileName`, the rule exported files follow), and
  a name already taken gets `_1`, `_2`, …. URL imports and `montclip_import_media` name their files the same way.
  MP4/MOV/M4V uploads are auto-remuxed with `+faststart` (needs ffmpeg on PATH). A name a browser would run or render
  as a page (`.js`, `.mjs`, `.html`, `.htm`, `.xhtml`, `.xml`, `.css`, `.wasm`, …) is refused with **415**
  `{code:"UPLOAD_TYPE_REFUSED"}` before anything is kept (#366). Whatever `media/`, `library/`, `exports/`, `previews/`
  and the proxies hold is served with `X-Content-Type-Options: nosniff`, and with its own type only when it is footage,
  a picture or a font — anything else goes out as `application/octet-stream`. The editor page itself (`index.html`)
  carries a `Content-Security-Policy` in the browser and in Cindy too: its own scripts only (and the `blob:` /
  WebAssembly MediaPipe needs), no inline script, no eval; other sites only Google Fonts and cdn.jsdelivr.net, which the
  editor reaches only after the streamer agrees. The desktop window keeps its own, stricter policy.
  Files copied straight into ./media by external tools skip this — remux big ones
  yourself (`ffmpeg -i in.mp4 -c copy -movflags +faststart out.mp4`) or playback stalls.
- `POST /api/import-url` — body `{url:"https://…"}` downloads the file into
  `./media/` and returns `{src,name}` (same-origin `/media/…`, like upload).
  HTTPS only; rejects localhost, private/link-local/CGNAT addresses, and
  redirects to those. Remote SVG is refused (`/media/*.svg` is served
  same-origin as `image/svg+xml` — a scripted SVG opened as a document would
  run on the editor origin). Does not write `project.json` — register the media
  afterwards (UI and `montclip_import_media` do this). Do **not** put a
  raw `https://` URL (or another origin, including `localhost` on a different
  port) in `media.src`: canvas CORS would taint the compositor and Fast /
  WebCodecs export cannot JPEG-encode. Import into `./media` so `src` is
  `/media/…`, or serve the remote with `Access-Control-Allow-Origin`.
  **Where the desktop app is the engine it answers 403 `{code:"NETWORK_DISABLED"}`**, and so does
  `montclip_import_media` with an `https://` path, by the same judgment (`server/url-import-policy.js`): this
  process runs as the desktop app, or the data folder's writer lock is held by a live desktop engine (#375).
- `POST /api/import-url/confirm {url, session?}` — embedded in Cindy, the plugin worker only (#375, PG 6937788935):
  before the assistant downloads from a URL, a card on the streamer's editor window asks with the site's name,
  「下载」 / 「不要」 (focus on 「不要」; Esc or closing it is 「不要」). It is an `importurl` job on the editor's queue,
  open windows only (none: 409 `EDITOR_NOT_READY`), and its result is `{allowed}`; nothing is downloaded by it.
  `montclip_import_media` asks it for each URL and downloads only after a yes; it remembers the answer for its task
  while it runs — a yes is not asked again, a no stays `IMPORT_URL_DECLINED` and is not asked again. There is no
  "always allow". A URL the streamer pastes herself (「+ URL」) is not asked about. The card's words are placeholders
  until JJ finalizes them (`ui-preferences.js` `iu-*`).
- `POST /api/sentence-tail` (body: up to 5 s of mono 16 kHz little-endian float32 PCM) → `{end}`: where the
  last speech in that window ends, seconds from its start (`null` for silence), found by the local Silero VAD
  v5.1.2 (`engine.auditionVad` in `desktop/asr-manifest.json`); 503 `{end:null}` when it is missing. Used only by
  the sentence dialog's 〔试听到下一句说完〕, which plays through the next caption and its natural tail; nothing
  is written to the project.
- `GET  /api/transcript?src=/media/x.mp4` → `{transcript}` (`null` when the file has none yet; 404 when the
  file is missing) · `POST /api/transcript?src=` (a transcript document) → `{src, words}` ·
  `POST /api/transcript/status {srcs}` → `{status:{src: {words, language, model, duration, created} | false | null}}` ·
  `POST /api/transcript/delete {src}` → `{deleted}`. SSE event `transcript` (`{src}`) after each save or delete.
  `POST /api/transcribe/request {transcribe:{srcs, model?, language?, again?}, where?}` queues a transcription
  on the export-job queue (poll `GET /api/export/job?id=`); the tab saves each transcript, and the job's
  `result` lists `done`, `skipped` and `failed`. See "Transcripts and text-based editing".
- `GET /api/asr/status` → `{model, engine:{ready}, vad:{ready}, asr:{ready, where, missing, bad}, punct:{…}}` ·
  `POST /api/asr/transcribe {src}` → `{src, words, duration, speech, punctuated}` once the transcript is saved
  (one file at a time; progress as SSE event `asr` `{src, frac}`; 409 `{code}` for `ASR_BUSY`,
  `ASR_MODEL_MISSING`, `ASR_ENGINE_MISSING`, `ASR_CANCELLED`) · `POST /api/asr/cancel` → `{cancelled}`. The server
  never downloads a model.
- `POST /api/songs {src, again?}` → 202 `{src, state, done, total}` starts reading a file for songs, or carries
  on from the first segment not read yet (`again:true` forgets what was read) · `GET /api/songs?src=` →
  `{src, key, state, done, total, complete, scanned, songs}` (songs in file seconds; state `running` · `done` ·
  `stopped` · `failed` · `none`) · `POST /api/songs/cancel {src}` stops it, keeping what was read. SSE event
  `songs` (`{src, state, done, total}`) after each segment. See "Songs in a recording".
- `POST /api/media-backfill {updates:[{id, src, duration?, durationFrom?, durationUnknown?}]}` →
  `{via:"editor", editors}` when handed to open SSE clients, or `{via:"server", changed, revision}` when saved
  directly with no editor connected. Editor delivery is not a disk-save acknowledgement; the editor saves through
  `PUT /api/project`. Non-finite lengths are ignored, and existing lengths, relinked and removed entries are kept.
- `POST /api/repair {src}` → `{job, status, progress, phase}` (a job; the same src while it runs joins it) ·
  `GET /api/repair/job?id=` → the same, with `result {src, name, kind, duration, preparation, encoder?, …details}`
  when done or `error {code}` · `POST /api/repair/cancel?id=`. Writes `<name>.repaired.mp4` into `./media/`;
  registering it is the caller's job (see "Media management").
- `POST /api/denoise` — body `{src:"/media/…", amount:"light"|"medium"|"strong"}`: writes a
  noise-reduced FLAC of the whole file into `./media/` (reused if it exists) and returns
  `{src, name, duration, channels}`. Does not touch `project.json` (see "Audio mix").
- `POST /api/analyze` — body `{src:"/media/ref.mp4", threshold?, music?}`: analyze a
  reference video into an edit blueprint (see "Remake a reference video"); extracts
  its music into ./media. `GET /api/analyze?src=…` returns the cached blueprint.
- `GET  /api/frame?src=/media/x.mp4&t=3.2` — one JPEG still of a source clip, the
  "eyes" to go with `/api/analyze`'s ears (see "Look at the footage"). Optional
  `w` (pixel width, default 768) and `q` (ffmpeg `-q:v` 1–31, default 4).
  `&frames=N[&cols=][&from=][&to=][&w=320]` instead returns one N-up **contact
  sheet** across the clip (N 2–60; `cols` omitted → the squarest layout, so 6
  frames give 3×2 rather than 4×2 with two black cells). `src` must name an
  existing file under `/media/` or `/library/` (404 otherwise). `?path=` reads
  any file on the machine but only with the MCP client's key (`X-MontClip-Mcp`,
  see the start of this section; the old `X-FableCut-Client: mcp` header no longer
  counts) — without it the request is refused (403 `MCP_KEY_REQUIRED`) before the
  path is even resolved. Results are cached in
  `analysis/frames/` keyed by source path, size and mtime; the cache is capped
  (500 files / 128 MB, oldest first). The response carries
  `X-FableCut-Frame-Times` (comma-separated sample times, so a sheet's cells can
  be mapped back to timestamps) and `X-FableCut-Frame-Source`.
- `POST /api/scopes/request` also takes `{"image":true}`, which makes the editor
  return the measured still as a JPEG data URL in `result.image` — how
  `montclip_frame {time}` shows an agent the composed program picture.
- `POST /api/ui/command {cmd, t?}` — ask the open editor tab to run `undo`, `redo`,
  `seek` (`t` seconds) or report its `state`. The undo stack lives in the tab, so
  this is how something outside it (an agent, a side panel) undoes. The tabs get SSE
  event `ui-command` `{id, cmd, t?}`; the first to answer on
  `POST /api/ui/command/result {id, ok, code?, time, undo, redo, revision, clips, duration}`
  wins and its answer is the reply (`ok:false` with `NOTHING_TO_UNDO`, `NOTHING_TO_REDO`
  or `UNKNOWN_CMD`). No tab within 4 s → **409** `{code:"NO_EDITOR"}`: use versions.
- `GET /api/ui/undo-stack?project=` → `{stack}` · `PUT /api/ui/undo-stack?project=`
  `{sequence, revision, current, media, undo, redo, time}` (64 MB) ·
  `POST /api/ui/undo-stack/time?project= {t}` — the editor tab's undo history, kept
  per project (`analysis/undo/<id>.json`, at most 100 steps each way; `project` is
  the `X-FableCut-Project` id, `default` before projects are used). The editor writes
  it after each save and each outside edit, and a page that loads or switches to the
  project puts it back — Cindy reloads a task's editor tab when the task comes back.
  `current` is the timeline the steps lead to: when it differs from what is on disk
  (an agent edited while no tab was open), that change becomes an undo step of its own.
  The playhead is kept as the page goes away. Deleting the project deletes it.
- `GET  /api/events`  — SSE: named event `change` when project.json, ./media or
  ./library changes; named event `profiles` when `encoding-profiles.json` changes
  (UI refreshes the export-profile list only — no project reload); named event
  `proxy` as a proxy is queued, makes progress, finishes or is deleted
- Fast / WebCodecs export (browser compositor → server ffmpeg):
  `GET /api/export/ffmpeg` → `{available}` · `GET /api/export/profiles[?detail=1]` →
  `{default, profiles, issues}` · `POST /api/export/begin`
  `{fps,name,mode?,profile?,hasAudio?,pixelFormat?,width?,height?,check?}` → `{id,mode,profile?,label,summary}`
  (`fps` is required — pass `project.fps`, no server-side default;
  `mode` is `"jpeg"` (default, Fast) or `"annexb"` (WebCodecs H.264 elementary stream);
  jpeg **400** if `profile` is not a defined id, or if ffmpeg rejects its args in the dry run;
  optional `pixelFormat:"rgba"` plus `width`/`height` pipes raw canvas frames instead of JPEG)
  · `POST /api/export/frame?id=` (JPEG body for jpeg mode; raw RGBA if `begin`
  used `pixelFormat:"rgba"`; Annex-B for annexb — one POST may concatenate frames
  or AUs. Must be after audio; ffmpeg is spawned on the first frame in both modes)
  · `POST /api/export/audio?id=` (WAV body — must be sent before the first frame)
  · `POST /api/export/end?id=[&discard=1]` → `{src}` under `/exports/`; **500** with `code`
  `EXPORT_BLANK_PICTURE` / `EXPORT_BLANK_SOUND` / `EXPORT_BLANK_BOTH` when the file came out black or
  silent from start to end while the footage in `check` (`{video:[{t, src, at}], audio:[{src, at, dur}]}`) is not
- Export jobs (what `montclip_export` drives): `POST /api/export/request`
  `{range? | start?+end? | segments?:[{start, end, label?}], concat?, idempotencyKey?, preview?, profile?, preset?, delivery?, outputs?, where?:"auto"|"tab"|"headless"}` → `{id, status, via, …}` (with `idempotencyKey`, an in-flight match returns the same job id, a finished match whose output still exists in `exports/` returns `replayed: true`, a multi-segment retry re-encodes only missing segments, and mismatched parameters return **409** `IDEMPOTENCY_CONFLICT`)
  (409 if one is already running, or nothing can render it). `start` / `end` at the top level are the same as
  `range:{start, end}` (both given: they must agree, else `RANGE_CONFLICT`; one alone: `RANGE_INCOMPLETE`). Any other
  field, at the top level or inside `range`, is refused with **400** `{code:"UNKNOWN_FIELD", fields, error}` and nothing
  is exported — it is never dropped to export the whole timeline (#337) · `GET /api/export/job?id=`
  → `{status: pending|running|done|failed|cancelled, progress 0–1, src, error, code}` ·
  `POST /api/export/job/cancel?id=`. The editor tab side: SSE event `export`
  (a ticket), `GET /api/export/job/ticket?id=`, `POST /api/export/job/claim?id=`
  (first tab wins, else 409), `POST /api/export/job/report?id=`
  `{progress} | {status:"done", src} | {status:"failed", error}` → `{cancel}`; an empty
  report `{}` is the tab's heartbeat, sent every 5 s while it runs a job.
- **Which project and task** (MontClip#215 E5a): an export job, its ticket and `GET /api/export/job` carry
  `project` (the project open when it was asked for) and `session` (the Cindy task that asked, else `null`). `session`
  is taken only from the plugin worker's own request (`X-MontClip-Session`, embedded in Cindy); a page's body or URL
  never names a task, and without `MONTCLIP_HOST=cindy` it is always `null`. A request naming another `project` than
  the open one is refused **409** `EXPORT_PROJECT_CHANGED`; when another project is opened while the job waits or runs,
  it ends `failed` with that code, the tab is told to stop, and a late `done` is not taken. A task's export ticket goes
  only to the editor connections bound to that task, and only one of them can claim it (see "Embedded in Cindy").
- **One job at a time** on that queue: exports, scope readings (`/api/scopes/request`,
  `montclip_scopes`, `montclip_frame {time}`), tracking and transcription. While one is
  unfinished every request answers **409** `{code:"JOB_BUSY", busy:{id, kind, status, via,
  progress, since}, error}`; `error` gives the exact cancel call (`montclip_export
  {cancel:"x_…"}` · `POST /api/export/job/cancel?id=x_…`), which works for any kind.
  A tab that does not claim a job within 20 s, or claims it and then sends no report for
  20 s while its owning tab is hidden or its SSE connection is closed,
  frees the queue: the job ends `failed` with `code:"EDITOR_STOPPED_ANSWERING"` (or
  `EDITOR_DID_NOT_ACCEPT` in desktop mode when no tab took it) and a reason; it is not
  run again elsewhere, since the quiet tab may be half-way through it. A tab that reports
  after that is answered `{cancel:true, code, error}` and tells whoever is at it in plain words
  (JJ v2: no code or raw English on the page), with 〔复制问题信息〕 / "Copy problem details",
  which copies the log line — code and raw error, with viewer names and uids, keys / tokens and
  the home folder taken out (`problem-redact.js`, `POST /api/problem-details`) — under the small print 「复制的内容不含你的文件夹路径、密钥和观众信息。」.
  The raw line goes to the console. A headless job may stay quiet 120 s. The MCP
  tools cancel the job they started when their wait times out, loses track of it, or the
  caller cancels the call (an export past its `timeout` keeps running; its id is in the reply).

## Recipes

**Assemble a rough cut**: clips back-to-back on V1; each `start` = running sum
of previous durations.

**Insert / replace at playhead (3-point editing)**: load media into the Source
monitor (double-click a bin item or timeline clip), mark the window with I/O,
then `,` (insert icon) splits straddling clips on targeted tracks at the
playhead, ripples everything later to the right by the window length, and drops
the Source window in — video brings its linked audio stems. `.` (replace icon)
overwrites instead: punches the placement tracks (V1 + linked stems) over
[playhead, +window) with no ripple. Placement lanes are resolved against the
live track list and follow targeting — if V1 / A1 / A2 were removed or
untargeted, the lowest remaining targeted lanes of the right kind are used
instead. Locked clips are never punched or split. A locked clip loaded into
Source can't be retargeted with `.` (toast) until it is unlocked. When Source was loaded *from* a timeline
clip, `.` instead retargets that clip's In/Out (and its linked stems) and
ripples later clips on its tracks if the duration changed.

**Ripple delete**: select clip(s), then ⇧Del or the timeline-toolbar **Ripple
delete** — removes the selection (linked partners included) and pulls later
clips left on each targeted track to close the gap. Plain Del lifts (leaves a
gap). Sync lock applies: linked partners on untargeted tracks move with the
ripple, and locked clips are neither deleted nor moved. An unselected clip that merely *overlaps* the deleted range stays put —
its overlap ends up bridging the shifted-in clip, so a crossfade across the cut
survives.

**Tighten a cut without breaking the rest**: Ripple edit (B) on the tail of the
shot that runs long — the rest of the edit follows. To change where a cut
falls between two shots without shifting anything else, Rolling edit (R) the
cut. To keep a shot's timing but use a better take of the same moment, Slip
(Y) it. To pull a whole segment out of the middle: set IN / OUT around it and
Extract (').

**Jump to cut**: select a clip, then ↑ / ↓ — playhead snaps to its In, then
Out (further taps walk neighboring cuts). No selection → previous / next cut
on targeted tracks. Source monitor: same keys jump among 0 / In / Out / duration.

**Protect finished work**: lock the lanes you are done with (`lockedTracks`,
or the padlock), e.g. `setProject {lockedTracks:["A3"]}` for a music bed. Now
insert, ripple delete and close gap re-time the picture without touching it.
To try an alternative without deleting a clip, disable it (⇧E / `disabled:true`).

**Title card**: `{kind:"text", mediaId:null, track:"V2", props:{text,fontSize,color}}`.

**Music bed**: audio file on A1, `props.volume: 0.3`, trim with `in`/`duration`.

**Level a voice-over edit**: `montclip_normalize_audio {clipIds:[…every VO clip…], target:-16}`
so all takes sit at one loudness, then keep the music on its own lane and pull
that lane down: `{op:"setTrack", id:"A3", set:{gain:-14}}`. Then dip it under the
voice: `montclip_auto_duck {clipIds:[<music clip>], under:["A1"], amount:-10}`.

**Cut a montage to the music**: put the shots on V1 in the order you want (rough
lengths are fine) and the music on an audio lane, then
`montclip_beats {clipId:<the music>, retime:{every:2}}` — each shot gets two beats
where its footage allows (fewer when it runs out; clips past the music keep their
length; one with less than a beat of footage refuses the re-cut), the cuts land on the beat. `every:1` for a fast reel, `4` for a calm one;
re-cut the part after the drop separately with `retime:{from:<the drop>, every:1}`.
For an edit whose cuts are already chosen, `snap:true` just nudges each one onto
the nearest beat (cuts on untargeted tracks, beside locked clips, or without spare
footage to reach it stay where they are; the reply counts them). Check a cut with `montclip_frame` before exporting.

**Tighten a talking-head take**: lock the music lane (`setProject {lockedTracks:["A3"]}`),
then `montclip_silence {clipIds:[<the take>]}` to see the pauses (it does the
listening; `montclip_frame` only shows the picture, handy to check a cut won't land
mid-gesture), and `montclip_silence {clipIds:[<the take>], cut:true}`. Add
`{op:"crossfade", ids:[…]}` on the new audio cuts if a breath clicks.

**Cut an interview down by text**: lock the music lane, `montclip_transcribe {clipIds:[<the interview>]}`
to read what was said (name the speech clips, or the music bed is transcribed too), decide what stays, then
`montclip_transcribe {clipIds:[<the interview>], find:["the sentence to drop", "and this one"], cut:true}`.
Then `montclip_silence {clipIds:[…], cut:true}` for the pauses that are left.

**Caption a talking-head reel**: finish the cut first, then
`montclip_captions {style:"highlight", clipIds:[<the talking-head clips>]}` (name the speech
clips, or a music bed with vocals gets captioned too), `montclip_frame {time:<mid-sentence>}` to
check the size and placement, and `montclip_captions {export:"srt"}` for the
platform's own subtitle upload.

**Center a mono stem**: linked or standalone audio clip with `props.pan: 0` (inspector **Pan** slider, −1…+1). Stereo video stems default to L `−1` / R `+1`; set A1 to `0` to center that channel in the mix. A mono file's single stem is already centred.

**Cinematic grade**: `props.filterPreset: "teal-orange"` (tweak with
`temperature`/`vignette` on top).

**Balanced, contrasty base grade** (then measure with `montclip_scopes`):
`{op:"setGrade", id, grade:{contrast:1.15, pivot:0.42, shadows:-10, highlights:-20, highSoft:30, saturation:108}}`.
Teal shadows / warm highlights: add `lift:[-0.034, 0.008, 0.012, 0]` and `gain:[0.04, 0, -0.06, 0]`.
Film-style S-curve, muted greens, yellows pushed toward orange:
`grade:{curves:{y:[[0.25, 0.2], [0.75, 0.82]]}, hueSat:[[115, 0.7]], hueHue:[[60, -12]]}` —
then `montclip_scopes` to check the blacks didn't crush.
A grade on an adjustment layer over the whole edit = one look for every shot.

**Green-screen composite**: subject clip on V2 with
`props: {chromaKey:"#00ff00", chromaTolerance:30, chromaSoftness:15}`,
background footage on V1.

**Remove background without a green screen** (people):
`props: {bgRemove:true}` — then put anything behind it on V1.
It works once the user has confirmed the MediaPipe download in the browser editor
(an agent cannot confirm it). Consent belongs to that page only: use `where:"tab"`
to export from the browser page where the user enabled it. The loader pins MediaPipe
`0.1.1675465747` and verifies the size and SHA-256 of all nine runtime files before
executing any downloaded code; JS, both WASM variants, both models and graph/data
are resolved only to verified browser-local Blob URLs. Unknown resource names,
redirects or integrity failures refuse loading; there is no unverified fallback.
No bytes are persisted, and consent remains page-local. See `licenses/mediapipe/README.md`
for exact sources and license/provenance limits. A fresh headless page
cannot inherit that consent and reports `BG_REMOVE_UNAVAILABLE` instead of exporting
the original background. Fast and WebCodecs export verify every required frame mask;
disabled tracks/clips and clips outside the export range do not block export.
Realtime recording cannot guarantee exact masks and refuses these clips. Composed
frame/scopes requests also fail if a required mask is unavailable. After a download
failure, the user can enable AI background removal again to retry; preview and export
do not initiate retries. To export with the background, explicitly turn off `bgRemove`.

**Picture-in-picture**: clip on V3 with
`props: {scale:0.35, x:380, y:-200, cornerRadius:24}` — add
`transitionIn: {type:"slide-right", duration:0.5}` to fly it in.

**Slow motion / timelapse**: `props.speed: 0.5` (half speed) or `4` (4×).
Remember the source window is `duration × speed`.

**Speed ramp** (the reel move — fast into slow on the beat):
`keyframes: { speed: [ {t:0, v:3}, {t:1.1, v:3}, {t:1.3, v:0.4, "ease":"ease-out"} ] }`
— sync the drop (t:1.3) to a marker; add `transitionIn:{type:"whip",duration:0.2}` before it.

**Impact hit**: adjustment layer, 0.25–0.4 s at the hit:
`{kind:"adjust", track:"V3", props:{shake:20, rgbSplit:8}}` + `impact-hit.mp3`
from `library/sfx` on A2.

**VHS / glitch look**: `props: {rgbSplit:4, grain:35, saturation:120}` +
`library/elements/vhs-scanlines.svg` on V3 with `blend:"soft-light", fit:"stretch"`.
Cut between shots with `transitionIn:{type:"glitch",duration:0.3}`.

**Film look**: adjustment layer across the whole edit:
`props: {filterPreset:"cinematic", grain:18}` — one clip grades every shot.

**Neon caption**: `props: {glow:60, glowColor:"#22d3ee", color:"#ffffff",
font:"Bebas Neue", textAnim:"wave"}` on a dark shot.

**Light leak accent**: `library/elements/light-leak-warm.svg` on V3,
`props:{blend:"screen", fit:"cover", opacity:0.7}`, 1–2 s at scene changes,
`transitionIn/Out: fade`.

**Light-leak / dust overlay**: element from `library/elements` on V3 with
`props: {blend:"screen", opacity:0.6, fit:"cover"}`.

**Reel caption**: text clip with `props: {textAnim:"word-pop", wordRate:0.15,
strokeWidth:6, bgColor:"#000000", bgOpacity:0.45, fontSize:88}`. `karaoke`
dims words until "spoken"; `typewriter` for terminal vibes.

**RTL / Hebrew / Arabic caption**: omit `direction` (defaults to `"auto"`) or set
`direction:"rtl"` explicitly; pick a font with the script's glyphs (Google Fonts
work). Animations wipe and stagger in reading order automatically. `letter-pop` /
`wave` animate whole words on Arabic/Indic lines (not isolated letters) so
cursive joining stays correct.

**Branded title**: `props: {font:"Bebas Neue", weight:700, letterSpacing:6,
uppercase:true, color:"#ffffff", color2:"#7b6cff", textShadow:20}` — another Google
Font works too, once the user confirms loading it.

**Kinetic font-cut title** (rhythmic typeface cuts on the beat, then settle):
`props: {font:"Bebas Neue", fontSize:120, uppercase:true, color:"#ffd166",
textAnim:"font-cut", fontCutSet:["Anton","Bebas Neue","Archivo Black","Oswald"]}`.

**Elegant clip-on title** (letters wipe in): `props: {font:"Playfair Display",
fontSize:88, color:"#ffffff", color2:"#ffd166", letterSpacing:2,
textAnim:"clip-reveal"}` — centered, one clean sweep.

**Lower-third reveal**: `props: {font:"Archivo Black", fontSize:92,
uppercase:true, textAnim:"rise-mask", y:<height*0.30>}` — the line rises from
behind its baseline. Pair with a `serifDrop`/`zoom-in` kicker above it.

**Custom font**: drop `MyBrand.ttf` into `library/fonts/`, then
`props.font: "MyBrand"`.

**Animated sticker**: author an SVG (convention above) into `library/svg/`,
register `{kind:"svg", src:"/library/svg/foo.svg"}`, clip on V2/V3. Scale/move/
rotate with normal props & keyframes; the SVG's own CSS animation plays on top,
frame-accurately.

**Whoosh on a cut**: 0.4 s sfx clip from `library/sfx` on A2 aligned to the cut.

**Ken Burns** (slow push on a photo):
`keyframes: { scale:[{t:0,v:1},{t:D,v:1.2,ease:"linear"}], x:[{t:0,v:0},{t:D,v:-40,ease:"linear"}] }`.

**Crossfade**: overlap two clips on the same track by ~1 s; later clip gets
`transitionIn: {type:"fade", duration:1}`. For audio give the earlier clip the
matching `transitionOut` and both `curve:"power"` (or select a clip and press
Shift+D in the editor).

**Whip-pan cut**: A gets `transitionOut:{type:"whip",duration:0.25}`, B gets
`transitionIn:{type:"whip",duration:0.25}`.

**Beat-synced cut**: write beat times into `markers`, then align clip `start`s
to them (the UI also snaps drags to markers).

**Label the structure**: write named, coloured markers for sections the user
can jump between (⇧M / Alt+⇧M, or the Markers list):
`setProject {markers:[{t:0,label:"intro",color:"blue"},{t:8.5,label:"drop",color:"red"},{t:24,label:"outro",color:"purple"}]}`.
`setProject` replaces the whole list — include the existing markers you want to keep.

**Music fade-out**: audio clip `keyframes: { volume:[{t:D-3,v:0.8},{t:D,v:0}] }`
or simply `transitionOut: {type:"fade", duration:3, curve:"exp"}`.

**Pulse / emphasis**: `keyframes: { scale:[{t:0,v:1},{t:0.3,v:1.12},{t:0.6,v:1}] }`.

**Reframe horizontal → vertical**: keep a wide composition canvas and crop for
delivery — e.g. `width:1920, height:1080` with
`exportFrame:{x:656,y:0,w:608,h:1080}` (9:16 fitted to canvas height). Position
footage with clip `x`/`y`/`scale`; the export frame can be dragged in the UI.
Omit `exportFrame` to export the full canvas.

**Vertical reel**: set project `width:1080, height:1920`; use the UI's safe-area
guides (▦) to keep captions out of platform UI zones.

**Project frame rate**: set `fps` in `project.json` (or the Program Monitor FPS
dropdown — 24 / 25 / 30 / 50 / 60). Preview stepping, timecode frames, Fast /
WebCodecs / Realtime export, and `/api/export/begin` all use this value; pass the same
`fps` when starting an export via the API.

## Export

In the desktop app, local media have **Show in folder**; a finished row of the export queue has 保存 and 重试 only (#283).
Workspace lookups reject symlinks and directory junctions. After a native Save dialog
completes, the main process remembers the chosen destination for that export's `src`
for this app session; revealing it selects the saved file even after the workspace
copy is removed. The renderer receives no absolute path. Missing files report failure.

Export is the Export button → dialog, or `montclip_export` from an agent (below). Three engines:

1. **Fast** — browser renders each frame with the normal compositor (SVG, keys,
   AI masks), streams JPEGs + an offline WAV mix to the server; a single ffmpeg
   pass encodes them via an **encoding profile** into `./exports/`. Quality /
   software path. From the Export dialog it runs **in the background**
   (`bg-export.js`, MontClip#263): a hidden page of the editor (`/?exportWorker=<id>`)
   renders a copy of the timeline taken when Export is clicked, so the progress
   window can be closed and editing goes on; later edits are not in that file. The
   top bar's Export button shows ⬇ … until the first progress message, then ⬇ N%, at every width (its tooltip and
   label say Preparing export… / Exporting N%); the progress title shows the wait line (see "From a long recording to the
   first slice"). The button reopens the progress window
   (Cancel). The toast and queue name the file; only a changed timeline adds the
   click time (HH:MM) and asks to export again to include later edits. Readback
   warnings precede that message on a separate line. One background export at a time. It stays in the window
   (the old progress window) while a composition is open for editing or the range
   uses `bgRemove`. Agent exports (`montclip_export`) are unchanged.
2. **WebCodecs** — same frame-accurate compositor loop, but the browser’s
   `VideoEncoder` produces Annex-B H.264 (Main 4:2:0) and the server stream-copies
   (`-c:v copy`) while muxing the WAV. Faster uploads, less server CPU. Requires
   Chromium-class `VideoEncoder` with `avc: { format: "annexb" }` plus ffmpeg.
   Runs in the window: keep it open until it finishes.
   Encoding profiles do not apply (the bitstream is already encoded). No ffmpeg-style
   CRF — quality is bitrate + VBR/CBR (export dialog; remembered in localStorage).
   Optional `bitrateMode: "quantizer"` (fixed QP) exists in the spec but is rarely
   supported by hardware encoders with Annex-B. Unavailable while an `exportFrame`
   crop is set — use Fast for cropped delivery.
3. **Realtime (MediaRecorder)** — automatic offline fallback when the server,
   ffmpeg, or WebCodecs is unavailable. Plays the timeline once and records it;
   keep the tab focused.

Fast and WebCodecs export decode MP4 / MOV clips (including orthogonal rotated / mirrored phone footage via `tkhd` display matrices) with WebCodecs
(`mp4-demux.js` + `VideoDecoder`), frame-exact. Both direct decode and `<video>` seek read a frame by one rule
(`MontClipMp4.pickFrame`: the latest frame at or before the wanted moment + 1 ms). AI
background removal (`bgRemove`) clips (and any non-orthogonal `tkhd` track) use the `<video>` element, pausing on each target frame and holding the timestamp-verified `VideoFrame` (or a frozen `<canvas>` copy for `bgRemove` mask + draw) instead of drawing the live element; any other file that can't be read frame by frame (MKV, WebM,
fragmented MP4, a codec the decoder lacks) stops the export before anything is rendered (`EXPORT_CANT_START_PICTURE`,
all such clips in one sentence), and a decode error or a frame that doesn't arrive in time stops it with a code
(`EXPORT_PICTURE_UNREADABLE`, `EXPORT_CUTOUT_FRAME_LOST`, `EXPORT_FRAME_NOT_PRESENTED`) — there is no quiet fallback (#472). `EXPORT_CANT_START_PICTURE` and `EXPORT_PICTURE_UNREADABLE` stay pinned with a 〔帮我修好〕 button that batch-saves readable copies.

The exported span is chosen in the Export dialog (**Range**: Entire
timeline / IN–OUT). IN–OUT is the default when `inPoint` / `outPoint` are
set; pick Entire timeline to keep those markers for split/trim. Effective
IN/OUT export bounds are clamped to `projDur` so an IN past the last clip
cannot produce a one-frame black file.

1. Entire timeline (or no markers) → the whole timeline
2. IN–OUT, IN only → from `inPoint` to the end
3. IN–OUT, OUT only → from the start to `outPoint`
4. IN–OUT, both → the range between them

**Agents export with `montclip_export`** (or `POST /api/export/request`). It is
the same Fast export as the button — same compositor, audio mix and encoding
profile — so it needs ffmpeg on PATH. The job goes to an open editor tab (the
user sees the progress bar), or, with none open, the server starts a headless
Chrome / Edge on the editor and closes it when the file is written
(`MONTCLIP_CHROME` picks the browser). The tab first loads the revision the
agent last wrote, so an export right after a patch includes that patch.

- `montclip_export {}` — waits, then returns the file path under `exports/`.
  Range: `inPoint`→`outPoint` when either is set, else the whole timeline;
  `range:"entire"|"in-out"` overrides.
- `start` and `end` (seconds on the timeline, `0 <= start < end`, passed together, not with
  `range`) export just that part, without touching the project's IN / OUT or its revision.
  An `end` past the end of the timeline is refused (`RANGE_PAST_END`), not cut short.
  Add `preview:true` for a quick sample, at most 30 s (longer: `PREVIEW_TOO_LONG`): the file
  goes to `previews/` (not `exports/`), is named `preview_*`, one file only (not with
  `outputs`); of the samples the server made (it keeps a list of them), the newest 20 are
  kept and none stays longer than a day — nothing else in `previews/` is ever removed.
  Every removal is written, name and reason only, to `logs/export-cleanup.log` in the data folder; if the list cannot be written, the folder just made is removed again. The MCP error for a refused sample starts with its code (`RANGE_PAST_END`, `PREVIEW_TOO_LONG`).
  With no `profile`, `preset` or `delivery` named, a sample gets a light encoding by itself:
  H.264 (the `web` preset at the picture's own size, nothing reframed) where this computer can
  encode H.264, else ProRes 422; the reply says which. Name one to choose.
  Look at a 10 s sample before exporting the whole timeline.
- `montclip_review {start, end}` has a video-understanding model (google/gemini-4-carbon on
  OpenRouter, `openrouter.ai`, handed only to Google AI Studio) look at that stretch — the
  picture as an mp4 with no sound and the sound as a separate 48 kHz stereo WAV — and list
  problems (swapped name plates, cut jumps, subtitle mismatches, sound jumps). **It sends a
  short clip out of this computer** — use it only when the streamer asked, and say so. Only
  the desktop app sends (its main process holds the OpenRouter key); the streamer's switch
  (Settings › 审片发送) is off by default (409 `REVIEW_SEND_OFF`), one request is at most
  16 MB, there is no retry, and a receipt from another provider or model stops that project's
  sends (409 `DESTINATION_BLOCKED`) until the streamer allows them again. Each finding is
  shown as `suggest` (建议你改这里) or `confirm` (这里请你确认), and the result may say
  `sound_not_checked` (声音没检查); none of them changes the video. `audio:false` sends the
  picture only. Nothing changes in the
  project (revision, IN/OUT, undo); results are kept in `reviews/`. `passed` only comes from a
  real pass (a mark can never set it) and stops counting when the project's content changes;
  `no_result` is never a pass. The answer has four separate verdicts (`dimensions`: fact,
  subtitle, pacing, packaging) and passes only when none is `issues`. The clip is judged against
  fixed team standards plus, only with `scope:"full"`, the project's taste notes (`taste`, `taste_add`, `taste_remove`) and the subtitles/cut points that touch the clip (a subtitle goes whole, so it may include text from before or after the clip; `willSend.projectText` shows it); the default `scope:"window"` sends only the clip and the fixed standards (PG #321); `willSend.leadIn` gives the lead-in's real range and length;
  `mode:"two_pass"` first looks blind, then checks (the clip is sent in 2 requests). An agent
  sending on the streamer's behalf (`check`) needs no owner switch any more: on 2026-11-16 the owner removed the start-up switches (PG https://github.com/good-night-oppie/MontClip/issues/321#issuecomment-6921163328)
  — `MONTCLIP_REVIEW_AGENT_SEND` and `MONTCLIP_REVIEW_DEST_CONFIRMED` no longer exist and change nothing. `prepare` works (with the streamer's switch on) and the streamer's own click on the check sends it: nothing is shown before a send (the owner's decision of 2026-11-15, #321 6888246693); in the desktop window that click is on 「检查这 N 秒」 itself (#326): the main process takes the real input (`montclip:review:check`, the stretch, the switch's scope and recheck only), has the clip made and sends it when it is ready — no box, no second click; it keeps a clicked check 10 minutes and sends no other. 「只发这 N 秒」 is a switch chosen before the click, on the 「先看要发的内容」 page (ⓘ beside the button), which sends nothing itself. The result says whether the sound went and was heard; the pass sentence needs it heard (`audioVerified`); the click must be a real input the app's window got (a mouse button or Enter / Space let go in the 2 s before), so a page script's own call is `NEEDS_CLICK`; the product assistant may send it only when its permission modes say run for `montclip_review` to openrouter.ai (the auto mode is not approve-all; `NEEDS_CLICK` otherwise); the main process sends only a request body it would build itself, for the check whose snapshot hash the click named (`BODY_NOT_ALLOWED`, `HASH_MISMATCH`). With the streamer's switch on, the team's agent may send without the streamer's click and without a notice on screen (the owner's decision for the new destination, #341 6882174429; this dev-side path only); every send is still counted in the ledger before it leaves and written to the local record (service and domain, kinds of content, bytes, initiator, time; no free text), the destination binding stays, the limits stay (30 s per stretch, 16 MB per request, 100 MB per project), and the streamer's switch is off by default. The same stretch of the same content, asked the same way (lead-in, scope, mode, sound), that already has a result is not sent again: `prepare` / `check` answer `reused:true` with that result, after a restart too; only the streamer's 重新检查 from the page (`recheck:true`; an agent's counts for nothing) sends it again. A budget caps what goes out: every request counts as $1 (a conservative estimate; nothing an answer says about cost is trusted), at most $2 a check and $10 a day (this computer's date, every project and both paths together), written to `reviews/spend.daily.json` before anything is sent; past it, 409 `DAILY_LIMIT` says 「今天的检查额度用完了」 in plain words (an export can still go ahead with `bypassReason`). A spending record that cannot be read or written sends nothing.
  The model's own words (findings text, summary, observation) and the taste notes' words are kept in memory only, never on disk (they can quote
  viewers' names); a record read after a restart has `textAvailable:false` and only times, kinds and states.
  The editor page, not a header, is who may send: only a request that carries the page secret (`X-MontClip-Page`: the desktop app's main process mints it at every start, gives it to the server only through its environment and adds it to the editor window's own requests to `/api/review/`; it is never sent over HTTP to anyone, and a server started any other way has no page) is shown the one-time token; an agent is only a caller with the MCP client's key (`X-MontClip-Mcp`, see "REST API"), and the review answers only to this computer. A full export of more than 60 s through `montclip_export` needs a passed check over its whole length or `bypassReason` (not stored; the bypass is recorded). **This is a soft threshold, not a security boundary**: it stops only this MCP tool; an agent that calls `/api/export/request` directly does not pass through it, and `bypassReason` is written by the agent itself and is not checked.
  Where it goes is fixed in code (OpenRouter `openrouter.ai`, model `google/gemini-4-carbon`, only to Google AI Studio) and confirmed by the owner's
  authorisation; `willSend.to.status` says so plainly — 主人授权，运行时未抓包核实 (`verified:false`: no capture of a real run). A destination that is not confirmed still refuses (409 `DESTINATION_UNVERIFIED`).
  Other actions: `prepare`, `status`, `cancel`, `records`, `record`, `mark`, `correct`, `gate`.
  See `docs/decisions/2026-11-14-review-openrouter-outbound.md` (and, for what did not change, `docs/decisions/2026-11-14-video-bridge-outbound.md`).
- `preset:"instagram-reels"` picks a delivery preset; `delivery:{…}` changes any of its
  settings (`{preset:"youtube", delivery:{fps:60, video:{rate:"vbr", bitrate:16000}}}`).
  `profile:"hq"` picks a raw encoding profile instead. With neither, `project.delivery`
  is used when set, else `project.encodeProfile`, else the server's default profile.
- `outputs:true` exports the project's checked batch outputs; `outputs:[{preset:"master"},
  {preset:"youtube"}, {preset:"instagram-reels"}, …]` exports a list. One render per
  frame rate; the reply lists every file (or why one failed).
- `where:"headless"` renders in the background and leaves the user's tab alone;
  `where:"tab"` refuses if no tab is open.
- Long edits: `wait:false` returns a job id at once; poll with `{job:"x_…"}`
  and stop one with `{cancel:"x_…"}`. One job runs at a time — an export, or a
  scope reading / timeline frame / tracking / transcription on the same queue. A
  refusal names the busy job and the call that cancels it; a hidden or disconnected tab that stops answering
  frees the queue after 20 s (see "REST API").

### Timeline interchange export

Export the open or named sequence as public standard NLE interchange files inside `./exports/` from the Export dialog (**Export timeline interchange files**), `POST /api/export/interchange`, or `montclip_export_interchange`:

- `format:"otio"` — OpenTimelineIO JSON (`Timeline.1` → `Stack.1` → `Track.1` → `Clip.1` / `Gap.1` + `ExternalReference.1` / `GeneratorReference.1`), with exact integer `RationalTime.1` at `120,000 ticks/s` and relative media paths (`media/…`).
- `format:"fcpxml"` — well-formed FCPXML `1.10` (`<resources>`, `<library><event><project><sequence><spine>`) with exact reduced rational times (e.g. `1001/30000s`) and complete XML 1.0 entity/control-character escaping (`&`, `<`, `>`, `"`, `'`).
- `format:"edl"` — CMX 3600 EDL (`TITLE:`, `FCM: NON-DROP FRAME` by default — pass `dropFrame:true` on `29.97` / `59.94` sequences for broadcast SMPTE 12M `DROP FRAME` `;` timecode — event rows with controlled 8-character reel IDs, `V` / `A` / `AA` track codes, `C` cut timecodes derived from one rounded frame length with a 1-frame minimum so source and record spans always match, and single-line `* FROM CLIP NAME:` / `* SOURCE FILE:` comments stripped of `\r`, `\n` and control characters and capped at 200 characters with `"..."`).
- `format:"srt"` — cut-aligned truncated `.srt` subtitles plus deterministic `.time-map.json` (`schema:"montclip.time-map"`, `version:1`, `ticksPerSecond:120000`) recording bidirectional post-edit timeline ↔ source `mediaId` + `[sourceInTicks, sourceOutTicks]` ranges. Captions in cut-out spans are dropped; captions crossing a cut point are split/truncated on the post-edit cut boundary.
- `format:"all"` — pre-validates every target, stages all five files (`.otio`, `.fcpxml`, `.edl`, `.srt` + `.time-map.json`) in private `.tmp` files first, and publishes them sequentially without destructive rollback unlinks on public target paths (if a mid-publish conflict or I/O error occurs after some targets are published, already-published targets and any displaced `.bak-*` backups are preserved on disk and reported via `EXPORT_ROLLBACK_INCOMPLETE` with project-relative `exports/…` recovery paths).

Target filenames must be pure single-segment names inside `./exports/`; path traversal (`..`), slashes, drive letters, UNC paths, symlinks and Windows directory junctions are rejected with **403** `EXPORT_PATH_OUTSIDE_ROOT` (`fs.realpath` re-checked before and after writing), and existing files return **409** `EXPORT_EXISTS` unless `overwrite:true` is explicitly passed.

### Delivery presets

The Export dialog's **Preset** list. Each preset is a structured spec — no ffmpeg
arguments to write — that `delivery.js` turns into one ffmpeg pass:

| Preset | Output |
|---|---|
| `youtube` | 1920×1080, H.264 CRF 18, keyframe every 0.5 s, AAC 384k 48 kHz |
| `youtube-shorts` | 1080×1920, as YouTube; warns past 3 min |
| `instagram-reels` | 1080×1920, H.264 CRF 19 capped at 25 Mb/s, AAC 256k; ≤ 60 fps, warns past 3 min |
| `tiktok` | 1080×1920, H.264 CRF 19 capped at 20 Mb/s, AAC 256k; warns past 10 min |
| `x` | 1920×1080, H.264 CRF 20 capped at 25 Mb/s, AAC 192k; warns past 2:20 and 512 MB |
| `linkedin` | 1920×1080, H.264 CRF 20 capped at 20 Mb/s, AAC 192k; warns past 15 min and 5 GB |
| `master` (default) | the picture's own size, H.264 CRF 16, AAC 320k |
| `broadcast` | 1920×1080 ProRes 422 HQ MOV, PCM 24-bit 48 kHz, Rec. 709, normalized to −23 LUFS / −1 dBTP (EBU R128); warns off 25 / 29.97 / 50 / 59.94 fps |
| `web` | 1280×720 H.264 CRF 23, AAC 128k, fast start |
| `archive` | the picture's own size, lossless FFV1 4:2:2 10-bit MKV, PCM 24-bit |
| `custom` | your own settings |

A spec (every key optional — what is left out comes from its `preset`):

```jsonc
{
  "preset": "youtube",
  "width": 1920, "height": 1080,   // null = the picture's own size (the export frame, else the canvas)
  "fps": null,                     // null = the project's; 23.976 / 29.97 / 59.94 are exact NTSC rates
  "reframe": "fill",               // another shape: fill crops the middle (or the export frame), fit pads, stretch
  "container": "mp4",              // mp4 · mov · mkv · webm · mxf
  "video": {
    "codec": "h264",               // h264 · hevc · av1 · vp9 · prores · dnxhr · mpeg2 (XDCAM HD422) · ffv1
    "encoder": "libx264",          // or h264_nvenc / h264_qsv / h264_amf … — listed only when they work here
    "rate": "crf",                 // crf · vbr · cbr (ProRes, DNxHR, XDCAM, FFV1 are fixed)
    "crf": 18, "bitrate": 12000, "maxrate": null,   // kb/s; maxrate caps a CRF or VBR encode
    "keyint": 2,                   // seconds between keyframes, 0 = the encoder's default
    "speed": "balanced",           // fast · balanced · best
    "pixFmt": "yuv420p",           // 4:2:0 / 4:2:2 / 4:4:4, 8 or 10 bit, as the codec allows
    "profile": null                // ProRes: proxy lt standard hq 4444 4444xq · DNxHR: lb sq hq hqx 444
  },
  "audio": { "codec": "aac", "bitrate": 320, "sampleRate": 48000, "channels": 2,
             "loudness": null, "truePeak": -1 },
                                   // aac · opus · mp3 · pcm16 · pcm24 · flac · none
                                   // loudness: a LUFS target (−14 streaming, −16 podcast, −23 EBU R128, −24 ATSC) or null
  "color": "bt709",                // bt709 · bt709-full · bt601-625 (PAL) · bt601-525 (NTSC)
  "filename": "{project}_{preset}_{res}",
  // tokens: {project} {preset} {res} (1080p, 1080x1920, 1080sq) {w} {h} {fps} {codec} {date} {time} {range} {n}
  "metadata": { "title": "", "artist": "", "description": "", "copyright": "", "date": "", "keywords": "" }
}
```

- **Impossible combinations are corrected, and the reply says how** — ProRes moves to MOV,
  WebM takes Opus, Quick Sync gets 4:2:0. The dialog shows the same notes.
- **Reframing happens in ffmpeg**: the browser sends the whole canvas and ffmpeg crops
  the export frame (or the middle, for another shape) and scales. The dialog warns
  when the output is upscaled or cropped, when a platform's length, size or frame-rate
  limit is passed, and estimates the file size where it can (bitrate and fixed-rate
  codecs; CRF cannot know).
- Outputs that keep more than 4:2:0 8-bit (ProRes, DNxHR, FFV1, 10-bit, 4:2:2, 4:4:4)
  get raw RGBA frames instead of JPEG, so no chroma is lost on the way. Slower to send.
- The audio is cut to exactly the frames' length.
- **Loudness** (`audio.loudness`): the mix is measured and turned to the target with
  ffmpeg's two-pass `loudnorm` — one linear gain, and a true-peak limiter at `truePeak`.
  When the peaks leave no room for the gain it compresses instead and may land under the
  target; the check after the export says so. Off (null) leaves the mix as mixed —
  except Broadcast, which normalizes to −23 LUFS / −1 dBTP. Mixes shorter than 3 s may
  not reach the target.
- **Checked after the export.** Every file is read back with ffprobe and measured
  (BS.1770 integrated loudness and true peak) and compared with what was asked:
  size, frame rate, frame count, codec, color tags, audio codec / rate / channels,
  length, loudness against the target (±1 LU) and the true-peak ceiling, and file size
  against the platform's limit. Without a target the report says where the platform
  plays it ("YouTube plays it 4.2 dB quieter"). A stereo file whose left and right are
  more than 20 dB apart (each channel of the finished file measured with ffmpeg astats; the
  louder side above −60 dB) gets a warning — "only the left channel has sound" — unless the
  timeline puts the sound there on purpose (pan keyframes, any clip pan without `panAuto`,
  a track or bus pan). Better to miss one than to warn wrongly: a file under 2 s, of unknown
  length or silent all through is not judged. The file is kept either way.
  In the editor it reads in plain words, without the numbers; when mono sounds put in that ear
  are the cause, it has a **Play in both** button — the same fix, one undo step, as the
  open-project question in "Audio mix".
  The report shows in the queue, a toast after a single export, and the `montclip_export` reply.
- **Never done when blank.** An export whose file is black from start to end, or silent, while the footage on the
  timeline at those moments is not, fails instead of finishing: the editor says so in plain words (`EXPORT_BLANK_PICTURE`
  / `EXPORT_BLANK_SOUND` / `EXPORT_BLANK_BOTH`), `montclip_export` returns the reason, and the file stays in
  `exports/`. The editor sends what to compare with (`check` on `/api/export/begin`: at 8 moments, the video clips on
  screen and where in their file they are; up to 8 stretches of sound), and the server reads 8 frames of the finished
  file — about 0.4 s for 10 minutes of 1080p — and the sources only when the file looks blank.
- **Saved presets**: "Save preset…" in the dialog writes `library/delivery/<id>.json`,
  listed under "Saved" in every project (`GET / POST /api/export/presets`,
  `POST /api/export/presets/delete {id}`).
- The settings are checked by a 0.1 s ffmpeg dry run before anything renders.
- The dialog remembers the last settings in this browser. `setProject {delivery:"youtube"}`
  (or a spec) pins them in the project, for the dialog and for `montclip_export`.
- Fast export only — WebCodecs and Realtime export encode their own way.

### Batch outputs and the export queue

**One project → many files.** `project.outputs` is the project's list of files to make
(up to 16), each a delivery spec plus `{id, on}`. In the Export dialog, **Batch outputs**
lists them: **+ Add these settings** adds the preset shown above, **+ Typical set** adds
Master, YouTube 1080p, Reel 1080×1920, Square 1080 and a 720p preview, the checkbox picks
which go out, **Load** shows one's settings above. **Export checked** queues the checked
ones and starts.

```jsonc
// setProject {outputs:[…]} — a preset id or a spec each; stored complete with an id
{"op":"setProject","set":{"outputs":[
  "master", "youtube",
  {"preset":"instagram-reels"},
  {"preset":"custom","width":1080,"height":1080,"filename":"{project}_square_{res}"},
  {"preset":"web","filename":"{project}_preview_{res}","on":false}
]}}
```

- **Rendered once.** Outputs with the same frame rate and range go out in ONE render:
  the compositor draws each frame once and every output's ffmpeg encodes it (up to 8 per
  render). Four 1080p files take about as long as one. Outputs at another frame rate get
  their own render. When any output needs full chroma (ProRes, 10-bit, lossless) the
  frames go as RGBA to all of them.
- **The export frame** is the picture for outputs of its own shape (and for the
  picture's own size). An output of another shape reframes the whole canvas — a project
  framed for 9:16 still makes a proper 16:9 file.
- **The export queue** (Export dialog → **Add to queue**, or **Queue**) runs waiting
  outputs back to back with a progress bar each, **Stop**, **Retry** for a failed one,
  **Open** for a finished file and **Clear finished**. It lives in the tab: a reload
  empties it. One output that fails does not stop the others in its render.
- REST: `POST /api/export/begin {deliveries:[{delivery, name}, …], canvasW, canvasH,
  region?, duration, fps, hasAudio}` → `{id, input, jpegQuality, outputs:[{file, spec,
  summary, notes, size}]}`; frames and audio as for one output; `/api/export/end` →
  `{src, outputs:[{file, ok, src, report:{ok, checks:[{ok, text}], line}, mixLoudness?} | {file, ok:false, error, code?}]}`.

### Encoding profiles (`encoding-profiles.json`)

User-editable at the repo root. A profile is a **raw ffmpeg argument list** plus the
things that are not ffmpeg arguments: `jpegQuality` (browser frame quality),
`extension` (output container), and optional `color` (output matrix / range tags).
Edit the file while the server runs — the UI hot-reloads the profile list via an SSE
`profiles` event (no full project reload). Fast export only; WebCodecs ignores them.

```jsonc
{
  "default": "delivery",           // profile id used when nothing else is set
  "profiles": {
    "draft": {
      "label": "Draft · H.264 fast",
      "description": "Quick preview — smaller file, faster encode.",
      "jpegQuality": 0.85,         // browser JPEG frame quality (0.1–1)
      "extension": ".mp4",
      // Output color (optional — defaults to BT.709 limited/tv). Independent of
      // -pix_fmt: yuv420p and yuv422p10le both typically use bt709 for HD SDR.
      "color": { "matrix": "bt709", "primaries": "bt709", "trc": "bt709", "range": "tv" },
      "args": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
               "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
               "-movflags", "+faststart", "-shortest"]
    }
  }
}
```

Export is **one ffmpeg pass**. The server owns the input side and the output path;
`args` is everything in between (plus JPEG color conversion derived from `color`):

```
ffmpeg -y -f image2pipe -framerate <fps> -i - [-i audio.wav] <jpeg-color> <args…> exports/<name><extension>
```

- **There is no allow-list.** Any codec, filter, container or flag your local ffmpeg
  supports works — ProRes, DNxHD, NVENC/QSV/VideoToolbox, VP9/AV1, 10-bit, HDR tags.
  See the shipped `prores422`, `broadcast1080i50`, `nvenc-h264`, `nvenc-hevc`,
  `videotoolbox-h264` and `videotoolbox-hevc` profiles (the NVENC ones need an
  NVIDIA GPU; VideoToolbox requires macOS / Apple Silicon).
- **Args are validated by ffmpeg itself**, not by a schema: when an export starts the
  server dry-runs the profile against a 0.1 s synthetic input (`lavfi`). A typo or an
  encoder your build lacks is rejected up front with ffmpeg's own message, instead of
  failing after every frame has been rendered.
- Use the **array form** — each element is passed to `spawn` untouched, so no quoting
  is needed (`["-vf", "drawtext=text='hi there'"]` just works). A plain string is
  accepted and split on whitespace.
- **`color`** controls JPEG→YUV conversion and stream tags (`-colorspace` /
  `-color_primaries` / `-color_trc` / `-color_range`). Default is BT.709 limited
  (`range: "tv"`). Use `"range": "pc"` for full-range masters. Do **not** put those
  flags in `args` — the engine strips them and applies `color` so vf and tags stay
  aligned. `-pix_fmt` stays in `args` (sampling / bit depth only).
- Normally `+faststart`, `-shortest`, `-strict -2` for Opus in MP4 and pixel-format
  choices are yours to write. One bounded exception: JPEG `prores422` export with
  a positive integer `frames` in `/api/export/begin` uses `frames / fps` as its
  output end, replacing `-shortest` for that invocation. Audio is resampled to
  48 kHz and trimmed to `round(frames / fps * 48000)` samples, preserving the
  final partial PCM packet while removing the browser mix's extra sample.
  Fast export supplies the already-quantized export-range frame count, including
  when invoked by an agent. Direct REST callers should pass `frames` too.
  Short uploaded WAVs remain short (no padding); the browser already mixes short
  source clips into its full-range audio buffer. Missing `frames`, RGBA, Annex-B,
  delivery presets and other encoding profiles retain their existing behavior.
  Bounded ProRes pins default output maps to input0's first video and input1's
  first audio. Explicit single-video/at-most-single-audio maps can reorder them;
  numeric `-filter:N` selects that output index. The last matching audio filter
  receives the trim, without modifying video chains. Unsupported maps, graph
  labels, script filters or selectors return HTTP400
  `PROFILE_FILTER_MAPPING_UNSUPPORTED`; see the export-boundary ADR for the
  supported forms. There is no guessing or silent removal of a mute filter.
- Frames arrive as **JPEG (4:2:0)**, so `yuv422p`/`yuv444p` cannot recover chroma the
  source never had; raise `jpegQuality` before reaching for a wider pixel format.
  Optional `pixelFormat:"rgba"` on `/api/export/begin` pipes uncompressed canvas
  frames instead (`-f rawvideo`) when a caller wants full chroma.
- The audio mix is only present when the timeline has audio; with no audio there is a
  single input, so avoid hardcoded `-map 1:a`.

**Note:** Fast export pipes **composited JPEG frames** from the browser (`-f image2pipe`),
not `-i source.mp4`. Filters and codec settings apply to that frame stream. To transcode
an existing file verbatim, run ffmpeg directly — that is outside the compositor path.

Encoding profiles are listed at the bottom of the Export dialog's Preset list.

**What the Export dialog opens on (priority):**
1. `project.delivery`, then `project.encodeProfile` — set with `setProject`
2. The last preset or profile used in this browser
3. The `master` delivery preset

**MCP:** `montclip_encode_profiles` lists profiles; `{detail:true}` includes each `args`
array; `{profile:"hq"}` returns one profile. `montclip_status` shows the effective profile.

### Caption size and position in one go (MontClip P5)

In the editor, 〔字幕大小和位置〕 beside the caption style menu in the Transcript tab changes all captions, and the same panel at
the top of the Inspector changes the selected ones (locked captions stay as they are): 字号 小 / 中 / 大 and 位置 上面 / 下面.
中 = round(0.042 × the canvas's short side), 大 = round(中 × 1.3), 小 = round(中 × 0.8); 上面 / 下面 put `y` at
∓round(0.38 × the canvas height). Only `props.fontSize` and `props.y` change — nothing is generated again — and each
click is one undo step. When the captions differ, no button is on and the panel says so. A caption whose
`fontSize` (or `y`) is keyframed keeps it for that change — its keys would win — and the toast says how many were
left; it still counts in the panel's N but not in which button is on. Agents get the same result
with `updateClip` on each caption id. The numbers are in `caption-quick.js`.

### Caption import text preservation

SRT/WebVTT parsing preserves the full normalized cue body instead of truncating it at 500 UTF-16 code units. Existing tag normalization and cue timestamps are unchanged; this does not create word timing. This parser fix does not change UI/MCP fitting behavior or claim long-text layout acceptance.

### Highlight candidate cards (P2, MontClip)

The Transcript tab's **高光候选 / Highlight candidates**, `GET` / `POST /api/highlight-candidates`, and `montclip_highlight_candidates` read local signals only, run no model, and execute the single shared root module `highlight-candidates.js` (leaving `montclip_highlights` in `highlights.js` untouched). The signals are the timeline's sentences (caption clips on the sequence; `mediaId` scope reads the recording's loudness and danmaku directly), the loudness of each sounding clip's file (read once by the server through ffmpeg as a stream, 8 kHz mono, 0.5 s bins, cached in `analysis/signals/` per file version — `GET /api/signals/loudness?src=` — and mapped onto the timeline through start, in point, speed, volume and gain; without a server, the mix itself in 60 s pieces), and imported danmaku (`project.danmaku`, mapped onto the timeline through each clip that plays its recording, and kept by the editor as it is through load and save) when present. The UI shows up to 12 candidate ranges (headless accepts `max: 1..1000`, default 12), best first, each with `{rank, from, to, duration, when, score, reasons, reasonLabels, sentenceIds, text, loudestWindow}` (`loudestWindow` picks the 6 s `[peak - 2s, peak + 4s]` preview window inside `[from, to)`). Headless calls fail explicitly with `PROJECT_NOT_FOUND`, `SEQUENCE_NOT_FOUND`, `MEDIA_NOT_FOUND`, `SIGNALS_NOT_GENERATED`, `SIGNALS_MISSING`, `NO_ANALYZABLE_MEDIA`, or `INVALID_CANDIDATE_ARGS` when inputs or signals are absent rather than returning `0` candidates, and with `CONTEXT_STALE` when the project they were bound to was switched or changed before the result was ready; timeline sources that are gone are skipped and listed in `skipped`; `emptyReason: "nothing-stands-out"` is returned only when valid signals were read and nothing crossed the threshold. **听最响的 6 秒 / Play loudest 6s** (shown only when the card has local loudness samples) auditions that window and auto-stops without touching `project.json`, `IN / OUT` or undo; **Go to** moves the playhead; **Keep the ticked ones** keeps the full card ranges through the range engine as one undo step. With nothing to go on, the dialog says why. Design and clean-room exception: `docs/decisions/2026-11-02-p2-highlight-cards.md`.

### Danmaku (Bilibili recordings)

A recording's danmaku come from the XML beside it: the one 录播姬 (BililiveRecorder) writes, or Bilibili's own
video danmaku XML. Each `<d p="…">` becomes one row. They are kept in `project.danmaku`, one entry per recording
(`mediaId`), apart from the transcript and the captions, in the recording's own seconds:

| field | meaning |
|---|---|
| `t` · `dur` | when it shows: from `t` (the first field of p) for `dur` seconds — MontClip's display length, 8 s scrolling, 4 s top / bottom |
| `sent` | when it was sent: epoch milliseconds (the fifth field: milliseconds in 录播姬's files, seconds in Bilibili's), or null |
| `mode` · `color` · `text` | 1–6 (scrolling, bottom 4, top 5); 0xRRGGBB; at most 100 characters |

Rows are `[t, dur, sent, mode, color, text]` (`fields` names them), sorted by `t`. User names and ids, the
streamer's name and 录播姬's stylesheet are not kept; gifts, super chats and guard events are only counted
(`skipped`), and so are positioned / code / BAS danmaku (modes 7–9). A file is read in pieces (the editor reads its
File as a stream, the MCP tool reads the path with a stream decoder), so its size doesn't matter and a Chinese path
is fine. More than 400 000 danmaku in one file is refused, not cut short. Importing again for a recording replaces
its danmaku; removing the recording drops them. They are not part of undo.

- **In the editor:** Transcript tab → **导入弹幕… / Import danmaku…**. The recording is the selected clip's file, else
  the file of the same name (`rec.flv` beside `rec.xml`), else the only recording on the timeline. The bin's
  right-click menu on that file has **移除弹幕 / Remove danmaku**.
- **Agents:** `montclip_danmaku {path, mediaId}` imports (mediaId may be left out when the project has one video or
  audio file), `{mediaId, remove:true}` removes, `{}` lists.
- **Highlight candidates** map them onto the timeline (start, in point, speed; linked stems count once; speed ramps
  left out) and give a card a danmaku reason where they burst.

### Songs in a recording (MontClip)

`montclip_songs` finds where each song in a long recording (a livestream replay with singing between talk) starts
and ends, from the sound alone: no transcript, no model, nothing leaves the machine. Until song finding meets its accuracy gate (precision@15 ≥ 0.6 and recall@10 ≥ 0.6; it measures 0.12 and 0.38 now), when you talk to the streamer call what it finds 「可能在唱歌的段落」 (parts that are possibly singing): never 「第几首歌」 (song numbers), and never a song's name unless the streamer named it herself. Singing holds its level; talk
pauses between words. `song-scan.js` has ffmpeg's `astats` and `aspectralstats` read the file's sound (mono, 16 kHz,
one row per 0.5 s: RMS level, spectral flatness, centroid, entropy, zero-crossing rate) in 300 s segments, and keeps
each segment as soon as it is read in `analysis/songs/<file version>/` (name, size, modification time): a stopped
call carries on from the first segment not read yet, and a replaced file is read again. `songs.js` then marks each
moment as singing when, in the 30 s around it, at most 12% of it drops 14 dB below that window's median and the
window is not a quiet room; joins runs across breaks of up to 8 s, splits a run long enough to be two songs (240 s
or more) at a quiet gap at least 150 s in and 90 s before its end, and drops runs under 90 s. A song's start backs
up to where its sound begins, its end runs on to where the sound stops (each at most 12 s). Spectral entropy is not
used. These parameters come from the prototype's grid search over a local golden set, which is not in the repo
(`node dev/real-tests/songs-golden.cjs <dir>` evaluates against one and prints numbers only). **Not accurate enough to
trust yet**: on that set (15 recordings from 13 streamers) precision@15 is 0.12, and on its 4 held-out recordings
(4 streamers) recall@10 is 0.38. Treat every song as a guess to check; the editor shows them all as 「估的」.

Each song is `{from, to, confidence, marks}` in seconds of the file. `confidence` has two levels only: `likely`
(「比较可能」 — nothing was guessed; not a promise that the song is right) or `estimated` (「估的」), with `marks` saying
where and why: `split` (start or end — two songs with no clear gap between them were
split at the quietest gap), `merged` (inside — a break was bridged; it may be two songs), `edge` (it runs to the
start or end of the recording), `unread` (it runs into the part of the file not read yet), `limit` (its start or end
ran 12 s without the sound beginning or stopping). The songs are kept in the project as `project.songs`
(`{<mediaId>: {v:1, key, complete, scanned, songs}}`, `key` = the file version read), checked on every write; the
editor keeps them when it saves, for files still in the project. Agents: `montclip_songs {mediaIds?, again?, store?}`
reads (default: every video / audio file used on the open timeline), keeps them in one revision, and lists each
song; the patch op `{op:"setSongs", mediaId, songs:{key, complete, scanned, songs} | null}` writes or forgets one
file's entry. REST: `/api/songs` (see "REST API").

### ✨ 自动出切片 (MontClip)

**✨ 自动出切片** in the top bar (right of Projects) and beside **高光候选** in the Transcript tab opens a dialog of four
steps over the project's own recordings (video / audio files in `media/`): **选录像** (which recordings, what the stream
mostly is — let it look, singing, chatting, gaming, watching together — at most 3 / 5 / 8 / 12, and how long each:
whole songs, the best part, or 30 s – 1 min), **找高光** (each recording's loudness, its lively parts through the
highlight engine and, unless the stream is not singing, its songs through `/api/songs`; it can be stopped, and closing
the dialog keeps it going), **看一遍** (cards best first, the best 3 ticked; each with why it was picked, a strip to drag
its start and end over 40 s with the sound drawn under it, ±1 / ±5 s, ▶ hear the start or the end, ▶ preview, Play loudest 6s when local loudness data is present, take it
out and put it back; an overview of the whole recording with a box per card) and **导出**. `songs.js` is not accurate
enough yet to call any song right, so a song card is 「1:12:04 那段」, typed 「可能在唱歌」. Beside each start and end
time is its level (design v8): 比较可能 (listen before deciding), 估的 (where `songs.js` marked
that end as guessed, or the best part of a song), or 你调过 (grey) while the streamer has moved it — undone or
moved back, it shows its own level again; a highlight's ends are 比较可能. The cards follow the frozen v12 (JJ's visual review; v11 is void): a card shows only the tag, what it means is its tooltip, and the 估的 note (标着「估的」的开头结尾，先点「▶ 听开头 / 听结尾」听一下再定。) is written once, under the overview, above the first card. The name hint is written once, on the first card (every name has a tooltip and a ✎ under the pointer); the kind and length sit in the name row; the ± buttons on the row of each time; 〔▶ 试看〕 is bold, 〔按歌词校准字幕〕 is in the button row with the subtitle line as its tooltip, and 不要这条 is a grey text button at the right end. The evidence has a thin line on its left, the 这场是唱歌为主吗？ question is one line between two thin lines, and blue is only on the primary button and selected things (the current step among them). The wording names only what the search reads: loudness and live danmaku. The same gate holds every other promise of
telling songs apart — the singing hint (会找可能在唱歌的段落，每段单独出一条。), the length hint, the search step (找哪几段
可能在唱歌) and the lyrics button (如果这段是唱歌，可以按歌词校准字幕) — and a card is never given a song title by itself:
only the streamer renames it (design v9). 「第 n 首歌」 and the song wording come back only when the
measured accuracy reaches `MontClipAutoSlices.SONG_GATE` (precision@15 and recall@10 at least 0.6 on the acceptance set;
`SONG_MEASURED` holds the last measurement). A song card also shows 按歌词校准字幕 (如果这段是唱歌), not working yet
(P6a). `auto-slices.js` holds the pure logic.

Nothing on the timeline changes until **放到时间线上（N 条）**: the ticked parts go after the end of the timeline, back
to back on the targeted tracks, as **one** undo step; the dialog closes, the first part is selected on whatever track
it landed on, and the toast's **撤销** takes the whole batch back and restores the selection. **调一下** does the same
and selects that card's part. **直接导出这 N 条** places them the same way and exports one file per part through the
export queue (`01 name.mp4`, …). Card edits in the dialog have their own undo (Ctrl+Z inside the dialog). Closing the
dialog keeps it as it is for the project (in memory, not saved). When a search ends with the window not in front, the
desktop's main process shows one local notification (`montclip:notify:found`, a count only); the page's web
permissions stay denied. Not yet: the part bar for songs, song names, 直接说, multiple recordings shown apart,
keeping ticks and edits when picking again, and the rest of the frozen design (see the P3 pull request's table).

#### From a long recording to the first slice (#283)

One path from an imported recording to a saved slice; it joins parts that were there and adds no model, no dependency and
no outbound request. The pure logic is in `auto-slices.js`; `test/first-slice-283.test.js` holds the spec's E1–E5.

- **One entry.** While the timeline has no clip and a recording is in, the timeline shows one primary button,
  〔✨ 帮我找片段〕 (`#firstSliceCta`), which opens the same dialog as ✨ 自动出切片.
- **Steps and how long.** The dialog's head says 「第 {n} 步，共 {total} 步：{name}」 (`stepLine`), following the page forward
  and back. Import, the search and export show how long is left by one rule (`eta`, `etaWords`): 正在估算还要多久… for the
  first 10 s or under 3 %; 大约还要 N 分钟 (rounded up; 大约还要 H 小时 M 分 past an hour); 不到 1 分钟; 已用 N 秒 where a stretch
  has no percentage (never a made-up rest); 还在处理，这一步比较慢 when nothing moved for 30 s. The number changes at most
  every 5 s and goes up only when the new estimate is more than 20 % above the one shown. The top bar's Export button
  shows the icon and the percentage, 「⬇ 37%」 (「⬇ …」 while it gets ready), wide and narrow alike; its words are its
  tooltip and label. The progress window and the queue carry the line.
- **Before it starts.** Right above 〔开始找高光〕, 「这一步在你的电脑上完成。」 is drawn by `runsHere({subs, subMode, local})`. Two
  things must hold. The search stays on the editor's server (`staysOnEditor`): a way of making subtitles that is not
  listed in `SUB_WAYS` as staying there hides the line, and the search is then not started from here. And the editor's
  server is this computer (`local`: the page's own address is a loopback one, `localHost`): a second computer that opens
  the editor over the local network is not told the work happens on it. Said or not, every request of the search — the
  loudness, the songs, reading the transcript and the transcription — goes through `hereFetch`, which refuses anything
  but a path of the editor's own server (`FIND_NOT_LOCAL`, nothing sent) and never follows a redirect
  (`redirect: "error"`). The test runs the page's own `autoRun`, `loadTranscript`, `transcribeFile` and `transcribeSrcs`,
  subtitles on, and counts 0 requests to anything else.
- **A round stays whole.** The highlight engine cuts a lively run longer than 45 s into pieces that touch. `rounds()` joins
  the pieces of one recording that touch or lie within 1 s into one round (a PK from its start to its result) and
  `build()` makes one card of it; `brokenRounds(cards, rounds)` lists every round some card cuts through, and is the
  check a test turns red by cutting one in the middle. Which stretch is a PK is not recognised: a round is a lively run.
- **Placing and undo** are as before: 〔放到时间线上〕 is one undo step, and one undo is back to the imported state.
- **Export.** Getting ready reads 「准备导出… 长录像要等一会儿」 and, after 10 s, 「 · 已用 N 秒」. In the desktop app a finished
  export that is not saved yet reads 「导好了，点「保存」选个文件夹存起来」 beside 〔保存〕; once the save completed, 「已存进「{folder}」
  文件夹：{file}」. The main process works the folder out (`desktop/export-downloads.js` `savedFolder`): the last folder's
  name only, the system's Desktop / Downloads / Videos … by the name the interface language shows, 「已存进你的个人文件夹」
  for her personal folder, 「已存好：{file}」 for a drive's root or straight into another account's folder (its name is that
  account's name). `montclip:download:done` carries `{state, name, removed,
  folder: {kind, label, file}}` (file: the name it was saved under); no path and no user name reaches the page. There is
  no open-folder button with it. The queue's buttons (保存, 重试这条 …) are written out as buttons: escaped as text they
  had shown as code and broken the row.
- **Round captions.** Beside the caption style, 字体：跟随样式 / 圆体（幼圆）puts the system's own round face (`YouYuan`) on
  the captions (locked ones stay; one undo step) and on captions made afterwards. Where this computer does not have the
  face the option is grey and reads 「这台电脑上没有这个字体」; nothing is drawn in another face in its place. Preview and
  export draw text with one font string (`fontCss`); `exportFonts(doc)` lists the faces an export draws with. No font
  ships with MontClip for this.

#### 记住我的剪辑习惯 (MontClip desktop)

The streamer's corrections in the 自动出切片 review (frozen v12; ADR docs/decisions/2026-11-03-corrections.md). Each
card's kind line has 这段不是唱歌 / 这段是唱歌 (and 你改的 / 你补的); 补一段 adds a card from the main timeline's IN–OUT
(唱歌、互动、聊天、整活、别的); a move, 不要这条, a kind change and 补一段 are each kept as one correction by the desktop main
process (`window.montclipCorrections`, `<userData>/corrections/default.json`), and 〔撤销〕 takes the edit and its correction
back. The next search moves the cards by a habit (the same kind, the same direction, 4 of the last 5, at most ±5 s),
says so on each card (↺ … · 这次不用 · 去设置) and in the evidence, and leaves out a song card more than half inside a
part marked 不是唱歌 in the same recording. The singing-bar rule is off. The line under the cards and 设置 › 自动出切片 open
the page 记住我的剪辑习惯 (the switch, the counts, 清空记录). Corrections are never sent: only one block of app.js reads
them, never the assistant's context or request. Without the desktop store the edits work and nothing is kept.

### MontClip view preferences

The shared editor DOM has Simple/Advanced layout controls, Chinese/English labels
for these controls, and persistent local view preferences. This does not translate
all existing editor panels. Mode/language changes do not replace the project or
undo history. Undo/redo buttons use the existing editor commands. The collapsible
Assistant panel states that no AI service is connected; it sends nothing.
FLV import, broader localization and interactive chat are separate changes.

Simple mode holds back the advanced shortcuts (Alt+T, Shift+E / Shift+D, Ctrl/Cmd+L, [ and ], B / R / Y / U, Alt+Z,
T / Shift+T, Shift+Delete), hides the B / R / Y / U tool buttons and refuses to switch to those tools; going to
simple mode returns to the selection tool (V). The project, the selection and the undo history are unchanged.
Advanced mode keeps every shortcut. Buttons and menus that are shown in simple mode keep working.

Desktop view preferences (simple/advanced and zh-CN/en) use the fixed userData/view-settings.json file, independent of the random local server port. The sandboxed preload exposes only get/set for these two enum settings; main validates sender, top frame and exact origin. Browser use retains localStorage. This does not save project edits.

Desktop export downloads: the Save dialog is titled 保存导出的视频 / Save the exported video (保存字幕 / Save captions for SRT/VTT) in the interface language, with the file name in Downloads. Once the user saves the file, or cancels, the desktop app removes that export's own copy from workspace/exports; an interrupted save keeps it. The Export queue's Open then has no file to fetch: export again. Agent exports (montclip_export) are not downloads and stay in exports/.

## Guarded local FLV preparation (clean core split)

Local FLV uploads and montclip_import_media share prepare-media.js. Compatible
single-video H.264 4:2:0 plus optional AAC or MP3 streams keep their picture as
a stream copy (MP3 sound is always filled into AAC); other codecs need boolean allowTranscode:true. The check reads
packet headers only (ffprobe packets, no decoding: seconds for a 2-hour
recording). A break is more than 5 ms between one packet's end and the next
one's start, per stream, measured in whole milliseconds. Every break of 0.5 s or
less (exactly 0.5 s included), however many, imports without a question, is
logged and marked faintly on the timeline. A break over 0.5 s answers
FLV_TIMELINE_GAP (REST: 409) with `gaps` and `fix` (`break`) before any MP4 is
written; with fixGaps:true or allowTranscode:true it is converted. Either way
the picture is copied (`-c:v copy`; it holds its last frame across a break) and
the sound is re-encoded to AAC with its holes filled with silence
(`aresample=async=1:min_hard_comp=0.01:first_pts=0`), because the export reads
sound with decodeAudioData, which puts samples back to back and ignores their
timestamps: a hole left in the MP4 would make the sound after it come early.
The sound is copied only when it is whole (no break in either stream, not
starting after the picture, no drift); `audio` in the result says
`copy` / `filled` / `none`. Picture and sound moving more than 40 ms apart
during the recording (clocks jumping by different amounts, an end offset unlike
the start's) is reported as `drifting` / `drift` (seconds) and logged, not
converted: no conversion can know which clock is right. A fixed offset at the
start (live recordings often start their picture 0.06–0.09 s after the sound)
is not drift. Other codecs and a failed check re-encode the picture with the
encoders that work here (the sound always filled). A conversion of breaks is
then scanned and must match the original's readable length within 0.1 s and
keep sound against picture within 40 ms; a copy that fails is re-encoded once, then
FLV_FIX_UNVERIFIED with `check` {durationDiff, avOffset}. A conversion decodes the
whole recording strictly: damaged bytes behind normal timestamps fail it with
FLV_SOURCE_DAMAGED and leave no file (an export stops with
EXPORT_SOURCE_DAMAGED when its decoder reports damage). Multiple video/audio
streams are refused. Source bytes are retained; output is a distinct MP4 and
metadata carries originalSrc, preparation (remux/transcode) and `gaps`
`[{stream:"video"|"audio", at, len, big}]` (seconds from the file's first packet;
big = over 0.5 s), preserved by renderer serialization; prepareMedia also returns
gapsHeld:true when it converted breaks.

Uncertain decoded tails/header lengths/warnings require acceptReadable:true,
separately from codec consent. REST upload returns409 with
FLV_READABLE_CONSENT_REQUIRED, originalSrc and decoded range. POST
/api/prepare-media accepts {src, acceptReadable, allowTranscode, fixGaps}; src must resolve
to a local /media/ FLV. Booleans must be true, not strings. MCP accepts the same
three booleans on montclip_import_media. Callers must show the detected limitation
before accepting; acceptReadable and allowTranscode do not make source timing verified or authorize gaps (only fixGaps converts them).

Legacy upload/MCP copies are already stored before probing and remain on refusal;
this is not native zero-allocation consent. Repeated MCP attempts can retain extra
source copies. The simple browser entry imports only unambiguous compatible FLV;
when authorization is required it reports refusal, does not create a transient
blob, and does not yet offer the deferred native consent UI. Source registration
is guarded against project changes after metadata. These tests do not explain the
historical browser disk-revision1 incident. No automatic subtitle/danmaku shift.

**Desktop FLV import.** In the desktop app a picked FLV goes through the main process (`desktop/flv-import.js`,
fixed IPC `montclip:flv:inspect|prepare|status|cancel|finish` behind the settings guard; the preload reads the
File's path and no path returns to the page). It is checked where it is (probe and readable range; a timeline gap
is refused) and hashed (sha256) before anything is copied. A re-encode or an unconfirmed ending asks first, Cancel
focused. Then it is copied into `media/` as a stream into a new exclusive file, the copy's hash must equal the
original's (`FLV_SOURCE_CHANGED` / `FLV_COPY_MISMATCH` otherwise), and `prepareMedia` makes the compatible MP4
from the copy. Cancel, failure, a project switch or quitting removes only the files that import made; nothing else
in `media/` is touched. The browser path (`/api/upload`) is unchanged.

This split uses the existing development child_process/PATH tools, parameter
arrays, timeout and owned partial-output cleanup. It is not the packaged tool
resolver or a portable/offline release. System GPLv3 FFmpeg is a development test
tool only, not an approved LGPL distribution candidate. Native IPC/hash snapshot/
close cleanup and its diagnostic harness will be a separate clean change. No
AI/model/runtime dependency is added by this core split.

MontClip Agent Pane foundation: one pane is shared across view modes. Session search/new/select and bounded drafts are local to the open window and project/sequence; no provider or tool execution is connected. Sending reports unconfigured and retains draft; no synthetic assistant reply. Model selector intentionally has only an unavailable option. Desktop IPC montclip:pane:get/set accepts only width280–480 through the existing sender/frame/origin guard, storing agent-pane-settings.json under userData; no credentials, paths, messages or project data accepted. UI strings share MontClipView locale keys. The assistant shares the existing right-side page area with inspector tabs; the timeline spans the full workspace. Simple view hides empty non-main tracks while keeping occupied tracks and V1/A1. Advanced view retains every track with scrolling. New project/sequence or occupied-track changes initially reveal content; routine redraws preserve manual scrolling. View filtering does not change project tracks, clips or undo. Same-head visible-window review and full workspace acceptance remain pending.

Agent Pane reference increment: explicit project identity, selected caption text/current clip/source caption ID and timeline work-range chips. References are local draft data, not approved external payload or guaranteed current revision. Removing a chip removes it from the current session. No arbitrary attachment upload. IME-composing Enter is ignored by send; Shift+Enter keeps newline; Escape leaves an open native dialog alone, otherwise closes pane settings before hiding pane and focusing its launcher. Real keyboard/window verification pending.

Workspace preference now uses three fixed desktop IPC operations (get/set/migrate), strict {version:1,workspace:"edit"|"color"} in workspace-settings-v1.json. Original mode/language API remains exactly two keys. Migration reads only the currently accessible legacy origin if new file absent; it cannot recover inaccessible old random-port origins, overwrite an existing selection, or replace corrupted storage silently. Browser keeps origin-local fallback. Simple starts in Edit; Color→simple exits view state without writing project/undo, and nested/export blocks mode changes.

## Local Agent session storage (desktop)

The fixed `montclip:sessions:get/set` IPC uses the same sender/frame/exact-origin guard as view settings. `agent-sessions-v1.json` is main-owned; no path or generic key argument is accepted. Version1 stores identified project/sequence scopes, active session, draft, text-only user/assistant message history and explicit reference chips. It is not project content, a credential store, an authorized outbound payload, or a tool receipt journal. Unknown generation is explicitly null; restored references must be revalidated and approved before any future service/proposal use. No provider is configured by this change.

Maximum50 sessions across scopes,100 messages/session,20 references/session,16000 characters/text and524288 serialized characters. Set carries an expected content token; stale differing snapshots fail, identical retries read back successfully. Failed saves retain memory edits and block normal desktop close until confirmed. OS crash/forced termination can lose unconfirmed edits. Anonymous targets and browser-only mode remain window-local. A corrupt initial store is not overwritten automatically. Main-owned temporary output is exclusively opened; only owned output is cleaned after write/rename failure. No fsync/crash-proof or multi-process filesystem CAS guarantee is claimed.

Agent default identity adoption is internal to verified pjLoad: preserve anonymous same-generation/same-sequence sessions when snapshot/header identity checks succeed, without automatically changing reference ownership. The assistant uses the existing right-side page area. Existing close controller continues to offer default keep-open and explicit force-close when session saving fails; force can discard unconfirmed edits.

Agent pane capacity feedback distinguishes session, current-project, text and reference limits. Returning from a capacity-blocked project restores its existing project sessions; no restart is recommended to free capacity.

If session storage cannot be read at initialization, the Agent pane explicitly uses window-only sessions. Copy drafts before closing; the original session file is not changed. This temporary mode does not block normal project close/save checks. A write failure after successful loading remains unconfirmed and retains the existing close protection.

## Experimental official Cindy composer integration

The desktop assistant reuses pinned Apache-2.0 Cindy components, bundled locally. Open **AI service** in the assistant: OpenRouter is listed first and recommended, with DeepSeek Flash (`deepseek/deepseek-v4.1-flash-1017`) filled in; then **Meta（Muse Spark）** (Meta Model API, `https://api.meta.ai/v1/chat/completions`, `muse-spark-1.1` filled in, key from dev.meta.ai; the review names api.meta.ai), DeepSeek and OpenAI. Enter your own key (and change the model ID if you like), then save. The settings say the provider may keep the text you send. Configuration alone sends no request. Before sending, review the full outgoing JSON including prior messages and explicitly selected references. Keys are encrypted by Electron safeStorage in this MontClip profile and are not returned to the page. The key is briefly present in its write-only input before save. Session text is local plaintext; do not treat the profile as encrypted message storage.

Only text chat is available through this adapter. Two proposal shapes are accepted: keep_sentences (explicitly quoted whole subtitles) and keep_ranges (source-second ranges of a media clip, `output_mode` one_file or per_range; see below). Review/preview do not edit; Apply uses the existing range engine, and Undo restores it. Invalid or stale suggestions are refused. No shell, arbitrary URL, media upload or automatic edit tool is exposed. Live provider acceptance is pending; tests use a clearly labelled injected transport. This is a partial official-component port, not full Cindy compatibility or a packaged release. See [provenance and limits](docs/decisions/2026-11-01-official-cindy-port.md).

**Editor events and the capability table (P1).** `capabilities.js` lists what the buttons, the AI and MCP may do: every MCP tool (definitions in `mcp-tools.js`, which `mcp-server.js` serves) plus keep_ranges / keep_sentences, each with its input schema, one plain sentence (zh-CN / en) and a risk level fixed in the program — read, undoable, sensitive (writes, deletes or replaces files, switches projects) or external (network). Unknown names are blocked; `BLOCKED` lists what no mode may allow. The desktop main process holds the table and gives the page a read-only copy (`montclipCapabilities.get()`). `agent-events.js` is the event log: every undo step is an event `{id, runId, step, capability, args, actor: streamer|ai|recipe, risk, state, revisionBefore, revisionAfter, at}` — the streamer's edits as `manual_edit` (or the capability they used), the AI's reviewed proposals, a redo as a new event; the host sets the risk from the table. Each undo snapshot starts with its event id; Undo moves the event to undone; `undoRun(runId)` undoes a whole AI run while its steps are the newest undo steps (else `RUN_INTERLEAVED`, nothing undone). Edits that arrive from outside (an agent, another tab) stay undo steps but are not logged here. Before an AI run the host saves an agent version (`POST /api/versions {action:"before_agent"}`). The log is saved in project.json as `agentLog` (the newest 500 events, args over 2 KB kept as a size note; never pictures, sound or recordings) and is not part of the document proposals are checked against. Smoke: `electron desktop/events-smoke.cjs --montclip-smoke --user-data-dir=<fresh>`. Decisions: docs/decisions/2026-11-03-unified-backend-architecture.md, 2026-11-03-local-capability-boundary.md.

Host-only bridge: montclipAgentService.get/configure/send/cancel; no REST/MCP key endpoint. send requires version1, requestId, projectId, sequenceId, revision, gen and bounded user/assistant messages. Proposal schema is {type:"keep_sentences",ranges:[{clipId,sourceCaptionId,from,to}]}; timestamps are timeline seconds and every boundary must equal the explicitly referenced whole sentence. Or {type:"keep_ranges",output_mode:"one_file"|"per_range",ranges:[{clipId,from,to,label?}]}: from/to are seconds of the clip's media, inside both the media (0 ≤ from < to ≤ duration) and the part the clip shows; no overlap; each ≥ 0.5 s; ≤ 100 ranges; ≤ 32 KB; the clip must be an enabled video/audio clip on an enabled track; label ≤ 80 characters without control characters. Every key is checked (chat-proposal.js); the reply is never run. one_file joins the ranges like keep_sentences; per_range applies the same cut (one undo step) and adds one export-queue item per range, named fileSafeName(label or project name)-NN; a queued slice refuses to render once the timeline differs from the one it was queued from. Each request also carries a numbers-only `facts` block (agent-facts.js: each shot's clipId, kind, media length, the part it shows and where it starts; highlight candidates found in this session, in source seconds) — no file names, paths, caption text, pictures or sound; the review dialog says so. A clip whose id is not a short id (the proposals' rule, [A-Za-z0-9_-]{1,128}) is left out, and the review dialog says how many were left out, outside the facts fold. When the server has them, the facts also carry two measures of the sound, never the sound itself: `singing` — the parts the 「✨ 自动出切片」 「唱歌」 scan already found (/api/songs, a file read to its end; no scan is started), as {clipId, from, to} in source seconds — and `loudness` — {clipId, from, step, values}, one 0–100 value every second or every few seconds (signals.js RMS levels joined by power; 0 = −60 dBFS or quieter, 100 = full scale), each covering more seconds when the clips together are longer than the cap. The caps are capabilities.js `FACTS` (100 singing parts; 2400 loudness values, whole numbers — one a second up to 40 min, one every 3 s for 2 h, 6 s for 4 h, 12 s for 8 h; a message is at most 16000 characters); clips longer than 8 h together get neither, and the review box says so; over the other caps the send is refused (FACTS_LIMIT), never cut down. The review box lists them in plain numbers (how many singing parts, how long together, how many loudness values and how many seconds each covers) before every send. 设置 › 「附上唱歌段和音量」 (on by default; kept in the view settings only when off) stops them being read or sent; while it is off, a reply to a message about the quiet part or the singing gets the editor's note above it, saying so and where to turn it on. When the facts carry either, the review dialog says so outside the fold. The format note tells the model to say it cannot hear the sound when these do not settle an edit, and to send the streamer to 〔✨ 自动出切片〕 → 「唱歌」 → 〔开始找高光〕 first. Each reviewed proposal is also an editor event `{id, runId, step, capability, args, actor, risk, state, revisionBefore, revisionAfter, at}` (chat-proposal.js `event` / `failedEvent` / `transition`; states planned → awaiting_confirmation → running → has_result → applied / rejected / undone / failed, forward only): has_result when reviewed, applied with the revision its save wrote, rejected when the review closes unapplied, undone by the card's undo, failed with the refusal code. args holds checked values only. Kept in memory (newest 200) until the event log lands. Smoke: `MONTCLIP_FFMPEG_DIR=<bundled> electron desktop/keep-ranges-smoke.cjs --montclip-smoke --user-data-dir=<fresh>` (mock reply, three slices, lengths and A/V sync ≤ 40 ms). Existing MCP/REST operations are unchanged. A proposal that would leave the timeline playing as it does (one_file, its ranges back to back from the timeline's start to its end — chat-proposal.js `unchanged`) gets no 〔查看剪辑建议〕: the pane says nothing would change, and no mode applies it. The unchanged check compares total removed duration against the half-frame tolerance. What the assistant cannot do is said first: the format note asks for it in a reply in words; agent-limits.js recognises a request the assistant has no capability for from its words and the pane puts the editor's own sentence above the reply — its list is empty now: a vertical picture was the one, and its check and sentence went with the assistant's own reframe. The export-frame drop-down above the player has a label of its own (own.ef-label, aria-label and tooltip). The assistant's third reply is {"type":"reframe","aspect":"9:16"|"1:1"|"4:5"} — nothing else, only those shapes (chat-proposal.js; a sequence already that shape is refused): a copy of the open sequence on that shape whose shots follow the subject (reframe.js), opened. It is sensitive (it switches what is open; montclip_reframe too) and in capabilities.js CONFIRM_EVERY_TIME, so the host's box asks every time in every mode, Full auto included, with no 「都批准」. Projects already holding 64 sequences are refused before footage is read, with a separate sequence-limit message. A complete project snapshot is compared before copying; additions and saved revision changes invalidate the plan. The footage is read first, with a progress line and 〔取消〕 on screen; the copy is made only after that (cancelled, failed or edited meanwhile: no sequence is made), and its history gets one undo step that opens the original sequence and deletes the copy (no redo). Not a plan step: a message asking to cut and for another shape gets the cut first, with JJ's sentence before it (「这次先帮你剪短。改竖屏要另做一份序列，剪好以后再跟我说「改成竖屏」就行。」). A proposal may start with one short paragraph (at most 200 characters, no { } or `, then a blank line; agent-conversation.js proposalLead): the pane shows it above the proposal's summary, and it is never read for the edit. When a file can't be read, the refusal names it by the name the bin shows (rf-failed-name).

**Remove this connection** (删除这个连接) in AI service asks for confirmation, then the main process cancels a running request and deletes the saved connection file, which holds the sealed key, together with any write temporaries and reset backups. Only when the file is confirmed gone does the state return to not configured; sending is then refused. A failed delete is reported and still shows what remains saved. The fixed `montclip:agent:deleteConnection` IPC takes no argument.

The experimental official Agent Pane offers an explicit reset for unreadable connection settings. The fixed `montclip:agent:reset` IPC backs up the damaged connection file in a newly owned local directory before accepting replacement settings; backup failure leaves the original untouched. No arbitrary file/path IPC is exposed. Confirmation of outgoing text is renderer-side, not a second main-process authorization prompt.

The official proposal card offers Undo this apply only while its application is the current shared undo stack top; later edits hide the button. It calls the same global undo() and follows global Redo. The local operation tag lives only in undo snapshots, not exported project data.

Official-pane history presentation separates validated trailing reference envelopes into text and chips without changing stored/sent history. Confirmation lists human-readable messages and references; the exact HTTP request is available in collapsed details. A bounded proposal summary is presentation only: application still revalidates the live project. Stale replies can create a new draft with empty history/references, never automatically send.

### AI permission modes (MontClip desktop)

The desktop assistant has four modes, switched at the top of the assistant: 计划 (Plan: only lists steps), 手动 (Manual, the
default: asks the first time, and every time for steps that can't be undone), 自动 (Auto: does what can be undone, asks before
what can't) and Full auto (internal id `yolo`; does everything; turning it on needs a yes in the app's own box, and a mark shows the whole time). The
main process keeps the mode and the approvals in memory only, so a restart is back to 手动. The risk of each step comes from
`capabilities.js`; the AI cannot change the mode or any list. The host asks with an approval card in the assistant's message stream (not a box over the page; docs/decisions/2026-11-04-approval-card-in-stream.md): 只批准这次 / 这个聊天中都批准 / 不同意;
「都批准」 holds for one chat, one capability and one target. Anything sent out is always shown first, Full auto included, and is
capped per send and per chat or project by each capability's own caps in `capabilities.js` (text 128 KiB / 4 MiB a chat;
audio 25 MiB a part / 2 GiB a project while open); over a cap it is refused, never cut down. MCP tools and the REST API are not affected. See `docs/decisions/2026-11-03-agent-permission-modes.md`.

The assistant can also reply with a plan of up to 30 steps. It shows as a list (○ 待做 / 进行中 / ✓ 完成 / ✕ 没做成; To do / In
progress / Done / Not done), each step saying first what it changes (「保留 0:00–1:55」); the streamer can delete steps or drop the plan, then 〔开始〕 runs the steps one at a time, each decided by the mode as above.
A step that fails or is declined stops the plan there, and 〔撤销整个计划〕 takes every applied step back at once. Only the
two range edits can be done by the assistant yet. See `docs/decisions/2026-11-03-agent-plan-list.md`.
In a window narrower than 760 px the assistant lies over the editor under the top bar, and 〔收起〕 puts it away.
### Correct captions from the lyrics (MontClip)

In the Transcript tab's caption row, **Fix captions using lyrics** (按歌词校准字幕) aligns the transcript of the selected
captions' part (else IN–OUT) to lyrics the streamer pastes, character by character, on this computer — nothing is sent.
The times stay the transcript's; misheard characters become the lyrics' ones; one lyric line is one caption. Each line
shows what was heard and what it becomes; lines that align poorly are marked 「可能不对」 and not ticked. Nothing changes
until the streamer applies; then the part's captions are replaced in one undo step. See
`docs/decisions/2026-11-03-lyrics-captions.md`.

### Editor job presence

A claimed tab job is released after 20 seconds without a report only when its owning tab is hidden or its SSE connection has closed. A visible connected tab keeps its job, even beyond 120 seconds. The busy reply still names the cancellation request. The editor sends a page-specific `tabId` on `/api/events`, job claim and report; claim/report also carry `hidden`. A claim without that presence (no `tabId`, no `hidden`) is not released at 20 seconds, but still ends after 120 seconds without a report, like a headless job.

### Desktop AI data notice and switch

Settings › AI assistant › Use the AI assistant is on by default. Turning it off folds the panel away and blocks every new AI send in the main process (`AI_OFF`); editing remains available. The fixed, sender-guarded `montclip:agent:switchGet/switchSet` IPC reads or writes only a boolean, persisted in `agent-switch-v1.json`. DeepSeek sends also require acknowledgement of the current data notice. Only selected clip numbers are included automatically. The panel says "Replies are AI-generated"; editing plans carry their own "AI-generated" label.

Private-package startup can return `SEED_CONFLICT` when the saved AI connection differs from the seed. The service then reports `configured:false`, refuses sends and configuration writes, and keeps both files. The assistant AI service panel keeps its remove-connection control available; deleting the connection and reopening allows the retained seed to be sealed. This gate is recomputed at startup, and is not an extra page-controlled IPC. A zero-filled seed left after a failed unlink is retried as cleanup, leaving the usable connection unchanged.
