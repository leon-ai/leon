import type { Page } from '@playwright/test'
import {
  CONFIGURATION_WINDOW, DESKTOP_BOOTSTRAP_META_NAME, DESKTOP_BOOTSTRAP_PATH, DESKTOP_META_NAME, DESKTOP_SIGN_IN_RETURN_PATH
} from '../../../bridges/runtime/contracts/desktop-client'
import { INTRODUCTION_OPENING, introductionReplyId, type LocalModelJob } from '../../../bridges/runtime/contracts/onboarding'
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

test('the compact launcher follows an update without exposing setup logs', async ({ page }) => {
  await useDesktop(page, true)
  const state = { phase: 'running', steps: [
    { id: 'prepare:log', phase: 'complete', label: 'private output' },
    { id: 'update', phase: 'running', label: 'Checking my prepared update' }
  ] }
  const next = Promise.withResolvers<void>()
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'state', (route) => route.fulfill({ json: {
    ...state, steps: [...state.steps,
      { id: 'update-install', phase: 'running', sublabel: 'update', value: 32, total: 50 }]
  } }))
  await page.route(DESKTOP_BOOTSTRAP_PATH + 'events', async (route) => {
    await next.promise
    const steps = [...state.steps,
      { id: 'update-install', phase: 'complete' }, { id: 'update-restart', phase: 'running' }]
    await route.fulfill({
      contentType: 'text/event-stream', body: `data: ${JSON.stringify({ ...state, steps })}\n\n`
    })
  })

  await page.goto('./')
  const rows = page.getByRole('list', { name: 'Execution plan' }).getByRole('listitem')
  await expect(rows).toHaveText(['Update checked', 'Downloading update... 64%'])
  next.resolve()
  await expect(rows).toHaveText(['Update checked', 'Update installed', 'Restarting my server...'])
})

test('first install opens on progress without the ready screen notice or extra actions', async ({ page }) => {
  await useDesktop(page, true)
  await page.setViewportSize(CONFIGURATION_WINDOW)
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
  await expect(setup.getByText(/I share anonymous setup and usage statistics/)).toHaveCount(0)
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
  await expect(page.getByText(/I share anonymous setup and usage statistics/)).toHaveCount(0)
})

test('discovered AI fellows reveal hidden choices and return to the first suggestion', async ({ page, ui }) => {
  await useDesktop(page)
  await page.setViewportSize(CONFIGURATION_WINDOW)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const suggestions = Array.from({ length: 8 }, (_, index) => ({
    id: String(index), provider: 'openai', label: `Use account ${index + 1}`, description: 'Found through Codex'
  }))
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: true }
  }))
  await page.route('**/api/v1/onboarding', (route) => route.fulfill({
    json: { machine: 'computer', suggestions, localModels: [] }
  }))
  // Register before navigation so the initial scroll is observable on fast machines.
  await page.addInitScript(() => {
    document.addEventListener('scroll', ({ target }) => {
      if (target instanceof HTMLElement && target.scrollTop > 0) {
        target.dataset['revealed'] = 'true'
      }
    }, true)
  })
  await page.goto('./')
  const list = page.getByRole('region', { name: 'Configuration' }).locator('.scroll-container-viewport')
  await expect(list).toHaveAttribute('data-revealed', 'true')
  await expect(list).toHaveJSProperty('scrollTop', 0)
  await expect(page.getByRole('radio', { name: 'Use account 1' })).toBeInViewport()
})

test('choosing a detected account opens an isolated sign-in window and keeps a manual fallback', async ({ page, ui }) => {
  const url = 'https://example.invalid/sign-in'
  const account = { id: 'account', provider: 'openai', label: 'Connect my ChatGPT account', signIn: true }
  await page.context().route(url, (route) => route.fulfill({ contentType: 'text/html', body: 'Sign in' }))
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: true }
  }))
  await page.route('**/api/v1/onboarding', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { machine: 'computer', suggestions: [account], localModels: [] } })
    }
    expect(route.request().postDataJSON()).toEqual({ action: 'fellow', id: account.id })
    return route.fulfill({ json: { url } })
  })
  await page.route('**/api/v1/onboarding/sign-in', (route) => route.fulfill({ json: { waiting: true } }))

  await page.goto('./')
  const opened = page.context().waitForEvent('page')
  await page.getByRole('radio', { name: account.label }).click()
  const popup = await opened
  await expect(popup).toHaveURL(url)
  expect(await popup.evaluate(() => window.opener === null)).toBe(true)
  await popup.close()
  const reopened = page.context().waitForEvent('page')
  await page.getByRole('button', { name: 'Open sign-in' }).click()
  await expect(await reopened).toHaveURL(url)
})

