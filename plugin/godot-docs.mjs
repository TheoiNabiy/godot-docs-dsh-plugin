/**
 * godot-docs — offline Godot 4.x documentation for DSH
 * ===================================================
 * Standard DSH plugin shape: named `name` / `inject` / `apply` exports, tools
 * built with the official `@deepseek-ai/dsh-tools` `defineTool` and registered
 * through `ctx.tools.register`. There is deliberately NO `Config`: this plugin
 * has nothing to configure.
 *
 * What it does
 * ------------
 * SHIPS the official Godot documentation sources inside the package (the
 * `docs/` folder next to `plugin/`, i.e. `classes/class_*.rst.txt` plus the
 * tutorials) and turns them into agent tools: ranked search, class reference
 * lookup, exact member lookup, code-example extraction, and whole-page/section
 * reading. It also installs a system-prompt section that tells the agent to
 * answer Godot API questions from these tools rather than from memory.
 *
 * The documentation is part of the artifact, not of the machine: the plugin
 * NEVER reads a docs directory from the user's filesystem, never probes the
 * workspace, and has no docsPath setting. Installing the bundle is the whole
 * setup, and two machines with the same plugin version answer from byte-for-byte
 * identical documentation.
 *
 * Composition row (this bundle's cordis.patch.yml):
 *   - id: tool-godot-docs
 *     name: godot-docs
 *
 * Degradation: a missing/incomplete `docs/` folder never throws from `apply`;
 * every docs tool returns the same explicit built-in-integrity error and the
 * pure-file tools (project search / scene validation) keep working.
 *
 * Host services: only the services named in `inject` (plus ones wired through
 * `ctx.inject`) are readable as `ctx.<name>`. Services this plugin treats as
 * OPTIONAL — `sandboxPolicy`, `timer` — are read through `ctx.get(name)`; DSH
 * >= 0.2.1 makes a plain property read of an undeclared service throw.
 */

import { defineTool as defineToolOfficial } from '@deepseek-ai/dsh-tools'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

import {
  INDEX_VERSION,
  buildRootIndex,
  cleanLines,
  extractCodeBlocks,
  findAncestors,
  findHeading,
  findMember,
  findMemberOwners,
  findSubclasses,
  isDocsRoot,
  listPages,
  rootKey,
} from './docs-index.mjs'
import { searchRoot, tokenize } from './docs-search.mjs'
import { CONVENTION_TOPICS, conventionByPath, conventionTopics, findConvention, searchConventions } from './doc-conventions.mjs'
import { analyseFileForApiUse, buildProjectScriptIndex, findInProject, findProjectRoot, listProjectSources, readLines } from './project-source.mjs'
import { SCENE_EXTENSIONS, parseScene, validateScene } from './scene-source.mjs'

export const name = 'godot-docs'

export const inject = ['tools', 'systemPrompt']

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch (e) {
    return '0.0.0'
  }
})()

/**
 * Cache fingerprint: the index record version plus the plugin version, so an
 * upgraded plugin never reuses a cache written by an older build even when the
 * documentation tree on disk is unchanged (mtime checks cannot see code).
 */
const CACHE_FINGERPRINT = `${INDEX_VERSION}+${PKG_VERSION}`

/**
 * The documentation tree that SHIPS WITH THIS PACKAGE: `docs/` next to
 * `plugin/`. It is resolved from this module's own URL, so it is correct however
 * the package was installed (npm registry, git URL, a linked checkout) and can
 * never point at a user directory.
 */
const BUNDLED_DOCS_ROOT = (() => {
  try {
    return fileURLToPath(new URL('../docs', import.meta.url))
  } catch (e) {
    return join(dirname(fileURLToPath(import.meta.url)), '..', 'docs')
  }
})()

/**
 * The prebuilt index that ships next to the docs (`npm run build:index`). It is
 * a pure optimisation: when absent or stale the pages are scanned instead.
 */
const BUNDLED_INDEX_FILE = (() => {
  try {
    return fileURLToPath(new URL('../data/docs-index.json.gz', import.meta.url))
  } catch (e) {
    return join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'docs-index.json.gz')
  }
})()

/**
 * Cache key for the built-in tree. It deliberately does NOT depend on the
 * install path: one package version ships byte-identical docs, so every
 * installation on this machine can share a single index cache instead of
 * re-scanning 32 MiB of RST per install.
 */
const BUNDLED_INDEX_KEY = rootKey('godot-docs-bundled@' + PKG_VERSION)

const MAX_RESULTS = 12
const DEFAULT_EXCERPT_CHARS = 1200

/**
 * DSH calls `apply(ctx, config)`. This plugin declares no `Config`, so any
 * config left in a profile patch (`config: { docsPath: ... }` from <= 0.3.x) is
 * ignored on purpose: the documentation is shipped, not configured.
 */
