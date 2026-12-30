import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import YAML from 'yaml'
import { execa } from 'execa'

import { resolveToolBinaryPath } from '@@/bridges/runtime/nodejs/tool-binary'
import { getPlatformName } from '@sdk/utils/platform'
import { LEON_HOME_PATH } from '@/leon-roots'
import { readInferenceUsage, type InferenceUsageRecord } from '@/core/llm-manager/llm-usage/usage-ledger'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { AGENT_SCENARIO_HOME_PREFIX, withAgentScenarioHome } from '../../test/agent/scenario-home'
import { summarizeEvaluationUsage } from '../ci/evaluation-usage'
import { QMD_MODELS, QMD_MODELS_DIR_PATH } from '../setup/setup-qmd-llm.js'
import type { EvaluationMetrics, MiniObservation } from '@/core/insights/insights-contract'
import { subscriptionRelay } from './subscription'

const HOME = '/tmp/' + AGENT_SCENARIO_HOME_PREFIX + 'mini'
const OWNER_HOME = '/tmp/owner'
// Fixed comparison rates from AgentLoop-Bench's ShellBench development panel.
// Subscription usage is independent of these API-equivalent estimates.
const RATES = new Map([
  ['gpt-6.2-sol', { uncached: 4, cached: 0.2, output: 20 }]
])
const TIMEOUT = 240_000
const PROGRESS = '__AGENT_PROGRESS__'
const RESULT = '__AGENT_RESULT__'
const TOOL_ENV = 'tools/browser_use/browser-use/src/nodejs/.venv'
const DEPENDENCIES = [
  'node_modules', 'bridges/nodejs/node_modules', 'aurora/dist',
  'tools/document/document/src/nodejs/node_modules', 'tools/document/echarts/src/nodejs/node_modules',
  'tools/file_system/file/src/nodejs/node_modules', 'tools/operating_system_control/shell/src/nodejs/node_modules'
]

export interface Settings {
  model: string
  reasoning: string
  speed: string
}

interface Sample extends MiniObservation {
  metrics: EvaluationMetrics
  tiers: string[]
  served: string[]
  requests: number
}

async function isolatedCommand(directory: string, home: string, scenario: string, target: string): Promise<string[]> {
  await fs.writeFile(path.join(home, 'hosts'), '127.0.0.1 localhost fixture\n')
  const args = [
    '--ro-bind', path.join(home, 'hosts'), '/etc/hosts',
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--hostname', 'fixture',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--ro-bind', '/etc/fonts', '/etc/fonts',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', OWNER_HOME,
    '--ro-bind', process.execPath, '/runtime/node', '--ro-bind', directory, '/leon',
    '--bind', path.join(home, 'data'), HOME, '--ro-bind', path.join(home, 'socket'), '/relay',
    '--ro-bind', path.join(home, 'checks'), '/leon/test', '--chdir', '/leon'
  ]
  for (const dependency of DEPENDENCIES) {
    await fs.mkdir(path.join(directory, dependency), { recursive: true })
    args.push('--ro-bind', path.resolve(dependency), '/leon/' + dependency)
  }
  for (const [group, tool] of [['file_system', 'ripgrep'], ['structured_knowledge', 'duckdb']] as const) {
    const declaration = JSON.parse(await fs.readFile(path.join(directory, 'tools', group, tool, 'tool.json'), 'utf8'))
    const file = resolveToolBinaryPath('toolkits', group, declaration.binaries[getPlatformName()])
    args.push('--ro-bind', path.join(LEON_HOME_PATH, file), path.join(HOME, file))
  }
  // Hybrid search must work offline. Share only setup's model weights, never
  // the adjacent QMD indexes, which can contain private memory and documents.
  for (const { filename } of QMD_MODELS) {
    const model = path.join(QMD_MODELS_DIR_PATH, filename)
    assert((await fs.lstat(model)).isFile(), 'Install the QMD model files before running Mini Evals')
    args.push('--ro-bind', model, path.join(OWNER_HOME, path.relative(os.homedir(), model)))
  }
  const env: Record<string, string> = {
    PATH: '/runtime:/usr/bin', HOME: OWNER_HOME, USER: 'fixture', LOGNAME: 'fixture',
    LANG: 'C.UTF-8', TZ: 'UTC', LEON_NODE_ENV: 'testing', LEON_AGENT_SCENARIO_HOME: HOME,
    LEON_AGENT_E2E_SOURCE_CONFIG_PATH: HOME + '/config.yml', LEON_AGENT_E2E_SOURCE_JQ_PATH: '/usr/bin/jq',
    LEON_AGENT_SCENARIO_TARGET: target
  }
  if (scenario.endsWith('/local-form')) {
    const python = await fs.realpath(path.join(TOOL_ENV, 'bin', 'python'))
    const browsers = process.env['PLAYWRIGHT_BROWSERS_PATH'] || path.join(os.homedir(), '.cache', 'ms-playwright')
    const venv = '/leon/' + TOOL_ENV
    await fs.mkdir(path.join(directory, TOOL_ENV), { recursive: true })
    args.push('--tmpfs', venv)
    const entry = await fs.readFile(path.join(TOOL_ENV, 'bin', 'browser-use'), 'utf8')
    await fs.writeFile(path.join(home, 'browser-use'), '#!' + venv + '/bin/python\n' + entry.slice(entry.indexOf('\n') + 1), { mode: 0o755 })
    await fs.writeFile(path.join(home, 'pyvenv.cfg'), 'home = /python/bin\ninclude-system-site-packages = false\n')
    args.push('--ro-bind', path.dirname(path.dirname(python)), '/python',
      '--ro-bind', browsers, '/browsers', '--ro-bind', path.resolve(TOOL_ENV, 'lib'), venv + '/lib',
      '--ro-bind', path.join(home, 'pyvenv.cfg'), venv + '/pyvenv.cfg',
      '--ro-bind', path.join(home, 'browser-use'), venv + '/bin/browser-use',
      '--symlink', '/python/bin/' + path.basename(python), venv + '/bin/python')
    env['PLAYWRIGHT_BROWSERS_PATH'] = '/browsers'
  }
  for (const [key, value] of Object.entries(env)) {
    args.push('--setenv', key, value)
  }
  return [...args, '/runtime/node', '--import', '@oxc-node/core/register',
    'test/agent/e2e/run-agent-provider-scenario.ts', 'openai', scenario, '--real-scenario', '--mini-eval', '--runtime', 'tool']
}