test('Desktop returns only after the selected subscription connects in the browser', async ({ page, ui }) => {
  await useDesktop(page)
  let provider = ''
  let cancelled = false
  let result: 'waiting' | 'failed' | 'connected' = 'waiting'
  let returns = 0
  let opened = 0
  await page.context().route('https://example.invalid/sign-in', (route) => {
    opened += 1
    return route.fulfill({ status: 200, body: 'Sign in' })
  })
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: true }
  }))
  await page.route('**/api/v1/onboarding', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { shareMetrics: false, machine: 'computer', suggestions: [], localModels: [] } })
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
    message: result === 'failed' ? 'I waited too long for sign-in. Please sign in again.' : undefined,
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
  await chat.click()
  await expect.poll(() => opened).toBe(1)
  await setup.getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(() => cancelled).toBe(true)
  result = 'failed'
  await chat.click()
  await expect(setup.getByRole('alert')).toContainText('Please sign in again')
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
  await expect(setup.getByText(/I share anonymous setup and usage statistics/)).toHaveCount(0)
  expect(returns).toBe(1)
})

test('setup retries an invalid key and opens the first conversation without replacing its feed at home', async ({ page, ui }) => {
  const session = ui.sessions[2]!
  const history = ui.history.get(session.id)!
  let pending = true
  const views = new Set<string>()
  await page.route('**/api/v1/onboarding/view', (route) => {
    const body = route.request().postDataJSON()
    expect(Object.keys(body)).toEqual(['view'])
    views.add(body.view)
    return route.fulfill({ json: {} })
  })
  let step = 'name'
  let turn = 0
  const inference = Promise.withResolvers<void>()
  await page.route('**/api/v1/onboarding/starters', (route) => route.abort('failed'))
  let failed = false

  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: pending }
  }))
  await page.route('**/api/v1/onboarding', async (route) => {
    const request = route.request()
    const introduction = { sessionId: session.id, step, turn, remembered: [] }
    if (request.method() === 'GET') {
      return route.fulfill({ json: { machine: 'macbook', shareMetrics: true, localModels: [], suggestions: [],
        ...(history.length && { introduction }) } })
    }

    const body = request.postDataJSON()
    if (body.action === 'key') {
      expect(body.provider).toBe('deepseek')
      expect(body.model).toBeTruthy()
      if (body.key === 'invalid') {
        return route.fulfill({ status: 422, json: { message: 'I couldn’t access this model.' } })
      }
      expect(body.key).toBe('valid')
      return route.fulfill({ json: { connected: { provider: body.provider, name: 'DeepSeek' } } })
    }
    let messageId: string = crypto.randomUUID()
    if (body.action === 'meet') {
      expect(body).toEqual({ action: 'meet' })
      for (const message of INTRODUCTION_OPENING) {
        history.push({ who: 'leon', messageId: crypto.randomUUID(), message, sentAt: Date.now(), isAddedToHistory: true })
      }
    } else if (body.action === 'finish') {
      expect(step).toBe('home')
      pending = false
    } else {
      expect(body).toMatchObject(step === 'name' ? { action: 'reply', step, answer: 'Sam' } : { action: 'skip', step })
      if (step === 'name' && !failed) {
        await inference.promise
        failed = true
        return route.fulfill({ status: 409, json: { message: 'Please retry.' } })
      }
      const id = introductionReplyId(turn++)
      history.push({ who: 'owner', messageId: id, message: body.answer ?? 'Skip', sentAt: Date.now(), isAddedToHistory: true })
      messageId = id + ':leon'
      step = ({ name: 'music', music: 'city', city: 'about', about: 'home' } as Record<string, string>)[step]!
    }
    history.push({
      who: 'leon', messageId, message: pending ? 'Next step **' + step + '**' : 'Welcome home.',
      sentAt: Date.now(), isAddedToHistory: true
    })
    return route.fulfill({ json: pending
      ? { introduction: { ...introduction, step, turn } }
      : { introduction: null, starters: ['Help me plan my day'] } })
  })

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    document.addEventListener('animationstart', (event) => {
      if (event.animationName === 'introduction-reply' && event.target instanceof HTMLElement) {
        event.target.dataset['entered'] = 'true'
      }
    })
  })
  await page.goto('./')
  const sidebar = page.locator('#app-sidebar')
  const setup = page.getByRole('region', { name: 'Configuration', exact: true })
  await setup.getByRole('radio', { name: 'Use an API key' }).click()
  await expect(sidebar).toHaveCount(0)
  await setup.getByRole('radio', { name: 'Groq' }).click()
  await expect(setup.getByText('I need a paid Groq plan.', { exact: false })).toBeVisible()
  await expect(setup.getByLabel('API key', { exact: true })).toBeVisible()
  await setup.getByRole('button', { name: 'Back' }).click()
  await setup.getByRole('radio', { name: 'DeepSeek' }).click()
  const key = setup.getByLabel('API key', { exact: true })
  const connect = setup.getByRole('button', { name: 'Connect', exact: true })
  await expect(setup.locator('.aurora-surface')).toHaveCount(0)
  await key.fill('invalid')
  await connect.click()
  await expect(setup.getByRole('alert')).toContainText('couldn’t access')
  await setup.getByRole('button', { name: 'Retry' }).click()
  await expect(key).toHaveValue('')
  await key.fill('valid')
  await connect.click()
  await expect(setup.getByRole('heading', { name: 'I’m ready to meet you.' })).toBeVisible()
  await expect(setup.getByText(/I share anonymous setup and usage statistics/)).toBeVisible()
  await expect(setup.getByRole('checkbox')).toHaveCount(0)
  await expect.poll(() => [...views]).toEqual(['meet'])
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await setup.getByRole('button', { name: 'Meet Leon' }).click()
  const feed = page.getByRole('region', { name: 'Session messages' })
  const arrivals = feed.locator('[data-entered="true"]')
  const answers = feed.locator('.final-answer-body')
  await expect(answers).toHaveCount(1)
  expect(views.has('name')).toBe(false)
  await expect(answers.first()).toContainText('Hi, I’m Leon. I just came to life.')
  const hand = answers.first().locator('span').first()
  await expect(hand).toHaveCSS('animation-name', 'introduction-wave')
  await expect(hand).toHaveCSS('animation-iteration-count', '1')
  await expect(answers).toHaveCount(2)
  await expect(answers.last().locator('p')).toHaveCount(3)
  await expect(answers.last()).toContainText('Remember that idea we talked about?')
  await expect(answers).toHaveCount(3)
  await expect(answers.last()).toContainText('personal AI should belong to you')
  await expect(answers).toHaveCount(4)
  await expect(answers.last()).toContainText('The world can get noisy.')
  await expect(page.getByLabel('Message Leon')).toHaveCount(0)
  expect(views.has('name')).toBe(false)
  const openingWithQuestion = INTRODUCTION_OPENING.length + 1
  await expect(answers).toHaveCount(openingWithQuestion)
  await expect(answers.last()).toContainText('Next step name')
  await expect(arrivals).toHaveCount(openingWithQuestion)
  await page.reload()
  await expect(answers).toHaveCount(openingWithQuestion, { timeout: 5_000 })
  await expect(feed.locator('.introduction-greeting')).toHaveCount(0)
  await expect(arrivals).toHaveCount(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(feed.getByRole('button', { name: 'Turn info' })).toHaveCount(0)
  const composer = page.getByRole('textbox', { name: 'Message Leon' })
  await composer.fill('Sam')
  await composer.press('Enter')
  const owner = feed.locator('.owner-message')
  await expect(owner).toHaveText('Sam')
  await expect(composer).toHaveValue('')
  await expect(feed.getByRole('region', { name: 'Leon’s work' })).toBeVisible()
  await expect(feed.getByRole('radio')).toHaveCount(0)
  inference.resolve()
  await expect(feed.getByRole('alert')).toBeVisible()
  await expect(owner).toHaveCount(0)
  await expect(composer).toHaveValue('Sam')
  await composer.press('Enter')
  await expect(page.getByRole('radio', { name: 'Sounds good' })).toBeVisible()
  await expect(owner).toHaveCount(1)
  await expect(answers.last().locator('strong')).toHaveText('music')
  await expect(arrivals).toHaveCount(0)
  await page.reload()
  await page.getByRole('radio', { name: 'Skip', exact: true }).click()
  await expect(feed).toContainText('Next step city')
  await expect(sidebar).toHaveCount(0)
  const original = await feed.elementHandle()
  const skip = feed.getByRole('radio', { name: 'Skip', exact: true })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await composer.fill('Unsent city')
  await skip.click()
  await expect(arrivals).toContainText('Next step about')
  await expect(composer).toHaveValue('')
  await skip.click()
  await page.getByRole('radio', { name: 'Let’s go home' }).click()
  await expect(sidebar).toBeVisible()
  await expect(sidebar).toHaveCSS('opacity', '1')
  await expect(page.locator('.vibes')).toHaveCSS('opacity', '1')
  await expect(feed).toContainText('Welcome home.')
  await expect.poll(() => [...views].sort()).toEqual(['about', 'city', 'home', 'meet', 'music', 'name', 'reached_home'])
  await expect(feed.getByRole('button', { name: 'Turn info' }).last()).toBeAttached()
  expect(await original.evaluate((element) => element.isConnected)).toBe(true)

  const suggestions = feed.getByRole('group', { name: 'Suggested messages' })
  await suggestions.getByRole('radio', { name: 'Help me plan my day' }).click()
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue('Help me plan my day')
  await expect(suggestions).toHaveCount(0)
  await expect(owner.filter({ hasText: 'Help me plan my day' })).toHaveCount(0)
  const message = 'Help me plan my morning'
  await composer.fill(message)
  await composer.press('Enter')
  await expect(answers.last()).toContainText('Completed ' + message)
  await expect(suggestions).toHaveCount(0)
  expect(history.filter((entry) => entry.message === message)).toHaveLength(1)
})

