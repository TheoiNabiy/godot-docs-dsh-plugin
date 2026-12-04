/**
 * Regenerate the prebuilt documentation index that ships with the plugin.
 *
 *   npm run build:index
 *
 * `docs/` is the source of truth; `data/docs-index.json.gz` is a build artifact
 * derived from it. Shipping the artifact is what makes the first tool call after
 * an install instant (a cold scan of 1597 pages / 32 MiB takes ~18 s) and makes
 * the plugin independent of a writable cache directory.
 *
 * The plugin validates the artifact against the tree's page count and total byte
 * size on every start, so a forgotten rebuild degrades to a fresh scan rather
 * than serving stale documentation. `npm test` asserts that the shipped artifact
 * is in sync, which is the cheap way to catch a forgotten rebuild.
 *
 * This script deliberately imports only `docs-index.mjs` (pure Node, no DSH peer
 * dependencies) so it can run in a bare checkout before dependencies exist.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

import { INDEX_VERSION, buildRootIndex } from '../plugin/docs-index.mjs'

const pkgRoot = fileURLToPath(new URL('..', import.meta.url))
const docsRoot = join(pkgRoot, 'docs')
const outFile = join(pkgRoot, 'data', 'docs-index.json.gz')

const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
const fingerprint = `${INDEX_VERSION}+${pkg.version}`

try {
  statSync(join(docsRoot, 'classes', 'class_node.rst.txt'))
} catch (e) {
  console.error('build-index: no bundled docs tree at ' + docsRoot +
    '\n  copy the godot-docs sources into ./docs (classes/, tutorials/, getting_started/, ...) first')
  process.exit(2)
}

console.log('build-index: indexing ' + docsRoot)
const index = buildRootIndex(docsRoot, (msg) => console.log('  ' + msg))
// The install path must not leak into the artifact: it is valid on every machine
// that installs this package version.
index.root = ''
index.key = 'bundled'
index.source = 'bundled'
index.fingerprint = fingerprint
index.cached = true
index.origin = 'bundled-index'

const json = JSON.stringify(index)
const gz = gzipSync(json, { level: 9 })
mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, gz)

console.log(
  'build-index: wrote ' + outFile +
  '\n  pages ' + index.pageCount +
  ', classes ' + Object.keys(index.classes).length +
  ', docs version ' + (index.docsVersion || 'unknown') +
  '\n  json ' + (json.length / 1048576).toFixed(2) + ' MiB -> gz ' + (gz.length / 1048576).toFixed(2) + ' MiB' +
  '\n  fingerprint ' + fingerprint,
)
