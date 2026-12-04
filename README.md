# godot-docs — offline Godot documentation tools for DSH

A [DSH](https://github.com/deepseek-ai) (DeepSeek Harness) plugin that **ships the official
Godot documentation inside the package** and exposes it as agent tools. Instead of relying on
model memory (which is usually Godot 3.x or an older 4.x), the agent answers Godot API and
engine questions from the documentation bundled with the plugin, and quotes the page and line
it used.

Nothing else has to be installed or configured: there is no docs checkout to clone, no
`docsPath` setting, and no directory on your machine is ever read for documentation. Installing
the bundle *is* the setup, and every machine running the same plugin version answers from
byte-for-byte identical docs.

> Repository: <https://github.com/TheoiNabiy/godot-docs-dsh-plugin> · 中文文档见
> [README.zh-CN.md](README.zh-CN.md)

```
plugin package ──▶ docs/ (1 597 pages, 32 MiB) + data/docs-index.json.gz ──▶ godot_docs_* tools ──▶ the agent
```

## Why

* **Correct version, not remembered version.** The bundled docs are the authority for this
  engine version. The plugin detects the documented revision (e.g. `4.7`) and reports it.
* **Exact signatures, not paraphrases.** `godot_docs_member("CharacterBody2D","move_and_slide")`
  returns the real signature, defaults, flags and description, with the file line.
* **Cheap to consult.** Search is 25–90 ms per query over 1 600 pages / 32 MiB of RST, and the
  shipped index means the first call after an install is instant.
* **Self-contained and offline.** The documentation travels with the plugin; no network access
  and no local docs directory are involved at any point.
* **Reproducible.** Same plugin version ⇒ same docs, on every machine and in CI.

## Tools

| Tool | Purpose |
| --- | --- |
| `godot_docs_search` | Ranked full-text search over the tree (all / classes / tutorials), returns an excerpt and a `root-relative path#Lline`. Results on a conventions page are flagged with `convention_topic`. |
| `godot_docs_class` | Class reference lookup: inheritance chain (both directions — ancestors and direct subclasses), description, tutorials, **enum members with their values**, and the full member map with exact line numbers |
| `godot_docs_member` | One member in full: signature, arguments, defaults, description, file line (`kind:name` forces a kind). Inherited members resolve through the chain and report `declared_on`; enums list every value; constants report theirs. |
| `godot_docs_find_member` | Reverse lookup: which classes declare a member with this name (`signal:body_entered` → every class that has it) |
| `godot_docs_project_settings` | Look up documentation for a setting or a whole branch (`debug/gdscript/warnings/` lists every GDScript warning), or validate a real `project.godot` and report keys that are not documented |
| `godot_docs_get` | Read a page or one section of it as cleaned, line-numbered text (`path#L120-L180`, `path#Method Descriptions`) |
| `godot_docs_code` | Extracted documentation code samples (`gdscript`, `csharp`, `glsl`, `cpp`, …) to adapt instead of inventing API calls |
| `godot_docs_conventions` | The official Godot **conventions** for a topic (GDScript style, project/scene organisation, static typing, exports, autoloads, signals, warnings, C# style and API differences, shader style, file paths, i18n, performance, threads, editor plugins, …) together with the page that defines it |
| `godot_docs_project_search` | Literal/regex search over the **current project's own sources** — see how an API is already used, find every call site, check whether a recommended pattern is followed |
| `godot_docs_api_check` | Validate identifiers (`Class`, `Class.member`), a pasted GDScript/C# snippet, or **whole project directories** — scripts *and* `.tscn`/`.tres` scenes and resources — reporting use sites (`file:line`) for names that do not exist in this docs version |
| `godot_docs_status` | Health check for the built-in docs: the bundled tree, detected docs version, page/class counts, whether the index came from the shipped artifact, the disk cache or a fresh scan, and any integrity error |
| ~~`godot_set_docs_path`~~ | **Removed in 0.4.0** — there is no docs path to set any more |

The plugin also installs two system-prompt sections, so an agent in this session knows to
consult the built-in docs first and — importantly — to follow the engine's own conventions
rather than another engine's habits or remembered advice.

## Conventions, not just API

The docs tree already contains this project's coding standards. `godot_docs_conventions`
maps a topic or alias to the authoritative page (and reports whether that page exists in
this tree), `godot_docs_search` flags convention pages in its results, and the
`godot-docs:conventions` prompt section states the rules of thumb the docs establish:
GDScript style guide naming and code order, static typing, `@export` for tunables, signals
instead of polling, shallow node trees split into scenes, `%UniqueName`, restraint with
autoloads, writing to `user://` rather than `res://` at runtime, keeping translatable text
in `tr()` without concatenation, handing work back to the main thread instead of calling
engine APIs from threads, and not ignoring engine warnings.

40 topics are catalogued, each verified to exist in the docs tree by the test harness:
GDSCRIPT style/typing/exports/doc-comments/warnings/format strings, C# style, C# API
differences and C# features, project/scene organisation, scenes versus scripts, autoloads,
signals, groups, resources, nodes versus objects, logic versus data, data preferences,
interfaces, notifications, idle versus physics processing, overridable functions, pausing,
input, multiple resolutions, file paths, i18n, performance, thread-safe APIs, shader style,
editor plugins, unit testing and more.

## Checking real code

`godot_docs_api_check(paths=[...])` walks a project's own **scripts and scenes** and reports
every reference that is not documented for this engine version, with each use site
(`file:line`). It is deliberately conservative — a false positive costs more than a missed
finding — so it only asserts what it can prove.

For scripts:

* `Class.member` on a documented class, with members resolved through the **inheritance
  chain** (`Node.get_property_list` is found on `Object`; `TCPServer.new` is a language
  constructor, not a missing method);
* members of a variable whose type is provable: an `is` check, an `as` cast, a constructor,
  or a documented return type;
* never: string literals (`"res://levels/Node2D.tscn"`), container keys (`Dictionary` /
  `Array` property bags), variables shadowed with `:=`, `self.`/`super.` members, or
  GDScript language built-ins.

For `.tscn`/`.tres` scenes and resources:

* **node types** must be documented classes (`type="Sprite2Dxx"` is reported);
* **node and sub-resource properties** are checked against the node's class, so a typo'd or
  renamed property is caught without ever running the editor;
* properties declared by the node's own script — `@export var max_health` — are resolved from
  the project's scripts, **including inherited ones** (`extends Entity`), and so are the
  exports of an **instanced scene's root script**;
* **signal connections** are checked against the resolving node's class;
* the format/editor furniture that is not class API is recognised and counted, not reported:
  `layout_mode`, `anchors_preset`, `theme_override_*`, `metadata/*`, block headers;
* the `.tres` root `[resource]` block is checked against its `gd_resource type`.

`godot_docs_project_settings(path=<project dir>)` does the same for `project.godot`: it
reports every key that is not documented for this engine version, with its file line and
close matches. `config_version` and `application/config/features` (engine-written) plus the
user-defined `[input]`, `[autoload]`, `[layer_names]` and `[editor_plugins]` sections are
recognised as structure rather than API.

Across the author's seven real Godot projects the script checker reports about 2 findings per
6 000 API usages, and both were genuine mistakes (`Camera3D.get_environment()`, which only
exists on `World3D`, and `ThemeDB.get_fallback_font()`, which is a property rather than a
method).

### Which project a call searches

Tools that read project files take the **session workspace** as their base: an omitted
`path`/`paths` starts there, a relative entry resolves against it, and a `project.godot` at it
or in one of its parents is what names the project. The host process's own directory is never
used for this — in the desktop app it is the DSH profile directory, and a search that silently
scanned `~/.dsh/profiles/<profile>` used to answer "no matches" while calling that the project.

When no `project.godot` exists at or above the directory that was searched, the answer says so
instead of guessing: `godot_docs_project_search` returns `found_project_godot: false`,
`resolved_by: "start"` and a hint that the root is a fallback, and `godot_docs_api_check` marks
the path in its summary. That case is normal for a docs tree or a loose script folder; pass
`path=` explicitly to search a real project.

## Install

The plugin is a standard DSH bundle (ESM plugin + `cordis.patch.yml`). From the directory
that contains this `package.json`:

```bash
dsh plugin --profile <profile> add <path-or-git-url>
```

For this repository the git URL is:

```bash
dsh plugin --profile <profile> add git+https://github.com/TheoiNabiy/godot-docs-dsh-plugin.git
```

or add it to the profile's `package.json` dependencies and `dsh.profile.bundles` by hand,
then boot the profile. The bundle layer registers the row:

```yaml
- insert:
    - id: tool-godot-docs
      name: godot-docs
```

That is the whole installation: no docs checkout, no config block, no GUI field. A `config: {
docsPath: ... }` block left over from ≤ 0.3.x is ignored rather than honoured, so an upgrade
does not break and does not start reading a local path again.

## The documentation is built in

`docs/` inside the package is the official Godot documentation sources (`classes/`,
`tutorials/`, `getting_started/`, …) for the engine version this release targets. `docs/` is
the only source the tools ever read, and it is resolved from the plugin module's own URL —
never from a setting, a tool argument, the workspace, or a conventional install directory.

Version 0.3.x and earlier resolved a tree from `docs_path` / `docsPath` / workspace probing /
conventional locations. All of that resolution code is gone; `godot_docs_status` reports
`docs_source: "bundled"` and `configured_docs_path: null` to make that explicit.

## Index and cache

`data/docs-index.json.gz` is a prebuilt index of `docs/` (3.5 MiB gzipped, 30 MiB of JSON:
per-page metadata, every `.. _class_X_method_y:` member anchor, the inherited-member map, and
the body-token inverted index). It is what makes the first call after an install instant
instead of an 18-second scan, and it removes any dependency on a writable cache directory.

The index is trusted only when it matches the pages on disk (page count + total byte size), so a
stale artifact degrades to a rebuild instead of wrong answers. If `data/` is missing — a git
checkout that skipped it, a source tree edited without regenerating — the plugin falls back to
`~/.dsh/godot-docs-cache/index-<hash>.json` and then to a fresh scan. Rebuild the artifact after
changing `docs/`:

```bash
npm run build:index
```

`npm test` fails if the shipped artifact is out of sync.

## No configuration

The plugin exports no `Config`: nothing to fill in, and no field on the plugin card. The
cache directory (`~/.dsh/godot-docs-cache`) is an optimisation only — if it is not writable,
the shipped index is still used and everything works.

## Indexed data

Everything the tools answer comes from one index of the bundled `docs/` tree — shipped as
`data/docs-index.json.gz` (parsed in ~0.3 s) and rebuilt from the pages when the artifact does
not match them:

* per-page metadata: title, inheritance chain, description, section headings, plain-text length;
* **25 340 member anchors** over 1 078 classes (properties, methods, signals, constants,
  constructors, operators, annotations, private callbacks, theme items) with exact line numbers;
* **788 enums with 5 601 values** (including dotted names such as `Variant.Type`);
* the **inherited-member map**, so a member that a class only inherits still resolves;
* **941 documented project settings** with their keys and lines;
* a body-token inverted index for search.

Two lookups are derived on demand instead of being stored, because they cost ~20 ms and would
otherwise grow the index: the **reverse member index** (`godot_docs_find_member`) and the
**subclass map** (`godot_docs_class`).

## Development

```bash
node test/run.mjs      # 41-check harness: registration, every tool, built-in guarantees
node test/bench.mjs    # index build / cache / search timings against the bundled docs
npm run build:index    # regenerate data/docs-index.json.gz after changing docs/
```

The harness takes no docs-root argument on purpose — a test that accepted one would hide a
regression back to local paths. `test/node_modules` holds a minimal stub for
`@deepseek-ai/dsh-tools`, and `test/hooks.mjs` redirects that import so the plugin can be
booted outside DSH.

## License

MIT.
