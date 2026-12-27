import { app, BrowserWindow, dialog, Menu, MenuItem, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron'
import { once } from 'node:events'
import path from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { bootstrapAPI } from './bootstrap-api.js'
import { completionNotifications } from './notifications.js'
import { requestBackend, readBackendJSON } from './backend.js'
import { CONFIGURATION_WINDOW, DEFAULT_WEB_THEME, DESKTOP_NOTIFICATION_EVENT, type WebTheme } from '../../../bridges/runtime/contracts/desktop-client'
import { DESKTOP_SCHEME, SETUP_SCHEME } from '../../../bridges/runtime/contracts/desktop-sign-in.js'
import { BROWSER_USE_DEVICE_TOOL, COMPUTER_USE_DEVICE_TOOL } from '../../../bridges/runtime/contracts/device-execution'
import { createDesktopUpdater, desktopUpdatesAPI } from './updates.js'
import { createGateway } from './gateway.js'
import { configureNavigation, configurePermissions } from './navigation.js'
import { createDesktopState } from './state.js'
import { loadClientURL } from './startup.js'
import { HIDE_WINDOW_MENU_ID, installPasteMenu, pasteAttachments } from './paste.js'
import { createDesktopDevice } from './device.js'
import { serveComputerUsePointer } from './computer-use-pointer.js'
import { APPIMAGE_ICON_SIZE, appImageDesktopId, registerAppImageLauncher } from './linux-launcher.mjs'
import { SetupPhase } from './progress.js'
import type { NativeImage, Session } from 'electron'
import type { Gateway } from './gateway.js'
import type { DesktopUpdater } from './updates.js'
import type { DesktopDeviceRuntime, DiagnosticConfiguration } from './types.js'

type BootstrapController = Awaited<ReturnType<typeof import('./bootstrap.js').createBootstrap>>
type DesktopState = Awaited<ReturnType<typeof createDesktopState>>

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const imagePath = process.env['APPIMAGE']
const appImage = process.platform === 'linux' && manifest.release && imagePath && path.isAbsolute(imagePath) ? imagePath : undefined
const portableDesktopId = appImageDesktopId(manifest.appId)
app.setName(manifest.productName)
if (process.platform === 'win32') {
  app.setAppUserModelId(manifest.appId)
} else if (appImage) {
  app.setDesktopName(`${portableDesktopId}.desktop`)
}
const diagnostics = manifest.diagnostics === true
const background = diagnostics && process.env['LEON_DESKTOP_BACKGROUND'] !== '0'
const nativeThrottling = process.env['LEON_DESKTOP_NATIVE_THROTTLING'] === '1'
const frontend = fileURLToPath(new URL('../web/', import.meta.url))
const windowIcon = fileURLToPath(new URL('../icons/icon.png', import.meta.url))
// Match the shared themes while the renderer prepares its first painted frame.
const WINDOW_BACKGROUNDS = { dark: '#000', light: '#FFF' }
// The 512 px shell icon includes a 12 px shadow outside the rounded tile.
const SHELL_SHADOW_INSET = 12
// The 384 px brain fills about 87% of this centered crop.
const TRAY_ARTWORK_SIZE = 440
const LINUX_TRAY_ICON_SIZE = 22
const MAC_TRAY_ICON_SIZE = 18
const RETINA_SCALE = 2
const WINDOWS_TRAY_ICON_SIZE = 16
const TITLE_BAR_HEIGHT = 36
const STARTUP_WINDOW_SIZE = 344
const MAIN_WINDOW_NAME = 'leon-main'
// Display-name changes must not move existing sessions and preferences. Native
// diagnostics also get an isolated Chromium cache, not just ephemeral app state.
const dataDirectory = diagnostics ? process.env['LEON_DESKTOP_DIAGNOSTIC_DATA']!
  : path.join(app.getPath('appData'), manifest.dataDirectoryName)
mkdirSync(dataDirectory, { recursive: true })
app.setPath('userData', dataDirectory)
let gateway: Gateway | undefined
let window: BrowserWindow | undefined
let tray: Tray | undefined
let startupWindow: BrowserWindow | undefined
let state: DesktopState | undefined
let device: ReturnType<typeof createDesktopDevice> | undefined
let quitting = false
let quitRequested = false
let systemShutdownRequested = false
let bootstrapController: BootstrapController | undefined
let configuration: DiagnosticConfiguration = {}
let desktopUpdater: DesktopUpdater
const notifications = new Set<Notification>()
const MAXIMUM_NOTIFICATIONS = 32

async function failStartup(error: unknown): Promise<void> {
  if (diagnostics && process.env['LEON_DESKTOP_REPORT_PATH']) {
    await writeFile(process.env['LEON_DESKTOP_REPORT_PATH'],
      JSON.stringify({ passed: false, phase: 'complete', error: String(error) }))
  }
  console.error(error)
  app.exit(1)
}

if (diagnostics) {
  // Electron otherwise opens a native exception dialog, blocking hidden checks
  // and interrupting the owner's other applications.
  process.on('uncaughtException', (error) => void failStartup(error))
  process.on('unhandledRejection', (error) => void failStartup(error))
}

const setupLauncher = diagnostics && process.platform === 'linux'
  ? process.env['LEON_DESKTOP_SETUP_LAUNCHER']
  : undefined
if (setupLauncher) {
  app.setDesktopName(setupLauncher)
}

// A preview link may activate its running instance, never start a new setup.
const ownsInstance = (diagnostics && !setupLauncher) || app.requestSingleInstanceLock()
const activationOnly = setupLauncher && !process.env['LEON_DESKTOP_DIAGNOSTIC_CONFIG']
const startClient = ownsInstance && !activationOnly

if (!startClient) {
  app.quit()
}
function restoreWindow(): boolean {
  const target = startupWindow ?? window
  if (!target || target.isDestroyed()) {
    return false
  }
  if (!background) {
    if (target.isMinimized()) {
      target.restore()
    }
    target.show()
    target.focus()
  }
  return true
}

app.on('second-instance', restoreWindow)
app.on('activate', restoreWindow)
app.on('before-quit', () => {
  quitRequested = true
})

// Keep real page visibility while allowing the shared hidden DOM workload to run.
// Electron's backgroundThrottling=false would report a hidden page as visible.
if (background && !nativeThrottling) {
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

// A hidden benchmark must never activate the app or borrow another app's identity.
if (background && process.platform === 'darwin') {
  app.dock?.hide()
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || quitRequested) {
    app.quit()
  }
})
// Tear down transports only after every window has accepted closing. An owner
// who cancels beforeunload must keep a working connection to the server during its update.
app.on('will-quit', (event) => {
  if (!quitting) {
    event.preventDefault()
    quitting = true
    tray?.destroy()
    tray = undefined
    desktopUpdater?.close()
    for (const notification of notifications) {
      notification.close()
    }
    notifications.clear()
    void Promise.all([device?.close(), state?.close(), bootstrapController?.close()]).finally(() => {
      gateway?.close()
      // Electron resets its quit guard after this callback returns. Resuming
      // inside a resolved promise can otherwise leave a windowless app alive.
      setImmediate(() => app.quit())
    })
  }
})

