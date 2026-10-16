/**
 * Project source scanning
 * ======================
 * Two jobs, both aimed at the same workflow: keep the code that is actually
 * being written honest against the indexed documentation.
 *
 *  - `findInProject` - literal/regex search over a real Godot project, so the
 *    agent can see how a given API is used in THIS project (or in its own new
 *    code) instead of only in the official examples.
 *  - `forProjectFiles` - enumerate the GDScript/C# files of a project for the
 *    `godot_docs_api_check` project mode.
 *
 * The walk is plain JavaScript so it needs no external binary; `rg` is used when
 * the plugin is given a subprocess service and `rg` resolves, because it is
 * dramatically faster on a large project.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'

export const SOURCE_EXTENSIONS = ['.gd', '.cs', '.gdshader', '.tres', '.tscn']

const SKIP_DIRS = new Set([
  '.git', '.godot', '.import', '.mono', 'node_modules', 'addons', 'bin', 'obj',
  '__pycache__', '.vscode', '.vs', '.idea', 'export', 'exports',
])

const MAX_FILE_BYTES = 2 * 1024 * 1024
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.ogg', '.wav', '.mp3', '.ttf', '.otf', '.res', '.zip', '.jar', '.dll', '.so', '.dylib', '.exe'])

/**
 * Locate the Godot project root that owns `start` (or the closest ancestor).
 *
 * Two outcomes are deliberately distinguishable, because they are NOT the same
 * claim:
 *   - `resolved_by === 'project.godot'` — the marker was found at `root`
 *     (either at `start` itself or in one of its ancestors).
 *   - `resolved_by === 'start'` — no marker was found anywhere up the tree, so
 *     `root` is just the directory that was asked about. Callers that report
 *     `root` as "the project" MUST check `found_marker` first: saying
 *     "project.godot found in <dir>" for a fallback is how a search that
 *     silently scanned an unrelated directory (on Windows a DSH profile
 *     directory such as `~/.dsh/profiles/<name>`) reads as "no matches in your
 *     project".
 */
export function findProjectRoot(start) {
  if (!start) return null
  let dir
  try { dir = resolvePath(start) } catch (e) { return null }
  for (let depth = 0; depth < 8; depth++) {
    try {
      if (existsSync(join(dir, 'project.godot'))) {
        return { root: dir, resolved_by: 'project.godot', found_marker: true, searched_from: resolvePath(start) }
      }
    } catch (e) {}
    const parent = join(dir, '..')
    const abs = resolvePath(parent)
    if (abs === dir) break
    dir = abs
  }
  // No marker found: fall back to the directory itself when it is readable, and
  // say so through `found_marker: false`.
  try {
    return statSync(resolvePath(start)).isDirectory()
      ? { root: resolvePath(start), resolved_by: 'start', found_marker: false, searched_from: resolvePath(start) }
      : null
  } catch (e) {
    return null
  }
}

/** Enumerate candidate source files under `root` (bounded). */
export function listProjectSources(root, options = {}) {
  const extensions = options.extensions || ['.gd']
  const maxFiles = options.maxFiles || 4000
  const out = []
  const walk = (dir, rel) => {
    if (out.length >= maxFiles) return
    let names
    try { names = readdirSync(dir) } catch (e) { return }
    names.sort()
    for (const name of names) {
      if (out.length >= maxFiles) return
      if (SKIP_DIRS.has(name)) continue
      const abs = join(dir, name)
      let st
      try { st = statSync(abs) } catch (e) { continue }
      if (st.isDirectory()) { walk(abs, rel ? rel + '/' + name : name); continue }
      if (!st.isFile()) continue
      const dot = name.lastIndexOf('.')
      const ext = dot === -1 ? '' : name.slice(dot).toLowerCase()
      if (BINARY_EXT.has(ext)) continue
      if (!extensions.includes(ext)) continue
      if (st.size > MAX_FILE_BYTES) continue
      out.push({ abs, rel: rel ? rel + '/' + name : name, size: st.size })
    }
  }
  walk(root, '')
  return out
}

