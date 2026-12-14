void (async () => {
  const { waitFor, button, fill, report } = window.leonDiagnostics
  if (document.querySelector('meta[name="leon-desktop-bootstrap"]')?.content !== 'complete') {
    return
  }
  const action = (name) => fetch('/__desktop/test/window', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: name })
  }).then((response) => response.json())
  try {
    const composer = await waitFor(() => document.querySelector('textarea[aria-label="Message Leon"]'), 'new session')
    const checks = []
    const bar = document.querySelector('.desktop-titlebar')
    const bounds = bar?.getBoundingClientRect()
    const main = document.querySelector('.app-main').getBoundingClientRect()
    const sidebar = document.querySelector('.sidebar').getBoundingClientRect()
    if (!bounds || bounds.height <= 0 || bounds.y !== 0 || bounds.width !== innerWidth ||
      main.top < bounds.bottom || sidebar.top < bounds.bottom || Math.abs(main.bottom - innerHeight) > 1 ||
      getComputedStyle(bar).getPropertyValue('-webkit-app-region') !== 'drag') {
      throw new Error('Native controls need a draggable title strip above the sidebar and viewport-sized content')
    }
    checks.push('Native title-bar geometry reserves space without overflowing the viewport')
    const initial = await action('status')
    const expectedBounds = window.leonDiagnosticConfig.expected_bounds
    if (expectedBounds) {
      if (!Object.entries(expectedBounds).every(([key, value]) => initial.bounds[key] === value)) {
        throw new Error(`Window geometry was not restored: ${JSON.stringify(initial.bounds)}`)
      }
      checks.push('Window position and size survive a complete application restart')
    }
    if (document.documentElement.dataset.theme !== 'dark' || initial.background.slice(-6).toLowerCase() !== '000000') {
      throw new Error('The initial native window must match the shared default theme')
    }
    button('Settings').click()
    await waitFor(() => button('Appearance'), 'appearance settings').then((control) => control.click())
    for (const [label, scheme] of [['Light', 'light'], ['Dark', 'dark'], ['System', 'system']]) {
      await waitFor(() => document.querySelector(`input[type="radio"][value="${scheme}"]`), `${label} theme`).then((control) => control.click())
      await waitFor(async () => {
        const host = await action('status')
        const theme = scheme === 'system' ? (host.systemDark ? 'dark' : 'light') : scheme
        const color = theme === 'dark' ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)'
        return localStorage.getItem('leon.web-app.theme') === scheme && document.documentElement.dataset.theme === theme &&
          getComputedStyle(bar).backgroundColor === color &&
          getComputedStyle(bar).borderBottomColor === getComputedStyle(document.querySelector('.sidebar')).borderRightColor &&
          getComputedStyle(bar).borderBottomWidth === '1px' &&
          host.background.slice(-6).toLowerCase() === (theme === 'dark' ? '000000' : 'ffffff') &&
          !host.visible && !host.focused
      }, `${label} native and rendered appearance`)
      checks.push(`${label} preference colors the native window and draggable strip without activation`)
    }
    // At the restored width the sidebar can also be a dialog.
    const closeSettings = button('Close dialog')
    const settings = closeSettings.closest('[role="dialog"]')
    closeSettings.click()
    await waitFor(() => !settings.isConnected, 'closed settings')
    const content = document.querySelector('.app-main')
    const transfer = new DataTransfer()
    transfer.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }))
    content.dispatchEvent(new DragEvent('dragenter', { dataTransfer: transfer, bubbles: true, cancelable: true }))
    const dropZone = await waitFor(() => document.querySelector('.attachment-drop-zone'), 'file drop zone')
    const dropBounds = dropZone.getBoundingClientRect()
    if (dropBounds.top <= bounds.bottom || dropBounds.bottom > innerHeight || getComputedStyle(dropZone).borderTopWidth !== '2px') {
      throw new Error('The file drop-zone border must remain fully below the native title bar')
    }
    content.dispatchEvent(new DragEvent('dragleave', { dataTransfer: transfer, bubbles: true }))
    await waitFor(() => !document.querySelector('.attachment-drop-zone'), 'cleared drag feedback')
    checks.push('File drop feedback stays clear of the native title bar')
    const resized = await action('resize')
    if (!Object.entries(window.leonDiagnosticConfig.window_bounds).every(([key, value]) => resized.bounds[key] === value)) {
      throw new Error('The hidden window did not accept its new position and size')
    }
    const draft = 'A draft retained while the desktop window is closed.'
    fill(composer, draft)
    const before = await action('status')
    const popup = window.open('about:blank', '_blank', 'popup,width=560,height=720')
    if (!popup) {
      throw new Error('The isolated account popup did not open')
    }
    await action('hide-popup')
    await waitFor(() => popup.closed, 'closed account popup')
    const hidden = await action('hide')
    if (!hidden.alive || hidden.focused || composer.value !== draft ||
      (before.platform === 'darwin' ? hidden.visible : !hidden.minimized)) {
      throw new Error('The native window shortcut must preserve the main renderer and its draft')
    }
    checks.push('Native window menu action preserves the draft and closes account popups normally')
    if (before.platform === 'darwin') {
      const closed = await action('close')
      if (!closed.alive || closed.visible || closed.focused || composer.value !== draft) {
        throw new Error('Closing the macOS window must hide it and preserve its draft')
      }
      const reopened = await action('activate')
      if (!reopened.alive || composer.value !== draft || reopened.visible || reopened.focused) {
        throw new Error('Activation must reuse the window; hidden diagnostics must never steal focus')
      }
      checks.push('macOS close keeps the window alive and preserves the draft', 'Dock activation reuses the same renderer without diagnostic focus')
    }
    await report({ passed: true, phase: 'complete', checks, bounds: before.bounds })
    // macOS is terminated externally through its native Dock Quit path.
    if (!window.leonDiagnosticConfig.native_quit) {
      void action('quit').catch(() => undefined)
    }
  } catch (error) {
    await report({ passed: false, phase: 'complete', error: String(error) })
  }
})()
