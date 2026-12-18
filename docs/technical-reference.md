# MontClip technical reference

For developers and agent integrations. This page used to be the second half of the [README](../README.md); the content is unchanged, only moved.

- How to run MontClip from source: [DEVELOPMENT.md](../DEVELOPMENT.md)
- Agent and API manual: [CLAUDE.md](../CLAUDE.md)
- 中文说明见 [README（中文）](i18n/README.zh-CN.md)；本页技术内容暂只有英文。

## Mobile editing in Cindy

The Cindy embedded worker can use [guarded mobile cut, undo and redo](decisions/2026-12-14-mobile-cut.md) for the active project. The plugin must opt in after integration testing. Desktop version restore is unchanged.

## Diagrams

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/symbolic-perception-arch-dark.svg">
  <img src="assets/diagrams/symbolic-perception-arch-light.svg" width="880" alt="Diagram (for developers): an agent that controls MontClip through the MCP interface reads a text summary of the project first, and asks for a few frames only when it is unsure. Those frames are returned to that agent.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/flv-input-checks-dark.svg">
  <img src="assets/diagrams/flv-input-checks-light.svg" width="880" alt="Diagram (current version): how an imported FLV recording is checked. MontClip looks at the streams, then scans the readable range; if a gap is longer than 5 ms it refuses and explains why; with no gap and compatible streams it remuxes, otherwise it transcodes only with your explicit consent; the output is then checked.">
</picture>

See the [agent and API manual](../CLAUDE.md) for media repair and background duration merging, and the [timestamp repair comparison](testing/repair-timestamp-jump.md) for the reproducible test and its limits.

JPEG ProRes exports use the selected range's frame count to preserve audio through
the project end. Direct REST callers can supply `frames` with `fps`; see the
[export boundary decision](decisions/2026-11-05-prores-project-end.md) for scope and compatibility.
Bounded ProRes preserves filters selected by the output stream index, including
muted audio after explicit stream reordering. Unsupported mappings or filter
selectors are refused instead of silently replacing an existing audio filter.

A busy visible editor keeps its queued job. Silent hidden or disconnected editors release the queue after 20 seconds; the busy response includes cancellation instructions.

Agent speech/song/highlight tools support bounded waits and saved task results; retries with an idempotency key do not duplicate edits. Completed transcript paragraphs remain on disk after cancellation. See the [agent manual](../CLAUDE.md) for the same-tool retrieval contract.

Incomplete transcription replies identify saved paragraphs with data-root-relative
paths such as `analysis/transcripts/name.json`. Direct and bounded tool calls use
the same incomplete-work notice; local absolute paths stay out of that notice and
the `saved` field. Local clients resolve these paths against their own data root.
Tool error text, including warnings inside normal replies, uses one redaction
boundary. Older terminal task receipts are scrubbed on disk before replay;
the operation itself is never repeated.

Picture-only `updateClip` replacements retain matching recorded audio links
across save/reopen. Roll edits keep the original sound continuous across the
cut, or refuse atomically when source handles or continuity cannot be preserved.
Explicitly unlinked audio stays independent; mixed-source links already lost in
older files are not guessed from overlap. See the [timeline edit contract](../CLAUDE.md#timeline-edit-ops-montclip_patch_project)
and [#285 validation evidence](validation/issue285/README.md).

In-place overlay duplication (`duplicateToOverlay` in `edit-ops.js` and
`montclip_patch_project`, plus the timeline toolbar and clip menu) copies visual
clips to an upper available `V*` track at the exact same `start`, `in` and
`duration` without lengthening project duration, as one undoable step. Writes
targeting `lockedTracks` or protected `hiddenTracks` fail atomically with
`LOCKED` and leave `project.json` and `revision` untouched. Same-named
heterogeneous imports store distinct `mediaId`, non-colliding `/media/` paths
and `sha256` digests (never resolved by bare name), and `POST /api/media/relink`
validates containment with dual-side `fs.realpath` before saving atomically via
`server/project-save.js` with `baseRevision` `409` conflict protection (#396).

### Batch Undo and Stale-Plan Guard (#386)

- Assistant multi-operation batches (`montclip_patch_project`, `PUT /api/project` `{ops, baseRevision?, batchId?}`, and multi-step `actor: "ai"` runs) record as one Undo/Redo unit in the editor without confirmation dialogs, while manual edits stay single-step.
- Passing `baseRevision` when the open project has changed rejects the entire batch atomically (HTTP 409, zero partial writes in memory or on disk) and returns plain-language streamer copy without exposing internal `revision` or `CAS` terms.
- Project writes, undo/redo saves, and rollbacks go through the project save channel (`projects.saveOpen` / `projects.saveScoped`), verifying `projectId`, `revision` concurrency, and unique atomic `.tmp` files.
