import { access, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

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

/**
 * Locate the installed binary without triggering Electron's automatic download.
 */
export async function installedElectron() {
  const directory = path.dirname(createRequire(import.meta.url).resolve('electron/package.json'))
  try {
    const executable = await readFile(path.join(directory, 'path.txt'), 'utf8')
    const binary = path.join(process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(directory, 'dist'), executable.trim())
    await access(binary)
    return binary
  } catch (error) {
    throw new Error('Install Electron first with pnpm --filter leon-desktop build:diagnostics.', { cause: error })
  }
}