export function apply(ctx) {
  const tools = ctx.tools
  if (tools === undefined) return

  const log = (level, message) => {
    try {
      if (ctx.logger && typeof ctx.logger[level] === 'function') ctx.logger[level]('[godot-docs] ' + message)
    } catch (e) {}
  }

  /**
   * Read an optional Host service without declaring a hard dependency.
   *
   * Cordis only exposes a service on `ctx` for plugins that declared it in
   * `inject` (or `ctx.inject`); reading an undeclared one now throws
   * `cannot get property "<name>" without inject`. `ctx.get(name)` is the
   * documented optional-access form and yields `undefined` when the composition
   * does not provide the service, which is what the defensive callers here want
   * (the plugin also runs on older DSH builds that have neither service).
   */
  function optionalService(key) {
    try {
      if (typeof ctx.get === 'function') return ctx.get(key)
      return ctx[key]
    } catch (e) {
      return undefined
    }
  }

  // ── index management ─────────────────────────────────────────────────────
  // roots: [{ key, root, index, error, source }]
  let roots = []
  /** Why the bundled tree could not be served (surfaced by godot_docs_status). */
  let rootsDiagnosis = null
  // The index cache is a pure optimisation: the host process may be confined
  // and unable to write any of these (the file sandbox blocks writes outside
  // the session workspace), in which case the in-memory index is rebuilt per
  // process and everything still works.
  const cacheCandidates = [
    join(homedir(), '.dsh', 'godot-docs-cache'),
    join(homedir(), '.cache', 'godot-docs'),
  ]
  try {
    const tmp = (process.env.DSH_CACHE_DIR || process.env.TEMP || process.env.TMP || '').trim()
    if (tmp.length > 0) cacheCandidates.push(join(tmp, 'godot-docs-cache'))
  } catch (e) {}
  let cacheDirResolved = null

  function ensureCacheDir() {
    if (cacheDirResolved) return cacheDirResolved
    for (const dir of cacheCandidates) {
      try {
        mkdirSync(dir, { recursive: true })
        cacheDirResolved = dir
        return dir
      } catch (e) {}
    }
    cacheDirResolved = ''
    return ''
  }

  function cacheFileFor(key) {
    const dir = ensureCacheDir()
    return dir ? join(dir, 'index-' + key + '.json') : ''
  }

  function loadCachedIndex() {
    const file = cacheFileFor(BUNDLED_INDEX_KEY)
    if (!file || !existsSync(file)) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || parsed.version !== INDEX_VERSION) return null
      if (parsed.fingerprint !== CACHE_FINGERPRINT) return null
      if (!parsed.docs || typeof parsed.docs !== 'object') return null
      return parsed
    } catch (e) {
      return null
    }
  }

  /**
   * The index that ships in `data/docs-index.json.gz`, generated from `docs/` by
   * `npm run build:index`. Loading it is what makes the first tool call after an
   * install instant instead of an 18-second scan, and it needs no writable cache
   * directory at all.
   */
  function loadBundledIndex() {
    if (!existsSync(BUNDLED_INDEX_FILE)) return null
    try {
      const parsed = JSON.parse(gunzipSync(readFileSync(BUNDLED_INDEX_FILE)).toString('utf8'))
      if (!parsed || parsed.version !== INDEX_VERSION) return null
      if (parsed.fingerprint !== CACHE_FINGERPRINT) return null
      if (!parsed.docs || typeof parsed.docs !== 'object') return null
      return parsed
    } catch (e) {
      log('warn', 'the bundled docs index is unreadable and will be rebuilt: ' + String((e && e.message) || e))
      return null
    }
  }

  /**
   * Cheap identity of the docs tree on disk: page count plus total bytes. It
   * costs one stat per page (~1600) and is what lets a prebuilt index be trusted
   * without re-reading 32 MiB of RST: if the shipped pages and the index
   * disagree, the index is stale and the tree is scanned instead.
   */
  function docsManifest(root) {
    try {
      const pages = listPages(root)
      let totalBytes = 0
      for (const page of pages) totalBytes += page.size
      return { pageCount: pages.length, totalBytes }
    } catch (e) {
      return null
    }
  }

  function indexMatchesTree(index, manifest) {
    if (!index || !manifest) return false
    return index.pageCount === manifest.pageCount && index.totalBytes === manifest.totalBytes
  }

  /**
   * Drop index files written by an older plugin version. The key includes the
   * plugin version, so an upgrade would otherwise leave a 30 MiB orphan behind
   * on every release. Only files matching this plugin's own `index-*.json`
   * pattern in its own cache directory are touched.
   */
  function pruneStaleCaches() {
    const dir = ensureCacheDir()
    if (!dir) return
    try {
      for (const info of readdirSync(dir, { withFileTypes: true })) {
        if (!info.isFile()) continue
        if (!/^index-[0-9a-f]+\.json$/.test(info.name)) continue
        if (info.name === 'index-' + BUNDLED_INDEX_KEY + '.json') continue
        try { unlinkSync(join(dir, info.name)) } catch (e) {}
      }
    } catch (e) {}
  }

  function saveCachedIndex(index) {
    const file = cacheFileFor(index.key)
    if (!file) return
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      writeFileSync(tmp, JSON.stringify(index), 'utf8')
      renameSync(tmp, file)
      pruneStaleCaches()
    } catch (e) {
      log('warn', 'could not persist the docs index cache: ' + String((e && e.message) || e))
    }
  }

  /**
   * Index sources, best first:
   *   1. the prebuilt index shipped in the package (no I/O beyond one .gz read),
   *   2. a cache written by a previous process (upgrade-safe, version-keyed),
   *   3. a fresh scan of the bundled pages (slow, but always correct).
   * All three are validated against the tree's page count and byte total, so a
   * stale artifact degrades to a rebuild instead of serving wrong answers.
   */
  function buildIndex(root, source) {
    const manifest = docsManifest(root)

    const bundled = loadBundledIndex()
    if (indexMatchesTree(bundled, manifest)) {
      // The shipped artifact is the normal path, so a cold scan (the only other
      // place that prunes) may never happen. Drop caches left by older plugin
      // versions here, otherwise every upgrade keeps a 30 MiB orphan on disk.
      pruneStaleCaches()
      return Object.assign({}, bundled, {
        key: BUNDLED_INDEX_KEY, root, source, cached: true, origin: 'bundled-index',
      })
    }

    const cached = loadCachedIndex()
    if (indexMatchesTree(cached, manifest)) {
      return Object.assign({}, cached, {
        key: BUNDLED_INDEX_KEY, root, source, cached: true, origin: 'disk-cache',
      })
    }

    const built = buildRootIndex(root, (msg) => log('info', msg))
    built.key = BUNDLED_INDEX_KEY
    built.source = source
    built.cached = false
    built.origin = 'fresh-scan'
    built.fingerprint = CACHE_FINGERPRINT
    saveCachedIndex(built)
    return built
  }

  /**
   * Resolve the ONE documentation tree this plugin serves: the copy that ships
   * inside the package.
   *
   * There is no probing and no override. Earlier versions resolved a tree from
   * a `docsPath` setting, a per-call argument, the session workspace or a list
   * of conventional install directories; all of that is gone by design, so the
   * answer to "which docs do these tools describe?" is always "the ones this
   * package version shipped".
   */
  function resolveRoots() {
    const root = BUNDLED_DOCS_ROOT
    if (!isDocsRoot(root)) {
      const reason = existsSync(root)
        ? 'the bundled docs folder exists but is not a Godot documentation tree (classes/class_node.rst.txt is missing)'
        : 'the bundled docs folder is missing'
      return { found: [], diagnosis: reason + ' at ' + root }
    }
    return { found: [{ root, source: 'bundled' }], diagnosis: null }
  }

  /** The session cwd this plugin could see, for diagnostics. */
  function sessionCwd(exec) {
    const direct = readHead(exec, ['agent', 'session', 'header', 'cwd'])
    if (typeof direct === 'string' && direct.trim().length > 0) return direct
    // The shape of `exec` is not guaranteed: DSH versions differ in where the
    // tool call's session hangs off the execution context. The session cwd is
    // the one field that decides "which project" for every workspace-relative
    // answer, so it is worth a bounded search instead of one guessed path.
    return findSessionWorkspace(exec, ['agent', 'session'], 5)
  }

  function readHead(base, keys) {
    let cur = base
    for (const key of keys) {
      if (cur === undefined || cur === null) return undefined
      try { cur = cur[key] } catch (e) { return undefined }
    }
    return cur
  }

  const WORKSPACE_FIELD_NAMES = ['cwd', 'workspaceRoot', 'workspace']

  /**
   * Bounded, cycle-safe search for the session's workspace path inside a known
   * subtree of `exec`. A `cwd`/`workspaceRoot` string wins; the first result in
   * breadth-first order is the shallowest one, i.e. the session's own field
   * rather than some nested copy. Nothing is invented when it is absent.
   */
  function findSessionWorkspace(root, path, maxDepth) {
    let level = []
    const first = readHead(root, path)
    if (first !== undefined && first !== null) level.push(first)
    const seen = new WeakSet()
    let hits = 0
    for (let depth = 0; depth <= maxDepth && level.length > 0; depth++) {
      const next = []
      for (const value of level) {
        if (value === null || typeof value !== 'object' || seen.has(value)) continue
        seen.add(value)
        // Skip service objects and other plugin-owned trees: they can carry a
        // `cwd` of their own that has nothing to do with this session.
        if (value.ctx !== undefined || value.fiber !== undefined || value.root !== undefined) continue
        for (const key of WORKSPACE_FIELD_NAMES) {
          if (!Object.prototype.hasOwnProperty.call(value, key)) continue
          let candidate
          try { candidate = value[key] } catch (e) { continue }
          if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate
        }
        if (++hits > 400) return null
        for (const key of Object.keys(value)) next.push(value[key])
      }
      level = next
    }
    return null
  }

  /** Is `path` the DSH home or one of its own profile/cache/runtime areas? */
  function isDshInternalPath(path) {
    const abs = normalizePath(path)
    if (!abs) return false
    const home = normalizePath(process.env.DSH_HOME || join(homedir(), '.dsh'))
    return home !== '' && (abs === home || abs.startsWith(home + '/'))
  }

  function sessionWorkspaceFromEnvironment() {
    const names = ['DSH_WORKSPACE', 'DSH_SESSION_CWD', 'DSH_PROJECT_DIR', 'INIT_CWD', 'PWD', 'OLDPWD']
    for (const name of names) {
      let value = ''
      try { value = String(process.env[name] || '').trim() } catch (e) { continue }
      if (value.length > 0 && !isDshInternalPath(value)) return value
    }
    return ''
  }

  /**
   * The `workspace-write` boundary DSH itself computes for this call
   * (`sandboxPolicy`, an optional service — see optionalService), so the plugin
   * agrees with the sandbox and the system prompt instead of guessing from the
   * process cwd. Read defensively: the service is absent in some compositions,
   * `resolve` is session-optional, and its fallback root may itself be the
   * profile directory — which is filtered.
   */
  function policyWorkspaceRoot(exec) {
    const policy = optionalService('sandboxPolicy')
    if (!policy) return ''
    let direct
    try { direct = policy.workspaceRoot } catch (e) { direct = undefined }
    if (typeof direct === 'string' && direct.trim().length > 0 && !isDshInternalPath(direct)) return direct
    const session = readHead(exec, ['agent', 'session'])
    const request = session === undefined || session === null ? {} : { session }
    let resolved
    try {
      if (typeof policy.resolve === 'function') resolved = policy.resolve(request)
    } catch (e) { return '' }
    const root = readHead(resolved, ['workspaceRoot'])
    if (typeof root === 'string' && root.trim().length > 0 && !isDshInternalPath(root)) return root
    return ''
  }

  function normalizePath(path) {
    if (typeof path !== 'string' || path.trim().length === 0) return ''
    try {
      return resolvePath(path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    } catch (e) {
      return ''
    }
  }

  /** Resolve the Godot project root for a tool call, preferring the session cwd. */
  function projectRootFor(exec, pathArg) {
    const start = resolveCallPath(exec, pathArg) || workspaceBase(exec)
    if (!start) return null
    const found = findProjectRoot(start)
    if (!found) return null
    // Only a marker match may be called "the project". A fallback is reported
    // with `found_marker: false` so a caller can tell the difference between
    // "searched your project" and "searched some directory".
    return Object.assign({ start }, found)
  }

  /**
   * The directory a tool call names, made absolute. A relative entry is
   * resolved against the session workspace, so it means what the tool
   * description says it means rather than following the host process's own
   * directory. An argument that already resolves (absolute, or already correct
   * for this process) is passed through untouched.
   */
  function resolveCallPath(exec, pathArg) {
    const raw = typeof pathArg === 'string' ? pathArg.trim() : ''
    if (raw.length === 0) return null
    if (existsSync(raw)) return raw
    const base = workspaceBase(exec)
    if (!base) return raw
    const candidate = join(base, raw)
    return existsSync(candidate) ? candidate : raw
  }

  /**
   * The base directory a tool call is relative to: the session workspace, never
   * the host process cwd.
   */
  function workspaceBase(exec) {
    const cwd = sessionCwd(exec)
    if (typeof cwd === 'string' && cwd.trim().length > 0) return cwd
    const root = policyWorkspaceRoot(exec)
    if (root !== '') return root
    const env = sessionWorkspaceFromEnvironment()
    if (env !== '') return env
    return null
  }

  /**
   * Build (or reuse) the index for the bundled tree. The docs ship with the
   * package, so this runs at most once per process and every later call reuses
   * it; `force` exists only for godot_docs_status(refresh=true).
   */
  function ensureRoots(force) {
    if (!force && roots.length > 0) return roots
    const { found, diagnosis } = resolveRoots()
    rootsDiagnosis = diagnosis
    const list = []
    for (const candidate of found) {
      try {
        const index = buildIndex(candidate.root, candidate.source)
        list.push({ root: candidate.root, key: index.key, index, source: candidate.source, error: null })
      } catch (e) {
        list.push({
          root: candidate.root,
          key: BUNDLED_INDEX_KEY,
          index: null,
          source: candidate.source,
          error: String((e && e.message) || e),
        })
      }
    }
    roots = list
    return roots
  }

  /**
   * The single failure every docs tool returns when the package's own `docs/`
   * folder is missing or unreadable. There is no path to configure and no
   * fallback tree, so the remedy is a reinstall, not a setting.
   */
  function noDocsError() {
    return {
      error: 'The built-in Godot documentation index is unavailable.',
      bundled_docs_root: BUNDLED_DOCS_ROOT,
      diagnosis: rootsDiagnosis || 'the bundled docs folder could not be indexed',
      hint: 'This plugin ships its own copy of the official Godot documentation and never reads a local path, so there is nothing to configure. Reinstall the godot-docs plugin (its docs/ folder is part of the package), then call godot_docs_status(refresh=true).',
    }
  }

  function withRoots() {
    const list = ensureRoots().filter((r) => r.index)
    if (list.length === 0) return null
    return list
  }

  /** Search the bundled tree and rank the hits. */
  function searchAll(query, opts) {
    const list = withRoots()
    if (!list) return null
    const perRoot = []
    for (const r of list) {
      try {
        perRoot.push({ root: r.root, version: r.index.docsVersion, result: searchRoot(r.index, query, opts) })
        if (process.env.GODOT_DOCS_DEBUG_SEARCH) {
          console.error(`[debug] search root=${r.root} cached=${!!r.index.cached} tokens=${r.index.tokens ? Object.keys(r.index.tokens).length : 'none'} hits=${perRoot[perRoot.length - 1].result.hits.length} opts=${JSON.stringify(opts)}`)
        }
      } catch (e) {
        perRoot.push({ root: r.root, error: String((e && e.message) || e) })
      }
    }
    const merged = []
    const conventionIndex = conventionByPath()
    for (const pr of perRoot) {
      for (const hit of (pr.result ? pr.result.hits : [])) {
        const entry = Object.assign({ docs_root: pr.root }, hit)
        // Flag hits that define an official convention, so the agent can tell a
        // style/architecture page from an API page at a glance.
        const conv = conventionIndex.get(hit.rel)
        if (conv) {
          entry.convention_topic = conv[0].topic
          entry.convention_of = conv.map((c) => c.topic)
        }
        merged.push(entry)
      }
    }
    merged.sort((a, b) => b.score - a.score)
    const top = merged.slice(0, opts.limit || MAX_RESULTS)
    const out = {
      query,
      docs_roots: list.map((r) => ({ root: r.root, version: r.index.docsVersion, pages: r.index.pageCount, source: r.source })),
      tokens: tokenize(query),
      result_count: merged.length,
      results: top,
    }
    if (top.some((h) => h.convention_topic)) {
      out.convention_topics = conventionTopics()
      out.convention_hint = 'A result flagged with convention_topic defines an official project convention. Read it before writing code, or call godot_docs_conventions(topic=...) for the full catalogue.'
    }
    return out
  }

  /**
   * Resolve a caller-supplied class name against one root.
   *
   * NOTE: `index.classes` maps `ClassName -> relative page path`, while
   * `index.anchors` is keyed by `ClassName`. So the class name is always
   * recovered from the path value (or from a case-insensitive match on the
   * map's keys) and never assumed to be the caller's spelling.
   */
  function resolveClass(entry, wanted) {
    const classes = entry.index.classes
    const direct = classes[wanted]
    if (typeof direct === 'string') return { name: wanted, rel: direct }
    const lower = String(wanted).toLowerCase()
    for (const name of Object.keys(classes)) {
      if (name.toLowerCase() === lower) return { name, rel: classes[name] }
    }
    return null
  }

  /** All class names in a root, for "did you mean" suggestions. */
  function classNames(entry) {
    return Object.keys(entry.index.classes)
  }

  /**
   * Case-insensitive class-name lookup shared by the project analyser: the
   * source says `characterbody2d` or `CharacterBody2D`, the index says
   * `CharacterBody2D`.
   */
  function buildClassIndex(list) {
    const map = new Map()
    for (const r of list) {
      for (const name of Object.keys(r.index.classes)) {
        if (!map.has(name)) map.set(name, name)
        const lower = name.toLowerCase()
        if (!map.has(lower)) map.set(lower, name)
      }
    }
    return map
  }

  /**
   * `is`/cast type tracking is only as good as the engine functions we can read
   * return types from: `var e: Environment = world.get_environment()` needs to
   * know that `get_environment()` returns an `Environment`. The map is derived
   * from the class pages (their method summary lines start with the return type)
   * and cached per index instance, because building it costs one pass over the
   * class reference.
   */
  const returnTypeCache = new WeakMap()
  function buildReturnTypeMap(list) {
    const cached = returnTypeCache.get(list)
    if (cached) return cached
    const map = new Map()
    for (const r of list) {
      for (const cls of Object.keys(r.index.anchors)) {
        const rel = r.index.classes[cls]
        if (!rel) continue
        const doc = r.index.docs[rel]
        if (!doc) continue
        let lines
        try { lines = cleanLines(readFileSync(join(r.root, doc.file), 'utf8')) } catch (e) { continue }
        for (const [kind, name, line] of r.index.anchors[cls]) {
          if (kind !== 'method') continue
          if (map.has(name)) continue
          const raw = lines[line - 1] ? lines[line - 1].text : ''
          // `Environment get_environment ( )` -> the leading type is the return.
          const m = /^([A-Z@][A-Za-z0-9_@]*)\s/.exec(raw.replace(/[*`]/g, '').trim())
          if (m && (r.index.classes[m[1]] || m[1] === 'Variant')) map.set(name, m[1])
        }
      }
    }
    const out = { map, classes: new Set() }
    for (const r of list) for (const cls of Object.keys(r.index.classes)) out.classes.add(cls)
    returnTypeCache.set(list, out)
    return out
  }

  /** Look up a relative page path in the bundled tree. */
  function findDoc(rel) {
    const list = withRoots()
    if (!list) return null
    const wanted = String(rel || '').trim().replace(/\\/g, '/')
    const options = [wanted, wanted + '.rst.txt', wanted.replace(/\.rst$/, '') + '.rst.txt']
    for (const r of list) {
      for (const candidate of options) {
        if (r.index.docs[candidate]) return { entry: r, rel: candidate, doc: r.index.docs[candidate] }
      }
    }
    // Bare name / wrong directory: match on the file basename.
    const base = wanted.split('/').pop().replace(/\.rst(\.txt)?$/, '')
    const hits = []
    for (const r of list) {
      for (const rel2 of Object.keys(r.index.docs)) {
        const doc = r.index.docs[rel2]
        const bn = rel2.split('/').pop().replace(/\.rst\.txt$/, '')
        if (doc.class === base || bn === base) hits.push({ entry: r, rel: rel2, doc })
        if (hits.length > 6) break
      }
    }
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) return { ambiguous: hits }
    return null
  }

  // ── tool plumbing ────────────────────────────────────────────────────────
  function defineTool(opt) {
    const parameters = {}
    const required = opt.required || []
    for (const key of Object.keys(opt.properties || {})) {
      const spec = Object.assign({}, opt.properties[key])
      if (required.includes(key)) spec.required = true
      parameters[key] = spec
    }
    const def = {
      name: opt.name,
      description: opt.description,
      parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: opt.render || ((_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 1) }]),
      },
      execute: async (args, exec) => {
        try {
          // `exec` MUST reach the tool body: it carries the call's session,
          // whose cwd is the workspace every relative path is resolved against.
          return sanitize(await opt.execute(args || {}, exec))
        } catch (e) {
          return { error: String((e && e.message) || e), tool: opt.name }
        }
      },
    }
    if (opt.timeoutMs) def.timeoutMs = opt.timeoutMs
    return defineToolOfficial(def)
  }

  // The DSH tool layer rejects undefined / non-finite numbers anywhere in a
  // returned object ("value is not lossless JSON"). JSON round-tripping keeps
  // the contract honest instead of failing the call.
  function sanitize(value) {
    if (value === undefined || value === null) return {}
    return JSON.parse(JSON.stringify(value, (_k, v) => {
      if (typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0))) return null
      return v
    }))
  }

/**
 * Project settings sections that hold user-defined data rather than engine API.
 * The class reference cannot document them: `[input]` entries are the project's
 * own actions, `[autoload]` its singletons, `[layer_names]` its layer labels and
 * `[editor_plugins]` the enabled plugins. Treating them as undocumented API would
 * report every real project.godot as broken.
 */
const USER_DATA_SECTIONS = new Set(['input', 'autoload', 'layer_names', 'editor_plugins', 'global_script_class_cache'])

/**
 * Engine-written project.godot entries the class reference does not list as
 * settings: `config_version` is the file-format marker and
 * `application/config/features` is the engine-feature list the editor writes on
 * every save. Reporting them would flag every real project.
 */
const ENGINE_METADATA_KEYS = new Set(['config_version', 'application/config/features'])

/** Read the documentation block of one ProjectSettings key. */
function readSettingDoc(list, hit) {
  const entry = list.find((r) => r.root === hit.docs_root) || list[0]
  if (!entry) return { signature: '', text: '' }
  const doc = entry.index.docs[hit.path]
  if (!doc) return { signature: '', text: '' }
  let lines
  try { lines = cleanLines(readFileSync(join(entry.root, doc.file), 'utf8')) } catch (e) { return { signature: '', text: '' } }
  let end = lines.length
  for (let i = hit.line; i < lines.length; i++) {
    if (/^\.\. _(class|enum)_/.test(lines[i].raw)) { end = i; break }
  }
  const body = []
  let signature = ''
  for (let i = hit.line; i < end; i++) {
    const t = lines[i].text.trim()
    if (t.length === 0) continue
    if (/^\s*\.\.\s+rst-class::/.test(lines[i].raw)) continue
    if (/^\.\.\s+_/.test(lines[i].raw)) continue
    if (/^-{3,}$/.test(t)) continue
    if (!signature) { signature = t; continue }
    body.push(t)
    if (body.join(' ').length > 1200) break
  }
  return { signature, text: body.join('\n') }
}

  function clampInt(value, min, max, fallback) {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.trunc(n)))
  }

  // ── tools ────────────────────────────────────────────────────────────────

  const textBlock = (value) => [{ type: 'text', text: value }]

  function clip(value, max) {
    const text = String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim()
    return text.length <= max ? text : text.slice(0, max - 1) + '…'
  }

  function uniqueUses(uses) {
    const seen = new Set()
    const out = []
    for (const use of Array.isArray(uses) ? uses : []) {
      const key = `${use.file}:${use.line}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(use)
    }
    return out
  }

  function renderSearch(_args, value) {
    if (!value || value.error) return textBlock('error: ' + ((value && value.error) || 'search failed'))
    const rows = Array.isArray(value.results) ? value.results : []
    if (rows.length === 0) return textBlock(value.hint || 'No page matched.')
    const lines = []
    for (const item of rows.slice(0, 5)) {
      const location = item.rel || item.path || item.title || ''
      const span = item.line
        ? `#L${item.line}-L${item.end_line || item.line}`
        : ''
      lines.push(`${location}${span} — ${item.title || ''}`.trim())
      if (item.excerpt) lines.push('  ' + clip(item.excerpt, 240))
    }
    if (rows.length > 5) lines.push(`… ${rows.length - 5} more result(s); raise limit or read one with godot_docs_get.`)
    if (value.hint) lines.push(value.hint)
    return textBlock(lines.join('\n'))
  }

  function renderClass(_args, value) {
    if (!value || value.error) return textBlock('error: ' + ((value && value.error) || 'class lookup failed'))
    const lines = [value.class + (value.title && value.title !== value.class ? ` — ${value.title}` : '')]
    if (value.inherits && value.inherits.length > 0) lines.push('inherits: ' + value.inherits.join(' < '))
    if (value.subclass_count) lines.push(`subclasses: ${value.subclass_count}`)
    if (value.description) lines.push(clip(value.description, 500))
    if (value.member_counts) {
      lines.push('members: ' + Object.entries(value.member_counts).map(([kind, count]) => `${kind} ${count}`).join(', '))
    }
    if (value.members) {
      for (const [kind, names] of Object.entries(value.members)) {
        if (kind.endsWith('_lines') || !Array.isArray(names) || names.length === 0) continue
        const shown = names.slice(0, 20)
        lines.push(`${kind}: ${shown.join(', ')}${names.length > shown.length ? ` …+${names.length - shown.length}` : ''}`)
      }
    }
    if (value.enums) {
      for (const [name, entry] of Object.entries(value.enums).slice(0, 2)) {
        const values = Array.isArray(entry.values) ? entry.values.slice(0, 8) : []
        if (values.length > 0) lines.push(`enum ${name}: ` + values.map((v) => `${v.name}=${v.value}`).join(', '))
      }
    }
    if (value.member_hint) lines.push(value.member_hint)
    return textBlock(lines.join('\n'))
  }

  function renderApiCheck(_args, value) {
    if (!value || value.error) return textBlock('error: ' + ((value && value.error) || 'api check failed'))
    const lines = [
      `checked ${value.checked}: ${value.valid_count} valid, ${value.missing_count} missing, ${value.unresolved_count} unresolved`,
    ]
    if (Array.isArray(value.project) && value.project.length > 0) {
      lines.push('scope: ' + value.project.map((entry) => entry.path || '').filter(Boolean).join(', '))
    }
    const bad = [...(value.missing || []), ...(value.unresolved_owner || [])]
    const limit = 8
    for (const item of bad.slice(0, limit)) {
      const uses = uniqueUses(item.uses)
      const where = uses.slice(0, 2).map((use) => `${use.file}:${use.line}`).join(', ')
      const reason = clip(item.reason || item.detail || '', 180)
      lines.push(`• ${item.symbol} — ${reason}${where ? ` @ ${where}` : ''}`)
    }
    if (bad.length > limit) lines.push(`… ${bad.length - limit} more; narrow the paths or pass explicit symbols.`)
    if (bad.length === 0) lines.push('No undocumented API use found.')
    if (value.note) lines.push(clip(value.note, 240))
    return textBlock(lines.join('\n'))
  }

  const defs = [
    defineTool({
      name: 'godot_docs_search',
      description: 'Search the local official Godot documentation (offline, no network) and return ranked pages with an excerpt. Use this FIRST for any Godot API, class, node, method, signal, project-setting or engine-concept question instead of relying on memory: it indexes the docs tree that matches this project\'s engine version. Scope "classes" searches only the class reference, "tutorials" only the guides. Each result carries path#Lstart-Lend (root-relative) that godot_docs_get accepts.',
      properties: {
        query: { type: 'string', description: 'What to look for. A class or member name ("CharacterBody2D", "move_and_slide"), a concept ("tilemap collision", "input rebinding"), or a phrase.' },
        limit: { type: 'number', description: 'Maximum results (1-12, default 8).' },
        scope: { type: 'string', description: 'all (default) | classes | tutorials.' },
      },
      required: ['query'],
      render: renderSearch,
      timeoutMs: 60000,
      async execute(args, exec) {
        const query = String(args.query || '').trim()
        if (query.length === 0) return { error: 'query is required' }
        const scope = ['all', 'classes', 'tutorials'].includes(String(args.scope)) ? String(args.scope) : 'all'
        const out = searchAll(query, {
          limit: clampInt(args.limit, 1, MAX_RESULTS, 8),
          scope,
        })
        if (!out) return noDocsError()
        if (out.results.length === 0) {
          out.hint = 'No page matched. Try fewer/different words, a bare class name, or scope "all".'
        }
        return out
      },
    }),

    defineTool({
      name: 'godot_docs_get',
      description: 'Read a Godot documentation page (or one section of it) from the local offline docs tree. Accepts the root-relative path reported by godot_docs_search (e.g. "classes/class_node" or "tutorials/scripting/scene_tree"), optionally with a #line suffix or a section heading. Returns cleaned text (Sphinx markup flattened) with 1-based line numbers that match the real file, so quoted line numbers stay valid.',
      properties: {
        path: { type: 'string', description: 'Root-relative page path or file name, e.g. classes/class_node, tutorials/2d/2d_transforms, or just "scene_tree". May include #L120-L180 or #MySection.' },
        section: { type: 'string', description: 'Optional heading to start from, e.g. "Method Descriptions" or "Collision".' },
        start_line: { type: 'number', description: 'Optional 1-based first line (defaults to the page start, or the matched section/member line).' },
        end_line: { type: 'number', description: 'Optional 1-based last line. Capped so a single call cannot dump a whole 3000-line class page.' },
        max_chars: { type: 'number', description: 'Maximum characters of cleaned text to return (default 12000, max 40000).' },
      },
      required: ['path'],
      timeoutMs: 60000,
      async execute(args, exec) {
        let requested = String(args.path || '').trim()
        if (requested.length === 0) return { error: 'path is required' }
        let anchorLine = 0
        const hash = requested.indexOf('#')
        if (hash !== -1) {
          const frag = requested.slice(hash + 1)
          requested = requested.slice(0, hash)
          const m = /^L?(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(frag.trim())
          if (m) {
            anchorLine = Number(m[1])
            if (m[2]) args.end_line = args.end_line || Number(m[2])
          } else if (frag.trim().length > 0) {
            args.section = args.section || frag.trim()
          }
        }
        const found = findDoc(requested)
        if (!found) {
          const err = noDocsError()
          if (withRoots()) {
            err.error = 'No documentation page matches "' + requested + '".'
            err.hint = 'Use godot_docs_search to find the exact page path first (e.g. classes/class_scenetree).'
          }
          return err
        }
        if (found.ambiguous) {
          return {
            error: '"' + requested + '" is ambiguous.',
            candidates: found.ambiguous.map((h) => ({ path: h.rel, title: h.doc.title, docs_root: h.entry.root })),
          }
        }
        const { entry, rel, doc } = found
        const abs = join(entry.root, doc.file)
        let text
        try {
          text = readFileSync(abs, 'utf8')
        } catch (e) {
          return { error: 'could not read ' + abs + ': ' + String((e && e.message) || e) }
        }
        const lines = cleanLines(text)
        const total = lines.length
        let start = anchorLine || clampInt(args.start_line, 1, total, 1)
        if (args.section) {
          const at = findHeading(entry.index, rel, args.section)
          if (at > 0) start = anchorLine ? Math.min(at, anchorLine) : at
          else if (!anchorLine) {
            return {
              error: 'no section titled "' + args.section + '" on ' + rel,
              sections: doc.sections.map((s) => s.title),
            }
          }
        }
        const maxChars = clampInt(args.max_chars, 500, 40000, 12000)
        const end = clampInt(args.end_line, start, total, total)
        const out = []
        let used = 0
        let last = start
        for (let i = start; i <= end && i <= total; i++) {
          const t = lines[i - 1].text
          if (used + t.length > maxChars && out.length > 0) break
          out.push(String(i).padStart(5, ' ') + '| ' + t)
          used += t.length + 8
          last = i
        }
        return {
          path: rel,
          file: doc.file,
          docs_root: entry.root,
          docs_version: entry.index.docsVersion || null,
          title: doc.title,
          class: doc.class || null,
          total_lines: total,
          returned: { first_line: start, last_line: last, lines: out.length },
          truncated: last < end,
          sections: doc.sections.map((s) => ({ title: s.title, line: s.line })),
          text: out.join('\n'),
        }
      },
    }),

    defineTool({
      name: 'godot_docs_class',
      description: 'Look up a Godot class in the offline class reference: inheritance chain, description, tutorials, and the full member map (properties, methods, signals, constants, enums, annotations) with the exact file line where each member is documented. Use this before writing code that touches a class, to confirm the real API of this engine version. Follow up with godot_docs_member for a full signature and description of one member.',
      properties: {
        class_name: { type: 'string', description: 'Class name, e.g. CharacterBody2D, Node, Tween, ProjectSettings (also accepts class_characterbody2d style).' },
        include_members: { type: 'boolean', description: 'Include the member map (default true). Set false for just inheritance/description.' },
      },
      required: ['class_name'],
      render: renderClass,
      timeoutMs: 60000,
      async execute(args, exec) {
        let cls = String(args.class_name || '').trim()
        if (cls.length === 0) return { error: 'class_name is required' }
        cls = cls.replace(/^class_/i, '').replace(/\.rst(\.txt)?$/i, '')
        const list = withRoots()
        if (!list) return noDocsError()
        let found = null
        for (const r of list) {
          const resolved = resolveClass(r, cls)
          if (resolved) { found = { entry: r, key: resolved.name, rel: resolved.rel }; break }
        }
        if (!found) {
          const similar = []
          for (const r of list) {
            for (const k of classNames(r)) {
              if (k.toLowerCase().includes(cls.toLowerCase())) similar.push(k)
              if (similar.length > 12) break
            }
          }
          return {
            error: 'No class named "' + cls + '" in the docs tree.',
            similar_classes: similar.slice(0, 12),
            hint: 'Class names are case-sensitive in Godot docs (CharacterBody2D, not CharacterBody2d). Use godot_docs_search to look for the concept.',
          }
        }
        const { entry, key, rel } = found
        const doc = entry.index.docs[rel]
        const text = (() => {
          try { return readFileSync(join(entry.root, doc.file), 'utf8') } catch (e) { return '' }
        })()
        const lines = text ? cleanLines(text) : []
        const inheritance = []
        const tutorials = []
        for (const line of lines) {
          const t = line.text.trim()
          if (t.includes('Inherits:')) {
            // `**Inherits:** PhysicsBody2D  **<** CollisionObject2D  **<** ...`
            // (the `**` emphasis survives markup stripping as literal text, and
            // ref labels are blanked, so the chain is split on the `<` marks).
            const rest = t.slice(t.indexOf('Inherits:') + 'Inherits:'.length)
            for (const part of rest.split(/\*+\s*<\s*\*+|(?<![\w*])\s*<\s*(?![*\w])/)) {
              const name = part.replace(/[*`]/g, '').trim()
              if (name.length > 0) inheritance.push(name)
            }
            if (inheritance.length > 0) break
          }
        }
        for (const line of lines) {
          const t = line.text.trim()
          if (t.startsWith('- ') && line.raw.includes('../tutorials/')) {
            const m = /- (.*?) <(\.\.\/[^>]+)>/.exec(t)
            tutorials.push(m ? m[1] + ' (' + m[2] + ')' : t)
            if (tutorials.length > 8) tutorials.length = 8
          }
        }
        const result = {
          class: key,
          path: rel,
          file: doc.file,
          docs_root: entry.root,
          docs_version: entry.index.docsVersion || null,
          inherits: inheritance.slice(0, 12),
          title: doc.title,
          description: doc.desc,
          content_length: doc.len,
          sections: doc.sections.map((s) => ({ title: s.title, line: s.line })),
          tutorials: tutorials.slice(0, 6),
        }
        // Enum members with their values, right next to the member map: an agent
        // otherwise has to fetch every constant individually to learn the numeric
        // values it is about to write into a scene or a save file.
        const enumMap = doc.enums || {}
        const enumNames = Object.keys(enumMap)
        if (enumNames.length > 0) {
          result.enums = {}
          for (const name of enumNames) {
            const e = enumMap[name]
            result.enums[name] = {
              line: e.line,
              values: e.values.map(([n, v, l]) => ({ name: n, value: v, line: l })),
            }
          }
          result.enum_hint = 'Enum values come straight from the class reference; look one up with godot_docs_member(class_name=..., member="kind:enum:<Name>").'
        }
        // Hierarchy both ways: the page documents the ancestors, the reverse
        // direction (which classes extend this one) is what "what can I put in
        // this slot / who inherits from it" needs.
        const ancestors = findAncestors(entry.index, key)
        const subclasses = findSubclasses(entry.index, key)
        if (ancestors.length > 0) result.ancestors = ancestors
        if (subclasses.length > 0) {
          result.subclasses = subclasses.slice(0, 80)
          result.subclass_count = subclasses.length
          result.subclass_hint = 'Direct subclasses documented in this tree; each one is a valid replacement for ' + key + ' in a typed slot.'
        }
        if (args.include_members !== false) {
          const groups = Object.create(null)
          for (const [kind, memberName, line] of entry.index.anchors[key] || []) {
            if (!groups[kind]) groups[kind] = []
            groups[kind].push({ name: memberName, line })
          }
          // Private members are only interesting when overriding callbacks, and
          // they double the size of big classes, so cap them.
          const members = {}
          for (const kind of Object.keys(groups)) {
            const list2 = groups[kind]
            members[kind] = kind.startsWith('private')
              ? list2.slice(0, 60).map((m) => m.name)
              : list2.map((m) => m.name)
            members[kind + '_lines'] = Object.fromEntries(
              (kind.startsWith('private') ? list2.slice(0, 60) : list2).map((m) => [m.name, m.line]),
            )
          }
          result.member_counts = Object.fromEntries(Object.keys(groups).map((k) => [k, groups[k].length]))
          result.members = members
          result.member_hint = 'Look up one member in full with godot_docs_member(class_name="' + key + '", member="<name>").'
          // Members reachable through the inheritance chain, so the caller does
          // not conclude an inherited method is missing.
          const inheritedMap = entry.index.inheritedMembers ? entry.index.inheritedMembers[key] : null
          if (inheritedMap) {
            result.inherited_members = Object.keys(inheritedMap).slice(0, 400)
            result.inherited_member_count = Object.keys(inheritedMap).length
            result.inherited_hint = 'These are documented on an ancestor class (godot_docs_member resolves them and reports declared_on).'
          }
        }
        return result
      },
    }),

    defineTool({
      name: 'godot_docs_member',
      description: 'Get the authoritative signature and description of ONE class member (method, property, signal, constant, enum, annotation, operator, constructor, theme item) from the offline Godot class reference. This is the fastest way to check argument names, defaults, return types and enum values for the exact engine version this docs tree documents. Returns the member\'s documentation lines plus its file line number.',
      properties: {
        class_name: { type: 'string', description: 'Owning class, e.g. CharacterBody2D.' },
        member: { type: 'string', description: 'Member name, e.g. move_and_slide, velocity, body_entered, NOTIFICATION_READY. A kind can be forced as "kind:name" (e.g. "signal:body_entered").' },
        max_chars: { type: 'number', description: 'Maximum characters of documentation text to return (default 6000).' },
      },
      required: ['class_name', 'member'],
      timeoutMs: 60000,
      async execute(args, exec) {
        let cls = String(args.class_name || '').trim().replace(/^class_/i, '')
        let member = String(args.member || '').trim()
        if (!cls || !member) return { error: 'class_name and member are required' }
        let kindFilter = null
        const kindSplit = /^(property|method|signal|constant|enum|constructor|operator|theme_item|theme_color|annotation|private_method|private_property):(.+)$/i.exec(member)
        if (kindSplit) { kindFilter = kindSplit[1].toLowerCase(); member = kindSplit[2].trim() }
        member = member.replace(/\(\)$/, '')
        const list = withRoots()
        if (!list) return noDocsError()
        let hit = null
        let declaredOn = null
        for (const r of list) {
          const resolved = resolveClass(r, cls)
          if (!resolved) continue
          const found = findMember(r.index, resolved.name, member, kindFilter)
          if (!found) continue
          hit = { entry: r, key: resolved.name, kind: found.kind, name: found.name, line: found.line }
          // If the member is inherited, the member block lives on the ancestor's
          // page, so read it from there and say where it comes from.
          const readFrom = found.declared_on && found.declared_on !== resolved.name && r.index.classes[found.declared_on]
            ? found.declared_on
            : resolved.name
          declaredOn = { name: readFrom, inherited: readFrom !== resolved.name }
          break
        }
        if (!hit) {
          return {
            error: `No member "${member}" documented on ${cls}${kindFilter ? ' with kind ' + kindFilter : ''}, on its own page or anywhere in its inheritance chain.`,
            hint: 'Check the class name with godot_docs_class, or search the concept with godot_docs_search. Godot 3.x names that were renamed in 4.x will be reported missing here.',
          }
        }
        const { entry, key, kind, name } = hit
        const ownerClass = declaredOn ? declaredOn.name : key
        const rel = entry.index.classes[ownerClass]
        const doc = entry.index.docs[rel]
        const line = (() => {
          if (!declaredOn || !declaredOn.inherited) return hit.line
          const own = (entry.index.anchors[ownerClass] || []).find((a) => a[1] === name)
          return own ? own[2] : hit.line
        })()
        let text = ''
        try { text = readFileSync(join(entry.root, doc.file), 'utf8') } catch (e) { return { error: 'could not read ' + doc.file } }
        const lines = cleanLines(text)
        const maxChars = clampInt(args.max_chars, 500, 20000, 6000)
        // The member block runs from its anchor to the next `.. _class_` anchor.
        let end = lines.length
        for (let i = line; i < lines.length; i++) {
          if (/^\.\. _(class|enum)_/.test(lines[i].raw)) { end = i; break }
        }
        const body = []
        let used = 0
        let signature = ''
        for (let i = line; i < end; i++) {
          const t = lines[i].text
          if (t.trim().length === 0) continue
          if (/^\s*\.\.\s+rst-class::/.test(lines[i].raw)) continue
          if (/^\.\.\s+_/.test(lines[i].raw)) continue
          if (!signature && !/^-{3,}$/.test(t.trim())) signature = t.trim()
          if (used + t.length > maxChars) break
          body.push(t.trim())
          used += t.length + 1
        }
        // Trim the trailing classref separator noise.
        while (body.length > 0 && /^(-{3,}|classref-.*)$/.test(body[body.length - 1])) body.pop()
        const out = {
          class: key,
          member: name,
          kind,
          path: rel,
          file: doc.file,
          line,
          declared_on: ownerClass,
          inherited: !!(declaredOn && declaredOn.inherited),
          docs_root: entry.root,
          docs_version: entry.index.docsVersion || null,
          signature,
          text: body.join('\n'),
          lookup: `${rel}#${line}`,
        }
        // An enum member is a whole set, so hand back every value with its line
        // instead of only the enum's own description.
        if (kind === 'enum') {
          const enumDoc = entry.index.docs[entry.index.classes[ownerClass]]
          const e = enumDoc && enumDoc.enums ? enumDoc.enums[name] : null
          if (e) {
            out.values = e.values.map(([n, v, l]) => ({ name: n, value: v, line: l }))
            out.value_count = e.values.length
          }
        }
        // Constants carry their numeric value in the signature (`= 0`), which is
        // often the only thing the caller needs.
        if (kind === 'constant' || kind === 'operator') {
          const m = /=\s*``([^`]+)``/.exec(signature)
          if (m) out.value = m[1]
        }
        return out
      },
    }),

    defineTool({
      name: 'godot_docs_find_member',
      description: 'Reverse member lookup: which documented classes declare a member with this name? Use it when you know the member but not its owner ("who has `tween_property`?", "which signal is called `body_entered`?"), or to find every class that exposes a common name such as `queue_free` or `size`. Returns class, kind and the exact documentation line for each hit.',
      properties: {
        member: { type: 'string', description: 'Member name, e.g. tween_property, body_entered, queue_free, size. A kind can be forced as "kind:name" (e.g. "signal:body_entered").' },
        limit: { type: 'number', description: 'Maximum classes to return (1-60, default 20).' },
      },
      required: ['member'],
      timeoutMs: 60000,
      async execute(args, exec) {
        let member = String(args.member || '').trim()
        if (member.length === 0) return { error: 'member is required' }
        let kindFilter = null
        const kindSplit = /^(property|method|signal|constant|enum|constructor|operator|theme_item|theme_color|annotation|private_method|private_property):(.+)$/i.exec(member)
        if (kindSplit) { kindFilter = kindSplit[1].toLowerCase(); member = kindSplit[2].trim() }
        member = member.replace(/\(\)$/, '')
        const list = withRoots()
        if (!list) return noDocsError()
        const limit = clampInt(args.limit, 1, 60, 20)
        const hits = []
        let total = 0
        for (const r of list) {
          const owners = findMemberOwners(r.index, member, kindFilter)
          total += owners.length
          for (const [cls, kind, line] of owners) {
            if (hits.length >= limit) break
            hits.push({
              class: cls,
              kind,
              line,
              path: r.index.classes[cls] || null,
              docs_root: r.root,
              lookup: (r.index.classes[cls] || '') + '#' + line,
            })
          }
        }
        if (total === 0) {
          return {
            member,
            kind_filter: kindFilter,
            matches: [],
            hint: 'No documented member has that name. Check the spelling, drop the kind prefix, or search the concept with godot_docs_search.',
          }
        }
        return {
          member,
          kind_filter: kindFilter,
          match_count: total,
          returned: hits.length,
          matches: hits,
          hint: hits.length < total ? 'Truncated; raise `limit` or add "kind:name" to narrow the search.' : undefined,
        }
      },
    }),

    defineTool({
      name: 'godot_docs_project_settings',
      description: 'Work with the project settings this engine version documents. Two modes: pass `setting` or `prefix` to look up documentation for one key or a branch of the settings tree (e.g. prefix "debug/gdscript/warnings/" lists every GDScript warning name, "physics/2d/" lists the 2D physics settings); pass `path` to validate a real project.godot and report every key that is not documented for this engine version, with the file line. Use the validation mode before shipping project configuration changes and the lookup mode to confirm a setting name instead of guessing it.',
      properties: {
        setting: { type: 'string', description: 'Exact setting key to look up, e.g. "physics/2d/default_gravity" or "debug/gdscript/warnings/unused_variable".' },
        prefix: { type: 'string', description: 'Key prefix to list, e.g. "physics/2d/" or "debug/gdscript/warnings/".' },
        path: { type: 'string', description: 'A project.godot file, or a project directory containing one, to validate.' },
        limit: { type: 'number', description: 'Maximum settings to list (1-200, default 50).' },
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const list = withRoots()
        if (!list) return noDocsError()
        const wanted = String(args.setting || '').trim()
        const prefix = String(args.prefix || '').trim()
        // `path` means what every other path argument means: relative entries
        // are relative to the session workspace, not to the host process.
        const projectPath = resolveCallPath(exec, args.path) || ''
        const limit = clampInt(args.limit, 1, 200, 50)

        // Documented keys, as `key -> {line, doc line text}`.
        const settings = new Map()
        for (const r of list) {
          for (const [kind, name, line] of r.index.anchors['ProjectSettings'] || []) {
            if (kind !== 'property') continue
            if (!settings.has(name)) {
              settings.set(name, { key: name, line, docs_root: r.root, path: r.index.classes['ProjectSettings'] })
            }
          }
        }

        if (projectPath.length > 0) {
          const file = (() => {
            if (!existsSync(projectPath)) return null
            try { return statSync(projectPath).isDirectory() ? join(projectPath, 'project.godot') : projectPath } catch (e) { return null }
          })()
          if (!file || !existsSync(file)) {
            return { error: 'no project.godot found at "' + projectPath + '"', hint: 'Pass the project directory or the project.godot file itself.' }
          }
          let text = ''
          try { text = readFileSync(file, 'utf8') } catch (e) {
            return { error: 'could not read ' + file + ': ' + String((e && e.message) || e) }
          }
          const lines = text.split(/\r?\n/)
          const seen = []
          let section = ''
          for (let i = 0; i < lines.length; i++) {
            const raw = lines[i]
            const line = raw.trim()
            if (line.length === 0 || line.startsWith(';')) continue
            const sec = /^\[([^\]]+)\]$/.exec(line)
            if (sec) { section = sec[1].split(/\s/)[0]; continue }
            const eq = line.indexOf('=')
            if (eq <= 0) continue
            const localKey = line.slice(0, eq).trim()
            const key = section.length > 0 ? section + '/' + localKey : localKey
            // `config_version` and the `[input]`/`[autoload]`/`[layer_names]`/
            // `[editor_plugins]` sections hold user-defined or engine-written
            // entries the class reference cannot document, so they are
            // structure, not API.
            if (ENGINE_METADATA_KEYS.has(key) || ENGINE_METADATA_KEYS.has(localKey)) continue
            if (USER_DATA_SECTIONS.has(section)) continue
            seen.push({ key, local_key: localKey, section, file_line: i + 1 })
          }
          const undocumented = []
          for (const entry of seen) {
            if (settings.has(entry.key)) continue
            // Suggest documented keys that share the leaf name or a prefix.
            const leaf = entry.local_key.split('/').pop()
            const suggestions = []
            for (const k of settings.keys()) {
              if (k.split('/').pop() === leaf) suggestions.push(k)
              if (suggestions.length >= 4) break
            }
            undocumented.push({
              key: entry.key,
              file_line: entry.file_line,
              suggestions: suggestions.length > 0 ? suggestions : undefined,
            })
          }
          return {
            project_file: file,
            documented: seen.length - undocumented.length,
            checked: seen.length,
            undocumented_count: undocumented.length,
            undocumented,
            ignored_user_sections: [...USER_DATA_SECTIONS],
            docs_roots: list.map((r) => ({ root: r.root, version: r.index.docsVersion || null })),
            note: undocumented.length === 0
              ? 'Every project setting found in this file is documented for the indexed engine version.'
              : 'Entries under "undocumented" are not documented for this engine version: they are usually typos, renamed settings, or keys that belong to a plugin/user section (add those sections to the ignored list only if they are intentional).',
          }
        }

        if (wanted.length > 0 || prefix.length > 0) {
          if (wanted.length > 0) {
            const hit = settings.get(wanted)
            if (!hit) {
              const suggestions = []
              const leaf = wanted.split('/').pop()
              for (const k of settings.keys()) {
                if (k.split('/').pop() === leaf || k.startsWith(wanted.slice(0, Math.max(4, wanted.lastIndexOf('/') + 1)))) suggestions.push(k)
                if (suggestions.length >= 8) break
              }
              return {
                setting: wanted,
                found: false,
                suggestions,
                hint: 'Not documented for this engine version. List the branch with prefix="' + wanted.split('/').slice(0, 2).join('/') + '/" or search it with godot_docs_search.',
              }
            }
            const docLine = readSettingDoc(list, hit)
            return {
              setting: hit.key,
              found: true,
              line: hit.line,
              path: hit.path,
              docs_root: hit.docs_root,
              signature: docLine.signature,
              text: docLine.text,
            }
          }
          const matching = [...settings.values()].filter((s) => s.key.startsWith(prefix)).slice(0, limit)
          return {
            prefix,
            match_count: [...settings.keys()].filter((k) => k.startsWith(prefix)).length,
            returned: matching.length,
            settings: matching.map((s) => s.key),
          }
        }

        // No argument: give the shape of the settings tree instead of dumping
        // 941 keys.
        const byPrefix = new Map()
        for (const k of settings.keys()) {
          const p = k.split('/')[0]
          byPrefix.set(p, (byPrefix.get(p) || 0) + 1)
        }
        return {
          documented_settings: settings.size,
          prefixes: [...byPrefix.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => ({ prefix: p + '/', count: n })),
          hint: 'List one branch with prefix=..., look one key up with setting=..., or validate a real file with path=<project dir>.',
        }
      },
    }),

    defineTool({
      name: 'godot_docs_code',
      description: 'Find runnable Godot documentation code samples matching a query, filtered by language (gdscript, csharp, glsl, cpp...). The official docs are the canonical source of correct 4.x API usage, so prefer adapting these samples over writing API calls from memory. Returns the code block, its page and its line numbers.',
      properties: {
        query: { type: 'string', description: 'What the sample should demonstrate, e.g. "move_and_slide", "tween position", "Area2D body_entered".' },
        language: { type: 'string', description: 'Language filter: gdscript (default) | csharp | any | glsl | cpp | json | none.' },
        limit: { type: 'number', description: 'Maximum samples to return (1-8, default 3).' },
        scope: { type: 'string', description: 'all (default) | classes | tutorials.' },
      },
      required: ['query'],
      timeoutMs: 60000,
      async execute(args, exec) {
        const query = String(args.query || '').trim()
        if (query.length === 0) return { error: 'query is required' }
        const language = String(args.language || 'gdscript').toLowerCase()
        const limit = clampInt(args.limit, 1, 8, 3)
        const scope = ['all', 'classes', 'tutorials'].includes(String(args.scope)) ? String(args.scope) : 'all'
        const list = withRoots()
        if (!list) return noDocsError()
        const tokens = tokenize(query)
        const scored = []
        for (const r of list) {
          const pages = searchRoot(r.index, query, { limit: 20, scope, maxExcerptLines: 2, maxExcerptChars: 400 })
          for (const hit of pages.hits) {
            const rel = hit.rel
            const doc = r.index.docs[rel]
            if (!doc) continue
            let lines
            try { lines = cleanLines(readFileSync(join(r.root, doc.file), 'utf8')) } catch (e) { continue }
            const blocks = extractCodeBlocks(lines, {
              language: language === 'any' ? null : language,
              max: 12,
            })
            for (const block of blocks) {
              const lower = block.text.toLowerCase()
              let local = 0
              for (const token of tokens) if (lower.includes(token)) local++
              const score = hit.score + local * 3
              if (local === 0 && hit.score < 8) continue
              scored.push({
                score,
                path: rel,
                title: doc.title,
                docs_root: r.root,
                language: block.language,
                line: block.line,
                end_line: block.end_line,
                code: block.text.length > 2500 ? block.text.slice(0, 2500) + '\n# ... (truncated)' : block.text,
              })
            }
          }
        }
        scored.sort((a, b) => b.score - a.score)
        if (scored.length === 0) {
          return {
            query,
            language,
            samples: [],
            hint: 'No code sample matched. Try another query, language "any", or scope "all".',
          }
        }
        const seen = new Set()
        const samples = []
        for (const s of scored) {
          const k = s.path + ':' + s.line
          if (seen.has(k)) continue
          seen.add(k)
          samples.push(s)
          if (samples.length >= limit) break
        }
        return { query, language, sample_count: samples.length, samples }
      },
    }),

    defineTool({
      name: 'godot_docs_status',
      description: 'Report the Godot documentation this plugin serves: the built-in docs tree bundled in the package, the engine version detected from it, page/class counts, whether the index came from the disk cache or a fresh scan, and any integrity error. The plugin ships its own documentation and has no docs path to configure, so this is a health check rather than a wiring step.',
      properties: {
        refresh: { type: 'boolean', description: 'Rebuild the index from the bundled pages instead of reusing the disk cache.' },
      },
      timeoutMs: 120000,
      async execute(args) {
        const list = ensureRoots(args.refresh === true)
        const payload = {
          plugin_version: PKG_VERSION,
          index_version: INDEX_VERSION,
          docs_source: 'bundled',
          bundled_docs_root: BUNDLED_DOCS_ROOT,
          configured_docs_path: null,
          roots: list.map((r) => ({
            root: r.root,
            source: r.source,
            docs_version: r.index ? (r.index.docsVersion || null) : null,
            pages: r.index ? r.index.pageCount : null,
            classes: r.index ? Object.keys(r.index.classes).length : null,
            member_owners: r.index ? Object.keys(r.index.anchors).length : null,
            size_mib: r.index ? Math.round(r.index.totalBytes / 104857.6) / 10 : null,
            index_source: r.index ? (r.index.origin || (r.index.cached ? 'disk-cache' : 'fresh-scan')) : null,
            error: r.error,
          })),
        }
        if (list.length === 0) {
          return Object.assign(payload, noDocsError())
        }
        return payload
      },
    }),

    defineTool({
      name: 'godot_docs_conventions',
      description: 'Look up the official Godot CONVENTIONS for a topic and return the page that defines it (GDScript style guide, project/scene organisation, static typing, exports, autoloads, signals, pausing, warnings, C# style and API differences, shader style, file paths, i18n, performance, threads, editor plugins, ...). Use this BEFORE writing or reviewing Godot code, instead of applying a convention from another engine or from memory: it maps a topic such as "naming", "style", "scene organisation" or "autoloads" to the authoritative page, and tells you whether that page exists in this docs tree. Follow up with godot_docs_get(path=...) to read it.',
      properties: {
        topic: { type: 'string', description: 'Topic or alias, e.g. "gdscript-style", "naming", "style", "scene organization", "static typing", "exports", "autoloads", "signals", "warnings", "shader style", "performance", "thread-safe-apis", "i18n", "file paths", "c# differences", "editor plugins". Omit to list every known convention topic.' },
        query: { type: 'string', description: 'Alternative to topic: free-text search across the convention catalogue (e.g. "how should I organise scenes").' },
        limit: { type: 'number', description: 'Maximum entries when listing/searching (default: all topics when listing, 12 when searching; max 64).' },
      },
      timeoutMs: 60000,
      async execute(args, exec) {
        const list = withRoots()
        if (!list) return noDocsError()
        const available = (rel) => {
          for (const r of list) if (r.index.docs[rel]) return r
          return null
        }
        const render = (entry) => {
          const owner = available(entry.rel)
          return {
            topic: entry.topic,
            title: entry.title,
            path: entry.rel,
            language: entry.language,
            summary: entry.summary,
            available: !!owner,
            docs_root: owner ? owner.root : null,
          }
        }
        const wanted = String(args.topic || '').trim()
        if (wanted.length === 0 && String(args.query || '').trim().length === 0) {
          const items = CONVENTION_TOPICS.slice(0, clampInt(args.limit, 1, 64, 64)).map(render)
          return {
            convention_topics: items,
            count: CONVENTION_TOPICS.length,
            hint: 'Call godot_docs_conventions(topic="<topic>") for one topic, or godot_docs_get(path="<path>") to read the page. A page may be a subpage (e.g. path + "/naming_conventions").',
            missing_pages: items.filter((i) => !i.available).map((i) => i.path),
          }
        }
        if (wanted.length > 0) {
          const entry = findConvention(wanted)
          if (!entry) {
            const candidates = searchConventions(wanted, 6).map((c) => ({ topic: c.topic, title: c.title, path: c.rel }))
            return {
              error: 'no convention topic matches "' + wanted + '"',
              known_topics: conventionTopics(),
              closest: candidates,
            }
          }
          const rendered = render(entry)
          const result = {
            topic: entry.topic,
            title: entry.title,
            summary: entry.summary,
            language: entry.language,
            path: entry.rel,
            available: rendered.available,
            docs_root: rendered.docs_root,
            aliases: entry.aliases,
          }
          if (rendered.available) {
            const owner = available(entry.rel)
            const doc = owner.index.docs[entry.rel]
            result.sections = doc.sections.map((s) => s.title)
            result.hint = 'Read it with godot_docs_get(path="' + entry.rel + '", max_chars=16000); the class/API pages are in godot_docs_class, not here.'
          } else {
            result.hint = 'This docs tree does not contain that page; search for the concept with godot_docs_search(query="' + entry.summary + '").'
          }
          return result
        }
        const hits = searchConventions(args.query, clampInt(args.limit, 1, 40, 12))
        if (hits.length === 0) {
          return { query: args.query, results: [], hint: 'Try a topic word such as "naming", "scenes", "autoloads" or "warnings".' }
        }
        return { query: args.query, results: hits.map(render) }
      },
    }),

    defineTool({
      name: 'godot_docs_project_search',
      description: 'Search the CURRENT Godot project\'s own source files (GDScript, C#, shaders, .tscn/.tres) for a literal string or regex and return file:line:column matches with surrounding context. Use it to see how an API is already used in this project before changing it, to find every call site of a signal/method/autoload, or to check whether a pattern the docs recommend is already followed. This reads project files only; it never runs the engine.',
      properties: {
        pattern: { type: 'string', description: 'Text to find, e.g. "move_and_slide", "signal_name", "class_name Player", "preload(". Literal by default; set regex=true for a regular expression.' },
        path: { type: 'string', description: 'Project directory or any path inside it (defaults to the current session cwd, auto-detecting the nearest project.godot).' },
        regex: { type: 'boolean', description: 'Treat pattern as a JavaScript regular expression (default false).' },
        case_sensitive: { type: 'boolean', description: 'Case-sensitive match (default false).' },
        extensions: { type: 'array', items: { type: 'string' }, description: 'File extensions to scan (default [".gd",".cs",".tscn",".tres",".gdshader"]).' },
        max_matches: { type: 'number', description: 'Maximum matches to return (default 40, max 200).' },
        context_lines: { type: 'number', description: 'Lines of context to include before/after each match (0-5, default 0).' },
      },
      required: ['pattern'],
      timeoutMs: 120000,
      async execute(args, exec) {
        const pattern = String(args.pattern || '')
        if (pattern.length === 0) return { error: 'pattern is required' }
        const found = projectRootFor(exec, args.path)
        if (!found) {
          return {
            error: 'could not determine a project directory from "' + String(args.path || workspaceBase(exec) || '') + '"',
            hint: 'Pass path explicitly (the directory that contains project.godot, or any path inside it).',
          }
        }
        const result = findInProject(found.root, pattern, {
          isRegex: args.regex === true,
          caseSensitive: args.case_sensitive === true,
          extensions: Array.isArray(args.extensions) && args.extensions.length > 0
            ? args.extensions.map((e) => String(e).startsWith('.') ? String(e).toLowerCase() : '.' + String(e).toLowerCase())
            : ['.gd', '.cs', '.tscn', '.tres', '.gdshader'],
          maxMatches: clampInt(args.max_matches, 1, 200, 40),
          contextLines: clampInt(args.context_lines, 0, 5, 0),
        })
        if (result.error) return result
        result.search_start = found.start
        result.resolved_by = found.resolved_by
        result.found_project_godot = found.found_marker
        if (result.match_count === 0) {
          result.hint = found.found_marker
            ? 'No match in the scanned files. Widen `extensions`, or check that `path` points at the project (project.godot found in ' + found.root + ').'
            : 'No match in the scanned files, and no project.godot exists at or above "' + found.start + '" - this scan covered that directory only (project_root is a fallback, NOT a Godot project). Pass path explicitly (the directory that contains project.godot) to search a real project.'
          if (!found.found_marker) result.warning = 'project_root was resolved without a project.godot marker'
        }
        return result
      },
    }),

    defineTool({
      name: 'godot_docs_api_check',
      description: 'Check Godot identifiers against the offline documentation index. Three modes: pass `symbols` (Class, Class.member, Class.signal, Class.CONSTANT), pass `code` (a pasted GDScript/C# snippet), or pass `paths` to analyse real files - scripts AND .tscn/.tres scenes and resources. It reports every name that does not exist for this docs version together with its use sites (file:line), so it catches typos, renamed API and Godot-3-era names before the engine does. For scenes it validates node types, node and sub-resource properties, and signal connections, resolving properties declared by the node\'s own script so exported variables are not false positives.',
      properties: {
        symbols: {
          type: 'array',
          items: { type: 'string' },
          description: 'Identifiers to check, e.g. ["CharacterBody2D", "CharacterBody2D.move_and_slide", "SceneTree.create_timer", "Node.NOTIFICATION_READY"].',
        },
        code: { type: 'string', description: 'Alternative to symbols: raw GDScript/C# source; every Identifier or Identifier.member token in it is checked.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Alternative to symbols/code: check a whole project or file set. Each entry is a directory (its nearest project.godot is auto-detected) or a single .gd/.cs/.tscn/.tres file. Scripts contribute `Class.member` uses on documented classes and on variables whose engine type is provable; scenes contribute node types, node/sub-resource properties and signal connections. Everything indeterminate is listed under "skipped" rather than guessed.',
        },
        extensions: { type: 'array', items: { type: 'string' }, description: 'Script extensions for paths scanning. Default: the project\'s own language - [".gd"], or [".cs"] for a C#-only project. Scenes and resources are always checked for directory paths.' },
        include_ok: { type: 'boolean', description: 'Include the resolved entries for valid symbols (default true).' },
      },
      timeoutMs: 120000,
      render: renderApiCheck,
      async execute(args, exec) {
        const list = withRoots()
        if (!list) return noDocsError()
        const symbols = []
        if (Array.isArray(args.symbols)) for (const s of args.symbols) symbols.push(String(s).trim())
        if (typeof args.code === 'string' && args.code.length > 0) {
          const tokens = extractSymbols(args.code)
          for (const t of tokens) symbols.push(t)
        }

        // Project mode: analyse real source files and collect the `Class.member`
        // references that are provably engine API usage.
        const projectFindings = []
        const projectSummary = []
        let sceneStats = null
        if (Array.isArray(args.paths) && args.paths.length > 0) {
          const classIndex = buildClassIndex(list)
          const returnTypes = buildReturnTypeMap(list).map
          // Default: this project's own scripting language. A C#-only Godot
          // project is detected from its .cs files, but a .gd project never
          // scans .cs by default because reference/exported trees (a Unity
          // Assets/ dump, an exported project) contain thousands of unrelated
          // files whose "Class.member" pairs are not Godot API at all.
          let extensions = ['.gd']
          if (Array.isArray(args.extensions) && args.extensions.length > 0) {
            extensions = args.extensions.map((e) => (String(e).startsWith('.') ? String(e).toLowerCase() : '.' + String(e).toLowerCase()))
          }
          const docsIsClass = (name) => !!resolveClass(list[0], name)
          const docsFindMember = (cls, member) => {
            for (const r of list) {
              const resolved = resolveClass(r, cls)
              if (!resolved) continue
              if (findMember(r.index, resolved.name, member)) return true
            }
            return false
          }
          for (const rawPath of args.paths) {
            // Relative entries mean "relative to the session workspace", like
            // every other path argument of the file tools.
            const wanted = resolveCallPath(exec, rawPath) || String(rawPath || '').trim()
            if (wanted.length === 0) continue
            if (!existsSync(wanted)) {
              projectSummary.push({ path: wanted, error: 'path does not exist' })
              continue
            }
            const isDir = (() => { try { return statSync(wanted).isDirectory() } catch (e) { return false } })()
            if (isDir && !Array.isArray(args.extensions)) {
              try {
                const gdCount = listProjectSources(wanted, { extensions: ['.gd'], maxFiles: 50 }).length
                if (gdCount === 0) extensions = ['.cs']
              } catch (e) {}
            }
            const rootFound = isDir ? findProjectRoot(wanted) : null
            const root = rootFound ? rootFound.root : (isDir ? wanted : dirname(wanted))
            const files = isDir
              ? listProjectSources(wanted, { extensions, maxFiles: 2000 })
              : [{ abs: wanted, rel: wanted, size: 0 }]
            let analysed = 0
            for (const file of files) {
              const lines = readLines(file.abs)
              if (!lines) continue
              analysed++
              for (const ref of analyseFileForApiUse(lines, classIndex, { returnTypes })) {
                projectFindings.push({
                  symbol: ref.owner + '.' + ref.member,
                  class: ref.owner,
                  member: ref.member,
                  file: file.rel,
                  line: ref.line,
                  via: ref.via,
                  source: 'script',
                })
              }
            }
            // Scenes and resources are checkable against the same index: node
            // types, node/sub-resource properties and signal connections. Their
            // script-declared properties (`@export var max_health`) are resolved
            // from the project's own scripts, so they are not false positives.
            const sceneFiles = isDir
              ? listProjectSources(wanted, { extensions: SCENE_EXTENSIONS, maxFiles: 2000 })
              : (SCENE_EXTENSIONS.some((e) => wanted.toLowerCase().endsWith(e)) ? [{ abs: wanted, rel: wanted, size: 0 }] : [])
            if (sceneFiles.length > 0) {
              const scripts = buildProjectScriptIndex(root)
              sceneStats = sceneStats || {
                files_checked: 0, nodes: 0, properties_checked: 0, sub_resources: 0,
                connections: 0, connections_unresolved: 0, instance_types_unresolved: 0,
                suppressed_editor_keys: 0, suppressed_theme_overrides: 0, suppressed_script_exports: 0,
              }
              for (const file of sceneFiles) {
                let text = ''
                try { text = readFileSync(file.abs, 'utf8') } catch (e) { continue }
                sceneStats.files_checked++
                const parsed = parseScene(text)
                const { findings, stats } = validateScene(parsed, {
                  file: file.rel,
                  isClass: docsIsClass,
                  findMember: docsFindMember,
                  scriptExports: (resPath) => scripts.exportsFor(resPath),
                  sceneRootInfo: (resPath) => scripts.sceneRootInfo(resPath),
                })
                sceneStats.nodes += stats.nodes
                sceneStats.properties_checked += stats.properties
                sceneStats.sub_resources += stats.sub_resources
                sceneStats.connections += stats.connections
                sceneStats.connections_unresolved += stats.connections_unresolved
                sceneStats.instance_types_unresolved += stats.instance_types_unresolved
                sceneStats.suppressed_editor_keys += stats.suppressed_editor_keys
                sceneStats.suppressed_theme_overrides += stats.suppressed_theme_overrides
                sceneStats.suppressed_script_exports += stats.suppressed_script_exports
                for (const f of findings) {
                  projectFindings.push({
                    symbol: f.symbol,
                    file: f.file,
                    line: f.line,
                    via: f.kind === 'scene_signal' ? 'signal connection' : 'scene node "' + (f.node || '') + '"',
                    source: 'scene',
                    reason: f.reason,
                  })
                }
              }
            }
            projectSummary.push({
              path: wanted,
              project_root: root,
              // `found_project_godot: false` means no project.godot exists at
              // or above this path, so the analysis covered a directory that is
              // NOT necessarily a Godot project (see findProjectRoot).
              project_godot_found: rootFound ? rootFound.found_marker : false,
              resolved_by: rootFound ? rootFound.resolved_by : 'path',
              files_analysed: analysed,
              scenes_checked: sceneFiles.length,
            })
          }
        }
        const projectSymbols = {}
        for (const f of projectFindings) {
          if (!projectSymbols[f.symbol]) projectSymbols[f.symbol] = { symbol: f.symbol, uses: [], sources: new Set(), reasons: [] }
          const rec = projectSymbols[f.symbol]
          rec.uses.push({ file: f.file, line: f.line, via: f.via })
          if (f.source) rec.sources.add(f.source)
          if (f.reason) rec.reasons.push(f.reason)
        }
        for (const symbol of Object.keys(projectSymbols)) symbols.push(symbol)

        const unique = [...new Set(symbols.filter((s) => s.length > 1))].slice(0, 2000)
        if (unique.length === 0) {
          return {
            error: 'provide symbols[], code, or paths to check',
            project: projectSummary.length > 0 ? projectSummary : undefined,
          }
        }
        const found = []
        const missing = []
        const unresolved = []
        for (const symbol of unique) {
          const verdict = checkSymbol(list, symbol)
          const rec = projectSymbols[symbol]
          const uses = rec ? rec.uses : undefined
          const extra = rec ? {
            uses,
            sources: [...rec.sources],
            ...(rec.reasons.length > 0 ? { detail: rec.reasons[0] } : {}),
          } : {}
          if (verdict.ok) {
            if (args.include_ok !== false) found.push(rec ? Object.assign({}, verdict, extra) : verdict)
          } else if (verdict.unknown_owner) {
            unresolved.push(Object.assign({ symbol, reason: verdict.reason }, extra))
          } else {
            const note = /^(get|set)_/.test(symbol.slice(symbol.indexOf('.') + 1))
              ? 'the name looks like a property accessor (get_/set_ + property); in this docs version it is not a method - check whether the property is accessed directly instead'
              : undefined
            missing.push(Object.assign({
              symbol,
              reason: verdict.reason,
              suggestion: verdict.suggestion,
              note,
            }, extra))
          }
        }
        const out = {
          checked: unique.length,
          valid_count: found.length,
          missing_count: missing.length,
          unresolved_count: unresolved.length,
          valid: found,
          missing,
          unresolved_owner: unresolved,
          docs_roots: list.map((r) => ({ root: r.root, version: r.index.docsVersion || null })),
          note: missing.length > 0
            ? 'Entries under "missing" are not documented in this docs tree: verify the name, or the API may be newer/older than this documentation version. Each entry lists its use sites under "uses".'
            : 'Every checked identifier exists in the indexed documentation.',
        }
        if (projectSummary.length > 0) {
          out.project = projectSummary
          out.checked_from_project = projectFindings.length
          if (sceneStats) out.scenes = sceneStats
          out.skipped = [
            'member access on a variable without a provable engine type (never guessed)',
            'project-defined scripts and classes (they are not engine API)',
            'scene keys that belong to the format or the editor rather than a class (layout_mode, anchors_preset, theme_override_*, metadata/*)',
            'the target method of a scene signal connection (it is a project method, not engine API)',
          ]
        }
        return out
      },
    }),
  ]

  function checkSymbol(list, symbol) {
    const dot = /^([A-Za-z_@][A-Za-z0-9_@]*(?:\.[A-Za-z0-9_]+)*)[.:#]([A-Za-z0-9_]+)$/.exec(symbol)
    const bare = /^[A-Za-z_@][A-Za-z0-9_@]*$/.test(symbol)
    if (bare) {
      for (const r of list) {
        const resolved = resolveClass(r, symbol)
        if (!resolved) continue
        const doc = r.index.docs[resolved.rel]
        return {
          symbol,
          ok: true,
          kind: 'class',
          class: resolved.name,
          path: resolved.rel,
          line: doc && doc.sections.length > 0 ? doc.sections[0].line : 1,
        }
      }
      // Godot globals: engine singletons and utility functions live in @GlobalScope / @GDScript.
      for (const r of list) {
        for (const owner of ['@GlobalScope', '@GDScript', '@GDScriptUtilityFunctions']) {
          for (const [kind, memberName, line] of r.index.anchors[owner] || []) {
            if (memberName === symbol) {
              return { symbol, ok: true, kind: 'global ' + kind, class: owner, path: r.index.classes[owner] || null, line }
            }
          }
        }
      }
      return {
        symbol,
        ok: false,
        reason: 'no class or global function/constant with that name',
        suggestion: suggest(list, symbol),
      }
    }
    if (dot) {
      const owner = dot[1]
      const member = dot[2]
      let ownerSeen = false
      for (const r of list) {
        const resolved = resolveClass(r, owner)
        if (!resolved) continue
        ownerSeen = true
        const found = findMember(r.index, resolved.name, member)
        if (found) {
          return {
            symbol,
            ok: true,
            kind: found.kind,
            class: resolved.name,
            member,
            path: resolved.rel,
            line: found.line,
            declared_on: found.declared_on,
          }
        }
      }
      if (!ownerSeen) {
        return { symbol, ok: false, unknown_owner: true, reason: 'owner class "' + owner + '" is not documented in this docs tree' }
      }
      return {
        symbol,
        ok: false,
        reason: 'class ' + owner + ' exists but has no documented member "' + member + '" (own members and inherited ones were checked)',
        suggestion: suggestMember(list, owner, member),
      }
    }
    return { symbol, ok: false, reason: 'could not parse identifier (use Class or Class.member)' }
  }

  function suggest(list, name) {
    const lower = name.toLowerCase()
    const candidates = []
    for (const r of list) {
      for (const k of Object.keys(r.index.classes)) {
        if (k.toLowerCase().includes(lower) || lower.includes(k.toLowerCase())) candidates.push(k)
        if (candidates.length > 8) break
      }
      for (const owner of ['@GlobalScope', '@GDScript']) {
        for (const [, memberName] of r.index.anchors[owner] || []) {
          if (memberName.toLowerCase() === lower) candidates.push(owner + '.' + memberName)
          if (candidates.length > 12) break
        }
      }
    }
    return candidates.length > 0 ? [...new Set(candidates)].slice(0, 8) : null
  }

  function suggestMember(list, owner, member) {
    const lower = member.toLowerCase()
    const candidates = []
    for (const r of list) {
      const resolved = resolveClass(r, owner)
      if (!resolved) continue
      for (const [kind, memberName] of r.index.anchors[resolved.name] || []) {
        if (memberName.toLowerCase().includes(lower) || lower.includes(memberName.toLowerCase())) {
          candidates.push(memberName + ' (' + kind + ')')
        }
        if (candidates.length > 8) break
      }
    }
    return candidates.length > 0 ? [...new Set(candidates)].slice(0, 8) : null
  }

  // Identifiers worth checking in a code snippet: `Class.member` pairs and
  // bare PascalCase class names.
  //
  // A bare token that merely appears as the RIGHT-hand side of a pair is never
  // re-checked as a class: `Input.is_action_pressed` must not make the checker
  // ask whether the class `is_action_pressed` exists. The owner names of pairs
  // stay eligible as bare classes, so `extends CharacterBody2D` is still
  // validated even when the same file contains `CharacterBody2D.teleport_to()`.
  function extractSymbols(code) {
    const out = new Set()
    const memberNames = new Set()
    const text = String(code)
    for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const owner = m[1]
      if (/^(self|super|true|false|null|var|func|class|enum|const|return|if|else|for|while|match|and|or|not|await|signal|static|extends|breakpoint|preload|load|print|get|set|typeof|is|in|as|pass|break|continue|yield|emit|instance|int|float|str|bool|Array|Dictionary|Callable)$/.test(owner)) continue
      out.add(owner + '.' + m[2])
      if (m[2].length > 1) memberNames.add(m[2])
    }
    for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})\b/g)) {
      const name = m[1]
      if (memberNames.has(name)) continue
      if (/^(True|False|Null|None|Var|Func|Class|Enum|Const|Return|If|Else|For|While|Match|Static|Public|Private|Protected|Void|String|Int|Float|Bool|Var|Print|Load|Preload|New|Await|Signal|And|Or|Not|Self|Base|This|Get|Set|Override|Virtual|Abstract|Namespace|Using|Import)$/.test(name)) continue
      out.add(name)
    }
    return [...out]
  }

  for (const def of defs) {
    ctx.effect(function () {
      try {
        return tools.register(def)
      } catch (e) {
        log('warn', 'tool registration failed for ' + def.name + ': ' + String((e && e.message) || e))
        return function () {}
      }
    })
  }

  // ── system-prompt guidance ───────────────────────────────────────────────
  const systemPrompt = ctx.systemPrompt
  if (systemPrompt) {
    try {
      ctx.effect(function () {
        return systemPrompt.section({
          name: 'godot-docs:authority',
          order: 160,
          text: 'GODOT DOCUMENTATION (offline, authoritative, built in) - The godot-docs plugin SHIPS the official Godot documentation for this engine version inside its own package; these tools index those bundled pages and never read a local docs directory, so there is no docs path to configure or repair. Served by the godot_docs_* tools (godot_docs_search / godot_docs_class / godot_docs_member / godot_docs_find_member / godot_docs_get / godot_docs_code / godot_docs_conventions / godot_docs_project_search / godot_docs_project_settings / godot_docs_api_check / godot_docs_status). For ANY Godot API, class, node, method, signal, property, enum, enum value, node path, project setting or engine-concept question, consult these tools BEFORE answering from memory and before writing engine API calls: they describe the exact engine version this project uses, while your training data may describe Godot 3.x or an older 4.x. Cheap habits: godot_docs_search("move_and_slide") to find the page, godot_docs_class("CharacterBody2D") for the member map, enum values, ancestors and subclasses, godot_docs_member("CharacterBody2D","move_and_slide") for the exact signature/arguments/defaults (kind:enum lists every enum value), godot_docs_find_member("signal:body_entered") when you know the member but not its owner, godot_docs_code("tween position") for a canonical sample to adapt, godot_docs_conventions("naming") for the official style rules, godot_docs_project_search("velocity") for how this project already uses it, godot_docs_project_settings(setting="physics/2d/default_gravity") before writing a project setting, and godot_docs_api_check(symbols=[...]) or code=<GDScript> or paths=[<project dir>] to validate scripts AND .tscn/.tres scenes before handing code to the user. Quote the doc path (e.g. classes/class_characterbody2d) plus the line number when you rely on a fact, and say so when the docs do not cover something instead of inventing an API. / 中文：本插件已内置 Godot 官方文档的离线索引（文档随插件包分发，不读取本地路径），由 godot_docs_* 工具提供。凡涉及 Godot 的 API、类、节点、方法、信号、属性、枚举及其取值、节点路径、项目设置或引擎概念，请先用这些工具核对再回答或写引擎调用：它们对应当前项目的引擎版本，而你的记忆可能停留在 Godot 3.x。常用：godot_docs_search 找页面、godot_docs_class 看成员表/枚举取值/祖先与子类、godot_docs_member 看精确签名与默认值、godot_docs_find_member 由成员名反查所属类、godot_docs_code 取官方示例、godot_docs_conventions 查官方规范、godot_docs_project_search 看本项目既有用法、godot_docs_project_settings 写项目设置前先核对键名、godot_docs_api_check 校验脚本与 .tscn/.tres 场景。引用时给出文档路径（如 classes/class_characterbody2d）与行号；文档没有覆盖的内容要说明，不要臆造 API。',
        })
      })
      ctx.effect(function () {
        return systemPrompt.section({
          name: 'godot-docs:conventions',
          order: 162,
          text: 'GODOT CONVENTIONS (write idiomatic engine code, not transplanted habits) - The official Godot conventions for the engine version in use are part of this docs tree, so look them up instead of applying another engine\'s habits or remembered advice. Call godot_docs_conventions(topic=...) first: topics cover "gdscript-style" (naming, code order, formatting), "static-typing", "exports", "documentation-comments", "warning-system", "project-organization", "scene-organization", "autoloads", "signals", "logic-vs-data", "node-alternatives", "resources", "idle-vs-physics", "pausing-games", "shaders-style", "file-paths", "i18n", "performance", "thread-safe-apis", "csharp-style", "csharp-differences", "editor-plugins", "how-to-read-api" and more, and each answer gives the page path to read with godot_docs_get. Rules of thumb the docs establish: follow the GDScript style guide (snake_case functions/variables, PascalCase classes, SCREAMING_SNAKE constants, leading-underscore for virtual callbacks), prefer static types and typed arrays, expose tunables with @export instead of hardcoding, connect signals rather than polling, keep node trees shallow and split behaviour into scenes, use %UniqueName instead of long node paths, avoid autoloads as a dumping ground, write to user:// rather than res:// at runtime, keep translatable text in tr() without concatenation, hand work back to the main thread instead of calling arbitrary engine APIs from threads, and do not ignore engine warnings. Before handing Godot code to the user, run godot_docs_api_check(symbols=[...]) or code=<GDScript> (or paths=[<project dir>] for a whole project) to catch invented, renamed or Godot-3-era API, and use godot_docs_project_search(pattern=...) to see how the API is already used in this project before changing it. If a search result carries "convention_topic", it is a conventions page: read it before writing that kind of code. / 中文：Godot 官方开发规范就在这份文档树里（GDScript 风格指南、项目/场景组织、静态类型、@export、文档注释、警告系统、单例取舍、信号用法、C# 风格与 API 差异、着色器风格、文件路径、i18n、性能、线程安全、编辑器插件等）。写或审查 Godot 代码前先调 godot_docs_conventions(topic=...)（如 "naming"、"style"、"scene organization"、"static typing"、"autoloads"、"warnings"、"performance"、"i18n"），它会给出权威页面路径，再用 godot_docs_get 读。文档确立的要点：遵循 GDScript 风格指南（函数/变量 snake_case、类 PascalCase、常量 SCREAMING_SNAKE、虚回调以下划线开头）、优先静态类型与类型化数组、可调参数用 @export 而不是硬编码、用信号而不是轮询、保持节点树扁平并把行为拆进场景、用 %UniqueName 代替长节点路径、不要把 autoload 当万能垃圾桶、运行时写入 user:// 而非 res://、可翻译文本用 tr() 且不要拼接、耗时工作交回主线程而不是在线程里随意调引擎 API、不要无视引擎警告。交付代码前用 godot_docs_api_check 校验（整项目用 paths=[目录]），并用 godot_docs_project_search 先看本项目里该 API 的既有用法。搜索结果带 convention_topic 的即为规范页面，写这类代码前先读它。',
        })
      })
    } catch (e) {
      log('warn', 'system prompt wiring skipped: ' + String((e && e.message) || e))
    }
  }

  // Warm the index in the background so the first tool call is not the one
  // paying for the scan. `timer` is optional and only reachable through
  // `ctx.get` (see optionalService); its helper is `timeout(callback, delay)`.
  // Failures are reported through godot_docs_status.
  try {
    const timer = optionalService('timer')
    if (timer && typeof timer.timeout === 'function') {
      timer.timeout(() => {
        try { ensureRoots() } catch (e) {}
      }, 1500)
    }
  } catch (e) {}

  log('info', `v${PKG_VERSION} ready (docs index version ${INDEX_VERSION})`)
}
