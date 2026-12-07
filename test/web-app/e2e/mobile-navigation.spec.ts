import { devices } from '@playwright/test'

import { expect, finishFiniteAnimations, LATEST_ANSWER, SESSION_URL, setFixtureTheme, test } from './fixtures'

test.use({ ...devices['iPhone 14'], browserName: 'webkit' })

test('opens the Web App and its direct conversation links from a fresh page', async ({ page, ui }) => {
  for (const entry of ['/web-app/', '/web-app/index.html']) {
    await page.goto(entry)
    await expect(page).toHaveURL(/\/web-app\/$/)
    await expect(page.getByRole('textbox', { name: 'Message Leon' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'A little detour.' })).toHaveCount(0)
  }

  await page.goto(SESSION_URL)
  await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeVisible()
  expect(ui.historyRequests).toHaveLength(1)
})

test('loads conversation history only when a phone user selects a row', async ({ page, ui }) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Open navigation' }).tap()
  const drawer = page.getByRole('dialog', { name: 'Navigation' })
  const swiped = ui.sessions[1]!
  const other = drawer.getByRole('link', { name: swiped.title, exact: true })
  await expect(other).toBeVisible()

  // A gesture can start on a row without committing a tap.
  await other.dispatchEvent('touchstart')
  await other.dispatchEvent('touchcancel')
  await drawer.getByRole('link', { name: ui.sessions[0]!.title, exact: true }).tap()
  await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeVisible()
  expect(ui.historyRequests.some((url) => url.pathname.endsWith('/' + swiped.id))).toBe(false)
})

test('waits for the mobile drawer before loading expanded workspaces', async ({ page, ui }) => {
  const workspace = { id: 'notes', name: 'Field notes', brief: '', resources: [], color: 'default' as const, createdAt: 1, updatedAt: 1 }
  const session = ui.sessions[1]!
  session.workspaceId = workspace.id
  ui.workspaces.push(workspace)
  await page.addInitScript((id) => {
    localStorage.setItem('leon.web-app.workspace-expanded.ui-tests', JSON.stringify([id]))
  }, workspace.id)

  await page.goto('./')
  await expect(page.getByRole('button', { name: 'Collapse Field notes', includeHidden: true })).toHaveCount(1)
  const groupRequests = (): URL[] => ui.requests.filter((url) => url.searchParams.get('workspace_id') === workspace.id)
  expect(groupRequests()).toHaveLength(0)

  const opener = page.getByRole('button', { name: 'Open navigation' })
  const drawer = page.getByRole('dialog', { name: 'Navigation' })
  await opener.tap()
  await expect(drawer.getByRole('link', { name: session.title, exact: true })).toBeVisible()
  expect(groupRequests()).toHaveLength(1)

  await drawer.getByRole('button', { name: 'Close navigation' }).tap()
  await expect(drawer).toHaveCount(0)
  await opener.tap()
  await expect(drawer.getByRole('link', { name: session.title, exact: true })).toBeVisible()
  expect(groupRequests()).toHaveLength(1)
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test('uses the conversation drawer on a phone (' + reducedMotion + ')', async ({ page, ui }, testInfo) => {
    await page.emulateMedia({ reducedMotion })
    await page.goto('./')
    await setFixtureTheme(page, reducedMotion === 'reduce' ? 'light' : 'dark')

    const menuButton = page.getByRole('button', { name: 'Open navigation' })
    const drawer = page.getByRole('dialog', { name: 'Navigation' })
    const composer = page.getByRole('textbox', { name: 'Message Leon' })

    await expect(composer).not.toBeFocused()
    await expect(drawer).toHaveCount(0)
    await menuButton.tap()
    const closeButton = drawer.getByRole('button', { name: 'Close navigation' })
    await expect(closeButton).toBeFocused()
    for (const control of [menuButton, closeButton]) {
      await expect(control).toHaveCSS('width', '44px')
      await expect(control).toHaveCSS('height', '44px')
    }
    await expect(drawer.getByRole('button', { name: 'New workspace' })).toBeVisible()
    await finishFiniteAnimations(drawer)
    const screenshot = testInfo.outputPath('mobile-drawer.png')
    await page.screenshot({ path: screenshot })
    await testInfo.attach('mobile-drawer', { path: screenshot, contentType: 'image/png' })
    await drawer.getByRole('link', { name: ui.sessions[0]!.title, exact: true }).tap()

    await expect(drawer).toHaveCount(0)
    await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeVisible()
    await expect(menuButton).toBeFocused()
    await composer.tap()
    await expect(composer).toBeFocused()

    await menuButton.tap()
    await drawer.getByRole('link', { name: 'New session' }).tap()
    await expect(page).toHaveURL(/\/web-app\/$/)
    await expect(drawer).toHaveCount(0)

    await menuButton.tap()
    await page.keyboard.press('Escape')
    await expect(menuButton).toBeFocused()
    await expect(drawer).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

    await page.setViewportSize({ width: 844, height: 390 })
    await menuButton.tap()
    const landscapeSession = drawer.getByRole('link', { name: ui.sessions[1]!.title, exact: true })
    await expect(landscapeSession).toBeInViewport()
    await landscapeSession.tap()
    await expect(page).toHaveURL('/web-app/session/' + ui.sessions[1]!.id)
  })
}

test('keeps drafting and session search above the keyboard on a phone', async ({ page, ui }) => {
  await page.goto(SESSION_URL)
  await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeVisible()
  expect(ui.historyRequests).toHaveLength(1)

  const composer = page.getByRole('textbox', { name: 'Message Leon' })
  await composer.tap()
  const shortenedHeight = await page.evaluate(() => {
    const viewport = window.visualViewport!
    const height = viewport.height - 260
    Object.defineProperty(viewport, 'height', { configurable: true, value: height })
    viewport.dispatchEvent(new Event('resize'))

    return height
  })

  await expect.poll(async () => {
    const field = (await composer.boundingBox())!
    return field.y + field.height
  }).toBeLessThan(shortenedHeight)

  await page.getByRole('button', { name: 'Open navigation' }).tap()
  await page.getByRole('button', { name: 'Search sessions' }).tap()
  const search = page.getByRole('dialog', { name: 'Search sessions' })
  await expect(search).toBeVisible()
  await page.evaluate(() => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      offsetTop: { configurable: true, value: 160 },
      height: { configurable: true, value: 260 }
    })
    viewport.dispatchEvent(new Event('scroll'))
  })
  await expect.poll(async () => {
    const dialog = (await search.boundingBox())!
    return dialog.y >= 160 && dialog.y + dialog.height <= 420
  }).toBe(true)
  await expect(search.getByRole('combobox', { name: 'Search sessions' })).toBeVisible()
})

