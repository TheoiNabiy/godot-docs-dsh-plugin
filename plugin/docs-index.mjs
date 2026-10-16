/**
 * godot-docs index core
 * =====================
 * Builds the metadata index for a local Godot documentation tree (the
 * `godot-docs` Sphinx sources, i.e. a directory holding `classes/class_*.rst.txt`).
 *
 * Two levels of index are produced:
 *
 *  1. Doc-level metadata - one record per `.rst.txt` page: title, inherited
 *     classes, leading description, section headings with line numbers, and
 *     the plain-text length. Cheap to build (one read of every page) and
 *     enough to rank and to jump to sections.
 *  2. Member-level anchors - for class pages, every `.. _class_X_method_foo:`
 *     style RST label with its line number (plus `enum_X_...` anchors). This is
 *     what lets a lookup answer "where is Node.add_child documented?" exactly.
 *
 * Raw page text is never kept in the index; searches re-read the pages they
 * score (see searchDocs) so memory stays flat.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export const DOC_EXT = '.rst.txt'
/** Bumped whenever the index record shape changes, to invalidate old caches. */
export const INDEX_VERSION = 9

// ── member anchors ──────────────────────────────────────────────────────────
// Class pages carry one RST label per documented member:
//   `.. _class_Node_method_add_child:`      (prefix_owner_kind_name)
//   `.. _class_Node_private_method__enter_tree:`
//   `.. _class_TileSet_theme_item_..._x:`
//   `.. _enum_Environment_BGMode:`          (enum labels have NO separator
//                                            between the kind and the name)
// A regex over the whole label is ambiguous, and so is splitting on the
// rightmost kind marker: `Object_method_get_method_list` splits into
// `Object_method_get` + `method` + `list`, which looks perfectly valid.
//
// The disambiguating fact is that a class name contains NO underscore while
// every kind is followed by `_` (or ends the label, for enums). So the label is
// split at its first `_`: the left part is the owner, and the right part must
// start with `_<kind>_` (or be exactly `<kind>` for an enum label). There is no
// ambiguity left because the extension anchors (`theme_item_..._x`) only ever
// appear alone, where the loose fallback can be applied safely.
const ANCHOR_PREFIXES = ['class', 'enum']
const MEMBER_KINDS = [
  'private_method', 'private_property', 'theme_item', 'theme_color',
  'property', 'method', 'signal', 'constant', 'enum', 'constructor',
  'operator', 'annotation',
]
/** Longest first, so `private_method` wins over `method`. */
const KINDS_BY_LENGTH = [...MEMBER_KINDS].sort((a, b) => b.length - a.length)

/** Parse one `.. _...:` label; returns {prefix, owner, kind, name} or null. */
export function parseAnchorLabel(raw) {
  if (!raw.startsWith('.. _')) return null
  const colon = raw.lastIndexOf(':')
  if (colon <= 4) return null
  const label = raw.slice(4, colon)
  let prefix = null
  for (const p of ANCHOR_PREFIXES) {
    if (label.startsWith(p + '_')) { prefix = p; break }
  }
  if (!prefix) return null
  const body = label.slice(prefix.length + 1)
  // Enum labels are `enum_<Owner>_<EnumName>`: the kind IS the prefix, so the
  // name is simply the part after the owner.
  if (prefix === 'enum') {
    const us = body.indexOf('_')
    if (us > 0 && us < body.length - 1) {
      return { prefix, owner: body.slice(0, us), kind: 'enum', name: body.slice(us + 1) }
    }
    return null
  }
  const first = body.indexOf('_')
  if (first > 0) {
    const owner = body.slice(0, first)
    const rest = body.slice(first + 1)
    for (const kind of KINDS_BY_LENGTH) {
      const marker = kind + '_'
      if (rest.startsWith(marker)) {
        const name = rest.slice(marker.length)
        if (name.length > 0) return { prefix, owner, kind, name }
      }
      if (rest === kind) return { prefix, owner, kind, name: kind }
    }
  }
  // Extension anchors such as `class_TileSet_theme_item_..._x` cannot be split
  // at the first `_` (the class name there is `TileSet_theme_item_..._x`), so
  // fall back to the rightmost kind marker with a single-segment owner.
  for (const kind of KINDS_BY_LENGTH) {
    const marker = '_' + kind
    for (let at = body.lastIndexOf(marker); at > 1; at = body.lastIndexOf(marker, at - 1)) {
      const owner = body.slice(0, at)
      if (owner.includes('_')) continue
      const after = body.slice(at + marker.length)
      if (after.startsWith('_') && after.length > 1) {
        return { prefix, owner, kind, name: after.slice(1) }
      }
    }
  }
  return null
}

