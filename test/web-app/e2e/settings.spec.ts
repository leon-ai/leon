import { test, expect, SESSION_ID, SESSION_URL } from './fixtures'
import type { ToolCatalogEntry } from '../../../server/src/core/tool-manager/tool-source'
import { PulseTickOutcome, type EvaluationRun, type EvaluationQuery, type InsightsLifetime, type PulseInsights, type PulseTick }
  from '../../../server/src/core/insights/insights-contract'
import { projectEvaluationHistory } from '../../../server/src/core/insights/evaluation-view'
import { SETTINGS_SECTIONS } from '../../../apps/web/src/data/settings-sections'
import { CONNECTION_PREVIEWS, connectionPreviewView } from '../../fixtures/connections'
import { ConnectionSetupActionId as Action, ConnectionSetupStep as Step } from '../../../aurora/src/contracts/connection-setup'
import { renderOAuthCompletion } from '../../../server/src/core/connections/oauth-completion'
import { CatalogMaintenance, CatalogDistribution } from '../../../server/src/schemas/catalog-metadata-schemas'

const notion: ToolCatalogEntry = { id: 'productivity_collaboration.notion', catalogId: 'productivity_collaboration.notion',
  name: 'Notion', description: 'Work with Notion pages through its official MCP server.', iconName: 'plug-line',
  kind: 'mcp', installed: false, enabled: false, connected: false, canConnect: true }

test('warms settings on hover and reuses a pending keyboard request without navigating early', async ({ page, ui }) => {
  void ui
  const release = Promise.withResolvers<void>()
  let tools = 0
  let skills = 0
  await page.route('**/api/v1/tools/catalog', (route) => {
    tools++
    return route.fulfill({ json: { tools: [notion] } })
  })
  await page.route('**/api/v1/skills/catalog', async (route) => {
    skills++
    await release.promise
    await route.fulfill({ json: { skills: [] } })
  })
  await page.goto('settings/general')
  const link = (name: string): ReturnType<typeof page.getByRole> => page.getByRole('link', { name, exact: true })
  const toolsLink = link('Tools and connections')
  const loaded = page.waitForResponse('**/api/v1/tools/catalog')
  await toolsLink.hover()
  await loaded
  await expect(link('General')).toHaveAttribute('aria-current', 'page')
  expect(skills).toBe(0)
  await toolsLink.click()
  await expect(page.getByText('Notion', { exact: true })).toBeVisible()
  expect(tools).toBe(1)

  await page.keyboard.press('Tab')
  await expect(link('Skills')).toBeFocused()
  await expect.poll(() => skills).toBe(1)
  await expect(toolsLink).toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('Enter')
  const loading = page.getByText('Getting your skills ready…')
  await expect(loading).toBeVisible()
  release.resolve()
  await expect(loading).toHaveCount(0)
  expect(skills).toBe(1)
})

test('honors data saving on hover and loads a section on demand', async ({ page, ui }) => {
  void ui
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true, effectiveType: '4g' } })
  })
  let reads = 0
  await page.route('**/api/v1/insights/telemetry', (route) => {
    reads++
    return route.fulfill({ json: { enabled: false } })
  })
  await page.clock.install()
  await page.goto('settings/general')
  const privacy = page.getByRole('link', { name: 'Privacy and security' })
  await privacy.hover()
  await page.clock.runFor(500)
  expect(reads).toBe(0)
  await privacy.click()
  await expect(page.getByRole('switch', { name: 'Share anonymous metrics' })).toBeVisible()
  expect(reads).toBe(1)
})

test('keeps the saved sharing preference and reports a failed change once', async ({ page, ui }) => {
  void ui
  await page.route('**/api/v1/insights/telemetry', (route) => {
    if (route.request().method() === 'PUT') {
      return route.fulfill({ status: 500, json: { message: 'Could not save the preference.' } })
    }
    return route.fulfill({ json: { enabled: false } })
  })
  await page.goto('settings/privacy')
  const sharing = page.getByRole('switch', { name: 'Share anonymous metrics' })
  await sharing.click()
  await expect(page.locator('.toast-title')).toHaveText(['Could not change usage sharing'])
  await expect(sharing).toBeEnabled()
  await expect(sharing).not.toBeChecked()
})

test('keeps invalid settings targets on the not-found page', async ({ page, ui }) => {
  void ui
  await page.goto('settings/models/unknown-provider')
  await expect(page.getByRole('heading', { name: 'A little detour.' })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0)
})

test('keeps failed hover requests silent and retries when the section opens', async ({ page, ui }) => {
  void ui
  let reads = 0
  await page.route('**/api/v1/insights/telemetry', (route) => {
    reads++
    return reads === 1 ? route.fulfill({ status: 503, json: { message: 'Offline' } })
      : route.fulfill({ json: { enabled: false } })
  })
  await page.goto('settings/general')
  const privacy = page.getByRole('link', { name: 'Privacy and security' })
  const failed = page.waitForResponse('**/api/v1/insights/telemetry')
  await privacy.hover()
  await failed
  await page.getByRole('link', { name: 'General', exact: true }).hover()
  await privacy.click()
  await expect(page.getByRole('switch', { name: 'Share anonymous metrics' })).toBeVisible()
  await expect(page.locator('.toast-error')).toHaveCount(0)
  expect(reads).toBe(2)
})

test('restores menu trigger focus without reopening its tooltip', async ({ page, ui }) => {
  void ui
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('**/api/v1/tools/catalog', (route) => route.fulfill({ json: {
    tools: [{ ...notion, installed: true, enabled: true }]
  } }))
  await page.goto('settings/tools')
  const trigger = page.getByRole('button', { name: 'Tool options', exact: true })
  const menu = page.getByRole('menu', { name: 'Notion options', exact: true })
  const tooltip = page.getByRole('tooltip').filter({ hasText: 'Tool options' })

  await trigger.hover()
  await expect(tooltip).toBeVisible()
  await trigger.click()
  await expect(menu).toBeVisible()
  await menu.hover()
  await trigger.hover()
  await expect(tooltip).toHaveCount(0)
  await menu.hover()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(tooltip).toHaveCount(0)

  await trigger.hover()
  await expect(tooltip).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: 'Disable', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(tooltip).toHaveCount(0)
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(trigger).toBeFocused()
  await expect(tooltip).toBeVisible()
})

