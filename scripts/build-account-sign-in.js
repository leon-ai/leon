import { readFile, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { compileString } from 'sass'

import { SIGN_IN_ASSET, SIGN_IN_PROVIDERS, SignInState } from '../aurora/src/v2/contracts/account-sign-in.ts'

const AURORA_ROOT = new URL('../aurora/src/v2/', import.meta.url)
// Node caches component imports across builds in the same process.
const styles = new Set(['styles/tokens'])

/**
 * Render Aurora once so the one-shot account callback needs no React runtime,
 * stylesheet requests or access to the web app's origin.
 */
export async function buildAccountSignIn(directory) {
  const output = path.join(directory, SIGN_IN_ASSET)
  const root = fileURLToPath(AURORA_ROOT)

  // Collect the components' own Sass imports for the standalone document.
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.startsWith(AURORA_ROOT.href) && url.endsWith('.sass')) {
        styles.add(path.relative(root, fileURLToPath(url)).split(path.sep).join('/'))
        return { format: 'module', source: '', shortCircuit: true }
      }

      return next(url, context)
    }
  })
  const { AccountSignIn } = await import('../aurora/src/v2/components/account-sign-in/account-sign-in.tsx')
    .finally(() => hooks.deregister())
  const { css } = compileString([...styles].map((file) => `@use '${file}'`).join('\n'), {
    syntax: 'indented', style: 'compressed', loadPaths: [root]
  })
  const fonts = await Promise.all([400, 600].map(async (weight) => {
    const file = import.meta.resolve(`@fontsource/source-sans-pro/files/source-sans-pro-latin-${weight}-normal.woff2`)
    const data = await readFile(new URL(file), 'base64')

    return `@font-face{font-family:'Source Sans Pro';font-weight:${weight};src:url(data:font/woff2;base64,${data}) format('woff2')}`
  }))
  const pages = {}

  for (const provider of SIGN_IN_PROVIDERS) {
    const render = (state, desktop = false) => renderToStaticMarkup(
      createElement(AccountSignIn, { provider, state, desktop })
    )

    pages[provider] = {
      ...Object.fromEntries(Object.values(SignInState).map((state) => [state, render(state)])),
      desktop: render(SignInState.Connected, true)
    }
  }

  await writeFile(output, JSON.stringify({ css: css + fonts.join(''), pages }))

  return output
}