/** Iterate the text lines of a file without holding the whole file in memory twice. */
export function readLines(abs) {
  try {
    return readFileSync(abs, 'utf8').split(/\r?\n/)
  } catch (e) {
    return null
  }
}

// ── project script index (for scene property resolution) ────────────────────

const SCRIPT_EXTENSIONS = ['.gd', '.cs']
const CLASS_NAME_RE = /^\s*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/
const EXTENDS_RE = /^\s*extends\s+([A-Za-z_@][A-Za-z0-9_@]*)/
const GD_VAR_RE = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+)?var\s+([A-Za-z_][A-Za-z0-9_]*)/
const CS_EXPORT_RE = /^\s*\[Export[^\]]*\]\s*(?:public|private|protected|internal)?\s*(?:[\w<>\[\]?.]+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:[;={]|$)/

/** Declarations of one script file: its class_name, base, vars and methods. */
export function parseScriptDeclarations(lines) {
  const out = { className: '', extendsName: '', vars: new Set(), methods: new Set() }
  for (const line of lines) {
    const code = line.replace(/(^|\s)#.*$/, '$1')
    if (!out.className) {
      const cn = CLASS_NAME_RE.exec(code)
      if (cn) out.className = cn[1]
    }
    if (!out.extendsName) {
      const ex = EXTENDS_RE.exec(code)
      if (ex) out.extendsName = ex[1]
    }
    const v = GD_VAR_RE.exec(code)
    if (v) out.vars.add(v[1])
    const f = /^\s*func\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(code)
    if (f) out.methods.add(f[1])
    if (/\[Export/.test(line)) {
      const ce = CS_EXPORT_RE.exec(line)
      if (ce) out.vars.add(ce[1])
    }
    const cf = /\b(?:public|private|protected|internal)\s+(?:async\s+)?[\w<>\[\]?.]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(code)
    if (cf) out.methods.add(cf[1])
  }
  return out
}

/**
 * Index a project's scripts once, so scene checking can answer two questions:
 * which property names a node's script exposes (including inherited ones), and
 * what class an instanced scene's root node is.
 *
 * Results are keyed by `res://` paths, which is the scene format's own
 * addressing.
 */
export function buildProjectScriptIndex(root) {
  // Scenes are listed so `sceneRootType` can read an instanced scene's root node;
  // only script files contribute declarations.
  const files = listProjectSources(root, { extensions: [...SCRIPT_EXTENSIONS, '.tscn', '.tres'], maxFiles: 4000 })
  const byResPath = new Map()
  const byClassName = new Map()
  for (const file of files) {
    const lower = file.rel.toLowerCase()
    if (!SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext))) continue
    const lines = readLines(file.abs)
    if (!lines) continue
    const decls = parseScriptDeclarations(lines)
    const resPath = 'res://' + file.rel.split('\\').join('/')
    byResPath.set(resPath, decls)
    if (decls.className) byClassName.set(decls.className, resPath)
  }

  const walk = (resPath, pick, cache) => {
    if (cache.has(resPath)) return cache.get(resPath)
    const out = pick === 'vars' ? new Set() : new Set()
    const seen = new Set()
    let current = resPath
    for (let depth = 0; depth < 16 && current; depth++) {
      if (seen.has(current)) break
      seen.add(current)
      const decls = byResPath.get(current)
      if (!decls) break
      for (const name of decls[pick]) out.add(name)
      const base = decls.extendsName
      current = base && byClassName.has(base) ? byClassName.get(base) : ''
    }
    cache.set(resPath, out)
    return out
  }
  const varsCache = new Map()
  const methodsCache = new Map()

  const rootTypeCache = new Map()
  const fileByResPath = new Map(files.map((f) => ['res://' + f.rel.split('\\').join('/'), f]))

  /**
   * Root node of a scene: its class AND the script attached to it.
   *
   * Both are needed for `instance=ExtResource(...)` nodes: the class gives the
   * engine members, the script gives the exported properties that the instanced
   * scene's own .tscn sets - without the second one, every exported variable on
   * an instanced node would look like an undocumented property.
   */
  const rootInfo = (resPath) => {
    if (rootTypeCache.has(resPath)) return rootTypeCache.get(resPath)
    rootTypeCache.set(resPath, null) // cycle guard for mutually instanced scenes
    const file = fileByResPath.get(resPath)
    let info = null
    if (file) {
      const lines = readLines(file.abs)
      if (lines) {
        const extById = new Map()
        for (const line of lines) {
          const m = /^\[ext_resource\s+[^\]]*path="([^"]+)"\s+id="([^"]+)"/.exec(line.trim())
          if (m) extById.set(m[2], m[1])
        }
        let inRoot = false
        for (const line of lines) {
          const t = line.trim()
          const node = /^\[node\s+([^\]]*)\]$/.exec(t)
          if (node) {
            const type = /type="([^"]+)"/.exec(node[1])
            if (!type) continue
            info = { type: type[1], script: '' }
            inRoot = true
            continue
          }
          if (!inRoot) continue
          const script = /^script\s*=\s*ExtResource\("([^"]+)"\)$/.exec(t)
          if (script) {
            const path = extById.get(script[1])
            if (path) info = { type: info.type, script: path }
            break
          }
          if (t.startsWith('[')) break
        }
      }
    }
    rootTypeCache.set(resPath, info)
    return info
  }

  return {
    files,
    byResPath,
    byClassName,
    /** Property names the script exposes to a scene, inherited ones included. */
    exportsFor: (resPath) => walk(resPath, 'vars', varsCache),
    /** Methods the script defines, inherited ones included. */
    methodsFor: (resPath) => walk(resPath, 'methods', methodsCache),
    sceneRootInfo: rootInfo,
    /** Convenience: just the root class name. */
    sceneRootType: (resPath) => {
      const info = rootInfo(resPath)
      return info ? info.type : null
    },
  }
}