test('uses the mobile Settings section picker and keeps it within the keyboard viewport', async ({ page, ui }, testInfo) => {
  void ui
  await page.goto('settings/general')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  const search = settings.getByRole('combobox', { name: 'Search settings' })
  const picker = settings.getByRole('button', { name: /^Settings section ·/ })
  const choices = page.getByRole('menu', { name: 'Settings section', exact: true })

  await expect(picker).toHaveText('General')
  await expect(search).not.toBeFocused()
  await expect(settings.getByRole('navigation', { name: 'Settings', exact: true })).toHaveCount(0)
  await picker.tap()
  await expect(choices.getByRole('menuitemradio', { name: 'General', exact: true })).toHaveAttribute('aria-checked', 'true')
  await choices.getByRole('menuitemradio', { name: 'Appearance', exact: true }).tap()
  await expect(page).toHaveURL(/\/settings\/appearance$/)
  await expect(picker).toHaveText('Appearance')
  await finishFiniteAnimations(page.locator('body'))
  await testInfo.attach('mobile-settings', { body: await page.screenshot(), contentType: 'image/png' })

  await search.tap()
  await search.fill('accent')
  await page.evaluate(() => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      offsetTop: { configurable: true, value: 170 },
      offsetLeft: { configurable: true, value: 20 },
      width: { configurable: true, value: 350 },
      height: { configurable: true, value: 240 },
      scale: { configurable: true, value: 1.1 }
    })
    viewport.dispatchEvent(new Event('resize'))
  })
  await expect.poll(async () => {
    const bounds = (await settings.boundingBox())!
    return bounds.x >= 20 && bounds.x + bounds.width <= 370 && bounds.y >= 170 && bounds.y + bounds.height <= 410
  }).toBe(true)
  const result = settings.getByRole('option', { name: /Accent color/ })
  await expect(result).toBeInViewport()
  await result.tap()
  await expect(page).toHaveURL(/\/settings\/appearance\/accent-color$/)
  await expect(search).not.toBeFocused()
  await picker.tap()
  await expect.poll(async () => {
    const menu = await choices.boundingBox()
    return menu !== null && menu.y >= 170 && menu.y + menu.height <= 410
  }).toBe(true)
})