/**
 * Keep profile data, local services and files inside one disposable Linux namespace.
 * Without an admission callback the relay rejects every request before authentication.
 */
export async function runSample(directory: string, scenario: string, settings: Settings, admit?: () => Promise<number>): Promise<Sample | null> {
  return withAgentScenarioHome(async (home) => {
    const data = path.join(home, 'data')
    const target = 'openai/' + settings.model
    const config = YAML.parseDocument(await fs.readFile(path.join(directory, 'config.sample.yml'), 'utf8'))
    config.setIn(['runtime', 'pulse_enabled'], false)
    config.setIn(['telemetry_enabled'], false)
    config.setIn(['llm', 'providers', 'openai', 'account'], 'openai.mini')
    config.setIn(['llm', 'model_settings', target], { reasoning: settings.reasoning, speed: settings.speed })
    await fs.mkdir(data)
    await fs.writeFile(path.join(data, 'config.yml'), String(config), { mode: 0o600 })
    // Only the runtime tree is shared. Remove the disposable test overlay after
    // scenario imports and input preparation, before the first model response.
    const checks = path.join(home, 'checks')
    await fs.cp(path.join(directory, 'test'), checks, { recursive: true })
    const args = await isolatedCommand(directory, home, scenario, target)
    let hidden: Promise<void> | undefined
    const relay = await subscriptionRelay(path.join(home, 'socket'), settings.model, settings.speed, admit, () => {
      hidden ??= fs.rm(checks, { recursive: true })
      return hidden
    })
    let child
    let transport
    try {
      child = await execa('bwrap', args, {
        all: true, reject: false, timeout: TIMEOUT, extendEnv: false, env: { PATH: '/usr/bin:/bin' }
      })
    } finally {
      transport = relay.close()
    }

    const lines = child.all?.split('\n') ?? []
    const result = lines.findLast((line) => line.startsWith(RESULT))
    const outcome = result ? JSON.parse(result.slice(RESULT.length)) : undefined
    if (!transport.requests || !outcome || (admit && outcome.skipped)) {
      throw new Error(outcome?.reason ?? lines.slice(-10).join('\n'))
    }
    if (!admit) {
      return null
    }
    const profiles = path.join(data, 'profiles')
    const names = await fs.readdir(profiles)
    assert.equal(names.length, 1)
    const rows: InferenceUsageRecord[] = []
    for await (const row of readInferenceUsage({}, getProfilePaths(names[0]!, profiles))) {
      rows.push(row)
    }
    const turns = lines.filter((line) => line.startsWith(PROGRESS))
      .map((line) => JSON.parse(line.slice(PROGRESS.length)))
      .filter((event) => event.stage === 'turn_result').map((event) => event.data)
    const duration = turns.reduce((sum, turn) => sum + turn.durationMs, 0)
    assert(Number.isFinite(duration) && duration > 0, 'Missing turn latency')
    const metrics = summarizeEvaluationUsage('openai', settings.model, rows, duration)
    const rates = RATES.get(settings.model)
    const costUSD = rates && metrics.failedCalls === 0
      ? (metrics.uncachedInputTokens * rates.uncached + metrics.cachedInputTokens * rates.cached +
        metrics.outputTokens * rates.output) / 1_000_000
      : null
    const firstTool = turns.find((turn) => turn.firstToolInputMs !== undefined)
    const passed = child.exitCode === 0 && !!outcome.evidence
    if (!passed) {
      console.error(String(outcome.reason).slice(0, 350))
    }
    return {
      passed, metrics, ...transport, wallMs: Math.round(child.durationMs),
      toolCalls: turns.reduce((sum, turn) => sum + turn.toolCalls, 0),
      firstToolMs: firstTool?.firstToolInputMs ?? null,
      costUSD
    }
  })
}
