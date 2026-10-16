/**
 * Godot documentation convention pages
 * ===================================
 * The official docs already contain the project's coding conventions (GDScript
 * style guide, project/scene organisation, best practices, static typing, C#
 * style guide, ...). This module maps those pages to stable *topics* so an
 * agent can be pointed at the authoritative convention instead of inventing
 * one, and so a convention lookup is one cheap tool call.
 *
 * `rel` values are validated against the index at call time; an entry whose page
 * is absent from the docs tree is reported as `available: false` rather than
 * silently dropped.
 */

/**
 * Convention topics, each with the pages that define it. Aliases are the keys
 * an agent is likely to ask for (`godot_docs_conventions("naming")`).
 */
export const CONVENTION_TOPICS = [
  {
    topic: 'gdscript-style',
    aliases: ['style', 'styleguide', 'style-guide', 'formatting', 'naming', 'code-style', 'gdscript'],
    language: 'gdscript',
    title: 'GDScript style guide',
    summary: 'Official GDScript formatting, naming conventions, code order, whitespace and line-length rules.',
    rel: 'tutorials/scripting/gdscript/gdscript_styleguide',
  },
  {
    topic: 'csharp-style',
    aliases: ['c#', 'csharp', 'c-sharp', 'dotnet'],
    language: 'csharp',
    title: 'C# style guide',
    summary: 'Official C# formatting and naming conventions used across the Godot codebase.',
    rel: 'tutorials/scripting/c_sharp/c_sharp_style_guide',
  },
  {
    topic: 'static-typing',
    aliases: ['typing', 'types', 'type-hints', 'inference'],
    language: 'gdscript',
    title: 'Static typing in GDScript',
    summary: 'When and how to use type hints, typed arrays and inference in GDScript.',
    rel: 'tutorials/scripting/gdscript/static_typing',
  },
  {
    topic: 'exports',
    aliases: ['export', 'inspector', 'exported-variables', 'export-annotations'],
    language: 'gdscript',
    title: 'GDScript exports',
    summary: 'Exposing variables to the editor: @export annotations, hints, ranges and typed exports.',
    rel: 'tutorials/scripting/gdscript/gdscript_exports',
  },
  {
    topic: 'documentation-comments',
    aliases: ['doc-comments', 'docs-comments', 'api-docs', 'comments'],
    language: 'gdscript',
    title: 'GDScript documentation comments',
    summary: 'Writing in-editor documentation with ## comments, @param/@return tags and doc generation.',
    rel: 'tutorials/scripting/gdscript/gdscript_documentation_comments',
  },
  {
    topic: 'warning-system',
    aliases: ['warnings', 'lints', 'linter', 'static-analysis'],
    language: 'gdscript',
    title: 'GDScript warning system',
    summary: 'Engine warnings that flag unidiomatic or unsafe code, and how to treat them as errors.',
    rel: 'tutorials/scripting/gdscript/warning_system',
  },
  {
    topic: 'project-organization',
    aliases: ['project-structure', 'folders', 'filesystem-layout', 'directory-layout'],
    language: null,
    title: 'Project organization',
    summary: 'How to lay out a Godot project on disk: where scenes, scripts, assets and addons belong.',
    rel: 'tutorials/best_practices/project_organization',
  },
  {
    topic: 'scene-organization',
    aliases: ['scenes', 'scene-structure', 'node-tree'],
    language: null,
    title: 'Scene organization',
    summary: 'How to split a game into scenes, how to nest them and how to keep the node tree shallow.',
    rel: 'tutorials/best_practices/scene_organization',
  },
  {
    topic: 'scenes-vs-scripts',
    aliases: ['scene-or-script', 'scripts-vs-scenes'],
    language: null,
    title: 'When to use scenes versus scripts',
    summary: 'Choosing between a scene, a script and a combination for a piece of behaviour.',
    rel: 'tutorials/best_practices/scenes_versus_scripts',
  },
  {
    topic: 'autoloads',
    aliases: ['singletons', 'autoload', 'global-state', 'service-locator'],
    language: null,
    title: 'Autoloads versus regular nodes',
    summary: 'When a singleton/autoload is appropriate and when it hurts testability and coupling.',
    rel: 'tutorials/best_practices/autoloads_versus_regular_nodes',
  },
  {
    topic: 'what-are-godot-classes',
    aliases: ['classes', 'class-design', 'inheritance', 'hooks'],
    language: null,
    title: 'What are Godot classes really?',
    summary: 'What Node/Object classes are, how inheritance works, and where logic belongs.',
    rel: 'tutorials/best_practices/what_are_godot_classes',
  },
  {
    topic: 'logic-vs-data',
    aliases: ['logic', 'data', 'coupling', 'architecture'],
    language: null,
    title: 'Logic preferences',
    summary: 'Where to put logic versus data, and how to avoid tight coupling between nodes.',
    rel: 'tutorials/best_practices/logic_preferences',
  },
  {
    topic: 'node-alternatives',
    aliases: ['nodes', 'node-vs-object', 'resources-vs-nodes'],
    language: null,
    title: 'Node alternatives',
    summary: 'When a plain Object/RefCounted is better than a Node, and what nodes cost.',
    rel: 'tutorials/best_practices/node_alternatives',
  },
  {
    topic: 'data-preferences',
    aliases: ['data', 'resources', 'persistence'],
    language: null,
    title: 'Data preferences',
    summary: 'Choosing between resources, plain files and custom data formats, and how to store them.',
    rel: 'tutorials/best_practices/data_preferences',
  },
  {
    topic: 'godot-interfaces',
    aliases: ['interfaces', 'abstraction', 'duck-typing'],
    language: null,
    title: 'Godot interfaces',
    summary: 'Achieving interface-like designs with duck typing, groups and method checks.',
    rel: 'tutorials/best_practices/godot_interfaces',
  },
  {
    topic: 'notifications',
    aliases: ['notification', 'notification-handler'],
    language: null,
    title: 'Godot notifications',
    summary: 'Engine notifications, how to receive them and how they differ from signals.',
    rel: 'tutorials/best_practices/godot_notifications',
  },
  {
    topic: 'version-control',
    aliases: ['git', 'vcs', 'gitignore'],
    language: null,
    title: 'Version control systems',
    summary: 'What to commit, what to ignore, and how to handle assets and binary files.',
    rel: 'tutorials/best_practices/version_control_systems',
  },
  {
    topic: 'signals',
    aliases: ['signal', 'connections', 'observer'],
    language: null,
    title: 'Using signals',
    summary: 'Connecting and emitting signals, and the recommended observer pattern in Godot.',
    rel: 'getting_started/step_by_step/signals',
  },
  {
    topic: 'groups',
    aliases: ['group', 'tagging'],
    language: null,
    title: 'Groups',
    summary: 'Using node groups to broadcast calls and to query nodes by role.',
    rel: 'tutorials/scripting/groups',
  },
  {
    topic: 'idle-vs-physics',
    aliases: ['process', 'physics-process', 'delta', 'frame-rate'],
    language: null,
    title: 'Idle and Physics Processing',
    summary: 'When to use _process versus _physics_process, and how delta and frame rates work.',
    rel: 'tutorials/scripting/idle_and_physics_processing',
  },
  {
    topic: 'overridable-functions',
    aliases: ['virtual', 'callbacks', 'lifecycle'],
    language: null,
    title: 'Overridable functions',
    summary: 'The engine callbacks (_ready, _enter_tree, _input, ...) and when each runs.',
    rel: 'tutorials/scripting/overridable_functions',
  },
  {
    topic: 'singletons-autoload',
    aliases: ['autoload-registration'],
    language: null,
    title: 'Singletons (Autoload)',
    summary: 'Registering and accessing autoload singletons.',
    rel: 'tutorials/scripting/singletons_autoload',
  },
  {
    topic: 'scene-unique-nodes',
    aliases: ['unique-nodes', 'percent-syntax'],
    language: null,
    title: 'Scene unique nodes',
    summary: 'Using the %UniqueName syntax instead of long node paths.',
    rel: 'tutorials/scripting/scene_unique_nodes',
  },
  {
    topic: 'resources',
    aliases: ['resource', 'custom-resource', 'refcounted'],
    language: null,
    title: 'Resources',
    summary: 'What resources are, how to create custom Resource types and how to save/load them.',
    rel: 'tutorials/scripting/resources',
  },
  {
    topic: 'nodes-and-scenes',
    aliases: ['instancing', 'scene-instances'],
    language: null,
    title: 'Nodes and scene instances',
    summary: 'Instantiating scenes, accessing nodes and the recommended runtime patterns.',
    rel: 'tutorials/scripting/nodes_and_scene_instances',
  },
  {
    topic: 'change-scenes',
    aliases: ['scene-switching', 'level-loading'],
    language: null,
    title: 'Change scenes manually',
    summary: 'Changing the running scene from code, and doing it safely.',
    rel: 'tutorials/scripting/change_scenes_manually',
  },
  {
    topic: 'pausing-games',
    aliases: ['pause', 'process-mode'],
    language: null,
    title: 'Pausing games and process mode',
    summary: 'Pausing the tree and choosing per-node process modes for pauses and UI.',
    rel: 'tutorials/scripting/pausing_games',
  },
  {
    topic: 'input-examples',
    aliases: ['input', 'input-map', 'actions'],
    language: null,
    title: 'Using InputEvent',
    summary: 'Handling input events, input maps and action-based input.',
    rel: 'tutorials/inputs/inputevent',
  },
  {
    topic: 'multiple-resolutions',
    aliases: ['resolution', 'viewport-scaling', 'stretch'],
    language: null,
    title: 'Multiple resolutions',
    summary: 'Project settings and stretch modes for scalable 2D/3D rendering.',
    rel: 'tutorials/rendering/multiple_resolutions',
  },
  {
    topic: 'how-to-read-api',
    aliases: ['api-docs', 'reference'],
    language: null,
    title: 'How to read the Godot API',
    summary: 'How the class reference is structured, and how to read signatures and flags.',
    rel: 'tutorials/scripting/how_to_read_the_godot_api',
  },
  {
    topic: 'unit-testing',
    aliases: ['tests', 'testing', 'gdunit', 'gut'],
    language: null,
    title: 'Unit testing',
    summary: 'Testing Godot projects, and what the engine itself ships for tests.',
    rel: 'engine_details/architecture/unit_testing',
  },
  {
    topic: 'shaders-style',
    aliases: ['shader-style', 'glsl-style', 'shader-formatting', 'gdshader', 'shader'],
    language: 'gdshader',
    title: 'Shaders style guide',
    summary: 'Official formatting, naming and layout conventions for .gdshader code.',
    rel: 'tutorials/shaders/shaders_style_guide',
  },
  {
    topic: 'csharp-differences',
    aliases: ['csharp-api', 'api-differences', 'c-sharp-differences', 'csharp-mapping', 'differences'],
    language: 'csharp',
    title: 'C# API differences to GDScript',
    summary: 'How the C# API maps onto GDScript: naming, signals, Variant, collections and the differences that trip people up.',
    rel: 'tutorials/scripting/c_sharp/c_sharp_differences',
  },
  {
    topic: 'csharp-features',
    aliases: ['csharp-idioms', 'c-sharp-features'],
    language: 'csharp',
    title: 'C# language features',
    summary: 'The C# features Godot relies on (source generators, partial classes, lambdas, async) and how to use them here.',
    rel: 'tutorials/scripting/c_sharp/c_sharp_features',
  },
  {
    topic: 'gdscript-format-strings',
    aliases: ['format-strings', 'formatted-strings', 'formatted-string', 'format-string', 'string-format', 'string-formatting', 'percent-format', 'string-interpolation'],
    language: 'gdscript',
    title: 'GDScript format strings',
    summary: 'Building strings with the % format syntax instead of concatenation, including modifiers and padding.',
    rel: 'tutorials/scripting/gdscript/gdscript_format_string',
  },
  {
    topic: 'file-paths',
    aliases: ['data-paths', 'paths', 'res-and-user', 'save-location', 'user-dir', 'user', 'res-dir'],
    language: null,
    title: 'File paths in Godot projects',
    summary: 'res:// versus user://, where files may be written at runtime, and how exported builds differ.',
    rel: 'tutorials/io/data_paths',
  },
  {
    topic: 'i18n',
    aliases: ['internationalization', 'internationalisation', 'localization', 'localisation', 'translation', 'tr'],
    language: null,
    title: 'Internationalizing games',
    summary: 'Writing translatable code: tr()/atr(), avoiding string concatenation, and translation-ready text.',
    rel: 'tutorials/i18n/internationalizing_games',
  },
  {
    topic: 'performance',
    aliases: ['optimization', 'optimisation', 'optimize', 'perf', 'performance-tips'],
    language: null,
    title: 'General optimization tips',
    summary: 'Writing code the engine runs well: object churn, node counts, data access patterns and profiling first.',
    rel: 'tutorials/performance/general_optimization',
  },
  {
    topic: 'thread-safe-apis',
    aliases: ['threads', 'threading', 'multithreading', 'thread-safety', 'worker-thread'],
    language: null,
    title: 'Thread-safe APIs',
    summary: 'Which engine APIs may be called from a thread, and how to hand work back to the main thread.',
    rel: 'tutorials/performance/thread_safe_apis',
  },
  {
    topic: 'editor-plugins',
    aliases: ['plugin', 'editor-plugin', 'plugin-structure'],
    language: null,
    title: 'Making plugins',
    summary: 'Structuring an EditorPlugin: plugin.cfg, the editor script, and the recommended file layout.',
    rel: 'tutorials/plugins/editor/making_plugins',
  },
]

