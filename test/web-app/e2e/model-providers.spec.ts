import { test, expect } from './fixtures'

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
  await input.fill('invalid-key')
  await input.press('Enter')
  await expect(page.locator('.toast-error')).toHaveCount(1)
  await expect(page.locator('.toast-error')).toContainText('I couldn’t access this model.')
  await expect(settings.getByRole('alert')).toHaveCount(0)
  await expect(input).toHaveValue('')
  await input.fill('fixture-key')
  await keyRow.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.locator('.toast-success')).toHaveText('Anthropic API key verified')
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
  const [fieldBox, buttonBox] = await Promise.all([key.boundingBox(), connect.boundingBox()])
  expect(fieldBox!.x + fieldBox!.width).toBeCloseTo(buttonBox!.x)
  expect(buttonBox!.height).toEqual(fieldBox!.height)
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
