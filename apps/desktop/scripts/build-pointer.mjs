import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { compileString } from 'sass'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

/**
 * Build the same self-contained document for Desktop and source checkouts
 * that use computer control from the browser or a terminal.
 */
export async function buildPointer() {
  await mkdir(new URL('../.generated/src/', import.meta.url), { recursive: true })
  // Package the pointer locally so it cannot inherit the web client's origin,
  // network access or credentials.
  const pointer = await build({
    absWorkingDir: root, entryPoints: ['src/pointer/renderer.ts'],
    bundle: true, write: false, platform: 'browser', minify: true
  })
  const styles = compileString(`
@use 'styles/themes'
@use 'components/computer-use-pointer/computer-use-pointer'
body
  margin: 0
  overflow: hidden
`, {
    syntax: 'indented', style: 'compressed',
    loadPaths: [fileURLToPath(new URL('../../../aurora/src/v2', import.meta.url))]
  })
  await writeFile(new URL('../.generated/src/pointer.html', import.meta.url),
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>${styles.css}</style><body><script>${pointer.outputFiles[0].text}</script>`)

  await build({
    absWorkingDir: root, entryPoints: ['src/pointer/host.ts'],
    outfile: '.generated/src/pointer-host.mjs',
    platform: 'node', format: 'esm', bundle: true,
    external: ['electron', '../runtime/*'], tsconfig: 'tsconfig.json'
  })
}