/** Topic keys that exist, for "did you mean" suggestions. */
export function conventionTopics() {
  return CONVENTION_TOPICS.map((c) => c.topic)
}

/** Resolve one topic by topic name or alias (case-insensitive). */
export function findConvention(wanted) {
  const want = normaliseKey(wanted)
  if (want.length === 0) return null
  for (const c of CONVENTION_TOPICS) {
    if (c.topic === want) return c
    if (c.aliases.includes(want)) return c
  }
  // Loose fallback for phrasing like "naming conventions" or "formatted strings".
  //
  // It must NOT be raw substring matching: a two-letter alias such as `tr` (i18n)
  // or `c#` (csharp-style) then matches inside unrelated words - "formaTTed
  // strings" resolved to i18n because it contains "tr". Matching is therefore
  // segment-based (`-`-delimited words) and ignores keys shorter than 4 chars.
  for (const c of CONVENTION_TOPICS) {
    const keys = [c.topic, ...c.aliases]
    for (const key of keys) {
      if (key.length < 4) continue
      if (hasSegmentRun(want, key) || hasSegmentRun(key, want)) return c
    }
  }
  return null
}

/** Normalise a topic/alias/query for comparison: lowercase, `-` separated words. */
function normaliseKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Does `hay` contain `needle` as a whole run of `-`-separated words? */
function hasSegmentRun(hay, needle) {
  if (!hay || !needle || needle.length > hay.length) return false
  return hay === needle
    || hay.startsWith(needle + '-')
    || hay.endsWith('-' + needle)
    || hay.includes('-' + needle + '-')
}

/** Case-insensitive exact-match map: page rel path -> topic entries. */
export function conventionByPath() {
  const map = new Map()
  for (const c of CONVENTION_TOPICS) {
    const list = map.get(c.rel) || []
    list.push(c)
    map.set(c.rel, list)
  }
  return map
}

/** Free-text search across the convention catalogue. */
export function searchConventions(query, limit = 8) {
  const wanted = String(query || '').trim().toLowerCase()
  const tokens = wanted.split(/[^a-z0-9+#]+/).filter((t) => t.length > 1)
  const scored = []
  for (const c of CONVENTION_TOPICS) {
    const hay = [
      c.topic, c.title, c.summary, c.rel,
      c.aliases.join(' '),
      c.language || '',
    ].join(' ').toLowerCase()
    let score = 0
    if (wanted.length > 0 && c.topic === wanted) score += 20
    if (wanted.length > 0 && c.aliases.includes(wanted)) score += 15
    if (wanted.length > 2 && hay.includes(wanted)) score += 6
    for (const t of tokens) if (hay.includes(t)) score += 2
    if (score > 0) scored.push({ score, convention: c })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((s) => s.convention)
}
