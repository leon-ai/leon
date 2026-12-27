import fs from 'node:fs'
import path from 'node:path'

import YAML from 'yaml'
import dotenv from 'dotenv'

import { DEFAULT_LLAMACPP_BASE_URL, llamaCPPSettingsSchema, type LlamaCPPSettings } from '@/schemas/llamacpp-settings'
import { DEFAULT_VIBE_VIEW_PATH } from '@/core/ambient/vibe-catalog'
import { getRequiredLLMProviderAccountConfig } from '@/core/llm-manager/llm-provider-account-configs'
import { LLMProviders } from '@/core/llm-manager/types'
import { LEON_PROFILE_NAME } from '@/leon-roots'
import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { getProfilePaths } from '@/core/profile-runtime/profile-paths'
import { AGENT_MAX_ITERATIONS } from '@/core/llm-manager/llm-duties/react-llm-duty/agent-constants'
import type {
  LLMProviderConfigSchema,
  LeonConfigSchema,
  SecretReferenceSchema
} from '@/schemas/config-schema'

export type LeonConfig = LeonConfigSchema
export type SecretReference = SecretReferenceSchema
type LLMProviderConfig = LLMProviderConfigSchema
type OptionalStringConfigValue = LeonConfig['llm']['default']

// Setup creates blank placeholders that still accept externally supplied keys.
// An explicit reset must also suppress that fallback across restarts.
export const PROVIDER_KEY_RESET_COMMENT = '# Reset by Leon. Ignore the process environment.'

const DEFAULT_CONFIG: LeonConfig = {
  language: 'en-US',
  server: {
    host: 'http://localhost',
    port: 5_366,
    local_only: true
  },
  client_interface: {
    allowed_origins: [],
    auth: {
      enabled: false,
      token: {
        env: 'LEON_PROFILE_TOKEN'
      }
    }
  },
  http_plugins: {
    enabled: false,
    allow_root_routes: false,
    auth: {
      enabled: false,
      token: {
        env: 'LEON_PROFILE_TOKEN'
      }
    },
    plugins: {}
  },
  routing: {
    mode: 'agent'
  },
  mood: {
    mode: 'auto'
  },
  runtime: {
    agent_max_iterations: AGENT_MAX_ITERATIONS,
    pulse_enabled: true,
    private_diary_enabled: true,
    progressive_toolkit_loading: true
  },
  context: {
    disabled_files: []
  },
  availability: {
    skills: {
      allowed: [],
      disabled: []
    },
    tools: {
      allowed: [],
      disabled: []
    }
  },
  voice: {
    wake_word_enabled: false,
    asr: {
      enabled: false,
      provider: 'local'
    },
    tts: {
      enabled: false,
      provider: 'local'
    }
  },
  time_zone: null,
  vibes_view: DEFAULT_VIBE_VIEW_PATH,
  after_speech_enabled: false,
  telemetry_enabled: true,
  python_tcp_server: {
    host: '127.0.0.1',
    port: 5_367
  },
  llm: {
    default: null,
    workflow: null,
    agent: null,
    model_settings: {},
    providers: {
      llamacpp: {
        base_url: DEFAULT_LLAMACPP_BASE_URL,
        api_key: {
          env: 'LEON_LLAMACPP_API_KEY'
        }
      },
      sglang: {
        base_url: 'http://127.0.0.1:30000/v1',
        api_key: {
          env: 'LEON_SGLANG_API_KEY'
        }
      },
      openrouter: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.OpenRouter
          ).apiKeyEnv
        }
      },
      deepseek: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.DeepSeek
          ).apiKeyEnv
        }
      },
      zai: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.ZAI
          ).apiKeyEnv
        }
      },
      minimax: {
        base_url: getRequiredLLMProviderAccountConfig(
          LLMProviders.MiniMax
        ).baseURL,
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.MiniMax
          ).apiKeyEnv
        }
      },
      openai: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.OpenAI
          ).apiKeyEnv
        }
      },
      anthropic: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.Anthropic
          ).apiKeyEnv
        }
      },
      mistral: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.Mistral
          ).apiKeyEnv
        }
      },
      moonshotai: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.MoonshotAI
          ).apiKeyEnv
        }
      },
      huggingface: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.HuggingFace
          ).apiKeyEnv
        }
      },
      cerebras: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.Cerebras
          ).apiKeyEnv
        }
      },
      groq: {
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.Groq
          ).apiKeyEnv
        }
      },
      celeris: {
        base_url: getRequiredLLMProviderAccountConfig(
          LLMProviders.Celeris
        ).baseURL,
        api_key: {
          env: getRequiredLLMProviderAccountConfig(
            LLMProviders.Celeris
          ).apiKeyEnv
        }
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  )
}

