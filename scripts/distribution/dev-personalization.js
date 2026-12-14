import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import dotenv from 'dotenv'
import YAML from 'yaml'

import { getActiveProfileModel, getLatestProfile } from '../development-profile.ts'
import { LEON_HOME_PATH, LEON_PROFILES_PATH } from '../../server/src/leon-roots.ts'
import { getProfilePaths } from '../../server/src/core/profile-runtime/profile-paths.ts'
import { getInstalledLLMMetadata, resolveConfiguredLLMTarget } from '../../server/src/core/llm-manager/llm-routing.ts'
import { LLMProviders } from '../../server/src/core/llm-manager/types.ts'

/**
 * Seed only the selected model. The server must load its config after the isolated
 * profile exists, so no owner history, preferences or services are opened for writing.
 */
export async function previewPersonalization({ home, buildHome, sourceProfile, ports, launch }) {
  const profile = getProfilePaths()
  if (path.resolve(home) !== LEON_HOME_PATH || path.resolve(profile.root, '../..') !== LEON_HOME_PATH ||
      path.resolve(buildHome) === LEON_HOME_PATH) {
    throw new Error('Personalization requires an isolated Leon home.')
  }
  const profiles = path.join(buildHome, path.basename(LEON_PROFILES_PATH))
  const source = getProfilePaths(sourceProfile || getLatestProfile(profiles), profiles)
  const config = await readFile(source.config, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') {
      throw new Error('Configure a model in the selected Leon profile before trying personalization.', { cause: error })
    }
    throw error
  })
  const { llm = {} } = YAML.parse(config)
  const selection = await getActiveProfileModel(source, llm)
  const llmDirPath = path.join(buildHome, 'models', 'llm')
  const target = resolveConfiguredLLMTarget(selection, {
    llmDirPath, ...getInstalledLLMMetadata(path.join(llmDirPath, 'manifest.json'))
  })
  if (!target.isResolved || !target.provider) {
    throw new Error(target.resolutionError || 'Connect a model in your Leon profile before trying personalization.')
  }

  const [port, modelPort] = ports
  const provider = llm.providers?.[target.provider] ?? {}
  if (target.provider === LLMProviders.LlamaCPP) {
    // Keep the owner's warm server separate while reusing the installed engine and weights.
    const bin = path.join(home, 'bin')
    await mkdir(bin, { recursive: true })
    await symlink(path.join(buildHome, 'bin', 'llama.cpp'), path.join(bin, 'llama.cpp'), 'junction')
    provider.base_url = 'http://127.0.0.1:' + modelPort + '/v1'
  }

  const model = target.isLocal ? target.provider + '/' + target.model : selection
  await mkdir(profile.root, { recursive: true })
  await writeFile(profile.config, YAML.stringify({
    server: { host: 'http://localhost', local_only: true, port },
    runtime: { pulse_enabled: false, private_diary_enabled: false },
    telemetry_enabled: false,
    llm: {
      default: model, providers: { [target.provider]: provider },
      model_settings: llm.model_settings?.[selection] ? { [model]: llm.model_settings[selection] } : {}
    }
  }), { mode: 0o600 })

  const { CONFIG_MANAGER } = await import('../../server/src/config.ts')
  const { CONNECTION_KEY_ENV_NAME } = await import('../../server/src/core/connections/connection-store.ts')
  const account = provider.account
  const key = account ? CONNECTION_KEY_ENV_NAME : CONFIG_MANAGER.getProviderAPIKeyEnv(target.provider)
  const secrets = dotenv.parse(await readFile(source.dotEnv, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return ''
  }))
  if (key && Object.hasOwn(secrets, key) && secrets[key]) {
    await writeFile(profile.dotEnv, key + '=' + JSON.stringify(secrets[key]) + '\n', { mode: 0o600 })
  }
  if (account) {
    const { MODEL_ACCOUNT_STORE } = await import('../../server/src/core/llm-manager/llm-accounts/index.ts')
    const file = MODEL_ACCOUNT_STORE.getConnectionPath(account)
    const relative = path.relative(profile.connections, file)
    await mkdir(path.dirname(file), { recursive: true })
    await copyFile(path.join(source.connections, relative), file)
  }
  CONFIG_MANAGER.reload()
  const { default: ensureLeonHomeStructure } = await import('../setup/setup-home.js')
  await ensureLeonHomeStructure()
  const { default: trainSkillRouter } = await import('../train/train-skill-router-duty.js')
  await trainSkillRouter()
  const { saveSetup } = await import('../../server/src/core/onboarding/state.ts')
  await saveSetup({ sessionId: randomUUID(), memories: {}, connected: { provider: target.provider, name: target.label } })

  const { HTTP_SERVER, LLM_PROVIDER, TOOL_WORKER_MANAGER } = await import('../../server/src/core/index.ts')
  const { TOOL_EXECUTION_MANAGER } = await import('../../server/src/core/tool-manager/tool-execution-manager.ts')
  const { PROVIDER_REQUESTS } = await import('../../server/src/core/llm-manager/provider-requests.ts')
  try {
    console.info('Starting personalization with', target.label)
    await HTTP_SERVER.init()
    await launch(HTTP_SERVER.host + ':' + HTTP_SERVER.port)
  } finally {
    HTTP_SERVER.httpServer.close()
    HTTP_SERVER.httpServer.closeAllConnections()
    LLM_PROVIDER.dispose()
    PROVIDER_REQUESTS.close()
    await Promise.all([TOOL_WORKER_MANAGER.dispose(), TOOL_EXECUTION_MANAGER.dispose()])
  }
}
