import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import YAML from 'yaml'
import { afterEach, describe, expect, it } from 'vitest'

import { RELEASE_ASSET_NAME, formatReleaseNotes, selectPreviousDistribution,
  validateReleaseContent, type PublishedDistribution, type ReleaseContent } from '../../../scripts/release/release-content'
import { parseReleaseNotes } from '@/core/ota/release-notes'

import { collectDesktopAssets } from '../../../apps/desktop/scripts/publish-release.mjs'
import { downloadTable } from '../../../scripts/release/publish-distribution.js'
import { createDesktopReceipts, createRuntimeReceipts } from '../../fixtures/distribution'
import { listRuntimeReleases, readRuntimeFeed, verifyDesktopFeed } from '../../../scripts/distribution/runtime.js'
import { isGitHubPrerelease, isMainVersion, requiredUpdateReason } from '../../../scripts/distribution/release-version.js'
import { verifyRuntimeManifest } from '../../../scripts/distribution/signatures.js'
import { collectRuntimeAssets } from '../../../scripts/distribution/collect-assets.js'
import { copyRuntimeDependencies } from '../../../scripts/distribution/dependencies.js'
import { REQUIRED_RUNTIME_PLATFORMS, RUNTIME_RELEASE_ASSET } from '../../../bridges/runtime/contracts/distribution.js'

const VERSION = '2.0.0-alpha.0.2'
const content: ReleaseContent = {
  schemaVersion: 1, version: VERSION, date: '2026-12-11', desktop: { minimumServerVersion: '2.0.0-alpha.0.1' },
  title: 'A place for each project', summary: ['Keep **shared context** close.', 'Group related conversations and folders.'],
  changes: { new: ['Create workspaces.'], improvements: ['Find folders faster.'], fixes: ['Keep dialogs scrollable.'], removed: [] }
}
const published = (version: string, overrides: Partial<PublishedDistribution> = {}): PublishedDistribution => ({
  tag_name: `v${version}`, draft: false, prerelease: true, assets: [{ name: RELEASE_ASSET_NAME }], ...overrides
})