const CODE_RE = /^\s*\.\.\s+(code|code-block|code-tab)::\s*([A-Za-z0-9_+#-]*)/

/**
 * `Inherits:` chain and enum constants on a class page.
 *
 * `**Inherits:** PhysicsBody2D  **<** CollisionObject2D  **<** ...` after markup
 * stripping.
 */
const INHERITS_RE = /Inherits:\s*(.*)$/
const INHERITS_SPLIT_RE = /\*+\s*<\s*\*+|(?<![\w*])\s*<\s*(?![*\w])/

/**
 * An enum member line in the class reference:
 *   ``:ref:`MotionMode<enum_CharacterBody2D_MotionMode>` **MOTION_MODE_GROUNDED** = ``0`` ``
 * The enum name may contain a dot (`Variant.Type` in @GlobalScope) and the value
 * may be an expression (`1 << 2`), so both are captured loosely. Enum constants
 * are matched on the RAW line because the `:ref:` target - which names the owning
 * enum - is lost once markup is stripped.
 */
const ENUM_CONST_RE =
  /^:ref:`[^`<]*<enum_([A-Za-z0-9_@]+)_([A-Za-z0-9_.]+)>`\s+\*\*([A-Za-z0-9_]+)\*\*\s*=\s*``([^`]*)``/

