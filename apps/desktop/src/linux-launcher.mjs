import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { DESKTOP_SCHEME, SETUP_SCHEME } from '../../../bridges/runtime/contracts/desktop-sign-in.js'

/**
 * Match the AppImage window without shadowing the installed Debian launcher.
 */
export function appImageDesktopId(appId) {
  return `${appId}.appimage`
}

export const APPIMAGE_ICON_SIZE = 256
const APPIMAGE_LAUNCHER_MARKER = 'X-Leon-AppImage=true'

function desktopValue(value) {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r').replaceAll('\t', '\\t')
}

function desktopDataHome() {
  const configured = process.env.XDG_DATA_HOME || ''

  return path.isAbsolute(configured) ? configured : path.join(homedir(), '.local/share')
}

async function writeLauncherFile(filename, contents) {
  const directory = path.dirname(filename)

  await mkdir(directory, { recursive: true })
  const temporary = await mkdtemp(path.join(directory, '.leon-'))

  try {
    const source = path.join(temporary, path.basename(filename))

    await writeFile(source, contents)
    await rename(source, filename)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/**
 * Register the window's identity. A hidden AppImage entry leaves application
 * menu integration to desktop tools that install a visible launcher.
 */
export async function registerLinuxLauncher({ desktopName, name, icon, args, binary, hidden = false, scheme = DESKTOP_SCHEME }) {
  const launcher = path.join(desktopDataHome(), 'applications', desktopName)
  // Exec applies desktop string escaping before unquoting arguments and expanding field codes.
  const command = args
    .map((argument) => `"${desktopValue(argument.replace(/["`$\\]/g, '\\$&').replaceAll('%', '%%'))}"`)
    .join(' ')
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${desktopValue(name)}`,
    `Exec=${command} %u`,
    `MimeType=x-scheme-handler/${scheme};`,
    `TryExec=${desktopValue(binary)}`,
    `Icon=${desktopValue(icon)}`,
    `StartupWMClass=${path.basename(desktopName, '.desktop')}`,
    'Categories=Utility;',
    ...(hidden ? ['NoDisplay=true'] : []),
    ...(hidden && scheme === DESKTOP_SCHEME ? [APPIMAGE_LAUNCHER_MARKER] : []),
    ''
  ].join('\n')
  const existing = await readFile(launcher, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') {
      return null
    }

    throw error
  })

  // An AppImage manager can already own a visible launcher with this identity.
  if (existing === entry || (hidden && existing && !existing.split(/\r?\n/).includes(APPIMAGE_LAUNCHER_MARKER))) {
    return
  }

  await writeLauncherFile(launcher, entry)
  await refreshHandlers(launcher)

  return launcher
}

async function refreshHandlers(launcher) {
  // Refresh scheme discovery without overriding the owner's preferred installation.
  await promisify(execFile)('update-desktop-database', [path.dirname(launcher)], {
    timeout: 2_000
  }).catch(() => undefined)
}

/**
 * Route a browser return to the active setup preview's isolated Electron instance.
 * The launcher only provides the lock directory and cannot start another setup.
 */
export async function registerSetupLauncher(binary, directory) {
  const desktopName = `${SETUP_SCHEME}-${process.pid}.desktop`
  const launcher = await registerLinuxLauncher({
    desktopName,
    name: 'Leon Setup',
    icon: 'application-x-executable',
    binary,
    args: [
      'env',
      `LEON_DESKTOP_DIAGNOSTIC_DATA=${directory}`,
      `LEON_DESKTOP_SETUP_LAUNCHER=${desktopName}`,
      binary
    ],
    hidden: true,
    scheme: SETUP_SCHEME
  })

  if (!launcher) {
    return undefined
  }

  return {
    desktopName,
    async close() {
      await rm(launcher, { force: true })
      await refreshHandlers(launcher)
    }
  }
}

/**
 * Install a theme icon under the Wayland app ID and reference it from the
 * hidden launcher. Both files must outlive the AppImage's temporary mount.
 */
export async function registerAppImageLauncher({ desktopId, name, image, png }) {
  const theme = path.join(desktopDataHome(), 'icons/hicolor')
  const icon = path.join(theme, `${APPIMAGE_ICON_SIZE}x${APPIMAGE_ICON_SIZE}`, 'apps', `${desktopId}.png`)
  const existing = await readFile(icon).catch((error) => {
    if (error.code === 'ENOENT') {
      return null
    }

    throw error
  })

  if (!existing?.equals(png)) {
    await writeLauncherFile(icon, png)
    // Icon theme lookups use the top-level directory's mtime to invalidate caches.
    const changedAt = new Date()

    await utimes(theme, changedAt, changedAt).catch(() => undefined)
  }

  await registerLinuxLauncher({ desktopName: `${desktopId}.desktop`, name, icon, args: [image], binary: image, hidden: true })
}
