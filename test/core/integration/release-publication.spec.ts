import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import YAML from 'yaml'
import { verifyDesktopFeed } from '../../../scripts/distribution/runtime.js'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { createDesktopReceipts, createRuntimeReceipts } from '../../fixtures/distribution'
import { formatReleaseNotes, type ReleaseContent } from '../../../scripts/release/release-content'

const keys = generateKeyPairSync('ed25519')
const publisher = pathToFileURL(path.resolve('scripts/release/publish-distribution.js')).href
const execute = promisify(execFile)
const VERSION = '2.0.0-alpha.1'
const TAG = `v${VERSION}`
const content: ReleaseContent = {
  schemaVersion: 1, version: VERSION, date: '2026-12-11', desktop: { minimumServerVersion: VERSION },
  title: 'A quieter home', summary: ['My latest improvements.'],
  changes: { new: [], improvements: ['Reduced background activity.'], fixes: [], removed: [] }
}
let root: string
let commit: string
let api: http.Server
let env: NodeJS.ProcessEnv
let statePath: string
let evaluationPath: string
const git = async (...args: string[]): Promise<string> =>
  (await execute('git', args, { cwd: root })).stdout.trim()

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-publication-'))
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: VERSION }))
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'Release fixture')
  await git('config', 'user.email', 'release@example.invalid')
  await git('add', 'package.json')
  await git('commit', '-m', 'Release source')
  commit = await git('rev-parse', 'HEAD')
  await git('tag', '-a', TAG, '-m', 'Candidate')
  await git('remote', 'add', 'origin', root)
  const directory = path.join(root, 'verified')
  await fs.mkdir(directory)
  await fs.writeFile(path.join(directory, 'leon-release.json'), JSON.stringify(content))
  await fs.writeFile(path.join(directory, 'release-notes.md'), formatReleaseNotes(content))
  await fs.writeFile(path.join(directory, 'github-notes.md'), formatReleaseNotes(content, 'github'))
  await fs.writeFile(path.join(directory, 'verification.json'), JSON.stringify({ commit, tag: TAG, version: VERSION,
    runId: '42', mode: 'upgrade' }))
  evaluationPath = path.join(directory, 'leon-quick-evals.json')
  await fs.writeFile(evaluationPath, JSON.stringify({
    schemaVersion: 1, sha: commit, version: VERSION, runId: '42', attempt: 1, source: 'release',
    recordedAt: 1_800_000_000_000, durationMs: 40_000, suiteRevision: 'a'.repeat(64),
    model: 'deepseek/deepseek-flash', reasoning: 'high',
    results: [{ scenario: 'selected-lookup', status: 'Passed', samples: [] }]
  }))
  await createRuntimeReceipts(path.join(root, 'archives'), { version: VERSION, commit, runId: '42' })
  statePath = path.join(root, 'published.json')
  const executable = path.join(root, 'bin', 'gh')
  await fs.mkdir(path.dirname(executable))
  // The fake CLI owns a local release with the same draft/upload/publish
  // boundaries as GitHub; no command can contact or mutate a real repository.
  await fs.writeFile(executable, `#!${process.execPath}
    const fs = require('node:fs');
    const file = process.env.RELEASE_FIXTURE_STATE;
    const args = process.argv.slice(2);
    let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null;
    const action = args[1];
    if (args[2] === 'updates-main') {
      if (state.draft) process.exit(1);
      if (action === 'edit') {
        state.feedVersion = args[args.indexOf('--notes') + 1];
        fs.writeFileSync(file, JSON.stringify(state));
        process.exit(0);
      }
      if (action === 'create' && (!args.includes('--prerelease') || !args.includes('--latest=false'))) process.exit(1);
      if (action === 'upload' && !args.includes('--clobber')) process.exit(1);
      const manifest = args.find(name => name.endsWith('leon-runtime-assets.json'));
      const digest = 'sha256:' + require('node:crypto').createHash('sha256').update(fs.readFileSync(manifest)).digest('hex');
      if (!state.assets.some(asset => asset.name === 'leon-runtime-assets.json' && asset.digest === digest)) process.exit(1);
      if (process.env.FAIL_FEED) process.exit(1);
      const feeds = args.filter(arg => arg.endsWith('.yml')).map(file => {
        const body = fs.readFileSync(file, 'utf8');
        const digest = 'sha256:' + require('node:crypto').createHash('sha256').update(body).digest('hex');
        if (!state.assets.some(asset => asset.name === require('node:path').basename(file) && asset.digest === digest)) process.exit(1);
        return body;
      });
      if (feeds.length !== (state.installers ? 4 : 0) || !feeds.every(body => body.includes('https://github.com/fixture/leon/releases/download/${TAG}/') &&
        body.includes('My latest improvements.') && !body.includes('Download Leon Desktop'))) process.exit(1);
      state.feedVersion = '${VERSION}';
      state.actions.push('feed');
      fs.writeFileSync(file, JSON.stringify(state));
      process.exit(0);
    }
    if (action === 'create') {
      if (state || !args.includes('--draft') || args.includes('--prerelease')) process.exit(1);
      state = { draft: true, uploaded: false, actions: [], assets: [] };
    } else if (!state?.draft) process.exit(1);
    if (action === 'upload') {
      const content = JSON.parse(fs.readFileSync(args[3]));
      if (content.version !== '${VERSION}') process.exit(1);
      const evaluation = JSON.parse(fs.readFileSync(args[4]));
      if (evaluation.sha !== process.env.GITHUB_SHA || evaluation.version !== '${VERSION}') process.exit(1);
      if (args.filter(name => name.endsWith('.tar.gz')).length !== 4 ||
          args.filter(name => name.endsWith('.yml')).length !== (process.env.LEON_DESKTOP_ASSETS ? 4 : 0)) process.exit(1);
      const manifest = JSON.parse(fs.readFileSync(args.find(name => name.endsWith('leon-runtime-assets.json'))));
      if (!manifest.signature || manifest.assets.length !== 4 || manifest.release.notes.includes('Download Leon')) process.exit(1);
      if (process.env.LEON_DESKTOP_ASSETS) {
        if (args.filter(name => name.endsWith('.blockmap')).length !== 2) process.exit(1);
        state.installers = true;
      }
      state.assets = args.slice(3, args.indexOf('--repo')).map(file => ({
        name: require('node:path').basename(file),
        digest: 'sha256:' + require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
      }));
      if (process.env.INCOMPLETE_UPLOAD) state.assets.pop();
      state.uploaded = true;
    }
    if (action === 'edit') {
      if (!state.uploaded || !args.includes('--draft=false') || !args.includes('--prerelease=false') || !args.includes('--latest=true')) process.exit(1);
      state.draft = false;
    }
    if (action === 'create' || action === 'edit') {
      state.title = args[args.indexOf('--title') + 1];
      state.body = fs.readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8');
    }
    state.actions.push(action);
    fs.writeFileSync(file, JSON.stringify(state));
  `, { mode: 0o755 })
  api = http.createServer(async (request, response) => {
    expect(request.headers.authorization).toBe('Bearer fixture-token')
    try {
      response.setHeader('Content-Type', 'application/json')
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
      if (request.url?.endsWith('/latest') && state.latest) {
        response.end(JSON.stringify({ tag_name: state.latest }))
        return
      }
      if (request.url?.endsWith('/updates-main')) {
        if (state.feedVersion) {
          response.end(JSON.stringify({ body: state.feedVersion, prerelease: true, draft: false }))
        } else {
          response.writeHead(404).end()
        }
        return
      }
      if (request.url?.includes('?per_page=')) {
        response.end(JSON.stringify([{ ...state, tag_name: TAG }]))
      } else if (state.draft) {
        response.writeHead(404).end()
      } else {
        response.end(JSON.stringify(state))
      }
    } catch {
      response.statusCode = 404
      response.end('{}')
    }
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  env = { ...process.env, GH_TOKEN: 'fixture-token', GITHUB_REPOSITORY: 'fixture/leon', GITHUB_RUN_ID: '42',
    LEON_RUNTIME_ASSETS: path.join(root, 'archives'),
    LEON_RUNTIME_SIGNING_KEY: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    GITHUB_SHA: commit, GITHUB_REF_NAME: TAG, LEON_RELEASE_OUTPUT: directory,
    GITHUB_API_URL: `http://127.0.0.1:${(api.address() as { port: number }).port}`,
    RELEASE_FIXTURE_STATE: statePath, PATH: `${path.dirname(executable)}${path.delimiter}${process.env['PATH'] ?? ''}` }
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await fs.rm(root, { recursive: true, force: true })
})

