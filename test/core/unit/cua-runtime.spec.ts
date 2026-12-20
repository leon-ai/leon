import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import Ajv from 'ajv'
import { describe, expect, it, vi } from 'vitest'

import {
  COMPUTER_USE_ACTION_NAMES,
  CuaRuntime,
  calculateComputerUseModelImageDimensions,
  mapComputerUsePointToSource,
  shouldUseCuaSafeX11Input
} from '@@/tools/computer_use/cua/src/nodejs/lib/cua-runtime'
import { expandComputerUseSequenceSteps } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'
import { panelOutputPath, watchPanelOutput } from '@@/tools/computer_use/cua/src/nodejs/lib/file-panel-output'
import { createComputerUseSetOfMarkPlan } from '@@/tools/computer_use/cua/src/nodejs/lib/computer-use-set-of-mark'
import CuaTool from '@@/tools/computer_use/cua/src/nodejs/cua-tool'
import { ComputerUseSetOfMarkMode, type SheetFocus } from '@@/tools/computer_use/cua/src/nodejs/lib/types'

const PROFILE_NAME = 'computer-use-test'
const HAS_NATIVE_SHEETS = process.platform === 'darwin'
const PORTABLE_INPUT_SCHEMA_UNSUPPORTED_KEYWORDS = new Set([
  'allOf',
  'anyOf',
  'const',
  'oneOf'
])

interface ComputerUseManifest {
  functions: Record<string, {
    parameters: Record<string, unknown>
  }>
}

type DriverCall = (action: string, args: string) => Promise<Record<string, unknown>>

interface FakeDriver {
  callTool: ReturnType<typeof vi.fn<DriverCall>>
  isAvailable: ReturnType<typeof vi.fn>
  listToolsJson: ReturnType<typeof vi.fn>
  setAgentCursorEnabled: ReturnType<typeof vi.fn>
  shutdown: ReturnType<typeof vi.fn>
  uniffiDestroy: ReturnType<typeof vi.fn>
}

function createDriver(result: Record<string, unknown>): FakeDriver {
  return {
    callTool: vi.fn<DriverCall>().mockResolvedValue(result),
    isAvailable: vi.fn().mockReturnValue(true),
    listToolsJson: vi.fn().mockResolvedValue(
      JSON.stringify({
        tools: [
          {
            name: 'get_window_state',
            inputSchema: { properties: { session: { type: 'string' } } }
          },
          {
            name: 'click',
            inputSchema: {
              properties: {
                delivery_mode: { type: 'string' },
                session: { type: 'string' }
              }
            }
          }
        ]
      })
    ),
    setAgentCursorEnabled: vi.fn().mockResolvedValue({
      text: '',
      images: [],
      structuredJson: '{}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }),
    shutdown: vi.fn().mockResolvedValue(undefined),
    uniffiDestroy: vi.fn()
  }
}

function readComputerUseManifest(): ComputerUseManifest {
  const manifestPath = path.join(
    process.cwd(),
    'tools',
    'computer_use',
    'cua',
    'tool.json'
  )

  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ComputerUseManifest
}

function findPortableInputSchemaIssues(
  value: unknown,
  schemaPath: string,
  isRoot = true
): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      findPortableInputSchemaIssues(entry, `${schemaPath}[${index}]`, false)
    )
  }
  if (!value || typeof value !== 'object') {
    return []
  }

  const schema = value as Record<string, unknown>
  const issues: string[] = []
  if (Array.isArray(schema['type'])) {
    issues.push(`${schemaPath}.type must use one portable scalar type`)
  }
  if (
    Array.isArray(schema['enum']) &&
    schema['enum'].some((entry) => typeof entry !== 'string')
  ) {
    issues.push(`${schemaPath}.enum must contain strings`)
  }

  const required = schema['required']
  const properties = schema['properties']
  if (Array.isArray(required)) {
    if (required.length === 0) {
      issues.push(`${schemaPath}.required must be omitted when empty`)
    }
    if (!isRoot) {
      issues.push(`${schemaPath}.required must remain at the function root`)
    }
    if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
      for (const propertyName of required) {
        if (
          typeof propertyName === 'string' &&
          !Object.hasOwn(properties, propertyName)
        ) {
          issues.push(`${schemaPath}.required references undefined property ${propertyName}`)
        }
      }
    }
  }

  for (const keyword of PORTABLE_INPUT_SCHEMA_UNSUPPORTED_KEYWORDS) {
    if (Object.hasOwn(schema, keyword)) {
      issues.push(`${schemaPath} uses non-portable ${keyword}`)
    }
  }
  for (const [propertyName, propertyValue] of Object.entries(schema)) {
    issues.push(
      ...findPortableInputSchemaIssues(
        propertyValue,
        `${schemaPath}.${propertyName}`,
        false
      )
    )
  }

  return issues
}

