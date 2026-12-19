# Guarded undo and redo for a mobile range cut

2026-12-14 · Proposed for [engine #480](https://github.com/good-night-oppie/MontClip/issues/480)
and [Cindy #125](https://github.com/good-night-oppie/MontClip-Cindy/issues/125#issuecomment-7693800424).
Plugin integration remains gated.

## Evidence and decision

On 72cbec45ccb968f236d0b38e3930d1521bcb569f, a synthetic caller read revision 2,
then a desktop save wrote 3. Legacy restore replaced it at 4. Redo similarly
replaced 4 at 5. Each added a backup. Replaying the same requests advanced
3 to 4 and 4 to 5 respectively. The old versions dispatcher forwards only
project and version. Extra fields cannot make that endpoint conditional.
The editor undo stack may also contain unrelated desktop operations.

The authenticated baseline worker received 200 on POST /api/versions list
and 403 on POST /api/mobile-cut for cut, undo and redo. All 78 synthetic
data entries kept the same paths, file digests and modification/change
times. A 403 alone cannot distinguish an old build from missing authority.
Never probe support by attempting a cut on a user's project.

Use a separate embedded worker route. Keep desktop restore and MCP unchanged.
A generic patch followed by a separate save-version call leaves a race and
cannot prove which edit created the two states. The engine therefore owns
the initial extract and issues its inverse only after a successful save.
No new project fields, external services, media transfers or dependencies.

## Worker contract

1. Pin a tested engine build containing this route. Resolve the originating
   task to its own embedded server. Read the active project id and revision
   from the same GET /api/project response (X-FableCut-Project and revision).
   If the id is missing, refresh project selection first. Never guess it.
2. For a user-confirmed cut, POST /api/mobile-cut with exactly
   `{action:"cut", project, expectedRevision, from, to}`. Times are seconds
   on the current sequence, with the existing extract track and lock rules.
   The server accepts only its authenticated Cindy worker. Keep the worker
   session header on the computer. The phone and editor page cannot call it directly.
3. A 200 response contains `{project, revision, next}`. Keep the exact
   `next` object in the originating task, bound to the authorized caller
   and displayed cut. It contains `{project, cutId, action, version, expectedRevision}`.
   After the user explicitly chooses that undo or redo, submit it unchanged
   to the same endpoint. Each success replaces the receipt. Refresh the view.
   Do not transfer receipts across tasks or infer a target from a history label.
4. Fail closed on absent support, bad response, lost connection, restart or
   conflict. Discard the action, reload and explain the change. No automatic
   retry with a newer revision, desktop stack, patch or unconditional restore.
   400 means malformed input, 403 denied, 409 rejected edit or conflict
   (including a busy writer), 500 storage failure. Never assume a lost response
   means a write failed. No response contains snapshot contents or file paths.

The server cannot know whether the caller received the body. A commit
can succeed and its response be lost. There is no receipt lookup or
delivery acknowledgement. The caller must clear its pending action,
read the current project again and leave the inverse disabled if the
new receipt is missing. Refresh reveals the document and revision only.
Do not reconstruct an inverse from version numbers. An exact duplicate
of a committed request conflicts. A request that never reached the
engine might still be valid, so never automatically retry on timeout.
Only a fresh explicit user decision may initiate another edit.

## Commit boundary

Only the active project and the last reversible mobile cut in one running
engine are supported. A parked project is rejected, even when a version
number exists there. No editor tab is required. The receipt is in memory
and carries no authority to bypass worker authentication. The engine binds
the exact expected document and target document by SHA-256, plus project,
cut id, direction, version and revision. Restart loses this binding.
A mobile cut uses evaluatePatch with a single extract and no force flags.

projects.saveOpen checks the active id and expected revision again inside
the project-save writer lease. Its synchronous beforeWrite hook rechecks
the source digest, receipt and version contents before saving the preimage
as agent (cut) or restore (undo/redo). The project advances exactly one
revision by temporary-file rename. Only then does the engine replace the
receipt and notify editor streams. A rejected comparison creates no backup,
write or notification. A snapshot failure prevents project replacement.
A failed project rename can leave a valid extra recovery version. Disk errors
or a crash may also leave partial history files. Project and history files
are separate, without a crash-atomic transaction. Refresh after any failure.

## Unsaved desktop draft conflict protection (2026-12-19 revision)

Per PG decision `issuecomment-7860698147` and JJ specification `issuecomment-7860678195`:

1. **Priority reject path**: A connected editor tab reports unsaved local edits to the engine via `POST /api/editor-draft` (authenticated by its live SSE `X-MontClip-Ui-Channel` token; cleared automatically on a matching `PUT /api/project` 200 or SSE disconnect). While a live tab has an unsaved draft for the active project, `POST /api/mobile-cut` rejects with 409 `DESKTOP_UNSAVED_CHANGES` (no partial write, no history entry, no revision change) and returns JJ's Chinese/English prompt instructing the user to save on the computer first, then refresh and retry on the phone.
2. **Accept fallback path (`PUT 409` and SSE/poll `syncFromServer`)**: If an external/mobile write has already landed on disk before the desktop saves or syncs, the editor persists **both** the unsaved desktop draft (`L`) and the external version (`X`) into project Version history via `POST /api/versions/conflict` (128 MB body limit; `POST /api/versions` stays at 1 MB) before replacing unsaved state or clearing redo. Neither state relies solely on the redo stack: after undo → new edit `N` → save → reload, both `X` and `L` remain recoverable in Version history (`〔历史版本…〕`), and restoring either saves `N` first. When no undo step is available or the draft includes project-level / cross-sequence edits that a single-sequence undo step cannot restore completely, the editor omits the restore button so no fake or partial-restore action is shown. If conflict backup fails, the editor keeps the unsaved draft intact and refuses to overwrite it. External project switches also back up any unsaved draft of the previous project before switching. `PUT /api/project` is single-flight serialized and sends the server-confirmed `X-MontClip-Base-Revision`, and conflict completions verify `(projectId, projectGen, draftSeq)` so stale responses never wipe newer edits.

## Concurrency limits and rollout

Desktop PUT, guarded patches and participating MCP writers share the project
file lease. The guard detects a completed intervening save, even between
preflight and lease acquisition. In one Node server, synchronous switch,
legacy restore and mobile commit sections cannot interleave. Unsaved tab
state is invisible. The lease cannot serialize a second process directly
writing files, switching projects, editing history or calling legacy writeDoc
outside that lease. A later forced overwrite can supersede a successful edit.
Do not share a data directory across independent engines. The plugin must
ensure a single owning engine and prevent concurrent unguarded writers.
If it cannot guarantee that boundary, keep cut, undo and redo disabled.
Reject mobile work while a switch or ordinary restore is in flight. Tests
cover these operations completing before lease acquisition, including
switching back. They do not establish safety for independent unleased
writers during the critical section. A busy lease must never trigger a
fallback. Failed backup metadata writes can leave orphan files. On a
failed save the engine keeps the last committed receipt internally, but
the worker must discard its local action and refresh.

Before enabling, verify worker task isolation, explicit user targeting,
conflict refresh, rapid double taps, disconnects, restart and concurrent
desktop saves in the pinned plugin with the real editor open and closed.
The synthetic event-stream test covers server notifications only. It does
not verify UI rendering, unsaved edits, real playback or audio sync.
Run `node --test test/history-480.test.js` for the engine cases. These
include returning to a switched-away project, restarting the embedded
server with the same data directory, concurrent duplicate undo and redo
over HTTP, and discarding the successful undo response body before reading it.
None of these tests authorizes enabling the plugin.
