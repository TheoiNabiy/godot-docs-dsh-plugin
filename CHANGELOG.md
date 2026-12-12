# Changelog

## 0.5.0

**Smaller, scoped tool results.** The docs are unchanged; the calls now return
the part of them the agent actually reads.

- **`godot_docs_api_check` respects the paths it is given.** A directory entry
  now scans that directory (and its files), not the whole containing project,
  so checking `scripts/craft` no longer reports unrelated files in `tools/`
  or `ui/theme`. Use the project root, a file list, or explicit symbols when
  you do want the wider view.
- **`godot_docs_api_check` renders a summary.** The rendered result shows the
  counts, one line per missing/unresolved symbol, deduplicated use sites, and
  the note; the full JSON remains available for programmatic consumers.
- **`godot_docs_search` renders compactly.** Results show `rel#Lstart-Lend`,
  title and a short excerpt, without repeating the absolute docs root, scores
  and index metadata on every row.
- **`godot_docs_class` renders compactly.** It prints ancestry, counts, member
  names and a few enum values; per-member signatures stay one
  `godot_docs_member` call away.
- **Tests** continue to pass (42 checks).

## 0.4.0

**The documentation is now part of the artifact.** This release removes every path
by which the plugin used to find documentation on the user's disk.

- **The docs ship with the plugin.** `docs/` (the official Godot 4.7 documentation
  sources: 1 597 pages / 32 MiB) is now part of the package and of its `files`, so
  installing the bundle is the whole setup — there is no `godot-docs` checkout to
  clone and no local directory to keep in sync.
- **The index ships too.** `data/docs-index.json.gz` (3.5 MiB gzipped, 30 MiB of
  JSON) makes the first call after an install instant instead of an 18-second scan,
  and removes any dependency on a writable cache directory. The artifact is
  validated against the pages on disk (page count + total bytes) and degrades to a
  rebuild when stale; `npm run build:index` regenerates it, and `npm test` fails
  when it is out of date.
- **`docsPath` and the whole `Config` are gone.** The plugin exports no `Config`
  now. A stale `config: { docsPath: ... }` in a profile patch is ignored instead of
  honoured, so an upgrade neither breaks the plugin nor silently starts reading a
  local path again.
- **`godot_set_docs_path` is gone.** There is nothing left to set.
- **Every docs-root probe is gone.** Explicit `docs_path` arguments, `docsPath`,
  session-workspace probing, parent-directory walks and the list of conventional
  install locations no longer exist: `resolveRoots()` returns the package's own
  `docs/` or an integrity error. No docs tool accepts a `docs_path` parameter.
- **`godot_docs_status`** now reports `docs_source: "bundled"`,
  `bundled_docs_root`, `configured_docs_path: null` and an `index_source` of
  `bundled-index` / `disk-cache` / `fresh-scan`.
- **The index cache** is keyed by plugin version rather than install path, so
  several installations share one cache, and caches from older versions are pruned
  (previously every upgrade orphaned a 30 MiB file).
- **System prompt:** the "how to wire up the docs path" section is removed, and the
  authority section now says the documentation is built in.
- **Project tools are unchanged.** `godot_docs_project_search`,
  `godot_docs_api_check(paths)` and `godot_docs_project_settings(path)` still
  resolve *project* directories from the session workspace — that is project
  source, not documentation.
- **Tests** (41 checks) assert the new contract: no `Config` export, no `docs_path`
  parameter on any tool, a leftover `docsPath` config is inert, the bundled tree is
  complete, and the shipped index matches `docs/`.
- **Breaking** for anyone who used the plugin to document a different docs tree
  (e.g. a pre-release engine): that is the intended trade-off, because the
  documentation now always matches the plugin version exactly.

## 0.3.2

Compatibility fix for DSH 0.2.1 (`0.2.1-rc.2`), which made Cordis enforce
`inject` on service access: reading an undeclared service now throws
`cannot get property "<name>" without inject`.

- **Every tool call failed with `cannot get property "sandboxPolicy" without
  inject`.** `policyWorkspaceRoot` read `ctx.sandboxPolicy` directly, but the
  plugin never declared that service (its `inject` is `['tools',
  'systemPrompt']`). It now reads the service through `ctx.get('sandboxPolicy')`,
  the documented *optional* access form, which also keeps working on
  compositions and older builds that do not provide the service at all.
- **The background index warm-up was dead code.** The same strictness turned
  `typeof ctx.timer` into a thrown error (silently swallowed), and the guard
  looked for `timer.setTimeout`, which the timer service never had. It now uses
  `ctx.get('timer')` and the documented `timer.timeout(callback, delay)` helper,
  so the first tool call no longer pays for the scan.
- Single optional-service reader (`optionalService`) documents why neither
  service can be accessed as a plain `ctx.<name>` property.
- Regression coverage: the test fixture's `ctx` is now a proxy that throws the
  same `cannot get property "<name>" without inject` error for a direct service
  read, so this class of breakage fails `npm test` instead of shipping.