describe('release distribution content', () => {
  it('preserves the UTC date, Markdown paragraphs and categories in the generated public notes', () => {
    expect(validateReleaseContent(content, VERSION, `v${VERSION}`)).toBe(content)
    const notes = parseReleaseNotes(formatReleaseNotes(content))
    expect(notes.date).toBe(content.date)
    expect(notes.highlights).toBe(content.summary.join('\n\n'))
    expect(notes.changelog).toEqual({ new: '- Create workspaces.', improvements: '- Find folders faster.',
      fixes: '- Keep dialogs scrollable.', removed: '' })
  })

  it('rejects inconsistent, unsupported or incomplete release documents before publication', () => {
    for (const input of [null, {}, { ...content, schemaVersion: 2 }, { ...content, version: '2.0.0' },
      { ...content, summary: '' }, { ...content, summary: [] }, { ...content, summary: [' '] },
      { ...content, date: '2026-02-30' }, { ...content, date: '12/11/2026' }, { ...content, highlights: [] }, { ...content, title: ' ' }, { ...content, changes: { new: [] } },
      { ...content, unexpected: true }]) {
      expect(() => validateReleaseContent(input, VERSION, `v${VERSION}`)).toThrow()
    }
    expect(() => validateReleaseContent(content, VERSION, 'v2.0.0')).toThrow('tag')
    expect(() => validateReleaseContent(content, `${VERSION}+dev`, `v${VERSION}+dev`)).toThrow('without build metadata')
  })

  it('requires a signed explanation only for components below their own support floor', () => {
    const older = content.desktop.minimumServerVersion
    const policy = { ...content, server: { minimumSupportedVersion: VERSION },
      requiredUpdateReason: 'I need a fix to keep your profile safe.' }
    const validate = (value: unknown): ReleaseContent => validateReleaseContent(value, VERSION, `v${VERSION}`)
    expect(requiredUpdateReason(validate(policy), VERSION, 'server', older)).toBe(policy.requiredUpdateReason)
    expect(requiredUpdateReason(policy, VERSION, 'desktop', older)).toBeUndefined()
    expect(requiredUpdateReason(policy, VERSION, 'server', VERSION)).toBeUndefined()
    const desktop = { ...content.desktop, minimumSupportedVersion: VERSION }
    const native = validate({ ...content, desktop, requiredUpdateReason: policy.requiredUpdateReason })
    expect(requiredUpdateReason(native, VERSION, 'desktop', older)).toBe(policy.requiredUpdateReason)
    expect(requiredUpdateReason(native, VERSION, 'server', older)).toBeUndefined()
    expect(() => validate({ ...policy, requiredUpdateReason: ' ' })).toThrow()
    expect(() => validate({ ...content, server: policy.server })).toThrow()
    expect(() => validate({ ...policy, server: { minimumSupportedVersion: '3.0.0' } })).toThrow()
  })

  it('requires a server compatibility floor covered by the Desktop release', () => {
    for (const desktop of [undefined, {}, { minimumServerVersion: '1.9.0' },
      { minimumServerVersion: '2.0.0-alpha.0.3' }, { minimumServerVersion: `${VERSION}+dev` }]) {
      expect(() => validateReleaseContent({ ...content, desktop }, VERSION, `v${VERSION}`)).toThrow()
    }
  })

  it.each([
    ['2.0.0-alpha.0', true, true],
    ['2.0.0-alpha.0.33', true, true],
    ['2.0.0-alpha.1', true, false],
    ['2.0.0-beta.0', true, false],
    ['2.0.0-rc.1', true, false],
    ['2.0.0', true, false],
    ['2.0.0-nightly.1', false, true],
    ['2.0.0-alpha.2.nightly.1', false, true],
    ['2.0.0+dev', false, true]
  ] as const)('separates OTA eligibility from GitHub prerelease status for %s', (version, main, prerelease) => {
    expect(isMainVersion(version)).toBe(main)
    expect(isGitHubPrerelease(version)).toBe(prerelease)
  })

  it('uses the newest OTA baseline across milestones and ignores nightly and component tags', () => {
    const releases = [published('2.0.0-alpha.0.1'), published('2.0.0-alpha.0'),
      published('2.0.0-alpha.0.9', { draft: true }), published('1.0.0', { prerelease: false }),
      published('2.0.0-alpha.0.1.1', { assets: [] }), published('bridge_v9.0.0'), published('2.0.0-nightly.1')]
    expect(selectPreviousDistribution(releases, VERSION)?.tag_name).toBe('v2.0.0-alpha.0.1')
    expect(selectPreviousDistribution(releases, '2.0.0')?.tag_name).toBe('v2.0.0-alpha.0.1')
  })

  it('identifies a first OTA distribution and refuses to reuse or decrease published versions', () => {
    expect(selectPreviousDistribution([published('1.0.0', { assets: [] })], '2.0.0')).toBeNull()
    expect(() => selectPreviousDistribution([published(VERSION)], VERSION)).toThrow('advance')
    expect(() => selectPreviousDistribution([published('2.0.0-alpha.1')], VERSION)).toThrow('advance')
  })
})