/**
 * Literal/regex search over a project tree.
 * @returns {{root, files_scanned, matches: Array, truncated: boolean, engine: string}}
 */
export function findInProject(root, pattern, options = {}) {
  const {
    isRegex = false,
    caseSensitive = false,
    extensions = ['.gd', '.cs', '.tscn', '.tres', '.gdshader'],
    maxMatches = 40,
    maxFiles = 4000,
    contextLines = 0,
  } = options
  const files = listProjectSources(root, { extensions, maxFiles })
  let re = null
  if (isRegex) {
    try {
      re = new RegExp(pattern, caseSensitive ? 'g' : 'gi')
    } catch (e) {
      return { error: 'invalid regular expression: ' + String((e && e.message) || e) }
    }
  }
  const needle = caseSensitive ? pattern : pattern.toLowerCase()
  const matches = []
  let scanned = 0
  let truncated = false
  for (const file of files) {
    if (matches.length >= maxMatches) { truncated = true; break }
    const lines = readLines(file.abs)
    if (!lines) continue
    scanned++
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      let column = -1
      if (re) {
        re.lastIndex = 0
        const m = re.exec(line)
        if (m) column = m.index
      } else {
        const at = (caseSensitive ? line : line.toLowerCase()).indexOf(needle)
        if (at !== -1) column = at
      }
      if (column === -1) continue
      const entry = {
        file: file.rel,
        line: i + 1,
        column: column + 1,
        text: line.trim().length > 300 ? line.trim().slice(0, 297) + '...' : line.trim(),
      }
      if (contextLines > 0) {
        const before = []
        const after = []
        for (let k = Math.max(0, i - contextLines); k < i; k++) before.push(lines[k])
        for (let k = i + 1; k <= Math.min(lines.length - 1, i + contextLines); k++) after.push(lines[k])
        entry.context_before = before
        entry.context_after = after
      }
      matches.push(entry)
      if (matches.length >= maxMatches) { truncated = true; break }
    }
  }
  return {
    project_root: root,
    pattern,
    is_regex: isRegex,
    files_matched_so_far: scanned,
    files_candidates: files.length,
    match_count: matches.length,
    truncated,
    matches,
    engine: 'js-walk',
  }
}

