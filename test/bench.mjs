/**
 * Benchmark for the godot-docs plugin: index build cost, cache reload cost, and
 * search latency across the bundled documentation tree.
 *
 * Usage: node test/bench.mjs [--bundled|docsRoot] [queries...]
 */

import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

register('./hooks.mjs', pathToFileURL(import.meta.filename))

const { buildRootIndex, listPages } = await import('../plugin/docs-index.mjs')
const { searchRoot } = await import('../plugin/docs-search.mjs')

/** Default target is the docs this package ships; an explicit path still works for experiments. */
const bundledRoot = fileURLToPath(new URL('../docs', import.meta.url))
const root = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : bundledRoot
const queries = process.argv.slice(root === bundledRoot ? 2 : 3)
const defaultQueries = [
  'move_and_slide',
  'how to connect a signal from code',
  'tilemap collision layer',
  'CharacterBody2D',
  'export variables to the inspector',
  'shader uniform array',
]
const list = queries.length > 0 ? queries : defaultQueries

function ms(fn) {
  const t0 = performance.now()
  const value = fn()
  return { ms: performance.now() - t0, value }
}

console.log('docs root: ' + root)
const pages = listPages(root)
console.log(`pages: ${pages.length}`)

const build = ms(() => buildRootIndex(root))
const index = build.value
console.log(`index build      : ${build.ms.toFixed(0)} ms ` +
  `(${Object.keys(index.classes).length} classes, ${Object.keys(index.anchors).length} member owners)`)
console.log(`docs version     : ${index.docsVersion}`)

const json = ms(() => JSON.stringify(index))
console.log(`serialize cache  : ${json.ms.toFixed(0)} ms (${(json.value.length / 1048576).toFixed(1)} MiB)`)
const parse = ms(() => JSON.parse(json.value))
console.log(`parse cache      : ${parse.ms.toFixed(0)} ms`)

for (const query of list) {
  const r = ms(() => searchRoot(index, query, { limit: 8 }))
  const first = r.value.hits[0]
  console.log(`search ${JSON.stringify(query).padEnd(40)} ${r.ms.toFixed(0).padStart(5)} ms  ` +
    `hits=${String(r.value.hits.length).padStart(2)}  top=${first ? first.rel + '#' + first.line : '(none)'}`)
}
