import { test, expect, _electron as electron } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { createFixture, OAUTH_PROVIDERS, TOKEN } from '../fixture.mjs'

const build = JSON.parse(await readFile(new URL('../../.artifacts/diagnostics-build.json', import.meta.url), 'utf8'))
const executablePath = process.platform === 'darwin'
  ? path.join(build.output, build.bundleName + '.app', 'Contents', 'MacOS', build.executableName)
  : path.join(build.output, build.executableName + (process.platform === 'win32' ? '.exe' : ''))
const CONVERSATION = 'A space for your ideas'
const WORKER = `process.once('message', async ({ credential, tools }) => {
  const response = await fetch(new URL('/fixture-device/ready', process.env.LEON_SATELLITE_REMOTE_URL), {
    method: 'POST', body: JSON.stringify({ credential, tools })
  })
  if (response.ok) {
    process.send('leon:desktop-satellite:ready')
  }
})
process.on('disconnect', () => process.exit(0))
`

/**
 * Drives the packaged app with an isolated profile and a fixture at the server's API.
 */
async function withDesktop(info, options, run) {
  const backend = await createFixture({ requireLogin: true, ...options.fixture })
  let application
  let page
  let failure
  try {
    const directory = info.outputPath('desktop')
    const configuration = path.join(directory, 'configuration.json')
    await mkdir(directory, { recursive: true })
    const root = path.join(directory, 'runtime')
    if (options.managed !== undefined) {
      const satellite = path.join(root, 'server', 'dist', 'satellite.js')
      await mkdir(path.dirname(satellite), { recursive: true })
      await writeFile(satellite, WORKER)
    }
    await writeFile(configuration, JSON.stringify({
      paint_when_hidden: true,
      ...(options.managed !== undefined ? { deviceRuntime: { root, node: process.execPath, managed: options.managed } } : {})
    }))
    application = await electron.launch({
      executablePath,
      chromiumSandbox: true,
      args: process.platform === 'linux' ? ['--ozone-platform=x11'] : [],
      env: { ...process.env, LEON_HOME: path.join(directory, 'core-home'),
        LEON_DESKTOP_SERVER: backend.origin, LEON_DESKTOP_BACKGROUND: '1',
        LEON_DESKTOP_DIAGNOSTIC_CONFIG: configuration, LEON_DESKTOP_DIAGNOSTIC_DATA: directory }
    })
    // The first window can be the splash, which closes as the web app loads.
    await expect.poll(async () => {
      for (const candidate of application.windows()) {
        const ready = options.fixture?.requireLogin === false
          ? candidate.getByRole('textbox', { name: 'Message Leon' })
          : candidate.getByLabel('Profile token')
        if (await ready.isVisible().catch(() => false)) {
          page = candidate
          return true
        }
      }
      return false
    }, { message: 'Wait for the sign-in form or conversation in the main window', timeout: 15_000 }).toBe(true)
    await application.context().tracing.start({ screenshots: true, snapshots: true, sources: true })
    await run({ application, page, backend })
  } catch (error) {
    failure = error
    if (page) {
      await page.screenshot({ path: info.outputPath('desktop.png'), timeout: 2_000 }).catch(() => undefined)
    }
    throw error
  } finally {
    if (application) {
      await application.context().tracing.stop(failure ? { path: info.outputPath('desktop-trace.zip') } : {})
        .catch(() => undefined)
      await application.close()
    }
    await backend.close()
  }
}

async function signIn(page) {
  await page.getByLabel('Profile token').fill(TOKEN)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Message Leon' })).toBeVisible()
}

test('displays the current profile’s seasonal artwork after sign-in', async () => {
  await withDesktop(test.info(), {}, async ({ page }) => {
    await signIn(page)

    const artwork = page.locator('.vibes-frame-active img').first()
    await expect(artwork).toHaveAttribute('src', /\/winter\/clear\/morning(?:\.light)?\.webp$/)
    await expect(artwork).toHaveJSProperty('naturalWidth', 2)
  })
})

test('connects native and MCP accounts from their cards in a separate browser', async ({ browser }, info) => {
  await withDesktop(info, { fixture: { connections: true } }, async ({ application, page }) => {
    // The OS owns browser selection. Capture only that boundary and navigate in
    // a separate browser process with its own cookies and BroadcastChannel.
    await application.evaluate(({ shell }) => {
      globalThis.openedOAuthURLs = []
      shell.openExternal = async (url) => {
        globalThis.openedOAuthURLs.push(url)
      }
    })
    await signIn(page)
    await page.getByRole('link', { name: CONVERSATION, exact: true }).first().click()
    await expect(page).toHaveURL(/\/session\/welcome$/)
    const external = await browser.newPage()
    let attempts = 0
    const connect = async (card, name) => {
      await card.getByRole('button', { name: `Connect ${name}` }).click()
      const expected = ++attempts
      await expect.poll(() => application.evaluate(() => globalThis.openedOAuthURLs.length)).toBe(expected)
      const url = await application.evaluate(() => globalThis.openedOAuthURLs.at(-1))
      await external.goto(url)
      expect(application.windows()).toHaveLength(1)
    }
    try {
      for (const [index, name] of Object.values(OAUTH_PROVIDERS).entries()) {
        const card = page.getByRole('region', { name, exact: true })
        await connect(card, name)
        if (index === 0) {
          await card.getByRole('button', { name: 'Cancel sign-in' }).click()
          await expect(card.getByText('Sign-in was cancelled. You can try again.')).toBeVisible()
        } else {
          await external.getByRole('link', { name: 'Deny access' }).click()
          await expect(card.getByText('Sign-in was cancelled. You can try again.')).toBeVisible()
        }
        await connect(card, name)
        await external.getByRole('link', { name: 'Authorize test account' }).click()
        await expect(external.getByText('You can return to Leon and close this tab.')).toBeVisible()
        await expect(card.getByRole('status').getByText('Connected', { exact: true })).toBeVisible()
      }
      await expect(page).toHaveURL(/\/session\/welcome$/)
    } finally {
      await external.close()
    }
  })
})