function clientTheme(): WebTheme {
  const scheme = state?.colorScheme ?? DEFAULT_WEB_THEME

  return scheme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : scheme
}

function updateWindowAppearance(): void {
  const theme = clientTheme()
  for (const target of [startupWindow, window]) {
    if (!target || target.isDestroyed()) {
      continue
    }
    target.setBackgroundColor(WINDOW_BACKGROUNDS[theme])
    if (process.platform !== 'darwin') {
      target.setTitleBarOverlay({ color: WINDOW_BACKGROUNDS[theme],
        symbolColor: WINDOW_BACKGROUNDS[theme === 'dark' ? 'light' : 'dark'] })
    }
  }
}

function createWindow(clientSession: Session, startup = false): BrowserWindow {
  const theme = clientTheme()
  const target = new BrowserWindow({
    // The setup window never writes to Electron's saved main window bounds or display mode.
    ...(startup ? {
      width: STARTUP_WINDOW_SIZE,
      height: STARTUP_WINDOW_SIZE,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true
    } : bootstrapController?.configuring ? {
      ...CONFIGURATION_WINDOW,
      center: true,
      autoHideMenuBar: true
    } : {
      name: MAIN_WINDOW_NAME,
      windowStatePersistence: { bounds: true, displayMode: !background },
      width: configuration.viewport?.width ?? 1_230,
      height: configuration.viewport?.height ?? 820,
      minWidth: 760,
      minHeight: 560
    }),
    title: manifest.productName,
    useContentSize: true,
    show: false,
    focusable: !background,
    // A diagnostic paint control can exercise decoding without showing a window.
    paintWhenInitiallyHidden: !background || configuration.paint_when_hidden === true,
    backgroundColor: WINDOW_BACKGROUNDS[theme],
    // Draw the exact shared palette beneath the OS-owned window controls.
    titleBarStyle: 'hidden',
    titleBarOverlay: { height: TITLE_BAR_HEIGHT, color: WINDOW_BACKGROUNDS[theme],
      symbolColor: WINDOW_BACKGROUNDS[theme === 'dark' ? 'light' : 'dark'] },
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 14, y: 11 } } : {}),
    ...(process.platform !== 'darwin' ? { icon: windowIcon } : {}),
    webPreferences: {
      session: clientSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: true
    }
  })
  target.webContents.on('page-title-updated', (event) => event.preventDefault())
  target.on('close', (event) => {
    if (startup && !tray && process.platform !== 'darwin' && !quitRequested) {
      // The hidden main window would otherwise keep the process alive.
      event.preventDefault()
      setImmediate(() => app.quit())
      return
    }
    if ((tray || process.platform === 'darwin') && !quitRequested && !quitting) {
      // Keep drafts and the live completion stream available when Leon is restored.
      event.preventDefault()
      target.hide()
    }
  })
  target.webContents.on('will-prevent-unload', (event) => {
    if (quitting || systemShutdownRequested) {
      event.preventDefault()
      return
    }
    const choice = dialog.showMessageBoxSync(target, {
      type: 'question', buttons: ['Keep open', 'Close window'], defaultId: 0, cancelId: 0,
      message: 'Close this window while I’m updating?',
      detail: 'I’ll keep updating my server in the background. You can reopen this window to check progress.'
    })
    if (choice === 1) {
      // Electron uses preventDefault here to allow the renderer's blocked unload.
      event.preventDefault()
    } else {
      quitRequested = false
    }
  })

  return target
}

