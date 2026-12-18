import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  isHTTPPluginRequestAuthorized,
  rejectUnauthorizedHTTPPluginRequest
} from '@/core/http-server/http-plugins/auth'
import type {
  HTTPPluginReply,
  HTTPPluginRequest
} from '@/core/http-server/http-plugins/types'
import { PROFILE_TOKEN_ENV_NAME } from '@/core/profile-runtime/profile-auth'
import { getActiveProfileName, runWithProfileContext } from '@/core/profile-runtime/profile-context'
import * as profiles from '@/core/profile-runtime/profile-paths'

vi.mock('@/helpers/log-helper', () => ({
  LogHelper: {
    title: vi.fn(),
    error: vi.fn(),
    warning: vi.fn()
  }
}))

describe('External HTTP plugin loader', () => {
  it('loads plugins from conventional roots and lets profile plugins override global plugins', async () => {
    const { loadExternalHTTPPlugins } = await import(
      '@/core/http-server/http-plugins/loader'
    )
    const tempRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'leon-http-plugins-')
    )
    const globalPluginsRoot = path.join(tempRoot, 'global')
    const profilePluginsRoot = path.join(tempRoot, 'profile')
    const globalPlugin = path.join(globalPluginsRoot, 'company-agent')
    const profilePlugin = path.join(profilePluginsRoot, 'company-agent')

    await fs.mkdir(globalPlugin, { recursive: true })
    await fs.mkdir(profilePlugin, { recursive: true })
    await fs.writeFile(
      path.join(globalPlugin, 'plugin.yml'),
      [
        'id: company_agent',
        'name: Company Agent',
        'version: 1.0.0',
        'description: Global company integration',
        'entry: index.mjs'
      ].join('\n')
    )
    await fs.writeFile(
      path.join(globalPlugin, 'index.mjs'),
      [
        'export default {',
        '  id: "company-agent",',
        '  name: "Company Agent",',
        '  version: "1.0.0",',
        '  description: "Global company integration",',
        '  register: async () => undefined',
        '}'
      ].join('\n')
    )
    await fs.writeFile(
      path.join(profilePlugin, 'plugin.yml'),
      [
        'id: company_agent',
        'name: Profile Company Agent',
        'version: 2.0.0',
        'description: Profile company integration',
        'entry: index.mjs'
      ].join('\n')
    )
    await fs.writeFile(
      path.join(profilePlugin, 'index.mjs'),
      [
        'export const httpPlugin = {',
        '  id: "company-agent",',
        '  name: "Profile Company Agent",',
        '  version: "2.0.0",',
        '  description: "Profile company integration",',
        '  register: async () => undefined',
        '}'
      ].join('\n')
    )

    const plugins = await loadExternalHTTPPlugins([
      {
        scope: 'global',
        directory: globalPluginsRoot
      },
      {
        scope: 'profile',
        directory: profilePluginsRoot
      }
    ])

    expect(plugins).toHaveLength(1)
    expect(plugins[0]).toMatchObject({
      source: 'profile',
      path: profilePlugin,
      definition: {
        id: 'company-agent',
        name: 'Profile Company Agent',
        version: '2.0.0',
        description: 'Profile company integration'
      }
    })

    await fs.rm(tempRoot, { recursive: true, force: true })
  })
})

describe('External HTTP plugin authentication', () => {
  it('enters the requested profile only when its stored token matches', async ({ onTestFinished }) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-plugin-auth-'))
    const getProfilePaths = profiles.getProfilePaths

    onTestFinished(() => fs.rm(directory, { recursive: true, force: true }))
    // Redirect only the credential files so both header parsing and validation run.
    vi.spyOn(profiles, 'getProfilePaths').mockImplementation((name) => {
      const paths = getProfilePaths(name)

      return { ...paths, dotEnv: path.join(directory, `${paths.name}.env`) }
    })
    await fs.writeFile(path.join(directory, 'owner.env'), `${PROFILE_TOKEN_ENV_NAME}=fixture-token`)

    for (const [headers, authorized] of [
      [{ authorization: 'Bearer owner:fixture-token' }, true],
      [{ 'x-leon-profile-token': 'owner:fixture-token' }, true],
      [{}, false],
      [{ authorization: 'Bearer owner:wrong-token' }, false],
      [{ 'x-leon-profile-token': 'another:fixture-token' }, false]
    ] as const) {
      runWithProfileContext({ profileName: 'guest' }, () => {
        const request = { headers } as HTTPPluginRequest

        expect(isHTTPPluginRequestAuthorized(request)).toBe(authorized)
        expect(getActiveProfileName()).toBe(authorized ? 'owner' : 'guest')
      })
    }
  })

  it('returns the standard unauthorized response', () => {
    const send = vi.fn()
    const reply = { statusCode: 200, send } as unknown as HTTPPluginReply

    rejectUnauthorizedHTTPPluginRequest(reply)

    expect(reply.statusCode).toBe(401)
    expect(send).toHaveBeenCalledWith({
      success: false,
      status: 401,
      code: 'profile_unauthorized',
      message: 'Leon profile token is missing or invalid.'
    })
  })
})
