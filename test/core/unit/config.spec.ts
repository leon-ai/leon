import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import YAML from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ajv, profileStartupErrors } from '@/ajv'
import { configSchemaObject } from '@/schemas/config-schema'

const syncedEnvKeys = [
  'LEON_LANG',
  'LEON_HOST',
  'LEON_PORT',
  'LEON_ROUTING_MODE',
  'LEON_MOOD',
  'LEON_LLM',
  'LEON_WORKFLOW_LLM',
  'LEON_AGENT_LLM',
  'LEON_WAKE_WORD',
  'LEON_ASR',
  'LEON_ASR_PROVIDER',
  'LEON_TTS',
  'LEON_TTS_PROVIDER',
  'LEON_TIME_ZONE',
  'LEON_AFTER_SPEECH',
  'LEON_TELEMETRY',
  'LEON_TELEMETRY_ENDPOINT',
  'LEON_PY_TCP_SERVER_HOST',
  'LEON_PY_TCP_SERVER_PORT',
  'LEON_LLAMACPP_BASE_URL',
  'LEON_SGLANG_BASE_URL',
  'LEON_PROFILE_TOKEN',
  'LEON_OPENAI_API_KEY'
]

const profilePaths = {
  configPath: ''
}

async function loadConfigManager(): Promise<
  typeof import('@/config').CONFIG_MANAGER
> {
  vi.doMock('@/leon-roots', () => ({
    LEON_PROFILE_NAME: 'test-profile'
  }))
  vi.doMock('@/core/profile-runtime/profile-paths', () => ({
    getProfilePaths: (): { config: string, dotEnv: string } => ({
      config: profilePaths.configPath,
      dotEnv: path.join(path.dirname(profilePaths.configPath), '.env')
    })
  }))

  const module = await import('@/config')

  return module.CONFIG_MANAGER
}

