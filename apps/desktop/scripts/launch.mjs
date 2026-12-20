import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'

import { execa } from 'execa'

const SANDBOX_FAILURE = 'The SUID sandbox helper binary was found, but is not configured correctly.'
const USER_NAMESPACE_RESTRICTION = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
const APPARMOR_PARSER = '/usr/sbin/apparmor_parser'
const APPARMOR_DIRECTORY = '/etc/apparmor.d'
const SAFE_ATTACHMENT_PATH = /^\/[\p{L}\p{N}/._ -]+$/u

async function run(command, args, { signal, ...options }, inspectStderr) {
  signal?.throwIfAborted()

  const child = execa(command, args, {
    ...options,
    cancelSignal: signal,
    cleanup: Boolean(signal),
    reject: false,
    buffer: false
  })
  if (inspectStderr) {
    child.stderr.on('data', inspectStderr)
  }

  const result = await child
  if (result.failed && result.exitCode === undefined && !result.isTerminated && !result.isCanceled) {
    throw result
  }

  return result.exitCode ?? 1
}

async function offerSandboxSetup(binary, setupCommand, signal) {
  const restriction = await readFile(USER_NAMESPACE_RESTRICTION, 'utf8').catch(() => '')
  if (restriction.trim() !== '1') {
    return false
  }

  const attachment = await realpath(binary)
  // AppArmor interprets glob syntax even in quoted attachment paths.
  if (!SAFE_ATTACHMENT_PATH.test(attachment)) {
    console.error('I need a checkout path without AppArmor pattern characters to configure the desktop sandbox.')
    return false
  }

  console.error(`AppArmor restricts the user namespaces I need for my desktop sandbox. I can install a system profile for "${attachment}" with sudo.`)
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.getuid() === 0) {
    console.error(`Run ${setupCommand} as your regular user in an interactive terminal to set up my sandbox.`)
    return false
  }

  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  let answer
  try {
    answer = await prompt.question('Install the AppArmor profile and retry? [Y/n] ', { signal })
  } finally {
    prompt.close()
  }
  if (!['', 'y', 'yes'].includes(answer.trim().toLowerCase())) {
    return false
  }

  const id = createHash('sha256').update(attachment).digest('hex')
  const name = `leon-desktop-${id}`
  const target = path.join(APPARMOR_DIRECTORY, name)
  const directory = await mkdtemp(path.join(tmpdir(), 'leon-desktop-apparmor-'))
  const source = path.join(directory, name)

  try {
    await writeFile(source, [
      'abi <abi/4.0>,',
      'include <tunables/global>',
      `profile ${name} "${attachment}" flags=(unconfined) {`,
      '  userns,',
      '}',
      ''
    ].join('\n'), { mode: 0o600 })

    // Parse first so an unsupported policy does not persist across reboot.
    for (const command of [
      [APPARMOR_PARSER, '--skip-kernel-load', '--debug', source],
      ['/usr/bin/install', '-m', '0644', '--', source, target],
      [APPARMOR_PARSER, '--replace', target]
    ]) {
      if (await run('sudo', command, { stdio: 'inherit', signal }) !== 0) {
        throw new Error('I could not install my desktop AppArmor profile.')
      }
    }

    return true
  } finally {
    await rm(source, { force: true })
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Launches a checkout build with Chromium's sandbox and offers a path-scoped
 * AppArmor policy when the host rejects its user namespace.
 */
export async function launchDesktop(binary, args, { setupCommand, ...options }) {
  const settings = { ...options, stdio: 'inherit' }
  if (process.platform !== 'linux') {
    return run(binary, args, settings)
  }

  let sandboxFailed = false
  let stderrTail = ''
  const status = await run(binary, args, { ...settings, stdio: ['inherit', 'inherit', 'pipe'] }, (chunk) => {
    process.stderr.write(chunk)
    const output = stderrTail + chunk.toString()

    sandboxFailed ||= output.includes(SANDBOX_FAILURE)
    // Chromium may write the sandbox error across chunks.
    stderrTail = output.slice(1 - SANDBOX_FAILURE.length)
  })
  if (status !== 0 && sandboxFailed && !settings.signal?.aborted &&
      await offerSandboxSetup(binary, setupCommand, settings.signal)) {
    return run(binary, args, settings)
  }

  return status
}
