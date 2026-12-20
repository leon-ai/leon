import { desktopBinary } from './desktop-binary.mjs'
import { launchDesktop } from './launch.mjs'
import { parseArgs } from 'node:util'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: { server: { type: 'string' } } })

function desktopValue(value) {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r').replaceAll('\t', '\\t')
}

/**
 * Registers the unpacked checkout so Linux can resolve its display name and icon.
 */
async function registerCheckoutLauncher({ desktopName, name, icon }, binary) {
  const dataHome = process.env.XDG_DATA_HOME || ''
  const directory = path.join(path.isAbsolute(dataHome) ? dataHome : path.join(homedir(), '.local/share'), 'applications')
  const launcher = path.join(directory, desktopName)
  // Exec applies desktop string escaping before unquoting arguments and expanding field codes.
  const command = [process.execPath, fileURLToPath(import.meta.url)]
    .map((argument) => `"${desktopValue(argument.replace(/["`$\\]/g, '\\$&').replaceAll('%', '%%'))}"`)
    .join(' ')
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${desktopValue(name)}`,
    `Exec=${command}`,
    `TryExec=${desktopValue(binary)}`,
    `Icon=${desktopValue(icon)}`,
    `StartupWMClass=${path.basename(desktopName, '.desktop')}`,
    'Categories=Utility;',
    ''
  ].join('\n')

  if (await readFile(launcher, 'utf8').catch(() => null) === entry) {
    return
  }

  await mkdir(directory, { recursive: true })
  const temporary = await mkdtemp(path.join(directory, '.leon-'))
  try {
    const source = path.join(temporary, desktopName)

    await writeFile(source, entry)
    await rename(source, launcher)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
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
    await registerCheckoutLauncher(build.linuxLauncher, binary).catch((error) => {
      console.warn(`I could not register my desktop launcher: ${error.message}`)
    })
  }

  process.exitCode = await launchDesktop(binary, [], options)
} catch (error) {
  console.error(error.code === 'ENOENT'
    ? 'Desktop build not found. Run pnpm build:desktop first.'
    : error.message)
  process.exitCode = 1
}