function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function mergeDefaults<T>(defaults: T, value: unknown): T {
  if (!isPlainObject(defaults)) {
    return (value === undefined ? defaults : value) as T
  }

  const merged: Record<string, unknown> = { ...defaults }
  const source = isPlainObject(value) ? value : {}

  for (const [key, sourceValue] of Object.entries(source)) {
    const defaultValue = (defaults as Record<string, unknown>)[key]

    merged[key] = isPlainObject(defaultValue)
      ? mergeDefaults(defaultValue, sourceValue)
      : sourceValue
  }

  return merged as T
}

function normalizeStringList(values: Set<string>): string[] {
  return [...values]
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .sort((firstValue, secondValue) => firstValue.localeCompare(secondValue))
}

function toEnvString(value: OptionalStringConfigValue): string {
  return value ?? ''
}

class ConfigManager {
  private static instance: ConfigManager

  private readonly resetProviderKeys = new Set<string>()
  private readonly configs = new Map<string, LeonConfig>()
  private readonly profileEnvValues = new Map<string, Record<string, string>>()

  private constructor() {
    const config = this.load(LEON_PROFILE_NAME)

    this.configs.set(LEON_PROFILE_NAME, config)
    this.syncProcessEnv(config)
  }

  public static getInstance(): ConfigManager {
    if (!ConfigManager.instance) {
      ConfigManager.instance = new ConfigManager()
    }

    return ConfigManager.instance
  }

  public getConfig(profileName = getActiveProfileName()): LeonConfig {
    const cachedConfig = this.configs.get(profileName)

    if (cachedConfig) {
      return cachedConfig
    }

    const config = this.load(profileName)

    this.configs.set(profileName, config)

    return config
  }

  public reload(profileName = getActiveProfileName()): LeonConfig {
    this.profileEnvValues.delete(profileName)
    const config = this.load(profileName)

    this.configs.set(profileName, config)

    // Legacy child processes still read the startup profile from process.env.
    if (profileName === LEON_PROFILE_NAME) {
      this.syncProcessEnv(config)
    }

    return config
  }

  public resolveSecretReference(
    reference: SecretReference,
    profileName = getActiveProfileName()
  ): string {
    const profileValue = this.getProfileEnvValues(profileName)[reference.env]

    if (profileValue) {
      return profileValue
    }

    // Only the startup profile may inherit process-level secrets. Otherwise a
    // missing tenant secret could accidentally fall back to another profile.
    return profileName === LEON_PROFILE_NAME
      ? process.env[reference.env] || ''
      : ''
  }

  public getProviderConfig(provider: string): LLMProviderConfig | null {
    const providers = this.getConfig().llm.providers as Record<
      string,
      LLMProviderConfig
    >

    return providers[provider] || null
  }

  public getProviderAPIKeyEnv(provider: string): string | null {
    return this.getProviderConfig(provider)?.api_key.env || null
  }

  public getProviderAPIKey(provider: string): string {
    const reference = this.getProviderConfig(provider)?.api_key
    if (!reference) {
      return ''
    }

    const profile = getActiveProfileName()
    const profileValue = this.getProfileEnvValues(profile)[reference.env]
    const reset = profile === LEON_PROFILE_NAME && this.resetProviderKeys.has(reference.env)

    if (reference.profile_only || reset) {
      return profileValue || ''
    }

    return this.resolveSecretReference(reference, profile)
  }