- No behavioural change to the tool schemas or the docs index; the index cache
  is rebuilt once because the cache fingerprint includes the plugin version.

## 0.3.1

Workspace-root fixes (reported from a real session: `godot_docs_project_search`
answered "0 matches" while naming `~/.dsh/profiles/<profile>` as the project).

- **The tool execution context now reaches the tool bodies.** `defineTool` dropped
  the `exec` argument, so every tool that resolves a project directory called
  `sessionCwd(undefined)` — the session's own cwd could never be seen. This was the
  root cause of the wrong project root, and it also affected docs-root probing.
- **The host process cwd is no longer a workspace candidate.** The desktop host runs
  from the DSH profile directory, so `process.cwd()` made workspace-derived answers
  point at `~/.dsh/profiles/<profile>` instead of the session workspace. The
  candidates are now the session cwd, the `ctx.sandboxPolicy` workspace root (the
  same boundary the sandbox and the system prompt use), and workspace environment
  variables — all filtered so DSH's own home/profile/cache/runtime directories can
  never be mistaken for a session workspace.
- **A directory without `project.godot` is no longer reported as a project.**
  `findProjectRoot` returns who resolved the root (`resolved_by`) and whether a
  marker was actually found (`found_marker`). `godot_docs_project_search` returns
  `found_project_godot`, the directory the scan really covered (`search_start`) and,
  for an empty result without a marker, a hint that says the root is a fallback
  rather than claiming "project.godot found in <dir>". `godot_docs_api_check`
  reports the same distinction in its per-path summary.
- **Relative path arguments resolve against the session workspace**, not the host
  process cwd, for both `godot_docs_project_search(path=...)` and
  `godot_docs_api_check(paths=[...])`.
- Regression coverage: a marker-less directory, an ancestor `project.godot`, and a
  search with no `path` that must scan the session cwd and admit it is not a
  project (39 checks).

## 0.3.0

New indexed data

- **Enum values.** 788 enums with 5 601 values are now parsed out of the class
  reference (including dotted names such as `Variant.Type`) and exposed through
  `godot_docs_class` and `godot_docs_member(kind:enum)`. Both the enum member and
  the constants parser had to be exact: `**motion_mode** = ``0``` on a property has
  the same shape as an enum constant, so a constant line is only accepted when the
  most recent anchor is of kind `constant`.
- **Reverse member index** and **subclass map**, derived on demand rather than
  persisted, so the cache does not grow for questions that are asked rarely.
- **941 documented project settings** are now reachable: 23 top-level branches and
  the 49 GDScript warning names under `debug/gdscript/warnings/`.

New tools

- `godot_docs_find_member` — which classes declare a member with this name
  (`signal:body_entered`, `tween_property`, ...), with kind and line per hit.
- `godot_docs_project_settings` — look up one setting or a whole branch, or validate a
  real `project.godot` and report keys that are not documented for this engine version
  with their file line and close matches. `config_version`,
  `application/config/features` and the user-defined `[input]`, `[autoload]`,
  `[layer_names]`, `[editor_plugins]` sections are recognised as structure, not API.
- `godot_docs_class` now also returns enum values, `ancestors` and `subclasses`;
  `godot_docs_member` returns enum values and a constant's numeric value.

Scene / resource static checking

- New `plugin/scene-source.mjs` parses `.tscn`/`.tres` (tolerantly: unknown sections
  are ignored) and validates node types, node and sub-resource properties, the `.tres`
  root `[resource]` block, and signal connections against the same docs index.
- `godot_docs_api_check(paths=[...])` now checks scripts **and** scenes, and reports
  every finding with its use sites; the response carries a `scenes` summary
  (files, nodes, properties, sub-resources, connections, and how many editor/theme/
  script-export keys were recognised rather than reported).
- Properties declared by a node's own script are resolved from the project's scripts,
  **including inherited ones**, and the exports of an instanced scene's root script are
  resolved too - without that, every `@export` variable set on an instanced node would
  be a false positive.
- Format/editor furniture (`layout_mode`, `anchors_preset`, `theme_override_*`,
  `metadata/*`, block headers) is classified separately and counted, never reported.
- Verified on a purpose-built fixture project that contains one deliberate mistake of
  each kind: exactly those six findings are reported and the correct scenes, resource
  and `project.godot` produce none.

Testing

- The harness was trimmed from 52 to 37 checks and now works entirely against
  temporary fixtures; it no longer reads any user project.
- Removed migration-era assumptions from the test fixtures.

## 0.2.1