test('keeps catalog navigation virtualized and applies only accepted management changes', async ({ page, ui }) => {
  void ui
  const entries = [{ ...notion }, ...Array.from({ length: 180 }, (_, index): ToolCatalogEntry => ({
    id: `native.tool-${index}`, name: `Workspace tool ${index}`, description: 'A native workspace tool.',
    iconName: 'tools-line', kind: 'native', installed: true, enabled: true, connected: false, canConnect: false
  }))]
  const changes: string[] = []
  let fail = false
  await page.route('**/api/v1/tools**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/catalog')) {
      await route.fulfill({ json: { tools: entries } })
      return
    }
    if (fail) {
      fail = false
      await route.fulfill({ status: 503, json: { message: 'Please try again.' } })
      return
    }
    const body = route.request().postDataJSON()
    if (url.pathname.endsWith('/tools')) {
      expect(body).toEqual({ catalogId: notion.id })
      entries[0] = { ...entries[0]!, installed: true, enabled: true }
      await route.fulfill({ status: 201, json: { id: notion.id } })
      return
    }
    changes.push(body.action)
    if (body.action === 'remove') {
      entries[0] = { ...notion }
    } else {
      entries[0] = { ...entries[0]!, enabled: body.action === 'enable' }
    }
    await route.fulfill({ json: { success: true } })
  })
  await page.goto('settings/tools')
  await expect(page.getByRole('heading', { name: 'Tool catalog', exact: true })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Notion' })).toBeVisible()
  expect(await page.getByRole('listitem').count()).toBeLessThan(30)
  expect(await page.getByRole('navigation', { name: 'Settings', exact: true }).getByRole('link').count()).toBe(SETTINGS_SECTIONS.length)
  const row = page.getByRole('listitem', { name: 'Notion', exact: true })
  await row.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(row.getByRole('button', { name: 'Connect', exact: true })).toBeVisible()
  await expect(page.getByText('Tool added', { exact: true })).toBeVisible()
  fail = true
  await row.getByRole('button', { name: 'Tool options' }).click()
  await page.getByRole('menuitem', { name: 'Disable', exact: true }).click()
  await expect(page.locator('.toast-error')).toHaveCount(1)
  await expect(row.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled()
  expect(changes).toEqual([])
  await row.getByRole('button', { name: 'Tool options' }).click()
  await page.getByRole('menuitem', { name: 'Disable', exact: true }).click()
  await expect(row.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled()
  await row.getByRole('button', { name: 'Tool options' }).click()
  await page.getByRole('menuitem', { name: 'Remove server', exact: true }).click()
  await page.getByRole('dialog', { name: 'Remove server?' }).getByRole('button', { name: 'Remove server', exact: true }).click()
  await expect(row.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
  expect(changes).toEqual(['disable', 'remove'])
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('Workspace tool 179')
  await expect(page.getByRole('listitem', { name: 'Workspace tool 179', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'General', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Sounds', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Appearance', exact: true }).click()
  await page.getByRole('radio', { name: 'Light', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('opens saved sound links at the inline App sounds preview', async ({ page, ui }) => {
  void ui
  await page.goto('settings/general/completion-sound')
  await expect(page).toHaveURL(/\/settings\/general\/sounds$/)
  const sounds = page.getByRole('switch', { name: 'App sounds', exact: true })
  const previewSound = page.getByRole('button', { name: 'Play a sound', exact: true })
  await expect(sounds).toBeChecked()
  await expect(page.getByRole('group', { name: 'App sounds' })).toHaveAccessibleDescription('Play a sound when I finish a response.')
  await expect(page.getByRole('group', { name: 'Completion sound' })).toHaveCount(0)
  await sounds.press('Space')
  await expect(sounds).not.toBeChecked()
  await expect(previewSound).toBeDisabled()
  await sounds.press('Space')
  await expect(previewSound).toBeEnabled()
})

test('starts trusted OAuth from settings without requiring a chat session', async ({ page, context, ui }) => {
  void ui
  let connected = false
  let callback = ''
  const preview = CONNECTION_PREVIEWS['connection-notion']!
  const logoUrl = `tools/${notion.id}/assets/logo.svg`
  await page.route('**/assets/logo.svg', (route) => route.fulfill({
    contentType: 'image/svg+xml', path: 'tools/productivity_collaboration/notion/logo.svg'
  }))
  await page.route('**/api/v1/tools/catalog', (route) => route.fulfill({ json: {
    tools: [{ ...notion, logoUrl, installed: true, enabled: true, connected, connectionMethod: 'oauth' }]
  } }))
  await page.route(`**/api/v1/connections/${notion.id}/setup`, async (route) => {
    const body = route.request().postDataJSON()
    expect(body.session_id).toBe('')
    if (body.action === Action.Connect) {
      const destination = new URL(body.return_url)
      destination.searchParams.set('provider', notion.id)
      destination.searchParams.set('connection_result', 'connected')
      callback = destination.toString()
    }
    const view = connectionPreviewView(preview, 'oauth', connected ? Step.Connected : Step.Choice, true)
    view.actions = connected ? [] : [{ id: Action.Connect, label: 'Connect Notion' }]
    await route.fulfill({ json: { view, ...(body.action === Action.Connect ? {
      authorization_url: `${new URL(callback).origin}/settings-oauth-fixture`
    } : {}) } })
  })
  await context.route('**/settings-oauth-fixture', (route) => route.fulfill({ contentType: 'text/html',
    body: `<a href="${callback}">Authorize fixture account</a>` }))
  await context.route('**/api/v1/connections/complete?**', async (route) => {
    connected = true
    const completion = renderOAuthCompletion(Object.fromEntries(new URL(route.request().url()).searchParams))!
    await route.fulfill({ contentType: 'text/html', body: completion.html,
      headers: { 'Content-Security-Policy': completion.contentSecurityPolicy } })
  })
  await page.goto('settings/tools')
  await expect(page.getByRole('listitem', { name: 'Notion', exact: true }).locator('img.package-icon'))
    .toHaveAttribute('src', `/api/v1/${logoUrl}`)
  const [popup] = await Promise.all([page.waitForEvent('popup'),
    page.getByRole('listitem', { name: 'Notion', exact: true }).getByRole('button', { name: 'Connect', exact: true }).click()])
  const dialog = page.getByRole('dialog', { name: 'Connection setup', exact: true })
  await expect(dialog.locator('img.package-icon')).toHaveAttribute('src', `/api/v1/${logoUrl}`)
  await popup.getByRole('link', { name: 'Authorize fixture account' }).click()
  await expect(dialog.getByRole('status')).toContainText('Connected')
  await expect(dialog.getByRole('button', { name: 'Continue', exact: true })).toHaveCount(0)
  await expect(page).toHaveURL(/\/settings\/tools$/)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('listitem', { name: 'Notion', exact: true }).getByRole('button', { name: 'Manage' })).toBeVisible()
})

test('opens catalog documents on demand and shares contacts and availability controls with skills', async ({ page, ui }) => {
  void ui
  const entry = { ...notion, author: { name: 'Original creator', github: 'creator' },
    maintainers: [
      { name: 'Current maintainer', github: 'maintainer', discord: { id: '123456789012345678', username: 'friendly-maker' } },
      { name: 'Another maintainer', discord: { username: 'studio-maker' } }
    ],
    maintenance: CatalogMaintenance.Community, distribution: CatalogDistribution.Extension,
    documents: { readme: true, changelog: true } }
  const reads: string[] = []
  await page.route('**/api/v1/tools/catalog', (route) => route.fulfill({ json: { tools: [entry] } }))
  await page.route('**/documents/*', (route) => {
    const document = route.request().url().split('/').at(-1)!
    reads.push(document)

    return route.fulfill({ json: { text: document === 'readme'
      ? '# A useful workspace\n\nAsk me to find your notes.\n\n![Workspace preview](/api/v1/tools/productivity_collaboration.notion/assets/media/screen.svg)'
      : '# Release notes\n\nA clearer connection flow.' } })
  })
  await page.route('**/assets/media/screen.svg', (route) => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="gray"/></svg>' }))
  let enabled = true
  await page.route('**/api/v1/skills**', (route) => {
    if (route.request().method() === 'POST') {
      enabled = route.request().postDataJSON().action === 'enable'

      return route.fulfill({ json: { success: true } })
    }

    return route.fulfill({ json: { skills: [{ ...entry, id: 'coding', name: 'Coding', kind: 'agent', version: '1.0.0',
      installed: true, enabled, owned: false }] } })
  })
  await page.goto('settings/tools')
  const row = page.getByRole('listitem', { name: 'Notion', exact: true })
  await expect(row).toBeVisible()
  expect(reads).toEqual([])
  await row.getByRole('button', { name: 'Notion', exact: true }).click()
  const details = page.getByRole('dialog', { name: 'Notion', exact: true })
  await expect(details.getByRole('heading', { name: 'A useful workspace' })).toBeVisible()
  await expect(details.getByRole('img', { name: 'Workspace preview' })).toBeVisible()
  expect(reads).toEqual(['readme'])
  await details.getByRole('button', { name: 'Changelog', exact: true }).click()
  await expect(details.getByRole('heading', { name: 'Release notes' })).toBeVisible()
  await details.getByRole('button', { name: 'People', exact: true }).click()
  await expect(details.getByRole('link', { name: 'friendly-maker', exact: true })).toHaveAttribute('href', 'https://discord.com/users/123456789012345678')
  await expect(details.getByRole('link', { name: 'maintainer', exact: true })).toHaveAttribute('href', 'https://github.com/maintainer')
  await expect(details.getByText('studio-maker', { exact: true })).toBeVisible()
  await expect(details.getByRole('link', { name: 'studio-maker', exact: true })).toHaveCount(0)
  await expect(details.getByRole('button', { name: 'Copy Discord username', exact: true })).toBeVisible()
  await expect(details.getByText('Original creator', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'Skills', exact: true }).click()
  const skill = page.getByRole('listitem', { name: 'Coding', exact: true })
  await expect(skill).toBeVisible()
  await skill.getByRole('button', { name: 'Skill options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Disable', exact: true }).click()
  await expect(skill.getByText('Disabled · 1.0.0', { exact: true })).toBeVisible()
  await expect(page.getByText('Skill disabled', { exact: true })).toBeVisible()
})

for (const theme of ['light', 'dark']) {
  test(`keeps catalog logos and custom server setup readable on narrow screens in ${theme} theme`, async ({ page, ui }) => {
    void ui
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript((value) => localStorage.setItem('leon.web-app.theme', value), theme)
    const inputs: unknown[] = []
    const entries = [
      ['productivity_collaboration.notion', 'Notion', 'notion-line'],
      ['music_audio.spotify', 'Spotify', 'spotify-line'],
      ['communication.gmail', 'Gmail', 'mail-line'],
      ['productivity_collaboration.ticktick', 'TickTick', 'checkbox-circle-line']
    ].map(([id, name, iconName]) => ({ ...notion, id: id!, catalogId: id!, name: name!, iconName: iconName!,
      logoUrl: `tools/${id}/assets/logo.svg` }))
    await page.route('**/api/v1/tools**', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: { tools: entries } })
      } else {
        inputs.push(route.request().postDataJSON())
        await route.fulfill({ status: 201, json: { id: 'mcp.custom' } })
      }
    })
    await page.route('**/api/v1/tools/*/assets/logo.svg', (route) => {
      const id = new URL(route.request().url()).pathname.split('/')[4]!

      return route.fulfill({ contentType: 'image/svg+xml', path: `tools/${id.replace('.', '/')}/logo.svg` })
    })
    await page.goto('settings/tools')
    await expect(page.getByRole('listitem', { name: 'Notion', exact: true })).toBeVisible()
    for (const entry of entries) {
      const image = page.getByRole('listitem', { name: entry.name, exact: true }).locator('img.package-icon')
      await expect(image).toHaveAttribute('src', `/api/v1/${entry.logoUrl}`)
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `/tmp/leon-settings-${theme}.png`, fullPage: true })
    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add MCP server', exact: true })
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('My workspace')
    await dialog.getByRole('textbox', { name: 'Server URL', exact: true }).fill('https://example.com/mcp')
    await dialog.getByRole('button', { name: 'Add server', exact: true }).click()
    await expect(dialog).toBeHidden()
    expect(inputs).toEqual([{ name: 'My workspace', url: 'https://example.com/mcp' }])
  })
}

test('navigates the same runs across evaluation charts and restores the full history', async ({ page, ui }) => {
  const history = Array.from({ length: 40 }, (_, index): EvaluationRun => ({
    id: String(index), sha: `commit-${index}`, recordedAt: Date.UTC(2030, 0, 1, index),
    model: 'fixture', reasoning: 'medium',
    cases: [{ scenario: 'lookup', status: 'Passed', baseline: null, measured: null, samples: 1 }]
  }))
  await page.route('**/api/v1/insights/evaluations**', async (route) => {
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    await route.fulfill({ json: projectEvaluationHistory(history, {}) })
  })
  await page.goto('insights/evaluations')

  const slider = page.getByRole('slider', { name: 'First run in charts' })
  const outcomes = page.getByRole('figure', { name: 'Evaluation outcomes' })

  await outcomes.getByText('View data').click()
  await expect(outcomes.getByRole('rowheader').first()).toContainText('commit-10')
  await slider.press('Home')
  await expect(outcomes.getByRole('rowheader').last()).toContainText('commit-29')
  await page.getByRole('button', { name: 'Chart range · 30 runs' }).click()
  await page.getByRole('menuitemradio', { name: 'All runs' }).click()
  await expect(outcomes.getByRole('rowheader')).toHaveCount(history.length)
})

test('shows evaluation medians and observed ranges alongside historical measurements', async ({ page, ui }) => {
  const measured = {
    inputTokens: 2_000, cachedInputTokens: 800, uncachedInputTokens: 1_200, peakInputTokens: 1_400,
    outputTokens: 300, modelCalls: 2, failedCalls: 0, foregroundInputTokens: 1_900,
    maintenanceInputTokens: 100, turnLatencyMs: 1_500
  }
  const observations = [1_800, 2_200, 2_000].map((inputTokens) => ({
    ...measured, inputTokens, uncachedInputTokens: inputTokens - measured.cachedInputTokens,
    foregroundInputTokens: inputTokens - measured.maintenanceInputTokens
  }))
  const lookup = { scenario: 'selected-lookup', status: 'Passed' as const, baseline: measured, measured, samples: 1 }
  const previous: EvaluationRun = {
    id: 'previous', sha: 'abcdef123456', recordedAt: Date.UTC(2030, 0, 30),
    model: 'deepseek/deepseek-flash', reasoning: 'high', cases: [lookup]
  }
  const current: EvaluationRun = {
    ...previous, id: 'current', sha: '1234abcdef56', recordedAt: Date.UTC(2030, 0, 31),
    cases: [{ ...lookup, samples: observations.length, observations }]
  }

  await page.route('**/api/v1/insights/evaluations**', async (route) => {
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    const mini: EvaluationRun = {
      ...current, benchmark: 'mini', id: 'mini', source: 'maintainer', model: 'openai/fixture', reasoning: 'medium',
      speed: 'fast', tiers: ['priority'], served: ['fixture'], baselineSha: previous.sha,
      cases: [{ ...lookup, status: 'Failed', samples: observations.length, observations,
        details: observations.map((_, index) => ({
          passed: index !== 0, wallMs: 1_200, toolCalls: 2, firstToolMs: 25, costUSD: 0.01
        })) }]
    }
    const benchmark = new URL(route.request().url()).searchParams.get('benchmark') === 'mini' ? 'mini' : 'quick'
    await route.fulfill({ json: projectEvaluationHistory([mini, current, previous], { benchmark }) })
  })
  await page.goto('insights/evaluations')

  const runs = page.getByRole('table', { name: 'Evaluation runs' })
  const chart = page.getByRole('figure', { name: 'Evaluation token usage', exact: true })

  await expect(runs.getByRole('row').filter({ hasText: current.sha })).toContainText('Min–max 1,800–2,200')
  await expect(runs.getByRole('row').filter({ hasText: previous.sha })).not.toContainText('Min–max')
  await chart.getByText('View data').click()
  await expect(chart.getByRole('cell', { name: '2,000 (1,800–2,200)' })).toBeVisible()
  await expect(chart.getByRole('cell', { name: '2,000', exact: true })).toHaveCount(3)
  await page.getByRole('button', { name: 'Benchmark · Quick Evals' }).click()
  await page.getByText('Mini Evals', { exact: true }).click()
  await expect(runs).toContainText('2/3 passed')
  await expect(runs).toContainText('Baseline ' + previous.sha)
  await expect(runs).toContainText('fixture · priority')
  await expect(runs.getByRole('row')).toHaveCount(2)
  const figures = page.getByRole('figure')
  const success = page.getByRole('figure', { name: 'Task success', exact: true })

  for (const figure of await figures.all()) {
    await figure.scrollIntoViewIfNeeded()
    await expect(figure.locator('canvas')).toBeVisible()
  }

  await expect(success.locator('canvas')).toHaveCount(0)
  await success.scrollIntoViewIfNeeded()
  await expect(success.locator('canvas')).toBeVisible()
  await page.getByRole('button', { name: 'Benchmark · Mini Evals' }).click()
  await page.getByText('Quick Evals', { exact: true }).click()
  await expect(runs.getByRole('row')).toHaveCount(3)
})

test('compares measured turns and controlled evaluations while sharing is off', async ({ page, ui }) => {
  const day = Date.UTC(2026, 10, 30)
  const summary = {
    turns: 2, finishedTurns: 1, tokenMeasuredTurns: 1, measuredTurnTokens: 15_000,
    fullyMeasuredTurns: 2, fullyMeasuredTokens: 35_000, medianTurnTokens: 17_500, p95TurnTokens: 20_000,
    modelCalls: 3, meteredCalls: 3, tokenReportedCalls: 3, failedModelCalls: 0,
    inputTokens: 30_000, outputTokens: 5_000, cachedInputTokens: 15_000, cacheReportedCalls: 3,
    cacheComparableCalls: 3, cacheComparableInputTokens: 30_000, cacheComparableCachedTokens: 15_000,
    toolCalls: 1, durationMs: 3_000, failedTurns: 0, canceledTurns: 0, clarificationTurns: 1,
    medianAnswerMs: 1_500, p95AnswerMs: 1_500, toolDurationMs: 500, modelDurationMs: 1_500,
    firstOutputMs: 1_000, firstOutputCount: 1, contextPercent: 4, contextCount: 1, defaultWindowCount: 1,
    medianContextPercent: 4, p95ContextPercent: 4
  }
  const previous = {
    ...summary, turns: 3, fullyMeasuredTurns: 1, medianTurnTokens: 15_000, medianContextPercent: 20,
    contextCount: 2, defaultWindowCount: 0, cacheComparableCalls: 2, cacheComparableInputTokens: 24_000, cacheComparableCachedTokens: 6_000
  }
  const model = { provider: 'openai', model: 'example-model' }
  const turn = {
    ...summary, ...model, modelCalls: 1, meteredCalls: 1, tokenReportedCalls: 1,
    inputTokens: 14_000, outputTokens: 1_000, startedAt: day, version: '2.0.0-alpha.0.10',
    outcome: 'answered',
    context: { contextUsagePercent: 40, contextUsedTokens: 14_000, codexDefaultContextWindowTokens: 35_000,
      contextUsageEstimated: false, contextTarget: model,
      contextTokenBreakdown: { transcript: 5_000, system: 5_000, tools: 3_000, images: 1_000, compaction: 0 } }
  }
  const ownerQuery = 'What’s the weather like in Shenzhen?'
  const repeated = { message: ownerQuery, occurrences: 2, turns: [
    { ...turn, startedAt: day + 3_600_000, inputTokens: 19_000 }, turn
  ] }
  const lifetime: InsightsLifetime = {
    through: day + 3_600_000, firstOwnerMessageAt: Date.UTC(2023, 4, 15),
    turns: 52, durationMs: 7_200_000, inputTokens: 150_000, activeDays: 24,
    favoriteModel: { provider: 'anthropic', model: 'my-longest-serving-model-with-a-long-name' }
  }
  let lifetimeReads = 0
  await page.route('**/api/v1/insights/lifetime', async (route) => {
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    lifetimeReads++
    await route.fulfill({ json: lifetime })
  })
  let sharing = false
  let usageReads = 0
  await page.route('**/api/v1/insights?**', async (route) => {
    usageReads++
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    const url = new URL(route.request().url())
    const dailyCount = url.searchParams.get('calendar') === 'true' ? 366 : 30
    await route.fulfill({ json: {
      through: day + 3_600_000, firstOwnerMessageAt: day, unreadableRecords: 1,
      current: summary, previous, series: [
        { day: day - 86_400_000, ...summary, previous },
        { day, ...summary, previous, fullyMeasuredTokens: 29_000 }
      ], dailyActivity: Array.from({ length: dailyCount }, (_, index) => {
        const offset = dailyCount - 1 - index
        return { day: day - offset * 86_400_000, turns: offset === 0 ? 2 : Number(offset === 1),
          reportedTokens: offset === 0 ? 35_000 : null }
      }), recentTurns: [turn],
      models: [{ ...summary, ...model }], calendarModels: [model, { provider: 'llamacpp', model: 'historical-local-model.gguf' }], contextModels: [model], contextPage: 0, contextPages: 1,
      repeatedQueries: url.searchParams.has('repeated') ? [repeated] : []
    } })
  })
  const session = { ...summary, key: SESSION_ID, sessionId: SESSION_ID, title: 'Weekly planning', conversationAvailable: true }
  await page.route('**/api/v1/insights/breakdown?**', async (route) => {
    const request = route.request()
    const { searchParams } = new URL(request.url())
    expect(request.headers()['x-leon-insights-profile']).toBe(ui.profile)
    expect(searchParams.get('bucket')).toBe(String(day))
    expect(searchParams.get('calendar')).toBe('true')
    const base = { through: day + 3_600_000, from: day, until: day + 3_600_000, unreadableRecords: 0, page: 0, pages: 1 }
    const selectedTurn = { ...turn, id: 'owner-turn', prompt: ownerQuery, toolCalls: 2, modelCalls: 2 }
    if (searchParams.has('turn')) {
      expect(searchParams.get('session')).toBe(SESSION_ID)
      expect(searchParams.get('turn')).toBe('owner-turn')
      const requests = [
        { ...model, kind: 'model', id: 'setup', phase: 'tool-schema-loading', purpose: 'agent', startedAt: day,
          durationMs: 100, outcome: 'completed', inputTokens: 6_000, cachedInputTokens: 5_900, outputTokens: 20,
          requestChanges: null },
        { ...model, kind: 'model', id: 'request', phase: 'tool-request', purpose: 'agent', startedAt: day + 100,
          durationMs: 500, outcome: 'completed', inputTokens: 8_000, cachedInputTokens: 3_100, outputTokens: 980,
          requestChanges: { changedInputs: ['tools'], toolChanges: { added: 1, removed: 0, modified: 0, reordered: false } } }
      ]
      const tool = { id: 'weather', name: 'weather.forecast', startedAt: day + 600, durationMs: 200,
        outcome: 'success', savedOutputBytes: 1_024 }
      await route.fulfill({ json: {
        ...base, level: 'turn', session, turn: selectedTurn, savedToolCalls: 1, savedToolOutputBytes: 1_024,
        activity: [...requests, { ...tool, kind: 'tool' }],
        chartRequests: { page: 0, pages: 1, offset: 0, total: requests.length, items: requests },
        chartToolDuration: [tool], chartToolOutput: [tool]
      } })
    } else if (searchParams.has('session')) {
      expect(searchParams.get('session')).toBe(SESSION_ID)
      await route.fulfill({ json: { ...base, level: 'session', session, turns: [selectedTurn],
        chartTurns: { page: 0, pages: 1, offset: 0, total: 1, items: [selectedTurn] } } })
    } else {
      const page = Number(searchParams.get('page') ?? 0)
      await route.fulfill({ json: { ...base, page, pages: 8, level: 'sessions', totals: summary,
        sessions: [page === 0 ? session : { ...session, title: 'Later session' }], models: [model],
        chartSessions: [session], sessionCount: 8 } })
    }
  })
  const releaseSharing = Promise.withResolvers<void>()
  await page.route('**/api/v1/insights/telemetry', async (route) => {
    if (route.request().method() === 'PUT') {
      expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
      await releaseSharing.promise
      sharing = Boolean(route.request().postDataJSON().enabled)
    }
    await route.fulfill({ json: { enabled: sharing } })
  })
  const requestedEvaluations: EvaluationQuery[] = []
  const measured = {
    inputTokens: 2_000, cachedInputTokens: 800, uncachedInputTokens: 1_200, peakInputTokens: 1_400,
    outputTokens: 300, modelCalls: 2, failedCalls: 0, foregroundInputTokens: 1_900,
    maintenanceInputTokens: 100, turnLatencyMs: 1_500
  }
  const evaluation: EvaluationRun = {
    id: 'test-eval', recordedAt: day, sha: 'abcdef123456', model: 'deepseek/deepseek-flash',
    reasoning: 'high', suiteRevision: 'a'.repeat(64), cases: [
      { scenario: 'selected-lookup', status: 'Passed', baseline: measured, measured, samples: 1 },
      ...Array.from({ length: 5 }, (_, index) => ({
        scenario: `fixture-${index + 1}`, status: 'Warning' as const, baseline: measured, measured, samples: 1
      }))
    ]
  }
  const archived: EvaluationRun = { ...evaluation, id: 'archived-eval', sha: '1234abcdef56', source: 'development',
    committedAt: Date.UTC(2030, 0, 29, 12), runId: '1234', runUrl: 'https://github.com/leon-ai/leon/actions/runs/1234' }
  const releaseRun: EvaluationRun = { ...evaluation, id: 'release-eval', sha: 'fedcba654321', source: 'release',
    committedAt: Date.UTC(2030, 0, 30, 12), suiteRevision: 'b'.repeat(64) }
  await page.route('**/api/v1/insights/evaluations**', async (route) => {
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    expect(route.request().method()).toBe('GET')
    const query = new URL(route.request().url()).searchParams
    const filters: EvaluationQuery = {
      source: query.get('source') === 'development' ? 'development' : undefined,
      scenario: query.get('scenario') ?? undefined
    }
    requestedEvaluations.push(filters)
    await route.fulfill({ json: projectEvaluationHistory([releaseRun, evaluation, archived], filters) })
  })

  await page.addInitScript(() => {
    if (!localStorage.getItem('leon.web-app.theme')) {
      localStorage.setItem('leon.web-app.theme', 'dark')
    }
    const gradient = CanvasRenderingContext2D.prototype.createLinearGradient
    CanvasRenderingContext2D.prototype.createLinearGradient = function (...points): CanvasGradient {
      if (this.canvas.closest('.insights-chart-canvas')) {
        this.canvas.dataset['areaGradient'] = 'true'
      }
      return gradient.apply(this, points)
    }
  })
  await page.goto('')
  const insightsLink = page.getByRole('link', { name: 'Insights', exact: true })
  await insightsLink.hover()
  await expect.poll(() => [lifetimeReads, usageReads]).toEqual([1, 1])
  await insightsLink.click()
  const insights = page.getByRole('dialog', { name: 'Insights', exact: true })
  await expect(insights).toBeVisible()
  expect((await insights.boundingBox())!.width).toBeGreaterThan(772)
  const navigation = insights.getByRole('navigation', { name: 'Insights', exact: true })
  const section = (name: string): ReturnType<typeof navigation.getByRole> => navigation.getByRole('link', { name, exact: true })
  const filters = insights.getByRole('button', { name: 'Filters', exact: true })
  const picker = insights.getByRole('button', { name: /^Insights section ·/ })
  await expect(section('Overview')).toHaveAttribute('aria-current', 'page')
  expect(usageReads).toBe(1)
  await expect(picker).toBeHidden()
  expect(requestedEvaluations).toHaveLength(0)
  await expect(page.getByText('I couldn’t read some saved activity.', { exact: false })).toHaveCount(0)
  const tokensPerTurn = page.getByRole('figure', { name: 'Tokens per turn', exact: true })
  const reportedTokens = page.getByRole('figure', { name: 'Tokens', exact: true })
  const turnOutcomes = page.getByRole('figure', { name: 'Agent turn outcomes', exact: true })
  const rhythm = insights.getByRole('region', { name: 'Our rhythm', exact: true })
  const story = insights.getByRole('region', { name: 'Lifetime activity', exact: true })
  const calendar = rhythm.getByRole('figure', { name: 'Daily activity calendar' })
  const calendarDay = calendar.getByRole('link', { name: /November 30, 2026 · 2 turns/ })
  const calendarWeeks = calendar.getByRole('region', { name: 'Calendar weeks' })
  await expect(calendarDay).toBeVisible()
  await expect(calendar.getByRole('img', { name: /November 30, 2025 · 0 turns/ })).toBeVisible()
  await expect(calendarWeeks.locator('.insights-calendar-day')).toHaveCount(366)
  expect(await calendarWeeks.evaluate((element) => element.scrollWidth)).toBe(await calendarWeeks.evaluate((element) => element.clientWidth))
  await expect(rhythm.getByRole('heading')).toHaveCSS('font-weight', '600')
  await expect(tokensPerTurn.getByRole('heading', { name: 'Tokens per turn' })).toHaveCSS('font-weight', '400')
  await expect(calendarWeeks.getByText('Nov', { exact: true })).toHaveCount(1)
  await expect(calendarWeeks.getByText('Dec', { exact: true })).toBeVisible()
  await expect(insights.getByRole('link', { name: 'Browse sessions' })).toHaveCount(0)
  await expect(rhythm.locator('dt')).toHaveText(['Turns', 'Tokens', 'Time spent'])
  await expect(rhythm.locator('dd > span:first-child')).toHaveText(['2', '35,000', '3s'])
  await expect(rhythm.locator('dd').first()).toHaveCSS('text-align', 'end')
  await expect(rhythm.locator('dd > span').first()).toHaveCSS('font-size', '16px')
  const cacheRow = insights.locator('.insights-metric-row').filter({ hasText: 'Cached input tokens' })
  await expect(cacheRow.locator('dd > *')).toHaveText(['15,000', 'Previous 15,000'])
  await expect(cacheRow.locator('dt')).toHaveCSS('color', await cacheRow.locator('dd').evaluate((value) => getComputedStyle(value).color))
  await expect(cacheRow.locator('dd > :last-child')).toHaveCSS('font-size', '14px')

  function copySpacing(copy: ReturnType<typeof page.locator>): Promise<{ gap: string, lineHeights: string[] }> {
    return copy.evaluate((element) => ({
      gap: getComputedStyle(element).rowGap,
      lineHeights: [...element.children].map((child) => getComputedStyle(child).lineHeight)
    }))
  }

  const metricSpacing = await Promise.all([...await rhythm.locator('dd').all(), cacheRow.locator('dd')].map(copySpacing))
  const storyCards = story.getByRole('listitem')
  const storyCopy = [
    'We first met 3 years ago, on May 15, 2023.',
    'I spent 2h working on your queries.',
    'I’ve processed 150,000 input tokens.',
    'You sent me 52 queries.',
    'I used my-longest-serving-model-with-a-long-name from Anthropic most often.',
    'We worked together on 24 days.'
  ]
  await expect(storyCards).toHaveText(storyCopy)
  await expect(story.getByRole('heading')).toHaveCount(0)
  await expect(story.locator('.insights-story-icon')).toHaveCount(storyCopy.length)
  await expect(storyCards.filter({ hasText: 'We first met' }).locator('.app-icon')).toHaveCSS('mask-image', /icons\/cake-2\.svg/)
  await expect(storyCards.filter({ hasText: 'I’ve processed' }).locator('.app-icon')).toHaveAttribute('data-icon', 'copper-coin')
  await expect(storyCards.filter({ hasText: 'We worked together' }).locator('.app-icon')).toHaveCSS('mask-image', /icons\/user-community\.svg/)
  await expect(story.locator('.llm-provider-icon')).toHaveCount(1)
  await expect(story.locator('.insights-story-icon .llm-provider-icon')).toHaveCSS('mask-image', /providers\/anthropic\.svg/)
  await calendarDay.hover()
  await expect(page.getByRole('tooltip')).toContainText('November 30, 2026 · 2 turns')
  await expect(calendarDay).not.toHaveAttribute('title', /./)
  await expect(insights.getByRole('region', { name: 'Token trend' })).toBeVisible()

  const overview = insights.getByRole('region', { name: 'Overview', exact: true })
  const period = overview.getByRole('button', { name: /^Period ·/ })
  const [storyBounds, periodBounds, rhythmBounds] = await Promise.all([
    story.boundingBox(), period.boundingBox(), rhythm.boundingBox()
  ])
  expect(storyBounds!.y + storyBounds!.height).toBeLessThan(periodBounds!.y)
  expect(periodBounds!.y).toBeLessThan(rhythmBounds!.y)
  const periodChoices = page.getByRole('menu', { name: 'Period', exact: true })
  await expect(period).toHaveText('Last 30 days')
  await expect(overview.getByText('Period', { exact: true })).toHaveCount(0)
  await period.press('Enter')
  const currentPeriod = periodChoices.getByRole('menuitemradio', { name: 'Last 30 days' })
  await expect(currentPeriod).toHaveAttribute('aria-checked', 'true')
  await expect(currentPeriod).toBeFocused()
  await page.keyboard.press('ArrowDown')
  const nextPeriod = periodChoices.getByRole('menuitemradio', { name: 'Last 90 days' })
  await expect(nextPeriod).toBeFocused()
  const periodRequest = page.waitForRequest((request) => {
    const url = new URL(request.url())
    return url.pathname.endsWith('/insights') && url.searchParams.get('days') === '90'
  })
  await page.keyboard.press('Enter')
  await periodRequest
  await expect(periodChoices).toBeHidden()
  await expect(period).toHaveText('Last 90 days')
  await expect(period).toBeFocused()
  const filterMenu = page.getByRole('menu', { name: 'Filters', exact: true })
  const filterItem = (group: string): ReturnType<typeof filterMenu.getByRole> => filterMenu.getByRole('menuitem', { name: group, exact: true })
  const option = (group: string, label: string): ReturnType<typeof filterMenu.getByRole> =>
    page.getByRole('menu', { name: group, exact: true }).getByRole('menuitemradio', { name: label, exact: true })

  async function chooseFilter(group: string, label: string): Promise<void> {
    if (await filters.getAttribute('aria-expanded') !== 'true') {
      await filters.click()
    }

    await filterItem(group).hover()
    await option(group, label).click()
    await expect(option(group, label)).toHaveAttribute('aria-checked', 'true')
    await expect(filters).toHaveAttribute('aria-expanded', 'true')
  }

  await chooseFilter('Interval', 'Monthly')
  await expect(overview.getByRole('button', { name: 'Remove interval filter: Monthly' })).toBeVisible()
  const [dailyOption, weeklyOption] = await Promise.all([
    option('Interval', 'Daily').boundingBox(), option('Interval', 'Weekly').boundingBox()
  ])
  expect(weeklyOption!.y - (dailyOption!.y + dailyOption!.height)).toBeCloseTo(1)
  await page.keyboard.press('Escape')
  await expect(filterMenu).toBeHidden()
  await filters.press('Enter')
  await expect(filterMenu).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(option('Interval', 'Monthly')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu', { name: 'Interval', exact: true })).toBeHidden()
  await expect(filterMenu).toBeHidden()
  await expect(insights).toBeVisible()
  const providerRequest = page.waitForRequest((request) => {
    const url = new URL(request.url())
    return url.pathname.endsWith('/insights') && url.searchParams.get('provider') === model.provider
  })
  await chooseFilter('Provider', 'OpenAI')
  await providerRequest
  await expect(option('Provider', 'llama.cpp')).toBeVisible()
  await chooseFilter('Model', 'example-model')
  const providerChip = overview.getByRole('button', { name: 'Remove provider filter: OpenAI' })
  const modelChip = overview.getByRole('button', { name: 'Remove model filter: example-model' })
  await expect(providerChip).toBeVisible()
  await expect(modelChip).toBeVisible()
  await page.keyboard.press('Escape')
  await modelChip.press('Enter')
  await expect(modelChip).toHaveCount(0)
  await expect(providerChip).toBeVisible()
  await expect(filters).toBeFocused()
  await providerChip.click()
  await expect(providerChip).toHaveCount(0)
  await expect(storyCards).toHaveText(storyCopy)
  expect(lifetimeReads).toBe(1)

  const turnsRadio = rhythm.getByRole('radio', { name: 'Turns' })
  const tokensRadio = rhythm.getByRole('radio', { name: 'Tokens' })
  const [turnsBox, tokensBox, filterBox, periodBox] = await Promise.all([
    turnsRadio.boundingBox(), tokensRadio.boundingBox(), filters.boundingBox(), period.boundingBox()
  ])
  expect(turnsBox!.width).toBeCloseTo(tokensBox!.width)
  expect(turnsBox!.height).toEqual(filterBox!.height)
  expect(periodBox!.height).toEqual(filterBox!.height)
  await tokensRadio.check()
  await expect(calendar.getByRole('link', { name: /November 30, 2026 · 35,000 tokens/ }))
    .toHaveAttribute('href', /interval=day/)
  await expect(calendar.getByRole('link', { name: /November 30, 2026 · 35,000 tokens/ }))
    .toHaveAttribute('href', /calendar=true/)
  await expect(calendar.getByRole('link', { name: /Tokens unavailable/ })).toBeVisible()
  await tokensRadio.press('ArrowLeft')
  await expect(turnsRadio).toBeChecked()
  await expect(rhythm.getByRole('button', { name: 'Browse activity by date' })).toHaveCount(0)

  async function expectChart(figure: ReturnType<typeof page.getByRole>): Promise<void> {
    await figure.scrollIntoViewIfNeeded()
    await expect(figure.locator('canvas')).toBeVisible()
  }

  await expectChart(reportedTokens)
  await expectChart(tokensPerTurn)
  await expect(tokensPerTurn.locator('canvas')).toHaveAttribute('data-area-gradient', 'true')
  await expectChart(turnOutcomes)
  const promptCacheShare = page.getByRole('figure', { name: 'Prompt cache share', exact: true })
  await expectChart(promptCacheShare)
  const [mainChart, usageChart, cacheChart, activityChart] = await Promise.all([
    reportedTokens.boundingBox(), tokensPerTurn.boundingBox(), promptCacheShare.boundingBox(), turnOutcomes.boundingBox()
  ])
  expect(usageChart!.width).toBeCloseTo(mainChart!.width)
  expect(cacheChart!.width).toBeCloseTo(usageChart!.width)
  expect(cacheChart!.x).toBeCloseTo(usageChart!.x)
  expect(cacheChart!.y).toBeGreaterThanOrEqual(usageChart!.y + usageChart!.height)
  expect(activityChart!.y).toBeGreaterThan(cacheChart!.y)
  await expectChart(page.getByRole('figure', { name: 'Answer latency', exact: true }))
  const providerChart = page.getByRole('figure', { name: 'Usage by provider', exact: true })
  await expectChart(providerChart)
  const providerData = providerChart.getByRole('button', { name: 'View data' })
  await expect(providerData).toHaveAttribute('aria-expanded', 'false')
  await providerData.press('Enter')
  await expect(providerData).toHaveAttribute('aria-expanded', 'true')
  await expect(providerChart.getByRole('row', { name: 'OpenAI 3 100%' })).toBeVisible()

  async function expectTableFlush(viewport: ReturnType<typeof page.getByRole>): Promise<void> {
    const edges = await viewport.evaluate((element) => {
      const surface = element.closest<HTMLElement>('.dialog-section-surface')!
      const table = element.getBoundingClientRect()
      const { left } = surface.getBoundingClientRect()
      const surfaceStart = left + surface.clientLeft
      return [table.left - surfaceStart, surfaceStart + surface.clientWidth - table.right]
    })
    expect(edges[0]).toBeCloseTo(0)
    expect(edges[1]).toBeCloseTo(0)
  }

  await expectTableFlush(providerChart.getByRole('region', { name: 'Usage by provider data scroll area' }))
  await expect(providerChart.getByRole('columnheader', { name: 'Category' })).toHaveCSS('font-weight', '600')
  await expect(providerChart.getByRole('rowheader', { name: 'OpenAI' })).toHaveCSS('font-weight', '400')
  await expectChart(page.getByRole('figure', { name: 'Usage by model', exact: true }))
  await insights.getByRole('button', { name: 'Model usage details' }).click()
  await expect(insights.getByRole('table', { name: 'Model usage details' }).getByRole('rowheader')).toHaveCSS('font-weight', '400')
  expect(sharing).toBe(false)

  const beforeContext = usageReads
  await section('Context window').hover()
  await expect.poll(() => usageReads).toBe(beforeContext + 1)
  await section('Context window').press('Enter')
  await expect(insights.getByRole('heading', { name: 'Context is everything' })).toBeVisible()
  expect(usageReads).toBe(beforeContext + 1)
  const turnInspector = insights.getByRole('region', { name: 'Inspect a turn' })
  await expect(turnInspector.getByRole('button', { name: /^Turn ·/ })).toBeVisible()
  await expect(turnInspector.getByText('Turn', { exact: true })).toHaveCount(0)
  const periods = insights.getByRole('table', { name: 'Context period comparison' })
  const occupancy = periods.getByRole('row', { name: /Median window used/ }).getByRole('cell')
  const tokensPerPeriod = periods.getByRole('row', { name: /Median tokens per turn/ }).getByRole('cell')
  await expect(occupancy.first()).toContainText('~4%')
  await expect(occupancy.last()).toContainText('20%')
  await expect(occupancy.last()).toContainText('2 of 3 turns measured')
  await expect(tokensPerPeriod.first()).toContainText('17,500')
  await expect(tokensPerPeriod.last()).toContainText('15,000')
  const cache = periods.getByRole('row', { name: /Prompt cache share/ }).getByRole('cell').last()
  await expect(cache).toContainText('25%')
  await expect(cache).toContainText('2 of 3 requests measured')
  await expectChart(page.getByRole('figure', { name: 'Context occupancy over time' }))
  await expect(turnInspector).toContainText('estimated occupancy using the Codex default of 35,000 tokens')
  await expectChart(page.getByRole('figure', { name: 'Prompt composition', exact: true }))
  await expectChart(page.getByRole('figure', { name: 'Context window usage', exact: true }))
  await expect(page.getByRole('table', { name: 'Context component breakdown' }).getByRole('row', {
    name: 'Tool definitions 3,000 21.4% 8.6%'
  })).toBeVisible()

  await section('Repeated first turns').click()
  const firstTurnSearch = page.getByLabel('Find a query')
  await firstTurnSearch.fill('  WEATHER-LIKE  IN SHEN-ZHEN?  ')
  await expect(insights.getByRole('button', { name: /^Query ·/ })).toContainText(ownerQuery)
  await expectChart(page.getByRole('figure', { name: 'Tokens per turn', exact: true }))
  await expectChart(page.getByRole('figure', { name: 'Output rate', exact: true }))
  await expect(page.getByText(/baseline 15,000 tokens · \+33\.3%/u)).toBeVisible()
  await insights.getByRole('button', { name: /^Baseline ·/ }).click()
  const baselineOptions = page.getByRole('menu', { name: 'Baseline', exact: true })
  await baselineOptions.getByRole('menuitemradio', { checked: false }).click()
  await expect(baselineOptions).toBeHidden()
  await expect(page.getByText(/baseline 20,000 tokens · 0%/u)).toBeVisible()
  await firstTurnSearch.fill('weather like in Shenzhen!')
  await expect(insights.getByRole('button', { name: /^Query ·/ })).toHaveCount(0)

  await section('Evaluations').click()
  await expect(page).toHaveURL(/\/insights\/evaluations$/)
  const commitDate = insights.getByRole('button', { name: /^Commit date ·/ })
  await expect(commitDate).toHaveText('All time')
  await commitDate.press('Enter')
  const commitDates = page.getByRole('menu', { name: 'Commit date', exact: true })
  await expect(commitDates.getByRole('menuitemradio', { name: 'All time' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(commitDates).toBeHidden()
  await expect(insights).toBeVisible()
  const tokens = page.getByRole('figure', { name: 'Evaluation token usage', exact: true })
  const evaluations = page.getByRole('table', { name: 'Evaluation runs' })
  await expectChart(tokens)
  await expect(evaluations).toContainText('abcdef123456')
  await expect(evaluations).toContainText('fedcba654321')
  await expectTableFlush(insights.getByRole('region', { name: 'Evaluation runs scroll area' }))
  const archivedRow = evaluations.getByRole('row').filter({ hasText: '1234abcdef56' })
  await expect(archivedRow).toContainText('Jan 29, 2030')
  await expect(archivedRow).toContainText('1 passed · 5 warning')
  const evaluationHeading = insights.getByRole('heading', { name: 'Evaluation runs' })
  const primaryTextColor = await evaluationHeading.evaluate((element) => getComputedStyle(element).color)
  await expect(evaluations.getByRole('columnheader', { name: 'Commit date' })).toHaveCSS('font-weight', '600')
  await expect(evaluations.getByRole('columnheader', { name: 'Commit date' })).toHaveCSS('text-align', 'start')
  await expect(archivedRow.getByRole('rowheader')).toHaveCSS('font-weight', '400')
  await expect(archivedRow.getByRole('rowheader')).toHaveCSS('text-align', 'start')
  await expect(archivedRow.getByRole('cell', { name: '1234abcdef56' })).toHaveCSS('color', primaryTextColor)
  await expect(archivedRow.getByRole('cell', { name: '1234abcdef56' })).toHaveCSS('text-align', 'start')
  const runLink = archivedRow.getByRole('link', { name: 'CI run 1234' })
  await expect(runLink).toHaveAttribute('href', archived.runUrl!)
  await expect(runLink).toHaveCSS('text-decoration-line', 'none')
  await tokens.getByText('View data').click()
  await expect(tokens.getByRole('row').filter({ hasText: 'fedcba654321' }).getByRole('cell', { name: '12,000' })).toHaveCount(2)
  await expect(tokens.getByRole('row').filter({ hasText: '1234abcdef56' }).getByRole('cell', { name: '12,000' })).toHaveCount(2)
  await chooseFilter('Scenario', 'selected-lookup')
  await expect(tokens.getByRole('row').filter({ hasText: '1234abcdef56' }).getByRole('cell', { name: '2,000' })).toHaveCount(2)
  await chooseFilter('Scenario', 'All scenarios')
  await chooseFilter('Source', 'Development')
  await page.keyboard.press('Escape')
  await expect(filterMenu).toBeHidden()
  await expect(page.getByRole('table', { name: 'Evaluation runs' }).getByRole('row')).toHaveCount(2)
  await section('Overview').click()
  await section('Evaluations').click()
  await expect(page.getByRole('table', { name: 'Evaluation runs' })).toContainText('1234abcdef56')
  expect(requestedEvaluations).toEqual([{}, { scenario: 'selected-lookup' }, { source: 'development' }])

  await page.keyboard.press('Escape')
  await expect(insights).toHaveCount(0)
  await page.goForward()
  await expect(section('Overview')).toHaveAttribute('aria-current', 'page')
  await reportedTokens.getByText('View data').click()
  await expect(reportedTokens.getByRole('link').last()).toHaveAttribute('href', /bucket=/)
  await reportedTokens.getByText('View data').click()
  await calendarDay.press('Enter')
  await expect(page).toHaveURL(/\/insights\/sessions\?.*bucket=/u)
  const usage = page.getByRole('region', { name: 'Session usage' })
  await expect(usage.getByText('Foreground agent usage', { exact: false })).toHaveCount(0)
  await expect(usage.getByRole('button', { name: 'Show whole period' })).toBeVisible()
  const sessionsChart = usage.getByRole('figure', { name: 'Input tokens by session' })
  const turnsChart = usage.getByRole('figure', { name: 'Input tokens by turn' })
  const requestsChart = usage.getByRole('figure', { name: 'Input and cache use by request' })
  const durationChart = usage.getByRole('figure', { name: 'Time spent in tools' })
  const sessionsCanvas = sessionsChart.locator('canvas')
  await expect(sessionsCanvas).toBeVisible()
  const sessionTableViewport = usage.getByRole('region', { name: 'Usage by session scroll area' })
  await expect(sessionTableViewport.getByRole('columnheader', { name: 'Session', exact: true })).toHaveCSS('vertical-align', 'middle')
  expect(await sessionTableViewport.evaluate((element) => {
    const surface = element.closest<HTMLElement>('.dialog-section-surface')!
    return element.getBoundingClientRect().top - surface.getBoundingClientRect().top - surface.clientTop
  })).toBeCloseTo(0)
  const sessionPages = usage.getByRole('navigation', { name: 'Usage details pages' })
  const previousPage = sessionPages.getByRole('button', { name: 'Previous page' })
  const nextPage = sessionPages.getByRole('button', { name: 'Next page' })
  await expect(sessionPages.getByRole('status')).toHaveText('1/8')
  await expect(previousPage).toBeDisabled()
  await expect(previousPage).toHaveText('')
  await expect(nextPage).toHaveText('')
  await nextPage.press('Enter')
  await expect(sessionPages.getByRole('status')).toHaveText('2/8')
  await expect(usage.getByRole('link', { name: 'Later session' })).toBeVisible()
  await previousPage.click()
  await expect(sessionPages.getByRole('status')).toHaveText('1/8')
  const sessionsBounds = (await sessionsCanvas.boundingBox())!
  await sessionsCanvas.click({ position: { x: sessionsBounds.width * 0.6, y: sessionsBounds.height / 2 - 9 } })
  await expectChart(turnsChart)
  const usageByTurn = usage.getByRole('table', { name: 'Usage by turn' })
  await expect(usageByTurn).toBeVisible()
  const sessionTotal = usageByTurn.getByRole('row', { name: /^Session total/ })
  await expect(sessionTotal).toHaveCSS('border-top-width', '1px')
  await expect(sessionTotal.getByRole('rowheader')).toHaveCSS('border-bottom-width', '0px')
  const turnLink = usage.getByRole('link', { name: ownerQuery })
  await expect(turnLink).toHaveCSS('text-decoration-line', 'none')
  await expect(turnLink).toHaveCSS('font-weight', '400')
  await turnLink.press('Enter')
  await expect(page).toHaveURL(/\/insights\/sessions\/[^/]+\/turns\/owner-turn\?/u)
  const turnUrl = page.url()
  const turnActivity = page.getByRole('table', { name: 'Turn activity' })
  const toolsTab = usage.getByRole('tab', { name: 'Tools', exact: true })
  const requestsTab = usage.getByRole('tab', { name: 'Model requests', exact: true })
  const modelRequest = usage.getByRole('button', { name: /^Model request ·/ })
  await expectChart(requestsChart)
  await expect(durationChart).toHaveCount(0)
  await expect(turnActivity).toBeVisible()
  await modelRequest.click()
  const modelRequests = page.getByRole('menu', { name: 'Model request', exact: true })
  await modelRequests.getByRole('menuitemradio', { name: 'Request 2 · tool request' }).click()
  await expect(modelRequests).toBeHidden()
  await expect(usage.getByText('OpenAI / example-model · completed')).toBeVisible()
  await expect(usage.getByText('I recorded changes to tool schemas (1 added).')).toBeVisible()
  await toolsTab.press('Enter')
  await expectChart(durationChart)
  await expect(requestsChart).toHaveCount(0)
  await usage.getByRole('radio', { name: 'Saved output' }).check()
  await expectChart(usage.getByRole('figure', { name: 'Saved tool output' }))
  await requestsTab.click()
  await expect(modelRequest).toHaveText('Request 2 · tool request')
  await expect(turnActivity.getByRole('row', { name: /tool request/ })).toContainText('3,100')
  await expect(turnActivity.getByRole('row', { name: /tool request/ })).toContainText('Tool schemas (1 added)')
  await expect(turnActivity.getByRole('row', { name: /weather.forecast/ })).toContainText('1,024 B')
  await expect(page.getByText('I saved details for 1 of 2 tool calls.')).toBeVisible()
  await page.goBack()
  await expect(turnsChart).toBeVisible()
  await page.goBack()
  await expect(sessionsChart).toBeVisible()
  await page.goForward()
  await page.goForward()
  await expect(requestsChart).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(insights).toHaveCount(0)
  await page.goto(turnUrl)
  await expectChart(requestsChart)
  await page.reload()
  await expectChart(requestsChart)
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await page.getByRole('link', { name: 'Privacy and security', exact: true }).click()
  const settingCopy = page.getByRole('group', { name: 'Share anonymous metrics' }).locator('.dialog-section-row-copy')
  const settingSpacing = await copySpacing(settingCopy)
  expect(metricSpacing).toEqual(metricSpacing.map(() => settingSpacing))
  const sharingSwitch = page.getByRole('switch', { name: 'Share anonymous metrics' })
  await expect(sharingSwitch).not.toBeChecked()
  await sharingSwitch.click()
  await expect(sharingSwitch).toBeDisabled()
  releaseSharing.resolve()
  await expect(sharingSwitch).toBeEnabled()
  await expect(sharingSwitch).toBeChecked()
  await expect(page.locator('.toast')).toHaveCount(0)
  await sharingSwitch.press('Space')
  await expect(sharingSwitch).toBeEnabled()
  await expect(sharingSwitch).not.toBeChecked()
  await expect(page.locator('.toast')).toHaveCount(0)
  await page.getByRole('link', { name: 'Appearance', exact: true }).click()
  await page.getByRole('radio', { name: 'Light', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('insights/overview')
  await expect(page.locator('.new-session-page')).toBeVisible()
  await expect(navigation).toBeHidden()
  await expect(picker).toHaveText('Overview')
  await expect(storyCards).toHaveText(storyCopy)
  expect(await story.evaluate((element) => element.scrollWidth)).toBe(await story.evaluate((element) => element.clientWidth))
  const sectionChoices = page.getByRole('menu', { name: 'Insights section', exact: true })
  await expect(calendarDay).toBeVisible()
  expect(await calendarWeeks.evaluate((element) => element.scrollWidth)).toBeGreaterThan(await calendarWeeks.evaluate((element) => element.clientWidth))
  await chooseFilter('Interval', 'Weekly')
  await expect(overview.getByRole('button', { name: 'Remove interval filter: Weekly' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expectChart(reportedTokens)
  await expectChart(tokensPerTurn)
  const [chartBounds, nextChartBounds] = await Promise.all([
    reportedTokens.boundingBox(), tokensPerTurn.boundingBox()
  ])
  expect(chartBounds!.x + chartBounds!.width).toBeLessThanOrEqual(390)
  expect(nextChartBounds!.x + nextChartBounds!.width).toBeLessThanOrEqual(390)
  expect(nextChartBounds!.y).toBeGreaterThan(chartBounds!.y)
  await page.setViewportSize({ width: 390, height: 300 })
  await picker.press('Enter')
  await expect(sectionChoices.getByRole('menuitemradio', { name: 'Overview' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('End')
  const evaluationsChoice = sectionChoices.getByRole('menuitemradio', { name: 'Evaluations' })
  await expect(evaluationsChoice).toBeFocused()
  await expect(evaluationsChoice).toBeInViewport()
  await sectionChoices.getByRole('menuitemradio', { name: 'Context window' }).click()
  await expect(sectionChoices).toBeHidden()
  await expect(picker).toHaveText('Context window')
  await expect(page).toHaveURL(/\/insights\/context-window$/u)
  await picker.click()
  await expect(sectionChoices).toBeVisible()
  await page.setViewportSize({ width: 1_280, height: 844 })
  await expect(sectionChoices).toBeHidden()
  await expect(navigation).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })

  await page.goto(turnUrl)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await expect(picker).toHaveText('Sessions')
  await expectChart(requestsChart)
  const requestBounds = (await requestsChart.boundingBox())!
  await toolsTab.click()
  await expectChart(durationChart)
  const durationBounds = (await durationChart.boundingBox())!
  expect(requestBounds.x + requestBounds.width).toBeLessThanOrEqual(390)
  expect(durationBounds.x).toBeCloseTo(requestBounds.x)
  expect(durationBounds.width).toBeCloseTo(requestBounds.width)
  await expect(turnActivity).toBeVisible()
  const activityViewport = usage.getByRole('region', { name: 'Turn activity scroll area' })
  await expectTableFlush(activityViewport)
  expect(await activityViewport.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
  await activityViewport.press('ArrowRight')
  await expect.poll(() => activityViewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)

  expect(sharing).toBe(false)
})

test('inspects current and earlier Pulse activity across history pages', async ({ page, ui }) => {
  const startedAt = Date.UTC(2028, 0, 15, 8)
  const shared: PulseTick = {
    id: 'shared', startedAt, trigger: 'scheduled', durationMs: 2_000, outcome: PulseTickOutcome.Shared,
    investigated: true, matter: 'Showcase proposals',
    events: [
      { at: startedAt, phase: 'planning', code: 'lead_selected', detail: 'I was waiting for proposals to open.' },
      { at: startedAt, phase: 'research', code: 'tool_calls', detail: 'Checked the organizer’s page.',
        toolCalls: 1, tools: [{ name: 'search_web.crawlberg.fetchUrl', status: 'success' }] },
      { at: startedAt, phase: 'delivery', code: 'finding_shared', detail: 'Shared the finding in the conversation.' }
    ]
  }
  const saved: PulseTick = {
    ...shared, id: 'saved', outcome: PulseTickOutcome.Saved, matter: 'Proposal requirements',
    events: [{ at: startedAt, phase: 'storage', code: 'finding_saved', detail: 'Saved a draft for later.' }]
  }
  const skipped: PulseTick = {
    ...shared, id: 'skipped', outcome: PulseTickOutcome.Skipped, investigated: false, matter: null,
    trigger: null, durationMs: null, recovered: true,
    events: [{ at: startedAt, phase: 'tick', code: 'recorded_note', detail: 'Skipped during our conversation.' }]
  }
  const nextFollowUp = {
    matter: 'Showcase proposals', question: 'Check when the demo schedule is published.',
    checkAt: startedAt + 3_600_000, expiresAt: startedAt + 7_200_000
  }

  await page.route('**/api/v1/insights/pulse?**', (route) => {
    expect(route.request().headers()['x-leon-insights-profile']).toBe(ui.profile)
    const index = Number(new URL(route.request().url()).searchParams.get('page'))
    const response: PulseInsights = {
      page: index, pages: 2, enabled: true, total: 21, investigated: 2, nextFollowUp,
      outcomes: { [PulseTickOutcome.Shared]: 1, [PulseTickOutcome.Saved]: 1, [PulseTickOutcome.Skipped]: 19 },
      ticks: index === 0 ? [
        shared, saved, ...Array.from({ length: 18 }, (_, tick) => ({ ...skipped, id: `skipped-${tick}` }))
      ] : [skipped]
    }

    return route.fulfill({ json: response })
  })
  await page.goto('insights/pulse')
  const dialog = page.getByRole('dialog', { name: 'Insights', exact: true })
  const pulse = dialog.getByRole('link', { name: 'Pulse', exact: true })
  await expect(pulse).toHaveAttribute('aria-current', 'page')
  await expect(pulse.locator('[data-icon="heart-pulse"][data-icon-variant="line"]:not([data-icon-fallback])')).toBeVisible()
  await expect(dialog.getByText('Pulses', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Pulse history' })).toBeVisible()
  await expect(dialog.getByText('1 saved · 1 shared')).toBeVisible()
  await expect(dialog.getByText(nextFollowUp.question)).toBeVisible()
  await expect(dialog.getByText(shared.events[0]!.detail, { exact: true })).toBeHidden()
  await dialog.locator('summary').filter({ hasText: 'Shared · Showcase proposals' }).press('Enter')
  await expect(dialog.getByText(shared.events[0]!.detail, { exact: true })).toBeVisible()
  await expect(dialog.getByText('search_web.crawlberg.fetchUrl', { exact: true })).toBeVisible()
  await dialog.getByText('Raw events', { exact: true }).filter({ visible: true }).click()
  await expect(dialog.getByText(/"code": "finding_shared"/)).toBeVisible()

  await dialog.getByRole('button', { name: 'Older', exact: true }).click()
  await expect(dialog.getByText('Page 2 of 2')).toBeVisible()
  await expect(dialog.getByText('1 saved · 1 shared')).toBeVisible()
  await expect(dialog.getByText('Shared · Showcase proposals')).toHaveCount(0)
  await expect(dialog.getByText(/Earlier record/)).toBeVisible()
  await dialog.locator('summary').filter({ hasText: 'Skipped' }).click()
  await expect(dialog.getByText('Skipped during our conversation.', { exact: true })).toBeVisible()
})

test('keeps the dialog trigger tooltip closed until a fresh hover or keyboard focus', async ({ page, ui }) => {
  void ui
  await page.goto(SESSION_URL)
  const trigger = page.getByRole('link', { name: 'Settings', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const search = dialog.getByRole('combobox', { name: 'Search settings' })
  const tooltip = page.getByRole('tooltip').filter({ hasText: 'Settings' })

  await trigger.hover()
  await expect(tooltip).toBeVisible()
  await trigger.click()
  await expect(search).toBeFocused()
  await expect(tooltip).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(tooltip).toHaveCount(0)

  await page.getByRole('textbox', { name: 'Message Leon' }).hover()
  await trigger.hover()
  await expect(tooltip).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(search).toBeFocused()
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(tooltip).toHaveCount(0)
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await expect(trigger).toBeFocused()
  await expect(tooltip).toBeVisible()
})

test('opens searchable Settings by keyboard and preserves the conversation draft behind routed dialogs', async ({ page, ui }) => {
  void ui
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: 'Windows' } })
  })
  await page.goto(SESSION_URL)
  const composer = page.getByRole('textbox', { name: 'Message Leon' })
  await composer.fill('Keep this draft')
  await page.keyboard.press('Control+Comma')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const search = settings.getByRole('combobox', { name: 'Search settings' })
  await expect(search).toBeFocused()
  await expect(settings.locator('kbd')).toHaveText('/')
  await expect(page).toHaveURL(/\/settings\/general$/)
  await expect(page.locator('.session-page textarea[name="query"]')).toHaveValue('Keep this draft')
  await expect(settings.locator('.dialog-footer')).toHaveCount(0)
  await search.fill('completion sound')
  await expect(settings.getByRole('option', { name: /App sounds/ })).toBeVisible()
  await search.fill('primary color')
  await expect(settings.getByRole('option', { name: /Accent color/ })).toBeVisible()
  await search.press('ArrowDown')
  await search.press('Enter')
  await expect(page).toHaveURL(/\/settings\/appearance\/accent-color$/)
  const accents = settings.getByRole('group', { name: 'Accent color' })
  await expect(accents).toBeVisible()
  const pink = accents.getByRole('button', { name: 'Leonie pink' })
  await pink.click()
  await expect(pink).toHaveAttribute('aria-pressed', 'true')
  const centers = await pink.evaluate((button) => {
    const swatch = button.querySelector('.workspace-color-dot')!.getBoundingClientRect()
    const ring = button.getBoundingClientRect()
    return { x: swatch.x + swatch.width / 2 - ring.x - ring.width / 2,
      y: swatch.y + swatch.height / 2 - ring.y - ring.height / 2 }
  })
  expect(centers.x).toBeCloseTo(0)
  expect(centers.y).toBeCloseTo(0)
  await settings.getByRole('heading', { name: 'Settings', exact: true }).click()
  await expect(search).not.toBeFocused()
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill('theme')
  await settings.getByRole('option', { name: /Color mode/ }).click()
  await expect(page).toHaveURL(/\/settings\/appearance\/color-mode$/)
  await settings.getByRole('button', { name: 'Close dialog' }).click()
  await expect(settings).toHaveCount(0)
  await expect(composer).toHaveValue('Keep this draft')
  await expect(composer).toBeFocused()
  await page.goForward()
  await expect(settings.getByRole('heading', { name: 'Sounds' })).toBeVisible()
  await expect(search).toHaveValue('')

  await page.goto('settings/appearance/color-mode')
  await expect(page.locator('.new-session-page')).toBeVisible()
  await expect(search).toBeFocused()
  await page.emulateMedia({ colorScheme: 'light' })
  const light = settings.getByRole('radio', { name: 'Light', exact: true })
  const system = settings.getByRole('radio', { name: 'System', exact: true })
  await light.click()
  await expect(light).toBeChecked()
  await light.press('ArrowLeft')
  await expect(system).toBeChecked()
  await expect(system).toBeFocused()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await settings.getByRole('button', { name: 'Close dialog' }).click()
  await expect(page).toHaveURL('/')
  await expect(composer).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.keyboard.press('Control+Comma')
  await expect(search).toBeFocused()
  const bounds = (await settings.boundingBox())!
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
})

test('disables new session suggestions and their generation across reloads', async ({ page, ui }) => {
  await page.goto('/')
  const list = page.getByRole('list', { name: 'Suggested messages' })
  const settings = page.getByRole('link', { name: 'Settings', exact: true })
  const toggle = page.getByRole('switch', { name: 'New session suggestions' })
  const close = page.getByRole('button', { name: 'Close dialog' })

  await expect(list).toBeVisible()
  await settings.click()
  await expect(toggle).toBeChecked()
  await toggle.press('Space')
  await expect(toggle).not.toBeChecked()
  await close.click()
  await expect(list).toBeHidden()

  const beforeReload = ui.requests.length
  await page.reload()
  await settings.click()
  await expect(toggle).not.toBeChecked()
  expect(ui.requests.slice(beforeReload).some((url) => url.pathname.endsWith('/sessions/starters'))).toBe(false)

  await toggle.click()
  await close.click()
  await expect(list).toBeVisible()
})

test('slides from a pressed picker to a section and supports typeahead without selecting early', async ({ page, ui }) => {
  void ui
  await page.setViewportSize({ width: 540, height: 850 })
  await page.goto('settings/general')
  const trigger = page.getByRole('button', { name: /Settings section/ })
  const menu = page.getByRole('menu', { name: 'Settings section' })
  const appearance = menu.getByRole('menuitemradio', { name: 'Appearance' })

  await trigger.hover()
  await page.mouse.down()
  await expect(menu).toBeVisible()
  await appearance.hover()
  await expect(page).toHaveURL(/settings\/general$/)
  await page.mouse.up()
  await expect(page).toHaveURL(/settings\/appearance$/)
  await expect(menu).toBeHidden()

  await trigger.hover()
  await page.mouse.down()
  await page.mouse.move(1, 1)
  await page.mouse.up()
  await expect(menu).toBeHidden()
  await expect(page).toHaveURL(/settings\/appearance$/)

  await trigger.click()
  await expect(menu).toBeVisible()
  await page.keyboard.type('gen')
  await expect(menu.getByRole('menuitemradio', { name: 'General' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(page).toHaveURL(/settings\/appearance$/)
})

test.describe('touch pickers', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('opens on hold, selects on release and keeps ordinary taps working', async ({ page, ui }) => {
    void ui
    await page.goto('settings/general')
    const trigger = page.getByRole('button', { name: /Settings section/ })
    const menu = page.getByRole('menu', { name: 'Settings section' })
    const input = await page.context().newCDPSession(page)
    const start = (await trigger.boundingBox())!

    await input.send('Input.dispatchTouchEvent', { type: 'touchStart',
      touchPoints: [{ x: start.x + start.width / 2, y: start.y + start.height / 2 }] })
    await expect(menu).toBeVisible()
    const appearance = menu.getByRole('menuitemradio', { name: 'Appearance' })
    const end = (await appearance.boundingBox())!
    await input.send('Input.dispatchTouchEvent', { type: 'touchMove',
      touchPoints: [{ x: end.x + end.width / 2, y: end.y + end.height / 2 }] })
    await expect(page).toHaveURL(/settings\/general$/)
    await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(page).toHaveURL(/settings\/appearance$/)
    await expect(menu).toBeHidden()
    await trigger.tap()
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitemradio', { name: 'General' }).tap()
    await expect(page).toHaveURL(/settings\/general$/)
  })
})