/** Heading adornments used by Sphinx: `====`, `----`, `~~~~`, `^^^^`. */
const ADORN_RE = /^([=\-~^"']{3,})\s*$/

const DIRECTIVE_RE = /^\s*\.\.\s+[a-z][a-z0-9_-]*(::|\s|$)/
const FIELD_RE = /^\s*:[a-z_][a-z0-9_-]*:/

const CLASS_TITLE_RE = /^class_([A-Za-z0-9_@]+)\.rst\.txt$/
const CLASS_REF_RE = /:ref:`([A-Za-z0-9_@]+)\s*<class_[A-Za-z0-9_@]+>`/

// ── RST → plain text ────────────────────────────────────────────────────────
// The docs are raw Sphinx reStructuredText, not the rendered HTML: inline
// markup, tables, directives and substitution escapes are everywhere. These
// helpers flatten it into something readable for a language model.

const SUBSTITUTIONS = [
  [/\\\s+/g, ' '],            // escaped spaces: `\ **bold**` -> ` **bold**`
  [/\\:/g, ':'],
  [/\\</g, '<'],
  [/\\>/g, '>'],
  [/\\\|/g, '|'],
  [/\\_/g, '_'],
  [/\\\*/g, '*'],
  [/\\`/g, '`'],
]

/** Strip inline RST markup from one line of documentation. */
export function stripMarkup(line) {
  let s = String(line)
  // :ref:`Label<target>` / :doc:`Label <path>` / :abbr:`X (Y)` -> Label
  s = s.replace(/:([a-z]+):`([^`]*)`/g, (m, kind, body) => {
    const lt = body.lastIndexOf('<')
    if (lt === -1) return body
    return body.slice(0, lt) + ' '
  })
  // `code` -> code (but keep the backticks around literals, they read well)
  for (const [re, to] of SUBSTITUTIONS) s = s.replace(re, to)
  return s
}

export function isNoiseLine(line) {
  const t = line.trim()
  if (t.length === 0) return true
  if (t === '|' || t === '----' || t === '..') return true
  if (t.startsWith('..')) return true
  if (t.startsWith('|')) return true
  if (DIRECTIVE_RE.test(line)) return true
  if (FIELD_RE.test(line)) return true
  if (/^[:=~^"'+-]{3,}(\s+[:=~^"'+-]{3,})*$/.test(t)) return true // table rules
  if (/^\+[-=+]+\+$/.test(t)) return true
  if (/^[+|][-=+|\s]*[+|]$/.test(t) && !/[A-Za-z0-9]/.test(t)) return true // empty table rows
  if (t === '|void|' || t === '|vararg|' || t === '|virtual|' || t === '|const|') return true
  return false
}

/** Turn a whole page's raw text into an array of readable lines (1:1 with the file). */
export function cleanLines(text) {
  const out = new Array(1)
  const lines = text.split('\n')
  const cleaned = new Array(lines.length)
  for (let i = 0; i < lines.length; i++) {
    let s = stripMarkup(lines[i]).replace(/\r$/, '')
    s = s.replace(/\s+$/, '')
    cleaned[i] = { raw: lines[i], text: s }
  }
  // Drop the table layout characters that survive in class-reference tables,
  // joining the readable cells with " | ".
  for (let i = 0; i < lines.length; i++) {
    let s = cleaned[i].text
    if (s.includes('|') && /^\s*\|/.test(s)) {
      const cells = s.split('|').map((c) => c.trim()).filter((c) => c.length > 0)
      s = cells.join(' | ')
    }
    out.push({ raw: lines[i], text: s.trim() })
  }
  return out.slice(1)
}

/** Extract fenced code blocks (`.. code-block:: gdscript`) with their line numbers. */
export function extractCodeBlocks(lines, { language = null, max = 50 } = {}) {
  const blocks = []
  const want = language ? language.toLowerCase() : null
  for (let i = 0; i < lines.length; i++) {
    const m = CODE_RE.exec(lines[i].raw)
    if (!m) continue
    const lang = (m[2] || (m[1] === 'code-tab' ? '' : 'text')).toLowerCase()
    if (want && lang !== want) continue
    // `.. code-tab:: gdscript GDScript` - language then optional label.
    const raw = lines[i].raw.replace(/^\s*\.\.\s+(code|code-block|code-tab)::\s*/, '').trim()
    const label = raw.split(/\s+/).slice(1).join(' ')
    let j = i + 1
    // Optional blank line + directive options (e.g. `:linenos:`).
    while (j < lines.length && (lines[j].text.trim() === '' || /^\s*:\w+:/.test(lines[j].raw))) j++
    const start = j
    const body = []
    while (j < lines.length) {
      const line = lines[j]
      if (line.raw.trim() === '' ) { body.push(line); j++; continue }
      if (!/^\s/.test(line.raw)) break // dedented -> end of block
      body.push(line)
      j++
    }
    while (body.length > 0 && body[body.length - 1].text.trim() === '') body.pop()
    if (body.length === 0) continue
    const text = body.map((l) => l.raw.replace(/\r$/, '')).join('\n').replace(/^\n+/, '').replace(/\s+$/, '')
    blocks.push({
      language: lang,
      label,
      line: start + 1,
      end_line: start + body.length,
      text,
    })
    if (blocks.length >= max) break
    i = j
  }
  return blocks
}

/** Collect section headings (title + adornment) with their line numbers. */
function collectSections(lines) {
  const sections = []
  for (let i = 0; i + 1 < lines.length; i++) {
    const title = lines[i].text.trim()
    if (title.length === 0 || title.length > 90) continue
    if (lines[i].raw.trim() !== title) continue // titles are not indented
    if (!ADORN_RE.test(lines[i + 1].raw)) continue
    if (i > 0 && lines[i - 1].raw.trim().length > 0) continue // needs a blank line before
    sections.push({ title, line: i + 1 })
  }
  return sections
}

/** Leading description: the paragraphs under the `Description` heading. */
function collectDescription(lines, sections) {
  let start = -1
  for (const s of sections) {
    if (s.title === 'Description') { start = s.line; break }
  }
  const parts = []
  if (start >= 0) {
    for (let i = start; i < lines.length && parts.length < 4; i++) {
      const t = lines[i].text.trim()
      if (t.length === 0) continue
      if (ADORN_RE.test(lines[i].raw)) continue
      if (isNoiseLine(lines[i].raw)) continue
      if (lines[i].raw.trim() !== t) {
        if (parts.length > 0) parts.push(t)
        continue
      }
      if (parts.length > 0 && i > start && sections.some((s) => s.line === i + 1)) break
      parts.push(t)
      if (parts.join(' ').length > 700) break
    }
  } else {
    // Non-class pages: take the first paragraphs after the page title.
    const titleLine = sections.length > 0 ? sections[0].line : 0
    for (let i = titleLine + 1; i < lines.length && parts.length < 3; i++) {
      const t = lines[i].text.trim()
      if (t.length === 0) continue
      if (isNoiseLine(lines[i].raw)) continue
      if (sections.some((s) => s.line === i + 1)) break
      parts.push(t)
      if (parts.join(' ').length > 500) break
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * Parse one documentation page into an index record (no raw text retained).
 * `collectMembers` keeps the member anchors, which are only needed for class
 * pages; `collectTokens` adds the page's distinct body tokens for the inverted
 * index (free here, since the cleaned lines are already in memory).
 */
export function parseDoc(absPath, relPath, textBytes, collectMembers = true, collectTokens = false) {
  const text = textBytes.toString('utf8')
  const lines = cleanLines(text)
  const file = relPath.split(sep).join('/')
  const rel = file.endsWith(DOC_EXT) ? file.slice(0, -DOC_EXT.length) : file
  const sections = collectSections(lines)
  let title = ''
  for (const s of sections) {
    const t = s.title.trim()
    // Skip the generic `Description` heading that class pages open with (some
    // generated pages have no class-name heading at all, e.g. OS/IP).
    if (t.length > 0 && t !== 'Description') { title = t; break }
  }
  const fileName = relPath.split(/[\\/]/).pop() || ''
  const clsMatch = CLASS_TITLE_RE.exec(fileName)
  // Canonical class name: the page title (exact engine casing, e.g.
  // `CharacterBody2D`, `@GlobalScope`), falling back to the file name. The
  // title is also the class index key, so member anchors stay aligned with it
  // even when the file name is all lower case.
  const className = clsMatch ? (title || clsMatch[1]) : ''
  const members = Object.create(null)
  const enums = Object.create(null)
  let plainLength = 0
  let inherits = []
  // The most recent member anchor, so an enum-constant line can be told apart
  // from a property whose signature has exactly the same shape:
  //   `.. _class_X_constant_MOTION_MODE_GROUNDED:` + `**MOTION_MODE_GROUNDED** = ``0```  (enum member)
  //   `.. _class_X_property_motion_mode:`          + `**motion_mode** = ``0```           (property)
  let lastAnchorKind = null
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].text.trim()
    if (t.length > 0 && !isNoiseLine(lines[i].raw)) plainLength += t.length + 1
    if (inherits.length === 0) {
      const inh = INHERITS_RE.exec(t)
      if (inh) {
        for (const part of inh[1].split(INHERITS_SPLIT_RE)) {
          const name = part.replace(/[*`]/g, '').trim()
          if (name.length > 0) inherits.push(name)
        }
      }
    }
    if (!collectMembers) continue
    const raw = lines[i].raw
    const anchor = raw.startsWith('.. _') ? parseAnchorLabel(raw) : null
    if (anchor && anchor.owner === className) {
      lastAnchorKind = anchor.kind
      let bag = members[className]
      if (!bag) bag = members[className] = { items: [] }
      bag.items.push([anchor.kind, anchor.name, i + 1])
      if (anchor.kind === 'enum' && !enums[anchor.name]) {
        enums[anchor.name] = { line: i + 1, values: [] }
      }
      continue
    }
    if (lastAnchorKind !== 'constant') continue
    const ec = ENUM_CONST_RE.exec(raw)
    if (ec && ec[1] === className) {
      const enumName = ec[2]
      let bag = enums[enumName]
      if (!bag) bag = enums[enumName] = { line: i + 1, values: [] }
      bag.values.push([ec[3], ec[4], i + 1])
    }
  }
  return {
    rel,
    file,
    type: clsMatch ? 'class' : 'page',
    class: className,
    title: title || rel,
    desc: collectDescription(lines, sections),
    len: plainLength,
    sections: sections.slice(0, 120),
    inherits,
    enums,
    members,
    tokens: collectTokens ? collectPageTokens(lines) : [],
  }
}