const publish = (): Promise<unknown> => execute(process.execPath, ['--input-type=module', '-e',
  `import { publishDistribution } from '${publisher}';
  await publishDistribution({ publicKey: ${JSON.stringify(keys.publicKey.export({ format: 'pem', type: 'spki' }))} })`],
{ cwd: root, env })

it.skipIf(process.platform === 'win32')('publishes the first public alpha as Latest only after verifying the draft', async () => {
  await publish()
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
  expect(state).toMatchObject({ draft: false, uploaded: true,
    actions: ['create', 'upload', 'edit', 'feed'] })
  expect(state.body).toContain('Download Leon server')
  expect(state.body).not.toContain('Desktop')
  expect(state.body.match(/\.tar\.gz\)/g)).toHaveLength(4)
})

it.skipIf(process.platform === 'win32')('keeps a stale draft from reclaiming Latest on a retry', async () => {
  await fs.writeFile(statePath, JSON.stringify({ draft: true, actions: [], assets: [], latest: 'v2.0.0-beta.1' }))
  await expect(publish()).rejects.toThrow('newer release is already Latest')
  expect(JSON.parse(await fs.readFile(statePath, 'utf8')).draft).toBe(true)
})

it.skipIf(process.platform === 'win32')('repairs a failed server-only feed without replacing the published release', async () => {
  env['FAIL_FEED'] = 'true'
  await expect(publish()).rejects.toThrow()
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
  expect(state.draft).toBe(false)
  delete env['FAIL_FEED']
  await publish()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8')).actions).toEqual(['create', 'upload', 'edit', 'feed'])
  state.assets[0].digest = 'sha256:changed'
  await fs.writeFile(statePath, JSON.stringify(state))
  await expect(publish()).rejects.toThrow('different digest')
})

