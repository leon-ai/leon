import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

import { distributionConfig } from '../scripts/distribution-config.mjs'
import { advanceUpdateFeed } from '../../../scripts/release/publish-distribution.js'
import { desktopMetadataName } from '../scripts/publish-release.mjs'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('electron-builder'))
const { AppInfo } = builder('app-builder-lib/out/appInfo')
const { getPublishConfigs } = builder('app-builder-lib/out/publish/PublishManager')
const { GenericProvider } = require('electron-updater/out/providers/GenericProvider')

test('main builds publish the metadata filename requested by the Desktop updater', async () => {
  const manifest = require('../package.json')
  const contract = { repository: 'https://github.com/fixture/leon', author: { name: 'Leon', email: 'test@example.com' } }
  const config = distributionConfig({ root: '.', staging: 'staging', output: 'output', manifest,
    contract, release: true })
  const info = { config, metadata: { ...manifest, version: '2.0.0-alpha.1' } }
  info.appInfo = new AppInfo(info)
  const [resolved] = await getPublishConfigs({ platformSpecificBuildOptions: config.mac,
    config, info, expandMacro: (value) => value }, null, null, true)

  assert.equal(resolved.url, `${contract.repository}/releases/download/updates-main/`)
  assert.equal(resolved.channel, 'latest')
  // Electron selects Linux feeds by the architecture of the running process.
  for (const platform of ['darwin', 'linux', 'win32']) {
    const provider = new GenericProvider(resolved, { channel: 'latest' }, { platform })
    assert.equal(`${provider.channel}.yml`, desktopMetadataName(`${platform}-${process.arch}`))
  }
})

test('advances one feed through milestones and ignores older retries and nightlies', async () => {
  const uploaded = []
  let previous = '2.0.0-alpha.0.33'
  const advance = (version) => advanceUpdateFeed({
    verified: { version, commit: 'commit' }, feeds: ['latest.yml'], repository: 'fixture/leon',
    getRelease: async () => ({ body: previous }),
    run: async (_command, args) => {
      assert.equal(args[2], 'updates-main')
      if (args[1] === 'edit') {
        assert.ok(args.includes('--prerelease') && args.includes('--latest=false'))
        previous = args[args.indexOf('--notes') + 1]
      } else if (args[1] === 'upload') {
        uploaded.push(previous)
      }
    }
  })
  await advance('2.0.0-alpha.1')
  await advance('2.0.0-nightly.1')
  await advance('2.0.0-beta.1')
  await advance('2.0.0-rc.1')
  await advance('2.0.0')
  await advance('2.0.0-alpha.2')
  assert.deepEqual(uploaded, ['2.0.0-alpha.1', '2.0.0-beta.1', '2.0.0-rc.1', '2.0.0'])
})