describe('packaged hardware inspection', () => {
  it.each([
    ['darwin-arm64', ['mac-arm64-metal']],
    ['linux-arm64', ['linux-arm64']],
    ['linux-x64', ['linux-x64', 'linux-x64-vulkan']],
    ['win32-x64', ['win-x64', 'win-x64-vulkan']]
  ] as const)('keeps only the prebuilt inspection backends for %s', async (platform, expected) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-bindings-'))
    const modules = path.join(root, 'node_modules')
    const llama = path.join(modules, 'node-llama-cpp')
    const destination = path.join(root, 'output')
    const packaged = path.join(destination, 'node-llama-cpp')
    try {
      const { optionalDependencies } = JSON.parse(await fs.readFile('node_modules/node-llama-cpp/package.json', 'utf8'))
      await fs.mkdir(path.join(llama, 'llama'), { recursive: true })
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ dependencies: { 'node-llama-cpp': '*' } }))
      await fs.writeFile(path.join(llama, 'package.json'), JSON.stringify({ name: 'node-llama-cpp', optionalDependencies }))
      await fs.writeFile(path.join(llama, 'llama/gitRelease.bundle'), 'source')
      for (const name of Object.keys(optionalDependencies)) {
        const binding = path.join(modules, name)
        await fs.mkdir(binding, { recursive: true })
        await fs.writeFile(path.join(binding, 'package.json'), JSON.stringify({ name }))
      }

      await copyRuntimeDependencies(root, destination, platform)
      expect((await fs.readdir(path.join(packaged, 'node_modules/@node-llama-cpp'))).sort()).toEqual(expected)
      await expect(fs.stat(path.join(packaged, 'llama/gitRelease.bundle'))).rejects.toHaveProperty('code', 'ENOENT')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('verified release publication', () => {
  let directory: string
  const pair = generateKeyPairSync('ed25519')
  const keys = {
    signingKey: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString()
  }
  const verified = { version: VERSION, commit: 'candidate-commit', runId: 'release-run' }
  const prepare = async (): Promise<void> => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-release-runtime-'))
    await createRuntimeReceipts(directory, verified)
  }
  afterEach(async () => {
    if (directory) {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it('warns about an approved unsigned Windows installer while authenticating the update', async () => {
    await prepare()
    const desktop = path.join(directory, 'desktop')
    const candidate = { ...verified, tag: `v${VERSION}` }
    const repository = 'fixture/leon'
    const release = { title: content.title, date: content.date, notes: formatReleaseNotes(content) }
    const collect = (approvedTag: string): ReturnType<typeof collectDesktopAssets> => collectDesktopAssets(desktop, candidate, directory,
      repository, content.title, approvedTag)

    await createDesktopReceipts(desktop, verified)
    await fs.writeFile(path.join(directory, 'release-notes.md'), release.notes)
    const receipt = path.join(desktop, 'win32-x64', 'desktop-verification.json')
    const windows = JSON.parse(await fs.readFile(receipt, 'utf8'))
    await fs.writeFile(receipt, JSON.stringify({ ...windows, signed: false }))
    await expect(collect('')).rejects.toThrow('Windows signature')
    const builds = await collect(candidate.tag)
    expect(downloadTable(repository, candidate, builds)).toContain('installer is unsigned')
    await fs.rm(desktop, { recursive: true })
    await collectRuntimeAssets(directory, verified, directory, { ...keys, desktopUpdates: builds.desktopUpdates, release })
    await builds.writeFeeds(JSON.parse(await fs.readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8')))
    const metadata = YAML.parse(await fs.readFile(path.join(directory, 'latest.yml'), 'utf8'))
    const verify = (): ReturnType<typeof verifyDesktopFeed> => verifyDesktopFeed(`https://github.com/${repository}`, metadata, 'win32-x64', keys.publicKey)

    expect(verify().release).toEqual(release)
    metadata.files[0].sha512 = 'changed'
    expect(verify).toThrow('signed release')
  })

  it('combines only checksummed archives verified for the exact release workflow', async () => {
    await prepare()
    const files = await collectRuntimeAssets(directory, verified, directory, keys)
    expect(files).toHaveLength(REQUIRED_RUNTIME_PLATFORMS.length + 1)
    const manifest = JSON.parse(await fs.readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8'))
    const payload = verifyRuntimeManifest(manifest, keys.publicKey)
    expect(payload.version).toBe(VERSION)
    expect(() => verifyRuntimeManifest(payload, keys.publicKey)).toThrow('unsigned')
    expect(() => verifyRuntimeManifest({ ...manifest, version: '1.0.0' }, keys.publicKey)).toThrow('invalid')
    expect(() => verifyRuntimeManifest({ ...manifest, desktopProtocolVersion: 0 }, keys.publicKey)).toThrow('invalid')
    manifest.assets[0].sha256 = '0'.repeat(64)
    expect(() => verifyRuntimeManifest(manifest, keys.publicKey)).toThrow('invalid')
    expect(manifest.assets.map((asset: { platform: string }) => asset.platform).sort()).toEqual([...REQUIRED_RUNTIME_PLATFORMS].sort())
    await expect(collectRuntimeAssets(directory, { ...verified, commit: 'another-commit' }, directory, keys)).rejects.toThrow()
  })

  it('retains older candidates across history pages and stops at the last partial page', async () => {
    const history = Array.from({ length: 23 }, (_, index) => published(`2.0.${index}`))
    const releases = await listRuntimeReleases('fixture/leon', async (url: string) => {
      const params = new URL(url).searchParams
      const size = Number(params.get('per_page'))
      const offset = (Number(params.get('page')) - 1) * size
      expect(offset).toBeLessThan(history.length)
      return history.slice(offset, offset + size)
    })
    expect(releases).toEqual(history)
  })

  it('authenticates update notes and resolves archives from the signed version on the main feed', async () => {
    await prepare()
    const release = { title: content.title, date: content.date, notes: formatReleaseNotes(content) }
    await collectRuntimeAssets(directory, verified, directory, { ...keys, release })
    const signed = JSON.parse(await fs.readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8'))
    const repository = 'https://github.com/fixture/leon'
    const read = async (url: string): Promise<unknown> => {
      expect(url).toBe(`${repository}/releases/download/updates-main/${RUNTIME_RELEASE_ASSET}`)
      return signed
    }
    const feed = await readRuntimeFeed(repository, read, keys.publicKey)
    expect(feed.baseURL).toBe(`${repository}/releases/download/v${VERSION}/`)
    expect(feed.release).toEqual(release)
    signed.release.notes = 'Unverified changes'
    await expect(readRuntimeFeed(repository, read, keys.publicKey)).rejects.toThrow('signature')
  })

  it('rejects a signed nightly manifest on the main feed', async () => {
    const nightly = { ...verified, version: '2.0.0-nightly.1' }
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-release-runtime-'))
    await createRuntimeReceipts(directory, nightly)
    await collectRuntimeAssets(directory, nightly, directory, keys)
    const signed = JSON.parse(await fs.readFile(path.join(directory, RUNTIME_RELEASE_ASSET), 'utf8'))
    await expect(readRuntimeFeed('https://github.com/fixture/leon', async () => signed, keys.publicKey))
      .rejects.toThrow('main feed')
  })

  it('refuses a missing or mismatched release signing key', async () => {
    await prepare()
    await expect(collectRuntimeAssets(directory, verified, directory, { ...keys, signingKey: '' })).rejects.toThrow('required')
    const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString()
    await expect(collectRuntimeAssets(directory, verified, directory, { ...keys, publicKey })).rejects.toThrow('invalid')
  })

  it('blocks publication when a platform or live inference verification is missing', async () => {
    await prepare()
    const folder = path.join(directory, REQUIRED_RUNTIME_PLATFORMS[0])
    const receiptPath = path.join(folder, 'runtime-ota-verification.json')
    const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'))
    await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, sessionsVerified: 0 }))
    await expect(collectRuntimeAssets(directory, verified, directory, keys)).rejects.toThrow('conversations, workspaces and profile isolation')
    await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, liveInference: false }))
    await expect(collectRuntimeAssets(directory, verified, directory, keys)).rejects.toThrow()
    await fs.rm(folder, { recursive: true })
    await expect(collectRuntimeAssets(directory, verified, directory, keys)).rejects.toThrow('Every supported release platform')
  })

  it('rejects archives modified after verification', async () => {
    await prepare()
    const folder = path.join(directory, REQUIRED_RUNTIME_PLATFORMS[0])
    const metadata = JSON.parse(await fs.readFile(path.join(folder, RUNTIME_RELEASE_ASSET), 'utf8'))
    const archive = path.join(folder, metadata.assets[0].name)
    const content = await fs.readFile(archive)
    content[0] = content[0] ^ 1
    await fs.writeFile(archive, content)
    await expect(collectRuntimeAssets(directory, verified, directory, keys)).rejects.toThrow()
  })
})