async function installDiagnosticScript(target: BrowserWindow): Promise<void> {
  const filename = process.env['LEON_DESKTOP_SMOKE_SCRIPT']
  if (diagnostics && filename) {
    const script = await readFile(filename, 'utf8')
    target.webContents.on('did-finish-load', () => {
      void target.webContents.executeJavaScript(
        `window.leonDiagnosticConfig = ${JSON.stringify(configuration)};\n${script}`
      ).catch((error) => {
        console.error(error)
        app.exit(1)
      })
    })
  }

}

async function showClient(server: string): Promise<void> {
  if (window && !window.isDestroyed()) {
    restoreWindow()
    return
  }
  await device?.close()
  await state?.close()
  gateway?.close()
  const clientSession = session.fromPartition('leon-client')
  const backendSession = session.fromPartition('leon-backend')
  state = await createDesktopState({ directory: app.getPath('userData'),
    backend: new URL(server), session: backendSession,
    safeStorage: process.platform === 'darwin' && !manifest.release ? undefined : safeStorage,
    ephemeral: diagnostics || process.env['LEON_DESKTOP_EPHEMERAL'] === '1',
    onColorSchemeChange: updateWindowAppearance })
  const testRuntime = diagnostics ? configuration.deviceRuntime : undefined
  if (bootstrapController && (!diagnostics || testRuntime)) {
    const owner = bootstrapController
    device = createDesktopDevice({
      backend: server, session: backendSession, state,
      runtime: testRuntime ? async (): Promise<DesktopDeviceRuntime> => ({
        node: testRuntime.node, root: testRuntime.root, environment: {}
      }) : owner.deviceRuntime,
      ownerCredential: owner.deviceOwnerCredential,
      managed: () => testRuntime?.managed ?? owner.store.state.external === false,
      authorize: async () => {
        if (!window || window.isDestroyed()) {
          throw new Error('The desktop window is no longer available.')
        }
        const result = await dialog.showMessageBox(window, {
          type: 'question',
          message: 'Use this computer with my server?',
          detail: `My server at ${new URL(server).origin} can request desktop observations and input while Leon Desktop is open.`,
          buttons: ['Allow computer use', 'Not now'],
          defaultId: 1,
          cancelId: 1
        })

        return result.response === 0
      }
    })
  }
  let loadingStartup = false
  gateway = await createGateway({
    startupFrontend: () => loadingStartup ? frontend : undefined,
    frontend: bootstrapController ? async (): Promise<string> => await bootstrapController?.frontend() ?? frontend : frontend, backendSession, state,
    backendOrigin: server,
    onSignInReturn: restoreWindow,
    signInScheme: () => {
      if (process.platform !== 'linux' || (diagnostics && !setupLauncher)) {
        return undefined
      }

      const scheme = setupLauncher ? SETUP_SCHEME : DESKTOP_SCHEME
      return app.isDefaultProtocolClient(scheme) ? scheme : undefined
    },
    onPersonalization: () => {
      if (background || !window || window.isDestroyed() || window.isFullScreen() || window.isMaximized()) {
        return
      }
      // Animate within the current display. Other platforms own their maximize transition.
      if (process.platform === 'darwin') {
        const display = screen.getDisplayMatching(window.getBounds())
        window.setBounds(display.workArea, !systemPreferences.getAnimationSettings().prefersReducedMotion)
      } else {
        window.maximize()
      }
    },
    openOAuthURL: (url) => shell.openExternal(url),
    ...(process.platform === 'darwin' && { openPrivacySettings: (url: string): Promise<void> => shell.openExternal(url) }),
    ...(device ? { computerUse: device } : {}),
    ...(bootstrapController ? {
      bootstrap: bootstrapAPI(bootstrapController, { openLogs }),
      bootstrapPhase: (): string => bootstrapController!.store.state.phase
    } : {}),
    notifications: completionNotifications({ diagnostic: diagnostics,
      profile: async () => {
        const operation = requestBackend({ session: backendSession, url: new URL('/api/v1/profile-auth', server) })
        const auth = await readBackendJSON(await operation.response)
        return auth['authenticated'] && typeof auth['profile_name'] === 'string' ? auth['profile_name'] : null
      },
      show: (value) => {
        if (diagnostics) {
          return true
        }
        if (!Notification.isSupported()) {
          return false
        }
        const notification = new Notification({ title: manifest.productName,
          body: 'I’ve finished my response.', silent: true })
        if (notifications.size >= MAXIMUM_NOTIFICATIONS) {
          const oldest = notifications.values().next().value!
          oldest.close()
          notifications.delete(oldest)
        }
        notifications.add(notification)
        notification.once('close', () => notifications.delete(notification))
        notification.once('failed', () => notifications.delete(notification))
        notification.once('click', () => {
          if (restoreWindow()) {
            void window!.webContents.executeJavaScript(`window.dispatchEvent(new CustomEvent(${JSON.stringify(DESKTOP_NOTIFICATION_EVENT)}, {detail:${JSON.stringify(value)}}))`).catch(console.error)
          }
        })
        notification.show()
        return true
      }
    }),
    preparedUpdate: async (id) => ({
      id, server: await bootstrapController?.updateState() ?? null, updater: desktopUpdater
    }),
    desktopUpdates: desktopUpdatesAPI(desktopUpdater, async () => await bootstrapController?.updateState() ?? null,
      diagnostics ? undefined : (): void => {
        app.relaunch()
        app.quit()
      }),
    reportPath: diagnostics ? process.env['LEON_DESKTOP_REPORT_PATH'] : undefined,
    onDiagnosticWindow: diagnostics ? (action): object => {
      if (action === 'close') {
        window?.close()
      } else if (action === 'activate') {
        app.emit('activate')
      } else if (action === 'quit') {
        setImmediate(() => app.quit())
      } else if (action === 'resize' && configuration.window_bounds) {
        window?.setBounds(configuration.window_bounds)
      } else if (action === 'hide' || action === 'hide-popup') {
        const target = action === 'hide-popup' ? BrowserWindow.getAllWindows().find((current) => current !== window) : window
        Menu.getApplicationMenu()?.getMenuItemById(HIDE_WINDOW_MENU_ID)?.click({}, target, target?.webContents)
      }
      const alive = Boolean(window && !window.isDestroyed())
      return { alive, visible: alive && window!.isVisible(), focused: alive && window!.isFocused(), platform: process.platform,
        minimized: alive && window!.isMinimized(),
        background: alive ? window!.getBackgroundColor() : null,
        bounds: alive ? window!.getBounds() : null,
        systemDark: nativeTheme.shouldUseDarkColors }
    } : undefined,
    onDiagnosticPaste: diagnostics ? (): Promise<void> => pasteAttachments(window, gateway, { diagnostic: true,
      paths: configuration.clipboard_files ?? [] }) : undefined })
  window = createWindow(clientSession)
  if (!diagnostics) {
    void serveComputerUsePointer(window).catch(console.error)
  }
  const painted = background ? undefined : once(window, 'ready-to-show')
  if (device && bootstrapController) {
    const localDevice = device
    const { store } = bootstrapController
    let coreReady = false
    const refresh = (): void => {
      const ready = store.state.phase === SetupPhase.Complete
      if (ready && !coreReady) {
        void localDevice.connect().catch(console.error)
      }
      coreReady = ready
    }
    store.events.on('change', refresh)
    window.once('closed', () => store.events.off('change', refresh))
    refresh()
  }
  installPasteMenu(window, (): Promise<void> => pasteAttachments(window, gateway))
  configureNavigation(window, { origin: gateway.origin, clientSession, background })
  configurePermissions(clientSession, window, gateway.origin)

  installCoreMenu()
  await installDiagnosticScript(window)

  try {
    let startupShown = false
    const store = bootstrapController?.store
    const ready = (): boolean => store?.state.phase === SetupPhase.Complete
    if (store && ((!store.state.firstRun && !ready()) || bootstrapController?.desktopInstall)) {
      loadingStartup = true
      startupWindow = createWindow(clientSession, true)
      configureNavigation(startupWindow, { origin: gateway.origin, clientSession, background })
      if (configuration.bootstrap) {
        await installDiagnosticScript(startupWindow)
      }
      if (!background) {
        const splash = startupWindow
        splash.once('ready-to-show', () => {
          if (!quitRequested && !splash.isDestroyed()) {
            startupShown = true
            splash.show()
          }
        })
      }
      await loadClientURL(startupWindow, gateway.entry)
      // Cancellation and retries stay in the same window until setup succeeds.
      while (!ready()) {
        await once(store.events, 'change')
      }
      const target = bootstrapController?.desktopInstall
      if (target) {
        store.step('desktop-update', 'Installing my desktop update')
        try {
          await desktopUpdater.install(target)
          return
        } catch (error) {
          store.step('desktop-update', 'I couldn’t install my desktop update', { phase: SetupPhase.Failed })
          console.error(error)
        }
      }
      loadingStartup = false
    }

    await loadClientURL(window, gateway.entry)
    await painted
    if (!background && !quitRequested && !window.isDestroyed()) {
      // Preserve a minimize, hide or focus change made while setup was running.
      if (startupWindow?.isMinimized()) {
        window.minimize()
      } else if (!startupShown || startupWindow?.isFocused()) {
        window.show()
      } else if (startupWindow?.isVisible()) {
        window.showInactive()
      }
    }
    startupWindow?.destroy()
    startupWindow = undefined
  } catch (error) {
    if (!quitRequested && !quitting) {
      throw error
    }
  }
}