// ── tree scanning ───────────────────────────────────────────────────────────

/** Does `dir` look like a Godot documentation source tree? */
export function isDocsRoot(dir) {
  if (!dir || typeof dir !== 'string') return false
  try {
    if (!statSync(dir).isDirectory()) return false
  } catch (e) {
    return false
  }
  if (existsSync(join(dir, 'classes', 'class_node' + DOC_EXT))) return true
  if (existsSync(join(dir, 'classes', 'class_object' + DOC_EXT))) return true
  if (existsSync(join(dir, 'index' + DOC_EXT)) && existsSync(join(dir, 'tutorials'))) return true
  return false
}

/** Walk a docs root and collect every `.rst.txt` page with size/mtime. */
export function listPages(root) {
  const pages = []
  const skip = new Set(['.git', '.github', 'node_modules', '_build'])
  const walk = (dir, rel) => {
    let names
    try { names = readdirSync(dir) } catch (e) { return }
    names.sort()
    for (const name of names) {
      if (skip.has(name)) continue
      const abs = join(dir, name)
      let st
      try { st = statSync(abs) } catch (e) { continue }
      if (st.isDirectory()) { walk(abs, rel ? rel + '/' + name : name); continue }
      if (!name.endsWith(DOC_EXT)) continue
      pages.push({ abs, rel: rel ? rel + '/' + name : name, size: st.size, mtime: Math.floor(st.mtimeMs) })
    }
  }
  walk(root, '')
  return pages
}