test('Home waits for choices based on the details kept after an undo', async ({ page, ui }) => {
  const session = ui.sessions[2]!
  const history = ui.history.get(session.id)!
  const stale = Promise.withResolvers<void>()
  const fresh = Promise.withResolvers<void>()
  let remembered = ['city', 'name']
  let pending = true
  let requests = 0

  history.push({ who: 'leon', messageId: crypto.randomUUID(), message: 'Shall we go home?',
    sentAt: Date.now(), isAddedToHistory: true })
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: pending }
  }))
  await page.route('**/api/v1/onboarding', (route) => {
    if (route.request().method() === 'POST') {
      const { action } = route.request().postDataJSON()
      if (action === 'finish') {
        pending = false
        return route.fulfill({ json: { introduction: null, starters: ['Help me plan my day'] } })
      }
      expect(action).toBe('undo')
      remembered = ['name']
    }
    return route.fulfill({ json: {
      machine: 'computer', suggestions: [], localModels: [],
      introduction: { sessionId: session.id, step: 'home', remembered }
    } })
  })
  const prompt = 'Make an Obsidian field journal for watercolor sketches'
  await page.route('**/api/v1/onboarding/starters', async (route) => {
    const first = ++requests === 1
    await (first ? stale : fresh).promise
    await route.fulfill({ json: [first ? 'Explore Oslo' : prompt] })
  })
  await page.goto('./')
  await expect.poll(() => requests).toBe(1)
  await page.getByRole('radio', { name: 'Review what I shared' }).click()
  await page.getByRole('button', { name: 'Undo · Home city' }).click()
  await expect.poll(() => requests).toBe(2)
  stale.resolve()
  await page.getByRole('radio', { name: 'Let’s go home' }).click()
  const progress = page.getByRole('status').filter({ hasText: 'getting a few ideas' })
  await expect(progress).toBeVisible()
  await expect(page.getByRole('group', { name: 'Go home', includeHidden: true })).toHaveCount(0)
  await expect(page.getByText('Saving…')).toHaveCount(0)
  expect(pending).toBe(true)
  fresh.resolve()
  await expect(page.getByLabel('Message Leon')).toBeEditable()
  await expect(progress).toHaveCount(0)
  expect(requests).toBe(2)
  await expect(page.getByRole('radio', { name: prompt })).toBeVisible()
  await expect(page.getByText('Explore Oslo')).toHaveCount(0)
  await page.getByLabel('Message Leon').fill('My own idea')
  await expect(page.getByRole('group', { name: 'Suggested messages' })).toHaveCount(0)
})

