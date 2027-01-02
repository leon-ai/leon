import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import release from '../../../release.json' with { type: 'json' }
import { UPDATE_CHANGELOG_SECTIONS } from '../../../bridges/runtime/contracts/updates'
import { AURORA_QUERY_EXAMPLES } from '../../fixtures/aurora'
import { createConnectionPreview } from '../../fixtures/connections'
import { finishFiniteAnimations, expectTrailingSelection } from '../e2e/fixtures'
import { createFeedPreviewExamples } from '../../fixtures/feed-preview'

const CONNECTIONS = [...fs.globSync('tools/*/*/tool.json')].flatMap((file) => {
  const connection = createConnectionPreview(JSON.parse(fs.readFileSync(file, 'utf8')))

  return connection ? [connection] : []
})

for (const [theme, reducedMotion] of [['light', 'reduce'], ['dark', 'no-preference']] as const) {
  test(`styles searchable selections like medium inputs (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const medium = page.getByLabel('A short title', { exact: true }).locator('..')
    await expect(medium).toHaveCSS('height', '30px')
    await expect(page.getByLabel('A small idea', { exact: true })).toHaveCSS('height', '26px')
    const background = await medium.evaluate((field) => getComputedStyle(field).backgroundColor)
    for (const name of ['Choose a moment', 'Day of the month', 'Make room for']) {
      const search = page.getByRole('combobox', { name, exact: true })
      await expect(search).toHaveCSS('height', '30px')
      await expect(search).toHaveCSS('background-color', background)
      await expect(search).not.toHaveCSS('border-radius', '0px')
    }
  })

  test(`keeps Clear inside the input without covering text (${theme})`, async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const input = page.getByLabel('A short title', { exact: true })
    const control = input.locator('..')
    const clear = control.getByRole('button', { name: 'Clear', exact: true })
    await input.fill('A long title that scrolls past the end of the input '.repeat(3))
    const field = (await control.boundingBox())!
    const text = (await input.boundingBox())!
    const button = (await clear.boundingBox())!
    expect(text.x + text.width).toBeLessThanOrEqual(button.x)
    expect(button.y - field.y).toBeCloseTo(3)
    expect(field.y + field.height - button.y - button.height).toBeCloseTo(3)
    expect(field.x + field.width - button.x - button.width).toBeCloseTo(3)
    await control.screenshot({ path: testInfo.outputPath('clear.png'), animations: 'disabled' })
    await clear.click()
    await expect(input).toHaveValue('')
  })

  test(`matches primary button and owner message borders when the accent changes (${theme})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    const primary = page.getByRole('region', { name: 'Buttons', exact: true })
      .getByRole('button', { name: 'Continue', exact: true })
    const feed = page.getByRole('region', { name: 'Feed preview', exact: true })
    const ownerMessage = feed.locator('.owner-message')
    let blueBorder = ''

    for (const accent of ['blue', 'pink']) {
      await page.locator('html').evaluate((root, value) => root.setAttribute('data-accent', value), accent)
      const border = await primary.evaluate((button) => getComputedStyle(button, '::before').backgroundImage)
      expect(border).toContain('linear-gradient')
      if (accent === 'blue') {
        blueBorder = border
      } else {
        expect(border).not.toBe(blueBorder)
      }

      await page.getByRole('button', { name: 'Feed', exact: true }).click()
      await feed.getByRole('combobox', { name: 'Feed example', exact: true }).selectOption('completed-no-plan')
      await expect(ownerMessage).toBeVisible()
      await expect.poll(() => ownerMessage.evaluate((message) => getComputedStyle(message).backgroundImage))
        .toContain(border)
      await page.getByRole('button', { name: 'Components', exact: true }).click()
    }
  })

  test(`explores real feed activity states and complete turns without API requests (${theme}, ${reducedMotion})`, async ({ page }, testInfo) => {
    const unexpectedRequests: string[] = []
    const errors: string[] = []
    const origin = new URL(testInfo.project.use.baseURL!).origin
    const modules: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('request', (request) => {
      if (request.url().startsWith('data:') || request.url().startsWith('blob:')) {
        return
      }
      const url = new URL(request.url())
      modules.push(url.pathname)
      if (url.origin !== origin || url.pathname.startsWith('/api/')) {
        unexpectedRequests.push(request.url())
      }
    })
    await page.emulateMedia({ reducedMotion })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    expect(modules.some((url) => url.includes('/feed-preview-'))).toBe(false)
    await page.getByRole('button', { name: 'Feed', exact: true }).click()
    const feed = page.getByRole('region', { name: 'Feed preview', exact: true })
    const chooser = feed.getByRole('combobox', { name: 'Feed example', exact: true })
    await expect(chooser).toBeVisible()
    expect(modules.some((url) => url.includes('/feed-preview-') && url.endsWith('.js'))).toBe(true)
    const download = feed.getByRole('region', { name: 'Downloads', exact: true })
    await expect(download.getByRole('progressbar')).toBeVisible()
    await finishFiniteAnimations(feed)
    await download.screenshot({ path: testInfo.outputPath(`feed-download-${theme}.png`) })
    for (const status of ['preparing', 'running', 'success', 'error']) {
      await expect(feed.locator(`.tool-call-${status}`).first()).toBeVisible()
    }
    const check = feed.getByRole('button', { name: /^Check the project/ })
    await check.click()
    const call = feed.locator('.tool-call').filter({ has: page.getByRole('button', { name: /^Check the project/ }) })
    await expect(call.getByRole('region', { name: 'Tool output', exact: true })).toContainText('No warnings or errors.')
    await call.getByRole('button', { name: 'View details', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Check the project', exact: true })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('tab', { name: 'Input', exact: true }).click()
    await expect(dialog.getByRole('region', { name: 'Input JSON', exact: true })).toContainText('pnpm lint')
    await dialog.getByRole('tab', { name: 'Output', exact: true }).click()
    await expect(dialog.getByRole('region', { name: 'Output JSON', exact: true })).toContainText('No warnings or errors.')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await feed.getByRole('button', { name: /^Update the example greeting/ }).click()
    await expect(feed.locator('.tool-changes')).toBeVisible()
    await expect.poll(() => feed.locator('.tool-changes').evaluate((element) =>
      element.querySelector('diffs-container')?.shadowRoot?.querySelector('pre')?.textContent ?? ''
    )).toContain('Welcome home')
    await chooser.selectOption('plan')
    for (const status of ['pending', 'in_progress', 'completed', 'error']) {
      await expect(feed.locator(`.task-list-item-${status}`)).toHaveCount(1)
    }
    const marker = feed.locator('.task-list-item-in_progress .loader-xs .loader-indicator')
    await expect(marker).toHaveCSS('width', '12px')
    await expect.poll(() => marker.evaluate((element) => getComputedStyle(element, '::before').animationName))
      .toBe(reducedMotion === 'reduce' ? 'none' : 'loader-indicator-pulse')
    await finishFiniteAnimations(feed)
    await feed.screenshot({ path: testInfo.outputPath(`feed-plan-${theme}.png`) })
    const examples = createFeedPreviewExamples(Date.now())
    for (const example of examples) {
      await chooser.selectOption(example.id)
      await expect(feed.getByRole('heading', { name: example.title, exact: true })).toBeVisible()
      await expect(feed.locator('.leon-message')).toHaveCount(1)
      if (example.kind === 'turn') {
        await expect(feed.locator('.owner-message')).toContainText('Check the project')
      }
    }
    await chooser.selectOption('model-preparation')
    const prompt = feed.getByRole('region', { name: 'Leon’s prompt prefill', exact: true })
    await expect(prompt.getByRole('progressbar')).toHaveText('64%')
    await expect(feed.getByRole('alert')).toHaveText('I couldn’t load my local model.')
    await finishFiniteAnimations(feed)
    await prompt.screenshot({ path: testInfo.outputPath(`feed-prompt-${theme}.png`) })
    await chooser.selectOption('code')
    for (const language of ['TypeScript', 'Python']) {
      const logo = feed.locator('.markdown-code-header').getByRole('img', { name: language, exact: true })
      await expect(logo).toHaveCSS('width', '16px')
      await expect(logo).toHaveCSS('height', '16px')
    }
    await feed.screenshot({ path: testInfo.outputPath(`feed-code-${theme}.png`) })
    await chooser.selectOption('completed-no-plan')
    await feed.getByRole('button', { name: 'Worked for 12s', exact: true }).click()
    await expect(feed.getByRole('region', { name: 'Leon’s review', exact: true })).toContainText('Reviewed for 1s')
    await expect(feed.getByRole('region', { name: 'Leon’s final answer', exact: true })).toContainText('The project checks are complete.')
    await expect(feed.getByRole('complementary', { name: 'FYI', exact: true })).toBeVisible()
    const actions = feed.getByRole('group', { name: 'Answer actions', exact: true })
    await actions.hover()
    await actions.getByRole('button', { name: 'Turn info', exact: true }).click()
    await expect(page.getByLabel('Token metrics', { exact: true })).toContainText('2,400 in')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Narrow preview', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    for (const id of ['tools', 'plan', 'browser-access', 'completed-plan']) {
      await chooser.selectOption(id)
      if (id === 'browser-access') {
        await expect(feed.getByRole('region', { name: 'Browser access' })).toContainText('Open this conversation in Leon Desktop')
      }
      if (id === 'completed-plan') {
        await feed.getByRole('button', { name: 'Worked for 12s', exact: true }).click()
        await feed.getByRole('button', { name: 'Completed plan for 7s', exact: true }).click()
      }
      await finishFiniteAnimations(feed)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await feed.screenshot({ path: testInfo.outputPath(`feed-${id}-${theme}-narrow.png`) })
    }
    await feed.getByRole('button', { name: 'Replay example', exact: true }).click()
    await expect(feed.getByRole('button', { name: 'Worked for 12s', exact: true })).toHaveAttribute('aria-expanded', 'false')
    await page.getByRole('button', { name: 'Components', exact: true }).click()
    await expect(feed).toHaveCount(0)
    await expect.poll(() => page.workers().length).toBe(0)
    expect(errors).toEqual([])
    expect(unexpectedRequests).toEqual([])
  })
}

