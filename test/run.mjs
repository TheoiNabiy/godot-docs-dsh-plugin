// Local test runner: installs the module-resolution hook and then loads the
// real harness, so `node test/run.mjs` works without extra CLI flags.
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

register('./hooks.mjs', pathToFileURL(import.meta.filename))
await import('./harness.mjs')