describe('CuaRuntime', () => {
  it('keeps delivery mode out of all direct and batched input schemas', () => {
    for (const { parameters } of Object.values(readComputerUseManifest().functions)) {
      expect(JSON.stringify(parameters)).not.toContain('delivery_mode')
    }
  })

  it('requires a model-facing target for keyboard actions', () => {
    const manifest = readComputerUseManifest()
    for (const action of ['type_text', 'press_key', 'hotkey']) {
      expect(manifest.functions[action]!.parameters['required']).toContain('target')
    }
  })
  it('adds SOM labels automatically only for ambiguous actionable controls', () => {
    const result = {
      window_bounds: { x: 100, y: 200, width: 800, height: 600 },
      elements: [
        {
          element_token: 'first',
          label: 'Submit',
          actions: ['click'],
          frame: { x: 120, y: 230, w: 100, h: 30 }
        },
        {
          element_token: 'second',
          label: 'Submit',
          actions: ['click'],
          frame: { x: 240, y: 230, w: 100, h: 30 }
        },
        {
          element_token: 'unique',
          label: 'Cancel',
          actions: ['click'],
          frame: { x: 360, y: 230, w: 100, h: 30 }
        }
      ]
    }
    const autoPlan = createComputerUseSetOfMarkPlan(
      result,
      ComputerUseSetOfMarkMode.Auto,
      { width: 800, height: 600 }
    )
    const alwaysPlan = createComputerUseSetOfMarkPlan(
      result,
      ComputerUseSetOfMarkMode.Always,
      { width: 800, height: 600 }
    )
    const neverPlan = createComputerUseSetOfMarkPlan(
      result,
      ComputerUseSetOfMarkMode.Never,
      { width: 800, height: 600 }
    )

    expect(autoPlan.annotations).toEqual([
      { key: 'token:first', mark: 1 },
      { key: 'token:second', mark: 2 }
    ])
    expect(autoPlan.filter).toContain('text=\'1\'')
    expect(alwaysPlan.annotations).toHaveLength(3)
    expect(neverPlan).toEqual({ annotations: [], filter: null })
  })

  it('uses Cua safe input only for local X11 sessions', () => {
    expect(
      shouldUseCuaSafeX11Input('linux', { XDG_SESSION_TYPE: 'x11' })
    ).toBe(true)
    expect(shouldUseCuaSafeX11Input('linux', { DISPLAY: ':0' })).toBe(true)
    expect(
      shouldUseCuaSafeX11Input('linux', {
        DISPLAY: ':0',
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_SESSION_TYPE: 'wayland'
      })
    ).toBe(false)
    expect(
      shouldUseCuaSafeX11Input('darwin', { XDG_SESSION_TYPE: 'x11' })
    ).toBe(false)
  })

  it.each([
    { source: { width: 1_920, height: 1_080 } },
    { source: { width: 5_120, height: 1_440 } },
    { source: { width: 2_160, height: 3_840 } }
  ])('adapts $source without assuming a screen shape', ({ source }) => {
    const model = calculateComputerUseModelImageDimensions(source)

    expect(model.width * model.height).toBeLessThanOrEqual(801_000)
    expect(model.width / model.height).toBeCloseTo(
      source.width / source.height,
      2
    )
  })

  it('maps model screenshot coordinates back to the exact source space', () => {
    const source = { width: 5_120, height: 1_440 }
    const model = calculateComputerUseModelImageDimensions(source)

    expect(
      mapComputerUsePointToSource(
        { x: model.width - 1, y: model.height - 1 },
        { source, model }
      )
    ).toEqual({ x: source.width - 1, y: source.height - 1 })
    const mappedCenter = mapComputerUsePointToSource(
      { x: model.width / 2, y: model.height / 2 },
      { source, model }
    )
    expect(Math.abs(mappedCenter.x - source.width / 2)).toBeLessThanOrEqual(1)
    expect(Math.abs(mappedCenter.y - source.height / 2)).toBeLessThanOrEqual(1)
  })

  it('marks Cua screenshots for high-detail model inspection', async () => {
    const driver = createDriver({
      text: 'Window captured.',
      images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
      structuredJson: '{"screenshot_width":1,"screenshot_height":1}',
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )
    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'get_window_state',
      parameters: { pid: 42, window_id: 7 },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })
    const artifacts = result.output['artifacts'] as Array<{ path: string }>

    try {
      expect(result.modelFiles).toMatchObject([
        { mediaType: 'image/png', visualDetail: 'high' }
      ])
    } finally {
      await fs.promises.rm(artifacts[0]!.path, { force: true })
    }
  })

  it.each([
    ['insert', 'type'], ['replace', 'type'], ['insert', 'paste'], ['replace', 'paste']
  ])('focuses once before text input with mode=%s method=%s', async (mode, method) => {
    const observationResult = {
      text: 'Desktop captured.',
      images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
      structuredJson: '{"screenshot_width":1,"screenshot_height":1}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }
    const actionResult = {
      text: '',
      images: [],
      structuredJson: '{"effect":"confirmed","route":"global_input"}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }
    const driver = createDriver(actionResult)
    driver.callTool.mockImplementation((name) =>
      Promise.resolve(name === 'get_desktop_state'
        ? observationResult
        : actionResult)
    )
    const provider = new CuaRuntime(
      async () => driver as never
    )
    const observation = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'get_desktop_state',
      parameters: {},
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-pixel-type'
    })

    await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'type_text',
      parameters: {
        target: { kind: 'desktop', display_id: 'primary' },
        x: 0,
        y: 0,
        text: 'OpenRouter',
        mode,
        method,
        capture_after: false
      },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-pixel-type'
    })

    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'get_desktop_state',
      'click',
      ...(mode === 'replace' ? ['hotkey'] : []),
      ...(method === 'paste' ? ['clipboard_write', 'hotkey'] : ['type_text'])
    ])
    expect(JSON.parse(driver.callTool.mock.calls[1]![1])).toEqual({
      target: { kind: 'desktop', display_id: 'primary' },
      x: 0,
      y: 0
    })
    expect(JSON.parse(driver.callTool.mock.calls.at(-1)![1])).toEqual({
      target: { kind: 'desktop', display_id: 'primary' },
      ...(method === 'paste'
        ? { keys: [process.platform === 'darwin' ? 'cmd' : 'ctrl', 'v'] }
        : { text: 'OpenRouter' })
    })
    if (method === 'paste') {
      expect(JSON.parse(driver.callTool.mock.calls.at(-2)![1])).toEqual({ text: 'OpenRouter' })
    }

    if (mode === 'replace') {
      expect(JSON.parse(driver.callTool.mock.calls[2]![1])).toEqual({
        target: { kind: 'desktop', display_id: 'primary' },
        keys: [process.platform === 'darwin' ? 'cmd' : 'ctrl', 'a']
      })
    }

    const artifacts = observation.output['artifacts'] as Array<{ path: string }>
    await Promise.all(
      artifacts.map((artifact) =>
        fs.promises.rm(artifact.path, { force: true })
      )
    )
  })

  // Only the macOS driver can verify focus and retry writes in native sheets.
  it.each([
    'document', 'menu setter', 'token setter', 'token',
    ...(HAS_NATIVE_SHEETS ? [
      'named setter', 'stale token', 'wrong field', 'lost focus', 'focus moved',
      'wrong window', 'unchanged value', 'ambiguous field', 'wrong setter', 'missing frame',
      'refused write', 'ignored write'
    ] : [])
  ])('uses native sheet retries only with verified field evidence (%s)', async (scenario) => {
    const win = { pid: 42, window_id: 7 }
    const frame = { x: 10, y: 20, w: 120, h: 24 }
    const target = { kind: 'window', ...win }
    const sheet = scenario !== 'document'
    const prepare = scenario === 'refused write' || scenario === 'ignored write'
    const replaceSheetValue = vi.fn(async () => {
      if (scenario === 'refused write') throw new Error('Focus changed')
    })
    let value = 'Untitled'
    let selected = false
    let reads = 0
    const driver = Object.assign(createDriver({}), HAS_NATIVE_SHEETS ? {
      replaceSheetValue,
      readSheetFocus: async (): Promise<SheetFocus | null> => sheet && scenario !== 'lost focus' ? {
        ...frame, y: selected && scenario === 'focus moved' ? 50 : frame.y,
        start: 0, length: selected ? value.length : 0
      } : null
    } : {})
    driver.listToolsJson.mockResolvedValue(JSON.stringify({
      tools: ['type_text', 'hotkey', 'click'].map((name) => ({
        name, inputSchema: { properties: { delivery_mode: {} } }
      }))
    }))
    driver.callTool.mockImplementation(async (action, raw) => {
      const args = JSON.parse(raw)
      let state: Record<string, unknown> = { success: true }
      if (action === 'get_window_state') {
        const id = `s${++reads}`
        const field = {
          role: scenario === 'menu setter' ? 'AXPopUpButton' : 'AXTextField',
          label: 'Name', value, frame: scenario === 'missing frame' ? undefined : frame,
          enabled: true, element_token: `${id}:1`
        }
        state = {
          ...win, snapshot_id: id, element_count: 3, truncated: false, elements_complete: true,
          tree_markdown: '[1] Name', tree_format: args.tree_format,
          ...(args.tree_format === 'markdown' ? {} : { elements: [
            { role: sheet ? 'AXSheet' : 'AXWindow', automation_id: prepare ? 'save-panel' : undefined }, field,
            { ...field, frame: scenario === 'ambiguous field' ? frame : { ...frame, y: 50 },
              label: 'Tags', element_token: `${id}:2` }
          ] })
        }
      }
      if (action === 'list_windows') {
        state['windows'] = [{ ...win, window_id: scenario === 'wrong window' ? 8 : 7, is_on_screen: true }]
      }
      if (action === 'hotkey') selected = true
      if (action === 'type_text' && scenario !== 'unchanged value') value = args.text
      return { structuredJson: JSON.stringify(state), text: '', images: [], isError: false, degraded: false }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const input = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'retry' }
    const observation = await runtime.execute({ ...input, functionName: 'get_window_state',
      parameters: { ...win, include_screenshot: false } })
    expect(observation.output['result']).toMatchObject({ tree_markdown: '[1] Name', tree_format: 'markdown' })
    expect(observation.output['result']).not.toHaveProperty('elements')
    const element_token = scenario === 'stale token' ? 'expired:1'
      : ['wrong field', 'wrong setter'].includes(scenario) ? 's1:2' : 's1:1'
    const edit = scenario.endsWith('setter')
      ? { action: 'set_value', parameters: { value: 'Report', ...(scenario === 'named setter'
        ? { name: 'Name', role: 'AXTextField' } : { element_token }) } }
      : { action: 'type_text', parameters: { element_token, mode: 'replace', text: 'Report' } }
    if (prepare) {
      expect(observation.output['result']).toMatchObject({
        input_hint: expect.stringContaining('prepare_save(pid=42, window_id=7')
      })
      const unbound = await runtime.execute({ ...input, functionName: 'act', parameters: { target, steps: [
        { action: 'hotkey', parameters: { keys: ['cmd', 'shift', 'g'] } },
        { action: 'type_text', parameters: { text: '~/Documents' } },
        { action: 'press_key', parameters: { key: 'return' } }
      ] } })
      expect(unbound.success).toBe(false)
      expect(unbound.message).toContain('prepare_save')
    }
    const result = prepare ? await runtime.execute({ ...input, functionName: 'prepare_save',
      parameters: { ...win, filename: 'Report', directory: '~/Documents' }
    }) : await runtime.execute({ ...input, functionName: 'act',
      parameters: { target, steps: [edit, { action: 'press_key', parameters: { key: 'return' } }], capture_after: false } })
    const writes = driver.callTool.mock.calls.filter(([name]) =>
      ['click', 'hotkey', 'set_value', 'type_text', 'press_key'].includes(name))
    const sent = writes.find(([name]) => name === 'type_text')
    const success = ['token', 'named setter', 'token setter', 'menu setter', 'document'].includes(scenario)
    expect(result.success, result.message).toBe(success)
    expect(replaceSheetValue).toHaveBeenCalledTimes(prepare ? 1 : 0)
    if (prepare) {
      expect(writes).toEqual([])
      return
    }
    if (scenario === 'menu setter' || (scenario === 'token setter' && !HAS_NATIVE_SHEETS)) {
      expect(writes.map(([name]) => name)).toEqual(['set_value', 'press_key'])
      return
    }
    if (!sheet || !HAS_NATIVE_SHEETS) {
      expect(writes.map(([name]) => name)).toEqual(['click', 'hotkey', 'type_text', 'press_key'])
      expect(JSON.parse(sent![1]).delivery_mode).toBe('foreground')
      return
    }
    const expected = success ? ['hotkey', 'type_text', 'press_key']
      : scenario === 'unchanged value' ? ['hotkey', 'type_text'] : scenario === 'focus moved' ? ['hotkey'] : []
    expect(writes.map(([name]) => name)).toEqual(expected)
    if (sent) expect(JSON.parse(sent[1])).toMatchObject({
      element_token: `s${reads - 1}:1`, delivery_mode: 'background', text: 'Report'
    })
  })

  it('keeps the manifest action inventory aligned with the tool runtime', () => {
    const manifest = readComputerUseManifest()

    expect(Object.keys(manifest.functions)).toEqual(COMPUTER_USE_ACTION_NAMES)
  })

  it('keeps model-facing Cua inputs portable across providers', () => {
    const manifest = readComputerUseManifest()
    const issues = Object.entries(manifest.functions).flatMap(
      ([functionName, definition]) =>
        findPortableInputSchemaIssues(
          definition.parameters,
          `${functionName}.parameters`
        )
    )

    expect(issues).toEqual([])
  })

  it('reuses one driver and returns structured Cua observations', async () => {
    const driver = createDriver({
      text: 'Found one window with verbose native metadata.',
      images: [],
      structuredJson: JSON.stringify({
        windows: [
          {
            window_id: 7,
            pid: 42,
            title: 'Leon',
            z_index: 1,
            internal_metadata: 'not useful to the model'
          }
        ]
      }),
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )
    const input = {
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'list_windows',
      parameters: { on_screen_only: true },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    }

    const firstResult = await provider.execute(input)
    const secondResult = await provider.execute(input)

    expect(driver.callTool).toHaveBeenCalledTimes(2)
    expect(firstResult.output['result']).toEqual({
      windows: [{ window_id: 7, pid: 42, title: 'Leon', z_index: 1 }],
      total_window_count: 1,
      returned_window_count: 1,
      omitted_window_count: 0
    })
    expect(firstResult.output['summary']).toBeUndefined()
    expect(secondResult.success).toBe(true)

    const artifacts = [firstResult, secondResult].flatMap(
      (result) => (result.output['artifacts'] || []) as Array<{ path: string }>
    )
    await Promise.all(
      artifacts.map((artifact) =>
        fs.promises.rm(artifact.path, { force: true })
      )
    )
    await provider.dispose()
    expect(driver.shutdown).toHaveBeenCalledOnce()
    expect(driver.uniffiDestroy).toHaveBeenCalledOnce()
  })

  it.each(['kill_app', 'page', 'set_agent_cursor_enabled'])(
    'rejects %s outside the curated surface before calling Cua',
    async (functionName) => {
    const driver = createDriver({})
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName,
      parameters: { pid: 42 },
      profileName: PROFILE_NAME,
      conversationSessionId: null
    })

    expect(result.success).toBe(false)
    expect(driver.callTool).not.toHaveBeenCalled()
    }
  )

  it('surfaces configured preferred applications before other installed apps', async () => {
    const driver = createDriver({
      text: 'Found two applications.',
      images: [],
      structuredJson: JSON.stringify({
        apps: [
          {
            name: 'Brave',
            bundle_id: 'brave',
            launch_path: 'brave',
            windows: []
          },
          {
            name: 'Spotify',
            bundle_id: 'spotify',
            launch_path: 'spotify',
            windows: []
          }
        ]
      }),
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never,
      () => ({ music: 'Spotify', coding: 'Codex' })
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'list_apps',
      parameters: {},
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    expect(result).toMatchObject({
      success: true,
      output: {
        result: {
          apps: [
            {
              name: 'Spotify',
              preferred_for: ['music']
            },
            { name: 'Brave' }
          ],
          preferred_apps: [
            { activity: 'music', app_name: 'Spotify', found_in_desktop_inventory: true },
            { activity: 'coding', app_name: 'Codex', found_in_desktop_inventory: false }
          ]
        }
      }
    })
  })

  it('queries and compacts application discovery before returning it', async () => {
    const driver = createDriver({
      text: 'Found two applications.',
      images: [],
      structuredJson: JSON.stringify({
        apps: [
          {
            name: 'Brave',
            bundle_id: 'brave',
            launch_path: 'brave',
            internal_metadata: 'not useful to the model'
          },
          {
            name: 'Spotify',
            bundle_id: 'spotify',
            launch_path: 'spotify',
            running: true,
            internal_metadata: 'not useful to the model'
          }
        ],
        unmatched_processes: [{ pid: 42, command: 'unrelated' }]
      }),
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never,
      () => ({ browser: 'Brave' })
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'list_apps',
      parameters: { query: 'spotify' },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })
    const artifacts = result.output['artifacts'] as Array<{ path: string }>

    try {
      expect(driver.callTool).toHaveBeenCalledWith('list_apps', '{}')
      expect(result.output['result']).toEqual({
        apps: [
          {
            name: 'Spotify',
            bundle_id: 'spotify',
            launch_path: 'spotify',
            running: true
          }
        ],
        total_app_count: 2,
        preferred_apps: [
          { activity: 'browser', app_name: 'Brave', found_in_desktop_inventory: true }
        ],
        matched_app_count: 1,
        returned_app_count: 1,
        omitted_app_count: 0
      })
      expect(result.output['summary']).toBeUndefined()
    } finally {
      await Promise.all(
        artifacts.map((artifact) =>
          fs.promises.rm(artifact.path, { force: true })
        )
      )
    }
  })

  it('reports structured Cua refusals as tool failures', async () => {
    const driver = createDriver({
      text: 'Native input requires authorization.',
      images: [],
      structuredJson: JSON.stringify({
        status: 'refused',
        refusal: {
          code: 'permission_denied',
          message: 'Native input requires authorization.'
        }
      }),
      rawJson: '{}',
      errorCode: 'permission_denied',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'list_windows',
      parameters: {},
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    expect(result).toMatchObject({
      success: false,
      message: 'Native input requires authorization.',
      output: {
        success: false,
        error_code: 'permission_denied'
      }
    })
  })

  it('reports structured Cua retry escalations as tool failures', async () => {
    const driver = createDriver({
      text: '',
      images: [],
      structuredJson: JSON.stringify({
        code: 'alternate_delivery_required',
        detail: 'The requested input route is unavailable.',
        escalation: { recommended: 'foreground' }
      }),
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'type_text',
      parameters: { text: 'Hello', pid: 42, window_id: 7 },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    expect(result).toMatchObject({
      success: false,
      message: 'The requested input route is unavailable.',
      output: {
        success: false,
        error_code: 'alternate_delivery_required'
      }
    })
  })

  it.each([
    ['refused', 'popup_menu_would_raise_window', 'Verify the value before retrying'],
    ['unverifiable', 'popup_menu_would_raise_window', 'input may already have landed'],
    ['refused', 'other', 'input may already have landed']
  ])('narrows popup guidance on %s with reason %s without sending more input', async (effect, reason, hint) => {
    const driver = createDriver({ text: '', images: [], isError: true, structuredJson: JSON.stringify({
      code: 'background_unavailable', effect, reason, escalation: { recommended: 'foreground' }
    }) })
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'set_value',
      profileName: PROFILE_NAME, conversationSessionId: 'popup',
      parameters: { pid: 42, window_id: 7, element_token: 's00000001:2', value: 'Compact', capture_after: false }
    })
    expect(result.success).toBe(false)
    expect(result.output['recovery']).toContain(hint)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual(['set_value'])
  })

  it('owns Cua session parameters instead of asking the model for them', async () => {
    const driver = createDriver({
      text: 'Window captured.',
      images: [],
      structuredJson: '{}',
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'get_window_state',
      parameters: { pid: 42, window_id: 7 },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })
    await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'get_window_state',
      parameters: { pid: 42, window_id: 7 },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    const sessionInput = JSON.parse(driver.callTool.mock.calls[0]![1]) as {
      session: string
    }
    expect(driver.callTool.mock.calls[0]![0]).toBe('start_session')
    expect(sessionInput.session.startsWith('leon-')).toBe(true)
    expect(sessionInput.session).toHaveLength(17)
    expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled))
      .toEqual([false, false, false, false])
    expect(driver.setAgentCursorEnabled).toHaveBeenCalledWith({
      session: sessionInput.session,
      enabled: false
    })
    expect(driver.callTool.mock.calls[1]).toEqual([
      'get_window_state',
      JSON.stringify({
        max_elements: 500,
        max_depth: 32,
        tree_format: 'both',
        include_screenshot: true,
        pid: 42,
        window_id: 7,
        session: sessionInput.session
      })
    ])
    expect(
      driver.callTool.mock.calls.filter(([name]) => name === 'start_session')
    ).toHaveLength(1)
  })

  it('hides the cursor after a native error and preserves session reuse', async () => {
    const driver = createDriver({ images: [], text: '', isError: false, structuredJson: '{}' })
    driver.callTool.mockImplementation(async (action: string) => {
      if (action === 'click') throw new Error('Native input failed')
      return { images: [], text: '', isError: false, structuredJson: '{}' }
    })
    const provider = new CuaRuntime(async () => driver as never)
    const input = {
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'click',
      parameters: { pid: 42, window_id: 7, element_token: 'button', action: 'press' },
      profileName: PROFILE_NAME, conversationSessionId: 'cleanup-error'
    }
    expect((await provider.execute(input)).success).toBe(false)
    const click = driver.callTool.mock.calls.find(([action]) => action === 'click')
    expect(JSON.parse(click![1])).not.toHaveProperty('action')
    expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled)).toEqual([true, false])
    await provider.execute({ ...input, functionName: 'get_window_state', parameters: { pid: 42, window_id: 7 } })
    expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled)).toEqual([true, false, false, false])
    expect(driver.callTool.mock.calls.filter(([name]) => name === 'start_session')).toHaveLength(1)
    await provider.dispose()
    expect(driver.shutdown).toHaveBeenCalledOnce()
  })

  it('does not fail delivered input when cursor cleanup throws and retries at disposal', async () => {
    const driver = createDriver({ images: [], text: '', isError: false, structuredJson: '{}' })
    driver.setAgentCursorEnabled.mockResolvedValueOnce({ images: [], text: '', isError: false })
      .mockRejectedValueOnce(new Error('Overlay unavailable'))
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'get_window_state',
      parameters: { pid: 42, window_id: 7 }, profileName: PROFILE_NAME, conversationSessionId: 'cleanup-retry'
    })
    expect(result.success).toBe(true)
    await provider.dispose()
    expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled)).toEqual([false, false, false])
    expect(driver.shutdown).toHaveBeenCalledOnce()
    expect(driver.uniffiDestroy).toHaveBeenCalledOnce()
  })

  it('restores an ended hidden Cua session and retries once', async () => {
    const successfulResult = {
      text: 'Window captured.',
      images: [],
      structuredJson: '{}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }
    const driver = createDriver(successfulResult)
    let observationCount = 0
    driver.callTool.mockImplementation((action: string) => {
      if (action === 'get_window_state' && observationCount++ === 0) {
        return Promise.resolve({
          text: 'The session ended.',
          images: [],
          structuredJson: JSON.stringify({
            status: 'refused',
            refusal: {
              code: 'session_ended',
              message: 'The session ended.'
            }
          }),
          rawJson: '{}',
          errorCode: 'session_ended',
          isError: false,
          degraded: false
        })
      }
      return Promise.resolve(successfulResult)
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'get_window_state',
      parameters: { pid: 42, window_id: 7 },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-recovery'
    })

    expect(result.success).toBe(true)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'start_session',
      'get_window_state',
      'start_session',
      'get_window_state'
    ])
  })

  it('restores an implicit session without passing a label to catalog actions', async () => {
    const success = { images: [], text: '', structuredJson: '{}', rawJson: '{}', isError: false }
    const driver = createDriver(success)
    driver.callTool.mockResolvedValueOnce({
      ...success,
      structuredJson: JSON.stringify({ status: 'refused', refusal: { code: 'session_ended' } })
    })
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'list_windows',
      parameters: { pid: 42 }, profileName: PROFILE_NAME,
      conversationSessionId: 'implicit-recovery'
    })
    expect(result.success).toBe(true)
    expect(driver.callTool.mock.calls).toEqual([
      ['list_windows', '{"pid":42}'],
      ['start_session', '{}'],
      ['list_windows', '{"pid":42}']
    ])
    expect(driver.setAgentCursorEnabled).not.toHaveBeenCalled()
  })

  it('bounds implicit recovery to one retry and reports a technical blocker', async () => {
    const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
    driver.callTool.mockImplementation(async (action: string) => ({
      images: [], text: '', structuredJson: '{}',
      isError: action !== 'start_session',
      ...(action !== 'start_session' ? { errorCode: 'session_ended' } : {})
    }))
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'list_windows',
      parameters: {}, profileName: PROFILE_NAME,
      conversationSessionId: 'session-recovery'
    })
    expect(result.success).toBe(false)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'list_windows', 'start_session', 'list_windows'
    ])
    expect(result.output['recovery']).toContain('Automatic session recovery failed')
  })

  it.each(['cancelled', 'permission_denied'])(
    'does not revive sessions on %s', async (code) => {
      const driver = createDriver({
        images: [], text: '', isError: true, errorCode: code,
        structuredJson: JSON.stringify({ status: 'refused', refusal: { code } })
      })
      const provider = new CuaRuntime(async () => driver as never)
      const result = await provider.execute({
        toolkitId: 'computer_use', toolId: 'cua', functionName: 'list_windows',
        parameters: {}, profileName: PROFILE_NAME,
        conversationSessionId: 'session-recovery'
      })
      expect(result.success).toBe(false)
      expect(driver.callTool).toHaveBeenCalledTimes(1)
      expect(result.output['error_code']).toBe(code)
    }
  )

  it('does not retry the action when session restoration is refused', async () => {
    const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
    driver.callTool.mockImplementation(async (action: string) => ({
      images: [], text: '', isError: false,
      structuredJson: JSON.stringify({ status: 'refused', refusal: {
        code: action === 'start_session' ? 'permission_denied' : 'session_ended'
      } })
    }))
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'list_windows',
      parameters: {}, profileName: PROFILE_NAME,
      conversationSessionId: 'session-recovery'
    })
    expect(result.success).toBe(false)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual(['list_windows', 'start_session'])
  })

  it('validates window batches before any driver input', async () => {
    const driver = createDriver({})
    const runtime = new CuaRuntime(async () => driver as never)
    const { functions } = readComputerUseManifest()
    const win = { pid: 42, window_id: 7 }
    const ajv = new Ajv()
    const buttons = ajv.compile(functions['press_buttons']!.parameters)
    const panel = ajv.compile(functions['prepare_save']!.parameters)
    expect(buttons({ ...win, buttons: Array(12).fill('Next') })).toBe(true)
    expect(panel({ ...win, filename: 'draft', directory: '~/Documents' })).toBe(true)
    expect(panel({ ...win, filename: 'draft' })).toBe(false)
    const input = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'batch' }
    for (const parameters of [
      { pid: win.pid, buttons: ['Next'] },
      { ...win, buttons: Array(17).fill('Next') }
    ]) {
      expect(buttons(parameters)).toBe(false)
      expect((await runtime.execute({ ...input, functionName: 'press_buttons', parameters })).success).toBe(false)
    }
    const result = await runtime.execute({ ...input, functionName: 'prepare_save',
      parameters: { ...win, filename: 'wrong/path', directory: '~/Documents' } })
    expect(result.success).toBe(false)
    expect(driver.callTool).not.toHaveBeenCalled()
  })

  it('reports a changed regular file only after the panel confirmation', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-output-'))
    try {
      const file = panelOutputPath(folder, 'Report.pdf')!
      expect(panelOutputPath(folder, '../Report.pdf')).toBeUndefined()
      expect(panelOutputPath('relative', 'Report.pdf')).toBeUndefined()
      const created = await watchPanelOutput(file)
      expect(await created?.()).toBeUndefined()
      fs.writeFileSync(file, '')
      expect(await created?.()).toBeUndefined()
      fs.writeFileSync(file, 'PDF')
      expect(await created?.()).toEqual({ path: file, bytes: 3, change: 'created' })
      const updated = await watchPanelOutput(file)
      expect(await updated?.()).toBeUndefined()
      fs.appendFileSync(file, ' data')
      expect(await updated?.()).toEqual({ path: file, bytes: 8, change: 'updated' })
      if (process.platform === 'darwin') {
        const link = path.join(folder, 'Alias')
        const pending = await watchPanelOutput(link)
        fs.symlinkSync(file, link)
        expect(await pending?.()).toBeUndefined()
        expect(await watchPanelOutput(link)).toBeUndefined()
      }
    } finally {
      fs.rmSync(folder, { recursive: true, force: true })
    }
  })

  it('leaves home expansion to the file panel and stops before Save', () => {
    const directory = '~/Documents/Notes'
    const prepare = (path: string): unknown[] | null => expandComputerUseSequenceSteps([], null, null, {
      filename: 'draft', directory: path
    })
    expect(prepare(directory)).toMatchObject([
      { action: 'type_text', parameters: { text: 'draft' } },
      { action: 'hotkey' },
      { action: 'type_text', parameters: { text: directory }, wait_for_folder_sheet: true },
      { action: 'press_key', parameters: { key: 'return' } }
    ])
    for (const path of ['Documents', '~other/Documents', '~/Documents\n']) {
      expect(prepare(path)).toBeNull()
    }
  })

  it.each([
    [['AXPopUpButton'], 'set_value on s00000001:0'],
    [['AXPopUpButton', 'AXPopUpButton'], 'matching AXPopUpButton token'],
    [['AXWebArea', 'AXButton', 'AXPopUpButton'], 'set_value'],
    [['AXSheet', 'AXButton', 'AXPopUpButton'], 'frontmost sheet'],
    [['AXButton'], 'press_buttons']
  ] as const)('guides %j without activating the window or sending input', async (roles, hint) => {
    const win = { pid: 42, window_id: 7 }
    const driver = createDriver({ images: [], text: '', isError: false, structuredJson: JSON.stringify({
      ...win, snapshot_id: 's00000001', element_count: roles.length, tree_markdown: roles.join('\n'),
      elements: roles.map((role, index) => ({ role, element_token: `s00000001:${index}` }))
    }) })
    const runtime = new CuaRuntime(async () => driver as never)
    const view = await runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'controls',
      functionName: 'get_window_state', parameters: { ...win, include_screenshot: false }
    })
    expect(view.success, view.message).toBe(true)
    if (process.platform === 'darwin') {
      expect(view.output['result']).toMatchObject({ input_hint: expect.stringContaining(hint) })
    } else {
      expect(view.output['result']).not.toHaveProperty('input_hint')
    }
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual(['start_session', 'get_window_state'])
  })

  it.runIf(process.platform === 'darwin')('does not silently press or open a control that only advertises open', async () => {
    const win = { pid: 42, window_id: 7 }
    const target = { kind: 'window', ...win }
    const token = 's00000001:1'
    const driver = Object.assign(createDriver({}), {
      readSheetFocus: async () => null,
      readMenuPaths: async () => [['Go', 'Folder'], ['File', 'Unrelated']]
    })
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [
      { name: 'click', inputSchema: { properties: { action: { type: 'string' }, delivery_mode: {} } } }
    ] }))
    driver.callTool.mockImplementation(async (name) => {
      const state = name === 'get_window_state' ? {
        ...win, snapshot_id: 's00000001', element_count: 2, tree_markdown: '[1] Folder',
        elements: [{ role: 'AXOutline' }, { role: 'AXCell', label: 'Folder', actions: ['AXOpen'], element_token: token }]
      } : { success: true }
      return { structuredJson: JSON.stringify(state), text: '', images: [], isError: false, degraded: false }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const input = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'navigation' }
    const view = await runtime.execute({ ...input, functionName: 'get_window_state',
      parameters: { ...win, include_screenshot: false } })
    expect(view.output['result']).toMatchObject({ input_hint: expect.stringContaining('invoke_menu') })
    expect(view.output['result']).toMatchObject({ menu_paths: [['Go', 'Folder']] })
    expect(JSON.stringify(view.output)).not.toContain('Unrelated')
    const send = (step: Record<string, unknown>): ReturnType<CuaRuntime['execute']> =>
      runtime.execute({ ...input, functionName: 'act',
        parameters: { target, steps: [step], capture_after: false } })
    const malformed = await send({ action: 'open', element_token: token })
    expect(malformed.success).toBe(false)
    expect(malformed.message).toContain('inside parameters')
    expect((await send({ action: 'click', parameters: { element_token: token } })).success).toBe(false)
    expect(driver.callTool.mock.calls.some(([name]) => name === 'click')).toBe(false)
    const opened = await send({ action: 'click', parameters: { element_token: token, action: 'open' } })
    expect(opened.success).toBe(true)
    const clicks = driver.callTool.mock.calls.filter(([name]) => name === 'click')
    expect(clicks).toHaveLength(1)
    expect(JSON.parse(clicks[0]![1])).toMatchObject({ action: 'open', element_token: token, target })
  })

  it.runIf(process.platform === 'darwin')('captures a window with only system controls but preserves useful accessibility views', async () => {
    const win = { pid: 42, window_id: 7 }
    const driver = Object.assign(createDriver({}), { readSheetFocus: async () => null })
    const elements: object[] = ['AXWindow', 'AXGroup', 'AXButton', 'AXMenuBar', 'AXMenuBarItem'].map((role) => ({ role }))
    const reads: boolean[] = []
    driver.callTool.mockImplementation(async (name, raw) => {
      const capture = name === 'get_window_state' && JSON.parse(raw).include_screenshot === true
      if (name === 'get_window_state') {
        reads.push(capture)
      }
      const state = name === 'list_apps'
        ? { apps: [{ name: 'Player', pid: win.pid, active: true, running: true }] }
        : name === 'list_windows'
          ? { windows: [{ ...win, is_on_screen: true, app_name: 'Player' }] }
          : { ...win, elements, snapshot_id: 'view', element_count: elements.length, tree_markdown: 'Window' }
      return { images: capture ? [{ mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }] : [],
        text: '', isError: false, degraded: false, structuredJson: JSON.stringify(state) }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const input = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'player',
      functionName: 'open_app', parameters: { app_name: 'Player' } }
    const view = await runtime.execute(input)
    expect(view.success, view.message).toBe(true)
    expect(view.output['result']).toMatchObject({ input_hint: expect.stringContaining('focus={x,y}') })
    expect(view.modelFiles).toHaveLength(1)
    elements.push({ role: 'AXButton', label: 'Play' })
    const accessible = await runtime.execute(input)
    expect(accessible.output['result']).toMatchObject({ input_hint: expect.stringContaining('press_buttons') })
    expect(reads).toEqual([false, true, false])
    for (const output of [view.output, accessible.output]) {
      for (const artifact of output['artifacts'] as Array<{ path: string }>) {
        await fs.promises.rm(artifact.path, { force: true })
      }
    }
    await runtime.dispose()
  })

  it.runIf(process.platform === 'darwin')('uses advertised menu actions and rejects unavailable menus before earlier steps run', async () => {
    const win = { pid: 42, window_id: 7 }
    const target = { kind: 'window', ...win }
    const elements = [['AXPress'], ['AXShowMenu']].map((actions, index) => ({
      role: 'AXCell', actions, element_token: `s00000001:${index}`
    }))
    const driver = createDriver({})
    driver.callTool.mockImplementation(async (name) => ({
      images: [], text: '', isError: false, degraded: false,
      structuredJson: JSON.stringify(name === 'get_window_state' ? {
        ...win, snapshot_id: 's00000001', elements, element_count: 2, tree_markdown: '[0] Item [1] Options'
      } : { success: true })
    }))
    const runtime = new CuaRuntime(async () => driver as never)
    const context = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'menus' }
    await runtime.execute({ ...context, functionName: 'get_window_state', parameters: { ...win, include_screenshot: false } })
    driver.callTool.mockClear()
    const menu = (index: number): object => ({
      action: 'click', parameters: { element_token: elements[index]!.element_token, button: 'right' }
    })
    const send = (steps: object[]): ReturnType<CuaRuntime['execute']> =>
      runtime.execute({ ...context, functionName: 'act', parameters: { target, steps, capture_after: false } })
    expect((await send([{ key: 'tab' }, menu(0)])).output).toMatchObject({
      error_code: 'unsupported_control_action', effect: 'not_sent'
    })
    expect(driver.callTool).not.toHaveBeenCalled()
    const result = await send([menu(1)])
    expect(result.success, result.message).toBe(true)
    expect(driver.callTool.mock.calls.filter(([name]) => name === 'click')).toHaveLength(1)
  })

  it.runIf(process.platform === 'darwin')('requests drag geometry only until the exact window has two usable points', async () => {
    const win = { pid: 42, window_id: 7 }
    const elements = [0, 1].map((x) => ({
      role: 'AXCell', element_token: `view:${x}`, screenshot_frame: { x, y: 0, w: 1, h: 1 }
    }))
    const driver = createDriver({})
    driver.callTool.mockImplementation(async (name, raw) => {
      const capture = name === 'get_window_state' && JSON.parse(raw).include_screenshot
      return {
        images: capture ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }] : [],
        text: '', isError: false, degraded: false,
        structuredJson: JSON.stringify({
          ...win, snapshot_id: 'view', ui_tree_revision: 1, tree_markdown: '[0] Source [1] Destination',
          elements: [{ role: 'AXTable' }, ...elements], element_count: 3,
          screenshot_frame_valid: true, screenshot_width: 2, screenshot_height: 1
        })
      }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const read = (capture: boolean): ReturnType<CuaRuntime['execute']> => runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'drag-points',
      functionName: 'get_window_state', parameters: { ...win, include_screenshot: capture }
    })
    const tree = await read(false)
    const frame = await read(true)
    expect(tree.output['result']).toMatchObject({ input_hint: expect.stringContaining('live=false') })
    expect(frame.output['result']).toMatchObject({ input_hint: expect.stringContaining('drag_elements now') })
    for (const artifact of frame.output['artifacts'] as Array<{ path: string }>) {
      await fs.promises.rm(artifact.path, { force: true })
    }
  })

  it('grounds one right-click in a matching screenshot and returns a reusable desktop target', async () => {
    const observed = { text: '', images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
      structuredJson: '{"screenshot_width":1,"screenshot_height":1}', rawJson: '{}', isError: false, degraded: false }
    const driver = createDriver({})
    driver.callTool.mockImplementation(async (name) => name === 'get_desktop_state' ? observed :
      { text: '', images: [], structuredJson: '{"effect":"confirmed"}', isError: false })
    const runtime = new CuaRuntime(async () => driver as never)
    const context = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'menu-pixels' }
    const target = { kind: 'desktop', display_id: 'primary' }
    const focus = { x: 0, y: 0, button: 'right' }
    const act = { ...context, functionName: 'act', parameters: { target, focus } }
    expect(new Ajv().validate(readComputerUseManifest().functions['act']!.parameters, act.parameters)).toBe(true)
    expect((await runtime.execute(act)).success).toBe(false)
    const view = await runtime.execute({ ...context, functionName: 'get_desktop_state', parameters: {} })
    const result = await runtime.execute(act)
    expect(result.success, result.message).toBe(true)
    expect(result.output['post_action_state']).toMatchObject({ capture_target: target })
    const clicks = driver.callTool.mock.calls.filter(([name]) => name === 'click')
    expect(clicks).toHaveLength(1)
    expect(JSON.parse(clicks[0]![1])).toMatchObject({ ...focus, target })
    for (const output of [view.output, result.output]) {
      for (const artifact of output['artifacts'] as Array<{ path: string }>) {
        await fs.promises.rm(artifact.path, { force: true })
      }
    }
  })

  it('rejects a misplaced argument before dispatching any earlier step', async () => {
    const driver = createDriver({})
    const runtime = new CuaRuntime(async () => driver as never)
    const target = { kind: 'window', pid: 42, window_id: 7 }
    const first = { action: 'press_key', parameters: { key: 'tab' } }
    for (const invalid of [
      { action: 'click', element_token: 's00000001:3' },
      { action: 'type_text', text: 'Hello' },
      { action: 'type_text', text: 'Other', parameters: { text: 'Hello' } },
      { action: 'open', parameters: { element_token: 's00000001:3' } }
    ]) {
      const result = await runtime.execute({
        toolkitId: 'computer_use', toolId: 'cua', functionName: 'act',
        profileName: PROFILE_NAME, conversationSessionId: 'preflight',
        parameters: { target, steps: [first, invalid] }
      })
      expect(result.success).toBe(false)
      expect(result.message).toContain('Step 2 requires')
    }
    expect(driver.callTool).not.toHaveBeenCalled()
  })

  it.each(['editor', 'implicit', 'disabled', 'truncated', 'other'])('retains a fresh frame after a named press (%s)', async (scenario) => {
    const win = { pid: 42, window_id: 7 }
    const driver = Object.assign(createDriver({}), { readSheetFocus: async () => null })
    let clicked = false
    driver.callTool.mockImplementation(async (action, raw) => {
      if (action === 'click') clicked = true
      if (action === 'list_windows') {
        const windows = [win, ...(clicked ? [{ pid: win.pid, window_id: 8, is_on_screen: true }] : [])]
        return { structuredJson: JSON.stringify({ windows }), images: [], text: '', isError: false }
      }
      const capture = action === 'get_window_state'
      const field = {
        role: scenario === 'other' ? 'AXGroup' : 'AXTextArea',
        ...(scenario === 'implicit' ? {} : { enabled: scenario !== 'disabled' })
      }
      const button = { role: 'AXButton', label: 'New', actions: ['AXPress'], element_token: 's00000001:1' }
      const state = capture ? {
        ...win, window_id: JSON.parse(raw).window_id, snapshot_id: clicked ? 's00000002' : 's00000001',
        screenshot_frame_valid: true, screenshot_width: 1, screenshot_height: 1,
        element_count: 2, returned_element_count: 2, elements_complete: true,
        truncated: clicked && scenario === 'truncated', tree_markdown: clicked ? 'Document' : 'New',
        elements: [{ role: 'AXWindow' }, clicked ? field : button]
      } : { effect: 'confirmed', success: true }
      return { text: '', structuredJson: JSON.stringify(state), isError: false, degraded: false,
        images: capture && clicked ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }] : [] }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({ toolkitId: 'computer_use', toolId: 'cua',
      profileName: PROFILE_NAME, conversationSessionId: 'editor', functionName: 'press_buttons',
      parameters: { ...win, buttons: ['New'] } })
    expect(result.success, result.message).toBe(true)
    expect(result.output['post_action_state']).toMatchObject({
      visual_state_id: expect.any(String), window_id: process.platform === 'darwin' ? 8 : win.window_id
    })
    expect(driver.callTool.mock.calls.filter(([name]) => name === 'click')).toHaveLength(1)
    const images = result.modelFiles ?? []
    expect(images).toHaveLength(['editor', 'implicit'].includes(scenario) && process.platform === 'darwin' ? 0 : 1)
  })

  it.skipIf(process.platform !== 'darwin').each(['matched', 'renamed', 'unavailable'])(
    'uses only verified document evidence after a sheet closes (%s)', async (scenario) => {
      const sheet = { pid: 42, window_id: 7 }
      const parent = { pid: sheet.pid, window_id: 8, title: 'Report', is_on_screen: true }
      const readSavedDocument = vi.fn(async () => {
        if (scenario === 'unavailable') throw new Error('No accessibility permission')
        return { path: '/work/Report.rtf' }
      })
      const driver = Object.assign(createDriver({}), { readSavedDocument })
      driver.callTool.mockImplementation(async (action, raw) => {
        const result = { images: [], text: '', isError: false, degraded: false }
        if (action === 'list_windows') return { ...result, structuredJson: JSON.stringify({ windows: [parent] }) }
        if (action !== 'get_window_state') return { ...result, structuredJson: '{"success":true}' }
        if (JSON.parse(raw).window_id === sheet.window_id) {
          return { ...result, structuredJson: JSON.stringify({ ...sheet, screenshot_frame_valid: false }) }
        }
        return { ...result, images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
          structuredJson: JSON.stringify({ ...parent, window_title: scenario === 'renamed' ? 'Other' : parent.title,
            screenshot_frame_valid: true, screenshot_width: 1, screenshot_height: 1 }) }
      })
      const runtime = new CuaRuntime(async () => driver as never)
      const result = await runtime.execute({ toolkitId: 'computer_use', toolId: 'cua',
        profileName: PROFILE_NAME, conversationSessionId: 'document', functionName: 'click',
        parameters: { target: { kind: 'window', ...sheet }, element_token: 's00000001:1' } })
      expect(result.output['post_action_state']).toMatchObject({ window_id: parent.window_id })
      expect(readSavedDocument).toHaveBeenCalledTimes(scenario === 'renamed' ? 0 : 1)
      if (scenario === 'matched') {
        expect(result.output['post_action_state']).toMatchObject({ document_path: '/work/Report.rtf' })
      } else {
        expect(result.output['post_action_state']).not.toHaveProperty('document_path')
      }
      expect(driver.callTool.mock.calls.filter(([action]) => action === 'click')).toHaveLength(1)
    }
  )

  it.skipIf(process.platform !== 'darwin')('identifies the row that owns a nested button', async () => {
    const target = { pid: 42, window_id: 7 }
    const elements = [
      { role: 'AXTable', element_index: 0 },
      { role: 'AXCell', element_index: 1, parent_index: 0 },
      { role: 'AXCell', element_index: 2, parent_index: 0 },
      { role: 'AXGroup', element_index: 3, parent_index: 2 },
      { role: 'AXButton', element_index: 4, parent_index: 3 }
    ]
    const driver = createDriver({ text: '', images: [], isError: false, structuredJson: JSON.stringify({
      ...target, elements, tree_markdown: 'AXTable', snapshot_id: 's00000001', returned_element_count: elements.length
    }) })
    const runtime = new CuaRuntime(async () => driver as never)
    const read = await runtime.execute({ toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME,
      conversationSessionId: 'row', functionName: 'get_window_state', parameters: target })
    expect(read.output['result']).toMatchObject({ input_hint: expect.stringContaining('[4] belongs to [2]') })
    await runtime.dispose()
  })

  it.skipIf(process.platform !== 'darwin').each([
    'hosted', 'ordinary', 'wrong host', 'wrong app', 'ambiguous', 'focus lost', 'stale token',
    'outside popover', 'multiple popovers', 'keyboard', 'pixel', 'failed probe',
    'cancel after refusal', 'unadvertised cancel', 'wrong cancel token'
  ])('keeps foreground checks for a hosted popover (%s)', async (scenario) => {
    const parent = { pid: 42, window_id: 7, is_on_screen: true, z_index: 1 }
    const popup = { ...parent, pid: scenario === 'wrong app' ? 43 : 42, window_id: 8, z_index: scenario === 'ambiguous' ? 1 : 2 }
    const token = 's00000001:3'
    const cancel = 's00000001:1'
    const elements = [
      { role: 'AXPopover', element_index: 1, element_token: cancel,
        actions: scenario === 'unadvertised cancel' ? [] : ['AXCancel'] },
      { role: 'AXGroup', element_index: 2, parent_index: 1 },
      { role: 'AXButton', element_index: 3, parent_index: scenario === 'outside popover' ? 0 : 2,
        element_token: token, actions: ['AXPress'] }
    ]
    if (scenario === 'multiple popovers') elements.push({ role: 'AXPopover', element_index: 4 })
    const driver = Object.assign(createDriver({}), { readSheetFocus: async () => null })
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [
      { name: 'click', inputSchema: { properties: { ui_tree_revision: {}, delivery_mode: {}, session: {}, action: {} } } },
      { name: 'press_key', inputSchema: { properties: { session: {} } } }
    ] }))
    let observed = false
    let probes = 0
    driver.callTool.mockImplementation(async (name, raw) => {
      const result = { text: '', images: [], isError: false, degraded: false }
      if (name === 'list_windows') {
        const windows = observed && scenario !== 'ordinary' ? [parent, popup] : [parent]
        if (probes && scenario === 'focus lost') windows.push({ ...parent, pid: 55, z_index: 3 })
        return { ...result, structuredJson: JSON.stringify({ windows }) }
      }
      if (name === 'get_window_state') {
        if (JSON.parse(raw).window_id === popup.window_id) {
          probes++
          expect(JSON.parse(raw).include_screenshot).toBe(false)
          return { ...result, degraded: true, isError: scenario === 'failed probe',
            structuredJson: JSON.stringify({ ...popup, ax_host_window_id: scenario === 'wrong host' ? 9 : 7 }) }
        }
        observed = true
        return { ...result, structuredJson: JSON.stringify({ ...parent, elements, tree_markdown: 'AXPopover',
          returned_element_count: elements.length, snapshot_id: 's00000001', ui_tree_revision: 12 }) }
      }
      return { ...result, structuredJson: '{"success":true}' }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const context = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME, conversationSessionId: 'popup' }
    const target = { kind: 'window', pid: parent.pid, window_id: parent.window_id }
    const read = await runtime.execute({ ...context, functionName: 'observe',
      parameters: { pid: target.pid, window_id: target.window_id, include_screenshot: false } })
    expect(read.success, read.message).toBe(true)
    if (scenario === 'cancel after refusal' || scenario === 'unadvertised cancel' || scenario === 'wrong cancel token') {
      const blocked = await runtime.execute({ ...context, functionName: 'act',
        parameters: { target, steps: [{ key: 'escape' }] } })
      expect(blocked.output['error_code']).toBe('foreground_changed')
      expect(driver.setAgentCursorEnabled).not.toHaveBeenCalledWith(expect.objectContaining({ enabled: true }))

      const parameters = { element_token: scenario === 'wrong cancel token' ? token : cancel, action: 'cancel' }
      const dismissed = await runtime.execute({ ...context, functionName: 'act',
        parameters: { target, steps: [{ action: 'click', parameters }], capture_after: false } })
      const sent = driver.callTool.mock.calls.filter(([name]) => ['click', 'press_key', 'bring_to_front'].includes(name))
      const allowed = scenario === 'cancel after refusal'
      expect(dismissed.success).toBe(allowed)
      expect(sent).toHaveLength(allowed ? 1 : 0)
      if (allowed) {
        expect(JSON.parse(sent[0]![1])).toMatchObject({ target, ...parameters, ui_tree_revision: 12 })
        expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled)).toEqual([true, false])
      }
      await runtime.dispose()
      return
    }
    const action = scenario === 'keyboard' ? 'press_key' : 'click'
    const parameters = scenario === 'keyboard' ? { key: 'escape' } : scenario === 'pixel' ? { x: 20, y: 30 }
      : { element_token: scenario === 'stale token' ? 's00000000:3' : token }
    const result = await runtime.execute({ ...context, functionName: action, parameters: { ...parameters, target, capture_after: false } })
    const allowed = scenario === 'hosted' || scenario === 'ordinary'
    expect(result.success, result.message).toBe(allowed)
    expect(probes).toBe(['hosted', 'wrong host', 'focus lost', 'failed probe'].includes(scenario) ? 1 : 0)
    const sent = driver.callTool.mock.calls.filter(([name]) => ['click', 'press_key', 'bring_to_front'].includes(name))
    expect(sent).toHaveLength(allowed ? 1 : 0)
    if (allowed) expect(JSON.parse(sent[0]![1])).toMatchObject({ target, element_token: token, ui_tree_revision: 12 })
    await runtime.dispose()
  })

  it.skipIf(process.platform !== 'darwin').each(['front', 'ambiguous', 'background'])(
    'follows only an unambiguous front window after a single menu dispatch (%s)', async (scenario) => {
      const parent = { pid: 42, window_id: 7, is_on_screen: true, z_index: 1 }
      const child = { ...parent, window_id: 8, z_index: scenario === 'background' ? 0 : 2 }
      const path = ['Document', 'Create', 'Copy']
      const resolved = ['Document', 'Create', 'Copy…']
      const driver = Object.assign(createDriver({}), { readMenuPaths: async () => [resolved] })
      let invoked = false
      driver.callTool.mockImplementation(async (name, raw) => {
        const result = { text: '', images: [], isError: false, degraded: false }
        if (name === 'list_windows') {
          const windows = invoked ? [parent, child] : [parent]
          if (invoked && scenario === 'ambiguous') {
            windows.push({ ...child, window_id: 9, z_index: 3 })
          }
          return { ...result, structuredJson: JSON.stringify({ windows }) }
        }
        if (name === 'invoke_menu') {
          invoked = true
          expect(JSON.parse(raw).path).toEqual(resolved)
        }
        if (name === 'get_window_state') {
          return { ...result, images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
            structuredJson: JSON.stringify({ ...child, screenshot_frame_valid: true, screenshot_width: 1, screenshot_height: 1 }) }
        }
        return { ...result, structuredJson: '{"success":true}' }
      })
      const runtime = new CuaRuntime(async () => driver as never)
      const result = await runtime.execute({ toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME,
        conversationSessionId: 'menu', functionName: 'invoke_menu', parameters: { pid: 42, window_id: 7, path } })
      expect(result.success, result.message).toBe(true)
      expect(driver.callTool.mock.calls.filter(([name]) => name === 'invoke_menu')).toHaveLength(1)
      if (scenario === 'front') {
        expect(result.output['post_action_state']).toMatchObject({ pid: 42, window_id: 8 })
      } else {
        expect(driver.callTool.mock.calls.some(([name]) => name === 'get_window_state')).toBe(false)
      }
    }
  )

  it('prepares images alongside menu lookup only on macOS', async () => {
    const { ComputerUseArtifactStore } = await import('@@/tools/computer_use/cua/src/nodejs/lib/computer-use-artifact-store')
    let reading = false
    let overlapped = false
    const persist = vi.spyOn(ComputerUseArtifactStore.prototype, 'persistImages').mockImplementation(async () => {
      overlapped = reading
      return { artifacts: [], modelFiles: [], transform: null, setOfMark: [], visualStateId: null }
    })
    const win = { pid: 42, window_id: 7 }
    const driver = Object.assign(createDriver({}), {
      readMenuPaths: vi.fn(async () => {
        reading = true
        await Promise.resolve()
        reading = false
        return [['Go', 'Folder'], ['File', 'Other']]
      })
    })
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [] }))
    driver.callTool.mockImplementation(async () => ({
      text: '', images: [], isError: false, degraded: false,
      structuredJson: JSON.stringify({
        ...win, snapshot_id: 'view', element_count: 2, tree_markdown: '[1] Folder',
        elements: [{ role: 'AXOutline' }, { role: 'AXCell', label: 'Folder', actions: ['AXOpen'], element_token: 'view:1' }]
      })
    }))
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'observe', profileName: PROFILE_NAME,
      conversationSessionId: 'parallel-read', parameters: { ...win, include_screenshot: true }
    })
    expect(result.success, result.message).toBe(true)
    expect(persist).toHaveBeenCalledOnce()
    persist.mockRestore()
    if (process.platform !== 'darwin') {
      expect(driver.readMenuPaths).not.toHaveBeenCalled()
      expect(result.output['result']).not.toHaveProperty('menu_paths')
      return
    }
    expect(overlapped).toBe(true)
    expect(result.output['result']).toMatchObject({ menu_paths: [['Go', 'Folder']] })
  })

  it.each([true, false])('reuses a verified snapshot only while the window stays in front (front=%s)', async (front) => {
    const driver = createDriver({})
    const target = { kind: 'window', pid: 42, window_id: 7 }
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [] }))
    driver.callTool.mockImplementation(async (name) => {
      const state = name === 'list_windows' ? {
        windows: [{ ...target, window_id: front ? target.window_id : 8, is_on_screen: true }]
      } : name === 'get_window_state' ? {
        ...target, snapshot_id: 'view', elements_complete: true,
        elements: [{ role: 'AXButton', label: 'Continue', enabled: true, actions: ['AXPress'], element_token: 'view:1' }]
      } : { success: true, effect: 'confirmed' }
      return { structuredJson: JSON.stringify(state), text: '', images: [], isError: false, degraded: false }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'act', profileName: PROFILE_NAME,
      conversationSessionId: 'checked-sequence',
      parameters: { target, capture_after: false, steps: [
        { action: 'press_key', parameters: { key: 'tab' }, expect: 'Continue' },
        { action: 'click', parameters: { name: 'Continue' } }
      ] }
    })
    expect(result.success, result.message).toBe(front)
    const click = driver.callTool.mock.calls.find(([name]) => name === 'click')
    if (front) {
      expect(driver.callTool.mock.calls.filter(([name]) => name === 'get_window_state')).toHaveLength(1)
      expect(click?.[1]).toContain('view:1')
    } else {
      expect(click).toBeUndefined()
      expect(result.message).toContain('lost foreground')
    }
  })

  it('keeps the pointer hidden during a keyboard sequence with one final capture', async () => {
    const successfulResult = {
      text: 'Done.',
      images: [],
      structuredJson: '{"effect":"confirmed"}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }
    const driver = createDriver(successfulResult)
    driver.callTool.mockImplementation(async (action: string) => ({
      ...successfulResult,
      images: action === 'get_window_state'
        ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }] : []
    }))
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools:
      ['hotkey', 'type_text', 'press_key', 'get_window_state'].map((name) => ({
        name, inputSchema: { properties: { session: { type: 'string' } } }
      }))
    }))
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'act',
      parameters: {
        target: { kind: 'window', pid: 42, window_id: 7 },
        steps: [
          {
            action: 'hotkey',
            parameters: { keys: ['ctrl', 'l'] }
          },
          {
            action: 'type_text',
            parameters: { text: 'Leon' }
          },
          {
            action: 'press_key',
            parameters: { key: 'return' }
          }
        ]
      },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'start_session',
      'hotkey',
      'type_text',
      'press_key',
      'get_window_state'
    ])
    const typing = driver.callTool.mock.calls.find(([name]) => name === 'type_text')!
    expect(JSON.parse(String(typing[1]))).toMatchObject({
      target: { kind: 'window', pid: 42, window_id: 7 }, text: 'Leon'
    })
    expect(driver.setAgentCursorEnabled.mock.calls.map(([value]) => value.enabled)).toEqual([false, false])
    expect(driver.setAgentCursorEnabled.mock.invocationCallOrder[1])
      .toBeLessThan(driver.callTool.mock.invocationCallOrder.at(-1)!)
    expect(result).toMatchObject({
      success: true,
      output: {
        completed_action_count: 3,
        post_action_state: expect.any(Object),
        steps: [
          { action: 'hotkey', success: true },
          { action: 'type_text', success: true },
          { action: 'press_key', success: true }
        ]
      }
    })
  })

  it('validates semantic batch targets and captures only their final state', async () => {
    const manifest = readComputerUseManifest()
    const validate = new Ajv().compile(
      manifest.functions['perform_actions']!.parameters
    )
    const parameters = {
      steps: [14, 15, 24, 14, 15, 30].map((index) => ({
        action: 'click',
        parameters: {
          target: { kind: 'window', pid: 42, window_id: 7 },
          element_token: `s00000001:${index}`
        }
      }))
    }

    // Reproduce the rejected batch from the Calculator run: element selectors
    // belong beside the target, and the target must identify its kind.
    expect(validate({
      steps: [{
        action: 'click',
        parameters: {
          target: { pid: 42, window_id: 7, element_token: 's00000001:14' }
        }
      }]
    })).toBe(false)
    expect(validate(parameters)).toBe(true)

    const tokenActions = [
      'click',
      'scroll',
      'type_text',
      'press_key',
      'hotkey',
      'set_value'
    ]

    // Keep model-facing schema validation consistent for every token input.
    for (const action of tokenActions) {
      const tokenSchema = (
        manifest.functions[action]!.parameters['properties'] as Record<string, unknown>
      )['element_token'] as Record<string, unknown>
      const validateToken = new Ajv().compile(tokenSchema)

      expect(validateToken('s00000001:14')).toBe(true)
      expect(validateToken('invented-button')).toBe(false)
    }
    expect(validate({
      steps: [{
        action: 'click',
        parameters: {
          target: { kind: 'window', pid: 42, window_id: 7 },
          element_token: 'invented-button'
        }
      }]
    })).toBe(false)

    const driver = createDriver({
      text: '',
      images: [],
      structuredJson: '{"effect":"unverifiable"}',
      isError: false
    })
    driver.callTool.mockImplementation(async (action: string) => ({
      text: '',
      images: action === 'get_window_state'
        ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }]
        : [],
      structuredJson: '{"effect":"unverifiable"}',
      isError: false
    }))
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'perform_actions',
      parameters,
      profileName: PROFILE_NAME,
      conversationSessionId: 'semantic-button-sequence'
    })

    expect(result.success).toBe(true)
    expect(result.output['completed_action_count']).toBe(6)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'start_session',
      ...parameters.steps.map(() => 'click'),
      'get_window_state'
    ])
    const clicks = driver.callTool.mock.calls.filter(([name]) => name === 'click')
    expect(clicks.map(([, argumentsJson]) => JSON.parse(argumentsJson)))
      .toEqual(parameters.steps.map((step) => ({
        ...step.parameters,
        delivery_mode: 'foreground',
        session: expect.any(String)
      })))

    const artifacts = result.output['artifacts'] as Array<{ path: string }>
    await Promise.all(artifacts.map((artifact) =>
      fs.promises.rm(artifact.path, { force: true })
    ))
  })

  it('settles between batch actions without an intermediate capture', async () => {
    const successfulResult = {
      text: 'Done.',
      images: [],
      structuredJson: '{"effect":"confirmed"}',
      rawJson: '{}',
      isError: false,
      degraded: false
    }
    const driver = createDriver(successfulResult)
    driver.callTool.mockImplementation(async (action: string) => ({
      ...successfulResult,
      images: action === 'get_window_state'
        ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }] : []
    }))
    const runtime = new CuaRuntime(async () => driver as never)

    const result = await runtime.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'perform_actions',
      parameters: {
        steps: [
          {
            action: 'press_key',
            parameters: {
              pid: 42,
              window_id: 7,
              key: 'down',
              settle_ms: 1
            }
          },
          {
            action: 'press_key',
            parameters: { pid: 42, window_id: 7, key: 'return' }
          }
        ]
      },
      profileName: PROFILE_NAME,
      conversationSessionId: 'settled-sequence'
    })

    expect(result.success).toBe(true)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
      'press_key',
      'press_key',
      'get_window_state'
    ])
    expect(JSON.parse(driver.callTool.mock.calls[0]![1])).not.toHaveProperty(
      'settle_ms'
    )
  })

  it.each([false, true])('reuses field focus only until a focus-changing key (tab=%s)', async (tab) => {
    const observed = { text: '', images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }],
      structuredJson: '{"screenshot_width":1,"screenshot_height":1}', rawJson: '{}', isError: false, degraded: false }
    const driver = createDriver({ text: '', images: [], structuredJson: '{"effect":"confirmed"}', isError: false })
    driver.callTool.mockImplementation(async (name) => name === 'get_desktop_state' ? observed :
      { text: '', images: [], structuredJson: '{"effect":"confirmed"}', isError: false })
    const runtime = new CuaRuntime(async () => driver as never)
    const context = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME,
      conversationSessionId: 'single-field' }
    const observation = await runtime.execute({ ...context, functionName: 'get_desktop_state', parameters: {} })
    driver.callTool.mockClear()
    const target = { kind: 'desktop', display_id: 'primary' }
    const result = await runtime.execute({ ...context, functionName: 'perform_actions', parameters: { steps: [
      { action: 'click', parameters: { target, x: 0, y: 0 } },
      tab ? { action: 'press_key', parameters: { target, key: 'tab' } } :
        { action: 'hotkey', parameters: { target, keys: [process.platform === 'darwin' ? 'cmd' : 'ctrl', 'a'] } },
      { action: 'type_text', parameters: { target, x: 0, y: 0, text: '86.94' } }
    ] } })
    expect(result.success).toBe(!tab)
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual(tab ? [] :
      ['start_session', 'click', 'hotkey', 'type_text', 'get_desktop_state'])
    if (!tab) expect(JSON.parse(driver.callTool.mock.calls[3]![1])).toEqual({ target, text: '86.94' })
    for (const artifact of [...observation.output['artifacts'] as Array<{ path: string }>,
      ...(result.output['artifacts'] as Array<{ path: string }> || [])]) {
      await fs.promises.rm(artifact.path, { force: true })
    }
  })

  it.each(['click', 'type_text'])('requires a fresh observation between pixel-targeted %s actions', async (action) => {
    const driver = createDriver({})
    const provider = new CuaRuntime(
      async () => driver as never
    )

    const result = await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'perform_actions',
      parameters: {
        steps: [
          { action, parameters: { x: 10, y: 20, ...(action === 'type_text' ? { text: 'first' } : {}) } },
          { action, parameters: { x: 30, y: 40, ...(action === 'type_text' ? { text: 'second' } : {}) } }
        ]
      },
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    expect(result).toMatchObject({
      success: false,
      message: expect.stringContaining('at most one pixel-targeted click')
    })
    expect(driver.callTool).not.toHaveBeenCalled()
  })

  it('rejects an unsupported later batch action before delivering any input', async () => {
    const driver = createDriver({})
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'perform_actions',
      profileName: PROFILE_NAME,
      conversationSessionId: 'batch-actions',
      parameters: { steps: [
        { action: 'type_text', parameters: { pid: 42, window_id: 7, text: 'first' } },
        { action: 'launch_app', parameters: {} }
      ] }
    })
    expect(result.success).toBe(false)
    expect(driver.callTool).not.toHaveBeenCalled()
  })

  it.each([
    [
      'permission_denied',
      { status: 'refused', refusal: { code: 'permission_denied' } }
    ],
    ['delivery_failed', { success: true, effect: 'partial' }],
    [
      'delivery_failed',
      {
        success: false,
        effect: 'unverifiable',
        escalation: { reason: 'delivery_failed' }
      }
    ],
    [
      'delivery_failed',
      {
        code: 'delivery_failed',
        effect: 'unverifiable',
        escalation: { reason: 'delivery_failed' }
      }
    ]
  ])('stops before the next input when the driver reports %s', async (code, payload) => {
    const driver = createDriver({ images: [], text: '', isError: false,
      structuredJson: JSON.stringify(payload) })
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'perform_actions',
      profileName: PROFILE_NAME,
      conversationSessionId: 'batch-actions',
      parameters: { steps: [
        { action: 'type_text', parameters: { pid: 42, window_id: 7, text: 'first' } },
        { action: 'press_key', parameters: { pid: 42, window_id: 7, key: 'return' } }
      ] }
    })
    expect(result.output).toMatchObject({ completed_action_count: 0,
      error_code: code,
      steps: [{ action: 'type_text', success: false, error_code: code }] })
    expect(driver.callTool).toHaveBeenCalledTimes(1)
  })

  it('finishes a batch with one final observation when background typing is unverified', async () => {
    const driver = createDriver({ images: [], text: '', isError: false,
      structuredJson: JSON.stringify({ effect: 'unverifiable' }) })
    driver.callTool.mockImplementation(async (action: string) => ({
      images: action === 'get_window_state'
        ? [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }] : [],
      text: '', isError: false, structuredJson: JSON.stringify({
        effect: 'unverifiable',
        ...(action === 'type_text' ? {
          delivery: { mode: 'background' },
          route: 'synthetic_events',
          escalation: { reason: 'delivery_failed', target: 'foreground' }
        } : {})
      })
    }))
    const provider = new CuaRuntime(async () => driver as never)
    const result = await provider.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'perform_actions',
      profileName: PROFILE_NAME,
      conversationSessionId: 'batch-observation',
      parameters: { capture_after: true, steps: [
        {
          action: 'type_text',
          parameters: {
            target: { kind: 'window', pid: 42, window_id: 7 },
            text: '43*9='
          }
        },
        {
          action: 'press_key',
          parameters: {
            target: { kind: 'window', pid: 42, window_id: 7 },
            key: 'escape'
          }
        }
      ] }
    })
    expect(result.success).toBe(true)
    expect(result.output).toMatchObject({
      completed_action_count: 2,
      recovery: expect.stringContaining('does not mean failure'),
      next_step: expect.stringContaining('post-action state'),
      steps: [
        {
          action: 'type_text',
          success: true,
          result: { effect: 'unverifiable' }
        },
        {
          action: 'press_key',
          success: true,
          result: { effect: 'unverifiable' }
        }
      ]
    })
    expect(result.output).not.toHaveProperty('steps.0.recovery')
    expect(result.output).not.toHaveProperty('steps.1.recovery')
    expect(result.output['error_code']).toBeUndefined()
    expect(driver.callTool.mock.calls.map(([action]) => action)
      .filter((action) => action !== 'start_session'))
      .toEqual(['type_text', 'press_key', 'get_window_state'])
    expect(result.output['recovery']).not.toContain('expose the target')
  })

  it.each([{ launchWindows: [] }, { launchWindows: [{ pid: 42, window_id: 1_069_285_376 }] }])('resolves launcher windows $launchWindows through the control backend', async ({ launchWindows }) => {
    vi.useFakeTimers()
    const driver = createDriver({})
    let windowObservationCount = 0
    driver.callTool.mockImplementation((action: string) => {
      if (action === 'launch_app') {
        return Promise.resolve({
          text: 'Application process started.',
          images: [],
          structuredJson: JSON.stringify({
            name: 'Example Editor',
            pid: 42,
            windows: launchWindows
          }),
          rawJson: '{}',
          isError: false,
          degraded: false
        })
      }

      windowObservationCount += 1
      return Promise.resolve({
        text: 'Windows observed.',
        images: [],
        structuredJson: JSON.stringify({
          windows:
            windowObservationCount === 1
              ? []
              : [
                  {
                    app_name: 'Example Editor',
                    pid: 42,
                    window_id: 7,
                    is_on_screen: true
                  }
                ]
        }),
        rawJson: '{}',
        isError: false,
        degraded: false
      })
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    try {
      const execution = provider.execute({
        toolkitId: 'computer_use',
        toolId: 'cua',
        functionName: 'launch_app',
        parameters: { name: 'Example Editor' },
        profileName: PROFILE_NAME,
        conversationSessionId: 'session-1'
      })
      await vi.runAllTimersAsync()
      const result = await execution

      expect(result).toMatchObject({
        success: true,
        output: {
          result: {
            window_ready: true,
            windows: [{ pid: 42, window_id: 7 }]
          }
        }
      })
      expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual([
        'list_windows',
        'launch_app',
        'list_windows'
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects an unrelated window reported for an application launch', async () => {
    vi.useFakeTimers()
    const driver = createDriver({})
    const terminalWindow = {
      app_name: 'Terminal',
      pid: 10,
      window_id: 1,
      title: 'Working',
      is_on_screen: true
    }
    driver.callTool.mockImplementation((action: string) =>
      Promise.resolve({
        text: action === 'launch_app'
          ? 'Application process started.'
          : 'Windows observed.',
        images: [],
        structuredJson: JSON.stringify(
          action === 'launch_app'
            ? {
                name: 'Calculator',
                pid: 42,
                windows: [{ ...terminalWindow, title: 'Still working' }]
              }
            : { windows: [terminalWindow] }
        ),
        rawJson: '{}',
        isError: false,
        degraded: false
      })
    )
    const provider = new CuaRuntime(
      async () => driver as never
    )

    try {
      const execution = provider.execute({
        toolkitId: 'computer_use',
        toolId: 'cua',
        functionName: 'launch_app',
        parameters: { name: 'Calculator' },
        profileName: PROFILE_NAME,
        conversationSessionId: 'session-1'
      })
      await vi.runAllTimersAsync()
      const result = await execution

      expect(result).toMatchObject({
        success: false,
        output: {
          result: { window_ready: false, windows: expect.any(Array) }
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { urls: ['https://example.com'] },
    { launch_path: '/usr/bin/browser-stable', additional_arguments: ['https://example.com'] }
  ])('resolves a URL launch into an existing browser: %j', async (parameters) => {
    vi.useFakeTimers()
    const driver = createDriver({})
    const beforeWindows = [
      {
        app_name: 'Terminal',
        pid: 10,
        window_id: 1,
        title: 'Working',
        z_index: 2,
        is_on_screen: true
      },
      {
        app_name: 'Web Browser',
        pid: 20,
        window_id: 2,
        title: 'Previous page',
        z_index: 3,
        is_on_screen: true
      }
    ]
    let listCount = 0
    driver.callTool.mockImplementation((action: string) => {
      if (action === 'launch_app') {
        return Promise.resolve({
          text: 'URL opened.',
          images: [],
          structuredJson: JSON.stringify({
            name: 'OS URL handler',
            pid: 99,
            windows: []
          }),
          rawJson: '{}',
          isError: false,
          degraded: false
        })
      }

      listCount += 1
      return Promise.resolve({
        text: 'Windows observed.',
        images: [],
        structuredJson: JSON.stringify({
          windows: listCount === 1
            ? beforeWindows
            : [
                { ...beforeWindows[0], title: 'Still working' },
                { ...beforeWindows[1], title: 'Requested page' }
              ]
        }),
        rawJson: '{}',
        isError: false,
        degraded: false
      })
    })
    const provider = new CuaRuntime(
      async () => driver as never
    )

    try {
      const execution = provider.execute({
        toolkitId: 'computer_use',
        toolId: 'cua',
        functionName: 'launch_app',
        parameters,
        profileName: PROFILE_NAME,
        conversationSessionId: 'session-1'
      })
      await vi.runAllTimersAsync()
      const result = await execution

      expect(result).toMatchObject({
        success: true,
        output: {
          result: {
            window_ready: true,
            pid: 20,
            windows: [{ window_id: 2, title: 'Requested page' }]
          }
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['foreground', 'activation_failed'])('activates the exact window before a context-menu click (%s)', async (mode) => {
    const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
    const nativeCall = driver.callTool.getMockImplementation()!
    driver.callTool.mockImplementation(async (action: string, args: string) => {
      if (action === 'bring_to_front' && mode === 'activation_failed') {
        return { images: [], text: 'Activation unavailable', isError: true }
      }
      if (action === 'get_desktop_state') {
        return { images: [{ dataBase64: 'aW1hZ2U=', mimeType: 'image/png' }], text: '',
          structuredJson: JSON.stringify({ screenshot_width: 800, screenshot_height: 200 }), isError: false }
      }
      return nativeCall(action, args)
    })
    const provider = new CuaRuntime(async () => driver as never)
    try {
      const result = await provider.execute({
        toolkitId: 'computer_use', toolId: 'cua', functionName: 'click',
        parameters: { target: { kind: 'window', pid: 42, window_id: 7 }, element_token: 'element-1',
          button: 'right' },
        profileName: PROFILE_NAME, conversationSessionId: 'menu-focus'
      })
      const actions = driver.callTool.mock.calls.map(([action]) => action).filter((action) => action !== 'start_session')
      expect(actions).toEqual(mode === 'activation_failed'
        ? ['bring_to_front'] : ['bring_to_front', 'click', 'get_desktop_state'])
      expect(result.success).toBe(mode !== 'activation_failed')
    } finally {
      await provider.dispose()
    }
  })

  it('omits legacy delivery overrides for actions without a delivery selector', async () => {
    const driver = createDriver({ text: '', images: [], structuredJson: '{}', isError: false })
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [{ name: 'click', inputSchema: { properties: {} } }] }))
    const runtime = new CuaRuntime(async () => driver as never)
    const result = await runtime.execute({
      toolkitId: 'computer_use', toolId: 'cua', functionName: 'click',
      parameters: { pid: 42, window_id: 7, element_token: 'element-1', delivery_mode: 'background', capture_after: false },
      profileName: PROFILE_NAME, conversationSessionId: 'legacy-delivery'
    })
    expect(result.success, result.message).toBe(true)
    const click = driver.callTool.mock.calls.find(([name]) => name === 'click')!
    expect(JSON.parse(click[1])).not.toHaveProperty('delivery_mode')
    await runtime.dispose()
  })

  it.each([true, false])('ignores legacy background settings and respects overlay enabled=%s', async (enabled) => {
    const driver = createDriver({
      text: 'Clicked.',
      images: [],
      structuredJson: '{}',
      rawJson: '{}',
      isError: false,
      degraded: false
    })
    const provider = new CuaRuntime(async () => driver as never)

    await provider.execute({
      toolkitId: 'computer_use',
      toolId: 'cua',
      functionName: 'click',
      parameters: { pid: 42, window_id: 7, element_token: 'element-1', delivery_mode: 'background' },
      getSettings: () => ({ interaction_mode: 'background', activity_overlay: { enabled } }),
      profileName: PROFILE_NAME,
      conversationSessionId: 'session-1'
    })

    const sessionInput = JSON.parse(driver.callTool.mock.calls[0]![1]) as {
      session: string
    }
    expect(driver.callTool.mock.calls[1]).toEqual([
      'click',
      JSON.stringify({
        pid: 42,
        window_id: 7,
        element_token: 'element-1',
        delivery_mode: 'foreground',
        session: sessionInput.session
      })
    ])
    expect(driver.setAgentCursorEnabled).toHaveBeenNthCalledWith(1, {
      session: sessionInput.session,
      enabled
    })
    expect(driver.setAgentCursorEnabled).toHaveBeenLastCalledWith({ session: sessionInput.session, enabled: false })
    await provider.dispose()
  })


  it.each([
    'browser_prepare', 'get_browser_state', 'browser_navigate', 'browser_click',
    'browser_type', 'browser_pointer', 'browser_dialog', 'browser_set_input_files'
  ])(
    'rejects removed browser action %s before loading Cua, even with legacy permission', async (functionName) => {
      const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
      const factory = vi.fn(async () => driver as never)
      const provider = new CuaRuntime(factory)
      const input = {
        toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME,
        conversationSessionId: 'removed-browser-action',
        functionName, parameters: {},
        getSettings: (): Record<string, unknown> => ({
          browser_inspection: { allow_existing_profile: true }
        })
      }

      expect(readComputerUseManifest().functions).not.toHaveProperty(functionName)
      expect(CuaTool.prototype).not.toHaveProperty(functionName)
      try {
        expect(await provider.execute(input)).toMatchObject({
          success: false, message: 'The requested computer-use action is not supported.'
        })
        expect(factory).not.toHaveBeenCalled()

        // Batches must not provide an alternate route to a removed function.
        const batch = await provider.execute({ ...input, functionName: 'perform_actions',
          parameters: { steps: [{ action: functionName, parameters: {} }] } })
        expect(batch.success).toBe(false)
        expect(factory).not.toHaveBeenCalled()

        // A rejected browser call must not disable native OS-dialog controls.
        const native = await provider.execute({ ...input, functionName: 'list_windows' })
        expect(native.success).toBe(true)
        expect(driver.callTool.mock.calls.map(([action]) => action)).toEqual(['list_windows'])
      } finally {
        await provider.dispose()
      }
    }
  )
})

describe('native input contracts', () => {
  const target = { kind: 'window', pid: 42, window_id: 7 }
  const input = { toolkitId: 'computer_use', toolId: 'cua', profileName: PROFILE_NAME,
    conversationSessionId: 'batch', functionName: 'act' }

  it('normalizes modifier keys per action and rejects a conflict before sending the prefix', async () => {
    const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
    const runtime = new CuaRuntime(async () => driver as never)
    const steps = [
      { action: 'click', parameters: { element_token: 's00000001:1', modifiers: ['cmd'] } },
      { action: 'press_key', parameters: { key: 'a', modifier: ['shift'] } }
    ]
    const conflict = { action: 'press_key', parameters: { key: 'v', modifiers: ['cmd'], modifier: ['shift'] } }
    const rejected = await runtime.execute({ ...input, parameters: { target, steps: [...steps, conflict] } })
    expect(rejected.success).toBe(false)
    expect(driver.callTool).not.toHaveBeenCalled()
    const receipt = await runtime.execute({ ...input, parameters: { target, steps, capture_after: false } })
    expect(receipt.success).toBe(true)
    const calls = driver.callTool.mock.calls.map(([tool, raw]) => [tool, JSON.parse(raw)])
    expect(calls).toEqual([
      ['start_session', expect.anything()],
      ['click', { target, element_token: 's00000001:1', modifier: ['cmd'], delivery_mode: 'foreground', session: expect.any(String) }],
      ['press_key', { target, key: 'a', modifiers: ['shift'] }]
    ])
  })

  it('routes an explicit semantic double click without passing pixel count or the target wrapper', async () => {
    const driver = createDriver({ images: [], text: '', structuredJson: '{}', isError: false })
    const runtime = new CuaRuntime(async () => driver as never)
    const parameters = { target, count: 2, element_token: 's00000001:1', capture_after: false }
    await runtime.execute({ ...input, functionName: 'click', parameters })
    const [name, raw] = driver.callTool.mock.calls.at(-1)!
    expect(name).toBe('double_click')
    expect(JSON.parse(raw)).toEqual({ pid: 42, window_id: 7, element_token: parameters.element_token,
      delivery_mode: 'foreground', session: expect.any(String) })
  })

  it.runIf(process.platform === 'darwin')('resolves a positive ID in an uncut projection and uses its menu action and revision', async () => {
    const driver = createDriver({})
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [
      { name: 'click', inputSchema: { properties: { ui_tree_revision: {}, action: {} } } }
    ] }))
    driver.callTool.mockImplementation(async (action) => ({
      text: '', images: [], isError: false,
      structuredJson: JSON.stringify(action === 'get_window_state' ? {
        ...target, snapshot_id: 's00000001', ui_tree_revision: 42, elements_complete: false, truncated: false,
        total_element_count: 1, returned_element_count: 1,
        elements: [{ label: 'Options', automation_id: 'more', element_token: 's00000001:1', actions: ['AXShowMenu'] }]
      } : {})
    }))
    const runtime = new CuaRuntime(async () => driver as never)
    const steps = [{ action: 'click', parameters: { name: 'Options', automation_id: 'more', button: 'right' } }]
    const receipt = await runtime.execute({ ...input, parameters: { target, steps, capture_after: false } })
    expect(receipt.success).toBe(true)
    const [action, raw] = driver.callTool.mock.calls.at(-1)!
    expect(action).toBe('click')
    expect(JSON.parse(raw)).toMatchObject({ target, element_token: 's00000001:1', ui_tree_revision: 42, button: 'right' })
  })

  it.runIf(process.platform === 'darwin')('keeps delivered steps when a native batch stops and never replays the suffix', async () => {
    const driver = createDriver({ images: [], text: 'Stopped', isError: true, structuredJson: JSON.stringify({
      ok: false, steps: [{ index: 0, tool: 'press_key', ok: true }, { index: 1, tool: 'press_key', ok: false }]
    }) })
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [
      { name: 'run_steps', inputSchema: { properties: { delivery_mode: {} } } }
    ] }))
    const runtime = new CuaRuntime(async () => driver as never)
    const steps = [{ key: 'tab' }, { key: 'tab' }, { key: 'return' }]
    const result = await runtime.execute({ ...input, parameters: { target, steps } })
    expect(result.success).toBe(false)
    expect(result.output).toMatchObject({ completed_action_count: 1, planned_action_count: 3,
      steps: [{ success: true }, { success: false }] })
    expect(driver.callTool.mock.calls.map(([name]) => name)).toEqual(['run_steps', 'get_window_state'])
  })

  it.runIf(process.platform === 'darwin')('selects missing peers only and requires the full selection on readback', async () => {
    const driver = createDriver({})
    driver.listToolsJson.mockResolvedValue(JSON.stringify({ tools: [
      { name: 'run_steps', inputSchema: { properties: { delivery_mode: {} } } }
    ] }))
    let selected = false
    const sent: unknown[] = []
    driver.callTool.mockImplementation(async (action, raw) => {
      const row = (index: number, label: string, active: boolean): Record<string, unknown> => ({
        role: 'AXRow', element_token: `s00000001:${index}`, element_index: index,
        parent_index: 0, label, selected: active
      })
      let result: Record<string, unknown>
      if (action === 'list_windows') result = { windows: [{ ...target, is_on_screen: true }] }
      else if (action === 'get_window_state') {
        result = { ...target, elements_complete: false, snapshot_id: 's00000001', truncated: false,
          total_element_count: 3, returned_element_count: 3, elements: [
            row(1, 'North', true), row(2, 'East', false), row(3, 'West', selected)
          ] }
      } else {
        expect(action).toBe('run_steps')
        sent.push(JSON.parse(raw).steps)
        result = { ok: true, steps: [{ index: 0, tool: 'click', ok: true }] }
      }
      return { images: [], text: '', structuredJson: JSON.stringify(result), isError: false, degraded: false }
    })
    const runtime = new CuaRuntime(async () => driver as never)
    const request = { ...input, parameters: { target, select: ['North', 'West'], capture_after: false } }
    const failed = await runtime.execute(request)
    expect(failed.success).toBe(false)
    expect(failed.message).toContain('selection did not match')
    selected = true
    const verified = await runtime.execute(request)
    expect(verified.output).toMatchObject({ completed_action_count: 0, verified: true })
    expect(sent).toEqual([[{ tool: 'click', args: { element_token: 's00000001:3', modifier: ['cmd'] } }]])
  })
})
