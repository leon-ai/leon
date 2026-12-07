import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import { io, type Socket } from 'socket.io-client'
import { parse } from 'yaml'

import { LEON_PROFILE_NAME, PROFILE_CONFIG_PATH } from '@/leon-roots'
import { readStoredProfileToken } from '@/core/profile-runtime/profile-auth'
import { CONFIG_MANAGER } from '@/config'
import { PROFILE_TOKEN_SEPARATOR } from '@/core/profile-runtime/profile-paths'
import {
  LEON_CLIENT_INTERFACE_EVENTS as EVENTS,
  LEON_CLIENT_INTERFACE_PROTOCOL_VERSION,
  type LeonClientInterfaceAnswerPayload
} from '@/core/leon-interface/types'
import {
  getLLMModelCatalogEntries,
  getLLMModelCatalogProviders
} from '@/core/llm-manager/llm-model-catalog'
import { LLMProviders } from '@/core/llm-manager/types'
import { RoutingMode, type AgentResponseTrace } from '@/types'

import { updateDotEnvVariable } from '../setup/setup-dotenv'

const CONNECTION_TIMEOUT = 120_000
const INFERENCE_TIMEOUT = 10 * 60 * 1_000
// A fresh challenge verifies actual command output rather than a memorized answer.
const SHELL_TEXT = randomUUID()
const OCR_TEXT = 'LEON AI 42'
const OCR_PATH = fileURLToPath(new URL('./fixtures/ocr.png', import.meta.url))
const OCR_WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' })
const SCENARIOS = [
  {
    name: 'shell',
    input: `Run this quick command using the shell tool and reply only with its output: python -c "import hashlib; print(hashlib.sha256(b'${SHELL_TEXT}').hexdigest())"`,
    functionName: 'operating_system_control.shell.executeCommand',
    expectedOutput: createHash('sha256').update(SHELL_TEXT).digest('hex')
  },
  {
    name: 'ocr',
    input: `Read the text in this image using OCR: ${OCR_PATH}`,
    functionName: 'file_system.file.readImage',
    expectedOutput: OCR_TEXT
  }
] as const

interface Scenario {
  name: 'shell' | 'ocr'
  input: string
  functionName: string
  expectedOutput: string
}

/**
 * OCR may return each detected word as a separate line.
 */
function normalizeOcrText(text: string): string {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).join(' ')
}

/**
 * An answer may format OCR lines with punctuation while preserving each word.
 */
function answerIncludesOcrText(answer: string, expected: string): boolean {
  const words = Array.from(OCR_WORD_SEGMENTER.segment(answer))
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment)
  const expectedWords = expected.split(' ')

  return words.some((_, start) => {
    return expectedWords.every((word, offset) => word === words[start + offset])
  })
}

/**
 * Check actual tool evidence so an apology or invented answer cannot pass CI.
 */
export function verifyInference(scenario: Scenario, payload: LeonClientInterfaceAnswerPayload): void {
  assert(typeof payload === 'object' && payload !== null, 'Missing agent answer')
  assert(typeof payload['answer'] === 'string' && payload['answer'].trim(), 'Empty answer')
  const trace = payload['agentResponseTrace'] as AgentResponseTrace | undefined
  const calls = trace?.toolCalls || []
  assert(!calls.some((call) => call.status === 'running'), 'An agent tool call did not finish')
  // Failed attempts are valid when the agent recovers with the required evidence.
  const call = calls.find((item) => (
    item.name === scenario.functionName && item.status === 'success'
  ))
  assert(call, `Missing successful tool call: ${scenario.functionName}`)
  // The bridge wraps the SDK method's return value in result.
  const envelope = call.output as {
    result?: {
      success?: boolean
      data?: Record<string, unknown>
      commandSucceeded?: boolean
      returncode?: number
      stdout?: string
    }
  } | undefined
  const output = envelope?.result
  assert.equal(output?.success, true, 'Tool reported failure')
  if (scenario.name === 'ocr') {
    assert.equal(normalizeOcrText(String(output?.data?.['text'])), scenario.expectedOutput, 'Incorrect OCR extraction')
    assert(
      answerIncludesOcrText(payload['answer'], scenario.expectedOutput),
      'Answer did not include the extracted text'
    )
  } else {
    assert.equal(output?.commandSucceeded, true, 'Shell command did not succeed')
    assert.equal(output?.returncode, 0, 'Shell command exited unsuccessfully')
    assert.equal(output?.stdout?.trim(), scenario.expectedOutput, 'Incorrect shell output')
    assert(payload['answer'].includes(scenario.expectedOutput), 'Answer did not include the command output')
  }
}

