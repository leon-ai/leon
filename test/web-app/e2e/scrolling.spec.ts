import { test, expect, finishFiniteAnimations, LATEST_ANSWER, SESSION_ID, SESSION_URL } from './fixtures'

test('reveals the owner message when the new turn’s smooth scroll is interrupted', async ({ page, ui }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  ui.history.set(SESSION_ID, ui.history.get(SESSION_ID)!.slice(-2))
  await page.route(`**/api/v1/sessions/${SESSION_ID}/messages`, (route) => {
    const input = route.request().postDataJSON() as { id: string }

    return route.fulfill({ json: { command: { id: input.id, status: 'accepted' } } })
  })
  await page.goto(SESSION_URL)
  await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeInViewport()

  const feedViewport = page.locator('.app-main')
  await feedViewport.evaluate((element) => {
    // Cancel the smooth scroll before it can move or emit scroll events.
    element.scrollTo = new Proxy(element.scrollTo, {
      apply(scrollTo, target, args): void {
        Reflect.apply(scrollTo, target, args)
        if (args[0]?.behavior === 'smooth') {
          Reflect.apply(scrollTo, target, [{ top: element.scrollTop, behavior: 'instant' }])
        }
      }
    })
  })

  const text = 'Keep the next question in view.'
  const composer = page.getByRole('textbox', { name: 'Message Leon' })
  await composer.fill(text)
  await composer.press('Enter')
  await expect(page.getByRole('button', { name: 'Stop this turn' })).toBeVisible()

  const owner = page.getByText(text, { exact: true })
  await expect(owner).toBeInViewport()
  await expect(owner).toHaveCSS('opacity', '1')
})

test('keeps session title motion idle during scrolling and resumes on pointer intent', async ({ page, ui }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  for (let index = 3; index < 120; index++) {
    const session = {
      ...ui.sessions[0]!, id: `scroll-session-${index}`,
      title: `A longer saved conversation about design and rendering ${index}`
    }
    ui.sessions.push(session)
    ui.history.set(session.id, [])
  }
  await page.goto(SESSION_URL)
  const sidebar = page.locator('.sidebar-scroll-area')
  await sidebar.hover({ position: { x: 100, y: 300 } })
  for (let index = 0; index < 6; index++) {
    const previous = await sidebar.evaluate((element) => element.scrollTop)
    await page.mouse.wheel(0, 120)
    await expect.poll(() => sidebar.evaluate((element) => element.scrollTop)).toBeGreaterThan(previous)
    await expect(sidebar.locator('.session-list-item-title-scrolling')).toHaveCount(0)
  }
  await expect(page.getByRole('button', { name: 'Inbox Soon' })).not.toBeInViewport()
  await expect(page.getByRole('button', { name: 'Files Soon' })).not.toBeInViewport()
  await expect(page.getByRole('link', { name: 'New session', exact: true })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Search sessions', exact: true })).toBeInViewport()

  const link = sidebar.getByRole('link').nth(8)
  // Repeated hover allows native scroll settling without inspecting virtualizer state.
  await expect(async () => {
    await link.hover()
    await expect(link.locator('.session-list-item-title')).toHaveClass(/session-list-item-title-scrolling/, { timeout: 1_000 })
  }).toPass()
  await page.mouse.wheel(0, 30)
  await expect(sidebar.locator('.session-list-item-title-scrolling')).toHaveCount(0)
})

test('keeps turn navigation separate from the conversation until a turn is selected', async ({ page, ui }) => {
  const history = ui.history.get(SESSION_ID)!
  const latestQuestion = history.at(-2)!.message
  const earlierQuestion = history.at(-32)!.message
  const nextQuestion = history.at(-30)!.message

  history.at(-31)!.message = 'A long answer. '.repeat(1_000)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(SESSION_URL)
  const turns = page.getByRole('navigation', { name: 'Conversation turns' })
  const messages = page.getByRole('region', { name: 'Session messages' })
  const latest = turns.getByRole('button', { name: latestQuestion })
  const earlier = turns.getByRole('button', { name: earlierQuestion })

  await expect(latest).toHaveAttribute('aria-current', 'location')
  await expect(latest).toBeInViewport()
  await turns.hover()
  await page.mouse.wheel(0, -500)
  await expect(earlier).toBeInViewport()
  await expect(messages.getByText(latestQuestion, { exact: true })).toBeInViewport()
  await earlier.hover()
  await expect(page.getByRole('tooltip')).toHaveText(earlierQuestion)
  await earlier.click()
  await expect(messages.getByText(earlierQuestion, { exact: true })).toBeInViewport()
  await expect(earlier).toHaveAttribute('aria-current', 'location')
  await page.mouse.move(600, 400)
  await page.mouse.wheel(0, 1_200)
  await expect(messages.getByText(earlierQuestion, { exact: true })).not.toBeInViewport()
  await expect(earlier).toHaveAttribute('aria-current', 'location')

  await earlier.press('ArrowDown')
  const next = turns.getByRole('button', { name: nextQuestion })
  await expect(next).toBeFocused()

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await next.press('End')
  await expect(latest).toBeFocused()
  await latest.press('Enter')
  await expect(messages.getByText(latestQuestion, { exact: true })).toBeInViewport()
  await expect(latest).toHaveAttribute('aria-current', 'location')
})

test('omits turn navigation for a single exchange', async ({ page, ui }) => {
  ui.history.set(SESSION_ID, ui.history.get(SESSION_ID)!.slice(-2))
  await page.goto(SESSION_URL)
  await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeInViewport()
  await expect(page.getByRole('navigation', { name: 'Conversation turns' })).toHaveCount(0)
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`only the new turn marker makes an entrance when motion is enabled (${reducedMotion})`, async ({ page, ui }) => {
    await page.emulateMedia({ reducedMotion })
    ui.history.set(SESSION_ID, ui.history.get(SESSION_ID)!.slice(-2))
    await page.goto(SESSION_URL)
    await expect(page.getByText(LATEST_ANSWER, { exact: true })).toBeInViewport()

    const text = 'What should we explore next?'
    const turns = page.getByRole('navigation', { name: 'Conversation turns' })
    const marker = turns.getByRole('button', { name: text })
    const composer = page.getByRole('textbox', { name: 'Message Leon' })
    const previous = turns.getByRole('button', { name: ui.history.get(SESSION_ID)![0]!.message })
    const animatedMarkers = await page.evaluateHandle(() => {
      const arrivals: string[] = []
      document.addEventListener('animationstart', (event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null
        if (button?.closest('[role="navigation"]')) {
          arrivals.push(button.getAttribute('aria-label') ?? '')
        }
      })

      return arrivals
    })

    await composer.fill(text)
    await composer.press('Enter')
    await expect(marker).toHaveAttribute('aria-current', 'location')
    await finishFiniteAnimations(turns)

    const arrivals = await animatedMarkers.jsonValue()
    expect([...new Set(arrivals)]).toEqual(reducedMotion === 'reduce' ? [] : [text])

    await previous.click()
    await expect(previous).toHaveAttribute('aria-current', 'location')
    await marker.click()
    await expect(marker).toHaveAttribute('aria-current', 'location')
    await finishFiniteAnimations(turns)
    expect(await animatedMarkers.jsonValue()).toEqual(arrivals)
  })
}
