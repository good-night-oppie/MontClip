# ADR 2026-12-03: tool names are `montclip_*`, launch parameters are `MONTCLIP_*`

Status: proposed (QQ review). Issue: #383.

Source: the owner, 2026-12-03, in PG's task: 「把fablecut_ 从代码库里都去掉 替代成 montclip」. PG wrote the
scope and the acceptance in #383; this record follows that issue.

## Decision

Two families of names change, in `MontClip` and in `MontClip-Cindy`, in one batch and one release:

1. **The tools agents call**: every `fablecut_<tool>` is now `montclip_<tool>` (`montclip_export`,
   `montclip_get_project`, `montclip_patch_project`, … all of them).
2. **The launch parameters**: every `FABLECUT_<NAME>` is now `MONTCLIP_<NAME>` (`MONTCLIP_DATA_DIR`, `MONTCLIP_PORT`,
   `MONTCLIP_CHROME`, `MONTCLIP_NO_FS_WATCH`, `MONTCLIP_NO_AUTOSTART`, `MONTCLIP_AUTO_VERSION_MIN`,
   `MONTCLIP_ALLOWED_HOSTS`, `MONTCLIP_TEST_IMPORT_ALLOW_PRIVATE`, `MONTCLIP_TEST_PROBE_DELAY_MS`).

**There is no alias.** The old names are not registered and not read. This is a breaking rename: a caller that still
asks for `fablecut_export` gets "unknown tool", and a script that still sets `FABLECUT_PORT` is not obeyed.

This supersedes **items 1 and 2** of "Why the B-class items are NOT renamed now" in
[2026-11-04-rename-internal-globals.md](2026-11-04-rename-internal-globals.md), and the two matching lines of its
"How the B-class items migrate later" (register both tool names; read `MONTCLIP_*` first and fall back to
`FABLECUT_*`): the owner asked for the old names to be gone, so the one-release overlap is not built.
**Items 3 to 10 of that record stay in force, unchanged.**

## Not changed

None of these has the underscore prefix, and each holds data already on users' machines or credits the upstream:

- the default data folder `~/FableCut` (item 3);
- the registration names in `.mcp.json` and `.claude-plugin/*.json`, and the MCP `serverInfo` name `fablecut`
  (items 4 and 9) — so Claude Code shows a tool as `mcp__fablecut__montclip_frame`;
- the request headers `X-FableCut-*` (item 5);
- the browser settings keys `fablecut-*` (item 6) and the audio processor names `fablecut-*` (item 7);
- the `fablecut` command (item 8);
- the upstream's name, links and the `LICENSE` copyright notice (item 10) — kept forever, as MIT requires.

Whether the first three groups are renamed later is the owner's to decide; the data folder and the settings keys need
a way to move what is in them first.

## Her work stays where it is

The rename changes the *name* of the parameter that says where the data folder is, never the folder:

| How MontClip is started | Who names the folder | After this change |
| --- | --- | --- |
| Desktop app | `desktop/main.js` hands `<userData>/workspace` to the server it starts | same folder, handed over as `MONTCLIP_DATA_DIR`; the launcher and the server ship in one package |
| Claude Code plugin | `.mcp.json`: `${CLAUDE_PLUGIN_DATA}` | same folder, key renamed in the same file |
| Cindy plugin (`MontClip-Cindy`) | `node/worker.cjs` hands its task data folder to the engine it bundles | same folder; the plugin and the engine it pins change together |
| From a clone (`node server/server.js`) | nobody: the clone itself | unchanged |
| From npm | nobody: `~/FableCut` | unchanged |
| Someone's own script or MCP client config sets `FABLECUT_DATA_DIR` | that script | **refused**, see below |

The last row is the one that could lose track of someone's work: the old parameter would be ignored without a word and
the editor would open on another, empty folder. So `server/paths.js` checks before anything else: if
`FABLECUT_DATA_DIR` is set and `MONTCLIP_DATA_DIR` is not, the server does not start — "… is set, but this version
reads MONTCLIP_DATA_DIR. Nothing was opened or changed. Set MONTCLIP_DATA_DIR to the same folder and start again." —
and nothing is created or moved. This is a refusal, not an alias: the old name never works. Any other old-named
parameter that is set without its new name is named on stderr ("FABLECUT_PORT is not read any more; set MONTCLIP_PORT
instead") and not obeyed. With both names set, the new one decides and nothing is said.

Tool names are not stored in her data: projects, versions, transcripts and the saved assistant sessions
(`agent-sessions-v1.json`: role and text only) do not hold them. One short-lived record does — the receipt of a
bounded tool call (`server/tool-tasks.js`) is filed under the tool's name, so a task id or retry key issued before the
update cannot be read back after it. The work that call did is saved as before; only the receipt is not found.

## Same names in the Cindy plugin

The Cindy plugin has its own `montclip_status` and `montclip_export`, and the engine's status and export tools now
carry those names too. They are dispatched on two layers — called directly it is the plugin's, through
`call_tool({name})` it is the engine's — and they behave differently: the plugin's export asks the streamer for a folder;
the engine's writes into the data folder and can cut a part of the timeline or a quick sample.

PG, 2026-12-03 (#383): the clash is accepted for this change, on two conditions. No text names either tool bare: every
mention says which one it is and how it is called, and the clip skill has a table of the two. And the plugin's own export
refuses `start` / `end` / `preview` (it used to ignore them and export the whole edit after a folder dialog) and names
the other path. Whether the plugin's two tools are renamed, or the two layers merged, is followed in MontClip-Cindy#112.

## How it is done

`scripts/rename-fablecut-prefix.cjs` rewrites `fablecut_` and `FABLECUT_` wherever one underscore follows, in every
tracked text file, byte for byte otherwise (line ends, BOM and other characters are untouched), then rebuilds the
generated docs (`docs/docs/build.js`, `docs/demo/sync.js`). It leaves alone:

- history: `CHANGELOG.md`, `docs/decisions/`, `docs/backlog/`, `docs/validation/`;
- licence and notice files;
- itself, the earlier `scripts/rename-fablecut-globals.cjs`, and its own test;
- any line carrying `fablecut-keep` — only the start-up refusal in `server/paths.js` is marked.

A second run changes nothing. A branch that merged `main` after this rename keeps its own side of each conflict and
runs the script once. `node scripts/rename-fablecut-prefix.cjs --left` lists every place an old name is still written
and why, and exits 1 if any is left to rename. The same script renames the Cindy plugin repository:
`node engine/scripts/rename-fablecut-prefix.cjs --root .`

## Test

`test/rename-prefix-script.test.js`: the script on a scratch repository (what is renamed, what stays, a second run is
a no-op, bytes outside the names are untouched); this repository holds no old name the script would still rewrite, so
a branch that brings one back fails until the script is run; the manifest's tools are all `montclip_*`, the command and
the registration name are unchanged; the old data-folder parameter is refused before anything is created, and the new
one opens the same folder.

## Outside the two repositories

Anything that calls the tools or sets the parameters from outside has to change in the same step, by its owner: MCP
client configurations and permission lists that name `fablecut_*` tools, patrol and smoke scripts that set
`FABLECUT_*`, and teammates' own skill notes. The list for this installation, with an owner per item, is on #383.