test('sends and stops a turn with an attachment and reopens the conversation', async () => {
  await withDesktop(test.info(), { fixture: { streamDelay: 10_000 } }, async ({ page, backend }) => {
    await signIn(page)
    const chooseFile = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Add files', exact: true }).click()
    await (await chooseFile).setFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('A note for Leon.') })
    const composer = page.getByRole('textbox', { name: 'Message Leon' })
    await composer.fill('Read my attached note.')
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(page).toHaveURL(/\/session\//)
    const session = page.url()
    await page.getByRole('button', { name: 'Stop this turn' }).click()
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible()
    expect(backend.uploads.some((upload) => upload.complete && upload.bytes === 16)).toBe(true)
    await page.getByRole('link', { name: 'New session' }).click()
    await expect(page).not.toHaveURL(session)
    await page.getByRole('link', { name: 'A fresh conversation', exact: true }).first().click()
    await expect(page).toHaveURL(session)
    await expect(page.getByText('Read my attached note.', { exact: true })).toBeVisible()
    const answer = page.getByRole('region', { name: 'Leon’s final answer' })
    await expect(answer.getByText('Stopped by you.', { exact: true })).toBeVisible()
  })
})

test('uses an already running local server on the first turn without a sign-in or pairing', async () => {
  await withDesktop(test.info(), { managed: false, fixture: { requireLogin: false, devices: true, localDesktop: true } },
    async ({ page, backend }) => {
      const composer = page.getByRole('textbox', { name: 'Message Leon' })
      await composer.fill('Use Computer Use to inspect this desktop.')
      await composer.press('Enter')
      await expect(page.getByText('Hello from the fixture.')).toBeVisible()
      expect(backend.deviceTurns).toEqual(['$core'])
      expect(backend.grants.size).toBe(0)
      await expect(page.getByRole('button', { name: 'Enable computer use' })).toHaveCount(0)
    })
})

test('uses the local desktop and browser without pairing, and respects revocation', async () => {
  const streamTokens = []
  await withDesktop(test.info(), { managed: false, fixture: { devices: true, localDesktop: true, streamTokens } },
    async ({ application, page, backend }) => {
      const menu = (label) => application.evaluate(({ Menu }, item) => {
        const devices = Menu.getApplicationMenu().items.find((entry) => entry.label === 'Devices')
        devices.submenu.items.find((entry) => entry.label === item).click()
      }, label)
      const access = page.getByRole('checkbox', { name: /allow computer use on this computer/i })
      await expect(page.getByLabel('Profile token')).toBeVisible()
      await expect(access).toHaveCount(0)
      await signIn(page)
      const composer = page.getByRole('textbox', { name: 'Message Leon' })
      const submit = async (message, count) => {
        // The feed virtualizes older turns. Only the current reply needs to be mounted.
        const reply = `Reply to turn ${count}.`
        streamTokens[0] = reply
        await composer.fill(message)
        await composer.press('Enter')
        await expect(page.getByText(reply, { exact: true })).toBeVisible()
      }
      const inspect = 'Use Computer Use to inspect this desktop.'
      await submit(inspect, 1)
      await submit('Use Browser Use to inspect the configured browser.', 2)
      expect(backend.deviceTurns).toEqual(['$core', '$core'])
      await menu('Revoke this computer')
      await submit(inspect, 3)
      expect(backend.deviceTurns).toEqual(['$core', '$core', null])
      await expect(page.getByRole('button', { name: 'Enable computer use' })).toHaveCount(0)
      await menu('Use this computer…')
      await submit(inspect, 4)
      expect(backend.deviceTurns).toEqual(['$core', '$core', null, '$core'])
      expect(backend.grants.size).toBe(0)
    })
})

