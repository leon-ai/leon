import { STARTER_THEMES } from '../../../../../bridges/runtime/contracts/session-starters'

// Preserve illustration colors only for trusted local assets. Interface glyphs inherit text color.
export const ASSET_ICONS: Readonly<Record<string, { path: string, service?: boolean, multicolor?: boolean }>> = {
  ...Object.fromEntries(STARTER_THEMES.map((theme) => [
    'starter-' + theme, { path: `img/icons/starter-${theme}.svg`, multicolor: true }
  ])),
  'leon-logo': { path: 'img/logo-color.svg' },
  'leon-launcher': { path: 'img/logo-gradient.svg' },
  'git-branch': { path: 'img/icons/git-branch-line.svg' },
  'cake-2': { path: 'img/icons/cake-2.svg' },
  discord: { path: 'img/icons/discord.svg', service: true },
  github: { path: 'img/icons/github.svg', service: true },
  'grok-ai': { path: 'img/icons/grok-ai.svg', service: true },
  'qwen-ai': { path: 'img/icons/qwen-ai.svg', service: true },
  openai: { path: 'img/icons/openai.svg', service: true },
  paint: { path: 'img/icons/paint-line.svg' },
  spotify: { path: 'img/icons/spotify.svg', service: true },
  swap: { path: 'img/icons/swap-line.svg' },
  youtube: { path: 'img/icons/youtube.svg', service: true },
  notion: { path: 'img/icons/notion.svg', service: true },
  'user-community': { path: 'img/icons/user-community.svg' },
  'github-note': { path: 'img/alerts/note.svg' },
  'github-tip': { path: 'img/alerts/tip.svg' },
  'github-important': { path: 'img/alerts/important.svg' },
  'github-warning': { path: 'img/alerts/warning.svg' },
  'github-caution': { path: 'img/alerts/caution.svg' }
}
