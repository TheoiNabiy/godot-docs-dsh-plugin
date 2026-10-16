/**
 * godot-docs search
 * =================
 * Ranked full-text search over the indexed documentation pages, plus the
 * excerpt/snippet helpers the tools return.
 *
 * Design notes:
 *  - Scoring is a small BM25-flavoured token overlap. Page text is re-read at
 *    search time (never cached) so memory stays flat; a full scan of the
 *    1600-page Godot tree costs a few hundred milliseconds.
 *  - Every hit carries `path#Lline-line` so the caller can jump straight to the
 *    documented paragraph, and a bounded excerpt keeps tool output small.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STOPWORDS, cleanLines, isNoiseLine } from './docs-index.mjs'

/**
 * Bounded cache of cleaned page text.
 *
 * A full scan re-reads and re-flattens ~32 MiB of RST, which costs ~2 s; the
 * agent typically issues several related queries per task, so the pages that
 * matter get reused. The cache is capped by total character count (an LRU
 * eviction order over insertion), which keeps memory flat on a 1600-page tree.
 */
const PAGE_CACHE_MAX_CHARS = 24 * 1024 * 1024
const pageCache = new Map()
let pageCacheChars = 0

function cleanedLines(file) {
  const cached = pageCache.get(file)
  if (cached) {
    // Refresh LRU position.
    pageCache.delete(file)
    pageCache.set(file, cached)
    return cached
  }
  let lines
  try {
    lines = cleanLines(readFileSync(file, 'utf8'))
  } catch (e) {
    return null
  }
  let chars = 0
  for (const l of lines) chars += l.text.length + 8
  if (chars <= PAGE_CACHE_MAX_CHARS) {
    pageCache.set(file, lines)
    pageCacheChars += chars
    while (pageCacheChars > PAGE_CACHE_MAX_CHARS && pageCache.size > 1) {
      const oldest = pageCache.keys().next().value
      const dropped = pageCache.get(oldest)
      let droppedChars = 0
      for (const l of dropped) droppedChars += l.text.length + 8
      pageCacheChars -= droppedChars
      pageCache.delete(oldest)
    }
  }
  return lines
}

/** Drop the page cache (used by tests and by an explicit index refresh). */
export function clearPageCache() {
  pageCache.clear()
  pageCacheChars = 0
}

let searchCounter = 0

/** Lowercased whole-page body text, memoised for the duration of one search. */
function pageBody(index, doc, searchId) {
  if (doc.__body && doc.__bodyId === searchId) return doc.__body
  const lines = cleanedLines(join(index.root, doc.file))
  const body = lines ? lines.map((l) => l.text.toLowerCase()).join('\n') : null
  doc.__body = body
  doc.__bodyId = searchId
  return body
}

/** Split a query into search tokens, keeping `snake_case` and `PascalCase` parts. */
export function tokenize(text) {
  const out = []
  const push = (t) => {
    if (t.length < 2) return
    if (STOPWORDS.has(t)) return
    if (!out.includes(t)) out.push(t)
  }
  for (const raw of String(text).toLowerCase().split(/[^a-z0-9_]+/)) {
    if (raw.length === 0) continue
    push(raw)
    if (raw.includes('_')) for (const part of raw.split('_')) push(part)
    // camelCase was already lowercased, so only split on the underscore case.
  }
  // A query may be `Node.add_child`, `Node::add_child` or `Node.add_child()`.
  for (const raw of String(text).split(/[^A-Za-z0-9_@]+/)) {
    if (raw.length >= 2) push(raw.toLowerCase())
  }
  return out
}
/** Count non-overlapping occurrences of `needle` in `hay`. */
function countOccurrences(hay, needle) {
  if (!needle) return 0
  let n = 0
  let i = 0
  for (;;) {
    const at = hay.indexOf(needle, i)
    if (at === -1) break
    n++
    i = at + needle.length
    if (n > 50) break
  }
  return n
}