  public getProviderBaseURL(provider: string): string {
    return this.getProviderConfig(provider)?.base_url || ''
  }

  /**
   * Resolves a dedicated generation endpoint without replacing the chat server.
   */
  public getProviderGenerationBaseURL(provider: string): string {
    return this.getProviderConfig(provider)?.generation_base_url || ''
  }

  /**
   * Removes a migrated setting while preserving the profile's YAML comments.
   */
  public async deleteValue(keyPath: string[]): Promise<void> {
    const profileName = getActiveProfileName()
    const document = this.readDocument(profileName)

    document.deleteIn(keyPath)
    await this.writeDocument(document, profileName)
    this.reload(profileName)
  }

  public async setValue(keyPath: string[], value: unknown): Promise<void> {
    const profileName = getActiveProfileName()
    const document = this.readDocument(profileName)

    document.setIn(keyPath, value)
    await this.writeDocument(document, profileName)
    this.reload(profileName)
  }

  /**
   * Save the local launch options together, leaving credentials and YAML comments intact.
   */
  public async setLlamaCPPSettings(settings: LlamaCPPSettings): Promise<void> {
    const profileName = getActiveProfileName()
    const document = this.readDocument(profileName)
    const provider = ['llm', 'providers', LLMProviders.LlamaCPP]

    for (const key of Object.keys(llamaCPPSettingsSchema.properties) as (keyof LlamaCPPSettings)[]) {
      const value = settings[key]
      if (value === undefined) {
        document.deleteIn([...provider, key])
      } else {
        document.setIn([...provider, key], value)
      }
    }

    await this.writeDocument(document, profileName)
    this.reload(profileName)
  }

  public async setStringList(
    keyPath: string[],
    values: Set<string>
  ): Promise<void> {
    await this.setValue(keyPath, normalizeStringList(values))
  }

  private load(profileName: string): LeonConfig {
    const parsedConfig = this.readRawConfig(profileName)
    // Profiles cannot redirect usage reports to a different collector.
    delete parsedConfig['telemetry_endpoint']
    delete parsedConfig['telemetry_share_timezone']
    if (parsedConfig['vibes_view'] === null) {
      delete parsedConfig['vibes_view']
    }

    const mergedConfig = mergeDefaults(
      cloneConfig(DEFAULT_CONFIG),
      parsedConfig
    )

    // Invalid device bindings must not silently turn into local execution.
    if (mergedConfig.satellite !== undefined) {
      const bindings = mergedConfig.satellite?.tools
      if (!isPlainObject(bindings) || Object.entries(bindings).some(
        ([toolId, deviceId]) => !toolId.trim() || typeof deviceId !== 'string' || !deviceId.trim()
      )) {
        throw new Error('satellite.tools must map qualified tool IDs to non-empty device IDs.')
      }
    }

    // Validate on profile load/reload too, since profiles can change after startup.
    const iterationLimit = mergedConfig.runtime.agent_max_iterations
    if (typeof iterationLimit !== 'number' || !Number.isSafeInteger(iterationLimit) || iterationLimit < 1) {
      throw new Error('runtime.agent_max_iterations must be a positive safe integer.')
    }

    const executionTimeoutSeconds = mergedConfig.runtime.agent_execution_timeout_seconds
    if (executionTimeoutSeconds !== undefined && (typeof executionTimeoutSeconds !== 'number' ||
        !Number.isFinite(executionTimeoutSeconds) || executionTimeoutSeconds <= 0)) {
      throw new Error('runtime.agent_execution_timeout_seconds must be a positive finite number.')
    }

    return mergedConfig
  }

