import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { execa, type Options, type Subprocess } from 'execa'

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ToolRuntimeLifetime } from '@bridge/tool-runtime-types'
import { PROFILE_SESSIONS_PATH } from '@bridge/constants'
import { RuntimeHelper } from '@/helpers/runtime-helper'
import { isWindows } from '@sdk/utils'
import { Tool } from '@sdk/base-tool'
import { ToolkitConfig } from '@sdk/toolkit-config'

import {
  BROWSER_USE_DAEMON_NAME,
  BROWSER_USE_DAEMON_FILE_STEM,
  describeBrowserUseReadinessFailure,
  prepareBrowserUseEnvironment
} from './lib/browser-use-environment'
import { BrowserUseWorker, type BrowserCommandResult } from './lib/browser-use-worker'

const LEGACY_TOOL_IDS = ['cli', 'playwright'] as const
const MAX_PORT = 65_535
const REMOTE_DEBUGGING_PATH = '://inspect/#remote-debugging'
const BROWSER_PROFILES = new Map([
  ['Brave-Browser', { name: 'Brave', scheme: 'brave' }],
  ['Brave-Origin', { name: 'Brave Origin', scheme: 'brave' }],
  ['Edge', { name: 'Microsoft Edge', scheme: 'edge' }],
  ['Microsoft Edge', { name: 'Microsoft Edge', scheme: 'edge' }],
  ['microsoft-edge', { name: 'Microsoft Edge', scheme: 'edge' }],
  ['Chrome', { name: 'Chrome', scheme: 'chrome' }],
  ['google-chrome', { name: 'Chrome', scheme: 'chrome' }],
  ['Chromium', { name: 'Chromium', scheme: 'chrome' }],
  ['chromium', { name: 'Chromium', scheme: 'chrome' }]
])

const COMMAND_TIMEOUT_MS = 60_000
const DISCOVERY_TIMEOUT_MS = 10_000
const MAX_OUTPUT_BYTES = 1_048_576
const MAX_OUTPUT_PREVIEW_CHARACTERS = 16_000
const SOURCE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.join(SOURCE_DIRECTORY, '.venv', isWindows() ? 'Scripts' : 'bin', isWindows() ? 'browser-use.exe' : 'browser-use')
const SCREENSHOT_MAX_DIMENSION = 1_800
const BROWSER_TAB_UNAVAILABLE = 'browser_tab_unavailable'
const CLI_ENVIRONMENT = {
  BU_NAME: BROWSER_USE_DAEMON_NAME, BU_BROWSER_ID: '', BU_AUTOSPAWN: '',
  BH_RECORD: '0', BH_TAB_MARKER: '0', BH_DOMAIN_SKILLS: '0',
  BROWSER_USE_NO_UPDATE_CHECK: '1',
  ANONYMIZED_TELEMETRY: 'false', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1'
}

enum BrowserSetupState {
  ConfigurationRequired = 'configuration_required',
  RemoteDebuggingRequired = 'remote_debugging_required',
  ConnectionUnavailable = 'connection_unavailable'
}

interface BrowserSetupFacts {
  settings_path?: string
  user_data_dir?: string
  available_user_data_dirs?: string[]
  settings_url?: string
  owner_steps: string[]
}

type BrowserCommandOptions = Pick<Options, 'input' | 'cwd' | 'timeout' | 'maxBuffer'> & {
  env: NodeJS.ProcessEnv
  executable?: string
  reject: false
}

/**
 * Only known profile names can supply a settings URL scheme.
 */
function browserForDirectory(directory: string): { name: string, scheme: string } | undefined {
  const profile = path.basename(directory)
  return BROWSER_PROFILES.get(profile === 'User Data' ? path.basename(path.dirname(directory)) : profile)
}

/**
 * Identifies a browser connection failure before any task input ran.
 */
class BrowserReadinessError extends Error {}

/**
 * Setup facts are returned to the agent so it can explain the next step naturally.
 */