function makeMatcher(token) {
  if (/^[a-z0-9_@]+$/.test(token)) {
    return { test: (s) => s.includes(token) }
  }
  let re
  try { re = new RegExp('\\b' + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i') } catch (e) { re = null }
  return re ? { test: (s) => re.test(s) } : { test: () => false }
}

/**
 * Pick the best excerpt window: the densest run of lines covering the query.
 *
 * Noise lines (RST anchors, directives, separators) are skipped as window
 * STARTS but never break a window, otherwise a member definition - which is
 * preceded by its anchor and a `.. rst-class::` line - could never anchor an
 * excerpt onto its own description.
 *
 * `preferLines` (member definitions and matching headings) are evaluated first
 * with the same scoring, so the scan can stop early on long pages without ever
 * losing the anchors that matter.
 */
function excerpt(lines, tokens, maxLines, maxChars, preferLines = []) {
  const window = 9
  const windowScore = (start) => {
    let score = 0
    let hits = 0
    for (let j = start; j < Math.min(lines.length, start + window); j++) {
      const l = lines[j].text.toLowerCase()
      if (l.length < 3) continue
      let local = 0
      for (const token of tokens) if (l.includes(token)) local++
      if (local > 0) { score += local * (window - (j - start) + 1) / window; hits += local }
    }
    return { score, hits }
  }

  let bestAt = -1
  let bestScore = -1
  let bestHits = 0
  const consider = (start, bonus) => {
    const { score, hits } = windowScore(start)
    if (score <= 0) return
    const total = score + bonus
    if (total > bestScore) {
      bestScore = total
      bestAt = start
      bestHits = hits
    }
  }

  for (const line of preferLines) {
    const start = line - 1
    if (start < 0 || start >= lines.length) continue
    consider(start, 6)
  }

  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].text
    if (t.length < 3 || isNoiseLine(lines[i].raw)) continue
    consider(i, 0)
    // Nothing later can beat a strong hit that has already been found; stop
    // once the scan has moved well past it (perf on 3000-line class pages).
    if (bestScore >= 2 && i > bestAt + window * 8) break
  }

  if (bestAt === -1 || bestHits === 0) {
    const first = firstReadable(lines)
    if (first === -1) return { text: '', line: 0 }
    bestAt = first
  }
  const parts = []
  let total = 0
  let start = -1
  let end = -1
  for (let i = bestAt; i < lines.length && parts.length < maxLines; i++) {
    const t = lines[i].text.trim()
    if (t.length === 0 || isNoiseLine(lines[i].raw)) continue
    const cut = t.length > 320 ? t.slice(0, 317) + '...' : t
    if (total + cut.length > maxChars && parts.length > 0) break
    if (start === -1) start = i + 1
    end = i + 1
    parts.push(cut)
    total += cut.length + 1
  }
  return { text: parts.join('\n'), line: start, end_line: end }
}

function firstReadable(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].text.trim().length > 40 && !isNoiseLine(lines[i].raw)) return i
  }
  return -1
}

function relFile(index, rel, file) {
  return file || (index.docs[rel] ? index.docs[rel].file : rel)
}

/**
 * Search one docs root.
 * @returns {{hits: Array, scanned: number}}
 */