async function openLogs(file: string | undefined): Promise<void> {
  if (file) {
    const error = await shell.openPath(file)
    if (error) {
      throw new Error(error)
    }
  }
}

/**
 * Enlarge the artwork within the panel's fixed slot while keeping the shell
 * icon's rounded outline. Composite before downsampling to retain smooth edges.
 */
function trayArtwork(icon: NativeImage): NativeImage {
  const { width } = icon.getSize()
  const inset = (width - TRAY_ARTWORK_SIZE) / 2
  const size = { width: TRAY_ARTWORK_SIZE, height: TRAY_ARTWORK_SIZE }
  const artwork = icon.crop({ x: inset, y: inset, ...size }).toBitmap()
  const tile = icon.crop({
    x: SHELL_SHADOW_INSET,
    y: SHELL_SHADOW_INSET,
    width: width - 2 * SHELL_SHADOW_INSET,
    height: width - 2 * SHELL_SHADOW_INSET
  }).resize(size).toBitmap()

  // Electron stores BGRA pixels. Keep the original antialiased corners.
  for (let offset = 0; offset < tile.length; offset += 4) {
    if (tile[offset + 3] !== 255) {
      tile.copy(artwork, offset, offset, offset + 4)
    }
  }

  return nativeImage.createFromBitmap(artwork, size)
}

