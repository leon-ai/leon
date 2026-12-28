import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import http from 'node:http'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { UNSIGNED_WINDOWS_NOTICE } from '../../../scripts/release/readmes.js'
import { release } from '../../../scripts/release/release'

const execute = promisify(execFile)
const VERSION = '2.0.0-alpha.0.2'
const BRANCH = `release/${VERSION}`
const PREVIOUS_VERSION = '2.0.0-alpha.0.1'
let home: string
let root: string
let remote: string
let api: http.Server
let apiStatus: number
let candidate: { head_sha: string, conclusion: string }
let expired: boolean
let desktop: boolean
let published: { body: string, assets: { name: string, digest?: string, browser_download_url?: string, state?: string }[] }
const git = async (...args: string[]): Promise<string> =>
  (await execute('git', args, { cwd: root })).stdout.trim()
const content = {
  schemaVersion: 1, version: VERSION, desktop: { minimumServerVersion: PREVIOUS_VERSION },
  date: '2026-12-11', title: 'A quieter update', summary: ['Keep my profiles and projects close.'],
  changes: { new: [], improvements: ['Preserve owner data.'], fixes: [], removed: [] }
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-release-command-'))
  root = path.join(home, 'checkout')
  remote = path.join(home, 'origin.git')
  await fs.mkdir(root)
  await git('init', '-b', BRANCH)
  await git('config', 'user.name', 'Release fixture')
  await git('config', 'user.email', 'release@example.invalid')
  await git('init', '--bare', remote)
  await git('remote', 'add', 'origin', 'https://github.com/fixture/leon.git')
  await git('config', `url.${remote}.insteadOf`, 'https://github.com/fixture/leon.git')
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: VERSION }))
  await git('add', '.')
  await git('commit', '-m', 'Prepare version')
  await git('push', 'origin', BRANCH)
  apiStatus = 200
  candidate = { head_sha: '', conclusion: 'success' }
  expired = false
  desktop = false
  published = { body: '', assets: [] }
  api = http.createServer((request, response) => {
    if (request.url?.includes('/releases/tags/')) {
      response.end(JSON.stringify(request.url.endsWith('/updates-main')
        ? { assets: [{ name: 'latest.yml', digest: 'current' }] }
        : { ...published, tag_name: `v${VERSION}`, draft: false }))
      return
    }
    if (request.url?.includes('/actions/')) {
      const run = {
        ...candidate, id: 1, status: 'completed', head_branch: BRANCH, head_repository: { full_name: 'fixture/leon' },
        path: '.github/workflows/release-candidate.yml', event: 'push'
      }
      const artifacts = ['verified-release', 'leon-quick-evals', 'core-runtime-Linux-X64', 'core-runtime-Linux-ARM64',
        'core-runtime-macOS-ARM64', 'core-runtime-Windows-X64'].map((name) => ({ name, expired }))
      if (desktop) {
        artifacts.push({ name: 'desktop-release-linux-x64', expired }, { name: 'desktop-release-linux-arm64', expired })
      }
      response.end(JSON.stringify(request.url.includes('/artifacts') ? { artifacts } : { workflow_runs: [run] }))
      return
    }
    const page = Number(new URL(request.url!, 'http://localhost').searchParams.get('page') ?? '1')
    const pages = JSON.parse(process.env['LEON_RELEASE_FIXTURE_RELEASES'] ?? '[[]]') as unknown[][]
    response.statusCode = apiStatus
    response.setHeader('Content-Type', 'application/json')
    if (page < pages.length) {
      response.setHeader('Link', `<http://127.0.0.1:${(api.address() as { port: number }).port}/releases?page=${page + 1}>; rel="next"`)
    }
    response.end(JSON.stringify(pages[page - 1] ?? []))
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('GITHUB_API_URL', `http://127.0.0.1:${(api.address() as { port: number }).port}`)
  vi.stubEnv('GH_TOKEN', '')
  vi.stubEnv('LEON_RELEASE_FIXTURE_RELEASES', JSON.stringify([[
    { tag_name: 'updates-main', draft: false, prerelease: true, assets: [] },
    { tag_name: 'v2.0.0-nightly.1', draft: false, prerelease: true, assets: [] },
    { tag_name: `v${PREVIOUS_VERSION}`, draft: false, prerelease: true, assets: [] }
  ]]))
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await fs.rm(home, { recursive: true, force: true })
})

const commitContent = async (): Promise<void> => {
  await fs.writeFile(path.join(root, 'release.json'), JSON.stringify(content))
  await git('add', 'release.json')
  await git('commit', '-m', 'Review release notes')
  await git('push', 'origin', BRANCH)
  candidate.head_sha = await git('rev-parse', 'HEAD')
}

it.skipIf(process.platform === 'win32')('prepares reviewable content before tagging only a clean, pushed release commit', async () => {
  await release({ root })
  expect(JSON.parse(await fs.readFile(path.join(root, 'release.json'), 'utf8'))).toMatchObject({
    version: VERSION, desktop: { minimumServerVersion: VERSION }, summary: []
  })
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')
  await commitContent()
  await release({ root, dryRun: true })
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')
  await release({ root })
  expect(await git('ls-remote', '--tags', 'origin')).toContain(`refs/tags/v${VERSION}`)
  await expect(release({ root })).rejects.toThrow('already exists upstream')
})

