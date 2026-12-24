import { stripVTControlCharacters } from 'node:util'

import { classifySetupFailure } from '@/core/onboarding/failure'

// pnpm and uv expose these diagnostics on stderr, separate from progress and
// package build output. Only the category crosses the setup process boundary.
const INSTALLER_DIAGNOSTICS = new Map([
  ['ERR_PNPM_OUTDATED_LOCKFILE', 'dependency_resolution'],
  ['ERR_PNPM_NO_LOCKFILE', 'dependency_resolution'],
  ['ERR_PNPM_NO_MATCHING_VERSION', 'dependency_resolution'],
  ['ERR_PNPM_PEER_DEP_ISSUES', 'dependency_resolution'],
  ['ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR', 'registry'],
  ['ERR_PNPM_META_FETCH_', 'registry'],
  ['ERR_PNPM_FETCH_', 'download'],
  ['ERR_PNPM_TARBALL_INTEGRITY', 'archive_verification'],
  ['error: No solution found', 'dependency_resolution'],
  ['error: Failed to fetch', 'registry'],
  ['error: Failed to download', 'download'],
  ['error: Failed to extract', 'archive_extraction']
])

/**
 * Keep the original installer error for local logs and attach a fixed reason
 * after any registry fallback has been exhausted.
 */
export function packageInstallFailed(error) {
  if (error.code === 'ENOENT') {
    throw Object.assign(error, { setupReason: 'runtime_provisioning' })
  }

  for (const line of stripVTControlCharacters(error.stderr ?? '').split('\n')) {
    const diagnostic = line.trimStart().replace(/^Error: /, '')
    const [code] = diagnostic.split(':', 1)
    const reason = classifySetupFailure({ code })
    if (reason !== 'unknown') {
      throw Object.assign(error, { setupReason: reason })
    }

    for (const [prefix, setupReason] of INSTALLER_DIAGNOSTICS) {
      if (diagnostic.startsWith(prefix)) {
        throw Object.assign(error, { setupReason })
      }
    }
  }

  throw Object.assign(error, { setupReason: 'package_install' })
}