/**
 * Supply both macOS image representations. Windows uses a single bitmap
 * for the notification area, sized for the primary display's scale.
 */
function trayImage(artwork: NativeImage): NativeImage {
  if (process.platform === 'win32') {
    const { scaleFactor } = screen.getPrimaryDisplay()

    return artwork.resize({ width: Math.round(WINDOWS_TRAY_ICON_SIZE * scaleFactor) })
  }

  if (process.platform === 'darwin') {
    const icon = artwork.resize({ width: MAC_TRAY_ICON_SIZE })
    const retina = artwork.resize({ width: MAC_TRAY_ICON_SIZE * RETINA_SCALE })

    icon.addRepresentation({
      scaleFactor: RETINA_SCALE,
      buffer: retina.toPNG()
    })

    return icon
  }

  return artwork.resize({ width: LINUX_TRAY_ICON_SIZE })
}

/**
 * Keep the ordinary close behavior if the shell cannot create a tray icon.
 */
function createTray(): Tray | undefined {
  if (diagnostics) {
    return undefined
  }

  try {
    const icon = nativeImage.createFromPath(windowIcon)
    if (icon.isEmpty()) {
      return undefined
    }

    const artwork = trayArtwork(icon)
    const status = new Tray(trayImage(artwork))

    if (process.platform === 'win32') {
      const refresh = (): void => {
        status.setImage(trayImage(artwork))
      }

      screen.on('display-metrics-changed', refresh)
      app.once('will-quit', () => screen.off('display-metrics-changed', refresh))
    }

    status.setToolTip(manifest.productName)
    if (process.platform !== 'darwin') {
      status.on('click', restoreWindow)
    }

    return status
  } catch (error) {
    console.warn('I could not create my tray icon.', error)
    return undefined
  }
}