test('slides connection details as one reversible block and releases cancelled exits', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Connections', exact: true }).click()
  await page.getByRole('combobox', { name: 'Connection', exact: true }).selectOption('productivity_collaboration.notion')
  const card = page.getByRole('region', { name: 'Notion', exact: true })
  const open = card.getByRole('button', { name: 'Display OAuth settings', exact: true })
  const back = card.getByRole('button', { name: 'Back', exact: true })
  const collapse = card.locator('.aurora-connection-collapse')
  const field = card.getByLabel('Client ID', { exact: true })
  const footer = card.locator('footer')
  const closedTop = (await footer.boundingBox())!.y

  await open.click()
  await expect(field).toBeVisible()
  await finishFiniteAnimations(card)
  const openTop = (await footer.boundingBox())!.y
  await field.fill('unsaved-preview-value')
  // Pause browser-owned motion at its midpoint to inspect layout without sleeps.
  await back.evaluate(async (button: HTMLButtonElement) => {
    const block = button.closest('section')!.querySelector('.aurora-connection-collapse')!
    button.click()
    await new Promise(requestAnimationFrame)
    for (const animation of block.getAnimations()) {
      animation.pause()
      animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2
    }
  })
  await expect(collapse).toHaveAttribute('inert', '')
  await expect(collapse).toHaveAttribute('aria-hidden', 'true')
  await expect(field).toHaveValue('')
  const middleTop = (await footer.boundingBox())!.y
  expect(middleTop).toBeGreaterThan(closedTop)
  expect(middleTop).toBeLessThan(openTop)
  await collapse.evaluate((element) => {
    for (const animation of element.getAnimations()) {
      animation.finish()
    }
  })
  await expect(collapse).toHaveCount(0)
  expect(Math.abs((await footer.boundingBox())!.y - closedTop)).toBeLessThan(1)

  await open.click()
  await finishFiniteAnimations(card)
  await back.evaluate(async (button: HTMLButtonElement) => {
    const block = button.closest('section')!.querySelector('.aurora-connection-collapse')!
    button.click()
    await new Promise(requestAnimationFrame)
    for (const animation of block.getAnimations()) {
      animation.pause()
    }
  })
  // A new screen must survive the previous screen's pending exit cleanup.
  await open.evaluate((button: HTMLButtonElement) => button.click())
  await finishFiniteAnimations(card)
  await expect(field).toBeVisible()
  await expect(collapse).toHaveAttribute('aria-hidden', 'false')
  await back.evaluate(async (button: HTMLButtonElement) => {
    const block = button.closest('section')!.querySelector('.aurora-connection-collapse')!
    button.click()
    await new Promise(requestAnimationFrame)
    for (const animation of block.getAnimations()) {
      animation.cancel()
    }
  })
  await expect(collapse).toHaveCount(0)
})

for (const motion of ['reduced', 'zero duration'] as const) {
  test(`releases connection fields when closing with ${motion} motion`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion === 'reduced' ? 'reduce' : 'no-preference' })
    await page.goto('/aurora.html')
    if (motion === 'zero duration') {
      await page.addStyleTag({ content: '.aurora-connection-collapse { transition-duration: 0s; }' })
    }
    await page.getByRole('button', { name: 'Connections', exact: true }).click()
    await page.getByRole('combobox', { name: 'Connection', exact: true }).selectOption('productivity_collaboration.notion')
    const card = page.getByRole('region', { name: 'Notion', exact: true })
    await card.getByRole('button', { name: 'Display OAuth settings', exact: true }).click()
    await card.getByLabel('Client ID', { exact: true }).fill('unsaved-preview-value')
    await card.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(card.locator('.aurora-connection-body')).toHaveCount(0)
    await card.getByRole('button', { name: 'Display OAuth settings', exact: true }).click()
    await expect(card.getByLabel('Client ID', { exact: true })).toHaveValue('')
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`previews declared connections and their setup states without external requests (${theme})`, async ({ page }, testInfo) => {
    const external: string[] = []
    const origin = new URL(testInfo.project.use.baseURL!).origin
    page.on('request', (request) => {
      if (!request.url().startsWith('data:') && new URL(request.url()).origin !== origin) {
        external.push(request.url())
      }
    })
    await page.emulateMedia({ reducedMotion: theme === 'light' ? 'reduce' : 'no-preference' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await page.getByRole('button', { name: 'Connections', exact: true }).click()
    const chooser = page.getByRole('combobox', { name: 'Connection', exact: true })
    await expect(chooser.getByRole('option')).toHaveCount(CONNECTIONS.length)
    for (const connection of CONNECTIONS) {
      const name = connection.name
      await chooser.selectOption(connection.provider)
      const card = page.getByRole('region', { name, exact: true })
      if (connection.logo) {
        const logo = card.locator('.aurora-connection-icon img.package-icon')
        await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true)
      }
      await expect(card.locator('.aurora-connection-icon')).toHaveCSS('width', '48px')
      await expect(card.locator('.aurora-connection-icon')).toHaveCSS('height', '48px')
      await expect(card.locator('.aurora-connection-identity h3')).toHaveCSS('font-size', '18px')
      await expect(card.locator('.aurora-connection-identity h3')).toHaveCSS('font-weight', '600')
      await expect(card.locator('.aurora-connection-identity p')).toHaveCSS('font-size', '16px')
      await expect(card.getByRole('button', { name: 'Refresh status', exact: true })).toHaveCount(0)
      const state = page.getByRole('combobox', { name: 'Preview state' })
      for (const [value, label] of [['adding', 'Adding…'], ['enabling', 'Enabling…'], ['loading', 'Loading…']] as const) {
        await state.selectOption(value)
        const pending = card.getByRole('button', { name: label, exact: true })
        await expect(pending).toBeDisabled()
        await expect(pending.locator('.loader-indicator')).toBeVisible()
      }
      await state.selectOption('installation')
      const add = card.getByRole('button', { name: `Add ${name}`, exact: true })
      await expect(add).toHaveText('Add')
      await add.click()
      await expect(card.getByRole('button', { name: `Connect ${name}`, exact: true })).toHaveText('Connect')
      await expect(card.locator('input')).toHaveCount(0)
      await expect(card.locator('header').getByRole('button')).toHaveCount(0)
      const footer = card.locator('footer')
      await expect(footer.getByRole('button', { name: `Connect ${name}`, exact: true })).toBeVisible()
      await expect(footer).toHaveCSS('padding', '12px 16px')
      await expect(footer).toHaveCSS('gap', '8px')
      expect(await footer.evaluate((element) => {
        const styles = getComputedStyle(document.documentElement)
        const probe = document.createElement('span')
        probe.style.color = styles.getPropertyValue('--color-surface')
        document.body.append(probe)
        const surface = getComputedStyle(probe).color
        probe.remove()

        return getComputedStyle(element).backgroundColor === surface
      })).toBe(true)
      if (connection.serverURL) {
        await expect(card.locator('.aurora-connection-body')).toHaveCount(0)
        await footer.getByRole('button', { name: 'Display OAuth settings', exact: true }).click()
        await expect(card.getByLabel('Client ID', { exact: true })).toBeVisible()
        await card.getByLabel('Client ID', { exact: true }).fill('unsaved-preview-client')
        await footer.getByRole('button', { name: 'Back', exact: true }).click()
        await expect(card.locator('input')).toHaveCount(0)
        await expect(card.locator('.aurora-connection-body')).toHaveCount(0)
        await card.screenshot({ path: testInfo.outputPath(`${connection.provider}-initial-${theme}.png`) })
      }
      await card.getByRole('button', { name: `Connect ${name}`, exact: true }).click()
      const method = connection.methods['oauth'] ?? connection.methods['api_key']!
      const needsApplication = Object.keys(method.settings).length > 0
      if (needsApplication) {
        const instructions = card.getByRole('list')
        await expect(instructions).toHaveCSS('list-style-type', 'decimal')
        await expect(instructions).toHaveCSS('list-style-position', 'inside')
        await expect(instructions).toHaveCSS('padding-left', '0px')
        await expect(instructions).toHaveCSS('font-size', '16px')
        await expect(instructions.getByRole('link').first()).toHaveAttribute('href', method.setup_url)
        await expect(card.locator('details')).toHaveCount(0)
        await expect(card.getByRole('button', { name: 'Back to setup instructions' })).toHaveCount(0)
        const connect = card.getByRole('button', { name: `Connect ${name}`, exact: true })
        await expect(connect).toBeDisabled()
        await expect(card.locator('header').getByRole('button')).toHaveCount(0)
        await expect(footer.getByRole('button', { name: `Connect ${name}`, exact: true })).toBeVisible()
        await footer.getByRole('button', { name: 'Back', exact: true }).click()
        await expect(card.locator('input')).toHaveCount(0)
        await connect.click()
        await expect(connect).toBeDisabled()
        const fields = card.locator('input')
        for (const field of await fields.all()) {
          await field.fill(' ')
        }
        await expect(connect).toBeDisabled()
        for (const field of await card.locator('input').all()) {
          await field.fill('preview-only-value')
        }
        if (name === 'TickTick' || name === 'Gmail') {
          await expect(card.getByLabel('Client secret', { exact: true })).toHaveAttribute('type', 'password')
        }
        const help = card.getByRole('button', { name: 'Set it up for me', exact: true })
        if (await help.count()) {
          const divider = card.getByRole('separator', { name: 'or', exact: true })
          await expect(divider).toBeVisible()
          await expect.poll(() => help.evaluate((button) => {
            const divider = button.parentElement!.querySelector('[role="separator"]')!

            return button.getBoundingClientRect().y - divider.getBoundingClientRect().bottom
          })).toBeGreaterThan(0)
          await page.setViewportSize({ width: 390, height: 844 })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await expect.poll(() => help.evaluate((button) => {
            const instructions = button.closest('.aurora-connection-body')!.querySelector('ol')!

            return button.getBoundingClientRect().y - instructions.getBoundingClientRect().bottom
          })).toBeGreaterThan(0)
          await page.setViewportSize({ width: 1_512, height: 982 })
        }
        await card.screenshot({ path: testInfo.outputPath(`${connection.provider}-${theme}.png`) })
        await card.getByRole('button', { name: `Connect ${name}`, exact: true }).click()
      }
      if (connection.methods['oauth']) {
        const connecting = card.getByRole('button', { name: 'Connecting…', exact: true })
        await expect(connecting).toBeDisabled()
        await expect(connecting).toHaveAttribute('aria-busy', 'true')
        expect(await connecting.evaluate((button) => getComputedStyle(button).color ===
          getComputedStyle(button.querySelector('.loader-indicator')!).color)).toBe(true)
        await page.getByRole('button', { name: 'Finish authorization', exact: true }).click()
      }
      await expect(card.locator('header .status-success')).toHaveText('Connected')
      await expect(card.locator('header .status-success .status-dot')).toBeVisible()
      await expect(card.getByRole('button', { name: 'Connected', exact: true })).toHaveCount(0)
      await card.screenshot({ path: testInfo.outputPath(`${connection.provider}-connected-${theme}.png`) })
      const continuation = card.getByRole('button', { name: 'Continue', exact: true })
      await expect(continuation).toHaveClass(/button-primary/)
      expect(await continuation.evaluate((button) => {
        const bounds = button.getBoundingClientRect()
        const parent = button.parentElement!.getBoundingClientRect()

        return Math.abs(bounds.right - parent.right + parseFloat(getComputedStyle(button.parentElement!).paddingRight))
      })).toBeLessThan(1)
      await continuation.click()
      await expect(continuation).toHaveCount(0)
      await state.selectOption('failed')
      await expect(card.getByRole('alert')).toContainText('I couldn’t complete this step')
      await expect(card.locator('header .status-error .status-dot')).toBeVisible()
      if (connection.methods['oauth']) {
        await state.selectOption('cancelled')
        await expect(card.getByRole('status')).toContainText('Authorization was cancelled')
        await expect(card.locator('header .status-warning .status-dot')).toBeVisible()
      }
      if (connection.methods['api_key'] && connection.methods['oauth']) {
        await page.getByRole('combobox', { name: 'Preview configuration' }).selectOption('fallback')
        await card.getByRole('button', { name: `Connect ${name}`, exact: true }).click()
        const token = card.getByLabel('Access token', { exact: true })
        await token.fill('preview-only-token')
        await token.press('Enter')
        await expect(card.locator('header .status-success')).toHaveText('Connected')
      }
    }
    await chooser.selectOption('music_audio.spotify')
    const spotify = page.getByRole('region', { name: 'Spotify', exact: true })
    await spotify.getByRole('button', { name: 'Connect Spotify', exact: true }).click()
    await expect(spotify.getByText('Redirect URI', { exact: true })).toBeVisible()
    await expect(spotify.locator('input[type="password"]')).toHaveCount(0)
    await spotify.getByLabel('Client ID', { exact: true }).fill('sample-client')
    await spotify.getByRole('button', { name: 'Connect Spotify', exact: true }).click()
    await expect(spotify.getByRole('button', { name: 'Connecting…', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'Finish authorization', exact: true }).click()
    await expect(spotify.locator('header .status-success')).toHaveText('Connected')
    await page.getByRole('combobox', { name: 'Preview configuration' }).selectOption('ready')
    await expect(spotify.locator('input')).toHaveCount(0)
    await expect(spotify.getByRole('button', { name: 'Set up manually', exact: true })).toHaveCount(0)
    await spotify.getByRole('button', { name: 'Connect Spotify', exact: true }).click()
    await expect(spotify.getByRole('button', { name: 'Connecting…', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'Cancel authorization', exact: true }).click()
    await expect(spotify.getByRole('status')).toContainText('Authorization was cancelled')
    await page.getByRole('combobox', { name: 'Preview state' }).selectOption('failed')
    await expect(spotify.getByRole('alert')).toContainText('I couldn’t complete this step')
    await page.getByRole('combobox', { name: 'Preview configuration' }).selectOption('application')
    await page.getByRole('combobox', { name: 'Preview state' }).selectOption('assisted')
    await expect(spotify.getByLabel('Client ID', { exact: true })).toBeVisible()
    await expect(spotify.getByRole('button', { name: 'Connect Spotify', exact: true })).toBeDisabled()
    await expect(spotify.getByText('You can follow setup progress in the conversation.', { exact: true })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`connections-${theme}.png`), fullPage: true })
    await spotify.screenshot({ path: testInfo.outputPath(`spotify-${theme}.png`) })
    expect(external).toEqual([])
    expect(await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]))).not.toContain('preview-only-token')
  })
}