for (const managed of [true, false]) {
  test(`selects the local device automatically after ${managed ? 'managed' : 'remote'} server setup`, async () => {
    await withDesktop(test.info(), { managed, fixture: { devices: true } }, async ({ application, page, backend }) => {
      await application.evaluate(({ dialog }) => {
        globalThis.devicePrompts = []
        dialog.showMessageBox = async (_window, options) => {
          globalThis.devicePrompts.push(options.message)
          return { response: 1, checkboxChecked: false }
        }
      })
      expect(backend.grants.size).toBe(0)
      if (!managed) {
        await expect(page.getByText(backend.origin, { exact: true })).toBeVisible()
        const access = page.getByRole('checkbox', { name: /allow computer use on this computer/i })
        await expect(access).not.toBeChecked()
        await access.check()
      }
      await signIn(page)
      await expect.poll(() => [...backend.grants.values()].some((grant) => grant.online)).toBe(true)
      const composer = page.getByRole('textbox', { name: 'Message Leon' })
      await composer.fill('Use Computer Use to inspect this desktop.')
      await composer.press('Enter')
      await expect(page.getByText('Hello from the fixture.')).toBeVisible()
      expect(await application.evaluate(() => globalThis.devicePrompts)).toEqual([])
      const [grant] = backend.grants.values()
      expect([...backend.grants.values()]).toHaveLength(1)
      expect(grant.tools).toEqual(['computer_use.cua'])
      expect(backend.deviceTurns).toEqual([grant.id])
      await composer.fill('Continue inspecting the same desktop.')
      await composer.press('Enter')
      await expect.poll(() => backend.deviceTurns).toEqual([grant.id, grant.id])
      expect(await application.evaluate(() => globalThis.devicePrompts.length)).toBe(0)
    })
  })
}

test('asks for remote computer-use permission from chat only after the owner clicks', async () => {
  await withDesktop(test.info(), { managed: false, fixture: { devices: true } }, async ({ application, page, backend }) => {
    await application.evaluate(({ dialog }) => {
      globalThis.devicePrompts = []
      dialog.showMessageBox = async (_window, options) => {
        globalThis.devicePrompts.push(options.message)
        return { response: globalThis.devicePrompts.length === 1 ? 1 : 0, checkboxChecked: false }
      }
    })
    await signIn(page)
    const composer = page.getByRole('textbox', { name: 'Message Leon' })
    await composer.fill('Use Computer Use to inspect this desktop.')
    await composer.press('Enter')
    const enable = page.getByRole('button', { name: 'Enable computer use' })
    await expect(enable).toBeVisible()
    expect(await application.evaluate(() => globalThis.devicePrompts)).toEqual([])
    expect(backend.grants.size).toBe(0)
    await enable.click()
    await expect(enable).toBeEnabled()
    expect(backend.grants.size).toBe(0)
    expect(await application.evaluate(() => globalThis.devicePrompts.length)).toBe(1)

    await enable.click()
    await expect(page.getByText('I can use this computer now. Send your request again.')).toBeVisible()
    const [grant] = backend.grants.values()
    expect(backend.deviceTurns).toEqual([null])
    expect(grant.online).toBe(true)
    await composer.fill('Continue inspecting the same desktop.')
    await composer.press('Enter')
    await expect.poll(() => backend.deviceTurns).toEqual([null, grant.id])
  })
})

test('allows browser access inline and continues the request on the same device', async () => {
  await withDesktop(test.info(), { managed: true, fixture: { devices: true } }, async ({ application, page, backend }) => {
    await application.evaluate(({ dialog }) => {
      globalThis.devicePrompts = []
      dialog.showMessageBox = async (_window, options) => {
        globalThis.devicePrompts.push(options.message)
        return { response: 1, checkboxChecked: false }
      }
    })
    await signIn(page)
    await expect.poll(() => [...backend.grants.values()].some((grant) => grant.online)).toBe(true)
    await page.getByRole('link', { name: CONVERSATION, exact: true }).first().click()
    await expect(page).toHaveURL(/\/session\/welcome$/)

    const composer = page.getByRole('textbox', { name: 'Message Leon' })
    const request = 'Use Browser Use to inspect the configured browser.'
    await composer.fill(request)
    await composer.press('Enter')
    const card = page.getByRole('region', { name: 'Browser access' })
    await expect(card.getByText(/configured browser on Studio Mac/)).toBeVisible()
    const [grant] = backend.grants.values()
    expect(grant.tools).toEqual(['computer_use.cua'])
    await expect(page.getByText('Hello from the fixture.')).toBeVisible()
    expect(backend.deviceTurns).toEqual([grant.id])

    await card.getByRole('button', { name: 'Allow browser access' }).click()
    await expect(card.getByRole('status')).toHaveText(/I’m continuing your request/)
    expect(grant.advertised).toEqual(['computer_use.cua', 'browser_use.browser-use'])
    expect(await application.evaluate(() => globalThis.devicePrompts)).toEqual([])
    await expect(page.getByText('Browser access is enabled. Please continue my request using Browser Use.', { exact: true })).toBeVisible()
    await expect.poll(() => backend.deviceTurns).toEqual([grant.id, grant.id])
    await expect(page.getByText('Hello from the fixture.')).toHaveCount(2)
    await expect(card).toHaveCount(1)
    await expect(page).toHaveURL(/\/session\/welcome$/)
    expect(backend.grants.size).toBe(1)
  })
})