function installCoreMenu(): void {
  if (!bootstrapController) {
    return
  }
  const menu = Menu.getApplicationMenu() ?? new Menu()
  const run = (action: () => Promise<void>): void => {
    void Promise.resolve().then(action).catch((error) => {
      if (window && !diagnostics) {
        void dialog.showMessageBox(window, { type: 'error', message: error.message })
      }
    })
  }
  const controller = bootstrapController
  // Electron menu items belong to one menu. Build both sets from the same actions.
  const appendServerItems = (target: Menu): (() => void) => {
    const start = new MenuItem({ label: 'Start the server',
      click: (): void => run(() => controller.start()) })
    const cancel = new MenuItem({ label: 'Cancel setup', click: (): void => controller.cancel() })
    const startup = new MenuItem({ label: 'Start the server when I sign in', type: 'checkbox',
      click: (item): void => run(() => controller.setStartup(item.checked)) })
    const logs = new MenuItem({ label: 'Open logs', click: (): void => run(() => openLogs(controller.log)) })
    const restart = new MenuItem({ label: 'Restart the server',
      click: (): void => run(() => controller.start({ restart: true })) })
    const stop = new MenuItem({ label: 'Stop the server', click: (): void => run(() => controller.stop()) })

    for (const item of [start, restart, stop, cancel, startup, logs]) {
      target.append(item)
    }

    return (): void => {
      const data = controller.store.state
      const managed = data.phase === SetupPhase.Complete && !data.external
      start.enabled = data.phase !== SetupPhase.Running && data.phase !== SetupPhase.Complete
      cancel.enabled = data.phase === SetupPhase.Running
      startup.enabled = !diagnostics && managed
      startup.checked = data.service
      logs.enabled = Boolean(controller.log)
      restart.enabled = managed
      stop.enabled = managed
    }
  }

  const submenu = new Menu()
  const updateServer = appendServerItems(submenu)
  menu.append(new MenuItem({ label: 'Server', submenu }))
  if (device && window) {
    const paired = device
    const ownerWindow = window
    const devices = new Menu()
    devices.append(new MenuItem({ label: 'Use this computer…', click: (): void => run(async () => {
      if (paired.local) {
        await paired.enable(true)
        return
      }
      const result = await dialog.showMessageBox(ownerWindow, {
        type: 'question',
        message: 'Let me use this computer?',
        detail: 'The server can request desktop observations and input on this computer. The device worker runs while Leon Desktop is open.',
        buttons: ['Enable', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        checkboxLabel: 'Also allow access to my configured browser'
      })
      if (result.response === 0) {
        await paired.connect(result.checkboxChecked
          ? [COMPUTER_USE_DEVICE_TOOL, BROWSER_USE_DEVICE_TOOL] : [COMPUTER_USE_DEVICE_TOOL])
      }
    }) }))
    devices.append(new MenuItem({ label: 'Revoke this computer', click: (): void => run(() => paired.disable()) }))
    menu.append(new MenuItem({ label: 'Devices', submenu: devices }))
  }
  tray = createTray()
  const trayMenu = new Menu()
  let updateTray: (() => void) | undefined
  if (tray) {
    trayMenu.append(new MenuItem({ label: 'Show Leon', click: restoreWindow }))
    trayMenu.append(new MenuItem({ type: 'separator' }))
    updateTray = appendServerItems(trayMenu)
    trayMenu.append(new MenuItem({ type: 'separator' }))
    trayMenu.append(new MenuItem({ label: 'Quit Leon', click: (): void => app.quit() }))
  }

  const update = (): void => {
    updateServer()
    updateTray?.()
    // Linux tray hosts need the context menu reassigned after item changes.
    tray?.setContextMenu(trayMenu)
  }
  bootstrapController.store.events.on('change', update)
  update()
  Menu.setApplicationMenu(menu)
}

async function start(): Promise<void> {
  if (process.platform === 'linux' && manifest.release && app.commandLine.hasSwitch('no-sandbox')) {
    if (!appImage) {
      const message = 'I need Chromium’s sandbox to run.'

      if (process.env['CI'] !== 'true') {
        dialog.showErrorBox(app.getName(), message)
      }

      throw new Error(message)
    }

    console.warn('I’m running this AppImage without Chromium’s sandbox.')
  }

  if (process.platform === 'linux') {
    const quitForShutdown = (event?: Electron.Event): void => {
      event?.preventDefault()
      if (!systemShutdownRequested && !quitting) {
        systemShutdownRequested = true
        app.quit()
      }
    }

    // The first listener initializes Electron's power monitor. Subscribe again
    // so it asks logind to wait for Desktop to exit before stopping its helpers.
    powerMonitor.on('shutdown', quitForShutdown)
    powerMonitor.off('shutdown', quitForShutdown)
    powerMonitor.on('shutdown', quitForShutdown)
  }

  if (appImage) {
    const icon = nativeImage.createFromPath(windowIcon)

    if (!icon.isEmpty()) {
      await registerAppImageLauncher({
        desktopId: portableDesktopId,
        name: manifest.productName,
        image: appImage,
        png: icon.resize({ width: APPIMAGE_ICON_SIZE, height: APPIMAGE_ICON_SIZE }).toPNG()
      }).catch((error) => console.warn('I could not register my AppImage launcher.', error))
    }
  }

  nativeTheme.on('updated', updateWindowAppearance)
  configuration = diagnostics
    ? JSON.parse(await readFile(process.env['LEON_DESKTOP_DIAGNOSTIC_CONFIG']!, 'utf8'))
    : {}
  let engine
  const updateConfig = path.join(process.resourcesPath, 'app-update.yml')
  const { access } = await import('node:fs/promises')
  if (!diagnostics && manifest.desktopUpdates && await access(updateConfig).then(() => true).catch(() => false)) {
    const updater = await import('../runtime/desktop-updater.mjs')
    engine = updater.default.autoUpdater
  }
  desktopUpdater = createDesktopUpdater({ engine, currentVersion: app.getVersion(),
    receiptFile: path.join(dataDirectory, 'desktop-update.json'),
    reason: engine ? null : 'Automatic desktop updates are unavailable for this installation.',
    onInstallFailure: (error) => {
      console.error('Native Desktop installation failed. Reopening the installed version.', error)
      app.relaunch()
      app.exit(1)
    },
    beforeInstall: async () => {
      if (bootstrapController?.store.state.phase === 'running') {
        throw new Error('Let me finish server setup before restarting the desktop app.')
      }
      await Promise.all([device?.close(), state?.close(), bootstrapController?.close()])
      quitting = true
      desktopUpdater.close()
      gateway?.close()
    } })
  desktopUpdater.start()
  const { createBootstrap, profileOrigin } = await import('./bootstrap.js')
  // Only a preview can supply a local archive. Releases always resolve the signed feed.
  const bootstrap = !manifest.release && manifest.previewAsset
    ? { initialPort: Number(process.env['LEON_PORT']),
      asset: { ...manifest.previewAsset, url: path.join(process.resourcesPath, manifest.previewAsset.name) } }
    : configuration.bootstrap
  const dependencies = bootstrap
    ? (await import('../test/bootstrap-fixture.mjs')).bootstrapFixture(bootstrap) : {
      async confirmServerSwitch(toSource: boolean): Promise<boolean> {
        const result = await dialog.showMessageBox({
          type: 'question',
          message: toSource ? 'Switch to the source checkout?' : 'Switch to the installed release?',
          detail: 'I’ll stop the running Leon server and start the selected one with your existing profiles. This will interrupt any active tasks.',
          buttons: ['Switch server', 'Cancel'],
          defaultId: 1,
          cancelId: 1
        })
        return result.response === 0
      }
    }
  const origin = bootstrap ? undefined : process.env['LEON_DESKTOP_SERVER']
  bootstrapController = await createBootstrap({ dependencies, origin, updater: desktopUpdater, diagnostics })
  void bootstrapController.start()
  await showClient(origin ?? await profileOrigin(bootstrap?.initialPort))
}

if (startClient) {
  void app.whenReady().then(start).catch(failStartup)
}
