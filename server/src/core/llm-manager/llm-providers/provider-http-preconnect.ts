const MAXIMUM_RECENT_ORIGINS = 32
const PROBE_TIMEOUT_MS = 5_000
const REPEATED_PROBE_DELAY_MS = 1_000

const nextProbeAt = new Map<string, number>()

/**
 * Primes the same origin pool that the SDK uses for inference. The HEAD probe
 * carries no credentials, follows no redirects and sends no model input.
 */
export async function preconnectProviderHTTP(baseURL: string): Promise<void> {
  const url = URL.parse(baseURL)
  if (url?.protocol !== 'https:') {
    return
  }

  const now = Date.now()
  for (const [origin, deadline] of nextProbeAt) {
    if (deadline <= now) {
      nextProbeAt.delete(origin)
    }
  }
  if (nextProbeAt.has(url.origin) || nextProbeAt.size >= MAXIMUM_RECENT_ORIGINS) {
    return
  }

  nextProbeAt.set(url.origin, now + PROBE_TIMEOUT_MS + REPEATED_PROBE_DELAY_MS)
  try {
    // The origin can reject the probe and still leave its socket reusable.
    await globalThis.fetch(url.origin, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
  } finally {
    nextProbeAt.set(url.origin, Date.now() + REPEATED_PROBE_DELAY_MS)
  }
}
