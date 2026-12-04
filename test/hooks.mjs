// Module-resolution hook used by `node --import` in the local test runs: it
// redirects the one DSH package the plugin imports to the stub bundled in
// test/node_modules, so the plugin can be booted outside DSH.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: new URL('./node_modules/@deepseek-ai/dsh-tools/index.mjs', import.meta.url).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