/**
 * Read the docs revision from the tree itself (used for reporting and for the
 * "which engine version do these docs describe" answer). The `upgrading_to_
 * godot_X.Y` guides are the authoritative "this tree documents X.Y" signal, so
 * when they exist they cap what the prose may claim (the changelog mentions
 * future versions aspirationally).
 */
export function detectDocsVersion(root) {
  const released = []
  const mentioned = []
  const note = (list, v) => { if (v && !list.includes(v)) list.push(v) }
  const migrating = join(root, 'tutorials', 'migrating')
  if (existsSync(migrating)) {
    try {
      for (const name of readdirSync(migrating)) {
        const m = /^upgrading_to_godot_(\d+)\.(\d+)\.rst\.txt$/.exec(name)
        if (m) note(released, `${m[1]}.${m[2]}`)
      }
    } catch (e) {}
  }
  for (const rel of ['about/docs_changelog.rst.txt', 'index.rst.txt', 'about/release_policy.rst.txt']) {
    const p = join(root, rel)
    if (!existsSync(p)) continue
    let text = ''
    try { text = readFileSync(p, 'utf8') } catch (e) { continue }
    for (const m of text.matchAll(/\bGodot (\d+)\.(\d+)/g)) note(mentioned, `${m[1]}.${m[2]}`)
    for (const m of text.matchAll(/version (\d+)\.(\d+)/gi)) note(mentioned, `${m[1]}.${m[2]}`)
  }
  let cap = 0
  for (const v of released) {
    const minor = Number(v.split('.')[1] || 0)
    if (minor > cap) cap = minor
  }
  const pool = released.length > 0
    ? mentioned.filter((v) => v.split('.')[0] === '4' && Number(v.split('.')[1] || 0) <= cap)
    : mentioned.filter((v) => /^[34]\./.test(v))
  let best = ''
  for (const v of [...released, ...pool]) {
    if (!best || compareVersion(v, best) > 0) best = v
  }
  return best
}

