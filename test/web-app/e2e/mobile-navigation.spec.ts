import { devices } from '@playwright/test'

import { expect, LATEST_ANSWER, SESSION_URL, test } from './fixtures'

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