test('local setup waits for approval and follows each file through a reload before activation', async ({ page, ui }) => {
  await useDesktop(page)
  await page.setViewportSize(CONFIGURATION_WINDOW)
  const localJob: LocalModelJob = {
    id: 'assessment', progress: { stage: 'fitting', steps: ['Assessing Example Q8_0...', 'Assessing Example Q4_K_M...'] }
  }
  let started = false
  let approved = false
  let activated = ''
  let loadAttempts = 0
  await page.route('**/api/v1/profile-auth', (route) => route.fulfill({
    json: { authenticated: true, profile_name: ui.profile, onboarding: true }
  }))
  await page.route('**/api/v1/onboarding/local-model', (route) => route.fulfill({ json: localJob }))
  await page.route('**/api/v1/onboarding', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { machine: 'computer', suggestions: [], localModels: [], localJob: started ? localJob : undefined } })
    }
    const { action, download, model } = route.request().postDataJSON()
    expect(action).toBe('local')
    if (model) {
      loadAttempts += 1
      if (loadAttempts === 1) {
        return route.fulfill({ status: 422, json: { message: 'I couldn’t load this local model.' } })
      }
      activated = model
      return route.fulfill({ json: { connected: { provider: 'llamacpp', name: model } } })
    }
    if (download) {
      expect(download).toBe(localJob.id)
      approved = true
      localJob.progress = { stage: 'downloading', kind: 'weights', fileName: 'part-1.gguf', downloadedBytes: 25, sizeBytes: 100 }
    }
    started = true
    return route.fulfill({ json: { localJob } })
  })
  await page.goto('./')
  await page.getByRole('radio', { name: 'Run a local model' }).click()
  await expect(page.getByRole('list', { name: 'Execution plan' }).getByRole('listitem'))
    .toHaveText(['Assessing Example Q8_0...', 'Assessing Example Q4_K_M...'])
  localJob.progress = {
    stage: 'recommended', name: 'Example', precision: 'Q4_K_M', sizeBytes: 6_000_000_000, vision: true, draft: true
  }
  await expect(page.getByText(/6 GB including the vision file and draft model/)).toBeVisible()
  expect(approved).toBe(false)
  await page.getByRole('button', { name: 'Download model' }).click()
  await expect(page.getByText('25%')).toBeVisible()
  await page.reload()
  await expect(page.getByText(/part-1.gguf/)).toBeVisible()
  localJob.progress = { stage: 'downloading', kind: 'weights', fileName: 'part-2.gguf', downloadedBytes: 1, sizeBytes: 10 }
  await expect(page.getByText(/part-2.gguf/)).toBeVisible()
  await expect(page.getByText('10%')).toBeVisible()
  localJob.progress = { stage: 'downloading', kind: 'vision', fileName: 'vision.gguf', downloadedBytes: 3, sizeBytes: 4 }
  await expect(page.getByRole('progressbar', { name: 'Downloading vision file' })).toBeVisible()
  await expect(page.getByText('75%')).toBeVisible()
  localJob.progress = { stage: 'downloading', kind: 'draft', fileName: 'draft.gguf', downloadedBytes: 1, sizeBytes: 2 }
  await expect(page.getByRole('progressbar', { name: 'Downloading draft model' })).toBeVisible()
  await expect(page.getByText('50%')).toBeVisible()
  expect(activated).toBe('')
  localJob.progress = { stage: 'installed', model: 'example/part-1.gguf' }
  await expect(page.getByRole('alert')).toContainText('couldn’t load')
  await expect(page.getByRole('button', { name: 'Meet Leon' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Choose another' })).toBeVisible()
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('button', { name: 'Meet Leon' })).toBeVisible()
  expect(activated).toBe('example/part-1.gguf')
  await page.getByRole('button', { name: 'Back' }).click()
  await page.getByRole('radio', { name: 'Run a local model' }).click()
  await page.getByRole('radio', { name: activated }).click()
  await expect(page.getByRole('button', { name: 'Meet Leon' })).toBeVisible()
  expect(loadAttempts).toBe(3)
})
