import { supportsManagedGlimmer } from '@/core/llm-manager/llm-providers/llamacpp/llamacpp-context'

import inspectLocalAICapability from './local-ai-capability'
import setupLlamaCPP from './setup-llama-cpp'
import setupLLMFit from './setup-llmfit'
import { getLocalQwen4Targets, upgradeLocalQwen4 } from './setup-local-llm'

try {
  if (!getLocalQwen4Targets().length) {
    throw new Error('This profile has no Qwen4 local model to replace.')
  }

  const hardware = await inspectLocalAICapability()
  if (!hardware.canInstallLocalAI || !await setupLlamaCPP(hardware) || !supportsManagedGlimmer()) {
    throw new Error('I need a supported llama.cpp runtime to install Muse Glimmer on this computer.')
  }

  await setupLLMFit()
  await upgradeLocalQwen4(hardware)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
