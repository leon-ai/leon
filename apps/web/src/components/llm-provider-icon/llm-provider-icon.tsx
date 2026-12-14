import type { CSSProperties } from 'react'
import { clsx } from 'clsx'

import { Icon } from '@/components/icon'
import { getPublicAssetPath } from '@/config'

import './llm-provider-icon.sass'

declare const LEON_PROVIDER_ICON_FILES: readonly string[]
export const PROVIDER_ICON_FILES: ReadonlySet<string> = new Set(LEON_PROVIDER_ICON_FILES)

export interface LLMProviderIconProps {
  provider: string
  size?: number
  className?: string
  ariaLabel?: string
}

/**
 * Displays a provider's local brand mark, with a chip icon for providers without bundled artwork.
 * Defaults to the surrounding font size unless an explicit size is supplied.
 * Icons beside a visible label stay decorative; standalone icons can supply a label.
 */
export function LLMProviderIcon({
  provider,
  size,
  className,
  ariaLabel
}: LLMProviderIconProps) {
  const asset = `${provider}.svg`
  const hasBrandMark = PROVIDER_ICON_FILES.has(asset)

  return (
    <span
      className={clsx('llm-provider-icon', className)}
      role={ariaLabel === undefined ? undefined : 'img'}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel === undefined ? true : undefined}
      data-brand-mark={hasBrandMark || undefined}
      style={{
        ...(hasBrandMark ? { '--llm-provider-icon-image': `url(${JSON.stringify(getPublicAssetPath(`img/providers/${asset}`))})` } : {}),
        ...(size === undefined ? {} : { '--llm-provider-icon-size': `${size}px` })
      } as CSSProperties}
    >
      {!hasBrandMark && <Icon name="cpu-line" />}
    </span>
  )
}
