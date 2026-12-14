void (async () => {
  const { waitFor, button, report } = window.leonDiagnostics
  const marker = 'leon-bootstrap-diagnostic'
  try {
    if (!localStorage.getItem(marker)) {
      if (location.pathname !== '/' || button('Get started') || button('Choose existing installation')) {
        throw new Error('Desktop must open the shared root without an installation choice')
      }
      const unauthorized = await fetch('/__desktop/bootstrap/state', { credentials: 'omit' })
      if (unauthorized.status !== 401) {
        throw new Error('Setup controls must require the local desktop cookie')
      }
      await waitFor(() => document.querySelector('[role="status"]')?.textContent === 'Downloading my server', 'automatic server download')
      if (innerWidth !== innerHeight || document.documentElement.scrollWidth > innerWidth) {
        throw new Error('Setup should fit a square window')
      }
      if (document.querySelector('.setup button')) {
        throw new Error('Startup should show only the logo and current step')
      }
      await fetch('/__desktop/bootstrap/cancel', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
      })
      await waitFor(() => button('Retry setup'), 'cancelled setup')
      localStorage.setItem(marker, String(innerWidth))
      button('Retry setup').click()
      // The main window opens on the same origin after the server is ready.
      return
    }
    await waitFor(() => document.querySelector('textarea[aria-label="Message Leon"]'), 'new session after automatic server connection', 90_000)
    if (innerWidth <= Number(localStorage.getItem(marker))) {
      throw new Error('The session must open in the normal desktop window')
    }
    const state = await fetch('/__desktop/bootstrap/state').then((response) => response.json())
    if (state.phase !== 'complete' || state.service || state.steps.some((step) => step.phase !== 'complete' || !step.details.length)) {
      throw new Error('Preparation must finish with details and keep sign-in startup opt-in')
    }
    if (document.querySelector('.setup progress') || document.querySelector('.desktop-startup') || button('Open Leon')) {
      throw new Error('Completed startup must release preparation UI automatically')
    }
    await report({ passed: true, phase: 'complete', checks: ['Root opens without installation choices', 'Automatic server download',
      'Compact startup and full session', 'Cancellation and retry', 'Read-only status', 'No settled startup loaders', 'Startup opt-in', 'Gateway session isolation',
      'Managed server connected to shared frontend'] })
  } catch (error) {
    await report({ passed: false, phase: 'complete', error: String(error), text: document.body.innerText,
      state: await fetch('/__desktop/bootstrap/state').then((response) => response.json()).catch(() => null) })
  }
})()
