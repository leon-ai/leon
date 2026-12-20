import { LLM_DIR_PATH } from '@/constants'
import { classifySetupFailure } from '@/core/onboarding/failure'
import { getLocalLLMModelIdentifier } from '@/core/llm-manager/llm-routing'
import { LlamaCPPCapacityError } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

import inspectLocalAICapability, { supportsManagedLlamaCPPPlatform } from './local-ai-capability'
import { localModelSizeBytes, selectLocalLLM } from './local-llm-selection'
import setupLlamaCPP from './setup-llama-cpp'
import setupLLMFit from './setup-llmfit'
import { downloadLocalLLM } from './setup-local-llm'

const CONFIRM_TIMEOUT_MS = 15 * 60_000
const INSTALL_OPERATIONS = {
  weights: 'installing the model weights',
  vision: 'installing the vision file',
  draft: 'installing the draft model'
}
const controller = new AbortController()
const { signal } = controller
const confirmation = Promise.withResolvers()
const steps = []
let operation = 'checking your hardware'

// The host sends only commands. No file paths, repositories or checksums come from the client.
process.on('disconnect', () => controller.abort())
process.on('message', (command) => {
  if (command === 'cancel') {
    controller.abort()
  } else if (command === 'download') {
    confirmation.resolve()
  }
})
signal.addEventListener('abort', confirmation.resolve, { once: true })

function report(progress, reason) {
  if (process.connected && !signal.aborted) {
    process.send({ progress, reason })
  }
}

function step(label) {
  signal.throwIfAborted()
  if (!steps.includes(label)) {
    steps.push(label)
    report({ stage: 'fitting', steps })
  }
}

async function install() {
  step('Checking memory and graphics hardware...')
  if (!supportsManagedLlamaCPPPlatform()) {
    report({
      stage: 'failed',
      message: 'I need Apple Silicon to set up a local model on macOS. Please choose another connection.'
    }, 'model_unavailable')
    return
  }
  const capability = await inspectLocalAICapability()
  if (!capability.canInstallLocalAI) {
    throw new LlamaCPPCapacityError('Unsupported hardware')
  }
  operation = 'setting up llama.cpp'
  step('Preparing llama.cpp...')
  if (!await setupLlamaCPP(capability, signal)) {
    throw new Error('No supported runtime')
  }
  operation = 'setting up llmfit'
  step('Preparing llmfit...')
  await setupLLMFit(signal)
  operation = 'assessing local models'
  step('Checking available model files...')
  const selected = await selectLocalLLM(step, capability, signal)
  signal.throwIfAborted()
  report({
    stage: 'recommended', name: selected.name, precision: selected.precision,
    sizeBytes: localModelSizeBytes(selected), vision: Boolean(selected.projector), draft: Boolean(selected.draft)
  })

  // Release native libraries if setup is abandoned at the confirmation screen.
  operation = 'waiting for download confirmation'
  const expiry = setTimeout(() => {
    confirmation.reject(new DOMException('Confirmation expired', 'TimeoutError'))
  }, CONFIRM_TIMEOUT_MS)
  try {
    await confirmation.promise
  } finally {
    clearTimeout(expiry)
  }
  signal.throwIfAborted()
  // A single transfer can emit thousands of chunks between two UI updates.
  operation = 'checking existing model files'
  let lastPercent = -1
  let lastFile
  const target = await downloadLocalLLM(selected, {
    signal,
    onProgress(file) {
      const percent = Math.floor(100 * file.downloadedBytes / file.sizeBytes)
      if (file.fileName !== lastFile || percent !== lastPercent) {
        operation = INSTALL_OPERATIONS[file.kind]
        lastFile = file.fileName
        lastPercent = percent
        report({ stage: 'downloading', ...file })
      }
    }
  })
  report({ stage: 'installed', model: getLocalLLMModelIdentifier(target, LLM_DIR_PATH) })
}

try {
  await install()
} catch (error) {
  const reason = error instanceof LlamaCPPCapacityError ? 'model_unavailable' : classifySetupFailure(error)
  const message = reason === 'model_unavailable'
    ? 'I couldn’t fit a supported model on this computer. Close other apps or choose another connection.'
    : reason === 'disk_space' ? 'I need more free disk space to install a local model.'
      : reason === 'timeout' ? `I timed out while ${operation}. Please retry.`
        : `I had trouble ${operation}. Please retry or choose another connection.`
  report({ stage: 'failed', message }, reason)
} finally {
  if (process.connected) {
    process.disconnect()
  }
}