function runInference(socket: Socket, scenario: Scenario): Promise<void> {
  return new Promise((resolve, reject) => {
    let hasFinalAnswer = false
    const finish = (error?: Error): void => {
      clearTimeout(timeout)
      socket.off(EVENTS.isTyping, onTyping)
      socket.off(EVENTS.answer, onAnswer)
      socket.off(EVENTS.error, onError)
      socket.off('disconnect', onDisconnect)
      if (error) reject(error)
      else resolve()
    }
    // Wait for the answer queue to drain before sending the next owner turn.
    const onTyping = (typing: boolean): void => {
      if (!typing && hasFinalAnswer) finish()
    }
    const onError = (error: { message: string }): void => finish(new Error(error.message))
    const onDisconnect = (): void => finish(new Error('Leon disconnected during inference'))
    const onAnswer = (payload: LeonClientInterfaceAnswerPayload): void => {
      // Progress messages and widgets are not the final agent answer.
      if (typeof payload !== 'object' || !payload['agentResponseTrace']) return
      console.log(`[fresh-install:${scenario.name}] ${JSON.stringify(payload)}`)
      try {
        verifyInference(scenario, payload)
        hasFinalAnswer = true
      } catch (error) {
        finish(error as Error)
      }
    }
    const timeout = setTimeout(() => finish(new Error(`${scenario.name} inference timed out`)), INFERENCE_TIMEOUT)
    socket.on(EVENTS.isTyping, onTyping)
    socket.on(EVENTS.answer, onAnswer)
    socket.on(EVENTS.error, onError)
    socket.on('disconnect', onDisconnect)
    socket.emit(EVENTS.utterance, {
      value: scenario.input,
      commandContext: { forcedRoutingMode: RoutingMode.Agent }
    })
  })
}

/**
 * Give an unattended, isolated installation the same provider/model choice as
 * interactive setup, without embedding credentials or model IDs in workflows.
 */
async function configureFreshInstall(): Promise<void> {
  assert(process.env['LEON_HOME'], 'An isolated LEON_HOME is required')
  assert(fs.existsSync(PROFILE_CONFIG_PATH), 'Installation must finish before configuring inference checks')

  const config = CONFIG_MANAGER.getConfig().llm

  assert(!config.default && !config.agent && !config.workflow, 'Inference checks require an unconfigured fresh profile')

  const apiKey = process.env['LEON_FRESH_INSTALL_API_KEY']?.trim()
  const apiKeyEnv = CONFIG_MANAGER.getProviderAPIKeyEnv(LLMProviders.DeepSeek)
  const model = getLLMModelCatalogEntries(LLMProviders.DeepSeek)[0]

  assert(apiKey, 'LEON_FRESH_INSTALL_API_KEY is required')
  assert(apiKeyEnv && model, 'DeepSeek setup metadata is missing')

  await updateDotEnvVariable(apiKeyEnv, apiKey)
  await CONFIG_MANAGER.setValue(['llm', 'default'], `${LLMProviders.DeepSeek}/${model.model}`)
}

async function main(): Promise<void> {
  const config = parse(fs.readFileSync(PROFILE_CONFIG_PATH, 'utf8'))
  const target = config.llm.agent || config.llm.default
  assert(target?.startsWith(`${LLMProviders.DeepSeek}/`), 'Installer did not configure DeepSeek')
  const secret = readStoredProfileToken(LEON_PROFILE_NAME)
  assert(secret, 'Installer did not create a profile token')
  const url = new URL(config.server.host)
  url.port = String(config.server.port)
  const socket = io(url.toString(), { autoConnect: false, reconnection: false })
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('Leon client readiness timed out')), CONNECTION_TIMEOUT)
      const finish = (error?: Error): void => {
        clearTimeout(timeout)
        socket.off(EVENTS.ready, onReady)
        socket.off(EVENTS.error, onError)
        socket.off('connect_error', onError)
        socket.off('disconnect', onDisconnect)
        if (error) reject(error)
        else resolve()
      }
      const onReady = (): void => finish()
      const onError = (error: { message: string }): void => finish(new Error(error.message))
      const onDisconnect = (): void => finish(new Error('Leon disconnected before readiness'))
      socket.once('connect', () => socket.emit(EVENTS.init, {
        protocolVersion: LEON_CLIENT_INTERFACE_PROTOCOL_VERSION,
        client: { id: 'fresh-install', name: 'Fresh installation CI' },
        token: `${LEON_PROFILE_NAME}${PROFILE_TOKEN_SEPARATOR}${secret}`,
        capabilities: { supportsWidgets: false, supportsTokenStreaming: false, supportsVoice: false }
      }))
      socket.on(EVENTS.ready, onReady)
      socket.on(EVENTS.error, onError)
      socket.on('connect_error', onError)
      socket.on('disconnect', onDisconnect)
      socket.connect()
    })
    for (const scenario of SCENARIOS) await runInference(socket, scenario)
    console.log('Shell and OCR inference checks passed.')
  } finally {
    socket.disconnect()
  }
}

// Dependencies exist by the time the installer presents its provider prompt.
// Read its catalog instead of relying on a fixed menu position.
if (process.argv[2] === 'provider-selection') {
  const index = getLLMModelCatalogProviders().indexOf(LLMProviders.DeepSeek)
  assert(index >= 0, 'DeepSeek is missing from the setup catalog')
  process.stdout.write('\x1b[B'.repeat(index) + '\r')
} else if (process.argv[2] === 'configure' || process.argv[2] === 'run') {
  const operation = process.argv[2] === 'configure' ? configureFreshInstall : main

  operation().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
}