/**
 * Static analysis of one source file for `godot_docs_api_check` project mode.
 *
 * A variable is only used as an owner when its type is PROVABLE, which in
 * GDScript means one of:
 *   - a type hint: `if value is Vector3: ... value.z`
 *   - an explicit cast: `var body := node as CharacterBody2D` / `var body: T = x as T`
 *   - a constructor: `var t := Timer.new()`
 *   - a call whose documented return type is an engine class:
 *     `var e: Environment = world.get_environment()`
 *
 * A plain static annotation (`func f(x: Node)`) is NOT proof: callers pass
 * subtypes, so `x` can legitimately have members Node does not document. Those
 * are only checked when `trust_annotations` is on.
 *
 * Also never reported: GDScript language built-ins (`.new()`, `.get()`, ...),
 * anything inside a string literal (`"res://x/Node2D.tscn"`), and anything
 * reached through `self.`/`super.`/`this.` (own script members).
 */
const LANGUAGE_BUILTIN_MEMBERS = new Set(['new', 'get', 'set', 'to_string', 'duplicate', 'free'])

/**
 * Container types have no fixed member set: `var restored := Helper.from_dict(x)`
 * yields a Dictionary whose keys are project fields, and reporting every one of
 * them as "missing" is pure noise. Members on these are only reported when the
 * analyzer cannot tell they are keys, which is never, so they are skipped.
 */
const CONTAINER_TYPES = new Set(['Dictionary', 'Array', 'PackedStringArray', 'Variant'])

/** Remove string literals so quoted text cannot look like code. */
function stripStringLiterals(line) {
  return String(line)
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
}

/** Annotations that say nothing about which engine class the value is. */
const OPAQUE_TYPES = new Set([
  'Variant', 'bool', 'int', 'float', 'String', 'StringName', 'NodePath',
  'Callable', 'Signal', 'Array', 'Dictionary', 'void', 'null', 'var',
])

/** Captures the name, optional annotation, the `:=`/`=` form, and the RHS. */
const DECL_RE = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*var\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Za-z_][A-Za-z0-9_]*))?\s*(:=|=)\s*(.+)$/
/**
 * `as ClassName` is only trusted at the END of the right-hand side (allowing
 * trailing parentheses). `(node as MultiMeshInstance3D).multimesh` yields a
 * MultiMesh, not a MultiMeshInstance3D, and treating it as the latter is exactly
 * how a checker starts reporting `instance_count` as missing.
 */