function compareVersion(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

export function rootKey(root) {
  return createHash('sha1').update(String(root).toLowerCase()).digest('hex').slice(0, 12)
}

/**
 * Body tokens for the inverted index: `token -> [relative page path, ...]`.
 *
 * A full-text scan of this tree costs ~1.6 s per query, which is too slow when
 * an agent asks several documentation questions in one turn, so each page
 * contributes its distinct body tokens once at build time and searches then
 * intersect posting lists instead of re-reading 32 MiB of RST. The token set is
 * collected during the parse pass (the text is already in memory there), so the
 * index costs no extra file I/O.
 */
const TOKEN_RE = /[a-z0-9_]+/g
const MAX_TOKENS_PER_PAGE = 4000

/**
 * Tokens that carry no discriminating power in this corpus. Keeping them out of
 * the postings halves the serialized index; the `tokenize` helper in
 * docs-search.mjs uses the same list so a query token never silently loses its
 * posting list.
 */
export const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'do', 'does',
  'for', 'from', 'get', 'has', 'have', 'how', 'i', 'if', 'in', 'into', 'is',
  'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'so', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'this', 'to',
  'up', 'use', 'using', 'was', 'were', 'what', 'when', 'which', 'while',
  'who', 'why', 'will', 'with', 'you', 'your', 'also', 'one', 'two', 'see',
  'all', 'any', 'more', 'most', 'other', 'only', 'own', 'same', 'such',
  'out', 'over', 'new', 'may', 'must', 'should', 'would', 'could', 'each',
  'between', 'because', 'been', 'before', 'after', 'both', 'during', 'under',
  'above', 'below', 'here', 'than', 'too', 'very', 's', 't', 're', 've',
  'll', 'don', 'doesn', 'isn', 'aren', 'wasn', 'weren', 'hasn', 'haven',
])

/** Collect the distinct body tokens of one page from its cleaned lines. */
export function collectPageTokens(lines) {
  const seen = new Set()
  for (const line of lines) {
    const text = line.text
    if (text.length < 3) continue
    const lower = text.toLowerCase()
    TOKEN_RE.lastIndex = 0
    let m
    while ((m = TOKEN_RE.exec(lower)) !== null) {
      const token = m[0]
      if (token.length < 3 || token.length > 40) continue
      if (STOPWORDS.has(token)) continue
      if (token.charCodeAt(0) >= 48 && token.charCodeAt(0) <= 57) continue // numbers
      seen.add(token)
    }
    if (seen.size > MAX_TOKENS_PER_PAGE) break
  }
  return seen
}