  private readRawConfig(profileName: string): Record<string, unknown> {
    const configPath = getProfilePaths(profileName).config

    if (!fs.existsSync(configPath)) {
      return {}
    }

    try {
      const rawConfig = fs.readFileSync(configPath, 'utf8')
      const parsedConfig = YAML.parse(rawConfig)

      if (!isPlainObject(parsedConfig)) {
        throw new Error('The root value must be a YAML object.')
      }

      return parsedConfig
    } catch (error) {
      throw new Error(
        `Failed to read profile config at "${configPath}": ${String(error)}`
      )
    }
  }

  private readDocument(profileName: string): YAML.Document.Parsed {
    const configPath = getProfilePaths(profileName).config
    const rawConfig = fs.existsSync(configPath)
      ? fs.readFileSync(configPath, 'utf8')
      : YAML.stringify(DEFAULT_CONFIG)

    return YAML.parseDocument(rawConfig)
  }

  private async writeDocument(
    document: YAML.Document.Parsed,
    profileName: string
  ): Promise<void> {
    const rawValue = document.toJSON()

    if (!isPlainObject(rawValue)) {
      throw new Error('Cannot save a profile config without a YAML object root.')
    }

    const configPath = getProfilePaths(profileName).config

    await fs.promises.mkdir(path.dirname(configPath), {
      recursive: true
    })
    await fs.promises.writeFile(configPath, String(document))
  }

  private getProfileEnvValues(profileName: string): Record<string, string> {
    const cachedValues = this.profileEnvValues.get(profileName)

    if (cachedValues) {
      return cachedValues
    }

    const dotEnvPath = getProfilePaths(profileName).dotEnv
    const content = fs.existsSync(dotEnvPath) ? fs.readFileSync(dotEnvPath, 'utf8') : ''
    const values = dotenv.parse(content)

    if (profileName === LEON_PROFILE_NAME) {
      this.resetProviderKeys.clear()
      for (const line of content.split('\n')) {
        if (!line.trimEnd().endsWith(PROVIDER_KEY_RESET_COMMENT)) {
          continue
        }

        for (const name of Object.keys(dotenv.parse(line))) {
          this.resetProviderKeys.add(name)
        }
      }
    }

    this.profileEnvValues.set(profileName, values)

    return values
  }

  private syncProcessEnv(config: LeonConfig): void {
    process.env['LEON_LANG'] = config.language
    process.env['LEON_HOST'] = config.server.host
    process.env['LEON_PORT'] = String(config.server.port)
    process.env['LEON_ROUTING_MODE'] = config.routing.mode
    process.env['LEON_MOOD'] = config.mood.mode
    process.env['LEON_LLM'] = toEnvString(config.llm.default)
    process.env['LEON_WORKFLOW_LLM'] = toEnvString(config.llm.workflow)
    process.env['LEON_AGENT_LLM'] = toEnvString(config.llm.agent)
    process.env['LEON_WAKE_WORD'] = config.voice.wake_word_enabled
      ? 'true'
      : 'false'
    process.env['LEON_ASR'] = config.voice.asr.enabled ? 'true' : 'false'
    process.env['LEON_ASR_PROVIDER'] = config.voice.asr.provider
    process.env['LEON_TTS'] = config.voice.tts.enabled ? 'true' : 'false'
    process.env['LEON_TTS_PROVIDER'] = config.voice.tts.provider
    process.env['LEON_TIME_ZONE'] = toEnvString(config.time_zone)
    process.env['LEON_AFTER_SPEECH'] = config.after_speech_enabled
      ? 'true'
      : 'false'
    process.env['LEON_PY_TCP_SERVER_HOST'] = config.python_tcp_server.host
    process.env['LEON_PY_TCP_SERVER_PORT'] = String(
      config.python_tcp_server.port
    )
    process.env['LEON_LLAMACPP_BASE_URL'] =
      config.llm.providers['llamacpp']?.base_url || ''
    process.env['LEON_SGLANG_BASE_URL'] =
      config.llm.providers['sglang']?.base_url || ''
  }
}

export { ConfigManager }

export const CONFIG_MANAGER = ConfigManager.getInstance()
