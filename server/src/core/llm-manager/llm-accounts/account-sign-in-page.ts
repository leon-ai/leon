import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'

import {
  SIGN_IN_ASSET, SIGN_IN_DETAILS, SignInState, type SignInProvider
} from '@@/aurora/src/v2/contracts/account-sign-in'
import { desktopSignInURL } from '@@/bridges/runtime/contracts/desktop-sign-in.js'
import { CODEBASE_PATH } from '@/leon-roots'

interface SignInAssets {
  css?: string
  pages?: Record<SignInProvider, Record<SignInState | 'desktop', string>>
  logo?: string
  lightLogo?: string
}

/**
 * Packaged servers carry the standalone controls beside their entry point.
 * A source checkout can still finish authorization before Aurora is built.
 */
export async function readAccountSignInAssets(): Promise<SignInAssets> {
  const file = import.meta.url.endsWith('.js')
    ? new URL(`../../../${SIGN_IN_ASSET}`, import.meta.url)
    : path.join(CODEBASE_PATH, 'aurora', 'dist', SIGN_IN_ASSET)
  const assets: SignInAssets = await readFile(file, 'utf8').then(JSON.parse).catch(() => ({}))

  for (const directory of ['dist', 'public']) {
    const folder = path.join(CODEBASE_PATH, 'apps', 'web', directory, 'img')
    const logo = await readFile(path.join(folder, 'logo-for-dark-bg.svg'), 'base64').catch(() => undefined)
    if (logo) {
      const lightLogo = await readFile(path.join(folder, 'logo-for-light-bg.svg'), 'base64').catch(() => logo)

      return { ...assets, logo, lightLogo }
    }
  }

  return assets
}

/**
 * Stream a self-contained callback page and confirm success only after Leon
 * verifies, saves and selects the account. No additional listener is needed.
 */
export function serveAccountSignInPage(
  response: ServerResponse,
  provider: SignInProvider,
  assets: SignInAssets,
  completion?: Promise<unknown>,
  desktopScheme?: string
): void {
  const titles = {
    [SignInState.Connecting]: `Connecting your ${provider} account...`,
    [SignInState.Connected]: `${provider} connected`,
    [SignInState.Failed]: `Unable to connect ${provider}`
  }
  const state = completion ? SignInState.Connecting : SignInState.Failed
  const nonce = randomBytes(16).toString('base64')
  const content = (stage: SignInState, desktop = false): string => {
    const page = assets.pages?.[provider]?.[desktop ? 'desktop' : stage]
    if (page) {
      return page
    }

    // Authorization must also work in a checkout without generated UI assets.
    return `${assets.logo ? `<img src="data:image/svg+xml;base64,${assets.logo}" alt="Leon" width="32">` : ''}
      <h1>${titles[stage]}</h1><p>${SIGN_IN_DETAILS[stage]}</p>
      ${desktop ? '<a>Return to Leon</a>' : ''}`
  }

  response.writeHead(completion ? 200 : 400, {
    'content-type': 'text/html; charset=utf-8',
    // This one-shot listener closes after consent; don't reuse its callback socket.
    connection: 'close',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; img-src data:; font-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`
  })
  response.write(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${titles[state]} · Leon</title>
  <script nonce="${nonce}">
    history.replaceState(null, '', location.pathname);
    const preference = matchMedia('(prefers-color-scheme: light)');
    function applyTheme() {
      document.documentElement.dataset.theme = preference.matches ? 'light' : 'dark';
    }
    applyTheme();
    preference.addEventListener('change', applyTheme);
  </script>
  <style nonce="${nonce}">
    ${assets.css ?? ''}
    body {
      margin: 0;
      min-height: 100svh;
      display: grid;
      place-items: center;
      background: var(--color-background);
    }
    ${assets.logo ? `
    :root { --sign-in-logo: url(data:image/svg+xml;base64,${assets.logo}); }
    [data-theme="light"] { --sign-in-logo: url(data:image/svg+xml;base64,${assets.lightLogo}); }` : ''}
  </style>
</head>
<body data-state="${state}">
  <main>
    <section aria-live="polite" aria-atomic="true">${content(state)}</section>
    <noscript><p>Return to Leon to check your connection status.</p></noscript>
  </main>
`)

  if (!completion) {
    response.end('</body></html>')
    return
  }

  const finish = (finalState: SignInState): void => {
    const activate = finalState === SignInState.Connected ? desktopSignInURL(desktopScheme) : undefined

    response.end(`<template>${content(finalState, Boolean(activate))}</template>
    <script nonce="${nonce}">
      document.title = ${JSON.stringify(titles[finalState] + ' · Leon')};
      document.body.dataset.state = ${JSON.stringify(finalState)};
      document.querySelector('section').replaceChildren(document.querySelector('template').content);
      ${activate ? `
      const link = document.querySelector('section a');
      link.href = ${JSON.stringify(activate)};
      link.click();` : ''}
    </script></body></html>`)
  }

  void completion.then(
    () => finish(SignInState.Connected),
    () => finish(SignInState.Failed)
  )
}
