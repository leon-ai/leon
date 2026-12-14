import type { Page } from '@playwright/test'
import {
  DESKTOP_BOOTSTRAP_META_NAME, DESKTOP_BOOTSTRAP_PATH, DESKTOP_META_NAME, DESKTOP_SIGN_IN_RETURN_PATH
} from '../../../bridges/runtime/contracts/desktop-client'
import { test, expect } from './fixtures'

async function useDesktop(page: Page, bootstrap = false): Promise<void> {
  await page.route('/', async (route) => {
    const response = await route.fetch()
    const meta = `<meta name="${DESKTOP_META_NAME}" content="true">` +
      (bootstrap ? `<meta name="${DESKTOP_BOOTSTRAP_META_NAME}" content="pending">` : '')
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head>' + meta) })
  })
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'events', (route) => route.fulfill({ status: 204 }))
}

test('first install opens on progress without the ready screen notice or extra actions', async ({ page }) => {
  await useDesktop(page, true)
  await page.setViewportSize({ width: 800, height: 520 })
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'state', (route) => route.fulfill({ json: {
    phase: 'running', firstRun: { machine: 'computer', shareMetrics: true }, steps: [
      { id: 'download', phase: 'running', sublabel: 'leon-server.tar.gz', value: 32, total: 50 }
    ]
  } }))

  await page.goto('./')
  const setup = page.getByRole('region', { name: 'Configuration', exact: true })
  await expect(setup.getByRole('status')).toHaveText('I’m downloading my server...')
  await expect(setup.getByText('Downloading leon-server.tar.gz... 64%')).toBeVisible()
  await expect(setup.getByRole('checkbox')).toHaveCount(0)
  await expect(setup.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0)
  await expect(setup.getByText(/I share anonymous usage metrics/)).toHaveCount(0)
})

test('the next download extends the existing setup path as work starts', async ({ page }) => {
  await useDesktop(page, true)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const state = { phase: 'running', firstRun: { machine: 'computer', shareMetrics: false } }
  const stage = { id: 'provisioning', phase: 'running' }
  const node = { id: 'binary:node', label: 'node', group: 'provisioning' }
  const next = Promise.withResolvers<void>()
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'state', (route) => route.fulfill({
    json: { ...state, steps: [stage, { ...node, phase: 'running', sublabel: 'node.tar.gz' }] }
  }))
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'events', async (route) => {
    await next.promise
    const steps = [stage, { ...node, phase: 'complete' },
      { id: 'binary:pnpm', label: 'pnpm', group: 'provisioning', phase: 'running', sublabel: 'pnpm.tar.gz' }]
    await route.fulfill({
      contentType: 'text/event-stream', body: `data: ${JSON.stringify({ ...state, steps })}\n\n`
    })
  })

  await page.goto('./')
  const rows = page.getByRole('list', { name: 'Execution plan' }).getByRole('listitem')
  await expect(rows).toHaveText(['Downloading node.tar.gz...'])
  const first = await rows.first().elementHandle()
  next.resolve()
  await expect(rows).toHaveText(['Node.js installed', 'Downloading pnpm.tar.gz...'])
  expect(await first.evaluate((element) => element.isConnected)).toBe(true)
  await expect(rows.first()).toHaveCSS('animation-name', 'activity-link-draw', { pseudo: 'after' })
})

test('artwork without a known size shows the filename without a percentage or setup logs', async ({ page }) => {
  await useDesktop(page, true)
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'state', (route) => route.fulfill({ json: {
    phase: 'running', firstRun: { machine: 'computer', shareMetrics: false }, preparing: 'vibes',
    steps: [
      { id: 'prepare', phase: 'running', details: ['private details'] },
      { id: 'artwork', phase: 'running', group: 'vibes', sublabel: 'winter.zip', value: 32, total: null },
      { id: 'spinner', phase: 'running', label: 'private output' }
    ]
  } }))

  await page.goto('./')
  await expect(page.getByRole('list', { name: 'Execution plan' })).toHaveText('Downloading winter.zip...')
})

test('waiting for the server keeps the first install on Startup until model setup', async ({ page }) => {
  await useDesktop(page, true)
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'state', (route) => route.fulfill({ json: {
    phase: 'running', firstRun: { machine: 'computer', shareMetrics: false }, preparing: 'tools',
    steps: [{ id: 'prepare', phase: 'complete' }, { id: 'start', label: 'Starting my server', phase: 'complete' },
      { id: 'ready', label: 'Waiting for my server', phase: 'running' }]
  } }))

  await page.goto('./')
  await expect(page.getByRole('status').filter({ hasText: 'I’m starting my server...' })).toBeVisible()
  await expect(page.getByText(/I share anonymous usage metrics/)).toHaveCount(0)
})

test('Desktop returns only after the selected subscription connects in the browser', async ({ page, ui }) => {
  await useDesktop(page)
  let provider = ''
  let cancelled = false
  let result: 'waiting' | 'failed' | 'connected' = 'waiting'
  let returns = 0
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: true }
  }))
  await page.route('**/api/v1/onboarding', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { machine: 'computer', suggestions: [], localModels: [] } })
    }
    const body = route.request().postDataJSON()
    if (body.action === 'cancel') {
      cancelled = true
      return route.fulfill({ json: {} })
    }
    provider = body.provider
    return route.fulfill({ json: { url: 'https://example.invalid/sign-in' } })
  })
  await page.route('**/api/v1/onboarding/sign-in', (route) => route.fulfill({ json: {
    waiting: result === 'waiting',
    connected: result === 'connected' ? { provider, name: 'ChatGPT' } : undefined
  } }))
  await page.route(DESKTOP_SIGN_IN_RETURN_PATH, (route) => {
    expect(route.request().method()).toBe('POST')
    returns += 1
    return route.fulfill({ status: 204 })
  })

  await page.goto('./')
  const setup = page.getByRole('region', { name: 'Configuration', exact: true })
  await setup.getByRole('radio', { name: 'Connect a subscription' }).click()
  const chat = setup.getByRole('radio', { name: 'ChatGPT', exact: true })
  const start = setup.getByRole('button', { name: 'Continue with ChatGPT' })
  await chat.click()
  await start.click()
  await setup.getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(() => cancelled).toBe(true)
  await chat.click()
  result = 'failed'
  await start.click()
  await expect(setup.getByRole('alert')).toContainText('couldn’t finish signing in')
  expect(returns).toBe(0)

  result = 'waiting'
  await setup.getByRole('button', { name: 'Retry' }).click()
  await expect(setup.getByRole('button', { name: 'Open sign-in' })).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(returns).toBe(0)
  result = 'connected'
  await expect(setup.getByRole('button', { name: 'Meet Leon' })).toBeAttached()
  expect(returns).toBe(1)
})