describe('ConfigManager', () => {
  let tmpDir = ''
  let previousEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leon-config-'))
    profilePaths.configPath = path.join(tmpDir, 'config.yml')
    previousEnv = Object.fromEntries(
      syncedEnvKeys.map((key) => [key, process.env[key]])
    )
    vi.resetModules()
  })

  afterEach(() => {
    for (const key of syncedEnvKeys) {
      const value = previousEnv[key]

      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }

    fs.rmSync(tmpDir, {
      recursive: true,
      force: true
    })
  })

  it('keeps runtime defaults and the setup sample compatible with the startup schema', async () => {
    const manager = await loadConfigManager()
    const validate = ajv.compile(configSchemaObject)

    expect(validate(manager.getConfig()), JSON.stringify(validate.errors)).toBe(true)
    expect(manager.getConfig().server.local_only).toBe(true)

    fs.writeFileSync(profilePaths.configPath, fs.readFileSync('config.sample.yml', 'utf8'))
    expect(validate(manager.reload()), JSON.stringify(validate.errors)).toBe(true)
    expect(manager.getConfig().server.local_only).toBe(true)
  })

  it('warns about unknown profile fields at startup while rejecting invalid known values', async () => {
    const manager = await loadConfigManager()
    const validate = ajv.compile(configSchemaObject)
    const config = manager.getConfig()
    const key = config.llm.providers.deepseek.api_key
    const warn = vi.fn()

    Object.assign(key, { future_option: 'private-value' })
    expect(validate(config)).toBe(false)
    expect(profileStartupErrors(validate.errors ?? [], warn)).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('/llm/providers/deepseek/api_key/future_option'))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-value')
    expect(key).toHaveProperty('future_option', 'private-value')

    Object.assign(key, { env: 42 })
    expect(validate(config)).toBe(false)
    expect(profileStartupErrors(validate.errors ?? [], warn)).toMatchObject([
      { keyword: 'type', instancePath: '/llm/providers/deepseek/api_key/env' }
    ])
  })

  it('enables usage sharing by default and reads the sharing preference from YAML', async () => {
    process.env['LEON_TELEMETRY'] = 'false'
    process.env['LEON_TELEMETRY_ENDPOINT'] = 'https://legacy.example'

    const manager = await loadConfigManager()
    expect(manager.getConfig().telemetry_enabled).toBe(true)

    fs.writeFileSync(profilePaths.configPath, YAML.stringify({
      telemetry_enabled: false, telemetry_share_timezone: true, telemetry_endpoint: 'https://collector.example'
    }))
    expect(manager.reload().telemetry_enabled).toBe(false)
    expect(manager.getConfig()).not.toHaveProperty('telemetry_share_timezone')
    expect(manager.getConfig()).not.toHaveProperty('telemetry_endpoint')
  })

  it('removes optional entries without replacing unrelated configuration', async () => {
    const configManager = await loadConfigManager()

    await configManager.setValue(['llm', 'model_settings', 'test-model'], {})
    await configManager.deleteValue(['llm', 'model_settings', 'test-model'])
    expect(configManager.getConfig().llm.model_settings['test-model']).toBeUndefined()
    expect(configManager.getConfig().llm.default).toBeNull()
  })

  it('keeps local KV precision optional and validates supported owner overrides', async () => {
    const manager = await loadConfigManager()
    const validate = ajv.compile(configSchemaObject)
    expect(manager.getConfig().llm.providers.llamacpp.kv_cache_type).toBeUndefined()

    for (const precision of ['q4_0', 'q8_0']) {
      fs.writeFileSync(profilePaths.configPath, YAML.stringify({
        llm: { providers: { llamacpp: { kv_cache_type: precision } } }
      }))
      const config = manager.reload()

      expect(config.llm.providers.llamacpp.kv_cache_type).toBe(precision)
      expect(validate(config), JSON.stringify(validate.errors)).toBe(true)
    }

    const invalid = structuredClone(manager.getConfig())
    Object.assign(invalid.llm.providers.llamacpp, { kv_cache_type: 'unsupported' })
    expect(validate(invalid)).toBe(false)
  })

  it('defaults to agent routing and preserves explicit modes on reload', async () => {
    const configManager = await loadConfigManager()
    expect(configManager.getConfig().routing.mode).toBe('agent')
    expect(process.env['LEON_ROUTING_MODE']).toBe('agent')

    for (const mode of ['smart', 'controlled', 'agent']) {
      fs.writeFileSync(profilePaths.configPath, YAML.stringify({ routing: { mode } }))
      expect(configManager.reload().routing.mode).toBe(mode)
      expect(process.env['LEON_ROUTING_MODE']).toBe(mode)
    }
  })

  it('keeps cache overrides optional and reloads per-model lifetimes', async () => {
    const manager = await loadConfigManager()
    const key = 'openai/gpt-6.1-sol'

    expect(manager.getConfig().llm.model_settings[key]).toBeUndefined()

    for (const ttl of ['30m', '12h']) {
      fs.writeFileSync(profilePaths.configPath, YAML.stringify({
        llm: { model_settings: { [key]: { instructions_cache_ttl: ttl } } }
      }))
      expect(manager.reload().llm.model_settings[key]?.instructions_cache_ttl).toBe(ttl)
    }
  })

  it('defaults an omitted iteration limit and reloads an owner override', async () => {
    fs.writeFileSync(profilePaths.configPath, 'runtime:\n  pulse_enabled: false\n')
    const configManager = await loadConfigManager()
    expect(configManager.getConfig().runtime.agent_max_iterations).toBe(256)
    expect(configManager.getConfig().runtime.pulse_enabled).toBe(false)

    fs.writeFileSync(profilePaths.configPath, 'runtime:\n  agent_max_iterations: 1\n')
    expect(configManager.reload().runtime.agent_max_iterations).toBe(1)
  })

  it('keeps the execution timeout optional and reloads a positive seconds value', async () => {
    const manager = await loadConfigManager()
    expect(manager.getConfig().runtime.agent_execution_timeout_seconds).toBeUndefined()

    fs.writeFileSync(profilePaths.configPath, YAML.stringify({
      runtime: { agent_execution_timeout_seconds: 180 }
    }))
    expect(manager.reload().runtime.agent_execution_timeout_seconds).toBe(180)
  })

  it.each([0, -1, '180', null])('rejects invalid execution timeout %s', async (timeout) => {
    fs.writeFileSync(profilePaths.configPath, YAML.stringify({
      runtime: { agent_execution_timeout_seconds: timeout }
    }))
    await expect(loadConfigManager()).rejects.toThrow('runtime.agent_execution_timeout_seconds')
  })

  it.each([0, -1, 1.5, '256', null, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid iteration limit %s', async (limit) => {
      fs.writeFileSync(profilePaths.configPath, YAML.stringify({
        runtime: { agent_max_iterations: limit }
      }))
      await expect(loadConfigManager()).rejects.toThrow('runtime.agent_max_iterations')
    }
  )

  it('loads device bindings and rejects empty bindings instead of falling back locally', async () => {
    const tools = { 'computer_use.cua': 'owner-laptop' }
    fs.writeFileSync(profilePaths.configPath, YAML.stringify({ satellite: { tools } }))
    const manager = await loadConfigManager()
    expect(manager.getConfig().satellite?.tools).toEqual(tools)
    fs.writeFileSync(profilePaths.configPath, YAML.stringify({ satellite: { tools: { 'computer_use.cua': '' } } }))
    expect(() => manager.reload()).toThrow('satellite.tools')
  })

  it('allows external keys for blank placeholders and honors existing profile-only settings', async () => {
    process.env['LEON_OPENAI_API_KEY'] = 'external'
    fs.writeFileSync(path.join(tmpDir, '.env'), 'LEON_OPENAI_API_KEY=\n')
    const manager = await loadConfigManager()

    expect(manager.getProviderAPIKey('openai')).toBe('external')
    await manager.setValue(['llm', 'providers', 'openai', 'api_key', 'profile_only'], true)
    expect(manager.getProviderAPIKey('openai')).toBe('')
  })

  it('ignores a startup key after reset and accepts a new profile key', async () => {
    const file = path.join(tmpDir, '.env')
    process.env['LEON_OPENAI_API_KEY'] = 'startup-key'
    fs.writeFileSync(file, 'LEON_OPENAI_API_KEY=startup-key\n')
    const manager = await loadConfigManager()
    const { ProfileHelper } = await import('@/helpers/profile-helper')
    const validate = ajv.compile(configSchemaObject)

    expect(manager.getProviderAPIKey('openai')).toBe('startup-key')
    await ProfileHelper.resetProviderAPIKey('openai')
    const config = manager.reload()
    expect(validate(config), JSON.stringify(validate.errors)).toBe(true)
    expect(manager.getProviderAPIKey('openai')).toBe('')
    expect(fs.existsSync(profilePaths.configPath)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).not.toContain('startup-key')
    vi.resetModules()
    const restarted = await loadConfigManager()
    expect(restarted.getProviderAPIKey('openai')).toBe('')
    expect(process.env['LEON_OPENAI_API_KEY']).toBe('startup-key')

    await ProfileHelper.updateDotEnvVariable('LEON_OPENAI_API_KEY', 'replacement')
    restarted.reload()
    expect(restarted.getProviderAPIKey('openai')).toBe('replacement')
  })

  it('returns profile config values and syncs runtime env mappings', async () => {
    process.env['LEON_PROFILE_TOKEN'] = 'client-secret'
    process.env['LEON_OPENAI_API_KEY'] = 'openai-secret'

    const profileConfig = {
      language: 'fr-FR',
      server: {
        host: 'http://127.0.0.1',
        port: 5_499,
        local_only: false
      },
      client_interface: {
        allowed_origins: ['http://localhost:1420'],
        auth: {
          enabled: true,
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
        mode: 'controlled'
      },
      llm: {
        default: null,
        workflow: 'openai/gpt-4.1-mini',
        agent: null,
        model_settings: {},
        providers: {
          llamacpp: {
            base_url: 'http://127.0.0.1:8081/v1',
            api_key: {
              env: 'LEON_LLAMACPP_API_KEY'
            }
          },
          sglang: {
            base_url: 'http://127.0.0.1:30001/v1',
            api_key: {
              env: 'LEON_SGLANG_API_KEY'
            }
          },
          openrouter: {
            api_key: {
              env: 'LEON_OPENROUTER_API_KEY'
            }
          },
          zai: {
            api_key: {
              env: 'LEON_ZAI_API_KEY'
            }
          },
          deepseek: {
            api_key: {
              env: 'LEON_DEEPSEEK_API_KEY'
            }
          },
          minimax: {
            base_url: 'https://api.minimaxi.com/anthropic',
            api_key: {
              env: 'LEON_MINIMAX_API_KEY'
            }
          },
          openai: {
            api_key: {
              env: 'LEON_OPENAI_API_KEY'
            }
          },
          anthropic: {
            api_key: {
              env: 'LEON_ANTHROPIC_API_KEY'
            }
          },
          moonshotai: {
            api_key: {
              env: 'LEON_MOONSHOTAI_API_KEY'
            }
          },
          huggingface: {
            api_key: {
              env: 'LEON_HUGGINGFACE_API_KEY'
            }
          },
          cerebras: {
            api_key: {
              env: 'LEON_CEREBRAS_API_KEY'
            }
          },
          groq: {
            api_key: {
              env: 'LEON_GROQ_API_KEY'
            }
          },
          celeris: {
            base_url: 'https://inference.celeris.ai/celeris-1/v1',
            api_key: {
              env: 'LEON_CELERIS_API_KEY'
            }
          }
        }
      },
      mood: {
        mode: 'tired'
      },
      runtime: {
        agent_max_iterations: 128,
        pulse_enabled: false,
        private_diary_enabled: false,
        progressive_toolkit_loading: false
      },
      context: {
        disabled_files: ['*']
      },
      availability: {
        skills: {
          allowed: ['date_time_skill'],
          disabled: ['weather_forecast_skill']
        },
        tools: {
          allowed: ['coding_development.codex'],
          disabled: ['coding_development.claude_code']
        }
      },
      python_tcp_server: {
        host: '127.0.0.2',
        port: 5_477
      },
      voice: {
        wake_word_enabled: true,
        asr: {
          enabled: true,
          provider: 'local'
        },
        tts: {
          enabled: true,
          provider: 'local'
        }
      },
      time_zone: 'Europe/Paris',
      vibes_view: 'cn/shenzhen/lianhua-hill-summit',
      after_speech_enabled: true,
      telemetry_enabled: false
    }

    fs.writeFileSync(profilePaths.configPath, YAML.stringify(profileConfig))

    const configManager = await loadConfigManager()

    const validate = ajv.compile(configSchemaObject)
    expect(validate(configManager.getConfig()), JSON.stringify(validate.errors)).toBe(true)
    // Existing profiles pick up the Mistral connection defaults when loaded.
    expect(configManager.getConfig()).toEqual({
      ...profileConfig,
      llm: {
        ...profileConfig.llm,
        providers: {
          ...profileConfig.llm.providers,
          mistral: { api_key: { env: 'LEON_MISTRAL_API_KEY' } }
        }
      }
    })
    expect(process.env['LEON_LANG']).toBe('fr-FR')
    expect(process.env['LEON_HOST']).toBe('http://127.0.0.1')
    expect(process.env['LEON_PORT']).toBe('5499')
    expect(process.env['LEON_ROUTING_MODE']).toBe('controlled')
    expect(process.env['LEON_MOOD']).toBe('tired')
    expect(process.env['LEON_LLM']).toBe('')
    expect(process.env['LEON_WORKFLOW_LLM']).toBe('openai/gpt-4.1-mini')
    expect(process.env['LEON_AGENT_LLM']).toBe('')
    expect(process.env['LEON_TIME_ZONE']).toBe('Europe/Paris')
    expect(process.env['LEON_PY_TCP_SERVER_PORT']).toBe('5477')
    expect(configManager.resolveSecretReference(
      profileConfig.client_interface.auth.token
    )).toBe('client-secret')
    expect(configManager.getProviderAPIKeyEnv('openai')).toBe(
      'LEON_OPENAI_API_KEY'
    )
    expect(configManager.getProviderAPIKey('openai')).toBe('openai-secret')
    expect(configManager.getProviderBaseURL('llamacpp')).toBe(
      'http://127.0.0.1:8081/v1'
    )
    expect(configManager.getProviderBaseURL('minimax')).toBe(
      'https://api.minimaxi.com/anthropic'
    )
  })
})
