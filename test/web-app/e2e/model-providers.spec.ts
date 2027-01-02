import { test, expect, finishFiniteAnimations } from './fixtures'

test('an unconnected model opens its provider without changing the draft or default', async ({ page, ui }) => {
  const current = { ...ui.models.providers[0]!, connected: true, inUse: true }
  const other = { id: 'anthropic', label: 'Anthropic', connected: false, managed: false,
    models: [{ ...current.models[0]!, label: 'Claude', model: 'claude' }] }
  ui.models.providers = [current, other]
  await page.route('**/api/v1/model-providers', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { suggestions: [], localModels: [] } })
    }
    if (route.request().postDataJSON().key === 'invalid-key') {
      return route.fulfill({ status: 422, json: { message: 'I couldn’t access this model.' } })
    }
    expect(route.request().postDataJSON()).toEqual({ action: 'key', provider: other.id, model: 'claude', key: 'fixture-key' })
    other.connected = true
    other.managed = true
    return route.fulfill({ json: { connected: { provider: other.id, name: 'Claude' } } })
  })
  await page.goto('./')
  const composer = page.getByRole('textbox', { name: 'Message Leon' })
  await composer.fill('Keep this draft')
  await page.getByRole('button', { name: /Choose model, current: OpenAI/ }).click()
  const list = page.getByRole('listbox', { name: 'Models and providers' })
  await expect(list.getByRole('option')).toHaveText(['OpenAI', 'Anthropic'])
  await list.getByRole('option', { name: 'Anthropic' }).click()
  await expect(page).toHaveURL(/settings\/models\/anthropic$/)
  await expect(page.getByRole('heading', { name: 'Anthropic provider' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Authentication method' })).toHaveCount(0)
  const keyRow = page.getByRole('group', { name: 'API key', exact: true })
  const input = keyRow.getByLabel('API key', { exact: true })
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const field = (await input.locator('..').boundingBox())!
  const submit = keyRow.getByRole('button', { name: 'Connect', exact: true })
  const connect = (await submit.boundingBox())!
  await expect(submit).toHaveText('')
  await expect(submit.locator('svg')).toBeVisible()
  expect(connect.width).toEqual(connect.height)
  expect(field.width).toBeLessThanOrEqual(224)
  expect(connect.height).toBeGreaterThanOrEqual(24)
  await input.fill('invalid-key')
  await input.press('Enter')
  const notifications = page.getByRole('region', { name: 'Notifications' })
  const error = notifications.getByRole('article').filter({ hasText: 'I couldn’t access this model.' })
  await expect(error).toHaveCount(1)
  await finishFiniteAnimations(notifications)
  const initial = (await error.boundingBox())!
  expect(initial.height).toBe(96)
  await expect(settings.getByRole('alert')).toHaveCount(0)
  await expect(input).toHaveValue('')
  await input.fill('fixture-key')
  await submit.click()
  const success = notifications.getByRole('article').filter({ hasText: 'Anthropic API key verified' })
  await expect(success).toHaveText('Anthropic API key verified')
  await finishFiniteAnimations(notifications)
  const compact = (await success.boundingBox())!
  const behind = (await error.boundingBox())!
  expect(compact.height).toBeLessThan(96)
  expect(compact.y).toBe(initial.y)
  expect(behind.y - compact.y).toBeCloseTo(16)
  expect(behind.height / compact.height).toBeCloseTo(behind.width / compact.width)
  expect(behind.y + behind.height).toBeGreaterThan(compact.y + compact.height)
  await success.hover()
  await finishFiniteAnimations(notifications)
  const expanded = (await error.boundingBox())!
  expect(expanded.height).toBe(96)
  expect(expanded.y - compact.y - compact.height).toBeCloseTo(8)
  await error.hover()
  await page.mouse.move(0, 0)
  await finishFiniteAnimations(notifications)
  expect(await error.boundingBox()).toEqual(behind)
  await success.getByRole('button', { name: 'Close notification' }).click()
  await expect(success).toHaveCount(0)
  await finishFiniteAnimations(notifications)
  expect(await error.boundingBox()).toEqual(initial)
  await expect(keyRow.getByText('Connected')).toBeVisible()
  await expect(input).toHaveValue('')
  await settings.getByRole('button', { name: 'Back to model providers' }).click()
  const row = settings.getByRole('button', { name: 'Anthropic', exact: true })
  await expect(row.getByText('Connected')).toBeVisible()
  await expect(settings.getByRole('button', { name: /Choose model, current: OpenAI/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await expect(composer).toHaveText('Keep this draft')
  await page.getByRole('button', { name: /Choose model, current: OpenAI/ }).click()
  await list.getByRole('option', { name: 'Anthropic' }).click()
  await expect(page.getByRole('option', { name: 'Claude' })).toBeVisible()
})

test('refreshes llama.cpp choices without offering a deleted chat model', async ({ page, ui }) => {
  const option = ui.models.providers[0]!.models[0]!
  const oldModel = { ...option, model: 'Old.gguf', label: 'Old' }
  const local = { id: 'llamacpp', label: 'llama.cpp', connected: true, modelDirectory: '/models/llm', models: [oldModel] }
  ui.models.providers = [...ui.models.providers, local]
  ui.models.selection = { ...ui.models.selection, provider: local.id, model: oldModel.model, target: 'llamacpp/Old.gguf' }
  await page.goto('./')
  const selector = page.getByRole('button', { name: /Choose model, current: llama.cpp/ })
  await expect(selector).toBeVisible()
  local.models = [{ ...option, model: 'New.gguf', label: 'New' }]
  await selector.click()
  await page.getByRole('option', { name: local.label, exact: true }).click()
  await expect(page.getByRole('listbox', { name: local.label }).getByRole('option')).toHaveText(['New'])
  await page.getByRole('option', { name: 'New', exact: true }).click()
  await expect(selector).toHaveText('New')
})

for (const theme of ['light', 'dark']) {
  test(`configures llama.cpp independently of the read-only model list and default selector in ${theme} mode`, async ({ page, ui }) => {
    await page.addInitScript((value) => localStorage.setItem('leon.web-app.theme', value), theme)
    const directory = theme === 'dark'
      ? String.raw`C:\Users\Owner\Documents\Local models\Leon\models\llm`
      : '/Users/owner/Library/Application Support/Leon/models/llm'
    const names = ['Local-Q4.gguf', 'A-very-long-local-model-name-with-a-precision-suffix-Q8_0.gguf']
    const available = names.map((model, index) => ({
      ...ui.models.providers[0]!.models[0]!, model, label: model, sizeBytes: (index + 1) * 4_500_000_000
    }))
    const local = { id: 'llamacpp', label: 'llama.cpp', connected: true, modelDirectory: directory, models: available }
    ui.models.providers = [...ui.models.providers, local]
    await page.route('**/api/v1/sessions/models', (route) => {
      if (route.request().method() === 'PATCH') {
        expect(route.request().postDataJSON()).toEqual({ provider: local.id, model: names[1] })
        ui.models.selection = { ...ui.models.selection, provider: local.id, model: names[1]!, target: `${local.id}/${names[1]}` }
      }
      return route.fulfill({ json: ui.models })
    })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async (text: string) => { sessionStorage.setItem('copiedPath', text) }
      } })
    })
    let settings = { base_url: 'http://127.0.0.1:8080/v1', vision_enabled: true, kv_cache_type: 'q8_0' }
    await page.route('**/api/v1/model-providers/llamacpp', (route) => {
      if (route.request().method() === 'PUT') {
        settings = route.request().postDataJSON()
      }
      return route.fulfill({ json: settings })
    })
    await page.goto('settings/models/llamacpp')
    const configuration = page.getByRole('region', { name: 'llama.cpp provider' })
    const apply = configuration.getByRole('button', { name: 'Apply changes' })
    const context = configuration.getByRole('spinbutton', { name: 'Context size' })
    const reserve = configuration.getByRole('spinbutton', { name: 'Memory reserve' })
    await expect(apply).toBeDisabled()
    await expect(context).toHaveAttribute('placeholder', 'Auto')
    const section = page.getByRole('region', { name: 'Installed models' })
    const copy = section.getByRole('button', { name: 'Copy folder path' })
    await expect(copy).toHaveText(directory)
    const first = section.getByRole('group', { name: names[0]!, exact: true })
    const second = section.getByRole('group', { name: names[1]!, exact: true })
    await expect(first).toContainText('4.5 GB')
    await expect(second).toContainText('9 GB')
    await expect(section.getByRole('button')).toHaveCount(1)
    await page.screenshot({ path: `/tmp/leon-local-list-${theme}.png` })
    await configuration.getByRole('switch', { name: 'Vision' }).click()
    await configuration.getByRole('radio', { name: 'Q4' }).check()
    await configuration.getByRole('textbox', { name: 'Base URL' }).fill('http://localhost:8081/v1')
    await reserve.fill('1024')
    await context.fill('0')
    await apply.click()
    await expect(context).toBeFocused()
    expect(settings.vision_enabled).toBe(true)
    await context.fill('32768')
    await apply.click()
    await expect(apply).toBeDisabled()
    expect(settings).toEqual({
      base_url: 'http://localhost:8081/v1', vision_enabled: false, kv_cache_type: 'q4_0',
      context_size: 32_768, memory_reserve_mib: 1_024
    })
    await expect(page.locator('.toast-success')).toContainText('llama.cpp settings saved')
    await context.clear()
    await reserve.clear()
    await apply.click()
    await expect(apply).toBeDisabled()
    expect(settings).not.toHaveProperty('context_size')
    expect(settings).not.toHaveProperty('memory_reserve_mib')
    await copy.click()
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('copiedPath'))).toBe(directory)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(second).toBeVisible()
    await apply.scrollIntoViewIfNeeded()
    expect(await configuration.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: `/tmp/leon-local-mobile-${theme}.png` })
    await second.click()
    await page.getByRole('button', { name: 'Back to model providers' }).click()
    const defaults = page.getByRole('region', { name: 'Default model' })
    await defaults.getByRole('button', { name: /current: OpenAI/ }).click()
    await page.getByRole('option', { name: local.label, exact: true }).click()
    await page.getByRole('option', { name: names[1]!, exact: true }).click()
    await expect(defaults.getByRole('button', { name: /current: llama.cpp/ })).toBeEnabled()
    await expect(page.getByText('Default model updated', { exact: true })).toHaveCount(0)

    local.models = []
    await page.getByRole('button', { name: 'llama.cpp', exact: true }).click()
    await expect(section.getByText('No models found')).toBeVisible()
    await expect(first).toHaveCount(0)
    await expect(copy).toHaveText(directory)
  })

  test(`protects the active provider and confirms API key reset in ${theme} mode`, async ({ page, ui }) => {
    await page.addInitScript((value) => localStorage.setItem('leon.web-app.theme', value), theme)
    if (theme === 'dark') {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ reducedMotion: 'reduce' })
    }
    const current = { ...ui.models.providers[0]!, connected: true, managed: true, inUse: true }
    const other = { id: 'anthropic', label: 'Anthropic', connected: true, managed: true, inUse: false,
      models: [{ ...current.models[0]!, label: 'Claude', model: 'claude' }] }
    if (theme === 'dark') {
      current.models = [{ ...current.models[0]!, label: 'A model with a long name and a precision suffix' }]
    }
    ui.models.providers = [current, other, ...[
      ['groq', 'Groq'], ['openrouter', 'OpenRouter'], ['deepseek', 'DeepSeek'],
      ['moonshotai', 'MoonShot AI'], ['huggingface', 'Hugging Face'], ['mistral', 'Mistral']
    ].map(([id, label]) => ({ id: id!, label: label!, connected: false, models: [] }))]
    await page.route('**/api/v1/sessions/models', (route) => {
      if (route.request().method() === 'PATCH') {
        expect(route.request().postDataJSON()).toEqual({ provider: other.id, model: 'claude' })
        current.inUse = false
        other.inUse = true
        ui.models.selection = { ...ui.models.selection, provider: other.id, model: 'claude', target: 'anthropic/claude' }
      }
      return route.fulfill({ json: ui.models })
    })
    let resets = 0
    await page.route('**/api/v1/model-providers', (route) => route.fulfill({ json: { suggestions: [], localModels: [] } }))
    await page.route('**/api/v1/model-providers/openai', (route) => {
      expect(route.request().method()).toBe('DELETE')
      resets++
      current.connected = false
      current.managed = false
      return route.fulfill({ json: {} })
    })
    await page.goto('settings/models')
    await expect(page.getByRole('button', { name: 'Anthropic', exact: true })).toBeVisible()
    const statuses = page.getByRole('button', { name: 'OpenAI', exact: true })
    await expect(statuses.getByText('Default', { exact: true })).toBeVisible()
    await expect(statuses.getByText('Connected', { exact: true })).toBeVisible()
    const region = page.getByRole('region', { name: 'Default model', exact: true })
    expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: `/tmp/leon-providers-${theme}.png` })
    const reset = page.getByRole('group', { name: 'Reset credentials' }).getByRole('button', { name: 'Reset' })
    await statuses.click()
    await expect(reset).toBeDisabled()
    await expect(page.getByText(/Choose a different default provider/)).toBeVisible()
    await page.getByRole('button', { name: 'Back to model providers' }).click()
    const anthropic = page.getByRole('button', { name: 'Anthropic', exact: true })
    await anthropic.press('Enter')
    const key = page.getByRole('group', { name: 'API key', exact: true })
    await expect(key.getByText('Connected')).toBeVisible()
    await expect(key.getByLabel('API key', { exact: true })).toHaveValue('')
    await page.getByRole('button', { name: 'Back to model providers' }).click()
    await region.getByRole('button', { name: /Choose model, current: OpenAI/ }).click()
    await page.getByRole('option', { name: 'Anthropic' }).click()
    await page.getByRole('option', { name: 'Claude' }).click()
    await expect(region.getByRole('button', { name: /Choose model, current: Anthropic/ })).toBeVisible()
    await page.getByRole('button', { name: 'OpenAI', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Reset OpenAI credentials?' })
    await reset.click()
    await expect(dialog).toBeVisible()
    if (theme === 'light') {
      expect((await dialog.boundingBox())!.y).toBeCloseTo(112, 0)
    }
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    expect(resets).toBe(0)
    await expect(key.getByText('Connected')).toBeVisible()
    await reset.click()
    await dialog.getByRole('button', { name: 'Reset' }).click()
    await expect(statuses).toBeVisible()
    expect(resets).toBe(1)
    await expect(statuses.getByText('Connected')).toHaveCount(0)
    await statuses.click()
    await expect(key.getByLabel('API key', { exact: true })).toBeVisible()
    await expect(key.getByText('Connected')).toHaveCount(0)
    await expect(reset).toHaveCount(0)
  })
}

