import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

import { distributionConfig } from '../scripts/distribution-config.mjs'
import { advanceDesktopFeeds, desktopMetadataName } from '../scripts/publish-release.mjs'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('electron-builder'))
const { AppInfo } = builder('app-builder-lib/out/appInfo')
const { getPublishConfigs } = builder('app-builder-lib/out/publish/PublishManager')
const { GenericProvider } = require('electron-updater/out/providers/GenericProvider')

test('preview builds publish the metadata filename requested by the Desktop updater', async () => {
  const manifest = require('../package.json')
  const contract = { repository: 'https://github.com/fixture/leon', author: { name: 'Leon', email: 'test@example.com' } }
  const config = distributionConfig({ root: '.', staging: 'staging', output: 'output', manifest,
    contract, release: true, channel: 'preview' })
  const info = { config, metadata: { ...manifest, version: '2.0.0-alpha.1' } }
  info.appInfo = new AppInfo(info)
  const [resolved] = await getPublishConfigs({ platformSpecificBuildOptions: config.mac,
    config, info, expandMacro: (value) => value }, null, null, true)

  assert.equal(resolved.url, `${contract.repository}/releases/download/desktop-preview/`)
  assert.equal(resolved.channel, 'latest')
  // Electron selects Linux feeds by the architecture of the running process.
  for (const platform of ['darwin', 'linux', 'win32']) {
    const provider = new GenericProvider(resolved, { channel: 'latest' }, { platform })
    assert.equal(`${provider.channel}.yml`, desktopMetadataName(`${platform}-${process.arch}`))
  }
})

test('promotes stable releases to preview without downgrading a newer preview', async () => {
  const uploaded = []
  const advance = (version) => advanceDesktopFeeds({
    verified: { version, commit: 'commit' }, feeds: ['latest.yml'], repository: 'fixture/leon',
    getRelease: async (tag) => ({ body: tag === 'desktop-stable' ? '1.0.0' : '2.0.0-alpha.1' }),
    run: async (_command, args) => {
      if (args[1] === 'upload') {
        uploaded.push(args[2])
      }
    }
  })
  await advance('1.1.0')
  assert.deepEqual(uploaded.splice(0), ['desktop-stable'])
  await advance('2.0.0')
  assert.deepEqual(uploaded.splice(0), ['desktop-stable', 'desktop-preview'])
  await advance('2.0.0-alpha.2')
  assert.deepEqual(uploaded, ['desktop-preview'])
})