it.skipIf(process.platform === 'win32')('blocks unverified content, changed tags and replacement of an already public release', async () => {
  env['GITHUB_RUN_ID'] = 'another-run'
  await expect(publish()).rejects.toThrow('receipt')
  await expect(fs.access(statePath)).rejects.toThrow()
  env['GITHUB_RUN_ID'] = '42'
  await git('commit', '--allow-empty', '-m', 'A different source revision')
  await git('tag', '-f', TAG)
  // Restore the checked-out commit while leaving the remote tag changed.
  await git('checkout', '--detach', commit)
  await expect(publish()).rejects.toThrow('tag moved')
  await expect(fs.access(statePath)).rejects.toThrow()
  await git('tag', '-f', TAG, commit)
  await fs.writeFile(statePath, JSON.stringify({ draft: false, uploaded: true }))
  await expect(publish()).rejects.toThrow('missing or unexpected assets')
  expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toEqual({ draft: false, uploaded: true })
})

it.skipIf(process.platform === 'win32')('rejects evaluation measurements from a different commit before creating a release', async () => {
  const evaluation = JSON.parse(await fs.readFile(evaluationPath, 'utf8'))
  await fs.writeFile(evaluationPath, JSON.stringify({ ...evaluation, sha: 'b'.repeat(40) }))

  await expect(publish()).rejects.toThrow('evaluation must match the release commit')
  await expect(fs.access(statePath)).rejects.toThrow()
})

