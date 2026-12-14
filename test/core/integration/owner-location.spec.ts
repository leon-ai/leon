import { expect, it, vi } from 'vitest'

import { ContextProbeHelper } from '@/core/context-manager/context-probe-helper'

it('keeps provider priority when lookups overlap and a failed connection stays open', () => {
  const helper = new ContextProbeHelper()

  vi.spyOn(helper, 'probeVpnOrProxyStatus').mockReturnValue({
    behindVpnOrProxy: false,
    hasProxyEnv: false,
    tunnelInterfaces: [],
    defaultRouteInterface: '',
    vpnProcesses: [],
    reasons: []
  })

  // Preload fetch in the probe process. Hold the first response until all
  // requests have started so the test does not depend on network timings.
  const fixture = `
    const first = Promise.withResolvers()
    globalThis.fetch = async (url) => {
      const host = new URL(url).hostname
      if (host === 'ipapi.co') {
        return first.promise
      }
      if (host === 'ipwho.is') {
        return Response.json({ city: 'Ottawa', country: 'Canada', country_code: 'CA' })
      }

      setImmediate(() => {
        first.resolve(Response.json({ city: 'Toronto', country_name: 'Canada', country_code: 'CA' }))
      })
      // A socket can outlive a rejected fetch.
      setInterval(() => {}, 1_000)
      throw new Error('Connection failed')
    }
  `

  vi.stubEnv('NODE_OPTIONS', `--import=data:text/javascript,${encodeURIComponent(fixture)}`)

  expect(helper.probeOwnerLocation({}).value).toContain('Toronto, Canada')
})