test('chooses the first default and saves reasoning through the settings selector', async ({ page, ui }) => {
  const provider = { ...ui.models.providers[0]!, connected: true }
  const model = provider.models[0]!
  ui.models.providers = [provider]
  ui.models.selection = { provider: null, model: '', target: 'disabled', settings: { reasoning: 'auto', speed: 'auto' } }
  await page.route('**/api/v1/sessions/models', (route) => {
    if (route.request().method() === 'PATCH') {
      const input = route.request().postDataJSON()
      expect(input).toMatchObject({ provider: provider.id, model: model.model })
      ui.models.selection = {
        provider: provider.id, model: model.model, target: `${provider.id}/${model.model}`,
        settings: { reasoning: input.reasoning ?? 'auto', speed: input.speed ?? 'auto' }
      }
    }
    return route.fulfill({ json: ui.models })
  })
  await page.goto('settings/models')
  const defaults = page.getByRole('region', { name: 'Default model' })
  await defaults.getByRole('button', { name: 'Choose model' }).click()
  await page.getByRole('option', { name: provider.label }).click()
  await page.getByRole('option', { name: model.label }).click()
  const settings = defaults.getByRole('button', { name: /Model settings,/ })
  await settings.click()
  await page.getByRole('radio', { name: 'Low', exact: true }).click()
  await expect(settings).toHaveAccessibleName(/Reasoning: Low,/)
  await page.reload()
  await expect(settings).toHaveAccessibleName(/Reasoning: Low,/)
})

