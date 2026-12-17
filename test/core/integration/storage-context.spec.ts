import { statfsSync } from 'node:fs'

import { expect, it } from 'vitest'

import { ContextProbeHelper } from '@/core/context-manager/context-probe-helper'

it.runIf(process.platform === 'darwin')('reports the macOS root volume capacity with explicit units', () => {
  const { blocks, bsize } = statfsSync('/')
  const root = new ContextProbeHelper().probeStorage().entries.find((entry) => entry.mountPoint === '/')

  expect(root?.size).toBe(`${(blocks * bsize / 1_024 ** 3).toFixed(2)} GiB`)
})
