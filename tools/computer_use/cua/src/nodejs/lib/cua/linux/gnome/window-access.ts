import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { execa } from 'execa'

import { parseJsonRecord } from '../../../utils'

export const WINDOW_UUID = 'window-access@getleon.ai'
export const LEGACY_WINDOW_UUID = 'leon-windows@leon.ai'
export const WINDOW_NAME = 'Leon Window Access'
const SOURCE = fileURLToPath(new URL('./extension/', import.meta.url))
const FILES = ['metadata.json', 'extension.js', 'LICENSE.md']
export const WINDOW_ONLY_SHELL = 50
const RECEIPT = '.leon-install'
const CONSENT_TIMEOUT_MS = 45_000

type SetupAction = 'Install' | 'Migrate' | 'Update'

/**
 * Ask on the executing desktop. Tool parameters cannot approve installation
 * or grant a worker permission to see the owner's windows.
 */
export async function approveWindowExtension(
  environment: NodeJS.ProcessEnv,
  action: SetupAction,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted()
  const result = await execa('zenity', [
    '--question', '--no-markup', '--default-cancel',
    '--title', WINDOW_NAME, '--ok-label', action, '--cancel-label', 'Not now',
    '--text', [
      `${action} and enable ${WINDOW_NAME} for this account?`,
      'This experimental extension runs inside GNOME Shell. A worker you approve separately can read all window titles, capture individual windows and switch focus.',
      action === 'Migrate' ? 'I will disable the previous Leon extension when GNOME recognizes the replacement.' : '',
      'You may need to sign out and back in. You can disable the extension in GNOME Extensions.'
    ].filter(Boolean).join('\n\n')
  ], {
    env: environment,
    reject: false,
    timeout: CONSENT_TIMEOUT_MS,
    ...(signal ? { cancelSignal: signal } : {})
  })

  signal?.throwIfAborted()
  if (result.code === 'ENOENT') {
    throw new Error('I need Zenity to ask about installing Leon Window Access.')
  }
  return !result.failed && result.exitCode === 0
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
  approve: (action: SetupAction) => Promise<boolean>
): Promise<{ version: number, migrate: boolean, installed?: boolean } | undefined> {
  const destination = path.join(extensions, WINDOW_UUID)
  const bundled = await version(SOURCE)
  const existing = await fs.lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return undefined
  })
  let migrate = legacy
  let previousDigest: string | undefined

  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`I cannot install ${WINDOW_NAME} over a link or file.`)
    }
    const installed = await version(destination)
    const receipt = parseJsonRecord(await fs.readFile(path.join(destination, RECEIPT), 'utf8').catch(() => ''))
    previousDigest = receipt ? await fingerprint(destination) : undefined
    const managed = previousDigest && receipt?.['digest'] === previousDigest
    migrate = Boolean(legacy && managed && receipt['migrate'])

    if (!managed || installed >= bundled) {
      return { version: installed, migrate }
    }
    if (!await approve('Update')) {
      return { version: installed, migrate }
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
