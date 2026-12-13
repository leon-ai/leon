import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { createDesktopReceipts, createRuntimeReceipts } from '../../fixtures/distribution'

const keys = generateKeyPairSync('ed25519')
const publisher = pathToFileURL(path.resolve('scripts/release/publish-distribution.js')).href
const execute = promisify(execFile)
const VERSION = '2.0.0-alpha.0.2'
const TAG = `v${VERSION}`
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
  await fs.writeFile(path.join(directory, 'leon-release.json'), JSON.stringify({ version: VERSION, title: 'A quieter home' }))
  await fs.writeFile(path.join(directory, 'release-notes.md'), 'My latest improvements.\n')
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
    if (args[2] === 'desktop-preview') {
      if (action !== 'create' || state.draft || !state.installers) process.exit(1);
      const feeds = args.filter(arg => arg.endsWith('.yml')).map(file => fs.readFileSync(file, 'utf8'));
      if (feeds.length !== 4 || !feeds.every(body => body.includes('https://github.com/fixture/leon/releases/download/${TAG}/') &&
        body.includes('My latest improvements.'))) process.exit(1);
      state.actions.push('feed');
      fs.writeFileSync(file, JSON.stringify(state));
      process.exit(0);
    }
    if (action === 'create') {
      if (state || !args.includes('--draft')) process.exit(1);
      state = { draft: true, uploaded: false, actions: [], assets: [] };
    } else if (!state?.draft) process.exit(1);
    if (action === 'upload') {
      const content = JSON.parse(fs.readFileSync(args[3]));
      if (content.version !== '${VERSION}') process.exit(1);
      const evaluation = JSON.parse(fs.readFileSync(args[4]));
      if (evaluation.sha !== process.env.GITHUB_SHA || evaluation.version !== '${VERSION}') process.exit(1);
      if (args.filter(name => name.endsWith('.tar.gz')).length !== 4 || args.some(name => name.endsWith('.yml'))) process.exit(1);
      const manifest = JSON.parse(fs.readFileSync(args.find(name => name.endsWith('leon-runtime-assets.json'))));
      if (!manifest.signature || manifest.assets.length !== 4) process.exit(1);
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
      if (!state.uploaded || !args.includes('--draft=false') || !args.includes('--prerelease=true') || !args.includes('--latest=false')) process.exit(1);
      state.draft = false;
    }
    state.actions.push(action);
    fs.writeFileSync(file, JSON.stringify(state));
  `, { mode: 0o755 })
  api = http.createServer(async (request, response) => {
    expect(request.headers.authorization).toBe('Bearer fixture-token')
    try {
      if (request.url?.endsWith('/desktop-preview')) {
        response.writeHead(404).end()
        return
      }
      response.setHeader('Content-Type', 'application/json')
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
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

it.skipIf(process.platform === 'win32')('uploads verified content while private and publishes the completed prerelease afterward', async () => {
  await publish()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toMatchObject({ draft: false, uploaded: true,
    actions: ['create', 'upload', 'edit'] })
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
  await expect(publish()).rejects.toThrow('already published')
  expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toEqual({ draft: false, uploaded: true })
})

it.skipIf(process.platform === 'win32')('rejects evaluation measurements from a different commit before creating a release', async () => {
  const evaluation = JSON.parse(await fs.readFile(evaluationPath, 'utf8'))
  await fs.writeFile(evaluationPath, JSON.stringify({ ...evaluation, sha: 'b'.repeat(40) }))

  await expect(publish()).rejects.toThrow('evaluation must match the release commit')
  await expect(fs.access(statePath)).rejects.toThrow()
})

it.skipIf(process.platform === 'win32')('publishes installers in the product draft and only then advances the preview feed', async () => {
  env['LEON_DESKTOP_ASSETS'] = path.join(root, 'desktop')
  await createDesktopReceipts(env['LEON_DESKTOP_ASSETS'], { version: VERSION, commit, runId: '42' })
  env['INCOMPLETE_UPLOAD'] = 'true'
  await expect(publish()).rejects.toThrow()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8'))).toMatchObject({
    draft: true, installers: true, actions: ['create', 'upload']
  })
  delete env['INCOMPLETE_UPLOAD']
  await publish()
  const actions = ['create', 'upload', 'upload', 'edit', 'feed']
  expect(JSON.parse(await fs.readFile(statePath, 'utf8')).actions).toEqual(actions)
  await publish()
  expect(JSON.parse(await fs.readFile(statePath, 'utf8')).actions).toEqual([...actions, 'feed'])
})

it.skipIf(process.platform === 'win32').each(['version', 'commit', 'platform', 'tampering', 'signature'])(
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
    } else if (failure === 'signature') {
      const receipt = path.join(folder, 'desktop-verification.json')
      await fs.writeFile(receipt, JSON.stringify({ ...JSON.parse(await fs.readFile(receipt, 'utf8')), signed: false }))
    }
    await expect(publish()).rejects.toThrow()
    await expect(fs.access(statePath)).rejects.toThrow()
  })