class BrowserSetupRequiredError extends Error {
  /**
   * Keep machine-readable readiness separate from the LLM's owner-facing explanation.
   */
  public constructor(
    message: string,
    public readonly setupState: BrowserSetupState,
    public readonly setup: BrowserSetupFacts
  ) {
    super(message)
    this.name = 'BrowserSetupRequiredError'
  }
}

/**
 * Runs upstream's CLI while Leon retains planning, model calls, and tool logging.
 */
export class BrowserUseTool extends Tool {
  public readonly runtimeLifetime = ToolRuntimeLifetime.Idle
  private worker?: BrowserUseWorker
  private readonly config = ToolkitConfig.load(this.toolkit, this.toolName)
  private canceled = false
  private readonly running = new Set<Subprocess<BrowserCommandOptions>>()

  public constructor() {
    super()
    this.settings = ToolkitConfig.loadToolSettings(this.toolkit, this.toolName)
    // Carry forward the configured browser without replacing newer owner settings.
    if (!this.settings['cdp_endpoint'] && !this.settings['user_data_dir']) {
      for (const legacyToolId of LEGACY_TOOL_IDS) {
        if (!existsSync(this.getSettingsPath(legacyToolId))) {
          continue
        }

        const legacySettings = ToolkitConfig.loadToolSettings(this.toolkit, legacyToolId)
        if (!legacySettings['cdp_endpoint'] && !legacySettings['user_data_dir']) {
          continue
        }

        ToolkitConfig.saveToolSettings(this.toolkit, this.toolName, legacySettings)
        this.settings = ToolkitConfig.loadToolSettings(this.toolkit, this.toolName)
        break
      }
    }
    this.checkRequiredSettings()
  }

  /**
   * Run a bounded script using the CLI's persistent browser connection.
   */
  public run(code: string): Promise<Record<string, unknown>> { return this.invoke('run', { code }) }

  /**
   * Record a grounded browser batch in the selected tab at its page resolution.
   */
  public record(tab_id: string, code: string): Promise<Record<string, unknown>> {
    return this.invoke('record', { tab_id, code })
  }

  /**
   * Inspect visible controls in the current or an observed tab.
   */
  public inspect(tab_id?: string, selector?: string, offset?: number, limit?: number): Promise<Record<string, unknown>> {
    return this.invoke('inspect', { tab_id, selector, offset, limit })
  }

  /**
   * Navigate once to a web URL and return an observation of the destination.
   */
  public navigate(url: string, tab_id?: string): Promise<Record<string, unknown>> {
    return this.openUrl('navigate', url, { tab_id })
  }

  /** Print a web page without navigating an existing tab. */
  public export_pdf(url: string, path: string): Promise<Record<string, unknown>> {
    return this.openUrl('export_pdf', url, { path })
  }

  private openUrl(action: 'navigate' | 'export_pdf', url: string, options: Record<string, unknown>): Promise<Record<string, unknown>> {
    const endpoint = URL.parse(url)
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      return Promise.resolve({ success: false, error: 'Use an HTTP or HTTPS URL without credentials.', effect: 'not_sent' })
    }

