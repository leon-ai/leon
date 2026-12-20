import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { installedElectron as resolveElectron } from '../../../bridges/runtime/nodejs/installed-electron.js'

/** Locate the unpacked executable recorded by the Desktop build on this platform. */
export async function desktopBinary(root, diagnostics = false) {
  const filename = diagnostics ? 'diagnostics-build.json' : 'build.json'
  const build = JSON.parse(await readFile(path.join(root, '.artifacts', filename), 'utf8'))
  if (build.diagnostics !== diagnostics) {
    throw new Error('Desktop build does not match the requested launch mode.')
  }

  const binary = process.platform === 'darwin'
    ? path.join(build.output, `${build.bundleName}.app`, 'Contents/MacOS', build.executableName)
    : path.join(build.output, `${build.executableName}${process.platform === 'win32' ? '.exe' : ''}`)

  return { binary, build }
}

/** Resolve this checkout's Desktop dependency. */
export function installedElectron() {
  return resolveElectron(path.dirname(import.meta.dirname))
}