it.skipIf(process.platform === 'win32')('publishes installers in the product draft and only then advances the main feed', async () => {
  const policy = { ...content, desktop: { ...content.desktop, minimumSupportedVersion: VERSION },
    requiredUpdateReason: 'I need a newer desktop runtime.' }
  const output = env['LEON_RELEASE_OUTPUT']!
  await fs.writeFile(path.join(output, 'leon-release.json'), JSON.stringify(policy))
  env['LEON_DESKTOP_ASSETS'] = path.join(root, 'desktop')
  await createDesktopReceipts(env['LEON_DESKTOP_ASSETS'], { version: VERSION, commit, runId: '42' })
  env['LEON_CANDIDATE_RUN'] = '42'
  env['GITHUB_RUN_ID'] = '43'
  // Linux packages come from the candidate, native signatures from the tag.
  for (const platform of ['darwin-arm64', 'win32-x64']) {
    const receipt = path.join(env['LEON_DESKTOP_ASSETS'], platform, 'desktop-verification.json')
    const verified = JSON.parse(await fs.readFile(receipt, 'utf8'))
    await fs.writeFile(receipt, JSON.stringify({ ...verified, runId: '43' }))
  }
  env['INCOMPLETE_UPLOAD'] = 'true'
  await expect(publish()).rejects.toThrow()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toMatchObject({
    draft: true, installers: true, actions: ['create', 'upload']
  })
  delete env['INCOMPLETE_UPLOAD']
  await publish()
  const metadata = YAML.parse(await fs.readFile(path.join(output, 'latest.yml'), 'utf8'))
  const key = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString()
  const verify = (): ReturnType<typeof verifyDesktopFeed> => verifyDesktopFeed('https://github.com/fixture/leon', metadata, 'win32-x64', key)
  const feed = verify()
  metadata.files[0].url += '.changed'
  expect(verify).toThrow('signed release')
  expect(feed.release).toMatchObject({ desktop: policy.desktop, requiredUpdateReason: policy.requiredUpdateReason })
  const actions = ['create', 'upload', 'upload', 'edit', 'feed']
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
  expect(state.actions).toEqual(actions)
  expect(state.title).toBe(`Leon 2.0 Alpha 1: ${content.title}`)
  expect(state.body).not.toContain(content.title)
  const [table, notes] = state.body.split('\n\n## Summary\n\n')
  expect(notes).toBe('My latest improvements.\n\n## Changes\n\n### Improvements\n\n- Reduced background activity.\n')
  expect(table).toContain('Download Leon Desktop')
  const links = [...table.matchAll(/\[Download ([^\]]+)\]\(([^)]+)\)/g)]
  const installers = state.assets.filter(({ name }: { name: string }) => /\.(dmg|exe|AppImage|deb)$/.test(name))
  expect(installers).toHaveLength(6)
  expect(links.map((match) => match[2]).sort()).toEqual(installers.map(({ name }: { name: string }) =>
    `https://github.com/fixture/leon/releases/download/${TAG}/${name}`).sort())
  for (const [, label, url] of links) {
    expect(label).toBe(path.basename(url!).toLowerCase())
  }
  const linuxRows = table.split('\n').filter((row: string) => row.startsWith('| Linux |'))
  expect(linuxRows).toHaveLength(2)
  for (const row of linuxRows) {
    expect(row).toMatch(/\.appimage\]\([^)]+\)<br>\[Download [^|]+\.deb\]/)
  }
  await publish()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8')).actions).toEqual([...actions, 'feed'])
})

it.skipIf(process.platform === 'win32').each(['version', 'commit', 'platform', 'tampering', 'signature', 'installation', 'feed'])(
  'rejects Desktop %s failures before a publication write', async (failure) => {
    const directory = path.join(root, 'desktop')
    env['LEON_DESKTOP_ASSETS'] = directory
    await createDesktopReceipts(directory, { version: failure === 'version' ? '1.0.0' : VERSION,
      commit: failure === 'commit' ? 'other' : commit, runId: '42' })
    const folder = path.join(directory, 'win32-x64')
    if (failure === 'platform') {
      await fs.rm(folder, { recursive: true })
    } else if (failure === 'tampering') {
      await fs.writeFile(path.join(folder, `leon-desktop-${VERSION}-win32-x64.exe`), 'tampered')
    } else if (failure === 'signature' || failure === 'installation' || failure === 'feed') {
      const receipt = path.join(folder, 'desktop-verification.json')
      const mismatch = {
        signature: { signed: false },
        installation: { installedAndRelaunched: false },
        feed: { feedURL: 'https://example.com/other-feed/' }
      }[failure]
      await fs.writeFile(receipt, JSON.stringify({ ...JSON.parse(await fs.readFile(receipt, 'utf8')), ...mismatch }))
    }
    await expect(publish()).rejects.toThrow()
    await expect(fs.access(statePath)).rejects.toThrow()
  })