    return this.invoke(action, { url: endpoint.href, ...options })
  }

  /**
   * Apply an observed action and verify its outcome.
   */
  public act(tab_id: string, action?: string, target?: Record<string, unknown>, value?: string, expect?: string, expected_text?: string[], timeout?: number, steps?: Record<string, unknown>[]): Promise<Record<string, unknown>> {
    return this.invoke('act', { tab_id, action, target, value, expect, expected_text, timeout, steps })
  }

  /**
   * Attach the current tab's screenshot to the model.
   */
  public screenshot(): Promise<Record<string, unknown>> { return this.invoke('screenshot', {}) }

  /** Release the warm interpreter on bridge shutdown or idle retirement. */
  public async dispose(): Promise<void> {
    await this.worker?.dispose()
  }

  public get toolName(): string { return 'browser-use' }
  public get toolkit(): string { return 'browser_use' }
  public get description(): string { return this.config.description }

  /**
   * Keep enablement instructions available even when a stale endpoint looks configured.
   */
  private createBrowserConnectionError(
    message: string,
    setupState = BrowserSetupState.ConnectionUnavailable,
    details: Omit<BrowserSetupFacts, 'owner_steps' | 'settings_url'> = {}
  ): BrowserSetupRequiredError {
    const profiles = details.user_data_dir ? [details.user_data_dir] : details.available_user_data_dirs ?? []
    const browser = profiles.length === 1 ? browserForDirectory(profiles[0]!) : undefined
    const settingsURL = (browser?.scheme ?? 'chrome') + REMOTE_DEBUGGING_PATH

    return new BrowserSetupRequiredError(message, setupState, {
      ...details,
      settings_url: settingsURL,
      owner_steps: [
        `Open ${browser?.name ?? 'your chosen Chromium browser'} with your usual profile and go to ${settingsURL}.`,
        'Enable “Allow remote debugging for this browser instance” if it’s off.',
        'Tell me when you’re ready. I’ll reconnect, and you can click “Allow” when the browser asks.'
      ]
    })
  }

  /**
   * Formats the exact browser setup steps for a terminal owner handoff.
   */
  private createOwnerActionMessage(error: BrowserSetupRequiredError): string {
    return [
      error.setupState === BrowserSetupState.ConnectionUnavailable
        ? 'I can’t reconnect to your browser yet.'
        : error.message,
      '',
      ...error.setup.owner_steps.map((step, index) => `${index + 1}. ${step}`)
    ].join('\n')
  }

  /**
   * Preserve the distinction between owner browser access and a local CLI failure.
   */
  private assertBrowserReady(
    result: BrowserCommandResult,
    env: NodeJS.ProcessEnv
  ): void {
    if (result.exitCode === 0 && !result.timedOut) {
      return
    }

    const failure = describeBrowserUseReadinessFailure(
      result,
      path.join(env['BH_TMP_DIR']!, `${BROWSER_USE_DAEMON_FILE_STEM}.log`)
    )

    if (failure.requiresOwnerAction) {
      throw this.createBrowserConnectionError(failure.message)
    }

    throw new BrowserReadinessError(failure.message)
  }

  /**
   * Let Browser Use check live profiles and stale port files before binding the daemon.
   */
  private async discoverBrowser(env: NodeJS.ProcessEnv): Promise<{ live: string[], available: string[] }> {
    const result = await this.command([
      '-I', '-X', 'utf8', path.join(SOURCE_DIRECTORY, 'lib', 'browser-discovery.py')
    ], {
      executable: RuntimeHelper.resolveProjectPythonBinPath(SOURCE_DIRECTORY),
      env,
      timeout: DISCOVERY_TIMEOUT_MS,
      reject: false
    })

    if (result.exitCode !== 0 || result.timedOut) {
      throw new BrowserReadinessError(
        `Browser discovery failed: ${result.stderr || result.shortMessage || 'No result'}`
      )
    }

    return JSON.parse(result.stdout)
  }

  /**
   * An explicit choice always wins, even if the selected browser is unavailable.
   */
  private async resolveBrowserEndpoint(env: NodeJS.ProcessEnv): Promise<string> {
    const settings = ToolkitConfig.loadToolSettings(this.toolkit, this.toolName, {}, true)
    const settingsPath = this.getSettingsPath()
    const configurationRequired = (message: string, profiles?: string[]): BrowserSetupRequiredError =>
      new BrowserSetupRequiredError(message, BrowserSetupState.ConfigurationRequired, {
        settings_path: settingsPath,
        ...(profiles ? { available_user_data_dirs: profiles } : {}),
        owner_steps: ['Choose the Chromium browser to use if the owner preference is not already known.']
      })
    const configuredEndpoint = settings['cdp_endpoint']

    if (configuredEndpoint != null && typeof configuredEndpoint !== 'string') {
      throw configurationRequired('cdp_endpoint must be an HTTP or WebSocket debugging endpoint.')
    }
    if (configuredEndpoint?.trim()) {
      const endpoint = URL.parse(configuredEndpoint.trim())
      if (!endpoint || !['http:', 'https:', 'ws:', 'wss:'].includes(endpoint.protocol)) {
        throw configurationRequired('cdp_endpoint must be an HTTP or WebSocket debugging endpoint.')
      }

      return endpoint.href
    }

    let directory = settings['user_data_dir']
    if (directory == null || (typeof directory === 'string' && !directory.trim())) {
      const { live: profiles, available } = await this.discoverBrowser(env)

      if (!profiles.length) {
        const browser = available.length === 1 ? browserForDirectory(available[0]!) : undefined
        const message = browser
          ? `I found ${browser.name}. I need your permission to use your open tabs.`
          : 'I need your permission to use your open browser tabs.'

        throw this.createBrowserConnectionError(
          message,
          BrowserSetupState.RemoteDebuggingRequired,
          { available_user_data_dirs: available }
        )
      }
      if (profiles.length > 1) {
        throw configurationRequired(
          'I found multiple browsers and could not identify a unique system default.', profiles
        )
      }

      directory = profiles[0]
    }

    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw configurationRequired('user_data_dir must be an absolute browser data directory.')
    }

    try {
      // Chromium publishes this endpoint after the owner enables remote debugging.
      // Reading it does not read cookies, clone the profile, or change browser settings.
      const content = await fs.readFile(path.join(directory, 'DevToolsActivePort'), 'utf8')
      const [rawPort, socketPath] = content.trim().split('\n').map((line) => line.trim())
      const port = Number(rawPort)
      if (!Number.isInteger(port) || port <= 0 || port > MAX_PORT || !socketPath?.startsWith('/')) {
        throw new Error('Invalid debugging endpoint')
      }
      return `ws://127.0.0.1:${port}${socketPath}`
    } catch {
      throw this.createBrowserConnectionError(
        'I can’t connect to your selected browser yet.',
        BrowserSetupState.RemoteDebuggingRequired,
        {
          settings_path: settingsPath,
          user_data_dir: directory
        }
      )
    }
  }

  private async environment(): Promise<NodeJS.ProcessEnv> {
    const environment: NodeJS.ProcessEnv = {
      ...CLI_ENVIRONMENT,
      ...await prepareBrowserUseEnvironment(this.getSettingsPath()),
      // The shared daemon tracks tabs per conversation, independently of the host shell.
      BH_OWNER: process.env['LEON_SESSION_ID'] || 'default'
    }
    const endpoint = await this.resolveBrowserEndpoint(environment)
    environment['BU_CDP_WS'] = endpoint.startsWith('ws') ? endpoint : ''
    environment['BU_CDP_URL'] = endpoint.startsWith('http') ? endpoint : ''

    const endpointPath = path.join(environment['BH_RUNTIME_DIR']!, 'endpoint')
    let previousEndpoint = ''
    try { previousEndpoint = await fs.readFile(endpointPath, 'utf8') } catch {
      // The first standard worker also replaces any daemon from the previous implementation.
    }
    if (previousEndpoint !== endpoint) {
      await this.worker?.dispose()
      // The CLI daemon retains its original environment across worker processes.
      // Reconnect when the owner changes browsers, before sending any task input.
      const reload = await this.command(['--reload'], {
        env: environment, timeout: COMMAND_TIMEOUT_MS, reject: false
      })
      this.assertBrowserReady(reload, environment)
      await fs.mkdir(path.dirname(endpointPath), { recursive: true })
      await fs.writeFile(endpointPath, endpoint)
    }

    return environment
  }

  private async perform(functionName: string, parameters: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!existsSync(CLI_PATH)) throw new Error('Browser Use dependencies are missing. Run Leon setup to install the tool dependencies.')
    // Download overrides must be isolated even for the one-step form.
    const download = parameters['action'] === 'download' ||
      (Array.isArray(parameters['steps']) && parameters['steps'].some((step) => step?.action === 'download'))
    const returnsResult = functionName === 'act' || functionName === 'export_pdf'
    const structured = functionName === 'inspect' || functionName === 'navigate' || (returnsResult && !download)
    const recording = functionName === 'record'
    if ((recording || functionName === 'run') &&
      (typeof parameters['code'] !== 'string' || !parameters['code'].trim())) {
      throw new Error('code must contain a Python script.')
    }
    const startedAt = performance.now()
    const directory = path.join(PROFILE_SESSIONS_PATH,
      encodeURIComponent(process.env['LEON_SESSION_ID'] || 'unscoped'), 'artifacts', 'browser_use')
    // Only prepare local resources in parallel. Page access still waits
    // for the authorized daemon and explicit target selection.
    const library = path.join(SOURCE_DIRECTORY, 'lib')
    const [env, runtime, recorder] = await Promise.all([
      this.environment(),
      structured ? '' : fs.readFile(path.join(library, 'browser-use-runtime.py'), 'utf8'),
      recording ? fs.readFile(path.join(library, 'browser-tab-recording.py'), 'utf8') : '',
      fs.mkdir(directory, { recursive: true })
    ])
    const screenshot = path.join(directory, `${randomUUID()}.png`)
    const actionsPath = path.join(directory, `${randomUUID()}.actions.json`)
    const pointerPath = path.join(directory, `${randomUUID()}.pointer.json`)
    const inputActivityPath = path.join(directory, `${randomUUID()}.input-activity.json`)
    const videoPath = recording ? path.join(directory, `${randomUUID()}.webm`) : undefined
    const journals = {
      LEON_BROWSER_ACTIONS: actionsPath,
      LEON_BROWSER_POINTERS: pointerPath,
      LEON_BROWSER_INPUT_ACTIVITY: inputActivityPath
    }
    const timeout = this.executionContext?.timeout ? 0 : COMMAND_TIMEOUT_MS
    const environment = {
      ...env, LEON_BROWSER_ARTIFACTS: directory,
      LEON_BROWSER_ACCESSIBILITY: path.join(library, 'browser-accessibility.py')
    }
    if (this.canceled) throw new Error('Browser execution canceled.')
    let result: BrowserCommandResult
    if (structured) {
      this.worker ??= new BrowserUseWorker()
      result = await this.worker.execute({
        source: SOURCE_DIRECTORY, env: environment, cwd: directory, name: functionName,
        parameters, journals, timeout, maxBuffer: MAX_OUTPUT_BYTES
      })
      if (result.stdout) this.emitOutput(result.stdout)
      if (result.stderr) this.emitOutput(result.stderr)
    } else {
      // Arbitrary scripts, recordings and download overrides own a fresh process.
      let code = parameters['code'] as string
      if (functionName === 'screenshot') {
        code = `print(json.dumps(_leon_screenshot(${JSON.stringify(screenshot)}, ${SCREENSHOT_MAX_DIMENSION})))`
      } else if (functionName === 'act') {
        code = `print(json.dumps(_leon_act(json.loads(${JSON.stringify(JSON.stringify(parameters))}))))`
      } else if (videoPath) {
        const args = [parameters['tab_id'], code, videoPath].map((value) => JSON.stringify(value))
        code = `_leon_record_tab(${args.join(', ')})`
      }
      const execution = this.command([], {
        input: `${runtime}\n${recorder}\n_leon_execute(${JSON.stringify(code)})`, cwd: directory,
        env: { ...environment, ...journals, LEON_BROWSER_FUNCTION: functionName },
        timeout, maxBuffer: MAX_OUTPUT_BYTES, reject: false
      })
      for (const stream of [execution.stdout, execution.stderr]) {
        stream?.setEncoding('utf8').on('data', (output: string) => this.emitOutput(output))
      }
      result = await execution
    }
    // The runtime creates the action journal after its read-only probe and
    // before dispatching task code, including scripts that do not log actions.
    if ((result.exitCode !== 0 || result.timedOut) && !existsSync(actionsPath)) {
      this.assertBrowserReady(result, env)
    }

    let actions: Array<Record<string, unknown>> = []
    let pointerEvents: Array<Record<string, unknown>> = []
    try {
      actions = JSON.parse(await fs.readFile(actionsPath, 'utf8')) as typeof actions
    } catch {
      // Syntax failures or forced termination may precede the first action record.
    }
    try {
      pointerEvents = JSON.parse(await fs.readFile(pointerPath, 'utf8')) as typeof pointerEvents
    } catch {
      // Read-only scripts and input rejected before dispatch have no pointer journal.
    }
    // A forced termination can bypass Python finally; the persisted record tells
    // us whether this execution still owns a download-behavior override.
    if (actions.some((action) => action['download_override_active'] === true)) {
      await this.command([], {
        input: 'cdp(\'Browser.setDownloadBehavior\', behavior=\'default\', eventsEnabled=False)',
        env, timeout: COMMAND_TIMEOUT_MS, reject: false
      }, true)
    }
    const success = result.exitCode === 0 && !result.timedOut && actions.every((action) => action['success'] === true) &&
      (!videoPath || existsSync(videoPath))
    let observation: Record<string, unknown> | undefined
    let actionResult: Record<string, unknown> | undefined
    let tabError: string | undefined
    const returnsObservation = functionName === 'inspect' || functionName === 'navigate'
    if (returnsObservation && success) observation = JSON.parse(result.stdout) as Record<string, unknown>
    if (functionName === 'screenshot' && success) {
      observation = (JSON.parse(result.stdout) as Record<string, unknown> | null) ?? undefined
      result.stdout = screenshot
    }
    if (returnsResult || (!success && !recording && functionName !== 'run')) {
      try {
        const response = JSON.parse(result.stdout) as Record<string, unknown>
        if (!success && response['error_code'] === BROWSER_TAB_UNAVAILABLE && typeof response['message'] === 'string') {
          tabError = response['message']
          observation = response['observation'] as Record<string, unknown> | undefined
        } else if (returnsResult) {
          actionResult = response
        }
      } catch {
        // Preserve raw diagnostic output if the CLI exits before returning JSON.
      }
    }
    // The exact last observation wins over any intermediate journal entry.
    if (parameters['steps'] && actionResult?.['observation']) {
      observation = actionResult['observation'] as Record<string, unknown>
      delete actionResult['observation']
    }
    observation ??= actions.at(-1)?.['observation'] as Record<string, unknown> | undefined
    // Keep one recovery snapshot; action records remain compact in predictable batches.
    actions = actions.map((action) => {
      const compact = { ...action }
      delete compact['observation']
      return compact
    })
    // Parsed observations are returned in full. Only raw streams can be truncated.
    const outputTruncated = (!actionResult && !(returnsObservation && observation) &&
      result.stdout.length > MAX_OUTPUT_PREVIEW_CHARACTERS) || result.stderr.length > MAX_OUTPUT_PREVIEW_CHARACTERS
    const outputPath = path.join(directory, `${randomUUID()}.json`)
    if (outputTruncated) {
      await fs.writeFile(outputPath, JSON.stringify({ stdout: result.stdout, stderr: result.stderr }))
    }
    const actionError = !success && typeof actionResult?.['error_code'] === 'string' &&
      typeof actionResult['message'] === 'string' ? actionResult : undefined
    if (success && functionName === 'screenshot') await this.attachModelFile(screenshot, 'image/png')
    return {
      success,
      ...(tabError ? { error: tabError, error_code: BROWSER_TAB_UNAVAILABLE }
        : actionError ? { error: actionError['message'], error_code: actionError['error_code'] }
        : !success ? { error: 'Browser Use CLI script failed; inspect before retrying because earlier actions may have completed.' } : {}),
      ...((returnsObservation && observation) || actionResult
        ? (actionResult ? { result: actionResult } : {})
        : { stdout: result.stdout.slice(0, MAX_OUTPUT_PREVIEW_CHARACTERS) }),
      stderr: result.stderr.slice(0, MAX_OUTPUT_PREVIEW_CHARACTERS), exit_code: result.exitCode,
      ...(outputTruncated ? { output_truncated: true, full_output_path: outputPath } : {}),
      timed_out: result.timedOut, duration_ms: Math.round(performance.now() - startedAt),
      artifacts_directory: directory,
      ...(success && videoPath ? { videoPath, tab_id: parameters['tab_id'] } : {}),
      ...(observation ? { observation } : {}),
      ...(actions.length ? { browser_actions: actions } : {}),
      ...(pointerEvents.length ? { pointer_events: pointerEvents, pointer_events_path: pointerPath } : {}),
      ...(existsSync(inputActivityPath) ? { input_activity_path: inputActivityPath } : {}),
      ...(!success ? { effect: tabError || actionResult?.['effect'] === 'not_sent' ||
        (actions.length === 1 && actions[0]?.['effect'] === 'not_sent') ? 'not_sent' : 'unverifiable' } : {})
    }
  }

  private async invoke(functionName: string, parameters: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.canceled = false
    const cancel = (): void => {
      this.canceled = true
      void this.worker?.dispose()
      for (const child of this.running) child.kill('SIGTERM')
    }
    process.on('SIGTERM', cancel)
    process.on('SIGINT', cancel)
    const signal = this.executionContext?.signal
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    try {
      // Positional bridge arguments use null for omitted optional values.
      const supplied = Object.fromEntries(Object.entries(parameters).filter(([, value]) => value != null))
      return await this.perform(functionName, supplied)
    } catch (error) {
      if (error instanceof BrowserSetupRequiredError) {
        const requiresOwnerAction =
          error.setupState !== BrowserSetupState.ConfigurationRequired
        // Some clients surface only the error field, without the structured handoff.
        const message = requiresOwnerAction ? this.createOwnerActionMessage(error) : error.message

        return {
          success: false, error: message, status: 'owner_action_required',
          error_code: 'browser_use_setup_pending', setup_state: error.setupState, effect: 'not_sent',
          setup: {
            component: 'Chromium remote debugging',
            purpose: 'browser use in the owner’s existing signed-in browser',
            ...error.setup,
            requires_logout: false,
            requires_browser_restart: false
          },
          ...(requiresOwnerAction
            ? {
                owner_action: { message }
              }
            : {}),
          guidance: error.setupState === BrowserSetupState.ConfigurationRequired
            ? 'Resolve and configure the owner’s chosen browser using existing tools and known preferences. Ask only if the choice or profile is unclear. Do not ask the owner to edit JSON when Leon can configure it.'
            : 'Explain why browser access is needed and the reported owner steps in a friendly message in your own words. Include the exact settings_url, the checkbox label, and the later Allow approval step; do not assume the owner already knows how to enable remote debugging. A discovered endpoint does not prove the checkbox is still enabled. Pause browser use until the owner completes the steps; do not repeat setup while waiting. Preserve the current browser session. Recheck readiness when the owner retries.'
        }
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        code: 'browser_operation_failed',
        effect: error instanceof BrowserReadinessError ? 'not_sent' : 'unverifiable'
      }
    } finally {
      process.off('SIGTERM', cancel)
      process.off('SIGINT', cancel)
      signal?.removeEventListener('abort', cancel)
    }
  }

  private command(
    args: string[],
    options: BrowserCommandOptions,
    cleanup = false
  ): Subprocess<BrowserCommandOptions> {
    if (this.canceled && !cleanup) {
      throw new Error('Browser execution canceled.')
    }

    const { executable = CLI_PATH, ...commandOptions } = options
    const child = execa<BrowserCommandOptions>(executable, args, {
      ...commandOptions,
      env: { ...RuntimeHelper.getManagedNodeEnvironment(), ...options.env }
    })

    this.running.add(child)
    void child.then(() => this.running.delete(child), () => this.running.delete(child))

    return child
  }
}