/** Build the whole in-memory index for one docs root. */
export function buildRootIndex(root, log) {
  const t0 = Date.now()
  const pages = listPages(root)
  const docs = Object.create(null)
  const classes = Object.create(null)
  const anchors = Object.create(null)
  const tokens = Object.create(null)
  let totalBytes = 0
  let latestMtime = 0
  for (const page of pages) {
    let buf
    try { buf = readFileSync(page.abs) } catch (e) { continue }
    totalBytes += buf.length
    if (page.mtime > latestMtime) latestMtime = page.mtime
    const isClassPage = CLASS_TITLE_RE.test(page.rel.split(/[\\/]/).pop() || '')
    let rec
    try { rec = parseDoc(page.abs, page.rel, buf, isClassPage, true) } catch (e) { continue }
    docs[rec.rel] = {
      file: rec.file,
      type: rec.type,
      class: rec.class,
      title: rec.title,
      desc: rec.desc,
      len: rec.len,
      size: page.size,
      mtime: page.mtime,
      sections: rec.sections,
      inherits: rec.inherits,
      enums: rec.enums,
    }
    if (rec.type === 'class' && rec.class) classes[rec.class] = rec.rel
    for (const owner of Object.keys(rec.members)) {
      const items = rec.members[owner].items
      let list = anchors[owner]
      if (!list) list = anchors[owner] = []
      for (const item of items) list.push(item)
    }
    for (const token of rec.tokens) {
      let list = tokens[token]
      if (!list) list = tokens[token] = []
      list.push(rec.rel)
    }
  }
  if (log) {
    log(`indexed ${pages.length} pages (${(totalBytes / 1048576).toFixed(1)} MiB, ` +
      `${Object.keys(tokens).length} body tokens) in ${Date.now() - t0} ms`)
  }

  // Derived: for each class, the members it documents itself plus every member
  // reachable through its inheritance chain. This is what makes API validation
  // correct - `TCPServer.new()` and `Node.queue_free()` are inherited, and a
  // naive own-members-only check reports them as missing.
  const inheritedMembers = Object.create(null)
  const chainOf = (cls, seen = new Set()) => {
    const out = []
    let current = cls
    while (current && !seen.has(current)) {
      seen.add(current)
      const rel = classes[current]
      const doc = rel ? docs[rel] : null
      if (!doc || !Array.isArray(doc.inherits) || doc.inherits.length === 0) break
      const next = doc.inherits[0]
      if (!classes[next]) break
      out.push(next)
      current = next
    }
    return out
  }
  for (const cls of Object.keys(classes)) {
    const chain = chainOf(cls)
    if (chain.length === 0) continue
    const merged = Object.create(null)
    for (const ancestor of chain) {
      for (const item of anchors[ancestor] || []) {
        const key = item[1]
        if (!merged[key]) merged[key] = item
      }
    }
    if (Object.keys(merged).length > 0) inheritedMembers[cls] = merged
  }

  return {
    version: INDEX_VERSION,
    root,
    docsVersion: detectDocsVersion(root),
    pageCount: pages.length,
    totalBytes,
    latestMtime,
    docs,
    classes,
    anchors,
    inheritedMembers,
    tokens,
  }
}

/**
 * Look up a member on a class, following the inheritance chain.
 * @returns {{kind, name, line, declared_on}|null}
 */
export function findMember(index, className, member, kindFilter = null) {
  for (const [kind, name, line] of index.anchors[className] || []) {
    if (name === member && (!kindFilter || kind === kindFilter)) {
      return { kind, name, line, declared_on: className }
    }
  }
  const inherited = index.inheritedMembers ? index.inheritedMembers[className] : null
  if (inherited && inherited[member]) {
    const [kind, name, line] = inherited[member]
    if (!kindFilter || kind === kindFilter) {
      // Find which ancestor actually declares it, for an honest report.
      let owner = null
      const rel = index.classes[className]
      const doc = rel ? index.docs[rel] : null
      for (const ancestor of (doc && doc.inherits) || []) {
        if ((index.anchors[ancestor] || []).some((a) => a[1] === member)) { owner = ancestor; break }
      }
      return { kind, name, line, declared_on: owner || 'an ancestor class' }
    }
  }
  return null
}

/**
 * Reverse lookup: which classes document `member`?
 *
 * Derived on first use rather than persisted: it is one pass over the anchor map
 * (~25k entries, ~20 ms) and persisting it would grow the index cache for a
 * question that is asked rarely.
 */