const CAST_RE = /\bas\s+([A-Za-z_][A-Za-z0-9_]*)\s*\)?\s*$/
const CONSTRUCTOR_RE = /^\(?\s*([A-Z][A-Za-z0-9_]*)\.new\s*\(/
const CALL_RE = /\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/

export function analyseFileForApiUse(lines, classIndex, options = {}) {
  const trustAnnotations = options.trustAnnotations === true
  const references = []
  /**
   * variable -> { owner, indent, fromHint }
   *
   * Block scoping matters: `if node is AudioStreamPlayer3D:` proves nothing for
   * a `node` used later at a shallower indentation, and a variable name can even
   * be reused in a different function. Every binding therefore records the
   * indentation of the line that created it and is dropped as soon as the code
   * leaves that block (or a new `func` starts).
   */
  const varTypes = new Map()
  const classNameRe = /^[A-Z][A-Za-z0-9_]*$/
  /** class -> member -> documented return type (optional, supplied by the caller) */
  const returnTypes = options.returnTypes || null

  const resolveClass = (name) => {
    if (!name) return null
    if (classIndex.has(name)) return name
    const lower = name.toLowerCase()
    if (classIndex.has(lower)) return classIndex.get(lower)
    return null
  }

  const indentOf = (line) => {
    const m = /^([ \t]*)/.exec(line)
    return m ? m[1].replace(/\t/g, '    ').length : 0
  }
  const declare = (name, owner, indent, fromHint) => {
    // Inside something already open (a cast, a constructor) can only narrow, so
    // the binding is valid exactly at this indentation.
    varTypes.set(name, { owner, indent, fromHint })
  }
  const forget = (name) => varTypes.delete(name)

  const memberRe = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    const indent = indentOf(line)
    // A new function invalidates every local binding from the previous one.
    if (/^\s*(?:static\s+)?func\s/.test(line) || /^\s*(?:public|private|protected|internal)\s/.test(line)) {
      varTypes.clear()
    } else {
      for (const [name, binding] of varTypes) {
        if (binding.indent > indent) forget(name)
      }
    }
    // Drop line comments and string literals so `# Input.foo` and
    // `"res://x/Node2D.tscn"` are not reported as API usage. Comments go first
    // so an apostrophe inside one cannot open a "string".
    const code = stripStringLiterals(line.replace(/(^|\s)#.*$/, '$1'))

    const decl = DECL_RE.exec(code)
    if (decl) {
      const name = decl[1]
      const annotation = decl[2]
      const inferredDecl = decl[3] === ':='
      const rhs = decl[4] || ''
      let owner = null
      const cast = CAST_RE.exec(rhs)
      if (cast) owner = resolveClass(cast[1])
      if (!owner) {
        const ctor = CONSTRUCTOR_RE.exec(rhs)
        if (ctor) owner = resolveClass(ctor[1])
      }
      if (!owner && returnTypes) {
        for (const m of rhs.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
          const ret = returnTypes.get(m[1])
          if (!ret) continue
          if (annotation && resolveClass(annotation) && resolveClass(annotation) !== ret) continue
          if (resolveClass(ret)) { owner = ret; break }
        }
      }
      if (owner) declare(name, owner, indent, false)
      else if (!inferredDecl && trustAnnotations && annotation && !OPAQUE_TYPES.has(annotation)) {
        const typed = resolveClass(annotation)
        if (typed) declare(name, typed, indent, false)
        else forget(name)
      } else if (!inferredDecl && annotation && !OPAQUE_TYPES.has(annotation) && resolveClass(annotation)) {
        // An explicit annotation with an untraceable right-hand side: the
        // declared type is a bound the author wrote deliberately, so members of
        // that exact type are still worth checking (e.g. a signal payload).
        declare(name, resolveClass(annotation), indent, false)
      } else {
        // `:=` with an untraceable source (`var restored := Helper.from_dict(x)`)
        // is a project-defined type; keeping the previous binding here is how a
        // checker starts flagging project fields as missing engine members.
        // `:=` can also shadow: an earlier cast for the same name is dropped.
        if (inferredDecl) forget(name)
      }
    }

    // Type hints: `if value is Vector3:` / `and not body is Node3D:`
    for (const m of code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s+is\s+(?:not\s+)?([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const name = m[1]
      const owner = resolveClass(m[2])
      if (owner) {
        // A single-line `if x is T: use(x)` proves the type for that line only.
        const singleLine = /:\s*\S/.test(code.slice(code.indexOf('is')))
        declare(name, owner, singleLine ? indent : indent + 1, true)
      } else {
        forget(name)
      }
    }

    memberRe.lastIndex = 0
    let m
    while ((m = memberRe.exec(code)) !== null) {
      const owner = m[1]
      const member = m[2]
      if (owner === 'self' || owner === 'super' || owner === 'this') continue
      if (LANGUAGE_BUILTIN_MEMBERS.has(member)) continue
      const binding = varTypes.get(owner)
      if (binding && binding.indent <= indent) {
        if (CONTAINER_TYPES.has(binding.owner)) continue
        references.push({ owner: binding.owner, member, line: lineNo, via: owner + ' (typed)' })
        continue
      }
      if (classNameRe.test(owner)) {
        const resolved = resolveClass(owner)
        if (resolved) references.push({ owner: resolved, member, line: lineNo, via: resolved })
      }
    }
  }
  return references
}
