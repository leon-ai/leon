import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { LEON_FILE_PATH, LEON_HOME_PATH } from '../../leon-roots'
import { writeAtomicJSON } from '../../helpers/atomic-json'
import { TELEMETRY_COLLECTOR_ORIGIN, TELEMETRY_EVENT_PATH } from './endpoint'

export const EVENT_ENDPOINT = new URL(TELEMETRY_EVENT_PATH, TELEMETRY_COLLECTOR_ORIGIN).href
const REQUEST_TIMEOUT_MS = 5_000
const INSTALLATION_KEY_FILE = path.join(LEON_HOME_PATH, '.telemetry-key.json')
export const SERVER_OS = process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32'
  ? process.platform : 'other'

/**
 * Missing reporting state is normal on the first launch.
 */
export async function readJSON(filename: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filename, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function getInstallationKey(): Promise<string> {
  let key = await readJSON(INSTALLATION_KEY_FILE)
  if (key === undefined) {
    try {
      await writeAtomicJSON(INSTALLATION_KEY_FILE, randomBytes(32).toString('hex'), { exclusive: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }
    key = await readJSON(INSTALLATION_KEY_FILE)
  }
  if (typeof key !== 'string' || !key) {
    throw new Error('Telemetry installation key is invalid.')
  }
  return key
}

/**
 * Derive the same anonymous code before and after the server starts.
 */
export async function getReportingInstallation(): Promise<{ key: string, installation: string, birthDate?: number } | undefined> {
  const metadata = await readJSON(LEON_FILE_PATH) as { instanceID?: unknown, birthDate?: unknown } | undefined
  if (typeof metadata?.instanceID !== 'string' || !metadata.instanceID) {
    return undefined
  }

  // A known raw Leon ID cannot be matched without the key kept on this installation.
  const key = await getInstallationKey()
  const installation = createHmac('sha256', key).update('telemetry:installation:').update(metadata.instanceID).digest('hex')
  return {
    key, installation,
    ...(typeof metadata.birthDate === 'number' && Number.isSafeInteger(metadata.birthDate) ? { birthDate: metadata.birthDate } : {})
  }
}

/**
 * Keep requests bounded and never follow redirects to another collector.
 */
export async function sendReport(
  endpoint: string,
  report: object,
  signal?: AbortSignal,
  fallback?: () => object | undefined
): Promise<boolean> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Leon' },
    body: JSON.stringify(report),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  })

  await response.body?.cancel()
  if (response.status === 400) {
    const legacy = fallback?.()
    if (legacy) {
      return sendReport(endpoint, legacy, signal)
    }
    // Older collectors reject unknown report kinds. Retrying those would crowd out usage reports.
    if ('kind' in report && (report.kind === 'onboarding' || report.kind === 'preparation')) {
      return true
    }
  }

  return response.ok
}