test('shows the saved connection method and clears the key when switching to account sign-in', async ({ page, ui }) => {
  const provider = { ...ui.models.providers[0]!, connected: true, managed: true, subscription: true,
    accountLabel: 'ChatGPT', apiKeyURL: 'https://example.invalid/keys' }
  ui.models.providers = [provider]
  await page.route('**/api/v1/model-providers', (route) => route.fulfill({ json: { suggestions: [], localModels: [] } }))
  await page.goto('settings/models/openai')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const account = settings.getByRole('radio', { name: 'Account' })
  const api = settings.getByRole('radio', { name: 'API key' })
  const keyRow = settings.getByRole('group', { name: 'API key', exact: true })
  const input = keyRow.getByLabel('API key', { exact: true })
  await expect(account).toBeChecked()
  await expect(settings.getByText('Authentication method', { exact: true })).toBeVisible()
  await expect(settings.getByRole('radio').first()).toHaveAccessibleName('Account')
  await expect(settings.getByRole('group', { name: 'ChatGPT account' }).getByText('Connected')).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Sign in again' })).toHaveClass(/button-secondary/)
  await expect(settings.getByRole('button', { name: 'Reset' })).toBeEnabled()
  await expect(input).toHaveCount(0)
  await page.screenshot({ path: '/tmp/leon-provider-subscription.png', animations: 'disabled' })
  await api.check()
  const link = keyRow.getByRole('link', { name: 'create one on OpenAI' })
  await expect(keyRow.getByText('Connected')).toHaveCount(0)
  await expect(link).toHaveAttribute('href', provider.apiKeyURL)
  await expect(settings.getByRole('button', { name: 'Reset' })).toHaveCount(0)
  await expect(link).toHaveCSS('font-weight', '400')
  await expect(link).toHaveCSS('text-decoration-line', 'none')
  await link.hover()
  await expect(link).toHaveCSS('text-decoration-line', 'underline')
  await expect(link).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(settings.getByText(provider.models[0]!.label)).toHaveCount(0)
  await expect(settings.getByRole('button', { name: 'Sign in' })).toHaveCount(0)
  await input.fill('fixture-key')
  await account.check()
  await api.check()
  await expect(input).toHaveValue('')
  await expect(api).toBeChecked()
  const [linkBox, inputBox] = await Promise.all([link.boundingBox(), input.boundingBox()])
  expect(linkBox!.x + linkBox!.width).toBeLessThan(inputBox!.x)
  await page.screenshot({ path: '/tmp/leon-provider-key.png', animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(input).toBeInViewport()
  await page.screenshot({ path: '/tmp/leon-provider-mobile.png', animations: 'disabled' })
  await settings.getByRole('button', { name: 'Back to model providers' }).click()
  await expect(settings.getByRole('heading', { name: 'Default model' })).toBeVisible()
})

test('opens an unconfigured provider on account sign-in from its settings row', async ({ page, ui }) => {
  await page.addInitScript(() => localStorage.setItem('leon.web-app.theme', 'light'))
  const provider = { ...ui.models.providers[0]!, connected: false, accountLabel: 'ChatGPT' }
  ui.models.providers = [provider]
  ui.models.selection = { provider: null, model: '', target: 'disabled', settings: { reasoning: 'auto', speed: 'auto' } }
  await page.route('**/api/v1/model-providers', (route) => route.fulfill({ json: { suggestions: [], localModels: [] } }))
  await page.goto('settings/models')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(settings.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0)
  await settings.getByRole('button', { name: provider.label, exact: true }).click()
  await expect(settings.getByRole('radio', { name: 'Account' })).toBeChecked()
  const signIn = settings.getByRole('button', { name: 'Sign in', exact: true })
  await expect(signIn).toHaveClass(/button-primary/)
  const primary = await signIn.evaluate((button) => {
    const { color, fontSize, height } = getComputedStyle(button)
    return { color, fontSize, height }
  })
  const account = settings.getByRole('radio', { name: 'Account' })
  await expect(account).toHaveCSS('height', primary.height)
  await expect(settings.getByText('Account', { exact: true })).toHaveCSS('font-size', primary.fontSize)
  await expect(settings.getByText('Account', { exact: true })).toHaveCSS('color', primary.color)
  await expect(settings.getByText('Connected')).toHaveCount(0)
  const section = settings.getByRole('region', { name: 'OpenAI provider' })
  await section.screenshot({ path: '/tmp/leon-provider-sign-in-light.png', animations: 'disabled' })
  await settings.getByRole('radio', { name: 'API key' }).check()
  const key = section.getByRole('group', { name: 'API key', exact: true }).getByLabel('API key', { exact: true })
  await key.fill('fixture-key')
  const connect = section.getByRole('button', { name: 'Connect', exact: true })
  await expect(connect).toBeEnabled()
  const [fieldBox, inputBox, buttonBox] = await Promise.all([
    key.locator('..').boundingBox(),
    key.boundingBox(),
    connect.boundingBox()
  ])
  const inset = buttonBox!.y - fieldBox!.y
  expect(inset).toBeGreaterThan(0)
  expect(fieldBox!.height - buttonBox!.height).toBeCloseTo(2 * inset)
  expect(fieldBox!.x + fieldBox!.width - buttonBox!.x - buttonBox!.width).toBeCloseTo(inset)
  expect(inputBox!.x + inputBox!.width).toBeLessThanOrEqual(buttonBox!.x)
  await section.screenshot({ path: '/tmp/leon-provider-key-light.png', animations: 'disabled' })

  await page.goto('settings/appearance')
  const light = settings.getByRole('radio', { name: 'Light' })
  await light.check()
  await expect(light).toHaveCSS('height', primary.height)
  await expect(settings.getByRole('group', { name: 'Color mode', exact: true }).last().locator('[data-icon="sun"]'))
    .toHaveCSS('color', primary.color)
  await settings.getByRole('region', { name: 'Theme' }).screenshot({ path: '/tmp/leon-color-mode-light.png', animations: 'disabled' })
})

for (const managed of [false, true]) {
  test(`clears an environment key ${managed ? 'with' : 'without'} a linked account`, async ({ page, ui }) => {
    const provider = { ...ui.models.providers[0]!, connected: true, managed, subscription: managed,
      accountLabel: 'ChatGPT', environment: true, inUse: false }
    ui.models.providers = [provider]
    ui.models.selection = { provider: null, model: '', target: 'disabled', settings: { reasoning: 'auto', speed: 'auto' } }
    await page.route('**/api/v1/model-providers', (route) => route.fulfill({ json: { suggestions: [], localModels: [] } }))
    await page.route('**/api/v1/model-providers/openai', (route) => {
      expect(route.request().method()).toBe('DELETE')
      provider.managed = false
      provider.subscription = false
      provider.environment = false
      provider.connected = false
      return route.fulfill({ json: {} })
    })
    await page.goto('settings/models/openai')
    const reset = page.getByRole('group', { name: 'Reset credentials' }).getByRole('button', { name: 'Reset' })
    await reset.click()
    const confirmation = page.getByRole('dialog', { name: 'Reset OpenAI credentials?' })
    await expect(confirmation).toContainText('.env')
    await confirmation.getByRole('button', { name: 'Reset' }).click()
    const row = page.getByRole('button', { name: 'OpenAI', exact: true })
    await expect(row).toBeVisible()
    await expect(row.getByText('Connected')).toHaveCount(0)
  })
}
