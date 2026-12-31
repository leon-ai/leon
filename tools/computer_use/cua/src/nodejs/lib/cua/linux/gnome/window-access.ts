import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { execa } from 'execa'

import { LEON_PROFILE_PATH } from '@/leon-roots'
import { WindowAccessDecision } from '../../../action-contract'
import { parseJsonRecord } from '../../../utils'

export const WINDOW_UUID = 'window-access@getleon.ai'
export const LEGACY_WINDOW_UUID = 'leon-windows@leon.ai'
export const WINDOW_NAME = 'Leon Window Access'
const SOURCE = fileURLToPath(new URL('./extension/', import.meta.url))
const FILES = ['metadata.json', 'extension.js', 'LICENSE.md']
export const WINDOW_ONLY_SHELL = 50
const RECEIPT = '.leon-install'
const ENABLE = 'Enable'
const NOT_NOW = 'Not now'

export const PROFILE_REQUEST = 'RequestProfileAccess'
export const PROFILE_SIGNATURE = 'uss'
const GRANT_DIRECTORY = 'leon-window-access'

/**
 * Prove possession of the local profile's grant without putting its secret
 * on the command line or D-Bus. Each proof expires with the worker process.
 */
export async function windowAccessRequest(environment: NodeJS.ProcessEnv): Promise<string[]> {
  const pid = String(process.pid)
  const scope = createHash('sha256').update(LEON_PROFILE_PATH).digest('hex')
  const directory = environment['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config')
  const grant = path.join(directory, GRANT_DIRECTORY, scope)
  const request = [PROFILE_REQUEST, PROFILE_SIGNATURE, pid, scope]
  try {
    const info = await fs.lstat(grant)
    if (info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.size <= 128) {
      const secret = await fs.readFile(grant)
      const stat = await fs.readFile('/proc/self/stat', 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      const executable = await fs.readlink('/proc/self/exe')
      const proof = createHmac('sha256', secret)
        .update(JSON.stringify([scope, pid, start, executable])).digest('hex')

      return [...request, proof]
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  return [...request, '']
}

export type SetupAction = 'Install' | 'Migrate' | 'Update'

/**
 * Ask on the executing desktop. Tool parameters cannot approve installation
 * or grant a worker permission to see the owner's windows.
 */
export async function approveWindowExtension(
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<WindowAccessDecision> {
  signal?.throwIfAborted()
  // Zenity focuses the first extra button. It prints the selected label
  // even on exit code 1, while closing the dialog prints no label.
  const result = await execa('zenity', [
    '--question', '--no-markup', '--switch',
    '--title', 'Enable desktop access?',
    '--extra-button', ENABLE, '--extra-button', NOT_NOW,
    '--text', 'Leon Window Access lets me read window titles, capture individual windows and switch focus after you approve my worker. You can disable it anytime in GNOME Extensions.'
  ], {
    env: environment,
    reject: false,
    ...(signal ? { cancelSignal: signal } : {})
  })

  signal?.throwIfAborted()
  if (result.code === 'ENOENT') {
    throw new Error('I need Zenity to request desktop access.')
  }
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error('I could not display the desktop access prompt.')
  }
  if (result.stdout === ENABLE) {
    return WindowAccessDecision.Approved
  }
  if (result.stdout === NOT_NOW) {
    return WindowAccessDecision.Declined
  }
  return WindowAccessDecision.Dismissed
}

/**
 * Only offer updates for an intact, Leon-managed installation. The receipt
 * also records an approved UUID handoff across GNOME sessions.
 */
async function fingerprint(directory: string): Promise<string | undefined> {
  const entries = await fs.readdir(directory, { withFileTypes: true })
  if (entries.some((entry) => !entry.isFile() || (entry.name !== RECEIPT && !FILES.includes(entry.name)))) {
    return undefined
  }

  const hash = createHash('sha256')
  for (const filename of FILES) {
    hash.update(await fs.readFile(path.join(directory, filename)))
  }

  return hash.digest('hex')
}

/**
 * Only accept a window helper packaged for this Shell and UUID.
 */
async function version(directory: string): Promise<number> {
  const metadata = parseJsonRecord(await fs.readFile(path.join(directory, 'metadata.json'), 'utf8'))
  const value = metadata?.['version']
  if (metadata?.['uuid'] !== WINDOW_UUID || !Array.isArray(metadata['shell-version']) ||
      !metadata['shell-version'].includes(String(WINDOW_ONLY_SHELL)) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`I could not verify ${WINDOW_NAME}. I left the existing files unchanged.`)
  }

  return value
}

/**
 * Publish only complete bundles. Preserve manual installations, edits and
 * newer versions. A migration leaves the running helper intact until the
 * new UUID is discoverable by GNOME Shell.
 */
export async function prepareWindowExtension(
  extensions: string,
  legacy: boolean,
  approve: (action: SetupAction) => Promise<boolean>,
  disabled = false
): Promise<{ version: number, migrate: boolean, installed?: boolean, needsConsent?: boolean } | undefined> {
  const destination = path.join(extensions, WINDOW_UUID)
  const bundled = await version(SOURCE)
  const existing = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return undefined
  })
  const migrate = legacy
  let previousDigest: string | undefined

  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`I cannot install ${WINDOW_NAME} over a link or file.`)
    }
    const installed = await version(destination)
    const receipt = parseJsonRecord(await fs.readFile(path.join(destination, RECEIPT), 'utf8').catch(() => ''))
    previousDigest = receipt ? await fingerprint(destination) : undefined
    const managed = previousDigest && receipt?.['digest'] === previousDigest
    if (!managed || installed > bundled) {
      return { version: installed, migrate: false }
    }

    // An older migration receipt cannot override a disabled replacement.
    // Obtain fresh consent before changing either extension in that case.
    if (installed === bundled) {
      return { version: installed, migrate: legacy, needsConsent: legacy && (disabled || !receipt?.['migrate']) }
    }
    if (legacy) {
      if (!await approve('Migrate')) {
        return undefined
      }
    } else if (!await approve('Update')) {
      return { version: installed, migrate: false }
    }
  } else if (!await approve(legacy ? 'Migrate' : 'Install')) {
    return undefined
  }

  await fs.mkdir(extensions, { recursive: true })
  const staging = await fs.mkdtemp(path.join(path.dirname(extensions), '.leon-install-'))
  const backup = path.join(staging, 'previous')
  const bundle = path.join(staging, WINDOW_UUID)
  try {
    await fs.mkdir(bundle)
    for (const file of FILES) {
      await fs.copyFile(path.join(SOURCE, file), path.join(bundle, file))
    }
    const receipt = { digest: await fingerprint(bundle), migrate }
    await fs.writeFile(path.join(bundle, RECEIPT), JSON.stringify(receipt))

    if (existing) {
      // An owner or another Leon worker may have edited the bundle during consent.
      if (previousDigest !== await fingerprint(destination)) {
        throw new Error('I found changes during installation. I kept the installed extension.')
      }
      await fs.rename(destination, backup)
    }
    try {
      await fs.rename(bundle, destination)
    } catch (error) {
      if (existing) {
        await fs.rename(backup, destination)
      }
      throw error
    }
  } finally {
    await fs.rm(bundle, { recursive: true, force: true })
    // Keep the backup if another process prevented restoration.
    await fs.rmdir(staging).catch(() => undefined)
  }

  if (existing) {
    await fs.rm(staging, { recursive: true, force: true })
  }
  return { version: bundled, migrate, installed: true }
}