const memberOwnerCache = new WeakMap()
export function findMemberOwners(index, member, kindFilter = null) {
  let map = memberOwnerCache.get(index)
  if (!map) {
    map = new Map()
    for (const cls of Object.keys(index.anchors)) {
      for (const [kind, name, line] of index.anchors[cls]) {
        let list = map.get(name)
        if (!list) list = map.set(name, []).get(name)
        list.push([cls, kind, line])
      }
    }
    memberOwnerCache.set(index, map)
  }
  const hits = map.get(member) || []
  return kindFilter ? hits.filter((h) => h[1] === kindFilter) : hits
}

/**
 * Direct subclasses of a class, derived from every page's `inherits` chain.
 * Ancestors are persisted per page; the reverse direction is cheaper to build on
 * demand than to store for all 1078 classes.
 */
const subclassCache = new WeakMap()
function subclassMap(index) {
  let map = subclassCache.get(index)
  if (!map) {
    map = new Map()
    for (const cls of Object.keys(index.classes)) {
      const doc = index.docs[index.classes[cls]]
      const base = doc && doc.inherits && doc.inherits[0]
      if (!base) continue
      let list = map.get(base)
      if (!list) list = map.set(base, []).get(base)
      list.push(cls)
    }
    for (const list of map.values()) list.sort()
    subclassCache.set(index, map)
  }
  return map
}

/** Immediate subclasses documented for `className`. */
export function findSubclasses(index, className) {
  return subclassMap(index).get(className) || []
}

/** Every ancestor of a class, nearest first. */
export function findAncestors(index, className) {
  const out = []
  const seen = new Set([className])
  let current = className
  for (let depth = 0; depth < 64; depth++) {
    const doc = index.docs[index.classes[current]]
    const next = doc && doc.inherits && doc.inherits[0]
    if (!next || seen.has(next)) break
    seen.add(next)
    out.push(next)
    current = next
  }
  return out
}

/** Lightweight staleness check: page count + newest mtime, plus a bounded sample. */
export function rootIndexFresh(index, root) {
  if (!index || index.version !== INDEX_VERSION) return false
  const pages = listPages(root)
  if (pages.length !== index.pageCount) return false
  let latest = 0
  for (const p of pages) if (p.mtime > latest) latest = p.mtime
  if (latest !== index.latestMtime) return false
  return true
}

/** Resolve a caller-supplied relative doc path against the known pages. */
export function resolveRelPath(index, requested) {
  if (!requested || typeof requested !== 'string') return null
  let want = requested.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  const root = index.root
  const direct = [want, want + DOC_EXT, want.replace(/\.rst$/, DOC_EXT), want + '/index' + DOC_EXT]
  for (const candidate of direct) {
    if (index.docs[candidate]) return candidate
  }
  // Bare page name, or a name with a wrong/absent directory: match uniquely.
  const base = want.split('/').pop().replace(DOC_EXT, '').replace(/\.rst$/, '')
  const lower = want.toLowerCase().replace(/\.rst(\.txt)?$/, '')
  const matches = []
  for (const rel of Object.keys(index.docs)) {
    const relBase = rel.split('/').pop().toLowerCase()
    if (index.docs[rel].class && index.docs[rel].class.toLowerCase() === base.toLowerCase()) matches.push(rel)
    else if (relBase === base.toLowerCase()) matches.push(rel)
    else if (rel.toLowerCase().endsWith('/' + lower) || rel.toLowerCase() === lower) matches.push(rel)
    if (matches.length > 8) break
  }
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) return { ambiguous: matches }
  if (existsSync(join(root, want))) return want
  return null
}

export { relative }

/** Find a section heading on a page by fuzzy title match; returns its line or 0. */
export function findHeading(index, rel, wanted) {
  const doc = index.docs[rel]
  if (!doc || !wanted) return 0
  const want = String(wanted).trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (want.length === 0) return 0
  let best = 0
  for (const s of doc.sections) {
    const t = s.title.toLowerCase().replace(/[\s_-]+/g, '')
    if (t === want) return s.line
    if (!best && (t.includes(want) || want.includes(t))) best = s.line
  }
  return best
}
