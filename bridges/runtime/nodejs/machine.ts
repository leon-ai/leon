import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

import { LINUX_DISTRIBUTIONS, type LinuxDistribution, type MachineKind } from '../contracts/onboarding'

const run = promisify(execFile)
const OPTIONS = { timeout: 2_000, windowsHide: true }
// SMBIOS enclosure types shared by Windows and Linux.
const PORTABLE = new Set([8, 9, 10, 11, 14, 30, 31, 32])
const DESKTOP = new Set([3, 4, 5, 6, 7, 13, 15, 16, 35, 36])

/** Parse the key-value fields in the operating system release file. */
function parseKeyValueFile(content: string): Record<string, string> {
  const output: Record<string, string> = {}

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }

    const separatorIndex = line.indexOf('=')
    if (separatorIndex < 1) {
      continue
    }

    const key = line.slice(0, separatorIndex).trim()
    const value = line
      .slice(separatorIndex + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .replace(/^'(.*)'$/, '$1')

    if (key) {
      output[key] = value
    }
  }

  return output
}

/**
 * Read the exact distribution ID separately from the human-readable OS version.
 */
export function parseLinuxOsRelease(): {
  id: string
  prettyName: string
  name: string
  version: string
} {
  const osReleasePath = fs.existsSync('/etc/os-release') ? '/etc/os-release' : '/usr/lib/os-release'

  try {
    const osReleaseRaw = fs.readFileSync(osReleasePath, 'utf8')
    const parsedValues = parseKeyValueFile(osReleaseRaw)

    return {
      id: parsedValues['ID'] || '',
      prettyName: parsedValues['PRETTY_NAME'] || '',
      name: parsedValues['NAME'] || '',
      version: parsedValues['VERSION'] || parsedValues['VERSION_ID'] || ''
    }
  } catch {
    return {
      id: '',
      prettyName: '',
      name: '',
      version: ''
    }
  }
}

/**
 * Only expose IDs with local artwork. A derivative may have a different logo from its parent.
 */
export function getLinuxDistribution(): LinuxDistribution | undefined {
  if (process.platform !== 'linux') {
    return undefined
  }
  const { id } = parseLinuxOsRelease()
  const distro = id.startsWith('opensuse-') ? 'opensuse' : id
  return Object.hasOwn(LINUX_DISTRIBUTIONS, distro) ? distro as LinuxDistribution : undefined
}

/** Unsupported systems use a neutral monitor. */
export async function getMachineKind(): Promise<MachineKind> {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/system_profiler', ['SPHardwareDataType', '-json'], OPTIONS)
      const name = JSON.parse(stdout).SPHardwareDataType[0].machine_name
      if (name.startsWith('MacBook')) {
        return 'macbook'
      }
      return name.startsWith('iMac') ? 'imac' : 'computer'
    }
    const windows = process.platform === 'win32'
    if (windows || process.platform === 'linux') {
      const chassis = Number(windows
        ? (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '(Get-CimInstance Win32_SystemEnclosure).ChassisTypes | Select-Object -First 1'], OPTIONS)).stdout.trim()
        : await readFile('/sys/class/dmi/id/chassis_type', 'utf8'))
      if (PORTABLE.has(chassis)) {
        return windows ? 'windows-laptop' : 'linux-laptop'
      }
      if (DESKTOP.has(chassis)) {
        return windows ? 'windows-desktop' : 'linux-desktop'
      }
    }
  } catch {
    // The probe is optional, even when system utilities are unavailable.
  }
  return 'computer'
}
