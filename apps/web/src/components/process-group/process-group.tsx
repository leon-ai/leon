import { Icon } from '@/components/icon'
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { clsx } from 'clsx'

import { Collapse } from '@/components/collapse'
import { ActivityWave } from '@/components/activity-wave'
import { ActivityTimestamp, forwardTimestampClickToDisclosure } from '@/components/activity-timestamp'
import { useActivityNodeEntrance } from '@/hooks/use-activity-node-entrance'

import './process-group.sass'

interface ProcessGroupProps {
  active: boolean
  activeLabel: string
  animationId: string
  animateWhileActive?: boolean
  ariaLabel: string
  children?: ReactNode
  className?: string
  completedLabel: string
  defaultExpanded?: boolean
  indicator?: ReactNode
  onExpandedChange?: (expanded: boolean) => void
  percentage?: number | undefined
  retainExpansion?: boolean
  startedAt?: number | undefined
}

const NestedDisclosureDefaultContext = createContext(true)

/**
 * Returns whether nested disclosures should open on their next mount.
 */
export function useProcessGroupNestedDisclosureDefault(): boolean {
  return useContext(NestedDisclosureDefaultContext)
}

/**
 * Shows an activity heading, with a disclosure only when details are provided.
 */
export function ProcessGroup({
  active,
  activeLabel,
  animationId,
  animateWhileActive = false,
  ariaLabel,
  children,
  className,
  completedLabel,
  defaultExpanded = active,
  indicator,
  onExpandedChange,
  percentage,
  retainExpansion = false,
  startedAt
}: ProcessGroupProps) {
  const contentId = useId()
  const shouldAnimate = useActivityNodeEntrance(animationId)
  const initiallyExpanded = defaultExpanded || retainExpansion
  const previousDefaultExpanded = useRef(initiallyExpanded)
  const [isExpanded, setIsExpanded] = useState(initiallyExpanded)
  const [revealOnOpen, setRevealOnOpen] = useState(false)
  const [expandNestedByDefault, setExpandNestedByDefault] = useState(initiallyExpanded)

  useEffect(() => {
    // Keep the last automatic default during a pause so manual toggles survive it.
    if ((!defaultExpanded && retainExpansion) || previousDefaultExpanded.current === defaultExpanded) {
      return
    }

    // Ongoing child work can keep the group open under its completed heading.
    setIsExpanded(defaultExpanded)
    setRevealOnOpen(false)
    setExpandNestedByDefault(defaultExpanded)
    previousDefaultExpanded.current = defaultExpanded
  }, [defaultExpanded, retainExpansion])

  function handleToggle(): void {
    if (isExpanded) {
      // Reopening a collapsed group should not reopen its entire disclosure tree.
      setExpandNestedByDefault(false)
    }

    setRevealOnOpen(!isExpanded)
    setIsExpanded(!isExpanded)
    onExpandedChange?.(!isExpanded)
  }

  const label = active ? activeLabel : completedLabel
  // Keep changing numbers outside the animated heading's copied content.
  const heading = (
    <>
      <ActivityWave
        active={active && animateWhileActive}
        className="process-group-heading-layer"
      >
        {indicator !== undefined && indicator !== null && (
          <span className="process-group-indicator" aria-hidden="true">
            {indicator}
          </span>
        )}
        <span className="process-group-title">{label}</span>
      </ActivityWave>
      {active && percentage !== undefined && (
        <span className="process-group-percentage" role="progressbar"
          aria-label={ariaLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}>
          {percentage}%
        </span>
      )}
    </>
  )

  return (
    <NestedDisclosureDefaultContext.Provider
      value={expandNestedByDefault}
    >
      <section
        className={clsx('process-group', className, {
          'process-group-active': active,
          'activity-node-enter': shouldAnimate
        })}
        aria-label={ariaLabel}
      >
        <div className="process-group-heading" onClick={forwardTimestampClickToDisclosure}>
          {children === undefined ? (
            <div className="process-group-trigger">{heading}</div>
          ) : (
            <button
              type="button"
              className="process-group-trigger"
              aria-controls={contentId}
              aria-expanded={isExpanded}
              onClick={handleToggle}
            >
              {heading}
              <Icon name="arrow-right-s-line" className="process-group-chevron" />
            </button>
          )}
          <ActivityTimestamp timestamp={startedAt} />
        </div>
        {children !== undefined && (
          <Collapse
            id={contentId}
            className={clsx('process-group-content', {
              'activity-disclosure-reveal': revealOnOpen
            })}
            isOpen={isExpanded}
          >
            {children}
          </Collapse>
        )}
      </section>
    </NestedDisclosureDefaultContext.Provider>
  )
}