test('previews actual generated charts, calculations and SVG explanations with local-only submissions', async ({ page }, testInfo) => {
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Generated UI', exact: true }).click()
  const dashboard = page.frameLocator('iframe[title="A little room for reading"]')
  await expect(dashboard.locator('canvas')).toBeVisible()
  await dashboard.getByRole('slider', { name: 'Daily reading goal' }).fill('40')
  await expect(dashboard.locator('#week-total')).toContainText('280 minutes')
  await dashboard.getByRole('button', { name: 'Plan around this goal' }).click()
  await page.getByRole('button', { name: 'Send selection', exact: true }).click()
  await expect(page.getByLabel('Submitted values')).toContainText('40')
  const calculator = page.frameLocator('iframe[title="A small saving habit"]')
  await calculator.getByRole('slider', { name: 'Monthly saving' }).fill('1000')
  await expect(calculator.locator('#yearly')).toHaveText('¥12000')
  await page.screenshot({ path: testInfo.outputPath('generated-ui-light.png'), fullPage: true })
  const light = page.frameLocator('iframe[title="A little light, a little distance"]')
  await light.getByRole('slider', { name: 'Distance in metres' }).fill('2')
  await expect(light.locator('#brightness')).toContainText('25.0%')
  await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
  await expect(calculator.locator('html')).toHaveAttribute('data-theme', 'light')
  await expect(calculator.locator('#yearly')).toHaveText('¥12000')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

for (const theme of ['dark', 'light'] as const) {
  test(`keeps a connected memory overview readable while exploring sources (${theme})`, async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await page.getByRole('searchbox', { name: 'Find a component or widget' }).fill('memory map')
    await page.getByRole('button', { name: 'Generated UI', exact: true }).click()
    const frame = page.frameLocator('iframe[title="A little map of memory"]')
    const element = page.locator('iframe[title="A little map of memory"]')
    await expect(frame.getByRole('button', { name: 'Memory stores', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await frame.getByRole('button', { name: 'Archives', exact: true }).click()
    await expect(frame.getByRole('heading', { name: 'The original conversation', exact: true })).toBeVisible()
    await expect(frame.locator('.memory-context')).toBeVisible()
    await expect(frame.locator('.memory-connections')).toBeVisible()
    await element.screenshot({ path: testInfo.outputPath(`memory-map-${theme}.png`) })
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await frame.locator('body').evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(frame.getByRole('button', { name: 'Archives', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await element.screenshot({ path: testInfo.outputPath(`memory-map-${theme}-narrow.png`) })
  })
}

for (const [theme, reducedMotion] of [['light', 'reduce'], ['dark', 'no-preference']] as const) {
  test(`opens and closes a collapsible list from the keyboard (${theme}, ${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }

    const list = page.getByRole('region', { name: 'Collapsible lists', exact: true })
    const show = list.getByRole('button', { name: 'Show release notes' })
    const hide = list.getByRole('button', { name: 'Hide release notes' })
    const title = list.getByRole('heading', { name: release.title, exact: true })

    await expect(show).toHaveAttribute('aria-expanded', 'false')
    await expect(title).toBeHidden()
    await show.press('Enter')
    await expect(hide).toHaveAttribute('aria-expanded', 'true')
    await expect(title).toBeVisible()
    await hide.press('Space')
    await expect(show).toBeFocused()
    await expect(title).toBeHidden()
  })

  test(`previews shared components in wide and narrow layouts (${theme}, ${reducedMotion})`, async ({ page }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.emulateMedia({ reducedMotion })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page.getByRole('heading', { name: 'Buttons', exact: true })).toBeVisible()
    const buttons = page.getByRole('region', { name: 'Buttons', exact: true })
    const disabled = buttons.getByRole('button', { name: 'Unavailable', exact: true })
    expect(await disabled.evaluate((button) => getComputedStyle(button, '::before').opacity)).toBe('0')
    const saving = buttons.getByRole('button', { name: 'Saving…', exact: true })
    const primaryColor = await buttons.getByRole('button', { name: 'Continue', exact: true })
      .evaluate((button) => getComputedStyle(button).color)
    await expect(saving).toBeDisabled()
    await expect(saving).toHaveCSS('background-clip', 'border-box, border-box')
    expect(await saving.evaluate((button) => getComputedStyle(button, '::before').opacity)).toBe('0')
    await expect(saving).toHaveCSS('cursor', 'wait')
    await expect(saving).toHaveCSS('color', primaryColor)
    await expect(saving.locator('.loader-indicator')).toHaveCSS('color', primaryColor)
    const availability = buttons.getByRole('button', { name: 'Ready when you are', exact: true })
    await expect(availability).toHaveCSS('color', theme === 'light' ? 'rgba(245, 245, 247, 0.66)' : 'rgba(245, 245, 247, 0.33)')
    const disabledBounds = (await availability.boundingBox())!
    await buttons.getByRole('button', { name: 'Toggle availability', exact: true }).click()
    await expect(availability).toBeEnabled()
    if (reducedMotion === 'no-preference') {
      const borderOpacity = await availability.evaluate((button) => {
        const transition = button.getAnimations({ subtree: true }).find((animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === 'opacity')
        if (!transition?.effect) {
          return null
        }
        transition.pause()
        transition.currentTime = Number(transition.effect.getComputedTiming().duration) / 2
        const opacity = Number(getComputedStyle(button, '::before').opacity)
        transition.finish()

        return opacity
      })
      expect(borderOpacity).toBeGreaterThan(0)
      expect(borderOpacity).toBeLessThan(1)
    }
    const enabledBounds = (await availability.boundingBox())!
    expect(enabledBounds.width).toBe(disabledBounds.width)
    expect(enabledBounds.height).toBe(disabledBounds.height)
    await expect(availability).toHaveCSS('font-weight', '400')
    const views = buttons.getByRole('button', { name: 'Choose a view', exact: true })
    await views.press('Enter')
    const choices = page.getByRole('menu', { name: 'Choose a view', exact: true })
    await expectTrailingSelection(choices.getByRole('menuitem', { name: 'Notes', exact: true }))
    await expect(choices.getByRole('menuitem', { name: 'Ideas', exact: true })).toBeFocused()
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect(choices).toBeHidden()
    await expect(views).toBeFocused()
    await views.press('Enter')
    const longChoice = choices.getByRole('menuitem', { name: 'Project planning notes and useful references for later', exact: true })
    await expect(longChoice).toHaveAttribute('aria-current', 'true')
    await expectTrailingSelection(longChoice)
    expect(await longChoice.locator('.dropdown-item-label').evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
    await choices.screenshot({ path: testInfo.outputPath(`dropdown-selection-${theme}.png`) })
    await page.keyboard.press('Escape')
    const compact = buttons.getByRole('button', { name: 'Compact action', exact: true })
    await compact.hover()
    await expect(compact).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    const updateReady = buttons.getByRole('button', { name: 'Restart now', exact: true })
    const updateCheck = buttons.getByRole('button', { name: 'Check for updates', exact: true })
    await expect(updateReady).toHaveText('New')
    await expect(updateCheck).toHaveText('')
    await expect(updateCheck.locator('.app-icon')).toBeVisible()
    expect((await updateReady.boundingBox())!.height).toBe((await updateCheck.boundingBox())!.height)
    const updateAccent = await page.getByRole('region', { name: 'Status', exact: true }).locator('.status-primary.status-md')
      .evaluate((element) => ({ text: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor }))
    await expect(updateReady).toHaveCSS('background-color', updateAccent.background)
    await expect(updateReady.locator('.app-icon')).toHaveCSS('color', updateAccent.text)
    await expect(updateReady.locator('.button-label')).toHaveCSS('color', updateAccent.text)
    await expect(updateReady.locator('.button-label')).toHaveCSS('font-size', '12px')
    await expect(updateCheck).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await compact.hover()
    const iconHoverColor = await compact.locator('.app-icon').evaluate((element) => getComputedStyle(element).color)
    await updateReady.hover()
    await expect(updateReady.locator('.app-icon')).toHaveCSS('color', iconHoverColor)
    await expect(updateReady.locator('.button-label')).toHaveCSS('color', iconHoverColor)
    await expect(page.getByRole('tooltip', { name: 'Restart now', exact: true })).toBeVisible()
    await updateCheck.hover()
    await expect(page.getByRole('tooltip', { name: 'Check for updates', exact: true })).toBeVisible()

    await updateCheck.click()
    const releaseDialog = page.getByRole('dialog', { name: release.title, exact: true })
    await expect(releaseDialog.getByText(release.version, { exact: true })).toBeVisible()
    await releaseDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(releaseDialog).toHaveCount(0)

    const statuses = page.getByRole('region', { name: 'Status', exact: true })
    for (const variant of ['primary', 'secondary', 'success', 'error', 'warning']) {
      const status = statuses.locator(`.status-${variant}.status-md`)
      await expect(status).toBeVisible()
      await expect(status.locator('.status-dot')).toHaveCount(variant === 'secondary' ? 0 : 1)
      if (variant !== 'secondary') {
        expect(await status.evaluate((element) => getComputedStyle(element).color ===
          getComputedStyle(element.querySelector('.status-dot')!).backgroundColor)).toBe(true)
      }
    }
    for (const label of ['New', 'Soon']) {
      await expect(statuses.getByText(label, { exact: true })).toHaveCSS('width', '56px')
    }
    const smallStatus = statuses.getByText('Small', { exact: true })
    await expect(smallStatus).toHaveClass(/status-sm/)
    const smallBounds = (await smallStatus.boundingBox())!
    const regularBounds = (await statuses.getByText('New', { exact: true }).boundingBox())!
    expect(smallBounds.height).toBeLessThan(regularBounds.height)
    expect(smallBounds.width).toBeLessThan(regularBounds.width)
    await statuses.screenshot({ path: testInfo.outputPath(`statuses-${theme}.png`) })
    const callouts = page.getByRole('region', { name: 'Callouts', exact: true })
    await expect(callouts.getByRole('complementary')).toHaveCount(3)
    for (const [variant, icon, statusVariant] of [
      ['info', 'lightbulb', null], ['warning', 'error-warning', 'warning'], ['danger', 'hand', 'error']
    ] as const) {
      const callout = callouts.locator(`.callout-${variant}`)
      await expect(callout.locator(`[data-icon="${icon}"] path`).first()).toBeVisible()
      await expect(callout).toHaveCSS('font-size', '14px')
      if (statusVariant) {
        const colors = await statuses.locator(`.status-${statusVariant}`).evaluate((element) => ({
          color: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor
        }))
        await expect(callout).toHaveCSS('color', colors.color)
        await expect(callout).toHaveCSS('background-color', colors.background)
      }
    }
    await callouts.screenshot({ path: testInfo.outputPath(`callouts-${theme}.png`) })
    for (const [variant, label] of [['success', 'Success'], ['error', 'Error'], ['warning', 'Warning']] as const) {
      await statuses.getByRole('button', { name: `${label} toast`, exact: true }).click()
      const toast = page.locator(`.toast-${variant}`)
      await expect(toast).toBeVisible()
      const status = statuses.locator(`.status-${variant}`)
      const color = await status.evaluate((element) => getComputedStyle(element).color)
      const background = await status.evaluate((element) => getComputedStyle(element).backgroundColor)
      await expect(toast.locator('.toast-icon')).toHaveCSS('color', color)
      await expect(toast.locator('.toast-icon')).toHaveCSS('background-color', background)
      await toast.screenshot({ path: testInfo.outputPath(`toast-${variant}-${theme}.png`) })
      await toast.getByRole('button', { name: 'Close notification', exact: true }).click()
      await expect(toast).toHaveCount(0)
    }
    await page.getByRole('button', { name: 'Pin', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Pinned', exact: true })).toHaveAttribute('aria-pressed', 'true')
    const selection = page.getByRole('region', { name: 'Selections', exact: true })
    const checkbox = selection.getByRole('checkbox', { name: 'Leave a little room for a new idea', exact: true })
    await checkbox.check()
    await expect(checkbox.locator('..').locator('.aurora-selection-check')).toHaveCSS('opacity', '1')
    expect(await checkbox.evaluate((input) => {
      const mark = input.parentElement!.querySelector<SVGElement>('.aurora-selection-check')!
      const box = input.getBoundingClientRect()
      const svg = mark.closest('svg')!.getBoundingClientRect()
      const styles = getComputedStyle(document.documentElement)
      const probe = document.createElement('span')
      probe.style.color = styles.getPropertyValue('--color-accent-contrast')
      document.body.append(probe)
      const contrast = getComputedStyle(probe).color
      probe.remove()

      return { centered: Math.abs(box.x + box.width / 2 - svg.x - svg.width / 2) < 1 &&
        Math.abs(box.y + box.height / 2 - svg.y - svg.height / 2) < 1,
      contrasted: getComputedStyle(mark).fill === contrast, visible: getComputedStyle(mark).opacity === '1' }
    })).toEqual({ centered: true, contrasted: true, visible: true })
    await checkbox.uncheck()
    await expect(checkbox).not.toBeChecked()
    await expect(checkbox.locator('..').locator('.aurora-selection-check')).toHaveCSS('opacity', '0')
    const search = page.getByRole('searchbox', { name: 'Find a component or widget' })
    await search.fill('loaders')
    await expect(page.getByRole('heading', { name: 'Loaders', exact: true })).toBeVisible()
    const loaders = page.getByRole('region', { name: 'Loaders', exact: true })
    for (const [size, pixels] of [['xs', 12], ['sm', 16], ['md', 20]] as const) {
      const indicator = loaders.locator(`.loader-${size} .loader-indicator`)
      await expect(indicator).toHaveCSS('width', `${pixels}px`)
      await expect(indicator).toHaveCSS('height', `${pixels}px`)
    }
    await expect(page.getByRole('heading', { name: 'Buttons', exact: true })).toHaveCount(0)
    await search.fill('')
    await page.getByRole('button', { name: 'Narrow preview', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`aurora-${theme}.png`), fullPage: true })
    await page.getByRole('button', { name: 'Widgets', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Artifacts', exact: true })).toBeVisible()
    for (const title of ['Multiple choice', 'Form', 'Tool preparation', 'Data table']) {
      const widget = page.getByRole('region', { name: title, exact: true })
      const surfaces = widget.locator('.aurora-surface')
      await expect(surfaces).toHaveCount(title === 'Tool preparation' ? 2 : 1)
      for (const [index, surface] of (await surfaces.all()).entries()) {
        const footer = surface.locator('.aurora-surface-footer')
        await expect(footer).toBeVisible()
        await expect(footer).toHaveCSS('padding', '12px 16px')
        await expect(footer).toHaveCSS('gap', '8px')
        await expect(footer).toHaveCSS('justify-content', 'flex-end')
        await expect(footer.getByRole('button').first()).toBeVisible()
        await surface.screenshot({ path: testInfo.outputPath(`${title.toLowerCase().replaceAll(' ', '-')}-${index}-${theme}.png`) })
      }
    }
    const emptyCheckbox = page.getByRole('region', { name: 'Multiple choice', exact: true }).getByRole('checkbox').first()
    const emptyBackground = await emptyCheckbox.evaluate((input) => getComputedStyle(input).backgroundColor)
    const boolean = page.getByRole('region', { name: 'Boolean choice', exact: true })
    for (const radio of await boolean.getByRole('radio').all()) {
      await expect(radio).not.toBeChecked()
      await expect(radio).toHaveCSS('background-color', emptyBackground)
      expect(await radio.evaluate((input) => {
        const mark = input.parentElement!.querySelector('.aurora-selection-check')!

        return getComputedStyle(mark).opacity
      })).toBe('0')
    }
    await page.setViewportSize({ width: 320, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`aurora-widgets-${theme}.png`), fullPage: true })
    expect(errors).toEqual([])
  })
}

test('submits explicit boolean, keyboard single and multiple selections locally', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) {
      requests.push(request.url())
    }
  })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Widgets', exact: true }).click()
  const boolean = page.getByRole('region', { name: 'Boolean choice', exact: true })
  await expect(boolean.getByRole('button', { name: 'Continue' })).toHaveCount(0)
  await boolean.getByRole('radio', { name: 'Yes', exact: true }).check()
  await expect(boolean.getByLabel('Submitted values')).toHaveText('true')
  await expect(boolean.getByRole('radio', { name: 'Yes', exact: true })).toBeDisabled()
  const single = page.getByRole('region', { name: 'Single choice', exact: true })
  const first = single.getByRole('radio').first()
  await first.focus()
  await first.press('ArrowDown')
  await expect(single.getByRole('radio').nth(1)).toBeChecked()
  await expect(single.getByLabel('Submitted values')).toHaveCount(0)
  await expect(single.getByRole('button', { name: 'Continue' })).toHaveCount(0)
  await single.getByRole('radio').nth(1).press('Space')
  await expect(single.getByLabel('Submitted values')).toContainText('creative')
  await single.getByRole('button', { name: 'Reset example' }).click()
  await single.getByRole('radio').first().focus()
  await single.getByRole('radio').first().press('Enter')
  await expect(single.getByLabel('Submitted values')).toContainText('quiet')
  const multiple = page.getByRole('region', { name: 'Multiple choice', exact: true })
  await multiple.getByRole('checkbox').first().check()
  await multiple.getByRole('checkbox').last().check()
  await expect(multiple.getByLabel('Submitted values')).toHaveCount(0)
  await multiple.getByRole('button', { name: 'Continue' }).click()
  await expect(multiple.getByLabel('Submitted values')).toHaveText('[\n  "quiet",\n  "outside"\n]')
  expect(requests).toEqual([])
})

test('navigates composite controls with native constraints and keyboard selection', async ({ page }) => {
  await page.goto('/aurora.html')
  const toggle = page.getByRole('switch', { name: 'A little background music' })
  await expect(toggle).toBeChecked()
  await toggle.focus()
  await toggle.press('Space')
  await expect(toggle).not.toBeChecked()
  const segmented = page.getByRole('radio', { name: 'Gentle', exact: true })
  await segmented.focus()
  await segmented.press('ArrowRight')
  await expect(page.getByRole('radio', { name: 'Focused', exact: true })).toBeChecked()
  await page.getByRole('tab', { name: 'Ideas', exact: true }).focus()
  await page.getByRole('tab', { name: 'Ideas', exact: true }).press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Notes', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel')).toContainText('Keep the useful pieces together.')
  const number = page.getByRole('spinbutton', { name: 'Reading minutes' })
  await page.getByRole('button', { name: 'Increase Reading minutes' }).click()
  await expect(number).toHaveValue('35')
  await number.fill('60')
  await expect(page.getByRole('button', { name: 'Increase Reading minutes' })).toBeDisabled()
  await page.getByRole('button', { name: 'Decrease Reading minutes' }).click()
  await expect(number).toHaveValue('55')
  const search = page.getByRole('combobox', { name: 'Choose a moment', exact: true })
  await search.fill('creative')
  await expect(page.getByRole('option', { name: 'Something creative', exact: true })).toBeVisible()
  await search.press('ArrowDown')
  await expect(search).toHaveAttribute(
    'aria-activedescendant',
    await page.getByRole('option', { name: 'Something creative', exact: true }).getAttribute('id') ?? ''
  )
  await search.press('Enter')
  await expect(search).toHaveValue('Something creative')
  const multiple = page.getByRole('combobox', { name: 'Make room for', exact: true })
  await multiple.click()
  await multiple.fill('quiet')
  await expect(page.getByRole('option', { name: 'A quiet morning', exact: true })).toBeVisible()
  await multiple.press('ArrowDown')
  await expect(multiple).toHaveAttribute(
    'aria-activedescendant',
    await page.getByRole('option', { name: 'A quiet morning', exact: true }).getAttribute('id') ?? ''
  )
  await multiple.press('Enter')
  await expect(page.getByLabel('Selected moments')).toHaveText('quiet')
  await multiple.fill('outside')
  await expect(page.getByRole('option', { name: 'Time outside', exact: true })).toBeVisible()
  await multiple.press('ArrowDown')
  await expect(multiple).toHaveAttribute(
    'aria-activedescendant',
    await page.getByRole('option', { name: 'Time outside', exact: true }).getAttribute('id') ?? ''
  )
  await multiple.press('Enter')
  await expect(page.getByLabel('Selected moments')).toHaveText('quiet, outside')
  const summary = page.getByRole('list', { name: 'Make room for selection', exact: true })
  await expect(summary.getByRole('button', { name: 'Remove A quiet morning' })).toBeVisible()
  await summary.getByRole('button', { name: 'Remove A quiet morning' }).click()
  await expect(page.getByLabel('Selected moments')).toHaveText('outside')
})

test('filters, sorts and pages native data, compares differences and exposes chart data', async ({ page }, testInfo) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) {
      requests.push(request.url())
    }
  })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Widgets', exact: true }).click()
  const table = page.getByRole('region', { name: 'Reading notes', exact: true })
  await expect(table.getByRole('row')).toHaveCount(13)
  await table.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(table.getByRole('row')).toHaveCount(5)
  await table.getByRole('button', { name: 'Sort by Minutes', exact: true }).click()
  await table.getByRole('button', { name: 'Sort by Minutes', exact: true }).click()
  await expect(table.getByRole('row').nth(1)).toContainText('80')
  await table.getByRole('searchbox').fill('Day 16')
  await expect(table.getByRole('row')).toHaveCount(2)
  const comparison = page.getByRole('region', { name: 'Comparison', exact: true })
  await expect(comparison.getByRole('cell', { name: 'Kitchen', exact: true })).toBeVisible()
  await comparison.getByRole('switch', { name: 'Only differences' }).check()
  await expect(comparison.getByRole('cell', { name: 'Kitchen', exact: true })).toHaveCount(0)
  await expect(comparison.getByRole('cell', { name: 'Garden', exact: true })).toBeVisible()
  const chart = page.getByRole('region', { name: 'A little time to read', exact: true })
  await expect(chart.locator('canvas')).toBeVisible()
  await chart.getByText('View data', { exact: true }).click()
  await expect(chart.getByRole('columnheader', { name: 'Reading (min)' })).toBeVisible()
  await expect(chart.getByRole('cell', { name: '45', exact: true })).toBeVisible()
  const example = page.getByRole('region', { name: 'Chart', exact: true })
  for (const kind of ['Line', 'Pie', 'Bar']) {
    await example.getByRole('radio', { name: kind, exact: true }).check()
    await expect(chart.locator('canvas')).toBeVisible()
    await expect(chart.getByRole('cell', { name: '45', exact: true })).toBeVisible()
  }
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('native-widgets.png'), fullPage: true })
  expect(requests).toEqual([])
})

test('copies natural owner queries without sending a request or changing an example', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string): Promise<void> => {
        document.documentElement.dataset['copiedQuery'] = text
      }
    } })
  })
  const requests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) {
      requests.push(request.url())
    }
  })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Widgets', exact: true }).click()
  const titles = {
    boolean: 'Boolean choice', 'single-choice': 'Single choice',
    'multi-choice': 'Multiple choice', form: 'Form'
  }
  for (const id of Object.keys(titles) as (keyof typeof titles)[]) {
    const example = page.getByRole('region', { name: titles[id], exact: true })
    const query = example.getByRole('complementary', { name: 'Try in Leon', exact: true })
    await expect(query.getByText(AURORA_QUERY_EXAMPLES[id], { exact: true })).toBeVisible()
    await query.getByRole('button', { name: 'Copy query', exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-copied-query', AURORA_QUERY_EXAMPLES[id])
    await expect(query.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
    await expect(example.getByLabel('Submitted values')).toHaveCount(0)
  }
  expect(requests).toEqual([])
})

test('validates fields, preserves failed drafts and locks pending or accepted submissions', async ({ page }) => {
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Widgets', exact: true }).click()
  const form = page.getByRole('region', { name: 'Form', exact: true })
  const save = form.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  await expect(form.getByRole('textbox', { name: 'Project name' })).toBeFocused()
  await expect(form.getByLabel('Submitted values')).toHaveCount(0)
  await form.getByRole('textbox', { name: 'Project name' }).fill('A small garden')
  await form.getByRole('combobox', { name: 'Pace', exact: true }).selectOption('gentle')
  const time = form.getByRole('combobox', { name: 'Time of day' })
  await time.selectOption('evening')
  await time.selectOption('')
  await expect(time).toHaveValue('')
  await form.getByRole('textbox', { name: 'Anything else?' }).fill('Leave time to explore.')
  await form.getByRole('combobox', { name: 'Preview result' }).selectOption('failure')
    await form.getByRole('textbox', { name: 'Project name' }).press('Enter')
  await expect(form.getByRole('alert')).toContainText('I couldn\'t save this')
  await expect(form.getByRole('textbox', { name: 'Project name' })).toHaveValue('A small garden')
  await form.getByRole('combobox', { name: 'Preview result' }).selectOption('pending')
  await save.click()
  await expect(save).toHaveAttribute('aria-busy', 'true')
  await expect(save).toBeDisabled()
  await expect(form.getByRole('textbox', { name: 'Project name' })).toBeDisabled()
  await form.getByRole('button', { name: 'Finish save' }).click()
  await expect(form.getByRole('status', { name: '', exact: true })).toHaveText('Saved. Thank you.')
  await expect(form.getByLabel('Submitted values')).toContainText('Leave time to explore.')
  await expect(save).toBeDisabled()
  await form.getByRole('button', { name: 'Reset example' }).click()
  await expect(form.getByRole('textbox', { name: 'Project name' })).toHaveValue('')
})

test('shows measured and indeterminate preparation with cancellation and retry', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Widgets', exact: true }).click()
  const example = page.getByRole('region', { name: 'Tool preparation', exact: true })
  const preparation = example.getByRole('region', { name: 'Getting things ready', exact: true })
  const downloads = example.getByRole('region', { name: 'File downloads', exact: true })
  await expect(downloads.getByRole('listitem')).toHaveCount(3)
  await expect(downloads).toContainText('36 MB / 100 MB · ETA 12s')
  await expect(downloads.getByText('36%', { exact: true })).toHaveCount(1)
  await expect(preparation.getByRole('progressbar')).toHaveAttribute('value', '36')
  const fill = preparation.locator('.aurora-progress-fill')
  await fill.evaluate((element) => {
    const start = element.getBoundingClientRect().width
    const observer = new MutationObserver(() => {
      observer.disconnect()
      const animation = element.getAnimations().find((motion) => motion instanceof CSSTransition && motion.transitionProperty === 'width')
      if (!animation) {
        return
      }
      animation.pause()
      animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2
      const middle = element.getBoundingClientRect().width
      animation.finish()
      Reflect.set(element, 'observedProgressMotion', { start, middle, end: element.getBoundingClientRect().width })
    })
    observer.observe(element, { attributes: true, attributeFilter: ['style'] })
  })
  await example.getByRole('slider', { name: 'Measured progress' }).fill('72')
  await expect(preparation.getByRole('progressbar')).toHaveAttribute('value', '72')
  const motion = await fill.evaluate((element) => Reflect.get(element, 'observedProgressMotion')) as {
    start: number
    middle: number
    end: number
  }
  expect(motion.middle).toBeGreaterThan(motion.start)
  expect(motion.middle).toBeLessThan(motion.end)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(fill).toHaveCSS('transition-duration', '0s')
  await example.getByRole('slider', { name: 'Measured progress' }).fill('80')
  await expect(preparation.getByRole('progressbar')).toHaveAttribute('value', '80')
  expect(await fill.evaluate((element) => element.getAnimations().length)).toBe(0)
  await page.emulateMedia({ forcedColors: 'active' })
  await expect(preparation.getByRole('progressbar')).toHaveCSS('opacity', '1')
  await expect(fill).toBeHidden()
  await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
  await example.getByRole('slider', { name: 'Measured progress' }).fill('72')
  await preparation.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(preparation.getByRole('status')).toHaveText('Download cancelled.')
  const state = example.getByRole('combobox', { name: 'Preview state' })
  await state.selectOption('failed')
  await expect(preparation.getByRole('alert')).toContainText('try again')
  await preparation.getByRole('button', { name: 'Try again' }).click()
  await expect(preparation.getByRole('progressbar')).toBeVisible()
  await state.selectOption('preparing')
  await expect(preparation.getByRole('progressbar')).toHaveCount(0)
  await expect(preparation.getByRole('status')).toContainText('Checking the files')
  await state.selectOption('downloading')
  await example.getByRole('checkbox', { name: 'Known file size' }).uncheck()
  await expect(downloads.getByRole('progressbar')).toHaveCount(0)
  await expect(downloads).toContainText('72 MB')
  await expect(downloads).not.toContainText('ETA')
  await example.getByRole('checkbox', { name: 'Known file size' }).check()
  const eta = example.getByRole('combobox', { name: 'Remaining time' })
  for (const [label, text] of [
    ['Minutes', '59m 42s'], ['Hours', '1h 59m 42s'], ['Minute boundary', '1m']
  ] as const) {
    await eta.selectOption({ label })
    await expect(downloads).toContainText(`ETA ${text}`)
  }
  await eta.selectOption({ label: 'Minutes' })
  const viewport = downloads.getByRole('region', { name: 'Download progress', exact: true })
  const topMask = downloads.locator('.scroll-container-mask-top')
  const bottomMask = downloads.locator('.scroll-container-mask-bottom')
  const moreFiles = example.getByRole('checkbox', { name: 'More download files' })

  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ reducedMotion: theme === 'light' ? 'reduce' : 'no-preference' })
    await page.getByRole('button', { name: `Apply ${theme} theme`, exact: true }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expect(page.locator('html')).not.toHaveAttribute('data-theme-transition', '')
    for (const width of [1_512, 390]) {
      await page.setViewportSize({ width, height: 982 })
      await expect.poll(() => downloads.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
      await expect(topMask).toHaveCSS('opacity', '0')
      await expect(bottomMask).toHaveCSS('opacity', '0')
      await downloads.screenshot({ path: testInfo.outputPath(`downloads-${theme}-${width}.png`) })
      await moreFiles.check()
      await expect(topMask).toHaveCSS('opacity', '0')
      await expect(bottomMask).toHaveCSS('opacity', '1')
      await downloads.screenshot({ path: testInfo.outputPath(`downloads-top-${theme}-${width}.png`) })
      await viewport.evaluate((element) => {
        element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
      })
      await expect(topMask).toHaveCSS('opacity', '1')
      await expect(bottomMask).toHaveCSS('opacity', '1')
      await downloads.screenshot({ path: testInfo.outputPath(`downloads-middle-${theme}-${width}.png`) })
      await viewport.evaluate((element) => {
        element.scrollTop = element.scrollHeight
      })
      await expect(topMask).toHaveCSS('opacity', '1')
      await expect(bottomMask).toHaveCSS('opacity', '0')
      await viewport.press('Home')
      await expect(topMask).toHaveCSS('opacity', '0')
      await moreFiles.uncheck()
      await expect(topMask).toHaveCSS('opacity', '0')
      await expect(bottomMask).toHaveCSS('opacity', '0')
    }
  }
})

test('embeds artifacts in answer order with image enlargement and a local document download', async ({ page }) => {
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Answer preview', exact: true }).click()
  const answer = page.getByRole('region', { name: 'Visual answer preview' })
  const intro = (await answer.getByText('A slow Sunday sounds lovely.', { exact: false }).boundingBox())!
  const image = answer.getByRole('img', { name: 'Sunday pancakes.jpeg', exact: true })
  expect((await image.boundingBox())!.y).toBeGreaterThan(intro.y)
  await answer.getByRole('button', { name: 'Enlarge Sunday pancakes.jpeg' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sunday pancakes.jpeg' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('img')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
  await expect(dialog).toHaveCount(0)
  const download = page.waitForEvent('download')
  await answer.locator('figure').filter({ hasText: 'Attention is all you need.pdf' }).getByRole('link', { name: 'Download', exact: true }).click()
  expect((await download).suggestedFilename()).toBe('Attention_is_all_you_need.pdf')
})

for (const [theme, reducedMotion] of [['light', 'reduce'], ['dark', 'no-preference']] as const) {
  test(`reviews actual application icons, folder morphs and the completion cue inside Aurora (${theme})`, async ({ page }, testInfo) => {
    const errors: string[] = []
    const privateRequests: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) {
        privateRequests.push(request.url())
      }
    })
    await page.emulateMedia({ reducedMotion })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await page.getByRole('button', { name: 'Icons', exact: true }).click()
    const icons = page.getByRole('region', { name: 'Icons preview', exact: true })
    await icons.getByRole('searchbox', { name: 'Find an icon', exact: true }).fill('folder')
    for (const name of ['folder', 'folder-open', 'folder-add']) {
      await expect(icons.locator(`[data-preview-icon="${name}"] svg`)).toBeVisible()
    }
    const morph = icons.getByRole('article', { name: 'Workspace folder', exact: true })
    const toggle = morph.getByRole('button', { name: 'Toggle workspace folder preview', exact: true })
    const closed = await toggle.locator('path').first().getAttribute('d')
    await toggle.click()
    await expect(toggle.locator('path').first()).not.toHaveAttribute('d', closed!)
    await toggle.click()
    await expect(toggle.locator('path').first()).toHaveAttribute('d', closed!)
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await morph.screenshot({ path: testInfo.outputPath(`folder-morph-${theme}.png`) })
    await page.getByRole('button', { name: 'Sounds', exact: true }).click()
    const sounds = page.getByRole('region', { name: 'Sounds preview', exact: true })
    await expect(sounds.locator('audio')).toHaveCount(1)
    await expect(sounds.getByRole('link', { name: 'turn-complete.wav', exact: true })).toHaveAttribute('download', '')
    const decoded = await page.evaluate(async () => {
      const audio = new AudioContext()
      try {
        return await Promise.all([...document.querySelectorAll<HTMLAudioElement>('audio')].map(async (element) => {
          const response = await fetch(element.src)
          const buffer = await audio.decodeAudioData(await response.arrayBuffer())
          return { duration: buffer.duration, channels: buffer.numberOfChannels }
        }))
      } finally {
        await audio.close()
      }
    })
    expect(decoded.every((sample) => sample.duration > 0 && sample.duration < 2 && sample.channels === 1)).toBe(true)
    expect(privateRequests).toEqual([])
    expect(errors).toEqual([])
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`previews manual and automatic updates, restart and setup states with production views (${theme})`, async ({ page }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await page.getByRole('button', { name: 'Updates', exact: true }).click()
    const downloading = page.getByRole('button', { name: /^Downloading \d+%$/ })
    await expect(downloading).toBeDisabled()
    const progress = page.getByRole('slider', { name: 'Download progress' })
    await progress.fill('37')
    await expect(downloading).toHaveAccessibleName('Downloading 37%')
    await expect(downloading).toHaveText('')
    await expect(downloading.locator('.app-icon')).toBeVisible()
    await expect(downloading.locator('.icon-part-download')).toHaveCSS('animation-name', 'none')
    const ring = downloading.locator('circle[stroke-dasharray]')
    await expect(ring).toHaveCSS('transition-duration', '0s')
    await expect(ring).toHaveAttribute('stroke-dashoffset', '63')
    const accent = await downloading.evaluate((element) => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--color-accent)'
      element.append(probe)
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    })
    await expect(ring).toHaveCSS('stroke', accent)
    await progress.fill('100')
    await expect(ring).toHaveAttribute('stroke-dashoffset', '0')
    await expect(page.getByLabel('Update state', { exact: true }).locator('option[value="available"]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Preview installed release notes' }).click()
    const installed = page.getByRole('dialog', { name: 'I’ve grown a little' })
    await expect(installed.getByRole('heading', { name: release.title, exact: true })).toBeVisible()
    await expect(installed).toHaveCSS('opacity', '1')
    await installed.screenshot({ path: testInfo.outputPath(`installed-update-${theme}.png`) })
    await installed.getByRole('button', { name: 'Got it' }).click()
    await page.getByLabel('Update preview', { exact: true }).selectOption('manual')
    await page.getByRole('button', { name: 'New update available!' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: release.title, exact: true })).toBeVisible()
    for (const { id, label } of UPDATE_CHANGELOG_SECTIONS) {
      if (release.changes[id].length) {
        await expect(dialog.getByRole('region', { name: label, exact: true })).toBeVisible()
      }
    }
    await expect(dialog).toHaveCSS('opacity', '1')
    await dialog.screenshot({ path: testInfo.outputPath(`core-update-${theme}.png`) })
    await dialog.getByRole('button', { name: 'Update Leon' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Downloading \d+%$/ })).toBeDisabled()
    const stage = page.getByLabel('Update state', { exact: true })
    await stage.selectOption('ready')
    await expect(dialog).toHaveCSS('opacity', '1')
    await dialog.screenshot({ path: testInfo.outputPath(`restart-${theme}.png`) })
    await dialog.getByRole('button', { name: 'Later' }).click()
    await expect(dialog).toHaveCount(0)
    const cloud = page.getByRole('button', { name: 'Restart now', exact: true })
    await expect(cloud).toHaveText('New')
    await cloud.hover()
    await expect(page.getByRole('tooltip').filter({ hasText: 'Restart now' })).toBeVisible()
    await cloud.click()
    await expect(stage).toHaveValue('restarting')
    await page.getByLabel('Update preview', { exact: true }).selectOption('automatic')
    await stage.selectOption('ready')
    await expect(dialog).toHaveCount(0)
    await expect(cloud).toBeEnabled()
    await page.reload()
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme', exact: true }).click()
    }
    await page.getByRole('button', { name: 'Desktop startup', exact: true }).click()
    const setup = page.getByRole('main', { name: 'Starting Leon' })
    const frame = page.locator('.desktop-startup-frame')
    const initialHeight = await frame.evaluate((element) => element.clientHeight)
    const plan = setup.getByRole('list', { name: 'Execution plan' })
    const rows = plan.getByRole('listitem')
    await expect(rows).toHaveText(['Server found', 'Downloading server... 50%'])
    const step = page.getByLabel('Startup step')
    await step.selectOption('python')
    await expect(rows.last()).toHaveText('Downloading Python... 50%')
    await step.selectOption('install')
    await expect(rows.last()).toHaveText('Installing Python...')
    await expect(rows.last()).toBeInViewport({ ratio: 1 })
    await expect(rows.nth(-3)).toBeInViewport({ ratio: 1 })
    await expect(rows.nth(-4)).not.toBeInViewport()
    expect(await frame.evaluate((element) => element.clientHeight)).toBe(initialHeight)
    await expect(rows.nth(-2)).toHaveText('Python downloaded')
    await expect(setup.getByRole('progressbar')).toHaveCount(0)
    const hasMotion = (): Promise<boolean> => setup.evaluate((element) => element.getAnimations({ subtree: true })
      .some((animation) => animation.effect?.getTiming().iterations === Infinity))
    expect(await hasMotion()).toBe(false)
    await page.locator('.desktop-startup-frame').screenshot({ path: testInfo.outputPath(`startup-${theme}.png`) })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(hasMotion).toBe(true)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(hasMotion).toBe(false)
    await expect(setup.getByRole('button')).toHaveCount(0)
    await page.getByLabel('Setup state', { exact: true }).selectOption('failed')
    await expect(page.getByRole('button', { name: 'Retry setup', exact: true })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 800 })
    await page.screenshot({ path: testInfo.outputPath(`updates-${theme}.png`), fullPage: true })
    expect(errors).toEqual([])
  })
}


for (const [theme, reducedMotion] of [['light', 'reduce'], ['dark', 'no-preference']] as const) {
  test(`shows onboarding progress and reserves the metrics notice for the ready screen (${theme})`, async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion })
    await page.goto('/aurora.html')
    if (theme === 'light') {
      await page.getByRole('button', { name: 'Apply light theme' }).click()
    }
    await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
    const view = page.getByRole('region', { name: 'Configuration', exact: true })
    const notice = view.getByText(/I share anonymous setup and usage statistics/)
    await expect(notice).toHaveCount(0)
    await expect(view.getByRole('checkbox')).toHaveCount(0)
    await page.getByRole('combobox', { name: 'Configuration step', exact: true }).selectOption('model')
    const steps = view.getByRole('list', { name: 'Configuration steps' })
    const current = steps.locator('[aria-current="step"]')
    await expect(current).toHaveText('Intelligence')
    await expect(notice).toHaveCount(0)
    const suggested = view.getByRole('radio', { name: 'Use my Claude Code subscription' })
    await expect(suggested).toBeVisible()
    await expect(view.locator('.aurora-surface')).toHaveCount(0)
    await view.screenshot({ path: testInfo.outputPath(`model-${theme}.png`) })
    const stage = page.getByRole('combobox', { name: 'Configuration step', exact: true })
    const failure = page.getByRole('combobox', { name: 'Installation failure', exact: true })
    await failure.selectOption('registry')
    await expect(page.getByRole('alert')).toContainText('package registry')
    await page.getByRole('button', { name: 'Open logs' }).click()
    await expect(page.getByRole('log')).toContainText('tools · registry')
    await page.getByRole('button', { name: 'Retry setup' }).click()
    await expect(stage).toHaveValue('tools')
    await expect(failure).toHaveValue('')
    await expect(view.getByText('I’m preparing my tools and skills...')).toBeVisible()
    await expect(page.getByRole('log')).toHaveCount(0)
    await stage.selectOption('provisioning')
    const plan = view.getByRole('list', { name: 'Execution plan' })
    await expect(plan.getByText(/Downloading cpython-.*%/)).toBeVisible()
    await expect(plan.getByText('pnpm installed')).toBeVisible()
    await expect(plan.getByRole('listitem')).toHaveCount(3)
    await view.screenshot({ path: testInfo.outputPath(`programs-${theme}.png`) })
    await stage.selectOption('tools')
    const viewport = view.locator('.scroll-container-viewport')
    const masks = view.locator('.scroll-container-mask')
    await expect(masks.first()).toHaveCSS('opacity', '1')
    await expect(masks.last()).toHaveCSS('opacity', '0')
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel'))
      element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
    })
    await expect.poll(() => masks.evaluateAll((elements) =>
      elements.map((element) => Number(getComputedStyle(element).opacity) > 0)
    )).toEqual([true, true])
    await view.screenshot({ path: testInfo.outputPath(`tools-${theme}.png`) })
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel'))
      element.scrollTop = 0
    })
    await expect(masks.first()).toHaveCSS('opacity', '0')
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect(masks.last()).toHaveCSS('opacity', '0')
    await page.getByRole('button', { name: 'Narrow preview' }).click()
    await page.getByRole('combobox', { name: 'Configuration step', exact: true }).selectOption('prepare')
    await expect(current).toHaveText('Profile')
    await page.getByRole('button', { name: 'Next step' }).click()
    await expect(current).toHaveText('Vibes')
    await expect.poll(() => current.evaluate((item) => {
      const bounds = item.getBoundingClientRect()
      const viewport = item.closest('ol')!.parentElement!.getBoundingClientRect()

      return bounds.left >= viewport.left && bounds.right <= viewport.right
    })).toBe(true)
    await expect(view.getByRole('status')).toContainText('artwork')
    await page.getByRole('combobox', { name: 'Configuration step', exact: true }).selectOption('model')
    await suggested.press('ArrowDown')
    await expect(current).toHaveText('Intelligence')
    await suggested.press('Enter')
    await expect(current).toHaveText('Ready')
    await expect(view.getByRole('heading', { name: 'I’m ready to meet you.' })).toBeVisible()
    await expect(notice).toBeVisible()
    const guide = notice.getByRole('link', { name: 'Learn more' })
    await expect(guide).toBeInViewport({ ratio: 1 })
    await expect(guide).toHaveAttribute('href', /\/docs\/reference\/TELEMETRY\.md$/)
    await view.screenshot({ path: testInfo.outputPath(`ready-${theme}.png`) })
    await view.getByRole('button', { name: 'Meet Leon' }).click()
    await expect(page.getByText(/Hi, I’m Leon. I just came to life/)).toBeVisible()
    await expect(page.getByText(/Usage sharing is/)).toHaveCount(0)
    await page.getByRole('button', { name: 'Exit preview' }).click()
    await page.getByRole('combobox', { name: 'AI fellows' }).selectOption('0')
    await expect(suggested).toHaveCount(0)
    await expect(view.getByRole('radio', { name: 'Run a local model' })).toBeVisible()
    await page.getByRole('combobox', { name: 'AI fellows' }).selectOption('1')
    await expect(suggested).toBeVisible()
    await expect(view.getByRole('radio')).toHaveCount(2)
    await page.getByRole('button', { name: 'Replay from start' }).click()
    if (reducedMotion === 'reduce') {
      await expect(suggested).toBeVisible()
      await expect(view.locator('canvas')).toHaveCount(0)
    } else {
      await expect(current).toHaveText('Server')
      await expect(current).toHaveText('Verification')
      await page.getByRole('combobox', { name: 'Configuration step', exact: true }).selectOption('model')
      await expect(suggested).toBeVisible()
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

test('onboarding hides the metrics notice while switching connections', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  await page.getByRole('combobox', { name: 'AI fellows' }).selectOption({ label: 'Include a saved key' })
  const view = page.getByRole('region', { name: 'Configuration', exact: true })
  const nextCheck = page.getByLabel('Next model check')
  await nextCheck.selectOption('insufficient_credits')
  await view.getByRole('radio', { name: 'Reuse my OpenRouter API key' }).click()
  await expect(view.getByRole('alert')).toContainText('available credits')
  await expect(nextCheck).toHaveValue('')
  await view.getByRole('button', { name: 'Retry' }).click()
  const notice = view.getByText(/I share anonymous setup and usage statistics/)
  await expect(notice).toBeVisible()
  await view.getByRole('button', { name: 'Back' }).click()
  await expect(notice).toHaveCount(0)
  await view.getByRole('radio', { name: 'Connect another way' }).click()
  await view.getByRole('radio', { name: 'Connect a subscription' }).click()
  await view.getByRole('radio', { name: 'ChatGPT', exact: true }).click()
  await nextCheck.selectOption('timeout')
  const finish = view.getByRole('button', { name: 'Finish sign-in' })
  await finish.click()
  await expect(view.getByRole('alert')).toContainText('Please sign in again')
  await view.getByRole('button', { name: 'Retry' }).click()
  await finish.click()
  await expect(notice).toBeVisible()
})

test('onboarding reveals long provider and model lists from the bottom and returns to the top', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  await page.getByRole('combobox', { name: 'AI fellows' }).selectOption('0')
  const view = page.getByRole('region', { name: 'Configuration', exact: true })

  // Record the cue in the browser so a slow test runner cannot miss its opening frame.
  await view.evaluate((element) => {
    element.addEventListener('scroll', (event) => {
      const viewport = event.target
      if (viewport instanceof HTMLElement && viewport.scrollTop > 0) {
        viewport.dataset['revealed'] = 'true'
      }
    }, true)
  })
  const list = view.locator('.scroll-container-viewport')
  await view.getByRole('radio', { name: 'Use an API key' }).click()
  await expect(list).toHaveAttribute('data-revealed', 'true')
  await expect(list).toHaveJSProperty('scrollTop', 0)
  await view.getByRole('radio', { name: 'OpenAI', exact: true }).click()
  await expect(list).toHaveAttribute('data-revealed', 'true')
  await expect(list).toHaveJSProperty('scrollTop', 0)
})

test('onboarding clears a failed key and verifies a replacement', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  await page.getByRole('combobox', { name: 'AI fellows' }).selectOption('0')
  await page.getByLabel('Next model check').selectOption('authorization')
  const view = page.getByRole('region', { name: 'Configuration', exact: true })
  await view.getByRole('radio', { name: 'Use an API key' }).click()
  await expect(view.locator('.scroll-container-viewport')).toHaveJSProperty('scrollTop', 0)
  await view.getByRole('radio', { name: 'DeepSeek' }).click()
  await expect(view.getByRole('heading').locator('[data-brand-mark]')).toBeVisible()
  const key = view.getByLabel('API key', { exact: true })
  const connect = view.getByRole('button', { name: 'Connect', exact: true })
  await expect(key).toHaveAttribute('type', 'password')
  await expect(connect).toBeDisabled()
  await key.fill('sample')
  await connect.click()
  await expect(view.getByRole('alert')).toContainText('model permissions')
  await view.getByRole('button', { name: 'Retry' }).click()
  await expect(key).toHaveValue('')
  await key.fill('example')
  await connect.click()
  await expect(view.getByRole('button', { name: 'Meet Leon' })).toBeVisible()
})

test('onboarding supports download cancellation and retries local startup without downloading again', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  const view = page.getByRole('region', { name: 'Configuration', exact: true })
  await view.getByRole('radio', { name: 'Connect another way' }).click()
  const local = view.getByRole('radio', { name: 'Run a local model' })
  const download = view.getByRole('button', { name: 'Download model' })
  await local.click()
  await expect(view.getByRole('list', { name: 'Execution plan' })).toContainText('Assessing')
  await download.click()
  await expect(view.getByRole('progressbar', { name: 'Downloading model' })).toBeVisible()
  await view.getByRole('button', { name: 'Cancel' }).click()
  await page.getByLabel('Next model check').selectOption('model_unavailable')
  await local.click()
  await download.click()
  await expect(view.getByRole('progressbar', { name: 'Downloading vision file' })).toBeVisible()
  await expect(view.getByText('I’m loading the local model...')).toBeVisible()
  await expect(view.getByRole('alert')).toContainText('couldn’t load this local model')
  await view.getByRole('button', { name: 'Retry' }).click()
  await expect(view.getByText('I’m loading the local model...')).toBeVisible()
  await expect(view.getByRole('button', { name: 'Meet Leon' })).toBeVisible()
  await page.getByLabel('Show conversation startup error').check()
  await expect(view.getByRole('alert')).toContainText('change the connection')
  await view.getByRole('button', { name: 'Back' }).click()
  await expect(view.getByRole('alert')).toHaveCount(0)
})

test('personalization groups unanswered topics and keeps only confirmed details', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  await page.getByRole('combobox', { name: 'Phase', exact: true }).selectOption('personalization')
  const view = page.getByRole('dialog', { name: 'Personalization preview' })
  await expect(view.getByRole('region', { name: 'Session messages' })).toBeVisible()
  expect(await view.evaluate((element) => element.clientWidth === innerWidth && element.clientHeight === innerHeight)).toBe(true)
  await expect(view.getByRole('button', { name: 'Skip for now' })).toHaveCount(0)
  const press = (name: string): Promise<void> => {
    return view.getByRole('button', { name, exact: true }).click()
  }
  await expect(view.locator('#app-sidebar')).toHaveCount(0)
  await expect(view.getByText('Should I call you Alex?')).toBeVisible()
  await view.getByLabel('Message Leon').fill('Sam')
  await press('Send message')
  await expect(view.getByText('Nice to meet you, Sam.', { exact: false })).toBeVisible()
  await view.getByRole('radio', { name: 'Sounds good' }).click()
  await expect(view.getByText(/Scott Buckley/)).toHaveCount(0)
  const feed = view.getByRole('region', { name: 'Session messages' })
  await expect(feed.getByRole('button', { name: 'Stop music' })).toHaveCount(0)
  const stop = view.getByRole('button', { name: 'Stop music' })
  expect(await stop.evaluate((button) => {
    const bounds = button.getBoundingClientRect()
    return bounds.top < 48 && innerWidth - bounds.right < 96
  })).toBe(true)
  await press('Stop music')
  await expect(stop).toHaveCount(0)
  await expect(feed.locator('.final-answer-body').last().locator('strong')).toHaveText(['Hermes Agent', 'Codex'])
  await expect(feed.getByRole('button', { name: 'Yes, take a look' })).toBeVisible()
  const question = 'Can you look for those notes yourself?'
  await view.getByLabel('Message Leon').fill(question)
  await press('Send message')
  await expect(feed.locator('.owner-message').last()).toHaveText(question)
  await expect(feed.locator('.final-answer-body').last()).toContainText('May I use their notes and messages to get to know you better?')
  await expect(feed.getByRole('checkbox', { name: 'Hermes Agent notes' })).toBeChecked()
  const messages = feed.getByRole('checkbox', { name: 'Codex messages' })
  await expect(messages).toBeChecked()
  await feed.getByRole('button', { name: 'Yes, take a look' }).click()
  await view.getByLabel('Message Leon').fill('Oslo')
  await press('Send message')
  const topics = feed.locator('.final-answer-body').last().getByRole('listitem')
  await expect(topics).toHaveCount(2)
  await expect(topics.first()).toContainText('close to your heart')
  await expect(topics.last()).toContainText('email address')
  await feed.getByRole('radio', { name: 'Skip' }).click()
  await expect(feed).not.toContainText('I saved your details')
  await expect(view.getByText(/I searched 3 notes and 148 messages/)).toBeVisible()
  await expect(view.getByRole('region', { name: 'What you’re building' })).toContainText('illustration')
  await expect(view.getByRole('region', { name: 'Life outside work' })).toContainText('sketching')
  await expect(view.getByText('From Codex messages').first()).toBeVisible()
  await press('Remove Hobbies 2')
  await press('Edit Hobbies')
  await expect(view.getByRole('textbox', { name: 'Hobbies' })).toHaveValue('planning a garden')
  await view.getByRole('textbox', { name: 'Hobbies' }).fill('gardening')
  await press('Save these details')
  await feed.getByRole('region', { name: 'Leon’s completed work' }).getByRole('button').click()
  await expect(feed.getByText('I saved your details in OWNER.md.')).toBeVisible()
  await feed.getByRole('radio', { name: 'Review what I shared' }).click()
  await feed.getByRole('button', { name: 'Undo · Oslo' }).click()
  await view.getByRole('radio', { name: 'Let’s go home' }).click()
  const starters = view.getByRole('list', { name: 'Suggested messages' })
  await expect(starters).toBeVisible()
  await expect(view.locator('.vibes')).toBeVisible()
  await expect(view.locator('#app-sidebar')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await press('Open navigation')
  await expect(view.locator('#app-sidebar')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(view.locator('#app-sidebar')).toBeHidden()
  await page.setViewportSize({ width: 1280, height: 900 })
  await view.getByLabel('Message Leon').fill('My own idea')
  await expect(starters).toHaveCount(0)
  await expect(view.getByLabel('Message Leon')).toBeFocused()
  await press('What do you remember about me?')
  const review = view.locator('.feed-entry').last()
  await expect(review).toContainText('Sam')
  await expect(review).toContainText('garden')
  await expect(review).not.toContainText('Oslo')
  await press('Replay introduction')
  await expect(view.getByLabel('Message Leon')).toBeVisible()
  await expect(view.getByText(/Sam/)).toHaveCount(0)
  await feed.getByRole('radio', { name: 'Yes, call me Alex' }).click()
  await expect(feed).toContainText('Nice to meet you, Alex.')
  await press('Exit preview')
  await page.getByLabel('Suggest a name').uncheck()
  await page.getByRole('combobox', { name: 'Phase', exact: true }).selectOption('personalization')
  await expect(feed).toContainText('What would you like me to call you?')
  await feed.getByRole('radio', { name: 'Skip' }).click()
  await expect(feed).toContainText('May I put on a little music?')
  await expect(feed).not.toContainText('I saved your preferred name')
})

test('Home previews editable first messages without contacting a provider', async ({ page }) => {
  await page.goto('/aurora.html')
  await page.getByRole('button', { name: 'Onboarding', exact: true }).click()
  await page.getByRole('combobox', { name: 'Phase', exact: true }).selectOption('home')
  const view = page.getByRole('dialog', { name: 'Personalization preview' })
  const suggestions = view.getByRole('list', { name: 'Suggested messages' })
  await expect(suggestions).toContainText('Vancouver')
  await suggestions.getByRole('button', { name: /Obsidian/ }).click()
  await expect(view.getByLabel('Message Leon')).toHaveValue(/Obsidian note/)
  await view.getByRole('button', { name: 'Send message' }).click()
  await expect(view.locator('.owner-message').last()).toContainText('Obsidian note')
  await expect(view.getByText(/I haven’t sent your message/)).toBeVisible()
})

test('commits slides on release and repeats a held stepper up to its bound', async ({ page }) => {
  await page.goto('/aurora.html')
  const toggle = page.getByRole('switch', { name: 'A little background music' })
  const gentle = page.getByRole('radio', { name: 'Gentle', exact: true })
  const focused = page.getByRole('radio', { name: 'Focused', exact: true })

  await toggle.scrollIntoViewIfNeeded()
  const track = (await toggle.boundingBox())!
  await page.mouse.move(track.x + track.width - 6, track.y + track.height / 2)
  await page.mouse.down()
  await page.mouse.move(track.x + 6, track.y + track.height / 2)
  await expect(toggle).toBeChecked()
  await page.mouse.up()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()

  await gentle.hover()
  await page.mouse.down()
  await focused.hover()
  await expect(gentle).toBeChecked()
  await page.mouse.up()
  await expect(focused).toBeChecked()

  const number = page.getByRole('spinbutton', { name: 'Reading minutes' })
  const increase = page.getByRole('button', { name: 'Increase Reading minutes' })
  await increase.hover()
  await page.mouse.down()
  await expect(number).toHaveValue('60')
  await expect(increase).toBeDisabled()
  await page.mouse.up()
})

test('keeps a filtered selection available when returning to a long list', async ({ page }) => {
  await page.goto('/aurora.html')
  const day = page.getByRole('combobox', { name: 'Day of the month' })

  await day.fill('31')
  await page.getByRole('option', { name: 'Day 31' }).click()
  await expect(day).toHaveValue('Day 31')
  await day.press('ArrowDown')
  await expect(page.getByRole('option', { name: 'Day 31' })).toBeVisible()
})
