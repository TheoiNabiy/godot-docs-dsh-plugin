// Module-resolution hook used by `node --import` in the local test runs: it
// redirects the two DSH packages the plugin imports to the stubs bundled in
// test/node_modules, so the plugin can be booted outside the harness.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: new URL('./node_modules/@deepseek-ai/dsh-tools/index.mjs', import.meta.url).href, shortCircuit: true }
  }
  if (specifier === '@deepseek-ai/schemastery') {
    return { url: new URL('./node_modules/@deepseek-ai/schemastery/index.mjs', import.meta.url).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
