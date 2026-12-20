import { access, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

/**
 * Locate the installed binary without triggering Electron's automatic download.
 */
export async function installedElectron(desktopRoot) {
  const require = createRequire(path.join(desktopRoot, 'package.json'))
  const directory = path.dirname(require.resolve('electron/package.json'))
  try {
    const executable = await readFile(path.join(directory, 'path.txt'), 'utf8')
    const binary = path.join(process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(directory, 'dist'), executable.trim())
    await access(binary)
    return binary
  } catch (error) {
    throw new Error('Install Electron first with pnpm --filter leon-desktop build:diagnostics.', { cause: error })
  }
}
