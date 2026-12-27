import type { Page, Route } from '@playwright/test'

import { UpdatePhase, UpdateStage, type UpdateSnapshot } from '../../../bridges/runtime/contracts/updates'
import { UPDATE_FIXTURE } from '../../fixtures/updates'
import { test, expect, setFixtureTheme } from './fixtures'

const WEEK_MS = 7 * 24 * 60 * 60 * 1_000

async function offerManualUpdate(page: Page, ui: { updates: UpdateSnapshot }, readyAt = Date.now()): Promise<void> {
  await page.route('**/api/v1/updates/prepare', async (route) => {
    const release = ui.updates.check!.release!
    expect(route.request().postDataJSON()).toEqual({ tag: release.tag })
    ui.updates.state = { id: 'verified-update', tag: release.tag, phase: UpdatePhase.Ready, readyAt,
      version: release.version, error: null }
    await route.fulfill({ status: 202, json: ui.updates })
  })
}

test('a manual check on a packaged server goes straight to download and restart', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  ui.updates.check!.release = null
  await page.route('**/api/v1/updates/check', async (route) => {
    ui.updates.check!.release = release
    ui.updates.state = { id: 'packaged', tag: release.tag, version: release.version,
      error: null, phase: UpdatePhase.Preparing,
      progress: { phase: UpdateStage.Downloading, downloadedBytes: 0, totalBytes: null } }
    await route.fulfill({ json: ui.updates })
  })
  await page.goto('./')
  await page.getByRole('button', { name: 'Check for updates', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Downloading…', exact: true })).toBeDisabled()
  const restart = page.getByRole('button', { name: 'Restart to update' })
  await expect(restart).toHaveCount(0)
  ui.updates.state!.readyAt = Date.now() - WEEK_MS
  ui.updates.state!.phase = UpdatePhase.Ready
  await expect(page.getByRole('button', { name: 'Restart now', exact: true })).toBeEnabled()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(restart).toBeInViewport()

  await page.setViewportSize({ width: 1_024, height: 540 })
  const last = page.getByRole('link', { name: ui.sessions.at(-1)!.title, exact: true })
  await expect(last).not.toBeInViewport()
  const position = await restart.boundingBox()

  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  expect(await restart.boundingBox()).toEqual(position)
})

for (const [theme, reducedMotion] of [['dark', 'no-preference'], ['light', 'reduce']] as const) {
  test(`checks once with cloud-arrow feedback and distinguishes up-to-date from failure (${theme})`, async ({ page, ui }) => {
    ui.updates.check!.release = null
    let requested = Promise.withResolvers<Route>()
    await page.route('**/api/v1/updates/check', (route) => requested.resolve(route))
    await page.emulateMedia({ reducedMotion })
    await page.goto('./')
    await setFixtureTheme(page, theme)
    await page.getByRole('button', { name: 'Check for updates', exact: true }).click()
    const route = await requested.promise
    const checking = page.getByRole('button', { name: 'Checking for updates…', exact: true })
    await expect(checking).toBeDisabled()
    await expect(checking).toHaveAttribute('aria-busy', 'true')
    await expect(checking.locator('.icon-part-download')).toHaveCSS('animation-name', reducedMotion === 'reduce' ? 'none' : 'icon-download')
    await expect(checking.locator('.loader')).toHaveCount(0)
    await route.fulfill({ json: ui.updates })
    await expect(page.getByText('I’m already up to date', { exact: true })).toBeVisible()
    await expect(page.getByText(`I’m running v${ui.updates.check!.currentVersion}.`, { exact: true })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('button', { name: 'Close notification', exact: true }).click()

    requested = Promise.withResolvers<Route>()
    await page.getByRole('button', { name: 'Check for updates', exact: true }).click()
    await (await requested.promise).fulfill({ status: 503, json: { message: 'Release information is temporarily unavailable.' } })
    await expect(page.getByText('I couldn’t check for updates', { exact: true })).toBeVisible()
    await expect(page.getByText('I’m already up to date', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Check for updates', exact: true })).toBeEnabled()
  })

  test(`shows release metadata, Markdown summary and categorized changes without applying on cancel (${theme})`, async ({ page, ui }, testInfo) => {
    const release = ui.updates.check!.release!
    if (theme === 'light') {
      release.date = '2026-11-16'
    }
    const date = release.date ?? release.publishedAt.slice(0, 10)
    const markdownRequest = Promise.withResolvers<Route>()
    await page.route('**/assets/markdown-vendor-*.js', (route) => markdownRequest.resolve(route), { times: 1 })
    await page.emulateMedia({ reducedMotion })
    await page.goto('./')
    await setFixtureTheme(page, theme)
    const available = page.getByRole('button', { name: 'New update available!', exact: true })
    await expect(available).toHaveText('')
    await available.click()
    const markdown = await markdownRequest.promise
    const checking = page.getByRole('button', { name: 'Checking for updates…', exact: true })
    await expect(checking).toHaveAttribute('aria-busy', 'true')
    await expect(checking).toBeDisabled()
    await expect(checking.locator('.icon-part-download')).toHaveCSS('animation-name', reducedMotion === 'reduce' ? 'none' : 'icon-download')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await markdown.continue()
    const dialog = page.getByRole('dialog', { name: release.title, exact: true })
    await expect(dialog.getByText(release.version, { exact: true })).toBeVisible()
    await expect(dialog.locator('time')).toHaveAttribute('datetime', date)
    await expect(dialog.getByText(date, { exact: true })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: release.title, exact: true })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'A shared home for each project', exact: true })).toBeVisible()
    await expect(checking).toHaveCount(0)
    await expect(dialog.locator('strong').filter({ hasText: 'brief and folders' })).toBeVisible()
    await expect(dialog.locator('.streaming-text-character-new')).toHaveCount(0)
    for (const label of ['New', 'Improvements', 'Fixes', 'Removed']) {
      const category = dialog.getByRole('region', { name: label, exact: true })
      await expect(category.getByRole('heading', { name: label, exact: true })).toBeVisible()
      await expect(category.getByRole('listitem')).toHaveCount(1)
    }
    await expect(dialog).toHaveCSS('opacity', '1')
    await page.screenshot({ path: testInfo.outputPath(`release-dialog-${theme}.png`) })
    await page.setViewportSize({ width: 390, height: 640 })
    await expect(dialog.getByRole('button', { name: 'Update Leon', exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
    const body = dialog.locator('.dialog-body')
    const topFade = dialog.locator('.scroll-container-mask-top')
    const bottomFade = dialog.locator('.scroll-container-mask-bottom')
    expect(await body.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
    await expect(topFade).toHaveCSS('opacity', '0')
    await expect(bottomFade).toHaveCSS('opacity', '1')
    await page.screenshot({ path: testInfo.outputPath(`release-dialog-${theme}-narrow.png`) })
    await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect(topFade).toHaveCSS('opacity', '1')
    await expect(bottomFade).toHaveCSS('opacity', '0')
    await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(ui.requests.filter((request) => request.pathname.endsWith('/updates/apply'))).toHaveLength(0)
  })
}

for (const outcome of ['completed', 'failed'] as const) {
  test(`reconnects after an accepted update and handles its ${outcome} receipt once`, async ({ page, ui }) => {
    await offerManualUpdate(page, ui)
    let applications = 0
    let loads = 0
    page.on('load', () => loads++)
    await page.route('**/api/v1/updates/apply', async (route) => {
      applications++
      expect(route.request().postDataJSON()).toEqual({ tag: UPDATE_FIXTURE.check!.release!.tag, id: 'verified-update' })
      ui.updates = { check: ui.updates.check, state: {
        id: 'update-receipt', phase: UpdatePhase.Scheduled, version: UPDATE_FIXTURE.check!.release!.version, error: null
      } }
      await route.fulfill({ status: 202, json: ui.updates })
    })
    await page.goto('./')
    await page.getByRole('button', { name: 'New update available!', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: UPDATE_FIXTURE.check!.release!.title, exact: true })
    await dialog.getByRole('button', { name: 'Update Leon', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    const prompt = page.getByRole('dialog', { name: 'My update is ready' })
    await expect(prompt).toBeVisible()
    expect(applications).toBe(0)
    await prompt.getByRole('button', { name: 'Restart now' }).click()
    await expect.poll(() => applications).toBe(1)
    await expect(page.getByRole('button', { name: 'Updating…', exact: true })).toBeDisabled()
    const received = ui.updates.state!
    const disconnected = Promise.withResolvers<void>()
    await page.route('**/api/v1/updates', async (route) => {
      await route.fulfill({ status: 503, json: { message: 'Restarting' } })
      disconnected.resolve()
    })
    await disconnected.promise
    await page.unroute('**/api/v1/updates')
    ui.updates = { check: null, state: { ...received,
      phase: outcome === 'completed' ? UpdatePhase.Completed : UpdatePhase.Failed,
      error: outcome === 'failed' ? 'I restored the previous version after the build failed.' : null } }
    if (outcome === 'completed') {
      await expect.poll(() => loads).toBe(2)
      await expect(page.getByRole('button', { name: 'Check for updates', exact: true })).toBeVisible()
    } else {
      await expect(page.getByText('I couldn’t finish updating', { exact: true })).toBeVisible()
      await expect(dialog).toHaveCount(0)
      expect(loads).toBe(1)
    }
    expect(applications).toBe(1)
    await expect(page.getByText('I couldn’t check for updates', { exact: true })).toHaveCount(0)
  })
}

test('keeps release notes readable when installation is unavailable and reports rejected starts', async ({ page, ui }) => {
  ui.updates.check!.canInstall = false
  ui.updates.check!.reason = 'I need your local changes committed before updating.'
  await page.goto('./')
  await page.getByRole('button', { name: 'New update available!', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: UPDATE_FIXTURE.check!.release!.title, exact: true })
  await expect(dialog.getByRole('button', { name: 'Update Leon', exact: true })).toBeDisabled()
  await expect(dialog.getByText(ui.updates.check!.reason, { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  ui.updates = structuredClone(UPDATE_FIXTURE) as UpdateSnapshot
  await page.getByRole('button', { name: 'New update available!', exact: true }).click()
  await dialog.getByRole('button', { name: 'Update Leon', exact: true }).click()
  await expect(page.getByText('I couldn’t start the update', { exact: true })).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('updates the desktop independently when the server is already current', async ({ page, ui }) => {
  ui.updates.check!.release = null
  await page.route('/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><meta name="leon-desktop" content="true"><meta name="leon-desktop-updates" content="true">') })
  })
  const desktop = { supported: true, currentVersion: '0.1.0', version: '0.1.1', phase: 'ready', readyAt: Date.now() - WEEK_MS,
    releaseNotes: 'Native improvements.', progress: null, error: null, reason: null }
  await page.route('**/__desktop/updates/state', (route) => route.fulfill({ json: desktop }))
  await page.route('**/__desktop/updates/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(desktop)}\n\n` }))
  await page.route('**/__desktop/updates/check', (route) => route.fulfill({ json: desktop }))
  let installs = 0
  await page.route('**/__desktop/updates/install', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ version: desktop.version })
    installs++
    await route.fulfill({ status: 202, json: { ...desktop, phase: 'installing' } })
  })
  await page.goto('./')
  const cloud = page.getByRole('button', { name: 'Restart now', exact: true })
  await expect(cloud).toHaveText('New')
  await expect(page.getByRole('button', { name: 'Restart to update' })).toBeEnabled()
  await cloud.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(() => installs).toBe(1)
  expect(ui.requests.filter((request) => request.pathname.endsWith('/updates/apply'))).toHaveLength(0)
})

test('keeps a ready desktop update accessible when server update discovery fails', async ({ page }) => {
  await page.route('/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><meta name="leon-desktop-updates" content="true">') })
  })
  const desktop = { supported: true, currentVersion: '0.1.0', version: '0.1.1', phase: 'ready',
    releaseNotes: 'Native improvements.', progress: null, error: null, reason: null }
  await page.route('**/__desktop/updates/state', (route) => route.fulfill({ json: desktop }))
  await page.route('**/__desktop/updates/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(desktop)}\n\n` }))
  await page.route('**/__desktop/updates/check', (route) => route.fulfill({ json: desktop }))
  await page.route('**/api/v1/updates/check', (route) => route.fulfill({ status: 503, json: { message: 'Release discovery is unavailable.' } }))
  await page.goto('./')
  await page.getByRole('button', { name: 'New update available!', exact: true }).click()
  await expect(page.getByText('I couldn’t check for updates', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Restart now', exact: true })).toBeEnabled()
})

for (const outcome of ['completed', 'failed'] as const) {
  test(`coordinates one update action and permits app replacement only after a ${outcome} server receipt`, async ({ page, ui }) => {
    await page.route('/', async (route) => {
      const response = await route.fetch()
      await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><meta name="leon-desktop-updates" content="true">') })
    })
    const native = { supported: true, currentVersion: '0.1.0', version: '0.1.1', phase: 'ready', readyAt: Date.now() - WEEK_MS,
      releaseNotes: 'Native improvements.', progress: null, error: null, reason: null }
    await page.route('**/__desktop/updates/state', (route) => route.fulfill({ json: native }))
    await page.route('**/__desktop/updates/events', (route) => route.fulfill({
      contentType: 'text/event-stream', body: `data: ${JSON.stringify(native)}\n\n`
    }))
    await page.route('**/__desktop/updates/check', (route) => route.fulfill({ json: native }))
    let installs = 0
    await offerManualUpdate(page, ui, native.readyAt)
    let applications = 0
    await page.route('**/__desktop/updates/install', async (route) => {
      installs++
      expect(route.request().postDataJSON()).toEqual({ version: native.version })
      await route.fulfill({ status: 202, json: { ...native, phase: 'installing' } })
    })
    await page.route('**/api/v1/updates/apply', async (route) => {
      applications++
      ui.updates.state = { id: 'coordinated-update', phase: UpdatePhase.Installing,
        version: ui.updates.check!.release!.version, error: null }
      await route.fulfill({ status: 202, json: ui.updates })
    })
    await page.goto('./')
    await page.getByRole('button', { name: 'New update available!', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('tab')).toHaveCount(0)
    const before = ui.requests.filter(({ pathname }) => pathname.endsWith('/updates')).length
    await dialog.getByRole('button', { name: 'Update Leon', exact: true }).click()
    await dialog.getByRole('button', { name: 'Later', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(applications).toBe(0)
    expect(installs).toBe(0)
    const restart = page.getByRole('button', { name: 'Restart to update' })

    await restart.click()
    await expect(restart).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Updating…', exact: true })).toBeDisabled()
    await expect.poll(() => ui.requests.filter(({ pathname }) => pathname.endsWith('/updates')).length).toBeGreaterThan(before)
    expect(installs).toBe(0)
    ui.updates.state = { ...ui.updates.state!, phase: outcome === 'completed' ? UpdatePhase.Completed : UpdatePhase.Failed,
      error: outcome === 'failed' ? 'My previous server version was restored.' : null }
    if (outcome === 'completed') {
      await expect.poll(() => installs).toBe(1)
    } else {
      await expect(page.getByText('I couldn’t finish updating', { exact: true })).toBeVisible()
      expect(installs).toBe(0)
    }
    expect(applications).toBe(1)
  })
}

test('confirms leaving during server installation without cancelling or repeating the accepted update', async ({ page, ui }) => {
  await offerManualUpdate(page, ui)
  let applications = 0
  await page.route('**/api/v1/updates/apply', async (route) => {
    applications++
    ui.updates.state = { id: 'background-update', phase: UpdatePhase.Installing,
      version: ui.updates.check!.release!.version, error: null }
    await route.fulfill({ status: 202, json: ui.updates })
  })
  await page.goto('./')
  await page.getByRole('button', { name: 'New update available!', exact: true }).click()
  await page.getByRole('button', { name: 'Update Leon', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Restart now', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Updating…', exact: true })).toBeDisabled()

  const confirmation = page.waitForEvent('dialog')
  await page.close({ runBeforeUnload: true })
  const prompt = await confirmation
  expect(prompt.type()).toBe('beforeunload')
  await prompt.dismiss()
  expect(page.isClosed()).toBe(false)
  await expect(page.getByRole('button', { name: 'Updating…', exact: true })).toBeVisible()
  expect(applications).toBe(1)

  page.once('dialog', async (dialog) => {
    expect(dialog.type()).toBe('beforeunload')
    await dialog.accept()
  })
  const closed = page.waitForEvent('close')
  await page.close({ runBeforeUnload: true })
  await closed
  expect(applications).toBe(1)
  expect(ui.updates.state?.phase).toBe(UpdatePhase.Installing)
})

test('reminds me after a restart has been available for a week without reloading', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  const now = Date.now()
  const reminder = page.getByRole('button', { name: 'Restart to update' })

  await page.clock.install({ time: now })
  ui.updates.state = {
    id: 'waiting', tag: release.tag, version: release.version, phase: UpdatePhase.Ready,
    readyAt: now - WEEK_MS + 30_000, error: null
  }
  await page.goto('./')
  await expect(page.getByRole('button', { name: 'Restart now', exact: true })).toBeEnabled()
  await expect(reminder).toHaveCount(0)

  await page.clock.fastForward(60_000)
  await expect(reminder).toBeEnabled()
})

test('keeps an automatic download quiet and ready across page reloads', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  ui.updates.state = { id: 'automatic', phase: UpdatePhase.Preparing, version: release.version,
    progress: { phase: UpdateStage.Downloading, downloadedBytes: 32, totalBytes: 128 },
    tag: release.tag, error: null }
  await page.goto('./')
  const downloading = page.getByRole('button', { name: 'Downloading 25%', exact: true })
  await expect(downloading).toBeDisabled()
  await expect(downloading.locator('.icon-part-download')).toHaveCSS('animation-name', 'icon-download')
  await downloading.hover()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toHaveText('Downloading 25%')
  ui.updates.state.progress!.downloadedBytes = 128
  await expect(tooltip).toHaveText('Downloading 100%')
  ui.updates.state.progress!.phase = UpdateStage.Verifying
  await expect(tooltip).toHaveText('Preparing…')
  ui.updates.state.phase = UpdatePhase.Ready
  const cloud = page.getByRole('button', { name: 'Restart now', exact: true })
  await expect(cloud).toBeEnabled()
  await expect(cloud).toHaveText('New')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await expect(cloud).toBeEnabled()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(ui.requests.filter(({ pathname }) => pathname.endsWith('/updates/apply'))).toHaveLength(0)
})

test('relaunches a managed Desktop once after a server-only restart succeeds', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  const state = { id: 'local-update', tag: release.tag, version: release.version, error: null }
  ui.updates.state = { ...state, phase: UpdatePhase.Ready }
  await page.route('/', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><meta name="leon-desktop-updates" content="true">') })
  })
  const desktop = { supported: false, currentVersion: release.version, version: null, phase: 'idle' }
  await page.route('**/__desktop/updates/state', (route) => route.fulfill({ json: desktop }))
  await page.route('**/__desktop/updates/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(desktop)}\n\n` }))
  let restarts = 0
  await page.route('**/__desktop/updates/relaunch', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ id: state.id })
    restarts++
    await route.fulfill({ status: 202, json: desktop })
  })
  await page.route('**/api/v1/updates/apply', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ tag: state.tag, id: state.id })
    ui.updates.state = { ...state, phase: UpdatePhase.Installing }
    await route.fulfill({ status: 202, json: ui.updates })
  })
  await page.goto('./')
  await page.getByRole('button', { name: 'Restart now', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Updating…', exact: true })).toBeDisabled()
  expect(restarts).toBe(0)
  ui.updates.state = { ...state, phase: UpdatePhase.Completed }
  await expect.poll(() => restarts).toBe(1)
})

test('shows installed notes once, independently of the next offer', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  ui.updates.installed = { ...release, title: 'What changed in this installation' }
  ui.updates.state = { id: 'installed', phase: UpdatePhase.Completed, version: release.version, error: null }
  await page.goto('./')
  const dialog = page.getByRole('dialog', { name: 'I’ve grown a little' })
  await expect(dialog.getByText(ui.updates.installed.title)).toBeVisible()
  await expect(dialog.getByText('Improvements', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Got it' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: 'New update available!' })).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test('explains a required update and protects a running turn until the server is idle', async ({ page, ui }) => {
  const release = ui.updates.check!.release!
  const requiredReason = 'I need a fix to keep your profile safe.'
  ui.updates.busy = true
  ui.updates.state = { id: 'required', phase: UpdatePhase.Ready, version: release.version,
    tag: release.tag, error: null, requiredReason }
  await page.goto('./')
  const dialog = page.getByRole('dialog', { name: 'I need an update' })
  await expect(dialog.getByText(requiredReason)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Later' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const restart = dialog.getByRole('button', { name: 'Restart now' })
  await expect(restart).toBeDisabled()
  ui.updates.busy = false
  await expect(restart).toBeEnabled()
})