- Convention catalogue completed with the guidance pages that were missing, all taken
  from the tree rather than guessed: `shaders-style` (Shaders style guide),
  `csharp-differences` (C# API differences to GDScript), `csharp-features`,
  `gdscript-format-strings`, `file-paths` (res:// versus user://), `i18n`,
  `performance` (general optimization tips), `thread-safe-apis` and `editor-plugins`.
  40 topics in total; the harness still asserts that every catalogued page exists.
- Fixed a real matcher bug in `godot_docs_conventions`: the loose fallback used raw
  substring matching, so a two-letter alias matched inside unrelated words
  ("forma**tr**ed strings" resolved to `i18n`) and `"c# differences"` resolved to
  `csharp-style` through its `c#` alias. Matching is now segment-based (`-`-delimited
  words) and ignores keys shorter than four characters; four regressions are covered
  by the harness.
- The conventions prompt section and tool description now name the new topics, and the
  listing cap was raised to 64 so the full catalogue always lists.

## 0.2.0

Focus: the docs tree is the project's conventions, not just its API - and the checker may
only assert what it can prove.

New tools

- `godot_docs_conventions` - maps a topic or alias ("naming", "style", "scene organisation",
  "static typing", "autoloads", "signals", "warnings", ...) to the official convention page,
  lists the whole catalogue, reports whether a page exists in this tree, and searches the
  catalogue free-text. Every catalogued page is verified against the docs tree by the harness.
- `godot_docs_project_search` - literal/regex search over the current project's own sources
  (auto-detects the nearest `project.godot`), with optional context lines, to see how an API
  is already used before changing it.

New capability

- `godot_docs_search` flags results that define a convention (`convention_topic`) and adds a
  `convention_hint`, so a style/architecture page is distinguishable from an API page.
- `godot_docs_api_check(paths=[...])` scans a whole project or file list, reports every use
  site (`file:line`) of a name that is not documented, and annotates property-accessor
  mistakes (a `get_*` that is really a property). Its default language follows the project
  (`.gd`, or `.cs` for a C#-only project) so it never sweeps in an exported/reference tree.
- `godot_docs_class` exposes `inherited_members`, and `godot_docs_member` resolves inherited
  members through the inheritance chain and reports `declared_on`.
- New system-prompt section `godot-docs:conventions` covering the rules of thumb the docs
  establish; the two existing sections now reference the new tools.

Index correctness (these were real documentation-lookup gaps)

- Member anchors are now parsed with an explicit owner/kind/name split. The previous regex
  silently mis-split labels whose member name contains a kind word (`get_method_list`,
  `get_signal_list`, `get_property_list`) and never indexed enum labels at all
  (`.. _enum_Environment_BGMode:`). The member index now holds 25 340 anchors over 1 078
  classes instead of 24 811, including 793 enums.
- The inheritance chain is captured per class and used to build an inherited-member map, so
  `Node.get_property_list`, `TCPServer.new` and other inherited members resolve instead of
  being reported as missing.
- The analysis is conservative by construction: a variable's owner comes only from an `is`
  hint (block- and function-scoped), an `as` cast that ends the expression, a constructor, or
  a documented return type. Strings, container property bags, `:=` shadowing, `self.` members
  and language built-ins are never guessed at. On seven real projects this yields about two
  findings per 6 000 API usages, both genuine.

## 0.1.1

- Workspace discovery now uses the **session cwd** from the tool execution
  context (and `sandboxPolicy.resolve({ session })`), so a docs checkout opened
  as the session workspace is found with no configuration. Previously only the
  deployment-wide fallback root and the process cwd were probed, which misses a
  session whose cwd lives elsewhere.
- `godot_docs_status` reports the observed `session_cwd` and the probed
  workspace roots, so a resolution failure can be diagnosed without guesswork.
- A root's `source` is now labelled correctly: paths that arrive through the
  plugin config are `config`, and only the `docs_path` call argument is
  `argument` (some tool layers merge call arguments into the plugin config).
- Search accepts a page when every query token appears somewhere on it, instead
  of requiring a single field to contain every token; this fixes multi-word
  concept queries under `scope: "tutorials"`.
- Body lookups go through a build-time inverted index (25-90 ms per search
  instead of ~1.9 s), and excerpts are computed only for the returned hits.
- Exact member-name matches score highest on class pages, so `move_and_slide`
  ranks `CharacterBody2D` first and the excerpt starts at that member's own
  description rather than the class introduction.

## 0.1.0

Initial release.

- Offline index of a local Godot documentation tree: per-page metadata (title,
  inheritance, description, headings, plain-text length), every class member
  anchor (`.. _class_X_method_y:`) with its line, and a body-token inverted
  index.
- Tools: `godot_docs_search`, `godot_docs_class`, `godot_docs_member`,
  `godot_docs_get`, `godot_docs_code`, `godot_docs_api_check`,
  `godot_docs_status`, `godot_set_docs_path`.
- Docs-tree resolution: explicit argument → configured `docsPath` → session
  workspace (and parents) → conventional locations. An explicit path that names
  no docs tree is authoritative instead of silently falling back.
- Disk index cache with page-count + mtime validation and a plugin-version
  fingerprint; degrades to a per-process rebuild when no cache location is
  writable.
- Docs revision detection from the `upgrading_to_godot_X.Y` guides, capped so
  aspirational mentions in the changelog cannot overshoot.
- System-prompt sections that tell the agent to consult the docs before
  answering Godot API questions, and how to wire up the docs path.
- Test harness with 34 checks (`node test/run.mjs`) and a benchmark
  (`node test/bench.mjs`).