it.skipIf(process.platform === 'win32')('keeps the version available until the pushed commit passes with retained artifacts', async () => {
  await commitContent()
  candidate.conclusion = 'failure'
  await expect(release({ root })).rejects.toThrow('has not passed')
  candidate.conclusion = 'success'
  expired = true
  await expect(release({ root })).rejects.toThrow('expired')
  expired = false
  await git('commit', '--allow-empty', '-m', 'Fix candidate')
  await git('push', 'origin', BRANCH)
  await expect(release({ root })).rejects.toThrow('No matching verification')
  expect(await git('tag')).toBe('')
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')

  candidate.head_sha = await git('rev-parse', 'HEAD')
  await release({ root })
  expect(await git('rev-parse', `v${VERSION}^{commit}`)).toBe(candidate.head_sha)
})

it.skipIf(process.platform === 'win32')('carries Desktop compatibility forward when preparing new release metadata', async () => {
  const filename = path.join(root, 'release.json')
  await fs.writeFile(filename, JSON.stringify({ ...content, version: PREVIOUS_VERSION }))

  await release({ root })

  expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toMatchObject({
    version: VERSION, desktop: { minimumServerVersion: PREVIOUS_VERSION }
  })
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')
})

it.skipIf(process.platform === 'win32')('refuses reused versions, unreviewed edits and commits missing from origin', async () => {
  await commitContent()
  vi.stubEnv('LEON_RELEASE_FIXTURE_RELEASES', JSON.stringify([[{ tag_name: `v${VERSION}`, draft: false, prerelease: true, assets: [] }]]))
  await expect(release({ root })).rejects.toThrow('advance')
  vi.stubEnv('LEON_RELEASE_FIXTURE_RELEASES', '[[]]')
  await fs.writeFile(path.join(root, 'owner-edit'), 'uncommitted')
  await expect(release({ root })).rejects.toThrow('Commit and push')
  await git('add', 'owner-edit')
  await git('commit', '-m', 'Unpushed code')
  await expect(release({ root })).rejects.toThrow('Push the current branch')
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')
})

it.skipIf(process.platform === 'win32')('requires successful discovery across release pages before creating metadata or tags', async () => {
  apiStatus = 429
  await expect(release({ root })).rejects.toThrow('Could not check published releases (429)')
  await expect(fs.access(path.join(root, 'release.json'))).rejects.toThrow()
  apiStatus = 200
  vi.stubEnv('LEON_RELEASE_FIXTURE_RELEASES', JSON.stringify([[], [{ tag_name: `v${VERSION}`, draft: false, prerelease: true, assets: [] }]]))
  await expect(release({ root })).rejects.toThrow('advance')
  expect(await git('ls-remote', '--tags', 'origin')).toBe('')
})

it.skipIf(process.platform === 'win32')('updates all published downloads on the latest develop commit and leaves the release checkout intact', async () => {
  await commitContent()
  desktop = true
  const files = ['README.md', 'README.fr.md', 'README.zh-CN.md']
  const base = 'https://github.com/fixture/leon/releases/download'
  const links = ['mac-arm64', 'win-x64', 'appimage-x64', 'deb-x64', 'appimage-arm64', 'deb-arm64'].map((id) => {
    const name = id.startsWith('appimage') ? `leon-desktop-${id}.AppImage` : `leon-desktop-${VERSION}-${id}.bin`
    published.assets.push({ name, state: 'uploaded', browser_download_url: `${base}/v${VERSION}/${name}` })

    return `[${id}]: ${base}/v${PREVIOUS_VERSION}/${name.replace(VERSION, PREVIOUS_VERSION)}`
  })
  const feed = { name: 'latest.yml', digest: 'current' }
  published.assets.push(feed)
  await git('switch', '-c', 'develop')
  for (const file of files) {
    await fs.writeFile(path.join(root, file), `New ${file} content\n**Windows** ${file} warning\n${links.join('\n')}\n`)
  }
  await git('add', '.')
  await git('commit', '-m', 'Concurrent documentation')
  await git('push', 'origin', 'develop')
  await git('switch', BRANCH)
  await release({ root })

  expect(await git('rev-parse', 'HEAD')).toBe(candidate.head_sha)
  expect(await git('rev-parse', 'origin/develop^')).toBe(await git('rev-parse', 'develop'))
  for (const file of files) {
    const text = await git('show', `origin/develop:${file}`)
    expect(text).toContain(`New ${file} content\n<!-- **Windows** ${file} warning -->`)
    expect(text.split(`/v${VERSION}/`)).toHaveLength(7)
    expect(text).not.toContain(PREVIOUS_VERSION)
  }

  const signed = await git('rev-parse', 'origin/develop')
  await release({ root, syncOnly: true })
  expect(await git('rev-parse', 'origin/develop')).toBe(signed)
  published.body = UNSIGNED_WINDOWS_NOTICE
  await release({ root, syncOnly: true, dryRun: true })
  expect(await git('rev-parse', 'origin/develop')).toBe(signed)
  await release({ root, syncOnly: true })
  expect(await git('show', 'origin/develop:README.fr.md')).toContain('\n**Windows** README.fr.md warning')

  const current = await git('rev-parse', 'origin/develop')
  feed.digest = 'stale'
  await expect(release({ root, syncOnly: true })).rejects.toThrow('feed')
  feed.digest = 'current'
  published.assets.shift()
  await expect(release({ root, syncOnly: true })).rejects.toThrow('Missing published installer')
  published.assets = []
  await release({ root, syncOnly: true })
  expect(await git('rev-parse', 'origin/develop')).toBe(current)
})
