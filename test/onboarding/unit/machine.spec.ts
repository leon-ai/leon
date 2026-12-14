import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { ContextProbeHelper } from '@/core/context-manager/context-probe-helper'
import { suggestOwnerName } from '@/core/onboarding/machine'

afterEach(() => {
  vi.restoreAllMocks()
})

it.each([
  ['LOUIS', 'louis', 'Louis-MacBook-Pro.local', 'Louis'],
  ['guest', 'guest', 'louis-desktop.local', 'Louis'],
  ['guest', 'Alex', 'desktop.local', 'Alex'],
  ['guest', 'guest', 'desktop.alex.local', undefined],
  ['notlouis', 'notlouis', 'desktop', undefined],
  ['alex', 'alex', 'louis-desktop', undefined]
])('suggests only an unambiguous whole first name for %s, %s and %s', (account, folder, host, expected) => {
  vi.spyOn(ContextProbeHelper.prototype, 'getSafeUsername').mockReturnValue(account)
  vi.spyOn(os, 'homedir').mockReturnValue(path.join('users', folder))
  vi.spyOn(os, 'hostname').mockReturnValue(host)

  expect(suggestOwnerName()).toBe(expected)
})
