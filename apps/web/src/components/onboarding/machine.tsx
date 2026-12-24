import { useId } from 'react'

import { getPublicAssetPath } from '@/config'
import type { LinuxDistribution, MachineKind } from '../../../../../bridges/runtime/contracts/onboarding'
import { LeonArtwork } from '@/components/leon-artwork/leon-artwork'
import { fallbackSources } from '@/components/vibes'
import { useTheme } from '@/hooks/use-theme'
import type { ConfigurationStep } from './configuration'
import type { ConnectionScreen } from './intelligence'

import './machine.sass'

export type ConnectionActivity = ConnectionScreen['stage'] | 'discovery' | 'choosing'

// Stagger the lights along two curved paths. The trails themselves stay invisible.
const SPARKS = [2, 1, 1.3, .8, 1.6, 1, .8, 1.4, 1, 1.2, .7, 1]

/** The computer shares its lighting, perspective and keyboard with the Vibes desk. */
export function Machine({ kind, distribution, step, activity }: {
  kind: MachineKind
  distribution?: LinuxDistribution | undefined
  step: ConfigurationStep
  activity: ConnectionActivity
}) {
  const id = useId()
  const theme = useTheme()
  const paint = (name: string) => `url(#${id}-${name})`
  const laptop = kind === 'macbook' || kind.endsWith('-laptop')
  const apple = kind === 'macbook' || kind === 'imac'
  const action = step === 'model' ? activity : step

  return <div className="machine" data-activity={action} aria-hidden="true">
    <img className="machine-desk" src={fallbackSources[theme]} alt="" />
    <svg viewBox="0 0 300 374" fill="none">
      <defs>
        <linearGradient id={id + '-metal'}>
          <stop stopColor="#c48349" /><stop offset=".08" stopColor="#f6dfc3" />
          <stop offset=".43" stopColor="#948e86" /><stop offset="1" stopColor="#414354" />
        </linearGradient>
        <linearGradient id={id + '-sky'} x2=".25" y2="1">
          <stop stopColor="#0d1232" /><stop offset=".44" stopColor="#183979" />
          <stop offset=".7" stopColor="#91559c" /><stop offset="1" stopColor="#ffb16b" />
        </linearGradient>
        <radialGradient id={id + '-mist'}>
          <stop stopColor="var(--machine-light)" stopOpacity=".8" /><stop offset="1" stopColor="var(--color-palette-blue)" stopOpacity="0" />
        </radialGradient>
        <pattern id={id + '-keys'} width="6" height="2.7" patternUnits="userSpaceOnUse">
          <rect width="5.3" height="2" rx=".5" fill="#17161c" />
        </pattern>
      </defs>
      <ellipse cx="150" cy="331" rx="74" ry="4" fill="#100b0a" opacity=".6" />
      {!laptop && <path d="M143 310H157L159 326L174 330H126L141 326Z" fill={paint('metal')} />}
      <g transform={laptop ? 'translate(92 258)' : 'translate(81 232) scale(1.19 1.12)'}>
        <rect width="116" height="73" rx={apple ? 4 : 1} fill="#101018" stroke={paint('metal')} />
        <g className="machine-display">
          <rect x="3" y="3" width="110" height="65" rx="1" fill={paint('sky')} />
          <ellipse cx="58" cy="29" rx="53" ry="25" fill={paint('mist')} />
          <path d="M3 51L12 45L17 46L35 32L54 51L65 48L76 40L89 49L107 37L113 42V68H3Z" fill="#473975" />
          <path d="M29 37L35 32L44 41L36 36L34 38L33 36Z" fill="#d3afdf" />
          <path d="M3 43L26 55L43 60L60 54L71 56L94 43L100 46L113 39V68H3Z" fill="#15224b" />
          <path d="M3 51L21 58L29 56L39 62L63 64L89 55L96 56L113 49V68H3Z" fill="#0b1028" />
          <path d="M15 18h1m5 6h1m5-14h1m13 9h1m42 8h1m11-16h1m6 19h1" stroke="#ecfaff" />
          {distribution && <image href={getPublicAssetPath('img/distributions/' + distribution + '.svg')}
            x="49" y="20" width="18" height="18" filter="brightness(0) invert(1)" />}
          {kind.startsWith('windows') && <path d="M51 25h6v6h-6zm7 0h6v6h-6zm-7 7h6v6h-6zm7 0h6v6h-6z" fill="white" opacity=".85" />}
        </g>
        {kind === 'macbook' && <rect x="51" y="2" width="14" height="4" rx="1" fill="#101018" />}
        {kind === 'imac' && <rect y="65" width="116" height="8" rx="1" fill={paint('metal')} />}
        <path d="M3 3H47L13 68H3Z" fill="white" opacity=".045" />
      </g>
      {laptop && <g>
        <path d="M92 331H208L220 360Q220 363 216 363H84Q80 363 80 360Z" fill="#15141a" />
        <path d="M92 331H208L220 358Q220 360 216 360H84Q80 360 80 358Z" fill={apple ? paint('metal') : '#46414a'} />
        <path d="M96 333H204L209 348H91Z" fill={paint('keys')} />
        <rect x="133" y="350" width="34" height="8" rx="1" stroke="#35313a" strokeOpacity=".6" strokeWidth=".6" />
      </g>}
      <g className="machine-connection">
        <ellipse className="machine-halo" cx="150" cy="139" rx="32" ry="12" fill={paint('mist')} />
        <ellipse className="machine-halo" cx="150" cy="271" rx="34" ry="23" fill={paint('mist')} />
        {SPARKS.map((size, index) => <circle key={index} className="machine-spark" r={size}
          style={{ animationDelay: `-${index * .29}s` }} />)}
        <circle key={action} className="machine-pulse" r="3.4" />
      </g>
    </svg>
    <LeonArtwork />
  </div>
}
