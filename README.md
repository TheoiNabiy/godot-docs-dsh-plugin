# godot-docs

**English** · [简体中文](README.zh-CN.md)

Offline Godot documentation for [DSH](https://github.com/deepseek-ai), exposed as eleven agent
tools. The docs ship inside the package — the Godot 4.7 sources, 1 597 pages — so the agent
quotes real pages instead of reciting from memory.

Installing the bundle is the whole setup: no docs checkout to clone, nothing to configure.

```bash
dsh plugin --profile <profile> add git+https://github.com/TheoiNabiy/godot-docs-dsh-plugin.git
```

## Tools

| Tool | What it does |
| --- | --- |
| `godot_docs_search` | Ranked search over the docs; returns excerpts and `path#Lstart-Lend`. |
| `godot_docs_class` | Class reference: description, ancestors, subclasses, enums, member map. |
| `godot_docs_member` | One member in full — signature, defaults, arguments, declaring class. |
| `godot_docs_find_member` | Which classes declare a given member name. |
| `godot_docs_get` | Read a page or one section as line-numbered text. |
| `godot_docs_code` | Official code samples in GDScript, C#, shaders and C++. |
| `godot_docs_conventions` | The official style and project-organisation guides for a topic. |
| `godot_docs_project_settings` | Document a project setting, or validate `project.godot`. |
| `godot_docs_project_search` | Search the current project's own sources. |
| `godot_docs_api_check` | Report undocumented API use in scripts and `.tscn`/`.tres` scenes. |
| `godot_docs_status` | Which docs are loaded, their version, and the index source. |

The plugin also adds system-prompt guidance, so the agent consults the docs and the engine's
own conventions before writing Godot code.

## Examples

```python
godot_docs_search(query="tilemap collision layer")               # ranked pages with excerpts
godot_docs_class(class_name="CharacterBody2D")                   # ancestors, subclasses, enums, members
godot_docs_member(class_name="CharacterBody2D", member="move_and_slide")
godot_docs_conventions(topic="naming")                           # official GDScript style guide
godot_docs_api_check(paths=["scripts/", "scenes/"])              # typos the engine would reject
```

`godot_docs_api_check` is deliberately conservative: it reports only what the class reference
can prove, so a clean run is meaningful.

## Docs version

The bundled tree is the Godot **4.7** documentation, and it is the only source the tools read —
there is no `docsPath` setting and no tool argument that redirects them. To update it, replace
`docs/` and rebuild the index:

```bash
npm run build:index
```

`npm test` fails if `data/docs-index.json.gz` does not match `docs/`.

## Project tools

`godot_docs_project_search`, `godot_docs_api_check` and `godot_docs_project_settings` read the
**current project**, not the docs: they resolve paths from the session workspace, and
`path=`/`paths=` overrides.

## Development

```bash
npm test               # 41 checks: registration, every tool, built-in guarantees
npm run build:index    # regenerate data/docs-index.json.gz from docs/
node test/bench.mjs    # index build and search timings
```

## License

MIT.
