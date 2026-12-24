import { classifyRequestFailure } from '../../helpers/request-failure'
import { isOnboardingFailure, type OnboardingFailure } from '../telemetry/onboarding-reasons'

// The same recovery advice applies when an owner has disabled reporting.
export const INSTALLATION_HELP: Partial<Record<OnboardingFailure, string>> = {
  disk_space: 'I need more disk space. Free up space on the installation drive, then retry setup.',
  permission: 'I couldn’t access my files. Check that you can read and write the installation folder, then retry.',
  installation_locked: 'Another installation is using my files. Wait for it to finish, then retry setup.',
  connection: 'I couldn’t connect. Check your internet connection and proxy settings, then retry setup.',
  timeout: 'I waited too long for a response. Check your connection and retry setup.',
  registry: 'I couldn’t reach the package registry. Check your network and registry access, then retry setup.',
  download: 'I couldn’t finish a download. Check your connection and retry setup.',
  dependency_resolution: 'I couldn’t find compatible packages. Check for a Leon update. If this continues, open the setup logs.',
  package_install: 'I couldn’t install a package. Retry setup. If it fails again, open the logs to see which package needs attention.',
  runtime_provisioning: 'I couldn’t prepare a required runtime. Check the setup logs for the affected runtime, then retry.',
  archive_verification: 'I couldn’t verify the download. Retry setup for a fresh copy. If it fails again, check the setup logs.',
  archive_extraction: 'I couldn’t unpack the archive. Check free space and folder permissions, then retry setup.',
  server_startup: 'I couldn’t start my server. Open the server logs for details, then retry setup.',
  port_in_use: 'My server port is busy. Close the other app using it or change my port, then retry setup.'
}

/**
 * Classify structured errors without inspecting messages, URLs or provider response bodies.
 * Installer wrappers may add context at several levels. Prefer a concrete
 * system error over a fallback category from the surrounding operation.
 */
export function classifySetupFailure(error: unknown, context?: 'model'): OnboardingFailure {
  const seen = new Set<unknown>()
  let fallback: OnboardingFailure = 'unknown'
  let item = error

  while (item && !seen.has(item)) {
    seen.add(item)
    const detail = item as NodeJS.ErrnoException & {
      statusCode?: number
      status?: number
      response?: { status?: number }
      setupReason?: unknown
    }
    if (isOnboardingFailure(detail.setupReason) && detail.setupReason !== 'unknown') {
      fallback = detail.setupReason
    }
    switch (detail.code) {
      case 'ERR_DOWNLOAD_CHECKSUM':
        return 'archive_verification'
      case 'ENOSPC':
      case 'EDQUOT':
        return 'disk_space'
      case 'EACCES':
      case 'EPERM':
      case 'EROFS':
        return 'permission'
      case 'EADDRINUSE':
        return 'port_in_use'
      case 'UND_ERR_CONNECT_TIMEOUT':
      case 'UND_ERR_HEADERS_TIMEOUT':
      case 'UND_ERR_BODY_TIMEOUT':
        return 'timeout'
      case 'EAI_AGAIN':
      case 'ENETUNREACH':
      case 'EHOSTUNREACH':
      case 'UND_ERR_SOCKET':
      case 'ENETDOWN':
      case 'EPIPE':
        return 'connection'
    }
    const status = detail.statusCode ?? detail.status ?? detail.response?.status
    if (context === 'model' && status === 404) {
      return 'model_unavailable'
    }
    if (status === 402) {
      return 'insufficient_credits'
    }
    const reason = classifyRequestFailure(item)
    if (reason !== 'unknown') {
      return reason
    }
    item = detail.cause
  }
  return fallback
}
