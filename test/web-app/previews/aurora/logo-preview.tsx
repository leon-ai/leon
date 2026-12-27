import { DesktopStartupView } from '@/components/desktop-setup/desktop-startup'
import { LeonArtwork } from '@/components/leon-artwork/leon-artwork'
import { Icon } from '@/components/icon'
import { getPublicAssetPath } from '@/config'

import menuBarIcon from '../../../../apps/desktop/packaging/icons/tray/LeonTemplate.png?url'
import menuBarIconRetina from '../../../../apps/desktop/packaging/icons/tray/LeonTemplate@2x.png?url'
import alternateIcon from './leon-blue-matte-pink.png?url'
import desktopIcon from './leon-dark-matte-pink.png?url'
import './logo-preview.sass'

const THEMES = [
  { theme: 'light', label: 'Light' },
  { theme: 'dark', label: 'Dark' }
]

interface LogoSizesProps {
  src: string
  alt: string
  sizes: number[]
}

function LogoSizes({ src, alt, sizes }: LogoSizesProps) {
  return <div className="logo-preview-sizes">
    {sizes.map((size) => <figure key={size}>
      <img src={src} alt={alt} width={size} height={size} />
      <figcaption>{size} px</figcaption>
    </figure>)}
  </div>
}

/**
 * Shows how Leon's original artwork carries across browser and desktop surfaces.
 */
export default function LogoPreview() {
  return <section className="logo-preview" aria-labelledby="logo-usage">
    <header className="logo-preview-intro">
      <Icon name="leon-logo" className="logo-preview-original" ariaLabel="Original Leon logo" />
      <div>
        <h2 id="logo-usage">Logo usage</h2>
        <p>Preserve the original brain shape and folds. Keep the full-color logo flat, with blue on the left and pink on the right.</p>
        <div className="logo-preview-colors">
          <span>Leon blue <code>#1C75DB</code></span>
          <span>Leon pink <code>#ED297A</code></span>
        </div>
      </div>
    </header>
    <article className="gallery-example">
      <header>
        <h2>Onboarding artwork</h2>
        <p>Use the interactive 3D logo during configuration. Move your pointer over the brain to tilt it.
          The original logo appears with reduced motion or when WebGL is unavailable.</p>
      </header>
      <LeonArtwork />
    </article>
    <div className="gallery-grid">
      <article className="gallery-example">
        <header>
          <h2>Website favicon</h2>
          <p>Use the full-color logo on a transparent background so it fills the browser tab icon.</p>
        </header>
        <LogoSizes src={getPublicAssetPath('img/favicon.png')} alt="Leon favicon" sizes={[16, 32]} />
      </article>
      <article className="gallery-example">
        <header>
          <h2>Website header and desktop sidebar</h2>
          <p>Use the monochrome wordmark. Choose black on light backgrounds and white on dark backgrounds.</p>
        </header>
        <div className="logo-preview-themes">
          {THEMES.map(({ theme }) => <div key={theme} data-theme={theme}>
            <img src={getPublicAssetPath(`img/logo-for-${theme}-bg-text.svg`)}
              width="96" height="36" alt={`Leon wordmark on a ${theme} background`} />
          </div>)}
        </div>
      </article>
      <article className="gallery-example">
        <header>
          <h2>Desktop app icon</h2>
          <p>Use Dark Matte Pink in both light and dark mode so Leon stays recognizable when the OS theme changes.</p>
        </header>
        <div className="logo-preview-themes">
          {THEMES.map(({ theme, label }) => <div key={theme} data-theme={theme}>
            <span>{label} mode</span>
            <LogoSizes src={desktopIcon} alt="Dark Matte Pink app icon" sizes={[128, 64]} />
          </div>)}
        </div>
        <figure className="logo-preview-alternative">
          <img src={alternateIcon} alt="" width="48" height="48" />
          <figcaption>Blue Matte Pink (alternative)</figcaption>
        </figure>
      </article>
      <article className="gallery-example">
        <header>
          <h2>Desktop launcher</h2>
          <p>Let the highlight sweep across the full-color logo during startup. Keep it still when reduced motion is on.</p>
        </header>
        <div className="desktop-startup-frame">
          <DesktopStartupView />
        </div>
      </article>
      <article className="gallery-example">
        <header>
          <h2>macOS menu bar</h2>
          <p>Use a transparent template so macOS can tint the brain to match the menu bar.</p>
        </header>
        <div className="logo-preview-themes logo-preview-menu-bar">
          {THEMES.map(({ theme, label }) => <div key={theme} data-theme={theme}>
            <span>{label} mode</span>
            <img src={menuBarIcon} srcSet={`${menuBarIconRetina} 2x`}
              width="18" height="18" alt={`Leon on a ${theme} menu bar`} />
          </div>)}
        </div>
      </article>
    </div>
  </section>
}
