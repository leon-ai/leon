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
    await expect(drawer.getByRole('button', { name: 'Close navigation' })).toBeFocused()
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
  await expect.poll(async () => {
    const dialog = (await search.boundingBox())!
    return dialog.y + dialog.height
  }).toBeLessThan(shortenedHeight)
})
