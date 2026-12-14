import path from 'node:path'
import { spawn } from 'node:child_process'

import { getLatestProfile } from './development-profile'
import { listAgentScenarios, selectAgentScenarios } from './agent-scenarios'

type AgentSuite = 'unit' | 'e2e' | 'scenario'
const SCENARIOS_PATH = 'test/agent/scenarios'

function extractTestNamePattern(args: string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (!arg) {
      continue
    }

    if (arg === '-t' || arg === '--testNamePattern' || arg === '--test-name-pattern') {
      return args[index + 1] || null
    }

    if (arg.startsWith('-t=')) {
      return arg.slice(3) || null
    }

    if (arg.startsWith('--testNamePattern=')) {
      return arg.slice('--testNamePattern='.length) || null
    }

    if (arg.startsWith('--test-name-pattern=')) {
      return arg.slice('--test-name-pattern='.length) || null
    }
  }

  return null
}

function resolveSuitePath(suite: AgentSuite): string {
  if (suite === 'scenario') {
    return SCENARIOS_PATH
  }
  return suite === 'e2e' ? 'test/agent/e2e' : 'test/agent/unit'
}

const suiteArg = process.argv[2]
if (suiteArg !== 'unit' && suiteArg !== 'e2e' && suiteArg !== 'scenario') {
  console.error('Expected suite argument "unit", "e2e" or "scenario" for run-agent-vitest.ts')
  process.exit(1)
}

const suite = suiteArg as AgentSuite
const forwardedArgs = process.argv.slice(3)
if (forwardedArgs[0] === '--') {
  forwardedArgs.shift()
}

let scenario: string | undefined
if (suite === 'scenario') {
  const names = listAgentScenarios()
  scenario = forwardedArgs[0]?.startsWith('-') ? undefined : forwardedArgs.shift()
  try {
    const selected = selectAgentScenarios(names, scenario)
    if (forwardedArgs[0] === '--list') {
      console.info(`Run all: pnpm test:agent:scenario\nSelect a category, mechanism or case: pnpm test:agent:scenario -- <selection>\nConcurrency defaults to 2; override with --maxConcurrency <number>.\n${selected.join('\n')}`)
      process.exit(0)
    }
  } catch (error) {
    console.error(String(error))
    process.exit(1)
  }
}

const scenarioProfile = suite === 'scenario'
  ? process.env['LEON_PROFILE']?.trim() || getLatestProfile()
  : undefined

const testNamePattern = extractTestNamePattern(forwardedArgs)
const vitestEntrypoint = path.join(
  process.cwd(),
  'node_modules',
  'vitest',
  'vitest.mjs'
)

const childProcess = spawn(
  process.execPath,
  [
    vitestEntrypoint,
    'run',
    '--config',
    'vitest.config.ts',
    resolveSuitePath(suite),
    ...(suite !== 'unit' ? ['--no-file-parallelism'] : []),
    ...forwardedArgs
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      LEON_NODE_ENV: process.env['LEON_NODE_ENV'] || 'testing',
      ...(scenarioProfile ? {
        LEON_PROFILE: scenarioProfile,
        LEON_AGENT_REAL_SCENARIO: scenario || '*'
      } : {}),
      ...(suite === 'e2e' && testNamePattern
        ? {
            LEON_AGENT_PROVIDER_FILTER: testNamePattern
          }
        : {})
    },
    windowsHide: true
  }
)

childProcess.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }

  process.exit(code ?? 1)
})
