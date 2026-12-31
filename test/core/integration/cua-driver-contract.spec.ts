import fs from 'node:fs/promises'

import { expect, it } from 'vitest'

import { getActiveProfileName } from '@/core/profile-runtime/profile-context'
import { createCuaDriverAdapter } from '@@/tools/computer_use/cua/src/nodejs/lib/cua/cua-driver-adapter'
import { CuaDesktopSetupState } from '@@/tools/computer_use/cua/src/nodejs/lib/cua/cua-desktop-setup'
import { COMPUTER_USE_DRAG_ELEMENTS_NAME, COMPUTER_USE_OPEN_APP_NAME, COMPUTER_USE_WINDOW_BATCHES } from '@@/tools/computer_use/cua/src/nodejs/lib/action-contract'

it('keeps native Cua action arguments compatible with the installed driver', async () => {
  const manifest = JSON.parse(
    await fs.readFile('tools/computer_use/cua/tool.json', 'utf8')
  )
  const driver = await createCuaDriverAdapter({
    toolkitId: 'computer_use',
    toolId: 'cua',
    functionName: 'health_report',
    parameters: {},
    profileName: getActiveProfileName(),
    conversationSessionId: 'cua-driver-contract'
  }, { ensure: async () => CuaDesktopSetupState.Ready } as never)

  try {
    // Catalog inspection sends no desktop input and needs no OS grants.
    const catalog = JSON.parse(await driver.listToolsJson())
    const hostParameters: Record<string, string[]> = {
      list_apps: ['query', 'queries'],
      // The host maps observed macOS .app paths to the native name argument.
      launch_app: process.platform === 'darwin' ? ['launch_path'] : [],
      get_window_state: ['settle_ms'],
      get_desktop_state: ['settle_ms'],
      bring_to_front: ['capture_after'],
      invoke_menu: ['wait_for_title'],
      hover: ['capture_after', 'settle_ms'],
      click: ['capture_after', 'settle_ms', ...(process.platform === 'linux' ? ['action'] : [])],
      drag: ['capture_after', 'settle_ms'],
      scroll: ['capture_after', 'settle_ms'],
      type_text: ['capture_after', 'settle_ms', 'mode', 'method'],
      press_key: ['capture_after', 'settle_ms'],
      hotkey: ['keys', 'capture_after', 'settle_ms']
    }
    for (const name of Object.keys(manifest.functions)) {
      if (name === 'zoom' || name === COMPUTER_USE_DRAG_ELEMENTS_NAME || COMPUTER_USE_WINDOW_BATCHES.includes(name) || name === 'perform_actions' || name === 'act' || name === 'copy_text' || name === 'observe' || name === COMPUTER_USE_OPEN_APP_NAME) {
        continue
      }

      const definition = manifest.functions[name]
      const localParameters = hostParameters[name] ?? []
      const native = catalog.tools.find(
        (tool: { name: string }) => tool.name === (name === 'hotkey' ? 'press_key' : name)
      )
      expect(native, name).toBeDefined()
      for (const parameter of Object.keys(definition.parameters.properties)) {
        if (!localParameters.includes(parameter)) {
          expect(native.inputSchema.properties, `${name}.${parameter}`)
            .toHaveProperty(parameter)
        }
      }

      const token = definition.parameters.properties.element_token
      if (token) {
        expect(token.pattern, `${name}.element_token.pattern`)
          .toBe(native.inputSchema.properties.element_token.pattern)
      }
    }
    expect(manifest.functions.click.parameters.properties).not.toHaveProperty('element_index')
    expect(manifest.functions.click.parameters.properties).not.toHaveProperty('snapshot_id')
    const keyboard = catalog.tools.find((tool: { name: string }) => tool.name === 'press_key')
    expect(keyboard.inputSchema.properties).toHaveProperty('modifiers')
    const click = catalog.tools.find((tool: { name: string }) => tool.name === 'click')
    const batchToken = manifest.functions.perform_actions.parameters.properties
      .steps.items.properties.parameters.properties.element_token
    expect(batchToken.pattern).toBe(click.inputSchema.properties.element_token.pattern)
  } finally {
    await driver.shutdown()
    driver.uniffiDestroy()
  }
})
