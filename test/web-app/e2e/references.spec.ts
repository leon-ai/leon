import { WorkspaceResourceKind } from '../../../bridges/runtime/contracts/workspace'
import { expect, test, setFixtureTheme } from './fixtures'

for (const theme of ['dark', 'light'] as const) {
  test(`references local files and folders without submitting the draft (${theme})`, async ({ page, ui }, testInfo) => {
    const workspace = crypto.randomUUID()
    const root = theme === 'dark' ? '/projects/Leon/' : '/home/owner/'
    const nested = root + 'My notes/'
    ui.workspaces.push({ id: workspace, name: 'Leon', color: 'default', brief: '', createdAt: 1, updatedAt: 1,
      resources: [{ kind: WorkspaceResourceKind.Folder, location: root, label: 'Leon' }] })
    await page.route('**/api/v1/file-system/list', async (route) => {
      const { value, directory } = route.request().postDataJSON()
      const current = directory === '~/' ? '/home/owner/' : directory
      const entries = current === root
        ? [{ name: 'My notes', absolutePath: nested, type: 'folder' }]
        : []
      entries.push(...['index.ts', 'notes.md', 'long-file-name-'.repeat(6) + '.json'].map((name) =>
        ({ name, type: 'file', absolutePath: current + name })))
      await route.fulfill({ json: { success: true, directory: current, parent: current === root ? '/' : root,
        entries: entries.filter((entry) => entry.name.startsWith(value)) } })
    })
    if (theme === 'light') {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ reducedMotion: 'reduce' })
    }
    await page.goto(theme === 'dark' ? './?workspace=' + workspace : './')
    await setFixtureTheme(page, theme)
    const field = page.getByRole('textbox', { name: 'Message Leon' })
    const explorer = page.getByRole('dialog', { name: 'Reference files and folders' })
    await field.fill('me@example.com')
    await expect(explorer).toBeHidden()
    await field.fill('Read  please')
    await field.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(5, 5))
    await field.press('@')
    await expect(explorer.getByText(root, { exact: true })).toBeVisible()
    await expect(explorer.getByRole('button', { name: 'index.ts' }).locator('img')).toBeVisible()
    await explorer.screenshot({ path: testInfo.outputPath('references.png') })
    await field.press('ArrowDown')
    await expect(explorer.getByRole('button', { name: 'My notes' })).toBeFocused()
    const accept = theme === 'dark' ? 'Enter' : 'Tab'
    await page.keyboard.press(accept)
    await expect(explorer.getByText(nested, { exact: true })).toBeVisible()
    await expect(field).toBeFocused()
    await field.pressSequentially('ind')
    await expect(explorer.getByRole('button', { name: 'index.ts' })).toBeVisible()
    await field.press(accept)
    await expect(field).toHaveValue('Read ' + nested + 'index.ts please')
    await field.pressSequentially(' and @')
    await explorer.getByRole('button', { name: 'Reference this folder' }).click()
    await expect(field).toHaveValue('Read ' + nested + 'index.ts and ' + root + ' please')
    await field.pressSequentially(' @')
    await expect(explorer).toBeVisible()
    await field.press('Escape')
    await expect(explorer).toBeHidden()
    await expect(field).toBeFocused()
  })
}

test('distinguishes matching filenames by folder and inserts the chosen nested path', async ({ page, ui }, testInfo) => {
  const id = crypto.randomUUID()
  const directory = '/projects/Leon/'
  const filename = 'AGENTS.md'
  ui.workspaces.push({ id, name: 'Leon', color: 'default', brief: '', createdAt: 1, updatedAt: 1,
    resources: [{ kind: WorkspaceResourceKind.Folder, location: directory, label: 'Leon' }] })
  await page.route('**/api/v1/file-system/list', async (route) => {
    const body = route.request().postDataJSON()
    expect(body.workspace_id).toBe(id)
    const entries = body.value === 'AGENTS' ? ['./', 'apps/web/'].map((relativeDirectory) => ({
      name: filename, type: 'file', relativeDirectory,
      absolutePath: directory + (relativeDirectory === './' ? '' : relativeDirectory) + filename
    })) : []
    await route.fulfill({ json: { success: true, directory, parent: '/projects/', entries } })
  })
  await page.goto('./?workspace=' + id)
  const field = page.getByRole('textbox', { name: 'Message Leon' })
  await field.pressSequentially('Read @AGENTS')
  const explorer = page.getByRole('dialog', { name: 'Reference files and folders' })
  await expect(explorer.getByRole('button', { name: /AGENTS.md/ })).toHaveCount(2)
  await explorer.screenshot({ path: testInfo.outputPath('nested.png') })
  await field.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(explorer.getByRole('button', { name: /apps\/web/ })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('Read /projects/Leon/apps/web/AGENTS.md ')
})

test('updates home suggestions as nested matches arrive without an attached workspace', async ({ page, ui }) => {
  void ui
  let searching = true
  const directory = '/home/owner/'
  const relativeDirectory = 'Projects/example/apps/web/'
  const absolutePath = directory + relativeDirectory + 'AGENTS.md'
  await page.route('**/api/v1/file-system/list', async (route) => {
    const body = route.request().postDataJSON()
    expect(body.directory).toBe('~/')
    expect(body.workspace_id).toBeUndefined()
    const pending = body.value === 'AGENT' && searching
    if (pending) {
      searching = false
    }
    await route.fulfill({ json: { success: true, directory, parent: '/home/', searching: pending,
      entries: pending || body.value !== 'AGENT' ? [] : [{ name: 'AGENTS.md', type: 'file', absolutePath, relativeDirectory }] } })
  })
  await page.goto('./')
  const field = page.getByRole('textbox', { name: 'Message Leon' })
  await field.pressSequentially('hey @AGENT')
  const explorer = page.getByRole('dialog', { name: 'Reference files and folders' })
  await explorer.getByRole('button', { name: /AGENTS.md/ }).click()
  await expect(field).toHaveValue('hey ' + absolutePath + ' ')
  await expect(explorer).toBeHidden()
})

test('keeps native focus traversal for Shift+Tab and a closed explorer', async ({ page, ui }) => {
  void ui
  await page.route('**/api/v1/file-system/list', (route) => route.fulfill({ json: {
    success: true, directory: '/home/', parent: '/', entries: [{ name: 'draft.md', type: 'file', absolutePath: '/home/draft.md' }]
  } }))
  await page.goto('./')
  const field = page.getByRole('textbox', { name: 'Message Leon' })
  const explorer = page.getByRole('dialog', { name: 'Reference files and folders' })
  await field.press('@')
  await expect(explorer.getByRole('button', { name: 'draft.md' })).toBeVisible()
  await field.press('Shift+Tab')
  await expect(field).toHaveValue('@')
  await expect(field).not.toBeFocused()
  await expect(explorer).toBeHidden()
  await field.press('Tab')
  await expect(field).not.toBeFocused()
  await expect(field).toHaveValue('@')
})
