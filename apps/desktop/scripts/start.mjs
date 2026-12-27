import { desktopBinary } from './desktop-binary.mjs'
import { launchDesktop } from './launch.mjs'
import { DESKTOP_SCHEME, desktopSignInURL } from '../../../bridges/runtime/contracts/desktop-sign-in.js'
import { registerLinuxLauncher } from '../src/linux-launcher.mjs'
import { parseArgs } from 'node:util'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const { values, positionals } = parseArgs({
  options: { server: { type: 'string' } },
  allowPositionals: true
})

// Only the fixed activation URL may pass from the desktop launcher to Electron.
if (positionals.length && (positionals.length !== 1 || positionals[0] !== desktopSignInURL(DESKTOP_SCHEME))) {
  throw new Error('Unexpected Desktop launch argument.')
}

try {
  const { binary, build } = await desktopBinary(ROOT)
  await access(binary)

  const options = {
    cwd: ROOT,
    setupCommand: 'pnpm start:desktop',
    env: {
      ...process.env,
      LEON_CODEBASE_PATH: path.resolve(process.env.LEON_CODEBASE_PATH?.trim() || fileURLToPath(new URL('../../../', import.meta.url))),
      ...(values.server ? { LEON_DESKTOP_SERVER: values.server } : {})
    }
  }

  if (process.platform === 'linux' && build.linuxLauncher) {
    await registerLinuxLauncher({
      ...build.linuxLauncher,
      args: [process.execPath, fileURLToPath(import.meta.url)],
      binary
    }).catch((error) => {
      console.warn(`I could not register my desktop launcher: ${error.message}`)
    })
  }

  process.exitCode = await launchDesktop(binary, positionals, options)
} catch (error) {
  console.error(error.code === 'ENOENT'
    ? 'Desktop build not found. Run pnpm build:desktop first.'
    : error.message)
  process.exitCode = 1
}