export function searchRoot(index, query, options = {}) {
  const {
    limit = 8,
    scope = 'all',
    maxExcerptLines = 6,
    maxExcerptChars = 900,
    perPageHits = 3,
  } = options
  const tokens = tokenize(query)
  const phrase = String(query).trim().toLowerCase()
  const matchers = tokens.map(makeMatcher)
  const hits = []
  let scanned = 0
  const searchId = ++searchCounter
  const seen = new Set()

  // First: exact class / member anchors. These are what a coding agent usually
  // means ("which class has this method?"), and they are cheap.
  if (scope !== 'tutorials') {
    const ownerGuess = String(query).trim()
    const directClass = index.classes[ownerGuess] || index.classes[ownerGuess.replace(/^@/, '')]
    if (directClass) {
      seen.add(directClass)
      hits.push({
        path: index.root + '/' + index.docs[directClass].file,
        rel: directClass,
        type: 'class',
        title: index.docs[directClass].title,
        class: index.docs[directClass].class,
        score: 100,
        why: 'class name match',
        excerpt: index.docs[directClass].desc.slice(0, maxExcerptChars),
        line: index.docs[directClass].sections.length > 0 ? index.docs[directClass].sections[0].line : 1,
      })
    }
    const ownerDot = /^([A-Za-z0-9_@]+)[.:#]([A-Za-z0-9_]+)\s*\(?\)?$/.exec(ownerGuess)
    if (ownerDot && index.anchors[ownerDot[1]]) {
      const owner = ownerDot[1]
      const member = ownerDot[2]
      for (const [kind, name, line] of index.anchors[owner]) {
        if (name !== member) continue
        const rel = index.classes[owner]
        if (!rel) continue
        seen.add(rel)
        hits.push({
          path: index.root + '/' + index.docs[rel].file,
          rel,
          type: 'class',
          title: `${owner}.${name}()`,
          class: owner,
          member: name,
          member_kind: kind,
          score: 95,
          why: 'member name match',
          excerpt: '',
          line,
        })
        break
      }
    }
    // A bare identifier that is a member of one or more classes (`move_and_slide`)
    // is usually an API question: surface the owning class page, with the line
    // where that member is documented.
    if (!ownerDot && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ownerGuess)) {
      const owners = []
      for (const owner of Object.keys(index.anchors)) {
        for (const [kind, name, line] of index.anchors[owner]) {
          if (name !== ownerGuess) continue
          owners.push({ owner, kind, line, rel: index.classes[owner] })
          break
        }
        if (owners.length > 6) break
      }
      for (const o of owners) {
        if (!o.rel || seen.has(o.rel)) continue
        seen.add(o.rel)
        hits.push({
          path: index.root + '/' + index.docs[o.rel].file,
          rel: o.rel,
          type: 'class',
          title: `${o.owner}.${ownerGuess}()`,
          class: o.owner,
          member: ownerGuess,
          member_kind: o.kind,
          score: 60,
          why: 'member of this class',
          excerpt: '',
          line: o.line,
        })
      }
    }
  }

  for (const rel of Object.keys(index.docs)) {
    const doc = index.docs[rel]
    if (seen.has(rel)) continue
    // `classes/<x>` pages are the class reference; everything else (including
    // `classes/index`) is treated as a guide, so scope=tutorials never leaks
    // the class reference into guide results.
    const isClassPage = rel.startsWith('classes/') && rel !== 'classes/index'
    if (scope === 'classes' && !isClassPage) continue
    if (scope === 'tutorials' && isClassPage) continue
    scanned++
    const titleLower = doc.title.toLowerCase()
    const descLower = doc.desc.toLowerCase()
    const headingsLower = doc.sections.map((s) => s.title.toLowerCase()).join(' \u0001 ')
    let classLower = ''
    if (doc.type === 'class') {
      classLower = doc.class.toLowerCase()
      for (const owner of Object.keys(doc.members || {})) {
        classLower += ' ' + owner.toLowerCase()
        break
      }
    }
    const memberNames = []
    const exactMembers = []
    if (doc.type === 'class') {
      const cls = doc.class
      const list = index.anchors[cls]
      if (list) {
        for (const [kind, name, line] of list) {
          memberNames.push(name)
          const n = name.toLowerCase()
          if (tokens.includes(n)) exactMembers.push({ kind, name, line })
        }
      }
    }
    const memberLower = memberNames.length > 0 ? memberNames.join(' ').toLowerCase() : ''

    let score = 0
    const why = []
    const matched = new Set()
    if (phrase.length >= 3 && titleLower.includes(phrase)) { score += 12; why.push('title phrase') }
    if (phrase.length >= 3 && descLower.includes(phrase)) { score += 6; why.push('description phrase') }
    // A query token that is the exact name of a documented member of this class
    // is the strongest signal short of naming the class itself (`move_and_slide`
    // -> CharacterBody2D), so it outranks pages that merely mention the word.
    if (exactMembers.length > 0) {
      score += 8 * exactMembers.length
      why.push('member ' + exactMembers.map((m) => m.name).join('/'))
    }

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      const m = matchers[i]
      // Score every field independently: a multi-word concept query
      // ("tilemap collision layer") spreads its words across the title,
      // headings and body, so requiring one field to contain them all would
      // return nothing.
      let hit = false
      if (doc.type === 'class' && classLower === token) { score += 10; hit = true; why.push('class ' + token) }
      if (m.test(titleLower)) { score += 6; hit = true; why.push('title') }
      if (m.test(headingsLower)) { score += 3; hit = true; why.push('heading') }
      if (memberLower && m.test(memberLower)) { score += 2.5; hit = true; why.push('member') }
      if (m.test(descLower)) { score += 1.5; hit = true }
      if (!hit && token.length >= 3) {
        // Body lookup through the build-time inverted index: exact token
        // membership, no page I/O.
        const postings = index.tokens && index.tokens[token]
        if (postings && postings.includes(rel)) { score += 1; hit = true; why.push('text') }
      } else if (!hit) {
        // Two-character tokens are not indexed, so fall back to reading the
        // page (rare, and the page cache makes it cheap on repeats).
        const body = pageBody(index, doc, searchId)
        if (body && body.includes(token)) { score += 1; hit = true; why.push('text') }
      }
      if (hit) matched.add(token)
    }
    // Every query token must appear somewhere on the page.
    if (score <= 0 || matched.size !== tokens.length) score = 0
    if (score <= 0) {
      // Class pages also match by member name alone (query like `add_child`).
      if (doc.type === 'class' && memberLower && tokens.length > 0) {
        const all = tokens.every((t) => memberLower.includes(t))
        if (all) { score = 4; why.push('member list') }
      }
    }
    if (score <= 0) continue

    // Excerpts are expensive (one clean pass of the page), so they are computed
    // after ranking, for the returned hits only.
    hits.push({
      path: index.root + '/' + doc.file,
      rel,
      type: doc.type,
      title: doc.title,
      class: doc.class || undefined,
      score: Math.round(score * 100) / 100,
      why: [...new Set(why)].slice(0, 4).join(','),
      excerpt: '',
      line: 0,
      end_line: 0,
      content_length: doc.len,
    })
  }

  hits.sort((a, b) => b.score - a.score || String(a.rel).localeCompare(String(b.rel)))
  const top = hits.slice(0, limit)
  for (const hit of top) {
    const doc = index.docs[hit.rel]
    if (!doc) continue
    const lines = cleanedLines(join(index.root, doc.file))
    // Lines worth anchoring the excerpt on: a member definition whose name
    // matches a query token exactly, or a heading that does.
    const prefer = []
    if (doc.type === 'class') {
      for (const [kind, name, line] of index.anchors[doc.class] || []) {
        if (tokens.includes(name.toLowerCase())) {
          prefer.push(line)
        } else if (prefer.length === 0 && tokens.some((t) => name.toLowerCase().includes(t))) {
          prefer.push(line)
        }
        if (prefer.length > 12) break
      }
    }
    for (const s of doc.sections) {
      const h = s.title.toLowerCase()
      if (tokens.some((t) => h.includes(t))) prefer.push(s.line)
      if (prefer.length > 24) break
    }
    let ex = { text: doc.desc.slice(0, maxExcerptChars), line: 1, end_line: 1 }
    if (lines && (tokens.length > 0 || hit.member)) {
      const e = excerpt(lines, tokens, maxExcerptLines, maxExcerptChars, prefer)
      if (e.text) ex = e
    }
    hit.excerpt = ex.text
    hit.line = ex.line
    hit.end_line = ex.end_line
  }
  return { hits: top, scanned }
}

/** Group anchors by owner for a class reference listing. */
export function memberSummary(index, className) {
  const list = index.anchors[className]
  const rel = index.classes[className]
  if (!rel) return null
  const doc = index.docs[rel]
  const groups = Object.create(null)
  for (const [kind, name, line] of list || []) {
    if (!groups[kind]) groups[kind] = []
    groups[kind].push({ name, line })
  }
  return { class: className, rel, doc, groups }
}
