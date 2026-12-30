import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { QUICK_EVAL_SAMPLE_SIZE } from '@/core/insights/evaluation-report.js'
import { isMiniReport, type MiniReport } from '@/core/insights/mini-evaluation'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { getLatestProfile } from '../development-profile'
import { allowance } from './subscription'
import { BASELINE, CASES, DIMENSIONS, miniSuite, prepareBuild } from './suite'
import { checkReference, compareReports, makeReport, type Samples } from './report'
import { runSample } from './sandbox'

const OUTPUT = 'tmp/mini-evals'
const MAX_WORKERS = 2
const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  options: {
    model: { type: 'string', default: process.env['LEON_MINI_MODEL'] ?? 'openai/gpt-6.2-sol' },
    reasoning: { type: 'string', default: 'medium' }, speed: { type: 'string', default: 'fast' },
    samples: { type: 'string', default: String(QUICK_EVAL_SAMPLE_SIZE) },
    scenario: { type: 'string' }, dimension: { type: 'string' },
    ref: { type: 'string', default: 'HEAD' }, baseline: { type: 'string' },
    reference: { type: 'string' }, resume: { type: 'string' },
    'reserve-percent': { type: 'string', default: '72' },
    preflight: { type: 'boolean' }, list: { type: 'boolean' }
  }
})

async function save(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.tmp'
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await fs.rename(temporary, file)
}

async function main(): Promise<void> {
  const suite = await miniSuite()
  if (values.list) {
    console.table(DIMENSIONS)
    console.log('Suite revision', suite.revision)
    return
  }

  const settings = {
    model: values.model.replace(/^openai\//, ''), reasoning: values.reasoning, speed: values.speed
  }
  const rounds = Number(values.samples)
  assert(/^[a-z0-9._-]+$/.test(settings.model) && ['fast', 'standard'].includes(settings.speed))
  assert(['low', 'medium', 'high', 'xhigh'].includes(settings.reasoning))
  assert([1, QUICK_EVAL_SAMPLE_SIZE].includes(rounds), 'Use one diagnostic or three standard attempts')
  assert(!(values.baseline && values.reference) && !(values.scenario && values.dimension))
  const selection = values.scenario ? [values.scenario] :
    values.dimension ? DIMENSIONS[values.dimension as keyof typeof DIMENSIONS] : CASES
  assert(selection && selection.every((name) => CASES.includes(name)), 'Unknown selection. Use --list.')
  assert(!values.resume || /^\d{13}$/.test(values.resume))
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'leon-mini-builds-'))

  try {
    const baseline = values.baseline === 'release' ? BASELINE : values.baseline
    const refs = baseline ? [baseline, values.ref] : [values.ref]
    const builds = await Promise.all(refs.map((ref, index) => prepareBuild(ref, path.join(root, String(index)), suite)))
    assert.equal(new Set(builds.map((item) => item.sha)).size, refs.length, 'Choose two distinct builds')
    const environment = [process.platform, process.arch, process.version].join('-')
    const recordedAt = values.resume ? Number(values.resume) : Date.now()
    const identity = { settings, environment, rounds, selection, revision: suite.revision, builds: builds.map((item) => item.sha) }
    console.log(JSON.stringify(identity, null, 2))
    const directory = path.join(OUTPUT, String(recordedAt))
    const full = selection === CASES && rounds === QUICK_EVAL_SAMPLE_SIZE
    let reference: MiniReport | undefined
    if (values.reference) {
      assert(full, 'Use a full run with a saved baseline')
      const report = JSON.parse(await fs.readFile(values.reference, 'utf8'))
      assert(isMiniReport(report), 'Invalid baseline file')
      checkReference(report, settings, environment, suite.revision)
      reference = report
    }
    const admit = allowance(Number(values['reserve-percent']))
    if (!values.preflight) {
      const catalog = JSON.parse(await fs.readFile(path.join(
        process.env['CODEX_HOME'] || path.join(os.homedir(), '.codex'), 'models_cache.json'
      ), 'utf8'))
      const model = catalog.models.find((entry: { slug: string }) => entry.slug === settings.model)
      assert(model?.supported_reasoning_levels.some((entry: { effort: string }) => entry.effort === settings.reasoning),
        'Requested model or reasoning effort unavailable in the local Codex catalog')
      assert(settings.speed !== 'fast' || model.service_tiers?.some((tier: { id: string }) => tier.id === 'priority'),
        'Fast service unavailable for this model')
      console.log('Weekly allowance remaining:', await admit(), '%')
      const plan = path.join(directory, 'plan.json')
      if (values.resume) {
        assert.deepEqual(JSON.parse(await fs.readFile(plan, 'utf8')), identity, 'Run configuration changed')
      } else {
        await save(plan, identity)
      }
      console.log('Checkpoint directory:', directory)
    }

    const results = builds.map((): Samples => ({}))
    const tasks = selection.entries()
    let stopped = false
    const workers = Array.from({ length: MAX_WORKERS }, async () => {
      try {
        for (const [index, name] of tasks) {
          const scenario = suite.scenarios[CASES.indexOf(name)]!
          for (let round = 0; round < (values.preflight ? 1 : rounds); round += 1) {
            // Alternate order so neither revision always inherits the first request.
            for (let attempt = 0; attempt < builds.length; attempt += 1) {
              if (stopped) {
                return
              }
              const position = (index + round + attempt) % builds.length
              const build = builds[position]!
              const file = path.join(directory, build.sha, `${name}-${round + 1}.json`)
              const saved = values.resume ? await fs.readFile(file, 'utf8').catch((error) => {
                if (error.code !== 'ENOENT') {
                  throw error
                }
                return null
              }) : null
              if (!saved && !values.preflight) {
                await admit()
              }
              const sample = saved ? JSON.parse(saved) :
                await runSample(build.directory, scenario, settings, values.preflight ? undefined : admit)
              console.log(build.sha.slice(0, 9), name, round + 1,
                sample ? [sample.passed ? 'PASS' : 'FAIL', sample.metrics.modelCalls, 'calls', sample.metrics.turnLatencyMs, 'ms'].join(' ')
                  : 'OFFLINE')
              if (sample) {
                if (!saved) {
                  await save(file, sample)
                }
                const batch = results[position]![name] ??= []
                batch.push(sample)
              }
            }
          }
        }
      } catch (error) {
        stopped = true
        throw error
      }
    })
    const completed = await Promise.allSettled(workers)
    for (const result of completed) {
      if (result.status === 'rejected') {
        throw result.reason
      }
    }
    if (!values.preflight && full) {
      const profile = getProfilePaths(process.env['LEON_PROFILE'] || getLatestProfile())
      for (const [index, build] of builds.entries()) {
        const { sha, committedAt, version } = build
        const report = makeReport({
          ...settings, sha, committedAt, version, recordedAt, environment, suiteRevision: suite.revision
        }, results[index]!, reference)
        const filename = path.join(directory, sha + '.json')
        await save(filename, report)
        await save(path.join(profile.logs, 'evaluations', report.id + '.json'), report)
        console.log('Local report:', filename)
        if (reference) {
          const comparison = compareReports(reference, report)
          await save(path.join(directory, 'comparison.json'), comparison)
          console.table(comparison.quality)
          console.log('Totals on matched successful attempts')
          console.table(comparison.efficiency)
        }
        reference = report
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Mini Evals failed')
  process.exitCode = 1
})
